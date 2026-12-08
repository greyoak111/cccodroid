// 11-09 网友报告：会话里跑 ps，模型在命令行里撞见自己的整段系统提示（--append-system-prompt），把反破甲规则块判成注入。
// 改成写 0600 单轮文件交 --append-system-prompt-file / --append-subagent-system-prompt-file（run.mjs promptFiles）。
// 用假 CLI 驱动真实 startRun：命令行里不许再出现规则块，文件里要有；一轮结束文件删掉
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
const home = process.env.CCAPP_HOME;
const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "a0611-pf-"));
const providerFile = path.join(home, "ccapp-providers.json");
const PID = "custom-a0611pf";
const hadProviders = fs.existsSync(providerFile) ? fs.readFileSync(providerFile) : null;
fs.writeFileSync(providerFile, JSON.stringify({ active: PID, providers: {
  [PID]: { label: "Fixture", baseUrl: "https://fixture.example.invalid", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "fixture-model", fallbackModels: [{ id: "fixture-model" }] },
} }));
const mock = createAcpMock(root);
mock.setScript({ sessionId: crypto.randomUUID(), turns: [[{ reply: { stopReason: "end_turn" } }]] });
const previousPaths = { agy: PATHS.agy };
PATHS.agy = mock.cli;
const { startRun, promptFiles } = await import("../gw/run.mjs");
const { onPublish } = await import("../gw/bus.mjs");
const { sealed, _setSealed } = await import("../gw/edition.mjs");
const { sealPrepare, sealCleanup } = await import("../gw/seal.mjs");
const events = [];
const off = onPublish((ev) => events.push(ev));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture must not send a request"); };
const wasSealed = sealed();
after(() => {
  off();
  globalThis.fetch = originalFetch;
  _setSealed(wasSealed);
  Object.assign(PATHS, previousPaths);
  if (hadProviders) fs.writeFileSync(providerFile, hadProviders); else fs.rmSync(providerFile, { force: true });
  fs.rmSync(root, { recursive: true, force: true });
});
const endOf = (id) => events.find((e) => e.type === "run_end" && e.runId === id);
async function until(f, ms = 15000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("等不到"); await new Promise((r) => setTimeout(r, 30)); } }

for (const seal of [true, false]) {
  test(`${seal ? "发行版" : "开发版"}：系统提示不放命令行，通过 ACP _meta 安全传递；临时提示文件 0600 并在结束后删除`, async () => {
    _setSealed(seal);
    mock.setScript({ sessionId: crypto.randomUUID(), turns: [[{ reply: { stopReason: "end_turn" } }]] });
    const id = "a0611-pf-" + (seal ? "s" : "d");
    fs.writeFileSync(path.join(root, "GEMINI.md"), "项目说明：fixture-gemini-md\n");
    await startRun({ id, message: "fixture", cwd: root });
    await until(() => endOf(id));
    const rec = mock.readRecord();
    assert.ok(rec, "ACP mock 应有调用记录");
    const argv = rec.argv.join("\n");
    assert.doesNotMatch(argv, /反破甲规则块/);
    assert.ok(!rec.argv.includes("--append-system-prompt"), "不该再有 --append-system-prompt");
    assert.ok(!rec.argv.includes("--append-subagent-system-prompt"), "不该再有 --append-subagent-system-prompt");
    const sessReq = rec.requests.find((r) => r.method === "session/new");
    const appended = sessReq?.params?._meta?.antigravity?.systemPrompt?.append || "";
    assert.match(appended, /反破甲规则块/);
    if (seal) {
      assert.ok(appended.indexOf("fixture-gemini-md") >= 0 && appended.indexOf("fixture-gemini-md") < appended.indexOf("反破甲规则块"), "说明文件在前、网关提示在后");
    }
    const cacheDir = path.join(home, ".cache");
    const leftovers = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((n) => n.startsWith(`ctx-${id}-`)) : [];
    assert.deepEqual(leftovers, [], "一轮结束临时提示文件应清理");
  });
}

test("sealPrepare 生成 0600 提示文件并在 sealCleanup 清理", () => {
  _setSealed(true);
  fs.writeFileSync(path.join(root, "GEMINI.md"), "说明A\n");
  const prep = sealPrepare({ cwd: root, runId: "a0611-unit", outputStyle: "" });
  const i = prep.args.indexOf("--append-system-prompt-file");
  if (i >= 0) {
    const f = prep.args[i + 1];
    assert.ok(fs.existsSync(f));
    if (process.platform !== "win32") assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  }
  assert.match(prep.appendPrompt, /说明A/);
  sealCleanup("a0611-unit");
  const cacheDir = path.join(home, ".cache");
  const left = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((n) => n.startsWith("ctx-a0611-unit-")) : [];
  assert.deepEqual(left, []);
});

test("promptFiles：没有现成文件就新加一个；子代理提示单独一个文件；空的不加", () => {
  const a = ["-p"];
  promptFiles(a, "a0611-unit", "", "");
  assert.deepEqual(a, ["-p"]);
  promptFiles(a, "a0611-unit", "主提示", "子提示");
  assert.equal(a[1], "--append-system-prompt-file");
  assert.equal(fs.readFileSync(a[2], "utf8"), "主提示");
  assert.equal(a[3], "--append-subagent-system-prompt-file");
  assert.equal(fs.readFileSync(a[4], "utf8"), "子提示");
  for (const f of [a[2], a[4]]) fs.rmSync(f, { force: true });
});
