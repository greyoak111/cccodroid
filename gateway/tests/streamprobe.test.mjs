// 临时 compact 断流探针：只记录生命周期与 SSE 状态，秘密值不得落记录。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { sseRepairer, startStreamFix, fixedBaseUrl, STREAMFIX, STREAM_PROBE_HOOKS } from "../gw/streamfix.mjs";

const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const START = ev({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", content: [], usage: { input_tokens: 5, output_tokens: 1 } } });
const textBlock = (i, s) => ev({ type: "content_block_start", index: i, content_block: { type: "text", text: "" } })
  + ev({ type: "content_block_delta", index: i, delta: { type: "text_delta", text: s } });

test("探针快照能指出半开内容块，且不包含正文", () => {
  const f = sseRepairer();
  f.feed(START + textBlock(0, "SECRET-SNAPSHOT-TEXT"));
  const s = f.snapshot();
  assert.equal(s.started, true);
  assert.equal(s.gotMsgStop, false);
  assert.equal(s.openBlocks, 1);
  assert.equal(s.lastEvent, "content_block_delta");
  assert.ok(s.outBytes > 0);
  assert.ok(!JSON.stringify(s).includes("SECRET-SNAPSHOT-TEXT"));
});

test("探针开启时完整 SSE 仍逐字节转发", async () => {
  const full = START + textBlock(0, "完整正文")
    + ev({ type: "content_block_stop", index: 0 })
    + ev({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } })
    + ev({ type: "message_stop" });
  const got = [];
  const hook = (r) => got.push(r);
  const old = process.env.CCAPP_STREAM_PROBE;
  process.env.CCAPP_STREAM_PROBE = "1";
  STREAM_PROBE_HOOKS.push(hook);
  const up = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(full);
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  STREAMFIX.server = null; STREAMFIX.port = 0;
  startStreamFix();
  while (!STREAMFIX.port) await new Promise((r) => setTimeout(r, 10));
  try {
    const base = fixedBaseUrl(`http://127.0.0.1:${up.address().port}/complete`);
    const r = await fetch(base + "/v1/messages", { method: "POST", body: "{}" });
    assert.equal(await r.text(), full);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !got.some((x) => x.event === "downstream_close")) await new Promise((r) => setTimeout(r, 10));
    assert.equal(got.find((x) => x.event === "finish")?.result, "end");
    assert.equal(got.find((x) => x.event === "finish")?.sse.gotMsgStop, true);
    assert.equal(got.find((x) => x.event === "finish")?.sse.openBlocks, 0);
    assert.equal(got.find((x) => x.event === "downstream_close")?.finished, true);
  } finally {
    if (old === undefined) delete process.env.CCAPP_STREAM_PROBE;
    else process.env.CCAPP_STREAM_PROBE = old;
    const i = STREAM_PROBE_HOOKS.indexOf(hook);
    if (i >= 0) STREAM_PROBE_HOOKS.splice(i, 1);
    up.closeAllConnections(); up.close();
    STREAMFIX.server.closeAllConnections(); STREAMFIX.server.close();
  }
});

test("端到端探针：上游在半开块中断可定位，头值和双方正文均不落记录", async () => {
  const MARKER = "SECRET-STREAM-VALUE-9f27c1";
  const got = [];
  const hook = (r) => got.push(r);
  const old = process.env.CCAPP_STREAM_PROBE;
  process.env.CCAPP_STREAM_PROBE = "1";
  STREAM_PROBE_HOOKS.push(hook);
  const up = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(START + textBlock(0, MARKER));
    setTimeout(() => res.socket.destroy(), 40).unref();
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  STREAMFIX.server = null; STREAMFIX.port = 0;
  startStreamFix();
  while (!STREAMFIX.port) await new Promise((r) => setTimeout(r, 10));
  try {
    const base = fixedBaseUrl(`http://127.0.0.1:${up.address().port}/probe`);
    const r = await fetch(base + "/v1/messages", {
      method: "POST",
      body: JSON.stringify({ prompt: MARKER }),
      headers: { "x-api-key": MARKER, "x-probe-request-id": "request-1" },
      signal: AbortSignal.timeout(3000),
    });
    await assert.rejects(r.text());
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !(got.some((x) => x.event === "upstream_close") && got.some((x) => x.event === "downstream_close")))
      await new Promise((r) => setTimeout(r, 10));

    assert.equal(new Set(got.map((x) => x.id)).size, 1, "同一条流使用同一个探针序号");
    const request = got.find((x) => x.event === "request");
    assert.ok(request.headerNames.includes("x-api-key"));
    assert.ok(request.headerNames.includes("x-probe-request-id"));
    assert.ok(got.find((x) => x.event === "upload_end")?.requestBytes > 0);
    assert.deepEqual(got.find((x) => x.event === "response")?.status, 200);
    assert.equal(got.find((x) => x.event === "response")?.sse, true);
    assert.equal(got.find((x) => x.event === "upstream_close")?.complete, false);
    assert.equal(got.find((x) => x.event === "finish")?.result, "disconnect");
    assert.equal(got.find((x) => x.event === "finish")?.sse.openBlocks, 1);
    assert.equal(got.find((x) => x.event === "downstream_close")?.finished, false);
    assert.ok(!JSON.stringify(got).includes(MARKER), "任何头值、请求正文或 SSE 正文都不得进入探针");
  } finally {
    if (old === undefined) delete process.env.CCAPP_STREAM_PROBE;
    else process.env.CCAPP_STREAM_PROBE = old;
    const i = STREAM_PROBE_HOOKS.indexOf(hook);
    if (i >= 0) STREAM_PROBE_HOOKS.splice(i, 1);
    up.closeAllConnections(); up.close();
    STREAMFIX.server.closeAllConnections(); STREAMFIX.server.close();
  }
});
