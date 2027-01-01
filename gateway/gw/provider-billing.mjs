import crypto from "node:crypto";
import path from "node:path";
import { CFG, log, tz } from "./config.mjs";
import { isObj, loadState, saveState } from "./statefile.mjs";
import { fetchText } from "./http.mjs";
import { onShutdown } from "./crashguard.mjs";
import { redactKey } from "./provider-probe.mjs";
import { proxyFetch, redactProxySecret } from "./proxy-agent.mjs";

// ── 余额与消费（设置页的厂商卡片）────────────────────────────────────
// 余额：问平台（各家接口不一样，没开放的就没有）。
// 消费：没有一家给 API Key 开放账单接口，只能自己记 —— 每次查到余额记一笔，比上次少了就是花掉的，
//       多了是充值（不算消费）。算的是整个账号的真实花费，同一把 Key 在别处用掉的也算。
// token：每轮结束按 claude 报的用量记一笔，所有厂商都有（查不了余额的平台就看这个）。
const BILL_FILE = path.join(CFG.home, "ccapp-billing.json");
// 旧独立套餐条目（kimi-plan / minimax-plan）已并入主接口（kimi / minimax）且在界面隐藏；
// 历史账本与旧会话/项目钉选继续产生的 token 统一归并到主接口账本，避免主卡今日/累计 token 断档。
const MERGED_BILL_ID = { __proto__: null, "kimi-plan": "kimi", "minimax-plan": "minimax" };
export const canonBillId = (id) => (typeof id === "string" && Object.hasOwn(MERGED_BILL_ID, id) ? MERGED_BILL_ID[id] : id);

function mergeTokBuckets(a = [], b = []) {
  const byHour = new Map();
  for (const [h, i, o, c] of [...a, ...b]) {
    const cur = byHour.get(h);
    if (cur) { cur[1] += i; cur[2] += o; cur[3] += c; }
    else byHour.set(h, [h, i, o, c]);
  }
  return [...byHour.values()].sort((x, y) => x[0] - y[0]);
}

// 单币沿用原来的两列明细。多币才保存 [时间, 原金额, 原币种]，顶层 spends/spentOld
// 是兼容旧版的单币快照，切回原币或汇率恢复时始终从原始金额重算。
const validCurrency = (c) => typeof c === "string" && /^[A-Z]{3}$/.test(c);
const validSpend = (x) => Array.isArray(x) && Number.isFinite(x[0]) && Number.isFinite(x[1]);
function convertSpend(value, from, to, rate) {
  if (from === to) return value;
  if (rate > 0 && Number.isFinite(rate)) {
    if (from === "USD" && to === "CNY") return value * rate;
    if (from === "CNY" && to === "USD") return value / rate;
  }
  return null;
}
function addArchived(book, currency, amount) {
  if (validCurrency(currency) && Number.isFinite(amount) && amount) {
    book[currency] = (book[currency] || 0) + amount;
  }
}
function archiveTotal(book, currency, rate) {
  let total = 0;
  for (const [cur, amount] of Object.entries(book)) total += convertSpend(amount, cur, currency, rate) ?? 0;
  return total;
}

function normalizeMoney(b) {
  const book = Object.create(null);
  if (Array.isArray(b.nativeSpends)) b.nativeSpends = b.nativeSpends.filter((x) => validSpend(x) && validCurrency(x[2]));
  else delete b.nativeSpends;
  if (isObj(b.spentOldByCurrency)) {
    for (const [cur, val] of Object.entries(b.spentOldByCurrency)) addArchived(book, cur, val);
  }
  if (!Object.keys(book).length) addArchived(book, b.currency, b.spentOld);
  // 旧版断网时只保留过汇总金额，无法推断逐笔时间，归入累计且只迁移一次。
  if (!b.nativeSpends && Array.isArray(b.oldLedgers) && validCurrency(b.currency)) {
    for (const item of b.oldLedgers) addArchived(book, item?.currency, item?.spent);
    b.nativeSpends = b.spends.map(([t, v]) => [t, v, b.currency]);
    delete b.oldLedgers;
  }
  b.spentOldByCurrency = book;
  // 先保存旧账户，再接受任意线路的首次余额。已有的账户基准不被旧 last 覆盖。
  const last = b.last, cur = last?.cur || b.currency;
  if (typeof last?.acct === "string" && last.acct && Number.isFinite(last.bal) && validCurrency(cur)) {
    const accts = b.accts ||= Object.create(null);
    accts[last.acct] ??= { at: Number(last.at) || 0, bal: last.bal, cur };
  }
}

