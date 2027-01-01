// Kimi Code Plan：订阅 API Key 与开放平台按量 Key 分开；额度兼容官方 CLI 当前响应和 API Key 已实测的旧响应。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { billKind, providerById, _billForTest } from "../gw/providers.mjs";
import { dropModelCache, fetchModels, normalizeModels } from "../gw/models.mjs";
import { claudeEnv } from "../gw/claude.mjs";
import { slice, T, ESC } from "./fixtures/card-vm.mjs";

const KEY = "fixture-kimi-key-NOT-REAL";
// 2026-12-10 经用户许可，用现有 Kimi Plan Key 实测官方 /coding/v1/models；has_more=false。
// 响应里 limit.context 与 context_length 逐项一致。这里只留非敏感模型元数据，不含密钥。
const LIVE_WINDOWS = [
  ["kimi-for-coding", 1048576], ["kimi-for-coding-highspeed", 262144],
  ["k3", 1048576], ["k3-256k", 262144], ["k3.1-pro", 1048576], ["k3.1-pro-highspeed", 1048576],
];

async function query(t, payload, baseUrl = "https://api.kimi.com/coding") {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls.push({ url: String(url), opts });
    return new Response(typeof payload === "string" ? payload : JSON.stringify(payload), {
      status: 200, headers: { "content-type": "application/json" },
    });
  });
  const out = await _billForTest.queryBalance({ baseUrl, apiKey: KEY }, billKind({ baseUrl }));
  return { out, calls };
}

test("Kimi Code Plan 是独立预置：官方订阅端点、模型 ID 与按量 Kimi 不混用", () => {
  const p = providerById("kimi-plan");
  assert.ok(p, "缺少 kimi-plan 预置");
  assert.equal(p.label, "Kimi Code Plan");
  assert.equal(p.group, "third");
  assert.equal(p.authStyle, "x-api-key", "Claude Code 官方示例使用 ANTHROPIC_API_KEY");
  assert.equal(p.modelsAuth, "bearer", "模型清单与额度接口使用 Bearer");
  assert.equal(p.defaultModel, "k3.1-pro");
  assert.equal(p.fastModel, "k3.1-pro", "高档套餐之外不要默认选受限的高速模型");
  assert.equal(p.endpoints[0].baseUrl, "https://api.kimi.com/coding");
  assert.equal(p.endpoints[0].modelsUrl, "https://api.kimi.com/coding/v1/models");
  assert.equal(p.endpoints[1].baseUrl, "https://api.kimi.ai/coding");
  assert.equal(p.endpoints[1].modelsUrl, "https://api.kimi.ai/coding/v1/models");
  assert.deepEqual(p.fallbackModels.map((m) => [m.id, m.context_window]), LIVE_WINDOWS,
    "离线回退也与真实账户清单一致，不得把 1M 型号错标成 256K");
  assert.ok(!p.fallbackModels.some((m) => m.id === "k3.1-pro[1m]"), "真实清单没有另行返回这个别名");
  assert.ok(p.fallbackModels.some((m) => m.id === "kimi-for-coding"));
  assert.equal(providerById("kimi").defaultModel, "kimi-k3.1-pro", "原有按量预置保持不变");
  assert.ok(!p.fallbackModels.some((m) => m.id === "kimi-k3.1-pro"), "订阅侧不能使用按量侧的模型 ID");
});

test("Kimi 额度只认 HTTPS 官方主机；伪装域名、账号密码和明文地址一律不认", () => {
  assert.deepEqual(billKind({ baseUrl: "https://api.kimi.com/coding" }), { kind: "kimi-plan", host: "https://api.kimi.com" });
  assert.deepEqual(billKind({ baseUrl: "https://api.kimi.ai/coding/" }), { kind: "kimi-plan", host: "https://api.kimi.ai" });
  for (const baseUrl of [
    "https://api.kimi.com.evil.example/coding", "https://api.kimi.ai.proxy.example/coding",
    "https://api.kimi.com@evil.example/coding", "https://user:pw@api.kimi.com/coding",
    "http://api.kimi.com/coding", "https://api.moonshot.cn/anthropic",
  ]) assert.equal(billKind({ baseUrl }).kind, baseUrl.includes("moonshot") ? "kimi" : "none", baseUrl);
});

