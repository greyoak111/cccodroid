// 0.6.9 审计：运行链路 P1-4（权限确认无人答）、P1-6（事件处理 / 收尾抛错）、195-T.1（子孙攥着管道 close 不来）
// 用假 ACP CLI 驱动真实 startRun
import { PATHS } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createAcpMock } from "./fixtures/acp-mock.mjs";

process.env.CCAPP_PERM_WAIT_MS = "400";      // 权限确认超时改短（run.mjs 加载时读）
process.env.CCAPP_IDLE_CLOSE_MS = "800";     // 空闲收尾改短（同上）
process.env.GEMINI_API_KEY = "fixture-only-do-not-forward";
const home = process.env.CCAPP_HOME;
const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "a0610-run-"));
const providerFile = path.join(home, "ccapp-providers.json");
const PID = "custom-a0610run";
const hadProviders = fs.existsSync(providerFile) ? fs.readFileSync(providerFile) : null;
fs.writeFileSync(providerFile, JSON.stringify({ active: PID, providers: {
  [PID]: { label: "Fixture", baseUrl: "https://fixture.example.invalid", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "fixture-model", fallbackModels: [{ id: "fixture-model" }] },
  "custom-a0610slow": { label: "Slow", baseUrl: "https://slow.example.invalid", modelsUrl: "https://slow.example.invalid/v1/models", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "slow-model" },
} }));
const mock = createAcpMock(root);
const previousPaths = { agy: PATHS.agy };
PATHS.agy = mock.cli;
const { startRun } = await import("../gw/run.mjs");
const { RUNS } = await import("../gw/runs.mjs");
const { onPublish } = await import("../gw/bus.mjs");
const { SETTINGS } = await import("../gw/settings-store.mjs");
const events = [];
const off = onPublish((ev) => events.push(ev));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture must not send a request"); };
const prevMode = SETTINGS.permissionMode;
after(() => {
  off();
  globalThis.fetch = originalFetch;
  SETTINGS.permissionMode = prevMode;
  Object.assign(PATHS, previousPaths);
  if (hadProviders) fs.writeFileSync(providerFile, hadProviders); else fs.rmSync(providerFile, { force: true });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
const endOf = (id) => events.find((e) => e.type === "run_end" && e.runId === id);
async function until(f, ms = 15000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("等不到"); await new Promise((r) => setTimeout(r, 30)); } }

test("P1-6：一条事件处理时抛错（null 事件）→ 只跳过这条，这一轮照常答完", async () => {
  mock.setScript({ turns: [[{ raw: "null" }, { reply: { stopReason: "end_turn" } }]] });
  await startRun({ id: "a0610-null", message: "fixture", cwd: root });
  await until(() => endOf("a0610-null"));
  const e = endOf("a0610-null");
  assert.equal(!!e.failed, false, JSON.stringify(e));
  assert.equal(e.subtype, "success");
});

test("P1-4：权限确认一直没人答 → 到点按拒绝并停止处理，卡片收掉", async () => {
  SETTINGS.permissionMode = "default";
  mock.setScript({
    turns: [[{ perm: { rpcId: "p14", toolCall: { kind: "run_command", title: "Bash", toolCallId: "tu-1", rawInput: { command: "echo hi" } } } }, { delayMs: 200 }]],
  });
  await startRun({ id: "a0610-perm", message: "fixture", cwd: root, permissionMode: "default" });
  await until(() => events.some((e) => e.type === "perm_request" && e.runId === "a0610-perm"));
  const reqId = events.find((e) => e.type === "perm_request" && e.runId === "a0610-perm").id;
  await until(() => events.some((e) => e.type === "perm_resolved" && e.id === reqId), 5000);
  const r = events.find((e) => e.type === "perm_resolved" && e.id === reqId);
  assert.equal(r.behavior, "deny");
  assert.equal(r.interrupt, true);
  await until(() => endOf("a0610-perm"));
});

test("195-W.3：空闲轮次收尾定时器在跑时插话 → 定时器撤掉，stdin 不被关", async () => {
  mock.setScript({
    turns: [
      [{ reply: { stopReason: "end_turn" } }],
      [{ delayMs: 1400 }, { reply: { stopReason: "end_turn" } }],
    ],
  });
  const watch = onPublish((ev) => {
    if (ev.runId === "a0610-idle" && ev.type === "init") {
      const r = RUNS.get("a0610-idle");
      if (r) r.bgTasks = 1;
    }
  });
  try {
    await startRun({ id: "a0610-idle", message: "fixture", cwd: root });
    await until(() => { const r = RUNS.get("a0610-idle"); return r && r.idle && r.idleClose; }, 8000);
    const r = RUNS.get("a0610-idle");
    assert.equal(r.inject({ id: "inj-1", message: "接着做", cid: null }), true);
    assert.equal(r.idleClose, null, "插话立即清掉空闲定时器");
    await new Promise((ok) => setTimeout(ok, 1000));       // 过了 800ms 的收尾点
    assert.equal(r.inputOpen, true, "插话之后 stdin 不该被收尾定时器关掉");
    r.bgTasks = 0;
    await until(() => endOf("a0610-idle"), 10000);
  } finally { watch(); }
});

test("199 11-07：敏感操作批准一次只放行同一个目标——同类别的另一个密钥照样问；读屏这类设备操作仍按类别", async () => {
  SETTINGS.permissionMode = "default";
  mock.setScript({
    turns: [[
      { perm: { id: "k-a", rpcId: "k-a", toolCall: { kind: "read_file", title: "Read", toolCallId: "tu-ka", rawInput: { file_path: "~/.ssh/a.json" } } } },
      { perm: { id: "k-c", rpcId: "k-c", toolCall: { kind: "read_file", title: "Read", toolCallId: "tu-kc", rawInput: { file_path: "~/.ssh/a.json" } } } },
      { perm: { id: "k-b", rpcId: "k-b", toolCall: { kind: "read_file", title: "Read", toolCallId: "tu-kb", rawInput: { file_path: "/x/home/.gateway-token" } } } },
      { perm: { id: "d-a", rpcId: "d-a", toolCall: { kind: "tool", title: "mcp__device__screen_tap", toolCallId: "tu-da", rawInput: {} } } },
      { perm: { id: "d-b", rpcId: "d-b", toolCall: { kind: "tool", title: "mcp__device__screen_read", toolCallId: "tu-db", rawInput: {} } } },
      { reply: { stopReason: "end_turn" } },
    ]],
  });
  await startRun({ id: "a0610-guardkey", message: "fixture", cwd: root, permissionMode: "default" });
  const asked = (suffix) => events.some((e) => e.type === "perm_request" && e.id === "acp-" + suffix && e.runId === "a0610-guardkey");
  await until(() => asked("k-a"));
  RUNS.get("a0610-guardkey").answerPerm("acp-k-a", { behavior: "allow" });
  await until(() => asked("k-b"), 5000);
  RUNS.get("a0610-guardkey").answerPerm("acp-k-b", { behavior: "allow" });
  await until(() => asked("d-a"), 5000);
  RUNS.get("a0610-guardkey").answerPerm("acp-d-a", { behavior: "allow" });
  await until(() => endOf("a0610-guardkey"), 10000);
  assert.equal(asked("k-c"), false, "同一个目标不再问");
  assert.equal(asked("k-b"), true, "同类别的另一个密钥要问");
  assert.equal(asked("d-b"), false, "读屏点按一连串按类别放行");
});

test("200-S-10：提醒没送到模型（没答完就退出）放回去，下一轮再带；定时任务不取不分会话的提醒；答完才算交出去", async () => {
  const { tamperNote, tamperRecord } = await import("../gw/tamper.mjs");
  const { putPathNote, takePathNote } = await import("../gw/pathnote.mjs");
  tamperNote();
  tamperRecord("runtime", ["s10-probe.json"]);
  const sid = crypto.randomUUID();
  putPathNote(sid, "Path note: s10");
  mock.setScript({ sessionId: sid, turns: [[{ exitCode: 1 }]] });
  await startRun({ id: "a0610-s10a", message: "fixture", cwd: root, sessionId: sid });
  await until(() => endOf("a0610-s10a"));
  assert.equal(endOf("a0610-s10a").failed, true);
  mock.setScript({ sessionId: sid, turns: [[{ reply: { stopReason: "end_turn" } }]] });
  await startRun({ id: "a0610-s10b", message: "fixture", cwd: root, sessionId: sid, unattended: true });
  await until(() => endOf("a0610-s10b"));
  assert.equal(takePathNote(sid), "", "同一会话的路径提醒：定时任务那轮答完就交出去了");
  assert.match(tamperNote(), /s10-probe\.json/, "失败那轮放回来了，定时任务那轮没取");
});

test("200-7-07：起进程前的等待（这里是拉另一家的模型清单）还没回来时点停止 → 立刻收尾，不等它，也不再起进程", async () => {
  const { abortRun } = await import("../gw/queue.mjs");
  let release;
  const prev = globalThis.fetch;
  globalThis.fetch = () => new Promise((_, rej) => { release = () => rej(new Error("late")); });
  try {
    mock.setScript({ markerFile: path.join(root, "ran-707"), turns: [[{ reply: { stopReason: "end_turn" } }]] });
    const p = startRun({ id: "a0610-707", message: "fixture", cwd: root, pin: { provider: "custom-a0610slow" } });
    await until(() => release);
    const t0 = Date.now();
    abortRun(RUNS.get("a0610-707"));
    await until(() => endOf("a0610-707"), 2000);
    assert.ok(Date.now() - t0 < 1000, "不等那个请求回来");
    release();
    await p;
    assert.equal(events.filter((e) => e.type === "run_end" && e.runId === "a0610-707").length, 1);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fs.existsSync(path.join(root, "ran-707")), false, "等待回来后不再起进程");
  } finally { globalThis.fetch = prev; }
});