// 账本缺字段时 noteTokens 会抛异常，而 server.mjs 不接 uncaughtException（整条 result 会带崩网关）。
// 读进来先补成完整形状；整体不是对象就按空账本处理。
function billShape(j) {
  if (!j || typeof j !== "object" || Array.isArray(j)) return {};
  for (const [id, b] of Object.entries(j)) {
    if (!b || typeof b !== "object" || Array.isArray(b)) { delete j[id]; continue; }
    // 数组元素也要校验：noteTokens/noteBalance 直接按下标读，null/字符串会抛 TypeError 带崩网关
    if (!Array.isArray(b.spends)) b.spends = [];
    else b.spends = b.spends.filter(validSpend);
    if (!Array.isArray(b.tok)) b.tok = [];
    else b.tok = b.tok.filter((x) => Array.isArray(x) && x.length >= 4 && Number.isFinite(x[0]) && Number.isFinite(x[1]) && Number.isFinite(x[2]) && Number.isFinite(x[3]));
    if (!b.tokOld || typeof b.tokOld !== "object") b.tokOld = { in: 0, out: 0, cache: 0 };
    else for (const k of ["in", "out", "cache"]) if (typeof b.tokOld[k] !== "number") b.tokOld[k] = 0;
    if (typeof b.spentOld !== "number") b.spentOld = 0;
    if (typeof b.since !== "number") b.since = Date.now();
    if (b.accts && typeof b.accts === "object" && !Array.isArray(b.accts)) {
      const cleanAccts = Object.create(null);
      for (const [ak, av] of Object.entries(b.accts)) {
        if (av && typeof av === "object" && Number.isFinite(av.bal) && typeof av.cur === "string" && av.cur) {
          cleanAccts[ak] = { at: Number(av.at) || 0, bal: +av.bal, cur: av.cur };
        }
      }
      b.accts = cleanAccts;
    } else {
      delete b.accts;
    }
    normalizeMoney(b);
  }
  for (const [legacyId, mainId] of Object.entries(MERGED_BILL_ID)) {
    const src = Object.hasOwn(j, legacyId) ? j[legacyId] : null;
    if (!src) continue;
    const dst = Object.hasOwn(j, mainId) ? j[mainId] : null;
    if (!dst) {
      src.tok = mergeTokBuckets(src.tok);
      j[mainId] = src;
    } else {
      // 仅在源账本自身存在货币消费记录时才参与货币记账起算时间合并，避免纯订阅 Plan 的历史 token 时间戳冲改按量消费起算日
      if (src.currency && (!dst.currency || src.since < dst.since)) {
        dst.since = Math.min(dst.since, src.since);
      }
      dst.tokOld = {
        in: dst.tokOld.in + src.tokOld.in,
        out: dst.tokOld.out + src.tokOld.out,
        cache: dst.tokOld.cache + src.tokOld.cache,
      };
      dst.tok = mergeTokBuckets(dst.tok, src.tok);
      if (src.accts) {
        dst.accts = Object.assign(Object.create(null), src.accts, dst.accts || {});
      }
      if (!dst.currency && src.currency) {
        dst.currency = src.currency;
        dst.spends = src.spends;
        dst.spentOld = src.spentOld;
        dst.spentOldByCurrency = src.spentOldByCurrency;
        if (src.nativeSpends) dst.nativeSpends = src.nativeSpends;
        if (src.last) dst.last = src.last;
      }
    }
    delete j[legacyId];
  }
  return j;
}
// 账本用无原型对象：provider id 为 __proto__ 时不能把 since/spends/tok 写到 Object.prototype
// 语法坏了 / 太大：原文件留底成 .bad-*，不再当空账本、500ms 后整份写回把消费历史清零（0.6.9 审计 195-Z.5）
let BILL;
function ledger() {
  if (!BILL) {
    let migrated = false;
    const { data } = loadState(BILL_FILE, { shape: (j) => {
      if (!isObj(j)) return undefined;
      for (const legacyId of Object.keys(MERGED_BILL_ID)) if (Object.hasOwn(j, legacyId) && isObj(j[legacyId])) migrated = true;
      return billShape(j);
    } });
    BILL = Object.assign(Object.create(null), data);
    onShutdown("账本", flushBill);   // SIGTERM 时把还在防抖的变更写下去
    if (migrated) saveBill();
  }
  return BILL;
}
let billSaveT = null;
// 直接写目标文件会先截断：写一半被杀/满盘就把整个账本毁了，下次启动只能当空账本。临时文件 + fsync + 换名
const flushBill = () => { if (!billSaveT) return; clearTimeout(billSaveT); billSaveT = null; saveState(BILL_FILE, BILL, { pretty: false }); };
const saveBill = () => { clearTimeout(billSaveT); billSaveT = setTimeout(flushBill, 500); };
const billOf = (id) => {
  const cid = canonBillId(id);
  const b = (ledger()[cid] ||= {});
  b.since ||= Date.now(); b.spends ||= []; b.spentOld ||= 0; b.tok ||= []; b.tokOld ||= { in: 0, out: 0, cache: 0 };
  return b;
};
const KEEP_MS = 92 * 86400e3;   // 明细留三个月，更早的并进累计

