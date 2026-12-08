// ACP 侧运行可观测性与前端 02/03/04 后台 Bash 状态契约测试
import { PATHS } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createAcpMock } from "./fixtures/acp-mock.mjs";

process.env.GEMINI_API_KEY = "fixture-only-do-not-forward";
process.env.GOOGLE_API_KEY = "fixture-only-do-not-forward";
const home = process.env.CCAPP_HOME;
const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "bgobs-acp-"));
const providerFile = path.join(home, "ccapp-providers.json");
const PID = "custom-bgobs";
fs.writeFileSync(providerFile, JSON.stringify({
  active: PID,
  providers: {
    [PID]: { label: "Fixture", baseUrl: "https://fixture.example.invalid", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "fixture-model", fallbackModels: [{ id: "fixture-model" }] },
  },
}));
fs.mkdirSync(PATHS.projects, { recursive: true });
const mock = createAcpMock(root);
const prevPaths = { agy: PATHS.agy };
PATHS.agy = mock.cli;

const { startRun } = await import("../gw/run.mjs");
const { abortRun, snapshot, QUEUE } = await import("../gw/queue.mjs");
const { RUNS } = await import("../gw/runs.mjs");
const { onPublish } = await import("../gw/bus.mjs");
const events = [];
const off = onPublish((ev) => events.push(ev));
const origFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture must not send a request"); };

after(() => {
  off();
  for (const r of RUNS.values()) abortRun(r);
  QUEUE.length = 0;
  globalThis.fetch = origFetch;
  Object.assign(PATHS, prevPaths);
  fs.rmSync(providerFile, { force: true });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function until(fn, ms = 12000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting condition");
    await new Promise((r) => setTimeout(r, 30));
  }
}

test("ACP 运行期工具通知：lastEvAt 刷新并透传到 snapshot，工具卡片正常发出和收口", async () => {
  const s = crypto.randomUUID();
  mock.setScript({
    sessionId: s,
    turns: [[
      { update: { sessionUpdate: "tool_call", toolCallId: "tu-obs-1", name: "run_command", title: "npm run build", rawInput: { CommandLine: "npm run build", IsDaemon: true } } },
      { delayMs: 80 },
      { update: { sessionUpdate: "tool_call_update", toolCallId: "tu-obs-1", name: "run_command", status: "completed", rawOutput: { output: "started" } } },
      { hold: true },
    ]],
  });
  await startRun({ id: "r-bgobs-1", message: "build", cwd: root });
  const run = RUNS.get("r-bgobs-1");
  await until(() => events.some((e) => e.runId === "r-bgobs-1" && e.type === "tool_result" && e.id === "tu-obs-1"));
  assert.ok(run.lastEvAt > 0, "ACP 更新应刷新 lastEvAt");
  const snap = snapshot();
  const rInfo = snap.runs.find((x) => x.id === "r-bgobs-1");
  assert.ok(rInfo && rInfo.lastEvAt > 0, "snapshot runInfo 应暴露 lastEvAt");
  assert.equal(Array.isArray(rInfo.bgList), true);
  abortRun(run);
  await until(() => events.some((e) => e.type === "run_end" && e.runId === "r-bgobs-1"));
});

test("ACP 运行中止后干净结束：不残留 perms / bgList 且 stopTask 安全返回 false", async () => {
  const s = crypto.randomUUID();
  mock.setScript({ sessionId: s, turns: [[{ hold: true }]] });
  await startRun({ id: "r-bgobs-stop", message: "stop test", cwd: root });
  const run = RUNS.get("r-bgobs-stop");
  await until(() => run && run.sessionId === s);
  assert.equal(run.stopTask("bg-stop-1"), false);
  assert.equal(abortRun(run), true);
  await until(() => events.some((e) => e.type === "run_end" && e.runId === "r-bgobs-stop"));
  assert.equal(run.perms.size, 0);
  assert.deepEqual(run.bgList, []);
});

test("前端 02-chat-view.js、03-perm-status.js 与 04-session-flow.js 后台 Bash 状态、进度与跨轮收口契约完备", () => {
  const cv = fs.readFileSync(new URL("../web/app/02-chat-view.js", import.meta.url), "utf8");
  const ps = fs.readFileSync(new URL("../web/app/03-perm-status.js", import.meta.url), "utf8");
  const sf = fs.readFileSync(new URL("../web/app/04-session-flow.js", import.meta.url), "utf8");
  assert.match(cv, /isBgShellResult/);
  assert.match(cv, /if \(inp && inp\.IsDaemon\) return false/);
  assert.match(cv, /bgDone = true/);
  assert.match(ps, /case "bg":/);
  assert.match(ps, /t\("等待后台任务"\)/);
  assert.match(ps, /t\("静默 \{d\}"/);
  assert.match(ps, /querySelectorAll\("\.rs-el"\)/);
  assert.match(sf, /if \(!rv0\?\.av && !belongs\(ev\)\) return;/);
});
