// 「边干边说」：聊天轮次的追加提示里必须有这一段，斜杠命令和端侧小模型不带。
// 这段是让界面不再是「一排命令、一句话不说」的关键，改了提示措辞要同步看这里
import { PATHS } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

process.env.CCAPP_IDLE_CLOSE_MS = "800";
process.env.ANTHROPIC_API_KEY = "fixture-only-do-not-forward";
const home = process.env.CCAPP_HOME;
const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "narrate-"));
const providerFile = path.join(home, "ccapp-providers.json");
const PID = "custom-narrate";
const hadProviders = fs.existsSync(providerFile) ? fs.readFileSync(providerFile) : null;
fs.writeFileSync(providerFile, JSON.stringify({ active: PID, providers: {
  [PID]: { label: "Fixture", baseUrl: "https://fixture.example.invalid", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "fixture-model", fallbackModels: [{ id: "fixture-model" }] },
} }));
const cli = path.join(root, "fake-cli.sh");
const sh = fs.existsSync("/system/bin/sh") ? "/system/bin/sh" : "/bin/sh";
const out = path.join(root, "out");
const init = (s) => ({ type: "system", subtype: "init", session_id: s, model: "fixture-model", tools: [], permissionMode: "default" });
const result = { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "done", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 };
const emitLine = (o) => `printf '%s\\n' ${JSON.stringify(JSON.stringify(o)).replace(/\$/g, "\\$")}`;
fs.writeFileSync(cli, `#!${sh}
mkdir -p ${out}
prev=""
for a in "$@"; do
  case "$prev" in
    --append-system-prompt-file) cat "$a" > ${out}/main ;;
  esac
  prev="$a"
done
${emitLine(init(crypto.randomUUID()))}
${emitLine(result)}
exit 0
`, { mode: 0o700 });
const previousPaths = { claude: PATHS.claude, loader: PATHS.loader, claudeLoader: PATHS.claudeLoader };
PATHS.claude = process.execPath;
PATHS.loader = PATHS.claudeLoader = cli;
const { startRun } = await import("../gw/run.mjs");
const { onPublish } = await import("../gw/bus.mjs");
const events = [];
const off = onPublish((ev) => events.push(ev));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture must not send a request"); };
after(() => {
  off();
  globalThis.fetch = originalFetch;
  Object.assign(PATHS, previousPaths);
  if (hadProviders) fs.writeFileSync(providerFile, hadProviders); else fs.rmSync(providerFile, { force: true });
  fs.rmSync(root, { recursive: true, force: true });
});
const endOf = (id) => events.find((e) => e.type === "run_end" && e.runId === id);
async function until(f, ms = 15000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("等不到"); await new Promise((r) => setTimeout(r, 30)); } }
const main = () => fs.readFileSync(path.join(out, "main"), "utf8");

test("聊天轮次：提示里有「边干边说」，并且要求每次调工具前先说一句", async () => {
  fs.rmSync(out, { recursive: true, force: true });
  const id = "narrate-chat";
  await startRun({ id, message: "帮我看看磁盘还剩多少", cwd: root });
  await until(() => endOf(id));
  const t = main();
  assert.match(t, /every tool call must be preceded by one short line of plain text/, "要明确要求每次工具调用前有一句说明");
  assert.match(t, /do not restate the command or its output/, "要说清别复述命令和输出");
});

test("斜杠命令不带「边干边说」", async () => {
  fs.rmSync(out, { recursive: true, force: true });
  const id = "narrate-cmd";
  await startRun({ id, message: "/context", cwd: root });
  await until(() => endOf(id));
  assert.doesNotMatch(main(), /every tool call must be preceded by one short line/);
});