/** 按端点认平台。认不出的（含自定义）就只记 token */
// 余额查询会把这家的密钥发到下面固定的官方主机：只认主机名完全一致的 https 地址。
// 以前按网址子串认，api.deepseek.com.example.net 这种代理地址会被当成官方，密钥被发去官方主机（GHSA-4cfj）
const BILL_HOSTS = {
  "api.deepseek.com": { kind: "deepseek" },
  "api.moonshot.cn": { kind: "kimi", host: "https://api.moonshot.cn", currency: "CNY" },
  "api.moonshot.ai": { kind: "kimi", host: "https://api.moonshot.ai", currency: "USD" },
  "api.kimi.com": { kind: "kimi-plan", host: "https://api.kimi.com" },
  "api.kimi.ai": { kind: "kimi-plan", host: "https://api.kimi.ai" },
  "open.bigmodel.cn": { kind: "glm", host: "https://open.bigmodel.cn", requireBillingKind: true },
  "api.z.ai": { kind: "glm", host: "https://api.z.ai", requireBillingKind: true },
  "openrouter.ai": { kind: "openrouter", currency: "USD" },
  // 订阅 Plan 的额度接口只认订阅 Key（按量 Key 查会报 1016）。MiniMax 按量与 Plan 同 URL，
  // 智谱国内按量与 Plan 也同 URL：仅 Host 不足以证明套餐身份，生效线路必须带对应 billingKind。
  "api.minimax.cn": { kind: "minimax-plan", host: "https://api.minimax.cn", requireBillingKind: true },
  "api.minimax.io": { kind: "minimax-plan", host: "https://api.minimax.io", requireBillingKind: true },
};
/** id 保留给旧调用方；同 Host 的套餐查询只信合成配置里的 billingKind，不再信顶层 provider ID。 */
export function billKind(v, id) {
  let u; try { u = new URL(String(v.baseUrl || "")); } catch { return { kind: "none" }; }
  if (u.protocol !== "https:" || u.username || u.password) return { kind: "none" };
  const hit = Object.hasOwn(BILL_HOSTS, u.hostname) ? BILL_HOSTS[u.hostname] : null;
  if (!hit) return { kind: "none" };
  if (hit.requireBillingKind && v.billingKind !== hit.kind) return { kind: "none" };
  const { requireBillingKind, ...rest } = hit;
  return { ...rest };
}

async function fetchJson(url, headers, proxy = "") {
  const r = proxy
    ? await proxyFetch(url, { headers, proxy, signal: AbortSignal.timeout(15000) })
    : await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  const text = await fetchText(r);
  let j = null; try { j = JSON.parse(text); } catch { /* 下方按非 JSON 错误处理 */ }
  if (!r.ok) throw new Error(`HTTP ${r.status}：${(j && (j.error?.message || j.message || j.msg)) || text.slice(0, 120)}`);
  return j;
}

