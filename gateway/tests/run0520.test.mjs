// v0.5.20 审查第 2 批：运行结算与统计。用假 ACP CLI 驱动真实 startRun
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
const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "run0520-"));
const providerFile = path.join(home, "ccapp-providers.json");
const PID = "custom-run0520";
fs.writeFileSync(providerFile, JSON.stringify({ active: PID, providers: {
  [PID]: { label: "Fixture", baseUrl: "https://fixture.example.invalid", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "fixture-model", fallbackModels: [{ id: "fixture-model" }] },
} }));
const mock = createAcpMock(root);
const previousPaths = { agy: PATHS.agy };
PATHS.agy = mock.cli;
const { startRun } = await import("../gw/run.mjs");
const { RUNS } = await import("../gw/runs.mjs");
const { onPublish } = await import("../gw/bus.mjs");
const events = [];
const off = onPublish((ev) => events.push(ev));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture must not send a request"); };
after(() => {
  off();
  globalThis.fetch = originalFetch;
  Object.assign(PATHS, previousPaths);
  fs.rmSync(providerFile, { force: true });
  fs.rmSync(root, { recursive: true, force: true });
});
const endOf = (id) => events.find((e) => e.type === "run_end" && e.runId === id);
async function until(f, ms = 8000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("等不到"); await new Promise((r) => setTimeout(r, 30)); } }

test("02-002 前一轮答完后接着又起一轮、没等出 result 就异常退出：按失败算，不沿用上一轮的成功", async () => {
  const s = crypto.randomUUID();
  mock.setScript({
    sessionId: s,
    turns: [
      [{ reply: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } } }],
      [{ exitCode: 17 }],
    ],
  });
  const watch = onPublish((ev) => {
    if (ev.runId === "r0520-stale" && ev.type === "init") {
      const run = RUNS.get("r0520-stale");
      run?.inject({ id: "inj-stale", message: "follow", cid: null });
    }
  });
  try {
    await startRun({ id: "r0520-stale", message: "fixture", cwd: root });
    await until(() => endOf("r0520-stale"));
  } finally { watch(); }
  const e = endOf("r0520-stale");
  assert.equal(e.failed, true, JSON.stringify(e));
  assert.notEqual(e.subtype, "success");
});

test("02-002 对照：正常退出，照旧算成功", async () => {
  const s = crypto.randomUUID();
  mock.setScript({ sessionId: s, turns: [[{ reply: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } } }]] });
  await startRun({ id: "r0520-ok", message: "fixture", cwd: root });
  await until(() => endOf("r0520-ok"));
  const e = endOf("r0520-ok");
  assert.equal(!!e.failed, false, JSON.stringify(e));
  assert.equal(e.subtype, "success");
});

test("04-008 同一进程出两个 turn result：接口账本两份都记上", async () => {
  const bill = path.join(home, "ccapp-billing.json");
  const tok = () => { try { return (JSON.parse(fs.readFileSync(bill, "utf8"))[PID]?.tok || []).reduce((a, x) => [a[0] + x[1], a[1] + x[2]], [0, 0]); } catch { return [0, 0]; } };
  await new Promise((r) => setTimeout(r, 700));   // 前几条测试记的先落盘
  const before = tok();
  const s = crypto.randomUUID();
  mock.setScript({
    sessionId: s,
    turns: [
      [{ reply: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } } }],
      [{ reply: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20 } } }],
    ],
  });
  const watch = onPublish((ev) => {
    if (ev.runId === "r0520-bill" && ev.type === "init") {
      RUNS.get("r0520-bill")?.inject({ id: "inj-bill", message: "second", cid: null });
    }
  });
  try {
    await startRun({ id: "r0520-bill", message: "fixture", cwd: root });
    await until(() => endOf("r0520-bill"));
  } finally { watch(); }
  await new Promise((r) => setTimeout(r, 700));   // saveBill 防抖 500ms
  const now = tok();
  assert.deepEqual([now[0] - before[0], now[1] - before[1]], [300, 30]);
});

test("195-U.3 定时任务走 ACP 不上报错花销，不触发 limitCost 且不报 costRaw", async () => {
  const s = crypto.randomUUID();
  mock.setScript({ sessionId: s, turns: [[{ reply: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } } }]] });
  await startRun({ id: "r0520-cost3", message: "fixture", cwd: root, limitCost: 0.1, sched: { taskId: "t-u3", key: "k-u3" } });
  await until(() => endOf("r0520-cost3"));
  assert.equal(!!endOf("r0520-cost3").aborted, false);
  assert.equal(endOf("r0520-cost3").costRaw || 0, 0);
});
