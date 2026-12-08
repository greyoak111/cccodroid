// 权限确认与后台空闲态竞态 + 前端漏收自愈回归测试（ACP 版）：
//   1. idleClose 窗口收到主会话 session/request_permission：撤掉 idleClose、主会话切回 busy、inputOpen 保持打开；
//   2. 后台子代理在空闲窗口发出 session/request_permission：不关 inputOpen，答完恢复倒计时收尾；
//   3. inputOpen 已关闭后收到迟到的 session/request_permission：不挂幽灵权限卡、不广播 perm_request；
//   4. 前端漏收 perm_request 时由 applyState / endReplay 按 srv.run.perms 补画，pendingPerms 认 srv.run.id。
import { PATHS } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import vm from "node:vm";
import { createAcpMock } from "./fixtures/acp-mock.mjs";

process.env.CCAPP_IDLE_CLOSE_MS = "800";
process.env.GEMINI_API_KEY = "fixture-only-do-not-forward";
process.env.GOOGLE_API_KEY = "fixture-only-do-not-forward";

const home = process.env.CCAPP_HOME;
const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "perm-sync-"));
const providerFile = path.join(home, "ccapp-providers.json");
const PID = "custom-permsync";
const hadProviders = fs.existsSync(providerFile) ? fs.readFileSync(providerFile) : null;
fs.writeFileSync(providerFile, JSON.stringify({
  active: PID,
  providers: {
    [PID]: { label: "Fixture", baseUrl: "https://fixture.example.invalid", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "fixture-model", fallbackModels: [{ id: "fixture-model" }] },
  },
}));
fs.mkdirSync(PATHS.projects, { recursive: true });
const mock = createAcpMock(root);
const previousPaths = { agy: PATHS.agy };
PATHS.agy = mock.cli;

const { startRun } = await import("../gw/run.mjs");
const { abortRun, QUEUE } = await import("../gw/queue.mjs");
const { RUNS } = await import("../gw/runs.mjs");
const { onPublish } = await import("../gw/bus.mjs");
const { SETTINGS } = await import("../gw/settings-store.mjs");

const events = [];
const off = onPublish((ev) => events.push(ev));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture must not send a request"); };

