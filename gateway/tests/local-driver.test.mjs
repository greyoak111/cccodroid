import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once, EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { CFG } from "../gw/config.mjs";
import { BOOT, onPublish, routeBus } from "../gw/bus.mjs";
import { QUEUE, RUN_LANE, RUN_SESSIONS, snapshot } from "../gw/queue.mjs";
import { LAST_SESSION, RUNS, SESSIONS } from "../gw/runs.mjs";
import { createLocalDriver } from "../gw/local-driver.mjs";
import { createHarnessRegistry } from "../gw/harness-registry.mjs";
import { createRunKernel } from "../gw/run-kernel.mjs";

const plan = { harnessId: "local", runId: "private-sentinel", turn: { message: "private-text", model: "tiny" } };
const frame = (object) => "data: " + JSON.stringify(object) + "\r\n\r\n";
const start = frame({ type: "message_start", message: { usage: { input_tokens: 3 } } });
const text = frame({ type: "content_block_delta", delta: { type: "text_delta", text: "回答" } });
const end = frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })
  + frame({ type: "message_stop" });

async function local(t, reply, ensure = (model) => ({ id: model })) {
  const server = createServer(reply);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const driver = createLocalDriver({ port: server.address().port, key: "local-only-test", ensureLlama: ensure });
  return createRunKernel({ registry: createHarnessRegistry([driver]) });
}
async function listen(t, query) {
  const chunks = [], req = Object.assign(new EventEmitter(), { method: "GET", headers: {} });
  const res = { writableLength: 0, writeHead() {}, write(chunk) { chunks.push(String(chunk)); return true; } };
  await routeBus(req, res, new URL("http://test.invalid/api/events?" + query), "/api/events");
  t.after(() => req.emit("close"));
  return chunks;
}
const read = (name) => {
  const file = path.join(CFG.home, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
};
const state = () => ({
  runs: [...RUNS], queue: [...QUEUE], lanes: [...RUN_LANE], runSessions: [...RUN_SESSIONS],
  sessions: [...SESSIONS], last: LAST_SESSION, view: snapshot(),
  recovery: read("ccapp-run-mark.json"), recent: read("ccapp-last-session.json"),
});

test("直连已核验的本机服务，私有进度、首帧、终态不进入队列、索引、恢复、SSE 或通知", async (t) => {
  let answer, ready, attached;
  const started = new Promise((resolve) => { ready = resolve; });
  const kernel = await local(t, async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const block = Buffer.from(start + text);
    const cut = block.indexOf("回") + 1;
    res.write(block.subarray(0, cut));
    answer = () => res.end(Buffer.concat([block.subarray(cut), Buffer.from(end)]));
    ready({ raw, path: req.url, key: req.headers["x-api-key"] });
  }, (model, note, run) => {
    attached = run;
    note("load", "private-load");
    run.localNote("prefill", "private-prefill");
    return { id: model };
  });
  const before = state(), publicEvents = [];
  const off = onPublish((e) => publicEvents.push(e));
  t.after(off);
  const web = await listen(t, ""), notify = await listen(t, "notify=1");
  const seq = JSON.parse(web.join("").match(/data: (\{.*"type":"hello".*\})/)[1]).busSeq;
  const handle = kernel.startPrivate(plan, { onEvent: (e) => publicEvents.push(e) });
  const sent = await started;
  assert.equal(sent.path, "/v1/messages");
  assert.equal(sent.key, "local-only-test");
  assert.deepEqual(JSON.parse(sent.raw).messages, [{ role: "user", content: plan.turn.message }]);
  assert.equal(handle.answerPermission("allow"), false);
  assert.equal(handle.setPermissionMode("bypassPermissions"), false);
  const inFlight = await listen(t, "");
  assert.deepEqual(state(), before);
  answer();
  const receipt = await handle.done;
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.result.finalText, "回答");
  assert.deepEqual(receipt.result.usage, { input_tokens: 3, output_tokens: 2 });
  assert.equal(attached.ended, true);
  const replay = await listen(t, "since=" + BOOT + "." + seq);
  assert.deepEqual(publicEvents, []);
  assert.deepEqual(state(), before);
  for (const chunks of [web, notify, inFlight, replay]) {
    assert.match(chunks.join(""), /"type":"hello"/);
    assert.doesNotMatch(chunks.join(""), /private-|local-only-test|回答|"type":"run_(start|end)"/);
  }
});

test("本机正常出口生成原有文本增量和唯一末帧，不泄漏本地密钥", async (t) => {
  const kernel = await local(t, (_, res) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.end(start + text + end);
  });
  const events = [];
  assert.equal((await kernel.start(plan, { onEvent: (e) => events.push(e) }).done).status, "completed");
  assert.deepEqual(events.map((e) => e.type), ["delta", "run_end"]);
  assert.equal(events[0].text, "回答");
  assert.doesNotMatch(JSON.stringify(events), /local-only-test/);
});

test("本机入口拒绝重定向、残缺流、错误帧与工具调用，私有失败不交付中间输出", async (t) => {
  let calls = 0;
  const replies = [null, start + text, start + text + "data: bad-json\n\n",
    start + text + frame({ type: "content_block_start", content_block: { type: "tool_use" } }) + end];
  const kernel = await local(t, (req, res) => {
    const body = replies[calls++];
    if (body === null) { res.writeHead(302, { location: "/must-not-follow" }); res.end(); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(body);
  });
  for (const _ of replies) {
    const receipt = await kernel.startPrivate(plan).done;
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.result, undefined);
    assert.doesNotMatch(JSON.stringify(receipt), /回答|local-only-test/);
  }
  assert.equal(calls, replies.length);
});

test("取消只结束本轮 HTTP 请求；本地模型不匹配和恢复原生历史都不得回落", async (t) => {
  let open, closed, calls = 0;
  const waiting = new Promise((resolve) => { open = resolve; });
  const stopped = new Promise((resolve) => { closed = resolve; });
  const kernel = await local(t, (req, res) => {
    calls++;
    res.on("close", closed);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(start);
    open();
  }, () => ({ id: "tiny" }));
  const running = kernel.startPrivate(plan);
  await waiting;
  running.cancel();
  assert.equal((await running.done).status, "cancelled");
  await stopped;
  const mismatch = { ...plan, turn: { message: "x", model: "another" } };
  assert.equal((await kernel.startPrivate(mismatch).done).status, "failed");
  const resume = { ...plan, binding: { harnessId: "local", nativeSessionRef: "not-supported" } };
  assert.equal((await kernel.startPrivate(resume).done).status, "failed");
  assert.equal(calls, 1);
});

test("共享端侧服务时私有进度与诊断不能转发到公开轮次", async () => {
  const { localRunAttach, localRunNote } = await import("../gw/local.mjs");
  const received = [], privateNotes = [];
  const publicRun = { emit: event => received.push(event) };
  const privateRun = { localNote: key => privateNotes.push(key) };
  localRunAttach(publicRun);
  localRunAttach(privateRun);
  localRunNote("prefill", "private-progress");
  localRunNote("crash", "private-error");
  assert.deepEqual(received, []);
  assert.deepEqual(privateNotes, ["prefill", "crash"]);
  privateRun.ended = true;
  localRunNote("prefill", "public-progress");
  assert.equal(received[0].text, "public-progress");
  publicRun.ended = true;
});
