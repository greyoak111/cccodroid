// e 组 FIND-043（部分）：权限卡 30 分钟没人答，以前和用户点「拒绝」呈现得一模一样；control_response 的错误日志说成「拒绝」。
import { PATHS } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createAcpMock } from "./fixtures/acp-mock.mjs";

process.env.CCAPP_PERM_WAIT_MS = "400";
const home = process.env.CCAPP_HOME;
const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "stab-e-perm-"));
const providerFile = path.join(home, "ccapp-providers.json");
const PID = "custom-stabeperm";
const hadProviders = fs.existsSync(providerFile) ? fs.readFileSync(providerFile) : null;
fs.writeFileSync(providerFile, JSON.stringify({ active: PID, providers: {
  [PID]: { label: "Fixture", baseUrl: "https://fixture.example.invalid", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "fixture-model", fallbackModels: [{ id: "fixture-model" }] },
} }));
const mock = createAcpMock(root);
mock.setScript({
  sessionId: crypto.randomUUID(),
  turns: [[
    { perm: { rpcId: 77, toolCall: { kind: "run_command", title: "Bash", toolCallId: "tu-e1", rawInput: { command: "echo hi" } } } },
    { delayMs: 200 },
  ]],
});
const previousPaths = { agy: PATHS.agy };
PATHS.agy = mock.cli;
process.env.GEMINI_API_KEY = "fixture-only-do-not-forward";
const { startRun } = await import("../gw/run.mjs");
const { RUNS } = await import("../gw/runs.mjs");
const { onPublish } = await import("../gw/bus.mjs");
const { SETTINGS } = await import("../gw/settings-store.mjs");
const events = [];
onPublish((ev) => events.push(ev));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture must not send a request"); };
let started = null;
after(() => {
  globalThis.fetch = originalFetch;
  Object.assign(PATHS, previousPaths);
  if (hadProviders) fs.writeFileSync(providerFile, hadProviders); else fs.rmSync(providerFile, { force: true });
  try { if (started?.child) started.child.kill("SIGKILL"); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
});
const until = async (f, ms = 15000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("等不到"); await new Promise((r) => setTimeout(r, 30)); } };

test("FIND-043：权限卡超时在 perm_resolved 里标 expired，不冒充用户拒绝", async () => {
  SETTINGS.permissionMode = "default";
  await startRun({ id: "stab-e-perm", message: "fixture", cwd: root, permissionMode: "default" });
  started = RUNS.get("stab-e-perm");
  await until(() => events.some((e) => e.type === "perm_request" && e.runId === "stab-e-perm"));
  const permId = events.find((e) => e.type === "perm_request" && e.runId === "stab-e-perm").id;
  await until(() => events.some((e) => e.type === "perm_resolved" && e.id === permId), 5000);
  const r = events.find((e) => e.type === "perm_resolved" && e.id === permId);
  assert.equal(r.behavior, "deny");
  assert.equal(r.interrupt, true);
  assert.equal(r.expired, true, "超时没有标出来，界面会显示成用户拒绝");
  await until(() => events.some((e) => e.type === "run_end" && e.runId === "stab-e-perm"));
});

test("FIND-043：界面按 expired 显示「超时」，控制请求的错误日志不再说成拒绝", () => {
  const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web", "app");
  const permSrc = fs.readFileSync(path.join(APP, "03-perm-status.js"), "utf8");
  assert.match(permSrc, /o\.expired \? t\("超时"\)/, "界面没有区分超时");
  const runSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "gw", "run.mjs"), "utf8");
  const acpSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "gw", "acp.mjs"), "utf8");
  assert.match(runSrc, /expired: true/);
  assert.match(acpSrc, /onRequest error/);
  const codeOnly = runSrc.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.equal(/claude 拒绝了控制请求/.test(codeOnly), false, "日志还在把错误说成拒绝");
});