test("官方 /coding/v1/models 的 limit 和 modalities 能归一成上下文与输入能力", () => {
  const [m] = normalizeModels({ data: [{
    id: "k3.1-pro", display_name: "Kimi K3.1 Pro",
    limit: { context: 262144, output: 8192 }, modalities: { input: ["text", "image", "video"], output: ["text"] },
  }] });
  assert.equal(m.name, "Kimi K3.1 Pro");
  assert.equal(m.context_window, 262144);
  assert.equal(m.max_output_tokens, 8192);
  assert.deepEqual(m.input_modalities, ["text", "image", "video"]);
  const [legacy] = normalizeModels({ data: [{ id: "legacy", context_length: 1048576 }] });
  assert.equal(legacy.context_window, 1048576, "limit 缺失时也认官方原生 context_length");
});

test("真实账户的六个模型全部读取，并逐个把准确窗口注入 Claude Code", async (t) => {
  dropModelCache(); t.after(() => dropModelCache());
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls.push({ url: String(url), opts });
    return Response.json({ data: LIVE_WINDOWS.map(([id, context]) => ({
      id, display_name: id, context_length: context, limit: { context },
      modalities: { input: ["text", "image"], output: ["text"] },
    })), has_more: false });
  });
  const p = { ...providerById("kimi-plan"), id: "kimi-plan-live-fixture", apiKey: KEY };
  const list = await fetchModels(true, p);
  assert.deepEqual(list.map((m) => [m.id, m.context_window]), LIVE_WINDOWS);
  assert.equal(calls.length, 1, "has_more=false，不应漏掉第二页或多发请求");
  assert.equal(calls[0].opts.headers.Authorization, `Bearer ${KEY}`);
  for (const [id, context] of LIVE_WINDOWS) {
    const env = claudeEnv({ provider: p, model: id });
    assert.equal(env.ANTHROPIC_MODEL, id);
    assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, String(context), `${id} 不得按未知模型锁在 200k`);
  }
});

test("官方 CLI 当前 usages 响应：五小时、旧套餐周额度、会员月总额度和重置时间", async (t) => {
  const { out, calls } = await query(t, {
    user: { membership: { level: "LEVEL_ADVANCED" } },
    usages: {
      limit_5h: { used_ratio: 0.3, reset_time: "2026-12-11T18:00:00Z" },
      limit_7d: { used_ratio: "0.2", reset_time: "2026-12-17T00:00:00Z" },
      limit_month_total: { used_ratio: 0.4, reset_time: "2027-01-01T00:00:00Z" },
      limit_month_code: { used_ratio: 0.25, reset_time: "2027-01-01T00:00:00Z" },
    },
  });
  assert.equal(out.level, "LEVEL_ADVANCED");
  assert.deepEqual(out.plan, [
    { window: "5h", pct: 30, resetsAt: Date.parse("2026-12-11T18:00:00Z") },
    { window: "week", pct: 20, resetsAt: Date.parse("2026-12-17T00:00:00Z") },
    { window: "month", pct: 40, resetsAt: Date.parse("2027-01-01T00:00:00Z") },
  ], "monthCode 是月总额度的拆分，不能冒充第二个月额度");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.kimi.com/coding/v1/usages");
  assert.equal(calls[0].opts.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(calls[0].opts.headers.Accept, "application/json");
});

test("新套餐没有 limit_7d 就只显示五小时和月额度；海外请求只去 api.kimi.ai", async (t) => {
  const { out, calls } = await query(t, {
    usages: {
      limit_5h: { used_ratio: 0.5, reset_time: "2026-12-10T20:00:00Z" },
      limit_month_total: { used_ratio: 0.1 },
    },
  }, "https://api.kimi.ai/coding/");
  assert.deepEqual(out.plan.map((x) => [x.window, x.pct, x.resetsAt]), [
    ["5h", 50, Date.parse("2026-12-10T20:00:00Z")], ["month", 10, 0],
  ]);
  assert.equal(calls[0].url, "https://api.kimi.ai/coding/v1/usages");
});

test("订阅 API Key 已实测的旧响应：从 300 分钟 limits、usage、totalQuota 读三类百分比", async (t) => {
  const { out } = await query(t, {
    user: { membership: { level: "LEVEL_ADVANCED" } },
    usage: { limit: "100", used: "2", remaining: "98", resetTime: "2026-12-17T07:05:56Z" },
    limits: [
      { window: { duration: 60, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "99" } },
      { window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "7", remaining: "93", resetTime: "2026-12-10T12:05:56Z" } },
    ],
    totalQuota: { limit: "100", remaining: "60" },
  });
  assert.deepEqual(out.plan, [
    { window: "5h", pct: 7, resetsAt: Date.parse("2026-12-10T12:05:56Z") },
    { window: "week", pct: 2, resetsAt: Date.parse("2026-12-17T07:05:56Z") },
    { window: "month", pct: 40, resetsAt: 0 },
  ]);
});

