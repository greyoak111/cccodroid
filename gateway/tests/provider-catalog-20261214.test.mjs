// 2026-12-14 原厂／大云目录：线路合成、多作用域 Key、旧 Plan 合并与逐型号能力边界。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const GW = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "gw");
const ROOT = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "provider-catalog-"));
let seq = 0;
function scenario(files, code) {
  const home = path.join(ROOT, "h" + ++seq);
  fs.mkdirSync(home, { recursive: true });
  for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(home, f), typeof v === "string" ? v : JSON.stringify(v));
  const src = `const P = await import(${JSON.stringify(path.join(GW, "providers.mjs"))}); ${code}; process.exit(0);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", src], {
    env: { ...process.env, CCAPP_HOME: home, HOME: home, CCAPP_WORKSPACE: path.join(home, "ws"), CCAPP_PREFIX: "" }, encoding: "utf8", timeout: 30000,
  });
  return { rc: r.status, out: r.stdout.trim().split("\n").pop(), err: r.stderr, home };
}
const empty = { "ccapp-providers.json": { active: "deepseek", providers: {} } };

test("endpoint 级鉴权、白名单、默认型号、计费与 catalog 全部参与合成", () => {
  const r = scenario({ "ccapp-providers.json": { active: "qwen", providers: {
    qwen: { endpoint: "coding", apiKeys: { "cn-coding": "synthetic-coding" } },
  } } }, `
    const q = P.providerById("qwen");
    const k = P._providerForTest.composeProvider("kimi", { endpoint: "cn-plan", apiKeys: { "cn-plan": "synthetic-plan" } });
    console.log(JSON.stringify({ q: { base: q.baseUrl, model: q.defaultModel, fast: q.fastModel, scope: q.keyScope, billing: q.billingMode,
      ids: q.fallbackModels.map((m) => m.id), key: P.keyOf(q) },
      k: { base: k.baseUrl, auth: k.authStyle, modelsAuth: k.modelsAuth, catalog: k.catalog, billing: k.billingMode, key: k.apiKey } }));`);
  assert.equal(r.rc, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.q.base, "https://coding.dashscope.aliyuncs.com/apps/anthropic");
  assert.equal(j.q.model, "qwen3.7-plus");
  assert.equal(j.q.fast, "qwen3.7-plus");
  assert.equal(j.q.scope, "cn-coding");
  assert.equal(j.q.billing, "subscription");
  assert.equal(j.q.key, "synthetic-coding");
  assert.deepEqual(j.q.ids, ["qwen3.7-plus", "qwen3.6-plus", "kimi-k2.5", "glm-5", "MiniMax-M2.5", "qwen3.5-plus"]);
  assert.deepEqual(j.k, { base: "https://api.kimi.com/coding", auth: "x-api-key", modelsAuth: "bearer", catalog: "kimi-code-plan-cn", billing: "subscription", key: "synthetic-plan" });
});

test("多 Key 独立保存、切线取回、独立清除；视图只有尾号", () => {
  const r = scenario({ "ccapp-providers.json": { active: "glm", providers: { glm: { endpoint: "cn", apiKey: "synthetic-cn-payg" } } } }, `
    const a = P.upsertProvider("glm", { apiKeys: { "cn-plan": "synthetic-cn-plan-123456", intl: "synthetic-intl" } });
    const cn0 = P.keyOf(P.providerById("glm"));
    P.upsertProvider("glm", { endpoint: "cn-plan" });
    const plan = P.keyOf(P.providerById("glm"));
    P.upsertProvider("glm", { endpoint: "cn" });
    const cn1 = P.keyOf(P.providerById("glm"));
    P.upsertProvider("glm", { keyScope: "cn-plan", clearKey: true });
    P.upsertProvider("glm", { endpoint: "cn-plan" });
    const cleared = P.keyOf(P.providerById("glm"));
    P.upsertProvider("glm", { endpoint: "cn" });
    console.log(JSON.stringify({ cn0, plan, cn1, cleared, cn2: P.keyOf(P.providerById("glm")),
      view: a.provider.keyScopes, leaked: JSON.stringify(a.provider).includes("synthetic-cn-plan-123456") }));`);
  assert.equal(r.rc, 0, r.err);
  const j = JSON.parse(r.out);
  assert.deepEqual([j.cn0, j.plan, j.cn1, j.cleared, j.cn2], ["synthetic-cn-payg", "synthetic-cn-plan-123456", "synthetic-cn-payg", null, "synthetic-cn-payg"]);
  assert.equal(j.leaked, false);
  assert.equal(j.view.length, 3);
  assert.deepEqual(j.view.map((k) => [k.id, k.hasKey, k.keyTail]), [["cn-payg", true, "payg"], ["cn-plan", true, "3456"], ["intl", true, "intl"]]);
});

test("旧 Kimi Plan 全局选择并入主接口；旧会话 ID 与按量 Key 都保留", () => {
  const r = scenario({ "ccapp-providers.json": { active: "kimi-plan", providers: {
    "kimi-plan": { endpoint: "intl", apiKey: "synthetic-old-plan", defaultModel: "k3" },
    kimi: { endpoint: "cn", apiKey: "synthetic-payg" },
  } } }, `
    const old = P.providerById("kimi-plan"), main = P.PROVIDERS_CFG.providers.kimi, scoped = P._providerForTest.providerAtScope("kimi", "cn-payg");
    console.log(JSON.stringify({ active: P.PROVIDER.id, endpoint: P.PROVIDER.endpoint, model: P.PROVIDER.defaultModel, key: P.keyOf(P.PROVIDER),
      oldKey: P.keyOf(old), oldVisible: P.providerBrief().some((x) => x.id === "kimi-plan"), mainPayg: P.keyOf(main), scopedPayg: scoped.apiKey }));`);
  assert.equal(r.rc, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { active: "kimi", endpoint: "intl-plan", model: "k3", key: "synthetic-old-plan",
    oldKey: "synthetic-old-plan", oldVisible: false, mainPayg: "synthetic-payg", scopedPayg: "synthetic-payg" });
});

test("清除主接口映射的 Plan Key 同时清旧记录，不动按量 Key", () => {
  const r = scenario({ "ccapp-providers.json": { active: "kimi-plan", providers: {
    "kimi-plan": { endpoint: "intl", apiKey: "synthetic-old-plan" }, kimi: { endpoint: "cn", apiKey: "synthetic-payg" },
  } } }, `
    P.upsertProvider("kimi", { keyScope: "intl-plan", clearKey: true });
    const raw = JSON.parse((await import("node:fs")).readFileSync(process.env.CCAPP_HOME + "/ccapp-providers.json", "utf8"));
    console.log(JSON.stringify({ legacyRecord: !!raw.providers["kimi-plan"], legacyKey: raw.providers["kimi-plan"].apiKey || null,
      payg: raw.providers.kimi.apiKey, plan: P._providerForTest.providerAtScope("kimi", "intl-plan").apiKey || null }));`);
  assert.equal(r.rc, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { legacyRecord: true, legacyKey: null, payg: "synthetic-payg", plan: null });
});

test("同 Host 按量／Plan 只按 billingKind 查额度；旧 Plan 全局合并读取生效线路", async () => {
  const r = scenario({ "ccapp-providers.json": { active: "minimax-plan", providers: {
    "minimax-plan": { endpoint: "cn", apiKey: "synthetic-old-plan" },
    minimax: { endpoint: "cn", apiKey: "synthetic-payg" },
  } } }, `
    const calls = [];
    globalThis.fetch = async (url) => {
      const u = String(url); calls.push(u);
      if (u === "https://api.minimax.cn/backend/account/token_plan/remains_percent") return Response.json({ model_remains: [{ model_name: "general", current_interval_used_percent: "8%", current_interval_total_percent: "100%", current_interval_status: 1, end_time: 1796731215319 }], base_resp: { status_code: 0 } });
      if (u.startsWith("https://open.er-api.com/")) return Response.json({ result: "success", rates: { CNY: 7 } });
      throw new Error("测试禁止意外外发：" + u);
    };
    const info = await P._billForTest.billingInfo("minimax", true);
    const mmPayg = P._providerForTest.composeProvider("minimax", { endpoint: "cn", apiKeys: { "cn-payg": "synthetic-payg" } });
    const mmPlan = P._providerForTest.composeProvider("minimax", { endpoint: "cn-plan", apiKeys: { "cn-plan": "synthetic-plan" } });
    const glmPayg = P._providerForTest.composeProvider("glm", { endpoint: "cn", apiKeys: { "cn-payg": "synthetic-payg" } });
    const glmPlan = P._providerForTest.composeProvider("glm", { endpoint: "cn-plan", apiKeys: { "cn-plan": "synthetic-plan" } });
    console.log(JSON.stringify({ active: P.PROVIDER.id, endpoint: P.PROVIDER.endpoint, info: { kind: info.kind, plan: info.plan, hasKey: info.hasKey }, calls,
      kinds: [P.billKind(mmPayg, "minimax").kind, P.billKind(mmPlan, "minimax").kind, P.billKind(glmPayg, "glm").kind, P.billKind(glmPlan, "glm").kind] }));`);
  assert.equal(r.rc, 0, r.err);
  const j = JSON.parse(r.out);
  assert.deepEqual([j.active, j.endpoint, j.info.kind, j.info.hasKey], ["minimax", "cn-plan", "minimax-plan", true]);
  assert.deepEqual(j.info.plan, [{ window: "5h", pct: 8, resetsAt: 1796731215319 }]);
  assert.ok(j.calls.includes("https://api.minimax.cn/backend/account/token_plan/remains_percent"));
  assert.deepEqual(j.kinds, ["none", "minimax-plan", "none", "glm"]);
});

test("MiMo 官方 Key 前缀在写盘前防呆，错误输入不覆盖另一线路或原值", () => {
  const r = scenario(empty, `
    const saved = P.upsertProvider("mimo", { apiKeys: { payg: "sk-synthetic-payg", plan: "tp-synthetic-plan" } });
    const badPayg = P.upsertProvider("mimo", { keyScope: "payg", apiKey: "tp-wrong" });
    const badPlan = P.upsertProvider("mimo", { apiKeys: { plan: "sk-wrong" } });
    const before = [P._providerForTest.providerAtScope("mimo", "payg").apiKey, P._providerForTest.providerAtScope("mimo", "plan").apiKey];
    const good = P.upsertProvider("mimo", { keyScope: "plan", apiKey: "tp-synthetic-new" });
    const after = [P._providerForTest.providerAtScope("mimo", "payg").apiKey, P._providerForTest.providerAtScope("mimo", "plan").apiKey];
    console.log(JSON.stringify({ saved: saved.ok, errors: [badPayg.error, badPlan.error], before, good: good.ok, after }));`);
  assert.equal(r.rc, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), {
    saved: true, errors: ["bad_key_prefix", "bad_key_prefix"],
    before: ["sk-synthetic-payg", "tp-synthetic-plan"], good: true, after: ["sk-synthetic-payg", "tp-synthetic-new"],
  });
});

test("全部静态目录形状合法，退役项与 Plan 白名单边界明确", () => {
  const r = scenario(empty, `
    const all = [], lists = [];
    for (const [pid, pre] of Object.entries(P._providerForTest.PRESETS)) {
      for (const [line, list] of [["default", pre.fallbackModels], ...(pre.endpoints || []).map((e) => [e.id, e.fallbackModels])]) {
        if (!Array.isArray(list)) continue;
        lists.push({ pid, line, ids: list.map((m) => m.id) });
        for (const m of list) all.push({ pid, line, ...m });
      }
    }
    const find = (pid, line) => lists.find((x) => x.pid === pid && x.line === line)?.ids || [];
    console.log(JSON.stringify({ count: all.length, lists,
      bad: all.filter((m) => !m.id || !Number.isInteger(m.context_window) || m.context_window < 0 || !Number.isInteger(m.max_output_tokens) || m.max_output_tokens < 0 ||
        (m.effort && (!Array.isArray(m.effort.supported_levels) || (m.effort.default_level !== null && !m.effort.supported_levels.includes(m.effort.default_level))))),
      duplicates: lists.filter((x) => new Set(x.ids).size !== x.ids.length),
      retired: all.filter((m) => ["grok-build-0.1", "hy4-preview", "minimax-m2.7"].includes(m.id) || (m.pid === "ark" && m.id === "kimi-k3") || (m.pid === "minimax" && /MiniMax-M2/.test(m.id)) || (m.pid === "hunyuan" && m.line === "cn-plan" && m.id === "deepseek/deepseek-flash")),
      qwenCoding: find("qwen", "coding"), qianfanPlan: find("qianfan", "tokenplan"), huaweiPlan: find("huawei", "plan"), mimoPlan: find("mimo", "plan") }));`);
  assert.equal(r.rc, 0, r.err);
  const j = JSON.parse(r.out);
  assert.ok(j.count >= 200, `静态条目不足：${j.count}`);
  assert.deepEqual(j.bad, []);
  assert.deepEqual(j.duplicates, []);
  assert.deepEqual(j.retired, []);
  assert.equal(j.qwenCoding.length, 6);
  assert.equal(j.qianfanPlan.length, 7);
  assert.equal(j.huaweiPlan.length, 2);
  assert.deepEqual(j.mimoPlan, ["mimo-v2.6-pro", "mimo-v2.6-flash"]);
});

test("动态路由和宿主 unknown 不借固定型号；准确型号保留官方窗口与默认档", () => {
  const r = scenario(empty, `
    const entries = [];
    for (const [pid, pre] of Object.entries(P._providerForTest.PRESETS)) {
      for (const list of [pre.fallbackModels, ...(pre.endpoints || []).map((e) => e.fallbackModels)]) for (const m of list || []) entries.push({ pid, ...m });
    }
    const dynamicIds = ["auto", "ark-code-latest", "step-router-v1", "qianfan-code-latest", "tc-code-latest"];
    const dynamic = entries.filter((m) => dynamicIds.includes(m.id));
    const ds = entries.find((m) => m.pid === "deepseek" && m.id === "deepseek-flash");
    const jd = entries.filter((m) => m.pid === "jd");
    const kimi = entries.find((m) => m.pid === "kimi" && m.id === "k3.1-pro");
    console.log(JSON.stringify({ dynamic, ds, jd, kimi }));`);
  assert.equal(r.rc, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(new Set(j.dynamic.map((m) => m.id)).size, 5);
  for (const m of j.dynamic) {
    assert.equal(m.context_window, 0, m.id);
    assert.equal(m.max_output_tokens, 0, m.id);
    assert.equal(m.effort, undefined, m.id);
  }
  assert.deepEqual([j.ds.context_window, j.ds.max_output_tokens, j.ds.effort.default_level], [1048576, 393216, "high"]);
  assert.deepEqual(j.ds.effort.supported_levels, ["low", "high", "max"]);
  assert.equal(j.jd.length, 3);
  for (const m of j.jd) assert.deepEqual([m.context_window, m.max_output_tokens, m.effort], [0, 0, undefined]);
  assert.equal(j.kimi.effort.default_level, "high");
});

test("旧 kimi-plan / minimax-plan 历史账本归并、执行密钥回落一致性、按量与订阅账务隔离及独立补查定时器", async () => {
  const h0 = Math.floor(Date.now() / 3600e3) * 3600e3 - 3600e3;
  const h1 = h0 + 3600e3;
  const r = scenario({
    "ccapp-providers.json": {
      active: "deepseek",
      providers: {
        kimi: { endpoint: "cn", apiKeys: { "cn-payg": "synthetic-kimi-payg", "cn-plan": "synthetic-new-plan" } },
        "kimi-plan": { endpoint: "cn" },
        minimax: { endpoint: "intl", apiKeys: { "intl-plan": "synthetic-mm-intl-plan" } },
        "minimax-plan": { endpoint: "intl", apiKeyEnv: "MINIMAX_API_KEY" },
        glm: { endpoint: "cn-plan", apiKeys: { "cn-plan": "synthetic-glm-key" } },
      },
    },
    "ccapp-billing.json": {
      "kimi-plan": { since: 1700000000000, spends: [], spentOld: 0, tok: [[h0, 100, 20, 500], [h1, 200, 30, 800]], tokOld: { in: 1000, out: 200, cache: 5000 } },
      kimi: { since: 1750000000000, spends: [[1750000050000, 1.5]], spentOld: 2, currency: "CNY", tok: [[h1, 50, 10, 100]], tokOld: { in: 10, out: 5, cache: 20 } },
      glm: { since: 1750000000000, spends: [[1750000050000, 9.9]], spentOld: 3, currency: "CNY", tok: [[h1, 10, 5, 0]], tokOld: { in: 0, out: 0, cache: 0 } },
    },
  }, `
    const { RUNS } = await import(${JSON.stringify(path.join(GW, "runs.mjs"))});
    const hits = [];
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u === "https://api.kimi.com/coding/v1/usages") {
        hits.push(["plan", opts?.headers?.Authorization || ""]);
        return Response.json({ usages: { limit_5h: { used_ratio: 0.05, reset_time: "2026-12-31T10:49:00Z" }, limit_month_total: { used_ratio: 0.31 } } });
      }
      if (u === "https://api.moonshot.cn/v1/users/me/balance") {
        hits.push(["payg", opts?.headers?.Authorization || ""]);
        return Response.json({ code: 0, data: { available_balance: 88.5, voucher_balance: 0, cash_balance: 88.5 } });
      }
      if (u.endsWith("/api/monitor/usage/quota/limit")) {
        return Response.json({ data: { level: "pro", limits: [{ unit: 3, percentage: 12, nextResetTime: 0 }] } });
      }
      if (u.startsWith("https://open.er-api.com/")) return Response.json({ result: "success", rates: { CNY: 7 } });
      throw new Error("unexpected fetch: " + u);
    };
    // P2-08：钉在旧 kimi-plan / minimax-plan 上的会话实际发消息取 Key 与账单查询一致
    const execKimiPlanKey = P.keyOf(P.providerById("kimi-plan"));
    const execMmPlanKey = P.keyOf(P.providerById("minimax-plan"));

    // P2-F(1)：旧条目显式内置 apiKeyEnv 在环境变量存在时优先于主接口回落，且无主接口 Key 时账单同样识别 hasKey=true
    process.env.MINIMAX_API_KEY = "env-own-mm-key";
    const envPriorityKey = P.keyOf(P.providerById("minimax-plan"));
    delete process.env.MINIMAX_API_KEY;

    // P2-F(2)：旧 kimi-plan 正在借用主接口 cn-plan 密钥运行时，直接替换主接口 cn-plan 密钥也必须命中 409 busy 保护
    RUNS.set("run-legacy-plan", { id: "run-legacy-plan", provider: "kimi-plan", ended: false });
    const replaceWhileLegacyBusy = P.upsertProvider("kimi", { apiKeys: { "cn-plan": "replaced-plan-key" } });
    const editUnrelatedPaygWhileLegacyBusy = P.upsertProvider("kimi", { apiKeys: { "cn-payg": "synthetic-kimi-payg" } });
    RUNS.delete("run-legacy-plan");

    // P2-09 & P2-G & P3-F：既测独立 ID 分槽（3+3），又测同一 kimi 从按量切到 cn-plan 后触发全部 6 个定时器回调仍严格各查 3 次
    const origSetTimeout = globalThis.setTimeout, origClearTimeout = globalThis.clearTimeout;
    const activeTimers = new Set();
    globalThis.setTimeout = (fn, ms) => {
      if (ms >= 30000) { const tok = { fn, ms }; activeTimers.add(tok); return tok; }
      return origSetTimeout(fn, ms);
    };
    globalThis.clearTimeout = (tok) => {
      if (activeTimers.has(tok)) { activeTimers.delete(tok); return; }
      return origClearTimeout(tok);
    };
    P.billAfterRun("kimi");
    P.billAfterRun("kimi-plan");
    const scheduledSeparate = activeTimers.size;
    activeTimers.clear();

    // 同一 kimi 先在 cn（按量）排 3 次补查，随即切到 cn-plan（订阅）再排 3 次补查，然后实跑全部 6 个回调
    P.billAfterRun("kimi");
    P.upsertProvider("kimi", { endpoint: "cn-plan" });
    P.billAfterRun("kimi");
    const switchTimers = [...activeTimers];
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;

    hits.length = 0;
    for (const tok of switchTimers) tok.fn();
    await new Promise((ok) => setTimeout(ok, 250));
    const switchPaygHits = hits.filter((h) => h[0] === "payg").length;
    const switchPlanHits = hits.filter((h) => h[0] === "plan").length;

    // 切回 cn 测按量账单与 GLM 订阅消费隔离（P3-G）
    P.upsertProvider("kimi", { endpoint: "cn" });
    P.noteTokenDelta("kimi-plan", { i: 1300, o: 40, c: 1000 });
    const paygInfo = await P._billForTest.billingInfo("kimi", true);
    const legacyPlanInfo = await P._billForTest.billingInfo("kimi-plan", true);
    const glmInfo = await P._billForTest.billingInfo("glm", true);
    await new Promise((ok) => setTimeout(ok, 700));
    const disk = JSON.parse((await import("node:fs")).readFileSync(process.env.CCAPP_HOME + "/ccapp-billing.json", "utf8"));
    console.log(JSON.stringify({
      execKimiPlanKey, execMmPlanKey, envPriorityKey,
      replaceWhileLegacyBusy, editUnrelatedPaygWhileLegacyBusy,
      scheduledSeparate, switchTimerCount: switchTimers.length, switchPaygHits, switchPlanHits,
      paygInfo, legacyPlanInfo, glmInfo,
      hasLegacyKeyOnDisk: Object.hasOwn(disk, "kimi-plan"), diskKimi: disk.kimi,
    }));`);
  assert.equal(r.rc, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.execKimiPlanKey, "synthetic-new-plan", "旧 kimi-plan 会话执行路径应拿到主接口 cn-plan 密钥");
  assert.equal(j.execMmPlanKey, "synthetic-mm-intl-plan", "旧 minimax-plan 会话执行路径应拿到主接口 intl-plan 密钥");
  assert.equal(j.envPriorityKey, "env-own-mm-key", "P2-F: 旧条目自带有效内置 apiKeyEnv 时不得被主接口回落覆盖");
  assert.equal(j.replaceWhileLegacyBusy?.status, 409, "P2-F: 旧 kimi-plan 借用主接口密钥运行期间替换该作用域密钥必须返回 409 busy");
  assert.equal(j.editUnrelatedPaygWhileLegacyBusy?.ok, true, "未改变旧 kimi-plan 有效连接的同值保存不受误拦");
  assert.equal(j.scheduledSeparate, 6, "kimi 按量（3 次）与 kimi-plan 订阅（3 次）补查定时器应独立保留不互冲");
  assert.equal(j.switchTimerCount, 6);
  assert.equal(j.switchPaygHits, 3, "P2-G: 同 ID 从按量切到 Plan 后，原按量 3 次延迟补查仍须打向按量余额接口");
  assert.equal(j.switchPlanHits, 3, "P2-G: 同 ID 切到 Plan 后的 3 次延迟补查打向订阅额度接口");
  assert.equal(j.paygInfo.balanceError, undefined, "P3-F: Kimi 按量余额模拟应返回 code:0 且无 balanceError");
  assert.equal(j.paygInfo.balance, 88.5);
  assert.equal(j.hasLegacyKeyOnDisk, false);
  assert.equal(j.paygInfo.since, 1750000000000, "纯订阅 token 历史不得冲改按量人民币消费起算时间");
  assert.equal(j.paygInfo.ledgerCurrency, "CNY");
  assert.equal(j.legacyPlanInfo.ledgerCurrency, null, "订阅 Plan 额度卡不得混入按量账户的人民币消费明细");
  assert.deepEqual(j.legacyPlanInfo.spends, []);
  assert.equal(j.glmInfo.ledgerCurrency, null, "P3-G: GLM (kind=glm) 订阅额度卡同样隔离历史货币消费");
  assert.deepEqual(j.glmInfo.spends, []);
  assert.deepEqual(j.paygInfo.tokOld, { in: 1010, out: 205, cache: 5020 });
  assert.deepEqual(j.paygInfo.tok, [[h0, 100, 20, 500], [h1, 550, 80, 1900]]);
  assert.deepEqual(j.legacyPlanInfo.tok, j.paygInfo.tok);
  assert.equal(j.legacyPlanInfo.plan.length, 2);
});

test("P2-04 & P2-05 & P2-07：旧套餐全局合并继承 apiKeyEnv、双向活跃运行保护与多按量账户交错补查消费记账", () => {
  const r = scenario({
    "ccapp-providers.json": {
      active: "minimax-plan",
      providers: {
        "minimax-plan": { endpoint: "intl", apiKeyEnv: "MINIMAX_API_KEY" },
        kimi: { endpoint: "cn", apiKeys: { "cn-payg": "k-cn", "intl-payg": "k-intl" } },
      },
    },
    "ccapp-billing.json": {},
  }, `
    const { RUNS } = await import(${JSON.stringify(path.join(GW, "runs.mjs"))});
    const { billingForTest, usdCny } = await import(${JSON.stringify(path.join(GW, "provider-billing.mjs"))});
    process.env.MINIMAX_API_KEY = "env-global-mm-plan";
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.startsWith("https://open.er-api.com/")) return Response.json({ result: "success", rates: { CNY: 7 } });
      if (u.endsWith("/backend/account/token_plan/remains_percent")) {
        return Response.json({ model_remains: [{ current_interval_used_percent: 12, current_interval_total_percent: 100 }] });
      }
      throw new Error("unexpected fetch: " + u);
    };
    await usdCny();
    P.applyProvider();

    // P2-04：active=minimax-plan 合成为 minimax 时，全局 PROVIDER、API_KEY 与 billingInfo("minimax") 均拿到内置 apiKeyEnv
    const globalProvId = P.PROVIDER.id;
    const globalKey = P.API_KEY;
    const mmBill = await P._billForTest.billingInfo("minimax", true);

    // P2-05：反向占用保护 —— 全局合成的主接口 minimax 正在运行时，修改旧 minimax-plan 必须返回 409 busy
    RUNS.set("run-main-mm", { id: "run-main-mm", provider: "minimax", ended: false });
    const reverseSaveBusy = P.upsertProvider("minimax-plan", { apiKey: "override-mm-plan" });
    RUNS.delete("run-main-mm");

    // P2-07：Kimi 国内 CNY [100,93,86] 与国际 USD [100,98,96] 在汇率 7 下交错记账，总消费严格等于 6 USD（不因切账户清空基准漏记）
    billingForTest.noteBalance("kimi", "CNY", 100, "acct-cn");
    billingForTest.noteBalance("kimi", "USD", 100, "acct-intl");
    billingForTest.noteBalance("kimi", "CNY", 93, "acct-cn");
    billingForTest.noteBalance("kimi", "USD", 98, "acct-intl");
    billingForTest.noteBalance("kimi", "CNY", 86, "acct-cn");
    billingForTest.noteBalance("kimi", "USD", 96, "acct-intl");
    const kimiLedger = billingForTest.billOf("kimi");
    const totalUsd = +(kimiLedger.spends.reduce((a, x) => a + x[1], 0)).toFixed(6);

    console.log(JSON.stringify({
      globalProvId, globalKey, mmHasKey: mmBill.hasKey,
      reverseSaveBusy,
      kimiCur: kimiLedger.currency, kimiSpends: kimiLedger.spends.map((x) => x[1]), totalUsd,
    }));
  `);
  assert.equal(r.rc, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.globalProvId, "minimax");
  assert.equal(j.globalKey, "env-global-mm-plan");
  assert.equal(j.mmHasKey, true);
  assert.equal(j.reverseSaveBusy?.status, 409, "合成主接口运行期间修改源旧套餐必须命中反向 409 busy 保护");
  assert.equal(j.kimiCur, "USD");
  assert.deepEqual(j.kimiSpends, [1, 2, 1, 2]);
  assert.equal(j.totalUsd, 6);
});

// 每例单独启动网关模块，避免上一例的汇率缓存、余额缓存和内存账本影响结果。
function billingScenario(ledger, code) {
  const r = scenario({ ...empty, "ccapp-billing.json": ledger }, `
    const { billingForTest: B, queryBilling } = await import(${JSON.stringify(path.join(GW, "provider-billing.mjs"))});
    const cn = { baseUrl: "https://api.moonshot.cn", apiKey: "fixture-cn" };
    const intl = { baseUrl: "https://api.moonshot.ai", apiKey: "fixture-intl" };
    const balance = (amount) => Response.json({ code: 0, data: { available_balance: amount } });
    const rate = () => Response.json({ result: "success", rates: { CNY: 7 } });
    ${code}
  `);
  assert.equal(r.rc, 0, r.err);
  return JSON.parse(r.out);
}

test("旧账本升级时先迁移 last，新账户首先响应也不漏记原账户消费", () => {
  const acct = createHash("sha256").update("https://api.moonshot.cn\0fixture-cn").digest("hex").slice(0, 16);
  const old = { kimi: { currency: "CNY", since: 1720000000000, last: { at: 1720000000001, acct, bal: 100 } } };
  for (const first of ["cn", "intl"]) {
    const j = billingScenario(old, `
      const usd = [100, 98];
      globalThis.fetch = async (url) => url.includes("open.er-api.com") ? rate()
        : balance(url.includes(".cn/") ? 93 : usd.shift());
      for (const v of ${first === "cn" ? "[cn, intl]" : "[intl, cn]"}) await queryBilling("kimi", v, true);
      const end = await queryBilling("kimi", intl, true);
      console.log(JSON.stringify({ end, keys: Object.keys(B.billOf("kimi").accts).length }));
    `);
    assert.equal(j.keys, 2);
    assert.equal(j.end.ledgerCurrency, "USD");
    assert.deepEqual(j.end.spends.map((x) => x[1]), [1, 2], first);
    assert.equal(j.end.since, old.kimi.since);
  }
});

test("同账户刷新倒序返回：旧响应不改变消费、充值、基准或缓存", () => {
  const j = billingScenario({}, `
    let delayed, calls = 0;
    globalThis.fetch = async (url) => {
      if (url.includes("open.er-api.com")) return rate();
      calls++;
      if (calls === 2) return new Promise((resolve) => { delayed = () => resolve(balance(93)); });
      return balance(calls === 1 ? 100 : 86);
    };
    await queryBilling("kimi", cn, true);
    const older = queryBilling("kimi", cn, true);
    const newer = await queryBilling("kimi", cn, true);
    delayed();
    const late = await older;
    const cached = await queryBilling("kimi", cn, false);
    const end = await queryBilling("kimi", cn, true);
    const b = B.billOf("kimi");
    console.log(JSON.stringify({ balances: [newer.balance, late.balance, cached.balance, end.balance],
      calls, spends: b.spends.map((x) => x[1]), topups: b.topups || 0, last: b.last.bal }));
  `);
  assert.deepEqual(j, { balances: [86, 86, 86, 86], calls: 4, spends: [14], topups: 0, last: 86 });
});

test("离线跨币种账本保留逐笔原币金额；重启、汇率恢复、归档后均不重复折算", () => {
  const j = billingScenario({}, `
    globalThis.fetch = async () => { throw new Error("offline"); };
    for (const [cny, usd] of [[100, 100], [93, 98], [86, 96]]) {
      B.noteBalance("kimi", "CNY", cny, "cn");
      B.noteBalance("kimi", "USD", usd, "intl");
    }
    // 超过旧版仅保留十次切换的上限。
    for (let i = 0; i < 7; i++) {
      B.noteBalance("kimi", "CNY", 86, "cn");
      B.noteBalance("kimi", "USD", 96, "intl");
    }
    const offline = await queryBilling("kimi", { baseUrl: intl.baseUrl }, false);
    const plan = await queryBilling("kimi", { baseUrl: "https://api.kimi.com/coding" }, false);
    await new Promise((done) => setTimeout(done, 650));
    const disk = JSON.parse((await import("node:fs")).readFileSync(process.env.CCAPP_HOME + "/ccapp-billing.json", "utf8"));
    console.log(JSON.stringify({ offline, plan, disk }));
  `);
  assert.equal(j.offline.fx, null);
  assert.deepEqual(j.offline.spends.map((x) => x[1]), [2, 2]);
  assert.deepEqual(Object.fromEntries(j.offline.spendLedgers.map((b) => [b.currency, b.spends.map((x) => x[1])])),
    { CNY: [7, 7], USD: [2, 2] });
  assert.equal(j.plan.spendLedgers, undefined);
  assert.equal(j.plan.ledgerCurrency, null);
  const recovered = billingScenario(j.disk, `
    globalThis.fetch = async () => rate();
    const view = () => queryBilling("kimi", { baseUrl: intl.baseUrl }, false);
    const first = await view();
    const later = Date.now() + 93 * 86400e3;
    Date.now = () => later;
    B.noteBalance("kimi", "USD", 96, "intl");
    const archived = await view();
    console.log(JSON.stringify({ first, archived }));
  `);
  assert.deepEqual(recovered.first.spends.map((x) => x[1]), [1, 2, 1, 2]);
  assert.deepEqual(recovered.archived.spends, []);
  assert.equal(recovered.archived.spentOld, 6);
  assert.deepEqual(Object.fromEntries(recovered.archived.spendLedgers.map((b) => [b.currency, b.spentOld])),
    { CNY: 14, USD: 4 });

  // 升级前离线切换时仅留存总额，不能伪造逐笔日期，重复读盘不能再累加一次。
  const legacy = { kimi: { currency: "USD", spentOld: 2, spends: [[Date.now(), 1]],
    oldLedgers: [{ currency: "CNY", spent: 7, until: 1700000000000 }] } };
  const migrated = billingScenario(legacy, `
    globalThis.fetch = async () => rate();
    const first = await queryBilling("kimi", { baseUrl: intl.baseUrl }, false);
    B.billShape({ kimi: B.billOf("kimi") });
    const again = await queryBilling("kimi", { baseUrl: intl.baseUrl }, false);
    console.log(JSON.stringify({ first, again }));
  `);
  assert.equal(migrated.first.spentOld, 3);
  assert.deepEqual(migrated.first.spends, legacy.kimi.spends);
  assert.deepEqual(migrated.again, migrated.first);
});
