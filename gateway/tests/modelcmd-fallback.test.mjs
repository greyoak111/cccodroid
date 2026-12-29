// /model 与 /effort：用户明确选择可以保存；网络失败的 fallback 不得替用户改档位。
import "../gw/config.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CFG } from "../gw/config.mjs";

const providerFile = path.join(CFG.home, "ccapp-providers.json");
const PID = "custom-modelcmd-fallback";
const levels = { supported_levels: ["low", "high"], default_level: "low" };
fs.writeFileSync(providerFile, JSON.stringify({ active: PID, providers: { [PID]: {
  label: "Fixture", custom: true, baseUrl: "https://fixture.example.invalid/v1", modelsUrl: "https://fixture.example.invalid/v1/models",
  modelsAuth: "none", apiKey: "fixture-only", authStyle: "bearer", defaultModel: "user-a",
  fallbackModels: [
    { id: "user-a", effort: levels }, { id: "fallback-b", effort: levels },
    { id: "unknown-c" }, { id: "none-d", effort: { supported_levels: [], default_level: null } },
    { id: "shared-a", name: "Same display", effort: levels }, { id: "shared-b", name: "Same display", effort: levels },
  ],
} } }));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture network down"); };
const { handleLocalCommand } = await import("../gw/modelcmd.mjs");
const { SETTINGS } = await import("../gw/settings-store.mjs");
const { flushSessModel, setSessModel } = await import("../gw/sessmodel.mjs");
after(() => { flushSessModel(); globalThis.fetch = originalFetch; fs.rmSync(providerFile, { force: true }); });

async function run(name, arg) {
  const replies = [], sid = crypto.randomUUID();
  await handleLocalCommand(name, arg, (text, tag) => { replies.push({ text, tag }); return { text, tag }; }, sid);
  return { sid, replies };
}

test("/model 使用 fallback 的官方能力表时也只保留受支持档位", async () => {
  SETTINGS.model = "user-a"; SETTINGS.effort = "medium";
  const { sid, replies } = await run("model", "fallback-b");
  assert.equal(replies[0].tag, "model");
  flushSessModel();
  const disk = JSON.parse(fs.readFileSync(path.join(CFG.home, "ccapp-session-models.json"), "utf8"));
  const rec = disk[sid];
  assert.ok(rec, JSON.stringify({ replies, disk }));
  assert.equal(rec.model, "fallback-b");
  assert.equal(rec.effort, "low", `不支持的 medium 应回到官方默认 low，实际为 ${rec.effort}`);
});

test("/effort 只接受明确档位，不在 fallback 或远程清单下猜五档／就近改写", async () => {
  SETTINGS.model = "fallback-b"; SETTINGS.effort = "medium";
  const first = await run("effort", "medium");
  flushSessModel();
  let disk = JSON.parse(fs.readFileSync(path.join(CFG.home, "ccapp-session-models.json"), "utf8"));
  assert.equal(disk[first.sid], undefined, "medium 不在明确档位里，不能保存或改成 high");

  const second = await run("effort", "high");
  flushSessModel();
  disk = JSON.parse(fs.readFileSync(path.join(CFG.home, "ccapp-session-models.json"), "utf8"));
  assert.equal(disk[second.sid].effort, "high", "用户明确选择 high 是有效操作");

  const third = await run("effort", "highest");
  flushSessModel();
  disk = JSON.parse(fs.readFileSync(path.join(CFG.home, "ccapp-session-models.json"), "utf8"));
  assert.equal(disk[third.sid], undefined, "fallback 不得把 highest 别名自动改成 max");
  assert.match(third.replies[0].text, /不是有效档位/);
});

test("自定义接口无 effort 元数据时允许手动 /effort，显式不支持与内置未知仍分别拒绝", async () => {
  SETTINGS.model = "unknown-c"; SETTINGS.effort = null;
  const customOk = await run("effort", "high");
  assert.match(customOk.replies[0].text, /思考强度已设为 \*\*high\*\*/);
  flushSessModel();
  let disk = JSON.parse(fs.readFileSync(path.join(CFG.home, "ccapp-session-models.json"), "utf8"));
  assert.equal(disk[customOk.sid].effort, "high");

  SETTINGS.model = "none-d";
  const none = await run("effort", "high");
  assert.match(none.replies[0].text, /官方明确不支持/);

  const builtinSid = crypto.randomUUID();
  setSessModel(builtinSid, { provider: "jd", model: "GLM-5.2" });
  const builtinReplies = [];
  await handleLocalCommand("effort", "high", (text, tag) => { builtinReplies.push({ text, tag }); return { text, tag }; }, builtinSid);
  assert.match(builtinReplies[0].text, /官方思考档位未知/);
  flushSessModel();
  disk = JSON.parse(fs.readFileSync(path.join(CFG.home, "ccapp-session-models.json"), "utf8"));
  assert.equal(disk[builtinSid].effort, null);
});

test("model 子串或显示名多项匹配时拒绝，完整 ID 才精确切换", async () => {
  const partial = await run("model", "shared");
  assert.match(partial.replies[0].text, /有多个模型匹配/);
  const named = await run("model", "same display");
  assert.match(named.replies[0].text, /有多个模型匹配/);
  const exact = await run("model", "shared-a");
  assert.match(exact.replies[0].text, /已切换到/);
  flushSessModel();
  const disk = JSON.parse(fs.readFileSync(path.join(CFG.home, "ccapp-session-models.json"), "utf8"));
  assert.equal(disk[partial.sid], undefined);
  assert.equal(disk[named.sid], undefined);
  assert.equal(disk[exact.sid].model, "shared-a");
});