test("200 也不能把 HTML、数组或带坏配额字段的响应当作零用量", async (t) => {
  const payloads = ["<html>login</html>", [], null, { usages: { limit_5h: { used_ratio: "not-a-number" } } }];
  for (const [i, payload] of payloads.entries()) await t.test(`畸形响应 ${i}`, async (st) => {
    await assert.rejects(query(st, payload), /Kimi Code|额度|JSON/);
  });
});

function loadBillUi(lang = "zh") {
  const src = fs.readFileSync(new URL("../web/app/09-settings.js", import.meta.url), "utf8");
  const fn = slice(src, "  const billCur = () =>", "  async function loadBill(p, force) {", "09-settings.js");
  const ctx = { I18N: { lang }, t: T, esc: ESC, qbWarnCfg: () => ({ bal: 0 }) };
  vm.runInNewContext(`${fn}\nglobalThis.__bill = { billRows, billBrief };`, ctx);
  return ctx.__bill;
}

test("套餐界面复用现有五小时/周/月与摘要；Kimi 不再显示智谱说明", () => {
  const ui = loadBillUi();
  const plan = [{ window: "5h", pct: 30, resetsAt: 0 }, { window: "month", pct: 40, resetsAt: 0 }];
  const html = ui.billRows({ kind: "kimi-plan", plan }, { id: "kimi-plan" }, false);
  assert.ok(html.includes("5 小时") && html.includes("每月"), html);
  assert.ok(!html.includes("智谱"), html);
  assert.equal(ui.billBrief({ kind: "kimi-plan", plan }).text, "5 小时 30% · 每月 40%");
  const empty = ui.billRows({ kind: "kimi-plan", plan: [] }, { id: "kimi-plan" }, false);
  assert.ok(empty.includes("查不到这个接口的额度"), empty);
  assert.ok(!empty.includes("智谱"), empty);
  assert.ok(ui.billRows({ kind: "glm", plan }, { id: "glm" }, false).includes("智谱"), "智谱原有说明保持不动");
});

test("归档桶 tokOld 有历史记录时仍显示今日与累计 token，不误报未开始记录", () => {
  const ui = loadBillUi();
  const archived = ui.billRows({ kind: "kimi-plan", plan: [], tok: [], tokOld: { in: 0, out: 1200, cache: 500 } }, { id: "kimi" }, false);
  assert.ok(!archived.includes("用这个接口跑完一轮后开始记录"), archived);
  assert.ok(archived.includes("输入 0 · 输出 0 · 缓存 0"), archived);
  assert.ok(!archived.includes("累计 token</span><span>—"), archived);
});

