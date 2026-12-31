// 模型清单目录补全（gw/models.mjs）：models.dev 解析与按厂商/按 id 补窗口的纯逻辑，不联网
import "../gw/config.mjs";   // 放最前：没走 scripts/test.mjs（没有临时 home）就在这里拦下，下面一行都不跑
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCatalog, buildCatalog, catalogKeys, compactLineOf, effortLevelsOf, fetchModels, normEffort, normalizeModels } from "../gw/models.mjs";
import { PROVIDER_CATALOG } from "../gw/provider-catalog.mjs";

// 同一 id 在不同厂商目录里窗口不一样：m2 有 200000/4000 两票，128000/0 一票
const RAW = {
  p1: { models: {
    "m1": { limit: { context: 200000, output: 8000 } },
    "m2": { limit: { context: 128000 } },
    "no-ctx": {},
  } },
  p2: { models: {
    "m1": { limit: { context: 200000, output: 8000 } },
    "m2": { limit: { context: 200000, output: 4000 } },
  } },
  p3: { models: { "m2": { limit: { context: 200000, output: 4000 } } } },
};

test("buildCatalog：按厂商一张表、按 id 一张表，同 id 取多数，没有窗口的条目跳过", () => {
  const cat = buildCatalog(RAW);
  assert.deepEqual(cat.byProv.get("p1").get("m1"), { context_window: 200000, max_output_tokens: 8000 });
  assert.equal(cat.byProv.get("p1").has("no-ctx"), false);
  assert.deepEqual(cat.byId.get("m2"), { context_window: 200000, max_output_tokens: 4000 });
  assert.deepEqual(cat.byId.get("m1"), { context_window: 200000, max_output_tokens: 8000 });
  assert.equal(buildCatalog(null).byId.size, 0);
  assert.equal(buildCatalog({}).byProv.size, 0);
});

test("applyCatalog：只补完全没有窗口的条目，厂商报过窗口的整条不动", () => {
  const cat = buildCatalog(RAW);
  const list = [
    { id: "m1", context_window: 0, max_output_tokens: 0 },
    { id: "m2", context_window: 100000, max_output_tokens: 0 },
    { id: "unknown", context_window: 0, max_output_tokens: 0 },
  ];
  const out = applyCatalog(list, cat, []);
  assert.equal(out, list, "没有当前厂商目录时不能跨厂商按 id 多数票补值");
  // 厂商报过窗口就不动（输出上限也不补，否则每次都要为已知窗口再拉一遍目录）
  assert.deepEqual(out[1], { id: "m2", context_window: 100000, max_output_tokens: 0 });
  assert.deepEqual(out[2], { id: "unknown", context_window: 0, max_output_tokens: 0 });
});

test("applyCatalog：只查当前厂商目录，缺失时不借其他宿主的同 id", () => {
  const cat = buildCatalog(RAW);
  // p1 目录里 m2 是 128000；按 id 的多数票是 200000，当前厂商精确匹配优先。
  assert.equal(applyCatalog([{ id: "m2" }], cat, ["p1"])[0].context_window, 128000);
  const withM3 = buildCatalog({ ...RAW, p3: { models: { ...RAW.p3.models, m3: { limit: { context: 64000, output: 2000 } } } } });
  assert.deepEqual(applyCatalog([{ id: "m3", context_window: 0 }], withM3, ["p1"])[0], { id: "m3", context_window: 0 });
});

test("applyCatalog：全都已有窗口 / 目录拉不到时原样返回", () => {
  const list = [{ id: "m1", context_window: 1000 }];
  assert.equal(applyCatalog(list, buildCatalog(RAW), []), list);
  assert.equal(applyCatalog([{ id: "m1", context_window: 0 }], null, ["p1"]).length, 1);
});

test("catalogKeys：配置里写死的排前面，域名按 api.<名>.<后缀> 猜出 <名>-go 与 <名>", () => {
  assert.deepEqual(catalogKeys({ catalog: "custom", baseUrl: "https://api.opencode.ai/v1" }), ["custom", "opencode-go", "opencode"]);
  assert.deepEqual(catalogKeys({ baseUrl: "https://example.com/v1" }), ["example-go", "example"]);
  assert.deepEqual(catalogKeys({ baseUrl: "不是网址" }), []);
});