// Kimi Code Plan 官方 CLI 的 usages 接口（非公开稳定 API，可能变）。OAuth 当前响应用 used_ratio；
// Console API Key 的公开实测样例仍用 usage / limits / totalQuota，百分比数字是字符串，两种都认。
const kimiNum = (v) => {
  if (typeof v !== "number" && typeof v !== "string") return null;
  if (typeof v === "string" && !v.trim()) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const kimiReset = (v) => {
  if (typeof v !== "string" || !v) return 0;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : 0;
};
const kimiPct = (v) => Math.round(Math.max(0, Math.min(100, v)) * 1e6) / 1e6;
function kimiRatio(raw) {
  if (!isObj(raw)) return null;
  const ratio = kimiNum(raw.used_ratio);
  return ratio === null ? null : { pct: kimiPct(ratio * 100), resetsAt: kimiReset(raw.reset_time) };
}
function kimiLegacy(raw) {
  if (!isObj(raw)) return null;
  const limit = kimiNum(raw.limit), used = kimiNum(raw.used), remaining = kimiNum(raw.remaining);
  const pct = limit > 0 && used !== null ? used / limit * 100
    : limit > 0 && remaining !== null ? (limit - remaining) / limit * 100 : null;
  return pct === null ? null : { pct: kimiPct(pct), resetsAt: kimiReset(raw.resetTime) };
}
function kimiPlan(j) {
  if (!isObj(j)) throw new Error("Kimi Code 额度响应不是 JSON 对象");
  const usages = isObj(j.usages) ? j.usages : null;
  const limits = Array.isArray(j.limits) ? j.limits : null;
  const five = limits?.find((x) => isObj(x) && isObj(x.window) && Number(x.window.duration) === 300 && x.window.timeUnit === "TIME_UNIT_MINUTE")?.detail;
  const known = usages !== null || limits !== null || isObj(j.usage) || isObj(j.totalQuota);
  if (!known) throw new Error(j.error?.message || j.message || "Kimi Code 额度响应缺少 usages 字段");
  const plan = [];
  let fields = 0;
  const add = (window, modern, legacy) => {
    if (modern !== undefined) fields++;
    if (legacy !== undefined) fields++;
    const q = kimiRatio(modern) || kimiLegacy(legacy);
    if (q) plan.push({ window, ...q });
  };
  add("5h", usages?.limit_5h, five);
  add("week", usages?.limit_7d, j.usage);
  // 与官方 CLI 一致：月行是会员共享总额度；limit_month_code 只是其中 Kimi Code 的用量拆分。
  add("month", usages?.limit_month_total, j.totalQuota);
  if (fields && !plan.length) throw new Error("Kimi Code 额度字段无法解析");
  const level = j.user?.membership?.level;
  return { plan, level: typeof level === "string" ? level.slice(0, 80) : null };
}

// MiniMax M Plan / Token Plan 官方额度接口（platform.minimax.cn/docs/m-plan/usage-rules.md#api-query，2026-12-10 核对）：
// 只有 5 小时 + 每周两个窗口，没有月度窗口；百分比是带 % 的字符串；status 3 = 这个窗口没有限制。
// 出错时 HTTP 仍是 200，靠 base_resp.status_code 认（1016 Key 无效、1003 Key 无权限）。
const mmPct = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*%?\s*$/.exec(v);
  return m ? Number(m[1]) : null;
};
const mmReset = (end, remains) => {
  const e = Number(end), r = Number(remains);
  if (Number.isFinite(e) && e > 0) return e;                 // 窗口重置时间（毫秒时间戳）
  return Number.isFinite(r) && r > 0 ? Date.now() + r : 0;   // 没给重置时间就用"还剩多少毫秒"
};
/** 官方响应 → { plan:[{ window, pct, resetsAt, unlimited? }] }。纯函数，单测直接用 */
function minimaxPlan(j) {
  if (!isObj(j)) throw new Error("MiniMax 额度响应不是 JSON 对象");
  const br = isObj(j.base_resp) ? j.base_resp : null;
  if (br && br.status_code != null && Number(br.status_code) !== 0)
    throw new Error(`MiniMax 额度接口报错 ${br.status_code}：${String(br.status_msg || "").slice(0, 120)}`);
  const list = Array.isArray(j.model_remains) ? j.model_remains.filter(isObj) : [];
  // M Plan / Token Plan 的额度池固定叫 general；别的名字（老 Coding Plan 按模型分池）有就用第一条
  const m = list.find((x) => x.model_name === "general") || list[0];
  if (!m) throw new Error("MiniMax 额度响应缺少 model_remains");
  const plan = [];
  const win = (window, used, total, status, end, remains) => {
    if (Number(status) === 3) { plan.push({ window, pct: 0, resetsAt: 0, unlimited: true }); return; }
    const u = mmPct(used), t = mmPct(total);
    if (u === null) return;
    const pct = t !== null && t > 0 ? u / t * 100 : u;
    plan.push({ window, pct: Math.round(Math.max(0, Math.min(100, pct)) * 1e6) / 1e6, resetsAt: mmReset(end, remains) });
  };
  win("5h", m.current_interval_used_percent, m.current_interval_total_percent, m.current_interval_status, m.end_time, m.remains_time);
  win("week", m.current_weekly_used_percent, m.current_weekly_total_percent, m.current_weekly_status, m.weekly_end_time, m.weekly_remains_time);
  if (!plan.length) throw new Error("MiniMax 额度响应里没有认得出的额度字段");
  return { plan, level: null };
}

