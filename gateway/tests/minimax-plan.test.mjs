// MiniMax M Plan（订阅 Key）：独立预置条目、额度接口解析、思考档位与上下文窗口
// 依据（2026-12-10 核对）：platform.minimax.cn/docs/m-plan/usage-rules.md#api-query、m-plan/claude-code.md。
// 模型清单 mock 对应这把订阅 Key 当日实际使用的 /v1/models + Bearer 及网关记录；不要把它写成 Anthropic list-models 文档的响应，
// 那份文档另列 /anthropic/v1/models + X-Api-Key。两条无凭据路由都存在，本测试不冒充真实 Key 对另一条的权限验证。
import "../gw/config.mjs";   // 放最前：没走 scripts/test.mjs（没有临时 home）就在这里拦下，下面一行都不跑
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { slice, T, ESC } from "./fixtures/card-vm.mjs";
import { CFG } from "../gw/config.mjs";

const FAKE = "cc-minimax-plan-fixture-key";
// 官方文档的额度响应示例原样
const REMAINS = {
  model_remains: [
    {
      model_name: "general",
      current_interval_used_percent: "8%",
      current_interval_total_percent: "100%",
      current_interval_status: 1,
      end_time: 1796731215319,
      remains_time: 1553506,
      current_weekly_used_percent: "19%",
      current_weekly_total_percent: "100%",
      current_weekly_status: 1,
      weekly_end_time: 1797274352477,
      weekly_remains_time: 544690664,
    },
  ],
  base_resp: { status_code: 0, status_msg: "success" },
};
// 清单接口只回 id / display_name（官方文档）；当前静态目录只保留官方仍在供应的三款。
const LIST = {
  data: ["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3"]
    .map((id) => ({ id, created_at: "2026-11-28T06:48:50Z", display_name: id, type: "model" })),
  first_id: "MiniMax-M4", has_more: false, last_id: "MiniMax-M2",
};
const REMAINS_URL = "https://api.minimax.cn/backend/account/token_plan/remains_percent";

const realFetch = globalThis.fetch;
const seen = [];
globalThis.fetch = async (url, opts) => {
  const u = String(url instanceof URL ? url.href : url && url.url ? url.url : url);
  const h = (opts && opts.headers) || {};
  seen.push({ u, auth: h.Authorization || h.authorization || "" });
  if (u === REMAINS_URL || u === "https://api.minimax.cn/v1/models")
    return new Response(JSON.stringify(u === REMAINS_URL ? REMAINS : LIST), { status: 200, headers: { "content-type": "application/json" } });
  throw new Error("测试里不外发：" + u);
};
after(() => { globalThis.fetch = realFetch; });

fs.mkdirSync(CFG.home, { recursive: true });
const providersFile = path.join(CFG.home, "ccapp-providers.json");
fs.writeFileSync(providersFile, JSON.stringify({
  providers: { minimax: { endpoint: "cn", apiKey: FAKE }, "minimax-plan": { endpoint: "cn", apiKey: FAKE } },
}));
after(() => { try { fs.rmSync(providersFile, { force: true }); } catch {} });

const { billKind, providerById, _billForTest: B } = await import("../gw/providers.mjs");
const { SETTINGS } = await import("../gw/settings-store.mjs");
const { cachedModels, compactLineOf, effortLevelsOf, fetchModels } = await import("../gw/models.mjs");
const { claudeEnv, currentModelInfo } = await import("../gw/claude.mjs");

test("官方响应示例：5 小时 8%、每周 19%，重置时间取 end_time，没有月度窗口", () => {
  const r = B.minimaxPlan(REMAINS);
  assert.deepEqual(r.plan, [
    { window: "5h", pct: 8, resetsAt: 1796731215319 },
    { window: "week", pct: 19, resetsAt: 1797274352477 },
  ]);
  assert.equal(r.level, null);
});

test("status 3 = 这个窗口没有限制（Scale 档没有 5 小时窗口）", () => {
  const r = B.minimaxPlan({ model_remains: [{ model_name: "general", current_interval_status: 3,
    current_weekly_used_percent: "19%", current_weekly_total_percent: "100%", current_weekly_status: 1, weekly_end_time: 1 }] });
  assert.deepEqual(r.plan[0], { window: "5h", pct: 0, resetsAt: 0, unlimited: true });
  assert.equal(r.plan[1].pct, 19);
});