test("effortLevelsOf：内置接口未知和畸形档位都 fail-closed；自定义接口无元数据时开放手动五档但保留默认不发送", () => {
  assert.deepEqual(effortLevelsOf({ id: "m", effort: { supported_levels: { low: true } } }, { nativeModels: false }), []);
  assert.deepEqual(effortLevelsOf({ id: "m", effort: { supported_levels: { low: true } } }, { nativeModels: true }), []);
  assert.deepEqual(effortLevelsOf({ id: "m" }, { nativeModels: true }), []);
  assert.deepEqual(effortLevelsOf({ id: "m", effort: null }, { id: "qwen", group: "third" }), []);
  assert.deepEqual(effortLevelsOf({ id: "m", effort: { supported_levels: ["low", "high", "invented"] } }, { nativeModels: false }), ["low", "high"]);

  const customP = { id: "custom-api", custom: true };
  assert.deepEqual(effortLevelsOf({ id: "claude-fable-5-2", effort: null }, customP), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(effortLevelsOf({ id: "gpt-6.2-sol" }, customP), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(normEffort({ id: "gpt-6.2-sol", effort: null }, "", customP), null);
  assert.equal(normEffort({ id: "gpt-6.2-sol", effort: null }, "high", customP), "high");
  assert.deepEqual(effortLevelsOf({ id: "none", effort: { supported_levels: [], default_level: null } }, customP), []);
  assert.deepEqual(effortLevelsOf({ id: "sub", effort: { supported_levels: ["low", "high"], default_level: "low" } }, customP), ["low", "high"]);
  assert.deepEqual(effortLevelsOf({ id: "bad", effort: { supported_levels: { low: true } } }, customP), []);
});

test("动态 capabilities 不猜默认 high、显式 supported:false 保留空数组；未知窗口不按 200k 截断压缩线", () => {
  const [m, off] = normalizeModels({ data: [
    { id: "m", capabilities: { effort: { low: { supported: true }, high: { supported: true } } } },
    { id: "off", capabilities: { effort: { supported: false, low: { supported: false } } } },
  ] });
  assert.deepEqual(m.effort, { supported_levels: ["low", "high"], default_level: null });
  assert.deepEqual(off.effort, { supported_levels: [], default_level: null });
  assert.equal(compactLineOf(528000, 0, { nativeModels: false }), 528000);
  assert.equal(compactLineOf(528000, 256000, { nativeModels: false }), 256000);
});

test("normalizeModels：畸形 effort 不能开放自定义五档，默认档必须在实际列表中", () => {
  const p = { custom: true };
  for (const effort of [null, false, "high", {}, { supported_levels: "high" }, { supported_levels: {} }]) {
    const [m] = normalizeModels({ data: [{ id: "bad", effort, capabilities: { effort: { high: { supported: true } } } }] });
    assert.deepEqual(m.effort, { supported_levels: [], default_level: null });
    assert.deepEqual(effortLevelsOf(m, p), []);
  }
  const [off, on, absent] = normalizeModels({ data: [
    { id: "off", effort: { supported_levels: ["low", "unknown"], default_level: "high" } },
    { id: "on", effort: { supported_levels: ["low", "high"], default_level: "low" } },
    { id: "absent" },
  ] });
  assert.deepEqual(off.effort, { supported_levels: ["low"], default_level: null });
  assert.equal(normEffort({ effort: { supported_levels: ["low"], default_level: "high" } }, "max", p), null);
  assert.equal(normEffort(on, "max", p), "low");
  assert.equal(effortLevelsOf(absent, p).length, 5);
});

test("fetchModels：同名目录只能补未声明的模态；显式纯文本、禁用图片与畸形档位均保持", async () => {
  const data = [
    { id: "text", input_modalities: ["text"], effort: {} },
    { id: "nested", input_modalities: [], modalities: { input: ["text"] } },
    { id: "off", capabilities: { image_input: { supported: false } } },
    { id: "on", capabilities: { image_input: { supported: true } } },
    { id: "empty", input_modalities: [] },
    { id: "absent" },
  ];
  const p = {
    id: "custom-modalities", custom: true,
    modelsUrl: "data:application/json," + encodeURIComponent(JSON.stringify({ data })),
    fallbackModels: data.map(({ id }) => ({
      id, context_window: 65536, input_modalities: ["text", "image", "audio"],
      effort: { supported_levels: ["high"], default_level: "high" },
    })),
  };
  const list = await fetchModels(true, p);
  assert.deepEqual(list.map((m) => m.input_modalities), [
    ["text"], ["text"], ["text"], ["text", "image"], ["text", "image", "audio"], ["text", "image", "audio"],
  ]);
  assert.deepEqual(effortLevelsOf(list[0], p), []);
  assert.deepEqual(effortLevelsOf(list[1], p), ["high"]);
});

test("fetchModels：第一页非 2xx 时主动取消响应体再回退", async (t) => {
  let cancels = 0;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    cancel() { cancels++; },
  }), { status: 503 }));
  const p = {
    id: "custom-cancel", custom: true, modelsAuth: "none",
    baseUrl: "https://upstream.example.test", modelsUrl: "https://upstream.example.test/v1/models",
  };
  const result = await fetchModels(true, p, { withSource: true });
  assert.equal(result.source, "fallback");
  assert.equal(cancels, 1);
});