test("200-7-08：换厂商时桥还没换完上游 → 新起的轮次等它换完再起进程", async () => {
  const { beginBridgeSwitch } = await import("../gw/agy.mjs");
  const done = beginBridgeSwitch();
  mock.setScript({ markerFile: path.join(root, "ran-708"), turns: [[{ reply: { stopReason: "end_turn" } }]] });
  const p = startRun({ id: "a0610-708", message: "fixture", cwd: root });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(fs.existsSync(path.join(root, "ran-708")), false, "换完之前不起");
  done();
  await p;
  await until(() => endOf("a0610-708"));
  assert.equal(endOf("a0610-708").subtype, "success");
});

test("195-K.1：指定的工作目录不在了 → 这一轮不跑、报出来，不悄悄换到工作区", async () => {
  mock.setScript({ markerFile: path.join(root, "ran-k1"), turns: [[{ reply: { stopReason: "end_turn" } }]] });
  await startRun({ id: "a0610-k1", message: "fixture", cwd: path.join(root, "gone-dir") });
  await until(() => endOf("a0610-k1"));
  assert.equal(endOf("a0610-k1").failed, true);
  assert.ok(events.some((e) => e.type === "error" && /gone-dir/.test(e.message || "")));
  assert.equal(fs.existsSync(path.join(root, "ran-k1")), false);
});

