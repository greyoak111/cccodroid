// 2026-12-14 原厂／大云目录：线路合成、多作用域 Key、旧 Plan 合并与逐型号能力边界。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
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

test("旧 kimi-plan / minimax-plan 历史账本自动并入主接口；旧会话继续写账不掉档且主接口新 Plan Key 可兜底查额度", async () => {
  const h0 = Math.floor(Date.now() / 3600e3) * 3600e3 - 3600e3;
  const h1 = h0 + 3600e3;
  const r = scenario({
    "ccapp-providers.json": {
      active: "kimi",
      providers: {
        kimi: { endpoint: "cn-plan", apiKeys: { "cn-plan": "synthetic-new-plan" } },
        "kimi-plan": { endpoint: "cn" },
      },
    },
    "ccapp-billing.json": {
      "kimi-plan": { since: 1700000000000, spends: [], spentOld: 0, tok: [[h0, 100, 20, 500], [h1, 200, 30, 800]], tokOld: { in: 1000, out: 200, cache: 5000 } },
      kimi: { since: 1750000000000, spends: [[1750000050000, 1.5]], spentOld: 2, currency: "CNY", tok: [[h1, 50, 10, 100]], tokOld: { in: 10, out: 5, cache: 20 } },
    },
  }, `
    const auths = [];
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u === "https://api.kimi.com/coding/v1/usages") {
        auths.push(opts?.headers?.Authorization || "");
        return Response.json({ usages: { limit_5h: { used_ratio: 0.05, reset_time: "2026-12-31T10:49:00Z" }, limit_month_total: { used_ratio: 0.31 } } });
      }
      if (u.startsWith("https://open.er-api.com/")) return Response.json({ result: "success", rates: { CNY: 7 } });
      throw new Error("unexpected fetch: " + u);
    };
    P.noteTokenDelta("kimi-plan", { i: 1300, o: 40, c: 1000 });
    const mainInfo = await P._billForTest.billingInfo("kimi", true);
    const legacyInfo = await P._billForTest.billingInfo("kimi-plan", true);
    await new Promise((ok) => setTimeout(ok, 700));
    const disk = JSON.parse((await import("node:fs")).readFileSync(process.env.CCAPP_HOME + "/ccapp-billing.json", "utf8"));
    console.log(JSON.stringify({ auths, mainInfo, legacyTok: legacyInfo.tok, legacyPlan: legacyInfo.plan, hasLegacyKeyOnDisk: Object.hasOwn(disk, "kimi-plan"), diskKimi: disk.kimi }));`);
  assert.equal(r.rc, 0, r.err);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.auths, ["Bearer synthetic-new-plan", "Bearer synthetic-new-plan"]);
  assert.equal(j.hasLegacyKeyOnDisk, false);
  assert.equal(j.mainInfo.since, 1700000000000);
  assert.deepEqual(j.mainInfo.tokOld, { in: 1010, out: 205, cache: 5020 });
  // h0: [100, 20, 500]; h1: [200+50+(1300-1000)=550, 30+10+40=80, 800+100+1000=1900]
  assert.deepEqual(j.mainInfo.tok, [[h0, 100, 20, 500], [h1, 550, 80, 1900]]);
  assert.deepEqual(j.legacyTok, j.mainInfo.tok);
  assert.equal(j.legacyPlan.length, 2);
  assert.equal(j.diskKimi.ledgerCurrency || j.diskKimi.currency, "CNY");
});
