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
  fallbackModels: [{ id: "user-a", effort: levels }, { id: "fallback-b", effort: levels }],
} } }));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("fixture network down"); };
const { handleLocalCommand } = await import("../gw/modelcmd.mjs");
const { SETTINGS } = await import("../gw/settings-store.mjs");
const { flushSessModel } = await import("../gw/sessmodel.mjs");
after(() => { flushSessModel(); globalThis.fetch = originalFetch; fs.rmSync(providerFile, { force: true }); });

async function run(name, arg) {
  const replies = [], sid = crypto.randomUUID();
  await handleLocalCommand(name, arg, (text, tag) => { replies.push({ text, tag }); return { text, tag }; }, sid);
  return { sid, replies };
}

test("/model 使用 fallback 清单时保留用户 effort，不由兜底能力表归一化", async () => {
  SETTINGS.model = "user-a"; SETTINGS.effort = "medium";
  const { sid, replies } = await run("model", "fallback-b");
  assert.equal(replies[0].tag, "model");
  flushSessModel();
  const disk = JSON.parse(fs.readFileSync(path.join(CFG.home, "ccapp-session-models.json"), "utf8"));
  const rec = disk[sid];
  assert.ok(rec, JSON.stringify({ replies, disk }));
  assert.equal(rec.model, "fallback-b");
  assert.equal(rec.effort, "medium", `fallback 把 effort 改成了 ${rec.effort}`);
});

test("/effort 的别名在 fallback 下不改写；用户明确输入现有档位仍保存", async () => {
  SETTINGS.model = "fallback-b"; SETTINGS.effort = "medium";
  const first = await run("effort", "medium");
  flushSessModel();
  let disk = JSON.parse(fs.readFileSync(path.join(CFG.home, "ccapp-session-models.json"), "utf8"));
  assert.equal(disk[first.sid].effort, "medium", "fallback 不应把 medium 就近改成 high");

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
