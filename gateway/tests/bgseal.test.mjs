// 答完了、只剩后台空闲窗口时的输入 / 斜杠命令插话：用假 ACP CLI 驱动真实 startRun + queue
import { PATHS } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { createAcpMock } from "./fixtures/acp-mock.mjs";

process.env.CCAPP_IDLE_CLOSE_MS = "1500";
process.env.GEMINI_API_KEY = "fixture-only-do-not-forward";
process.env.GOOGLE_API_KEY = "fixture-only-do-not-forward";
const home = process.env.CCAPP_HOME;
const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "bgseal-"));
const providerFile = path.join(home, "ccapp-providers.json");
const PID = "custom-bgseal";
fs.writeFileSync(providerFile, JSON.stringify({ active: PID, providers: {
  [PID]: { label: "Fixture", baseUrl: "https://fixture.example.invalid", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "fixture-model", fallbackModels: [{ id: "fixture-model" }] },
} }));
fs.mkdirSync(PATHS.projects, { recursive: true });
const mock = createAcpMock(root);
const previousPaths = { agy: PATHS.agy };
PATHS.agy = mock.cli;
const { startRun, routeRun } = await import("../gw/run.mjs");
const { enqueue, abortRun, routeQueue, QUEUE } = await import("../gw/queue.mjs");
const { RUNS } = await import("../gw/runs.mjs");
const { NEXT } = await import("../gw/http.mjs");
const { onPublish } = await import("../gw/bus.mjs");
const events = [];
const off = onPublish((ev) => events.push(ev));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture must not send a request"); };
const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  for (const r of [routeQueue, routeRun]) if ((await r(req, res, u, u.pathname)) !== NEXT) return;
  res.writeHead(404).end();
});
await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
const post = async (p, b) => { const r = await originalFetch(`http://127.0.0.1:${srv.address().port}${p}`, { method: "POST", body: JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
after(() => {
  off();
  srv.close();
  for (const r of RUNS.values()) abortRun(r);
  QUEUE.length = 0;
  globalThis.fetch = originalFetch;
  Object.assign(PATHS, previousPaths);
  fs.rmSync(providerFile, { force: true });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
const endOf = (id) => events.find((e) => e.type === "run_end" && e.runId === id);
async function until(f, ms = 15000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("等不到"); await new Promise((r) => setTimeout(r, 30)); } }

const watchBg = (runId, list = [{ id: "t0", desc: "tunnel" }]) => onPublish((ev) => {
  if (ev.runId === runId && ev.type === "init") {
    const r = RUNS.get(runId);
    if (r) { r.bgTasks = list.length; r.bgList = list; }
  }
});

test("空闲窗口仍有后台标志：输入保持打开，新消息可直接插进 ACP 会话", async () => {
  const s = crypto.randomUUID();
  mock.setScript({
    sessionId: s,
    turns: [
      [{ reply: { stopReason: "end_turn" } }],
      [{ delayMs: 200 }, { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } }, { reply: { stopReason: "end_turn" } }],
    ],
  });
  const w = watchBg("rbg-race");
  try {
    await startRun({ id: "rbg-race", message: "fixture", cwd: root });
    const run = RUNS.get("rbg-race");
    await until(() => run?.idle && run.bgTasks === 1);
    assert.equal(run.inputOpen, true);
    const it = enqueue({ message: "来", sessionId: s });
    assert.equal(it.injected, true, "答完了只剩后台任务：消息直接插进去");
    abortRun(run);
    await until(() => endOf("rbg-race"));
  } finally { w(); }
});

test("输入已经关了：立即发送先 retired 结束当前轮再重发，排着的不挂起", async () => {
  const s = crypto.randomUUID();
  mock.setScript({ sessionId: s, turns: [[{ reply: { stopReason: "end_turn" } }]] });
  const w = watchBg("rbg-seal");
  try {
    await startRun({ id: "rbg-seal", message: "fixture", cwd: root });
    const run = RUNS.get("rbg-seal");
    await until(() => run?.idle && run.bgTasks === 1);
    run.inputOpen = false;
    const it = enqueue({ message: "来", sessionId: s });
    assert.equal(!!it.injected, false);
    assert.ok(QUEUE.includes(it), "插不进去就排着");
    mock.setScript({ sessionId: s, turns: [[{ reply: { stopReason: "end_turn" } }]] });
    const r = await post("/api/queue/promote", { id: it.id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await until(() => endOf("rbg-seal"));
    assert.equal(endOf("rbg-seal").retired, true, "回答是完整的：标 retired，界面不报「已中断」");
    await until(() => endOf(it.id));
    assert.equal(!!endOf(it.id).failed, false, JSON.stringify(endOf(it.id)));
  } finally { w(); }
});

test("输入已关时点后台任务的停止：不再报「已经结束了」，整轮结束", async () => {
  const s = crypto.randomUUID();
  mock.setScript({ sessionId: s, turns: [[{ reply: { stopReason: "end_turn" } }]] });
  const w = watchBg("rbg-stop", [{ id: "t0", desc: "tunnel" }]);
  try {
    await startRun({ id: "rbg-stop", message: "fixture", cwd: root });
    const run = RUNS.get("rbg-stop");
    await until(() => run?.idle && run.bgTasks === 1);
    run.inputOpen = false;
    const r = await post("/api/task/stop", { runId: "rbg-stop", taskId: "t0" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await until(() => endOf("rbg-stop"));
    assert.equal(endOf("rbg-stop").retired, true);
  } finally { w(); }
});

test("ACP 运行态 stopTask 返回 false；输入开着时 /api/task/stop 返回 409", async () => {
  const s = crypto.randomUUID();
  mock.setScript({ sessionId: s, turns: [[{ reply: { stopReason: "end_turn" } }]] });
  const w = watchBg("rbg-sticky");
  try {
    await startRun({ id: "rbg-sticky", message: "fixture", cwd: root });
    const run = RUNS.get("rbg-sticky");
    await until(() => run?.idle && run.bgTasks === 1);
    assert.equal(run.stopTask("t0"), false);
    const r = await post("/api/task/stop", { runId: "rbg-sticky", taskId: "t0" });
    assert.equal(r.status, 409);
    abortRun(run);
    await until(() => endOf("rbg-sticky"));
  } finally { w(); }
});

test("斜杠命令：空闲时直接插进 ACP prompt，原文发送不加系统提醒，之后普通消息照常插", async () => {
  const s = crypto.randomUUID();
  mock.setScript({
    sessionId: s,
    turns: [
      [{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } }, { reply: { stopReason: "end_turn" } }],
      [{ delayMs: 80 }, { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacted" } } }, { reply: { stopReason: "end_turn" } }],
      [{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "next" } } }, { reply: { stopReason: "end_turn" } }],
    ],
  });
  const w = watchBg("rslash", [{ id: "t0", desc: "server" }]);
  try {
    await startRun({ id: "rslash", message: "fixture", cwd: root });
    const run = RUNS.get("rslash");
    await until(() => run?.idle && run.bgTasks === 1);
    const it = enqueue({ message: "/compact", sessionId: s });
    assert.equal(it.injected, true, "空闲时斜杠命令直接插进去");
    assert.equal(QUEUE.includes(it), false);
    assert.equal(run.idle, false, "送进去就算新的一轮");
    const mine = () => events.filter((e) => e.runId === "rslash");
    const iInj = mine().findIndex((e) => e.type === "inject" && e.text === "/compact");
    assert.ok(iInj >= 0, "写进去就发 inject");
    assert.ok(mine().findIndex((e) => e.type === "run_busy") > iInj, "先画消息再报生成中");
    await until(() => run.idle && run.slashFlight.length === 0);
    const prompts = mock.readRecord()?.prompts || [];
    assert.equal(prompts.length >= 2, true);
    const slashPromptText = prompts[1].prompt.map((b) => b.text || "").join("");
    assert.equal(slashPromptText, "/compact", "命令原样发进 ACP prompt，不带系统提醒");
    const it2 = enqueue({ message: "接着说", sessionId: s });
    assert.equal(it2.injected, true);
    abortRun(run);
    await until(() => endOf("rslash"));
  } finally { w(); }
});

test("斜杠命令：生成中排队；本地命令（/model 等）及无人值守轮次空闲时不插", async () => {
  const s = crypto.randomUUID();
  mock.setScript({ sessionId: s, turns: [[{ hold: true }]] });
  await startRun({ id: "rslash-busy", message: "fixture", cwd: root });
  const run = RUNS.get("rslash-busy");
  await until(() => run?.inputOpen && run.inject && run.sessionId === s && !run.idle);
  const a = enqueue({ message: "/compact", sessionId: s, mode: "inject" });
  assert.equal(!!a.injected, false, "生成中不插斜杠命令");
  assert.ok(QUEUE.includes(a));
  QUEUE.splice(QUEUE.indexOf(a), 1);
  abortRun(run);
  await until(() => endOf("rslash-busy"));

  const s2 = crypto.randomUUID();
  mock.setScript({ sessionId: s2, turns: [[{ reply: { stopReason: "end_turn" } }]] });
  const w2 = watchBg("rslash-local", [{ id: "t0", desc: "server" }]);
  try {
    await startRun({ id: "rslash-local", message: "fixture", cwd: root });
    const run2 = RUNS.get("rslash-local");
    await until(() => run2?.idle && run2.bgTasks === 1);
    for (const m of ["/model fixture-model", "/MODEL fixture-model", "/effort high", "/autocompact 50"]) {
      const b = enqueue({ message: m, sessionId: s2 });
      assert.equal(!!b.injected, false, m);
      QUEUE.splice(QUEUE.indexOf(b), 1);
    }
    run2.unattended = true;
    const c = enqueue({ message: "/compact", sessionId: s2 });
    assert.equal(!!c.injected, false, "无人值守的轮次不收命令");
    QUEUE.splice(QUEUE.indexOf(c), 1);
    abortRun(run2);
    await until(() => endOf("rslash-local"));
  } finally { w2(); }
});

test("普通消息以 <local-command- 开头时照常送达并结束；斜杠在途崩溃时挂起退回队首", async () => {
  const s = crypto.randomUUID();
  const t = "<local-command-stdout>报错原文</local-command-stdout> 这是什么意思";
  mock.setScript({
    sessionId: s,
    turns: [
      [{ delayMs: 80 }, { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } }, { reply: { stopReason: "end_turn" } }],
      [{ reply: { stopReason: "end_turn" } }],
    ],
  });
  await startRun({ id: "rslash-fake", message: "fixture", cwd: root });
  const run = RUNS.get("rslash-fake");
  await until(() => run?.inputOpen && run.inject && run.sessionId === s && !run.idle);
  assert.equal(enqueue({ message: t, sessionId: s, mode: "inject" }).injected, true);
  await until(() => events.some((e) => e.runId === "rslash-fake" && e.type === "inject" && e.text === t));
  await until(() => endOf("rslash-fake"));
  assert.equal(run.pendingInject.length, 0);

  const s2 = crypto.randomUUID();
  mock.setScript({
    sessionId: s2,
    turns: [
      [{ reply: { stopReason: "end_turn" } }],
      [{ delayMs: 120 }, { exitCode: 1 }],
    ],
  });
  const w2 = watchBg("rslash-lost", [{ id: "t0", desc: "server" }]);
  try {
    await startRun({ id: "rslash-lost", message: "fixture", cwd: root });
    const run2 = RUNS.get("rslash-lost");
    await until(() => run2?.idle && run2.bgTasks === 1);
    const it = enqueue({ message: "/compact", sessionId: s2 });
    assert.equal(it.injected, true);
    const mark = JSON.parse(fs.readFileSync(path.join(home, "ccapp-run-mark.json"), "utf8"));
    assert.ok(mark.queue.some((q) => q.id === it.id && q.held), "在途的命令进了落盘快照，挂起");
    await until(() => endOf("rslash-lost"));
    const back = QUEUE.find((q) => q.id === it.id);
    assert.ok(back && back.held && !back.injected, "退回队首、挂起等用户点");
    QUEUE.splice(QUEUE.indexOf(back), 1);
  } finally { w2(); }
});