test("用量页和速览卡按币种显示离线消费，恢复汇率后只汇总一次，兼容旧单币接口", () => {
  const { billRows } = loadBillUi("en");
  const now = Date.now();
  const data = {
    kind: "kimi", since: now, ledgerCurrency: "USD", spends: [[now, 4]], spentOld: 3,
    spendLedgers: [
      { currency: "CNY", spends: [[now, 7], [now, 7]], spentOld: 7 },
      { currency: "USD", spends: [[now, 2], [now, 2]], spentOld: 3 },
    ],
  };
  const values = (b, brief) => Array.from(billRows(b, { id: "kimi" }, brief).matchAll(/<b>([^<]*)<\/b>/g), (m) => m[1]);
  const yuan = (n) => new Intl.NumberFormat("en", { style: "currency", currency: "CNY" }).format(n);
  for (const brief of [false, true]) {
    assert.deepEqual(values(data, brief), [yuan(14) + " · $4.00", yuan(21) + " · $7.00"]);
    assert.deepEqual(values({ ...data, fx: { rate: 7, at: now, src: "test" } }, brief), ["≈ $6.00", "≈ $10.00"]);
    assert.deepEqual(values({ ...data, spendLedgers: undefined }, brief), ["$4.00", "$7.00"]);
  }
});

test("钉在旧 kimi-plan 的会话：顶栏与用量主卡识别为 Kimi 且不把主接口重复列进其他接口", async () => {
  const src = fs.readFileSync(new URL("../web/app/09-settings.js", import.meta.url), "utf8");
  const qbFn = slice(src, '  const QB = { cur: null, seq: 0, targetId: "", targetSig: "", inflightId: "", inflightSig: "", inflightProvisional: false, rev: 0 };', "  function qbPaint(br) {", "09-settings.js");
  const acctFn = slice(src, "  const usOther = new Map();", "  // 提醒设置", "09-settings.js");
  const billCalls = [];
  const els = new Map([
    ["us-acct", {}],
    ["us-acct-name", { textContent: "" }],
    ["us-acct-cur", { innerHTML: "" }],
    ["us-acct-others", {
      innerHTML: "",
      querySelectorAll: () => [],
      querySelector(sel) {
        return sel === "details"
          ? (this.innerHTML.includes("<details") ? {} : null)
          : { querySelector: () => ({ textContent: "", classList: { toggle: () => {} } }), open: false };
      },
    }],
  ]);
  const ctx = {
    I18N: { lang: "zh" }, t: T, esc: ESC, CSS: { escape: (s) => s },
    $: (id) => els.get(id) || null,
    pageVisit: 1, pageVisible: (name, v = 1) => name === "usage" && v === 1,
    latest: () => () => true,
    state: {
      serverStatus: { provider: "deepseek", keyMode: "key" },
      provList: [
        { id: "deepseek", label: "DeepSeek", keyMode: "key" },
        { id: "kimi", label: "Kimi", keyMode: "key" },
      ],
    },
    curProv: () => "kimi-plan",
    provOf: (id) => ctx.state.provList.find((p) => p.id === id) || null,
    provLabel: (id) => (ctx.provOf(id)?.label) || id,
    provName: () => "DeepSeek",
    pLabel: (p) => p.label,
    quotaWins: () => [],
    quotaHtml: () => "",
    billRows: (b) => `TOK:${(b.tok || []).length}`,
    billBrief: () => ({ text: "ok", lvl: 0 }),
    qbPaint: () => {},
    qbRemind: () => {},
    qcRender: () => {},
    api: async (u) => { billCalls.push(u); return { kind: "kimi-plan", plan: [], tok: [[Date.now(), 10, 5, 20]] }; },
    sameGet: async (u) => u === "/api/providers" ? { providers: [
      { id: "deepseek", label: "DeepSeek", hasKey: true },
      { id: "kimi", label: "Kimi", hasKey: true },
    ] } : {},
  };
  vm.runInNewContext(`${qbFn}\n${acctFn}\nglobalThis.__acct = { loadAcctCard, QB };`, ctx);
  await ctx.__acct.loadAcctCard(false);
  assert.equal(els.get("us-acct-name").textContent, "Kimi");
  assert.equal(els.get("us-acct-cur").innerHTML, "TOK:1");
  assert.equal(billCalls[0], "/api/billing?id=kimi-plan");
  assert.ok(els.get("us-acct-others").innerHTML.includes('data-id="deepseek"'), els.get("us-acct-others").innerHTML);
  assert.ok(!els.get("us-acct-others").innerHTML.includes('data-id="kimi"'), els.get("us-acct-others").innerHTML);
});