/** 问平台要余额 → { currency, balance, parts:[{k,v}] } 或套餐额度 { plan:[...] } */
async function queryBalance(v, k) {
  const key = String(v.apiKey || "").trim();
  const proxy = v.custom && !v.login && !v.local && v.proxy ? String(v.proxy) : "";
  if (k.kind === "deepseek") {
    const j = await fetchJson("https://api.deepseek.com/user/balance", { Authorization: `Bearer ${key}` }, proxy);
    // 按币种各一条（人民币、美元）：别只拿第一条 —— 钱在美元那条时第一条是 0，界面就一直显示 ¥0.00，顺序一变还会跳。
    // 取有钱的那条（都有就取多的；都没有优先人民币），另一种币有钱的话列在明细里
    const infos = (j.balance_infos || []).filter((x) => x && x.currency);
    if (!infos.length) throw new Error("no balance_infos");
    const b = infos.slice().sort((x, y) => (+y.total_balance || 0) - (+x.total_balance || 0) || (x.currency === "CNY" ? -1 : y.currency === "CNY" ? 1 : 0))[0];
    const parts = [{ k: "granted", v: +b.granted_balance }, { k: "topped", v: +b.topped_up_balance }];
    for (const o of infos) if (o !== b && +o.total_balance > 0) parts.push({ k: o.currency, v: +o.total_balance, currency: o.currency });
    return { currency: b.currency, balance: +b.total_balance, parts, available: j.is_available !== false };
  }
  if (k.kind === "kimi") {
    const j = await fetchJson(k.host + "/v1/users/me/balance", { Authorization: `Bearer ${key}` }, proxy);
    if (j.code !== 0 || !j.data) throw new Error(j.error?.message || j.message || "code " + j.code);
    return { currency: k.currency, balance: +j.data.available_balance, parts: [{ k: "voucher", v: +j.data.voucher_balance }, { k: "cash", v: +j.data.cash_balance }] };
  }
  if (k.kind === "kimi-plan") {
    const j = await fetchJson(k.host + "/coding/v1/usages", { Authorization: `Bearer ${key}`, Accept: "application/json" }, proxy);
    return kimiPlan(j);
  }
  if (k.kind === "openrouter") {
    const j = await fetchJson("https://openrouter.ai/api/v1/key", { Authorization: `Bearer ${key}` }, proxy);
    const d = j.data || {};
    if (d.limit_remaining == null) return { currency: "USD", balance: null, usage: +d.usage || 0 };
    return { currency: "USD", balance: +d.limit_remaining, usage: +d.usage || 0 };
  }
  if (k.kind === "glm") {
    // 智谱没有公开的余额接口；这是官方用量插件用的 Coding Plan 额度接口（非公开，可能变）。按量计费的 Key 查不到
    let j, err;
    for (const auth of [key, `Bearer ${key}`]) {
      try { j = await fetchJson(k.host + "/api/monitor/usage/quota/limit", { Authorization: auth, "Accept-Language": "zh-CN,zh" }, proxy); break; } catch (e) { err = e; }
    }
    if (!j) throw err;
    const lim = (j.data && j.data.limits) || [];
    if (!lim.length) return { plan: [], level: j.data && j.data.level };
    return {
      level: j.data.level || null,
      plan: lim.map((x) => ({
        window: x.unit === 3 ? "5h" : x.unit === 6 ? "week" : x.unit === 5 ? "month" : String(x.unit || ""),
        type: x.type || "", pct: Number(x.percentage) || 0, resetsAt: Number(x.nextResetTime) || 0,
        used: x.usage != null ? +x.usage : null, remaining: x.remaining != null ? +x.remaining : null,
      })),
    };
  }
  if (k.kind === "minimax-plan") {
    const j = await fetchJson(k.host + "/backend/account/token_plan/remains_percent", { Authorization: `Bearer ${key}`, Accept: "application/json" }, proxy);
    return minimaxPlan(j);
  }
  return null;
}