test("Claude 登录清单：动态别名保持未知，完整 ID 使用逐型号官方窗口与 effort", async () => {
  const { list, source } = await fetchModels(true, { id: "login-fixture", login: true }, { withSource: true });
  assert.equal(source, "login");
  assert.equal(list.length, 21);
  for (const id of ["opus", "sonnet", "haiku", "fable"]) {
    const m = list.find((x) => x.id === id);
    assert.deepEqual([m.context_window, m.max_output_tokens, m.effort], [0, 0, undefined], id);
  }
  const opus46 = list.find((x) => x.id === "claude-opus-4-6");
  assert.deepEqual([opus46.context_window, opus46.max_output_tokens, opus46.effort.default_level], [1000000, 128000, "high"]);
  assert.deepEqual(opus46.effort.supported_levels, ["low", "medium", "high", "max"]);
  const sonnet46 = list.find((x) => x.id === "claude-sonnet-4-6");
  assert.deepEqual(sonnet46.effort.supported_levels, ["low", "medium", "high", "max"]);
  const haiku45 = list.find((x) => x.id === "claude-haiku-4-5-20251001");
  assert.deepEqual([haiku45.context_window, haiku45.max_output_tokens, haiku45.effort], [200000, 64000, { supported_levels: [], default_level: null }]);
  const fable52 = list.find((x) => x.id === "claude-fable-5-2");
  assert.deepEqual(fable52.effort, { supported_levels: ["low", "medium", "high", "xhigh", "max"], default_level: "medium" });
});

test("Claude API Key（anthropic-key）：/v1/models 仅返回裸 id 时自动按官方能力表补齐窗口与 effort", async () => {
  const ak = {
    ...PROVIDER_CATALOG["anthropic-key"],
    id: "anthropic-key-fixture",
    modelsUrl: "data:application/json," + encodeURIComponent(JSON.stringify({
      data: [{ id: "claude-fable-5-2" }, { id: "claude-haiku-4-5-20251001" }],
    })),
  };
  const list = await fetchModels(true, ak);
  const fable = list.find((x) => x.id === "claude-fable-5-2");
  assert.equal(fable.context_window, 1000000);
  assert.deepEqual(effortLevelsOf(fable, ak), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(fable.effort.default_level, "medium");
  const haiku45 = list.find((x) => x.id === "claude-haiku-4-5-20251001");
  assert.deepEqual(effortLevelsOf(haiku45, ak), []);
  assert.deepEqual(haiku45.effort, { supported_levels: [], default_level: null });
});
