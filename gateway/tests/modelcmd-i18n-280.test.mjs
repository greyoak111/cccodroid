// #280：网关本地斜杠命令跟随界面语言；型号、档位、命令和 Markdown 结构保持原样。
import "../gw/config.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CFG, reqLang } from "../gw/config.mjs";

const providerFile = path.join(CFG.home, "ccapp-providers.json");
const PID = "custom-modelcmd-i18n-280";
const levels = { supported_levels: ["low", "high"], default_level: "low" };
fs.writeFileSync(providerFile, JSON.stringify({ active: PID, providers: { [PID]: {
  label: "Fixture", custom: true, baseUrl: "https://fixture.example.invalid/v1", modelsUrl: "https://fixture.example.invalid/v1/models",
  modelsAuth: "none", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "model-a",
  fallbackModels: [
    { id: "model-a", name: "Model A", context_window: 131072, input_modalities: ["text"], effort: levels },
    { id: "model-b", name: "Model B", context_window: 65536, input_modalities: ["text", "image"], effort: levels },
  ],
} } }));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture network down"); };
const { handleLocalCommand } = await import("../gw/modelcmd.mjs");
const { termEnv } = await import("../gw/terminal.mjs");
const { claudeEnv } = await import("../gw/claude.mjs");
after(() => {
  reqLang({ headers: { "x-cc-lang": "zh" } });
  globalThis.fetch = originalFetch;
  fs.rmSync(providerFile, { force: true });
});

async function run(name, arg = "") {
  const replies = [];
  await handleLocalCommand(name, arg, (text, tag) => { replies.push({ text, tag }); return { text, tag }; }, crypto.randomUUID());
  assert.equal(replies.length, 1);
  return replies[0].text;
}

test("#280 英文界面下 /model、/effort、/autocompact 不再返回中文", async () => {
  reqLang({ headers: { "x-cc-lang": "en" } });
  const unknown = await run("model", "opusplan");
  assert.match(unknown, /No model `opusplan`/);
  assert.match(unknown, /`model-a`/);
  assert.doesNotMatch(unknown, /\p{Script=Han}/u);

  for (const [name, arg] of [["model", ""], ["effort", ""], ["effort", "highest"], ["autocompact", ""], ["autocompact", "nonsense"],
    ["model", "model-b"], ["effort", "high"], ["autocompact", "400k"], ["autocompact", "off"]]) {
    const out = await run(name, arg);
    assert.doesNotMatch(out, /\p{Script=Han}/u, `${name} ${arg}\n${out}`);
  }
});

test("#280 中文原行为保留，模型 ID 与命令格式不被翻译", async () => {
  reqLang({ headers: { "x-cc-lang": "zh" } });
  const out = await run("model", "opusplan");
  assert.match(out, /没有模型 `opusplan`/);
  assert.match(out, /`model-a`、`model-b`/);
});

test("#280 新终端和 Claude Bash 都把当前界面语言交给 pkg 等 CLI，不改 UTF-8 locale 规则", () => {
  reqLang({ headers: { "x-cc-lang": "en" } });
  const env = termEnv();
  assert.equal(env.CCAPP_LANG, "en");
  assert.equal(claudeEnv().CCAPP_LANG, "en");
  assert.match(env.LC_ALL || env.LANG || "", /utf-?8/i);
});