test("没给 end_time 用「还剩多少毫秒」；百分比带不带 % 都认；按总额折算", () => {
  const before = Date.now();
  const r = B.minimaxPlan({ model_remains: [{ current_interval_used_percent: "25", current_interval_total_percent: "200%", end_time: 0, remains_time: 60000 }] });
  assert.equal(r.plan.length, 1);
  assert.equal(r.plan[0].pct, 12.5);
  assert.ok(r.plan[0].resetsAt >= before + 60000 && r.plan[0].resetsAt <= Date.now() + 60000, String(r.plan[0].resetsAt));
});

test("报错：HTTP 200 但 base_resp.status_code 非 0、缺 model_remains、认不出字段、不是对象", () => {
  assert.throws(() => B.minimaxPlan({ base_resp: { status_code: 1016, status_msg: "invalid api key" }, model_remains: [] }), /1016.*invalid api key/);
  assert.throws(() => B.minimaxPlan({ base_resp: { status_code: 0 } }), /model_remains/);
  assert.throws(() => B.minimaxPlan({ model_remains: [{ model_name: "general" }] }), /认得出/);
  assert.throws(() => B.minimaxPlan(null), /JSON 对象/);
});

test("额度接口：只走官方主机、带 Bearer；只有带 Plan billingKind 的线路查，按量 / 仿冒主机不查", async () => {
  const k = billKind({ baseUrl: "https://api.minimax.cn/anthropic", billingKind: "minimax-plan" }, "minimax");
  assert.equal(k.kind, "minimax-plan");
  assert.equal(k.host, "https://api.minimax.cn");
  const d = await B.queryBalance({ apiKey: FAKE }, k);
  assert.equal(d.plan.length, 2);
  assert.deepEqual(seen.at(-1), { u: REMAINS_URL, auth: `Bearer ${FAKE}` });
  assert.equal(billKind({ baseUrl: "https://api.minimax.io/anthropic", billingKind: "minimax-plan" }, "minimax").host, "https://api.minimax.io");
  assert.equal(billKind({ baseUrl: "https://api.minimax.cn/anthropic" }, "minimax-plan").kind, "none", "旧顶层 ID 本身不再是套餐身份证明");
  assert.equal(billKind({ baseUrl: "https://api.minimax.cn/anthropic" }, "minimax").kind, "none");
  assert.equal(billKind({ baseUrl: "https://api.minimax.cn/anthropic" }).kind, "none");
  assert.equal(billKind({ baseUrl: "https://api.minimax.cn.evil.example/anthropic" }, "minimax-plan").kind, "none");
  assert.equal(billKind({ baseUrl: "http://api.minimax.cn/anthropic" }, "minimax-plan").kind, "none");
});

test("M Plan 条目：端点、默认模型、订阅 Key 入口", () => {
  const p = providerById("minimax-plan");
  assert.equal(p.baseUrl, "https://api.minimax.cn/anthropic");
  assert.equal(p.modelsUrl, "https://api.minimax.cn/v1/models");
  assert.equal(p.keyUrl, "https://platform.minimax.cn/console/plan");
  assert.equal(p.authStyle, "bearer");
  assert.equal(p.defaultModel, "MiniMax-M4");
  assert.equal(p.fastModel, "MiniMax-M3.1-Flash");
  const intl = p.endpoints.find((e) => e.id === "intl");
  assert.equal(intl.baseUrl, "https://api.minimax.io/anthropic");
  assert.equal(intl.keyUrl, "https://platform.minimax.io/console/plan");
  // 按量计费那条照旧
  const payg = providerById("minimax");
  assert.equal(payg.baseUrl, "https://api.minimax.cn/anthropic");
  assert.equal(payg.defaultModel, "MiniMax-M4");
});