test("冷启动 provList 尚未返回时：钉在 kimi-plan 的当前会话直接查询 kimi-plan 额度，不误落到全局接口", async () => {
  const src = fs.readFileSync(new URL("../web/app/09-settings.js", import.meta.url), "utf8");
  const qbFn = slice(src, '  const QB = { cur: null, seq: 0, targetId: "", targetSig: "", inflightId: "", inflightSig: "", inflightProvisional: false, rev: 0 };', "  function qbPaint(br) {", "09-settings.js");
  const calls = [];
  const ctx = {
    t: T, esc: ESC,
    state: {
      serverStatus: { provider: "deepseek", keyMode: "key" },
      provList: [], // 冷启动尚未拉回 /api/models
    },
    pageVisible: () => false, curProv: () => "kimi-plan",
    provOf: (id) => ctx.state.provList.find((p) => p.id === id) || null,
    provLabel: (id) => (ctx.provOf(id)?.label) || id,
    provName: () => "DeepSeek",
    quotaWins: () => [],
    billBrief: () => ({ text: "5 小时 10%", lvl: 0 }),
    qbPaint: () => {},
    qbRemind: () => {},
    qcRender: () => {},
    api: async (u) => {
      calls.push(u);
      return { kind: "kimi-plan", plan: [{ window: "5h", pct: 10 }] };
    },
  };
  vm.runInNewContext(`${qbFn}\nglobalThis.__qb = { qbLoad, QB };`, ctx);
  await ctx.__qb.qbLoad(false);
  assert.deepEqual(calls, ["/api/billing?id=kimi-plan"]);
  assert.equal(ctx.__qb.QB.cur.id, "kimi-plan");
  assert.equal(ctx.__qb.QB.cur.canonId, "kimi");
  assert.equal(ctx.__qb.QB.cur.name, "Kimi");
  assert.equal(ctx.__qb.QB.cur.provisional, true);
});

test("P2-H：全局查询在途、厂商清单先到、会话后解析为 kimi-plan，以及 A→B→A 快速切换时均绝不提交过期额度回执", async () => {
  const src = fs.readFileSync(new URL("../web/app/09-settings.js", import.meta.url), "utf8");
  const qbFn = slice(src, '  const QB = { cur: null, seq: 0, targetId: "", targetSig: "", inflightId: "", inflightSig: "", inflightProvisional: false, rev: 0 };', "  function qbPaint(br) {", "09-settings.js");
  let activeSessionProv = "";
  const pendingReqs = [];
  const ctx = {
    t: T, esc: ESC,
    state: {
      serverStatus: { provider: "deepseek", keyMode: "key" },
      provList: [],
    },
    pageVisible: () => false, curProv: () => activeSessionProv,
    provOf: (id) => ctx.state.provList.find((p) => p.id === id) || null,
    provLabel: (id) => (ctx.provOf(id)?.label) || id,
    provName: () => "DeepSeek",
    quotaWins: () => [],
    billBrief: () => ({ text: "ok", lvl: 0 }),
    qbPaint: () => {},
    qbRemind: () => {},
    qcRender: () => {},
    api: (u) => new Promise((resolve) => { pendingReqs.push({ u, resolve }); }),
  };
  vm.runInNewContext(`${qbFn}\nglobalThis.__qb = { qbLoad, qbSyncTarget, QB };`, ctx);

  // 场景 1：首轮全局 deepseek 查询在途（QB.cur 仍为 null），随后清单先到、会话解析为 kimi-plan，旧 deepseek 后回
  const pGlobal = ctx.__qb.qbLoad(false);
  assert.equal(pendingReqs.length, 1);
  assert.equal(pendingReqs[0].u, "/api/billing?id=deepseek");
  ctx.state.provList = [
    { id: "deepseek", label: "DeepSeek", keyMode: "key" },
    { id: "kimi", label: "Kimi", keyMode: "key" },
  ];
  ctx.__qb.qbSyncTarget();
  activeSessionProv = "kimi-plan";
  ctx.__qb.qbSyncTarget(); // 对应 provChanged()
  assert.equal(pendingReqs.length, 2);
  assert.equal(pendingReqs[1].u, "/api/billing?id=kimi-plan");

  // 旧的全局 deepseek 回执先返回，随后 kimi-plan 返回
  pendingReqs[0].resolve({ kind: "deepseek", currency: "CNY", balance: 10 });
  await pGlobal;
  assert.equal(ctx.__qb.QB.cur, null, "过期全局 deepseek 回执不得写入 QB.cur");
  pendingReqs[1].resolve({ kind: "kimi-plan", plan: [{ window: "5h", pct: 15 }] });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.__qb.QB.cur?.id, "kimi-plan");

  // 场景 2：A(kimi-plan) → B(deepseek) → A(kimi-plan) 快速切回，在途 B 的晚到回执必须被作废
  pendingReqs.length = 0;
  activeSessionProv = "deepseek";
  ctx.__qb.qbSyncTarget();
  assert.equal(pendingReqs.length, 1);
  assert.equal(pendingReqs[0].u, "/api/billing?id=deepseek");
  activeSessionProv = "kimi-plan";
  ctx.__qb.qbSyncTarget();
  pendingReqs[0].resolve({ kind: "deepseek", currency: "CNY", balance: 99 });
  if (pendingReqs[1]) pendingReqs[1].resolve({ kind: "kimi-plan", plan: [{ window: "5h", pct: 20 }] });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.__qb.QB.cur?.id, "kimi-plan", "A→B→A 切回后 B 的迟到回执不得覆盖 A");
});

