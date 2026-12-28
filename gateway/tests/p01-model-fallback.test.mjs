// 模型启动校验只能使用真实清单；网络失败的 fallback 不得改写并保存用户模型。
import "../gw/config.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fetchModels } from "../gw/models.mjs";

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const origFetch = globalThis.fetch;
let mode = "ok";
globalThis.fetch = async () => {
  if (mode === "fail") throw new Error("fixture network down");
  if (mode === "500") return json({ error: "fixture upstream down" }, 500);
  return json({ data: [{ id: "real-a" }, { id: "real-b" }] });
};
after(() => { globalThis.fetch = origFetch; });

let seq = 0;
const provider = () => ({
  id: "custom-p01-" + ++seq,
  custom: true,
  baseUrl: "https://p01.example/v1",
  modelsUrl: "https://p01.example/v1/models",
  modelsAuth: "none",
  defaultModel: "user-pick",
  fallbackModels: [{ id: "user-pick" }, { id: "fallback-other" }],
});

test("网络失败与上游 500 都明确标 fallback，且保留用户默认型号", async () => {
  for (const failure of ["fail", "500"]) {
    mode = failure;
    const r = await fetchModels(true, provider(), { withSource: true });
    assert.equal(r.source, "fallback");
    assert.ok(r.list.some((m) => m.id === "user-pick"));
  }
});

test("真实上游清单标 remote；普通调用方仍收到数组；缓存保留来源", async () => {
  mode = "ok";
  const p = provider();
  const r = await fetchModels(true, p, { withSource: true });
  assert.equal(r.source, "remote");
  assert.deepEqual(r.list.map((m) => m.id), ["real-a", "real-b"]);
  const plain = await fetchModels(true, p);
  assert.ok(Array.isArray(plain));
  assert.equal(plain[0].id, "real-a");
  const cached = await fetchModels(false, p, { withSource: true });
  assert.equal(cached.source, "remote");
});

test("内嵌清单标 inline，可以作为可靠的本地配置校验", async () => {
  const p = {
    id: "custom-p01-inline", custom: true,
    baseUrl: "https://p01.example/v1",
    modelsUrl: "data:application/json," + encodeURIComponent(JSON.stringify({ data: [{ id: "inline-a" }] })),
    modelsAuth: "none",
  };
  const r = await fetchModels(true, p, { withSource: true });
  assert.equal(r.source, "inline");
  assert.deepEqual(r.list.map((m) => m.id), ["inline-a"]);
});

// 直接执行 server.mjs 的启动校验函数体，不只测试一个脱离调用方的来源标记。
const server = fs.readFileSync(new URL("../gw/index.mjs", import.meta.url), "utf8");
const marker = server.indexOf("// 启动后校验一次模型名");
const start = server.indexOf("setTimeout(async () => {", marker);
const end = server.indexOf("}, 2500);", start);
assert.ok(marker >= 0 && start >= 0 && end > start, "startup validation extraction markers exist");
const body = server.slice(server.indexOf("{", start) + 1, end);
async function runStartup(result, settings = { model: "user-pick", effort: "medium" }) {
  const provider = { id: "custom-startup-p01", nativeModels: false };
  let saves = 0, options = null;
  const logs = [];
  const fn = new Function("PROVIDER", "SETTINGS", "fetchModels", "normEffort", "updateSettings", "log",
    `"use strict"; return (async () => {${body}\n})();`);
  await fn(provider, settings, async (force, p, opts) => {
    assert.equal(force, true); assert.equal(p, provider); options = opts; return result;
  }, () => "normalized", patch => { saves++; Object.assign(settings,patch); return true; }, (s) => logs.push(s));
  return { settings, saves, logs, options };
}

for (const source of ["fallback", "cache", "login"]) test("启动校验遇到 " + source + " 不改模型、不落盘", async () => {
  const settings = { model: "user-pick", effort: "medium" };
  const r = await runStartup({ source, list: [{ id: "fallback-other" }] }, settings);
  assert.deepEqual(settings, { model: "user-pick", effort: "medium" });
  assert.equal(r.saves, 0);
  assert.equal(r.options.withSource, true);
  assert.ok(r.logs.some((s) => s.includes("保持用户设置不变")));
});

for (const source of ["remote", "inline", "local"]) test("启动校验接受可靠来源 " + source + " 并保留原有纠错行为", async () => {
  const settings = { model: "user-pick", effort: "medium" };
  const r = await runStartup({ source, list: [{ id: "real-a" }] }, settings);
  assert.equal(settings.model, "real-a");
  assert.equal(settings.effort, "normalized");
  assert.equal(r.saves, 1);
});

test("真实清单已经包含当前模型时不做多余写入", async () => {
  const r = await runStartup({ source: "remote", list: [{ id: "user-pick" }] });
  assert.equal(r.settings.model, "user-pick");
  assert.equal(r.saves, 0);
});