test("清单只回 id：窗口和思考档位从目录补，claude 不再按 200k 压", async () => {
  const p = providerById("minimax-plan");
  const list = await fetchModels(true, p);
  assert.deepEqual(seen.at(-1), { u: "https://api.minimax.cn/v1/models", auth: `Bearer ${FAKE}` });
  assert.equal(list.length, LIST.data.length);
  assert.ok(list.every((m) => m.context_window > 0), JSON.stringify(list.map((m) => [m.id, m.context_window])));
  const m4 = list.find((m) => m.id === "MiniMax-M4");
  assert.equal(m4.context_window, 1000000);
  assert.deepEqual(effortLevelsOf(m4, p), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(m4.effort.default_level, "max");
  const flash = list.find((m) => m.id === "MiniMax-M3.1-Flash");
  assert.equal(flash.context_window, 1000000);
  assert.deepEqual(effortLevelsOf(flash, p), ["low", "medium", "high", "xhigh", "max"]);
  const m3 = list.find((m) => m.id === "MiniMax-M3");
  assert.equal(m3.context_window, 1000000);
  assert.deepEqual(effortLevelsOf(m3, p), []);
  assert.deepEqual(m3.effort, { supported_levels: [], default_level: null }, "M3 官方明确不支持调节 effort，不能沿用旧三档猜测");
  for (const m of list) assert.equal(claudeEnv({ provider: p, model: m.id }).CLAUDE_CODE_MAX_CONTEXT_TOKENS, String(m.context_window), m.id);
  // 冷启动（还没拉过清单）也带着窗口
  assert.equal(cachedModels(providerById("minimax")).find((m) => m.id === "MiniMax-M4").context_window, 1000000);
});

test("M Plan 选择窗口未知的 DeepSeek 型号：真实环境和压缩线显示都保留用户设置的 400k", async () => {
  const p = providerById("minimax-plan"), id = "deepseek-window-unknown-fixture";
  await fetchModels(true, p);   // 只走上面的本地 fetch 假响应
  const info = currentModelInfo(id, p);
  assert.equal(Number(info.context_window) || 0, 0, "清单没认出的型号不能借别的模型窗口");
  const old = SETTINGS.autoCompactWindow, want = 400 * 1024;
  SETTINGS.autoCompactWindow = want;
  try {
    assert.equal(claudeEnv({ provider: p, model: id }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, String(want), "真实环境原样下发");
    assert.equal(compactLineOf(SETTINGS.autoCompactWindow, Number(info.context_window) || 0, p), want, "显示不再另造 200k");
  } finally { SETTINGS.autoCompactWindow = old; }
});

test("M Plan 的不限窗口实际渲染为「不限」，摘要、空额度与智谱原有文案不串线", () => {
  const ui = loadBillUi();
  const b = { kind: "minimax-plan", plan: [
    { window: "5h", pct: 0, resetsAt: 0, unlimited: true },
    { window: "week", pct: 19, resetsAt: 1797274352477 },
  ] };
  const html = ui.billRows(b, { id: "minimax-plan" }, false);
  assert.ok(html.includes("不限") && html.includes("M Plan 订阅额度"), html);
  assert.equal((html.match(/class="quota-bar"/g) || []).length, 1, "不限窗口不画无意义的百分比条");
  assert.equal(ui.billBrief(b).text, "5 小时 不限 · 每周 19%");
  const empty = ui.billRows({ kind: "minimax-plan", plan: [] }, { id: "minimax-plan" }, false);
  assert.ok(empty.includes("查不到这个接口的额度") && !empty.includes("智谱"), empty);
  assert.ok(ui.billRows({ kind: "glm", plan: [] }, { id: "glm" }, false).includes("智谱"), "智谱原有说明保持不动");
});

function loadBillUi() {
  const src = fs.readFileSync(new URL("../web/app/09-settings.js", import.meta.url), "utf8");
  const fn = slice(src, "  const billCur = () =>", "  async function loadBill(p, force) {", "09-settings.js");
  const ctx = { I18N: { lang: "zh" }, t: T, esc: ESC, qbWarnCfg: () => ({ bal: 0 }) };
  vm.runInNewContext(`${fn}\nglobalThis.__bill = { billRows, billBrief };`, ctx);
  return ctx.__bill;
}