test("P2-06：同一 kimi 从按量切换到 cn-plan 后作废在途按量回执，且旧非空 provList 缺失新钉接口时仍按新接口暂查", async () => {
  const src = fs.readFileSync(new URL("../web/app/09-settings.js", import.meta.url), "utf8");
  const qbFn = slice(src, '  const QB = { cur: null, seq: 0, targetId: "", targetSig: "", inflightId: "", inflightSig: "", inflightProvisional: false, rev: 0 };', "  function qbPaint(br) {", "09-settings.js");
  let activeSessionProv = "";
  const pendingReqs = [];
  let modelsReloaded = 0;
  const ctx = {
    t: T, esc: ESC,
    state: {
      serverStatus: { provider: "kimi", keyMode: "key", upstream: "https://api.moonshot.cn/anthropic" },
      providers: [{ id: "kimi", endpoint: "cn", baseUrl: "https://api.moonshot.cn/anthropic", hasKey: true, keyTail: "1111" }],
      provList: [{ id: "kimi", label: "Kimi", keyMode: "key" }],
    },
    pageVisible: () => false, curProv: () => activeSessionProv,
    provOf: (id) => ctx.state.provList.find((p) => p.id === id) || null,
    provLabel: (id) => (ctx.provOf(id)?.label) || id,
    provName: () => "Kimi",
    loadModels: async () => { modelsReloaded++; },
    quotaWins: () => [],
    billBrief: () => ({ text: "ok", lvl: 0 }),
    qbPaint: () => {},
    qbRemind: () => {},
    qcRender: () => {},
    api: (u) => new Promise((resolve) => { pendingReqs.push({ u, resolve }); }),
  };
  vm.runInNewContext(`${qbFn}\nglobalThis.__qb = { qbLoad, qbSyncTarget, qbInvalidate, QB };`, ctx);

  // 1) 同 ID kimi 按量查询在途，保存切换到 cn-plan 后旧按量响应晚到，绝不写入 balance=9
  const pOldPayg = ctx.__qb.qbLoad(false);
  assert.equal(pendingReqs.length, 1);
  ctx.state.providers = [{ id: "kimi", endpoint: "cn-plan", baseUrl: "https://api.kimi.com/coding/", hasKey: true, keyTail: "2222" }];
  ctx.state.serverStatus = { provider: "kimi", keyMode: "key", upstream: "https://api.kimi.com/coding/" };
  ctx.__qb.qbInvalidate(true);
  assert.equal(pendingReqs.length, 2, "同 ID 切线路后应立即补发新线路额度查询");
  pendingReqs[0].resolve({ kind: "kimi", currency: "CNY", balance: 9 });
  await pOldPayg;
  assert.equal(ctx.__qb.QB.cur, null, "旧按量线路的迟到回执必须被丢弃");
  pendingReqs[1].resolve({ kind: "kimi-plan", plan: [{ window: "5h", pct: 25 }] });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.__qb.QB.cur?.bill?.kind, "kimi-plan");

  // 2) 本地已有非空旧 provList（不含 custom-2），新会话钉在 custom-2 时仍按 custom-2 查询并触发清单补拉
  pendingReqs.length = 0;
  activeSessionProv = "custom-2";
  ctx.__qb.qbSyncTarget();
  assert.equal(pendingReqs.length, 1);
  assert.equal(pendingReqs[0].u, "/api/billing?id=custom-2");
  assert.equal(modelsReloaded, 1);
  pendingReqs[0].resolve({ kind: "none", tok: [] });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.__qb.QB.cur?.id, "custom-2");
  assert.equal(ctx.__qb.QB.cur?.provisional, true);
});

