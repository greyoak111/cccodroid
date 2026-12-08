// 起进程之前改权限模式（审查 v0.5.20 02-001）：这一轮已经占了槽、还在准备（问设备工具、读建档提示…），
// 用户把「全部放行」改回逐项确认 —— 新进程要按改后的模式起，不能按开头读到的旧模式。用假 CLI 记下真实 argv；
// 准备阶段卡在哪儿：消息带一张要先缩的大图，假 magick 等测试放行才退出（读模式之后、起进程之前的一个真实 await）
import { PATHS } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createAcpMock } from "./fixtures/acp-mock.mjs";

process.env.GEMINI_API_KEY = "fixture-only-do-not-forward";
process.env.GOOGLE_API_KEY = "fixture-only-do-not-forward";
const home = process.env.CCAPP_HOME;
const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "permprep-"));
const providerFile = path.join(home, "ccapp-providers.json");
const PID = "custom-permprep";
fs.writeFileSync(providerFile, JSON.stringify({ active: PID, providers: {
  [PID]: { label: "Fixture", baseUrl: "https://fixture.example.invalid", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "fixture-model", fallbackModels: [{ id: "fixture-model" }], inlineImages: true },
} }));
const mock = createAcpMock(root);
mock.setScript({ sessionId: crypto.randomUUID(), turns: [[{ reply: { stopReason: "end_turn" } }]] });
const big = path.join(root, "big.png");
{ const b = Buffer.alloc(4 << 20); b.writeUInt32BE(0x89504e47, 0); fs.writeFileSync(big, b); }
const previousPaths = { agy: PATHS.agy };
PATHS.agy = mock.cli;

let magickStarted = false, releaseMagick = null;
const origExecFile = childProcess.execFile;
const execHook = test.mock ? null : null;
childProcess.execFile = function(file, args, opts, cb) {
  if (typeof opts === "function") { cb = opts; opts = {}; }
  if (String(file) === "magick") {
    magickStarted = true;
    const p = new Promise((res) => { releaseMagick = res; });
    p.then(() => cb?.(new Error("mock magick done")));
    return { kill() {}, on() {} };
  }
  return origExecFile.call(this, file, args, opts, cb);
};
syncBuiltinESMExports();

const { startRun } = await import("../gw/run.mjs");
const { setPermMode, abortRun } = await import("../gw/queue.mjs");
const { RUNS } = await import("../gw/runs.mjs");
const { SETTINGS } = await import("../gw/settings-store.mjs");
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture must not send a request"); };
after(() => {
  for (const r of RUNS.values()) abortRun(r);
  if (releaseMagick) releaseMagick();
  childProcess.execFile = origExecFile;
  syncBuiltinESMExports();
  globalThis.fetch = originalFetch;
  Object.assign(PATHS, previousPaths);
  fs.rmSync(providerFile, { force: true });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
async function until(f, ms = 15000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("等不到"); await new Promise((r) => setTimeout(r, 30)); } }
const modeSent = () => mock.readRecord()?.configOptions?.find((c) => c.configId === "mode")?.value;

test("准备期间收紧：新进程按逐项确认起，这一轮记的也是逐项确认", async () => {
  SETTINGS.permissionMode = "acceptEdits";
  magickStarted = false; releaseMagick = null;
  mock.setScript({ sessionId: crypto.randomUUID(), turns: [[{ reply: { stopReason: "end_turn" } }]] });
  const p = startRun({ id: "rpp-1", message: `看图 @${big}`, cwd: root });
  const run = RUNS.get("rpp-1");
  await until(() => magickStarted);
  assert.ok(run && !run.child, "还没起进程");
  assert.equal(setPermMode("default").mode, "default");
  releaseMagick();
  await p;
  await until(() => !RUNS.has("rpp-1") && modeSent() !== undefined);
  assert.equal(modeSent(), "default");
  assert.equal(run.permMode, "default");
});

test("对照：没人改，按设置里的模式起", async () => {
  SETTINGS.permissionMode = "acceptEdits";
  mock.setScript({ sessionId: crypto.randomUUID(), turns: [[{ reply: { stopReason: "end_turn" } }]] });
  await startRun({ id: "rpp-2", message: "fixture", cwd: root });
  await until(() => !RUNS.has("rpp-2") && modeSent() !== undefined);
  assert.equal(modeSent(), "accept-edits");
  SETTINGS.permissionMode = "default";
});