// 账户身份：同一家接口换了 Key（或地址）就是另一个账户，两个账户的余额差不是消费（#135）。只存哈希的前 16 位
const acctOf = (v) => crypto.createHash("sha256").update(String(v.baseUrl || "") + "\0" + String(v.apiKey || "").trim()).digest("hex").slice(0, 16);
/** 记一次余额：比同账户同币种上次少 → 消费；多 → 充值（只更新基准）。
 *  多按量账户（如 Kimi 国内 CNY 与国际 USD）各自独立维护 b.accts[acct] 余额基准，避免交错延迟补查互相清空基准导致消费漏记。 */
function noteBalance(id, cur, bal, acct) {
  if (!Number.isFinite(bal) || !validCurrency(cur)) return;
  const b = billOf(id);
  const hadCurrency = !!b.currency;
  const now = Date.now();
  const accts = (b.accts && typeof b.accts === "object" && !Array.isArray(b.accts))
    ? b.accts
    : (b.accts = Object.create(null));

  let prev = null;
  if (acct) {
    if (Object.hasOwn(accts, acct)) {
      prev = accts[acct];
    } else if (b.last && b.last.acct === acct && Number.isFinite(b.last.bal) && (b.last.cur || b.currency) === cur) {
      prev = { at: b.last.at || 0, bal: b.last.bal, cur };
    } else if (b.last && b.last.acct !== acct) {
      log(`[账本] ${id} 新增或切换账户基准（${cur}），独立建立余额基线`);
    }
  } else if (b.last && !b.last.acct && b.currency === cur && Number.isFinite(b.last.bal)) {
    prev = { at: b.last.at || 0, bal: b.last.bal, cur };
  }

  let rawDelta = null;
  if (prev && prev.cur === cur && Number.isFinite(prev.bal)) {
    rawDelta = +(prev.bal - bal).toFixed(6);
  }

  const archived = b.spentOldByCurrency ||= Object.create(null);
  if (!b.nativeSpends && b.currency && b.currency !== cur) b.nativeSpends = b.spends.map(([t, v]) => [t, v, b.currency]);
  b.currency = cur;

  // 首次建立按量余额基准（此前仅有纯 token 桶、从未记过余额与消费）时，以首次查到余额的时刻作为货币消费起算日
  if (!hadCurrency && !b.last && !b.spends.length && !b.spentOld) {
    b.since = now;
  }
  const rows = b.nativeSpends || b.spends;
  if (rawDelta !== null) {
    if (rawDelta > 0) rows.push(b.nativeSpends ? [now, rawDelta, cur] : [now, rawDelta]);
    else if (rawDelta < 0) b.topups = (b.topups || 0) + 1;
  }
  if (acct) {
    accts[acct] = { at: now, bal, cur };
    const keys = Object.keys(accts);
    if (keys.length > 16) {
      keys.sort((k1, k2) => (accts[k1]?.at || 0) - (accts[k2]?.at || 0));
      for (const oldKey of keys.slice(0, keys.length - 16)) delete accts[oldKey];
    }
  }
  b.last = { at: now, bal, cur, ...(acct ? { acct } : {}) };
  const cut = now - KEEP_MS;
  while (rows.length && rows[0][0] < cut) {
    const [, value, from = cur] = rows.shift();
    addArchived(archived, from, value);
  }
  if (b.nativeSpends) {
    const view = spendSnapshot(b, cur, FX?.rate);
    b.spends = view.spends;
    b.oldLedgers = (view.spendLedgers || []).filter((row) => convertSpend(1, row.currency, cur, FX?.rate) === null)
      .map((row) => ({ currency: row.currency, spent: row.spends.reduce((sum, x) => sum + x[1], row.spentOld), until: now }));
  }
  b.spentOld = archiveTotal(archived, cur, FX?.rate);
  saveBill();
}