test("另一窗口切换同 ID 上游：轮询作废旧线路回执，顶栏、速览和用量主卡同步", async () => {
  const src = fs.readFileSync(new URL("../web/app/09-settings.js", import.meta.url), "utf8");
  const boot = fs.readFileSync(new URL("../web/app/19-boot.js", import.meta.url), "utf8");
  const qbFn = slice(src, "  const QB = {", "  function qbPaint(br) {", "09-settings.js");
  const acctFn = slice(src, "  const usOther = new Map();", "  // 提醒设置", "09-settings.js");
  const pollFn = slice(boot, "      state.serverStatus = s;", "      state.safeMode = !!s.safeMode;", "19-boot.js");
  const old = { provider: "kimi", keyMode: "key", upstream: "https://api.moonshot.cn/anthropic" };
  const plan = { ...old, upstream: "https://api.kimi.com/coding/" };
  const pending = [], main = {}, els = {
    "us-acct": {}, "us-acct-name": {}, "us-acct-cur": main,
    "us-acct-others": { querySelectorAll: () => [], querySelector: () => null },
  };
  let seq = 0;
  const ctx = {
    t: T, esc: ESC, $: (id) => els[id], pageVisit: 1,
    pageVisible: (name, v = 1) => name === "usage" && v === 1,
    latest: () => { const mine = ++seq; return () => mine === seq; },
    state: {
      serverStatus: old,
      providers: [{ id: "kimi", endpoint: "cn", baseUrl: old.upstream, keyTail: "1111", hasKey: true }],
      provList: [{ id: "kimi", keyMode: "key", label: "Kimi" }],
    },
    curProv: () => "kimi", provOf: (id) => ctx.state.provList.find((p) => p.id === id),
    provName: () => "Kimi", qbLast: null,
    api: () => new Promise((resolve) => pending.push(resolve)),
    sameGet: async () => ({ providers: [] }),
    billRows: (b) => b.plan ? b.plan[0].pct + "%" : String(b.balance),
    qbPaint: () => { ctx.top = ctx.ui.QB.cur?.bill; }, qcRender: () => { ctx.quick = ctx.ui.QB.cur?.bill; },
    qbRemind() {},
  };
  vm.runInNewContext(`${qbFn}\n${acctFn}\nfunction poll(s) { ${pollFn} }\nglobalThis.ui = { QB, qbLoad, qbInvalidate, loadAcctCard, poll };`, ctx);
  const { QB, loadAcctCard, qbLoad, qbInvalidate, poll } = ctx.ui;
  const first = loadAcctCard(false);
  pending[0]({ balance: 12 });
  await first;
  assert.equal(main.innerHTML, "12");

  // 只有 /api/status 收到新上游，/api/providers 缓存仍然指向旧按量线路。
  const stale = loadAcctCard(true);
  poll(plan);
  poll(plan);
  assert.equal(pending.length, 3, "重复轮询不得打断同一路线的在途请求");
  assert.equal(QB.cur, null);
  assert.doesNotMatch(main.innerHTML, /12/);
  pending[1]({ balance: 9 });
  await stale;
  assert.equal(QB.cur, null);
  assert.doesNotMatch(main.innerHTML, /9|12/);
  pending[2]({ kind: "kimi-plan", plan: [{ window: "5h", pct: 25 }] });
  await new Promise((r) => setImmediate(r));
  assert.equal(main.innerHTML, "25%");
  assert.equal(ctx.top, ctx.quick);
  assert.equal(ctx.top.plan[0].pct, 25);
  poll(plan);
  assert.equal(pending.length, 3);

  // 速览重新加载直接抢先完成，旧用量页回执到达后也不能重绘旧卡片。
  const late = loadAcctCard(true);
  qbInvalidate();
  const newer = qbLoad(false);
  pending[4]({ kind: "kimi-plan", plan: [{ window: "5h", pct: 35 }] });
  await newer;
  assert.equal(main.innerHTML, "35%");
  pending[3]({ balance: 88 });
  await late;
  assert.equal(main.innerHTML, "35%");
  assert.equal(ctx.top.plan[0].pct, 35);

  // 离开用量页时换回按量线路，重进页面的网络查询失败也只能保留新线路缓存。
  const visible = ctx.pageVisible;
  ctx.pageVisible = () => false;
  poll(old);
  pending[5]({ balance: 8 });
  await new Promise((r) => setImmediate(r));
  assert.equal(main.innerHTML, "35%", "隐藏页不写入 DOM");
  ctx.pageVisible = visible;
  const reopen = loadAcctCard(false);
  assert.equal(main.innerHTML, "8");
  pending[6](null);
  await reopen;
  assert.equal(main.innerHTML, "8");

  // P2-03：GLM 与 MiniMax 国内按量（cn）和套餐（cn-plan）共用同一 upstream URL，另一窗口切换线路后通过 providerEndpoint / providersRev 立即作废旧 91% 回执。
  for (const [pid, label, sameUrl, planKind] of [
    ["glm", "GLM", "https://open.bigmodel.cn/api/anthropic", "glm"],
    ["minimax", "MiniMax", "https://api.minimaxi.com/anthropic", "minimax-plan"],
  ]) {
    pending.length = 0;
    ctx.curProv = () => pid;
    ctx.provName = () => label;
    ctx.state.providers = [{ id: pid, endpoint: "cn-plan", baseUrl: sameUrl, keyTail: "2222", hasKey: true }];
    ctx.state.provList = [{ id: pid, keyMode: "key", label }];
    const stPlan = { provider: pid, providerEndpoint: "cn-plan", providersRev: 10, keyMode: "key", upstream: sameUrl };
    const stPayg = { provider: pid, providerEndpoint: "cn", providersRev: 11, keyMode: "key", upstream: sameUrl };
    poll(stPlan);
    pending[0]({ kind: planKind, plan: [{ window: "5h", pct: 25 }] });
    await new Promise((r) => setImmediate(r));
    assert.equal(main.innerHTML, "25%", `${pid} 初始显示套餐 25%`);

    // 启动一笔旧套餐慢查询，随后另一窗口切到共用同一 URL 的 cn 按量线路（本窗口 state.providers 仍滞留 cn-plan）
    const slowOldPlan = loadAcctCard(true);
    poll(stPayg);
    poll(stPayg);
    assert.equal(pending.length, 3, `${pid} 同 URL 切线路应触发一次新查询且重复轮询不重发`);
    assert.equal(QB.cur, null, `${pid} 切线路瞬间应撤下旧套餐缓存`);
    // 旧套餐迟到返回 91%，必须被丢弃
    pending[1]({ kind: planKind, plan: [{ window: "5h", pct: 91 }] });
    await slowOldPlan;
    assert.equal(QB.cur, null, `${pid} 迟到的旧套餐 91% 不得写入 QB.cur`);
    assert.doesNotMatch(main.innerHTML, /91%/, `${pid} 用量主卡不得被旧套餐 91% 覆盖`);
    // 新按量余额 ¥12 返回，顶栏、速览卡与用量主卡同步显示 12
    pending[2]({ balance: 12, currency: "CNY" });
    await new Promise((r) => setImmediate(r));
    assert.equal(main.innerHTML, "12", `${pid} 用量主卡应显示新按量余额 12`);
    assert.equal(ctx.top?.balance, 12, `${pid} 顶栏应显示新按量余额 12`);
    assert.equal(ctx.quick?.balance, 12, `${pid} 速览卡应显示新按量余额 12`);
  }
});
