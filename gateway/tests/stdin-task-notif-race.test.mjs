// 回归测试（ACP 版）：空响应多轮 / 空闲窗口插话与敏感操作 cc-guard 确认不提前关输入
import { PATHS } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createAcpMock } from "./fixtures/acp-mock.mjs";

process.env.CCAPP_IDLE_CLOSE_MS = "800";
process.env.GEMINI_API_KEY = "fixture-only-do-not-forward";
process.env.GOOGLE_API_KEY = "fixture-only-do-not-forward";

const home = process.env.CCAPP_HOME;
const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "stdin-notif-"));
const providerFile = path.join(home, "ccapp-providers.json");
const PID = "custom-stdin-notif";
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

const sshPerm = (rpcId) => ({
  rpcId,
  toolCall: { kind: "execute", title: "Bash", toolCallId: "tu-" + rpcId, rawInput: { command: "ls -la ~/.ssh/vps-keys/" } },
});

test("存在后台任务标志时第一轮完成不关 inputOpen，跟进轮次的 cc-guard 敏感操作确认正常弹出并可允许", async () => {
  SETTINGS.permissionMode = "bypassPermissions";
  const s = crypto.randomUUID();
  mock.setScript({
    sessionId: s,
    turns: [
      [{ reply: { stopReason: "end_turn" } }],
      [{ perm: sshPerm("req-orphan-ssh-1") }, { reply: { stopReason: "end_turn" } }],
    ],
  });
  const w = onPublish((ev) => {
    if (ev.runId === "r-orphan-1" && ev.type === "init") {
      const r = RUNS.get("r-orphan-1");
      if (r) r.bgTasks = 1;
    }
  });
  try {
    await startRun({ id: "r-orphan-1", message: "你现在再试试", cwd: root, permissionMode: "bypassPermissions" });
    const run = RUNS.get("r-orphan-1");
    await until(() => run?.idle && run.bgTasks === 1);
    assert.equal(run.inputOpen, true, "空闲窗口 inputOpen 保持打开");
    assert.equal(run.inject({ id: "inj-ssh", message: "继续查目录", cid: null }), true);
    await until(() => events.some((e) => e.type === "perm_request" && e.id === "acp-req-orphan-ssh-1"));
    assert.equal(run.inputOpen, true);
    assert.equal(run.answerPerm("acp-req-orphan-ssh-1", { behavior: "allow" }), true, "用户应能正常允许 .ssh/ 确认卡");
    run.bgTasks = 0;
    await until(() => endOf("r-orphan-1"));
  } finally { w(); }
});

test("空闲后注入非斜杠消息立即切回忙碌且取消 idleClose，紧随的敏感操作可确认", async () => {
  SETTINGS.permissionMode = "bypassPermissions";
  const s = crypto.randomUUID();
  mock.setScript({
    sessionId: s,
    turns: [
      [{ reply: { stopReason: "end_turn" } }],
      [{ delayMs: 250 }, { perm: sshPerm("req-mid-ssh-1") }, { reply: { stopReason: "end_turn" } }],
    ],
  });
  const w = onPublish((ev) => {
    if (ev.runId === "r-mid-bg" && ev.type === "init") {
      const r = RUNS.get("r-mid-bg");
      if (r) r.bgTasks = 1;
    }
  });
  try {
    await startRun({ id: "r-mid-bg", message: "跑完通知我", cwd: root, permissionMode: "bypassPermissions" });
    const run = RUNS.get("r-mid-bg");
    await until(() => run?.idle && run.idleClose);
    assert.equal(run.inject({ id: "inj-mid", message: "看看密钥", cid: null }), true);
    assert.equal(run.idle, false, "插话后应切回忙碌");
    assert.equal(run.idleClose, null, "idleClose 应清除");
    await until(() => events.some((e) => e.type === "perm_request" && e.id === "acp-req-mid-ssh-1"));
    assert.equal(run.inputOpen, true);
    assert.equal(run.answerPerm("acp-req-mid-ssh-1", { behavior: "allow" }), true);
    run.bgTasks = 0;
    await until(() => endOf("r-mid-bg"));
  } finally { w(); }
});

test("对照：普通无后台任务轮次完成后立即关闭 inputOpen 并结束", async () => {
  SETTINGS.permissionMode = "bypassPermissions";
  const s = crypto.randomUUID();
  mock.setScript({ sessionId: s, turns: [[{ reply: { stopReason: "end_turn" } }]] });
  const t0 = Date.now();
  await startRun({ id: "r-plain", message: "普通提问", cwd: root, permissionMode: "bypassPermissions" });
  const run = RUNS.get("r-plain");
  await until(() => endOf("r-plain"), 5000);
  assert.equal(run.inputOpen, false);
  assert.ok(Date.now() - t0 < 2000);
});