// 查询只生成展示快照，不改写原币明细。汇率恢复后的首次查询（即使命中余额缓存）即可显示完整折算值。
function spendSnapshot(b, currency, rate) {
  if (!b.currency) return { ledgerCurrency: null, spends: [], spentOld: 0 };
  if (!b.nativeSpends && b.currency === currency) {
    return { ledgerCurrency: currency, spends: b.spends, spentOld: b.spentOld };
  }
  const books = new Map(), archived = b.spentOldByCurrency || {};
  function book(cur) {
    if (!books.has(cur)) books.set(cur, { currency: cur, spends: [], spentOld: archived[cur] || 0 });
    return books.get(cur);
  }
  book(currency);
  for (const cur of Object.keys(archived)) book(cur);
  const spends = [];
  for (const [at, raw, from = b.currency] of b.nativeSpends || b.spends) {
    book(from).spends.push([at, raw]);
    const converted = convertSpend(raw, from, currency, rate);
    if (converted !== null) spends.push([at, converted]);
  }
  const result = { ledgerCurrency: currency, spends, spentOld: archiveTotal(archived, currency, rate) };
  if (books.size > 1) result.spendLedgers = [...books.values()];
  return result;
}

/** 一轮结束记 token（按小时合并） */
export function noteTokens(id, u) {
  if (!id || !u) return;
  noteAdd(id, [u.input_tokens || 0, u.output_tokens || 0, (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)]);
}
/** 运行中的计量（usage.mjs usageMeter）每涨一次记一笔：d.i 是含缓存的输入、d.c 是其中读缓存的、d.o 输出。
 *  以前等 result 才按 result.usage 记：子代理的不在里面、中断的那轮没有 result、跨小时的全算到结束那个小时（0.6.9 审计 195-O.1/O.3/O.4）。
 *  写缓存的那部分并进输入（计量里分不出来） */
export function noteTokenDelta(id, d) {
  if (!id || !d) return;
  const add = [Math.max(0, (d.i || 0) - (d.c || 0)), d.o || 0, d.c || 0];
  if (add[0] || add[1] || add[2]) noteAdd(id, add);
}
function noteAdd(id, add) {
  const b = billOf(id);
  const hour = Math.floor(Date.now() / 3600e3) * 3600e3;
  const last = b.tok[b.tok.length - 1];
  if (last && last[0] === hour) for (let i = 0; i < 3; i++) last[i + 1] += add[i];
  else b.tok.push([hour, ...add]);
  const cut = Date.now() - KEEP_MS;
  while (b.tok.length && b.tok[0][0] < cut) { const x = b.tok.shift(); b.tokOld.in += x[1]; b.tokOld.out += x[2]; b.tokOld.cache += x[3]; }
  saveBill();
}