after(() => {
  off();
  for (const r of RUNS.values()) abortRun(r);
  QUEUE.length = 0;
  globalThis.fetch = originalFetch;
  Object.assign(PATHS, previousPaths);
  if (hadProviders) fs.writeFileSync(providerFile, hadProviders); else fs.rmSync(providerFile, { force: true });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const endOf = (id) => events.find((e) => e.type === "run_end" && e.runId === id);
async function until(f, ms = 15000) {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw new Error("等不到");
    await new Promise((r) => setTimeout(r, 30));
  }
}

const askTool = (rpcId, extraToolCall = {}) => ({
  rpcId,
  toolCall: { kind: "ask_user_question", title: "AskUserQuestion", toolCallId: "tu-" + rpcId, rawInput: { questions: [{ question: "继续？", options: [{ label: "是" }] }] }, ...extraToolCall },
});

const watchBg = (runId) => onPublish((ev) => {
  if (ev.runId === runId && ev.type === "init") {
    const r = RUNS.get(runId);
    if (r) r.bgTasks = 1;
  }
});

test("空闲收尾倒计时期间收到主会话 session/request_permission：撤掉 idleClose、切回 busy、inputOpen 保持打开", async () => {
  SETTINGS.permissionMode = "default";
  const s = crypto.randomUUID();
  mock.setScript({
    sessionId: s,
    turns: [[{ reply: { stopReason: "end_turn" } }]],
    afterTurns: [[{ delayMs: 250, perm: askTool("req-idle-1") }]],
  });
  const w = watchBg("r-idle-ctl");
  try {
    await startRun({ id: "r-idle-ctl", message: "fixture", cwd: root, permissionMode: "default" });
    const run = RUNS.get("r-idle-ctl");
    await until(() => events.some((e) => e.type === "perm_request" && e.id === "acp-req-idle-1"));
    assert.equal(run.idle, false, "主会话控制请求应切回忙碌");
    assert.equal(run.idleClose, null, "idleClose 必须被清除");
    assert.ok(events.some((e) => e.runId === "r-idle-ctl" && e.type === "run_busy"), "应广播 run_busy");
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(run.inputOpen, true);
    assert.equal(run.answerPerm("acp-req-idle-1", { behavior: "allow", answers: { "继续？": "是" } }), true);
    abortRun(run);
    await until(() => endOf("r-idle-ctl"));
  } finally { w(); }
});

test("子代理在空闲收尾窗口发出权限请求：等待时不关 inputOpen，答完后恢复倒计时收尾", async () => {
  SETTINGS.permissionMode = "default";
  const s = crypto.randomUUID();
  mock.setScript({
    sessionId: s,
    turns: [[{ reply: { stopReason: "end_turn" } }]],
    afterTurns: [[{ delayMs: 250, perm: askTool("req-sub-1", { agent_id: "ag-1" }) }]],
  });
  const w = onPublish((ev) => {
    if (ev.runId === "r-sub-ctl" && ev.type === "init") {
      const r = RUNS.get("r-sub-ctl");
      if (r) r.bgTasks = 1;
    } else if (ev.runId === "r-sub-ctl" && ev.type === "run_idle") {
      const r = RUNS.get("r-sub-ctl");
      if (r) r.bgTasks = 0;
    }
  });
  try {
    await startRun({ id: "r-sub-ctl", message: "fixture", cwd: root, permissionMode: "default" });
    const run = RUNS.get("r-sub-ctl");
    await until(() => events.some((e) => e.type === "perm_request" && e.id === "acp-req-sub-1"));
    assert.equal(run.idle, true, "后台子代理不强行把主会话切回忙碌");
    assert.equal(run.idleClose, null, "等待确认期间不该留着 idleClose");
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(run.inputOpen, true, "等待确认超过 IDLE_CLOSE_MS 时 inputOpen 保持打开");
    assert.equal(run.answerPerm("acp-req-sub-1", { behavior: "deny" }), true);
    await until(() => !run.inputOpen, 5000);
    abortRun(run);
    await until(() => endOf("r-sub-ctl"));
  } finally { w(); }
});

test("inputOpen 已关闭后收到迟到的权限请求：不挂幽灵权限卡、不广播 perm_request", async () => {
  SETTINGS.permissionMode = "default";
  const s = crypto.randomUUID();
  mock.setScript({
    sessionId: s,
    closeDelayMs: 1200,
    turns: [[{ reply: { stopReason: "end_turn" } }]],
    afterTurns: [[{ delayMs: 950, perm: { ...askTool("req-closed-1"), noWait: true } }]],
  });
  const w = watchBg("r-closed-ctl");
  try {
    await startRun({ id: "r-closed-ctl", message: "fixture", cwd: root, permissionMode: "default" });
    const run = RUNS.get("r-closed-ctl");
    await until(() => !run.inputOpen, 5000);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(run.perms.has("acp-req-closed-1"), false, "inputOpen 已关不应写入 run.perms");
    assert.equal(events.some((e) => e.type === "perm_request" && e.id === "acp-req-closed-1"), false, "inputOpen 已关不应广播 perm_request");
    await until(() => endOf("r-closed-ctl"), 5000);
  } finally { w(); }
});

// ── 前端：权限卡漏收自愈与 FIND-042 守卫 ──
const src03 = fs.readFileSync(new URL("../web/app/03-perm-status.js", import.meta.url), "utf8");
const src04 = fs.readFileSync(new URL("../web/app/04-session-flow.js", import.meta.url), "utf8");
const cut = (s, a, b) => {
  const i = s.indexOf(a), j = s.indexOf(b, i);
  assert.ok(i >= 0 && j > i, `cut failed: ${a}`);
  return s.slice(i, j);
};

test("前端 syncLivePerms：漏收 perm_request 时从 srv.run.perms 补画；空壳、重放中、已答复不补画", () => {
  const got = [];
  const PERMS = new Map();
  const PERM_ANSWERED = new Set(["p-answered"]);
  const runViews = new Map();
  const srv = { run: { id: "r1", perms: [{ id: "p1", tool: "AskUserQuestion" }, { id: "p-answered", tool: "Bash" }] } };
  const box = {
    PERMS, PERM_ANSWERED, runViews, srv, busReplay: false,
    onPermRequest: (p) => { got.push(p); PERMS.set(p.id, { p, runId: p.runId, el: { isConnected: true }, done: false }); },
  };
  const fnSrc = cut(src04, "  function syncLivePerms() {", "  function applyState(s) {");
  vm.runInNewContext(fnSrc + "\nglobalThis.syncLivePerms = syncLivePerms;", box);

  box.syncLivePerms();
  assert.deepEqual(got.map((x) => [x.id, x.runId]), [["p1", "r1"]]);

  box.syncLivePerms();
  assert.equal(got.length, 1);

  PERMS.get("p1").el.isConnected = false;
  box.syncLivePerms();
  assert.equal(got.length, 2);

  PERMS.clear();
  runViews.set("r1", { startedAt: 100 });
  box.syncLivePerms();
  assert.equal(got.length, 2, "空壳不得补画权限卡");

  runViews.delete("r1");
  box.busReplay = true;
  box.syncLivePerms();
  assert.equal(got.length, 2);
});

test("前端 pendingPerms 与 perm_request 路由：无 rv 但属于 srv.run 时仍能弹出与显示底栏，空壳仍拒绝", () => {
  const PERMS = new Map([
    ["p-cur", { runId: "r-cur", done: false }],
    ["p-other", { runId: "r-other", done: false }],
    ["p-done", { runId: "r-cur", done: true }],
  ]);
  const box = { PERMS, runViews: new Map(), srv: { run: { id: "r-cur" } } };
  const pendSrc = cut(src03, "  function pendingPerms() {", "  // ── 输入框上方的状态带");
  vm.runInNewContext(pendSrc + "\nglobalThis.pendingPerms = pendingPerms;", box);
  assert.deepEqual(Array.from(box.pendingPerms(), (x) => x.runId), ["r-cur"]);

  const seen = [];
  const box2 = {
    runViews: new Map([["r-shell", { startedAt: 1 }], ["r-live", { startedAt: 2, av: {} }]]),
    srv: { run: { id: "r-cur" } },
    belongs: (ev) => ev.sessionId === "s-cur",
    onPermRequest: (ev) => seen.push(ev.id),
  };
  const caseSrc = cut(src04, '      case "perm_request": {', '      case "perm_resolved":');
  vm.runInNewContext(`globalThis.run = (ev) => { switch (ev.type) { ${caseSrc} } };`, box2);
  box2.run({ type: "perm_request", id: "1", runId: "r-shell" });
  box2.run({ type: "perm_request", id: "2", runId: "r-live" });
  box2.run({ type: "perm_request", id: "3", runId: "r-cur" });
  box2.run({ type: "perm_request", id: "4", runId: "r-belongs", sessionId: "s-cur" });
  box2.run({ type: "perm_request", id: "5", runId: "r-foreign", sessionId: "s-other" });
  assert.deepEqual(seen, ["2", "3", "4"]);
});