test("195-O.1/O.4：接口账本跟着运行中的计量记", async () => {
  const P = await import("../gw/providers.mjs");
  const tok = () => P._billForTest.billOf(PID).tok.reduce((a, r) => [a[0] + r[1], a[1] + r[2], a[2] + r[3]], [0, 0, 0]);
  const t0 = tok();
  mock.setScript({
    turns: [[{
      reply: { stopReason: "end_turn", usage: { inputTokens: 107, cachedReadTokens: 40, outputTokens: 35 } },
    }]],
  });
  await startRun({ id: "a0610-o1", message: "fixture", cwd: root });
  await until(() => endOf("a0610-o1"));
  const t1 = tok();
  assert.deepEqual([t1[0] - t0[0], t1[1] - t0[1], t1[2] - t0[2]], [107, 35, 40]);
});

test("195-R.1：「继续」那轮没答出来 → 中断记录留着（卡片还在）；答出来了才撤", async () => {
  const Q = await import("../gw/queue.mjs");
  const sid = crypto.randomUUID();
  Q.setInterrupted([{ id: "r1-intr", sessionId: sid, text: "x", startedAt: 1 }]);
  mock.setScript({ sessionId: sid, turns: [[{ exitCode: 1 }]] });
  await startRun({ id: "a0610-r1a", message: "fixture", cwd: root, sessionId: sid });
  await until(() => endOf("a0610-r1a"));
  assert.ok(Q.INTERRUPTED.some((e) => e.id === "r1-intr"), "没答出来：留着");
  mock.setScript({ sessionId: sid, turns: [[{ reply: { stopReason: "end_turn" } }]] });
  await startRun({ id: "a0610-r1b", message: "fixture", cwd: root, sessionId: sid });
  await until(() => endOf("a0610-r1b"));
  assert.ok(!Q.INTERRUPTED.some((e) => e.id === "r1-intr"), "答出来了：撤掉");
});

test("F6：首字前分段——起进程发「启动中」，agy session 就绪后发「连接中」(from init)，只发一次", async () => {
  const sid = crypto.randomUUID();
  mock.setScript({
    initDelayMs: 200,
    sessionId: sid,
    turns: [[{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } }, { reply: { stopReason: "end_turn" } }]],
  });
  await startRun({ id: "a0610-phase", message: "fixture", cwd: root });
  await until(() => endOf("a0610-phase"));
  const ph = events.filter((e) => e.runId === "a0610-phase" && e.type === "phase").map((e) => e.phase + (e.from ? "@" + e.from : ""));
  assert.deepEqual(ph.slice(0, 3), ["boot", "connect@init", "wait"]);
  assert.equal(ph.filter((p) => p === "connect@init").length, 1, "第二次 init 不再发");
  const run = events.findIndex((e) => e.runId === "a0610-phase" && e.type === "run_start"), boot = events.findIndex((e) => e.runId === "a0610-phase" && e.phase === "boot");
  assert.ok(run >= 0 && boot > run, "run_start 在前，boot 在后");
});

test("195-T.1：agy 退出了、后台子孙还攥着输出管道 → 5 秒后自己收尾，不永远「生成中」", async () => {
  mock.setScript({
    turns: [[{ holdPipeMs: 8000 }, { reply: { stopReason: "end_turn" } }]],
  });
  const t0 = Date.now();
  await startRun({ id: "a0610-held", message: "fixture", cwd: root });
  await until(() => endOf("a0610-held"), 12000);
  assert.ok(Date.now() - t0 < 12000);
  assert.equal(endOf("a0610-held").subtype, "success");
});