// 汇率：界面货币跟语言走（中文显示人民币，其余显示美元），账户币种不同时按汇率换算并标「≈」。半天取一次
// 取不到时退避（0.6.9 审计 195-E.11：以前每次 /api/billing 都重新去等，离线时每次多等十几秒）：
// 失败后 1 分钟内不再试，连续失败翻倍到 1 小时；同时只有一个请求在路上，后来的等它
let FX = null, FX_FAIL = 0, FX_NEXT = 0, FX_FLY = null;
export async function usdCny() {
  if (FX && Date.now() - FX.at < 12 * 3600e3) return FX;
  if (Date.now() < FX_NEXT) return FX;
  if (FX_FLY) return FX_FLY;
  FX_FLY = (async () => {
    try {
      const j = await fetchJson("https://open.er-api.com/v6/latest/USD", {});
      const rate = Number(j?.rates?.CNY);
      if (j?.result === "success" && Number.isFinite(rate) && rate > 0) { FX = { rate, at: Date.now(), src: "open.er-api.com" }; FX_FAIL = 0; return FX; }
      throw new Error("返回不对");
    } catch (e) {
      FX_FAIL++; FX_NEXT = Date.now() + Math.min(3600e3, 60e3 * 2 ** (FX_FAIL - 1));
      log(`汇率获取失败：${e.message}（${Math.round((FX_NEXT - Date.now()) / 60e3)} 分钟内不再试）`);
      return FX;
    } finally { FX_FLY = null; }
  })();
  return FX_FLY;
}

// 定时补查和手动刷新可能重叠。每个账户单独推进已接纳的序号，迟到的旧回执不能回写余额基准或缓存。
const BAL_CACHE = new Map();
const CACHE_MS = 60_000;
function balanceSlot(id, kind, acct) {
  const key = `${id}\0${kind}\0${acct}`;
  const cached = BAL_CACHE.get(key);
  if (cached) return cached;
  const cut = Date.now() - CACHE_MS;
  for (const [key, slot] of BAL_CACHE) if (!slot.pending && slot.at < cut) BAL_CACHE.delete(key);
  const slot = { issued: 0, accepted: 0, pending: 0, at: 0, data: null };
  BAL_CACHE.set(key, slot);
  return slot;
}
export async function queryBilling(id, v, force) {
  if (!v) return { error: tz("没有这家厂商") };
  const k = billKind(v, id);
  const out = { id, kind: k.kind, hasKey: !!String(v.apiKey || "").trim() };
  let slot, seq, acct;
  if (k.kind !== "none" && out.hasKey) {
    acct = acctOf(v);
    slot = balanceSlot(canonBillId(id), k.kind, acct);
    if (force || !slot.data || Date.now() - slot.at >= CACHE_MS) {
      seq = ++slot.issued;
      slot.pending++;
      try {
        const d = await queryBalance(v, k);
        if (seq > slot.accepted) {
          if (d && d.currency && Number.isFinite(d.balance)) noteBalance(id, d.currency, d.balance, acct);
          slot.accepted = seq;
          slot.at = Date.now();
          slot.data = { ...(d || {}), balanceAt: slot.at };
        }
      } catch (e) { out.balanceError = redactProxySecret(redactKey(e.message, String(v.apiKey || "").trim()), v.proxy); }   // 上游报错回显的 Key 与代理凭据不进设置页（UIFS-009 扩到余额）
      finally { slot.pending--; }
    }
  }
  out.fx = await usdCny();
  if (slot && (!out.balanceError || slot.accepted > seq)) {
    delete out.balanceError;
    Object.assign(out, slot.data);
  }
  const b = ledger()[canonBillId(id)];
  if (b) {
    const isPlanQuota = k.kind === "kimi-plan" || k.kind === "minimax-plan" || k.kind === "glm";
    Object.assign(out, {
      tok: b.tok,
      tokOld: b.tokOld,
      ...(isPlanQuota
        ? { since: b.since, spends: [], spentOld: 0, ledgerCurrency: null, checkedAt: null }
        : { since: b.since, ...spendSnapshot(b, out.currency || b.currency, out.fx?.rate),
          checkedAt: (acct ? b.accts?.[acct]?.at : b.last?.at) ?? null }),
    });
  }
  return out;
}

export const billingForTest = { noteBalance, billOf, billShape, canonBillId, noteTokens, queryBalance, minimaxPlan };
