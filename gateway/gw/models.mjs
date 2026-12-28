import fs from "node:fs";
import path from "node:path";
import { CFG, PATHS, log } from "./config.mjs";
import { isObj, readStateStrict, saveState } from "./statefile.mjs";
import { SETTINGS } from "./settings-store.mjs";
import { PROVIDER, fetchKeyed, keyOf, modelsUrlOk, providerBrief } from "./providers.mjs";
import { fetchJsonCapped } from "./http.mjs";
import { localModels } from "./local-models.mjs";
import { MODEL_ID_RE, extraModelsOf, normalizeModels, okWindow } from "./model-codec.mjs";
import { cacheOf, expireModelCache, loadModelList, modelAlias, modelScope, modelScopeKey } from "./model-cache.mjs";
export { MODEL_ID_RE, extraModelsOf, normalizeModels, expireModelCache };
export { dropModelCache } from "./model-cache.mjs";

/** 走官方账户登录（且没填密钥）时：凭据只归 claude 自己管。
 *  Anthropic 条款：第三方不得收集、保存或中转 claude.ai 凭据/会话令牌，登录须走官方流程。
 *  所以这种情况下网关既不读 .credentials.json，也不让请求经过本地桥 —— claude 直连官方。 */
// ── 输入栏模型选单列哪几家 ──
// 以前「走登录」「本机」一律算能用：没登录的官方账户、没下过模型的端侧也挂在选单里，点了用不了（群友 10-31）。
// 官方账户：login.mjs 每次问过 claude auth status 都报到这里；网关刚起还没问过，就看凭据文件在不在。
// 端侧：下过模型（或用自己配的 local-mode.json）才算。用户还能在设置里把某家从选单里藏起来（hidden），配置照留
let LOGGED_IN = null;
export function noteLoggedIn(v) { LOGGED_IN = v == null ? null : !!v; }   // null = 当没问过（测试复位用）
const loginReady = () => (LOGGED_IN != null ? LOGGED_IN : fs.existsSync(path.join(CFG.home, ".claude", ".credentials.json")));
// 每次开选单都扫模型目录不值当：结果记 5 秒
let LOCAL_AT = 0, LOCAL_OK = false;
const localReady = () => {
  if (SETTINGS.localMode === "custom") return true;
  if (Date.now() - LOCAL_AT > 5000) { LOCAL_OK = localModels().length > 0; LOCAL_AT = Date.now(); }
  return LOCAL_OK;
};
export function providerList() {
  const hide = new Set(Array.isArray(SETTINGS.hiddenProviders) ? SETTINGS.hiddenProviders : []);
  return providerBrief().map((p) => ({
    ...p,
    usable: p.keyMode === "key" ? p.usable : p.login ? loginReady() : p.local ? localReady() : p.usable,
    hidden: hide.has(p.id),
  }));
}

export function isLoginMode(p = PROVIDER) { return !!(p && p.login && !keyOf(p)); }

// 登录态拉不了清单（那要用令牌，我们不碰），给一份静态的；厂商配置里写了 fallbackModels 就用那份。
// 别名排前面：claude 自己把它解析成该系列的最新版，最不容易过时。
// 窗口一开始不知道（官方清单要令牌才能拉），跑过一轮后从 result.modelUsage 学到，见 learnWindow。
// claude --effort 认的全部档位（claude --help 原文：low, medium, high, xhigh, max）。
export const CLAUDE_EFFORT = ["low", "medium", "high", "xhigh", "max"];
// 完整 ID 使用原厂模型页与 Claude Code 型号配置；别名会随账户、组织和 pin 移动，能力保持未知。
// default_level 是 Claude Code 默认；官方只给 API 默认而没给 CC 默认时保留 null。
const LOGIN_MODELS = [
  ["opus", "Opus（当前别名）"], ["sonnet", "Sonnet（当前别名）"], ["haiku", "Haiku（当前别名）"], ["fable", "Fable（当前别名）"],
  ["claude-fable-5-2", "Fable 5.2", 1000000, 128000, CLAUDE_EFFORT, "medium"],
  ["claude-opus-5-5", "Opus 5.5", 1000000, 128000, CLAUDE_EFFORT, "medium"],
  ["claude-sonnet-5-5", "Sonnet 5.5", 1000000, 128000, CLAUDE_EFFORT, "medium"],
  ["claude-haiku-5-5", "Haiku 5.5", 1000000, 128000, CLAUDE_EFFORT, "medium"],
  ["claude-fable-5-1", "Fable 5.1", 1000000, 128000, CLAUDE_EFFORT, "high"],
  ["claude-fable-5", "Fable 5", 1000000, 128000, CLAUDE_EFFORT, "high"],
  ["claude-opus-5", "Opus 5", 1000000, 128000, CLAUDE_EFFORT, "high"],
  ["claude-opus-4-8", "Opus 4.8", 1000000, 128000, CLAUDE_EFFORT, "high"],
  ["claude-opus-4-7", "Opus 4.7", 1000000, 128000, CLAUDE_EFFORT, "xhigh"],
  ["claude-opus-4-6", "Opus 4.6", 1000000, 128000, ["low", "medium", "high", "max"], "high"],
  ["claude-opus-4-5-20251101", "Opus 4.5（已弃用，2027-01-22 退役）", 200000, 64000, ["low", "medium", "high"], null],
  ["claude-sonnet-5", "Sonnet 5", 1000000, 128000, CLAUDE_EFFORT, "high"],
  ["claude-sonnet-4-6", "Sonnet 4.6", 1000000, 128000, ["low", "medium", "high", "max"], "high"],
  ["claude-haiku-4-5-20251001", "Haiku 4.5", 200000, 64000, [], null],
  ["claude-mythos-5-2", "Mythos 5.2（受限）", 1000000, 128000, CLAUDE_EFFORT, null],
  ["claude-mythos-5-1", "Mythos 5.1（受限）", 1000000, 128000, CLAUDE_EFFORT, null],
  ["claude-mythos-5", "Mythos 5（受限）", 1000000, 128000, CLAUDE_EFFORT, null],
].map(([id, name, context_window = 0, max_output_tokens = 0, levels, default_level = null]) => ({
  id, name, context_window, max_output_tokens, input_modalities: ["text", "image"],
  ...(levels ? { effort: { supported_levels: [...levels], default_level } } : {}),
}));

export function effortLevelsOf(model, p = PROVIDER) {
  // [] 可能是官方明确不支持，也可能是调用方拿着未知能力；两者都不能凭空造档位。
  // 需要区分原因时使用 model.effort 是否存在，而不是按 nativeModels 猜。
  const lv = model && model.effort && model.effort.supported_levels;
  return Array.isArray(lv) ? lv.filter((x) => CLAUDE_EFFORT.includes(x)) : [];
}

// 从 result.modelUsage 学到的真实窗口（按四元组记，落盘）—— 官方账户拿不到 /models，只能这样补
// 文件是合法原语（null / 数字）时以前 learnWindow 往它身上写属性直接 TypeError，在 child close 回调里把网关带走（P1-16 / 195-Z.9）
const windowsShape = (j) => {
  if (!isObj(j)) return undefined;
  const out = Object.create(null);
  for (const [k, v] of Object.entries(j)) {
    if (!isObj(v)) continue;
    const cw = Number(v.context_window);
    if (!Number.isFinite(cw) || cw <= 0) continue;
    out[k] = { context_window: cw, max_output_tokens: Number(v.max_output_tokens) || 0 };
  }
  return out;
};
// 旧版裸型号没有可靠的线路归属，保留原条目供降级，但新运行只读带作用域的窗口。
let WINDOWS = readStateStrict(PATHS.windows, { shape: windowsShape, fallback: () => ({}) }).data;
export function learnWindow(result, p = PROVIDER, model = p.model, actualModel) {
  if (!p.nativeModels) return;
  const actual = actualModel || (model && modelAlias(p, model));
  let changed = false;
  for (const [id, u] of Object.entries((result && result.modelUsage) || {})) {
    const w = { context_window: Number(u && u.contextWindow) || 0, max_output_tokens: Number(u && u.maxOutputTokens) || 0 };
    if (!Number.isFinite(w.context_window) || w.context_window <= 0) continue;
    // 只把本轮 init 证明的映射借给本轮别名，不遍历别的厂商、线路或会话。
    const keys = [modelScopeKey(p, id)];
    if (model && actual === id && model !== id) keys.push(modelScopeKey(p, model));
    for (const k of keys) {
      if (JSON.stringify(WINDOWS[k]) !== JSON.stringify(w)) { WINDOWS[k] = w; changed = true; }
    }
  }
  if (changed) saveState(PATHS.windows, WINDOWS);
}
export function withWindows(list, p = PROVIDER) {
  const scope = modelScope(p);
  return list.map((m) => {
    if (m.context_window) return m;
    // 运行中的别名可能被重新钉住，旧别名指向别的型号时不能借用旧窗口。
    const w = WINDOWS[modelScopeKey(scope, modelAlias(scope, m.id) || m.id)];
    return w ? { ...m, ...w } : m;
  });
}

// ── 目录补全：厂商 /models 只报 id 时，用 models.dev 的公开目录补窗口 ──
// 不少兼容端点（比如 opencode 的 /v1/models）只回 id/created/owned_by，窗口和输出上限都没有，
// 清单里就只剩「—」。models.dev 是公开的模型目录，按 id 能查到上下文档位。
// 只补厂商没报的字段，不覆盖它自己给的值；拉不到就留空，不瞎编。
const CATALOG_URL = "https://models.dev/api.json";
const CATALOG_TTL = 12 * 3600e3, CATALOG_BACKOFF = 30 * 60e3;
let CAT = null, CAT_AT = 0, CAT_TRY = null, CAT_FAIL_AT = 0;

/** 把 models.dev 的原始 JSON 编成两张表：按厂商、按 id。纯函数，单测直接用。
 *  同一个 id 在多家目录里窗口可能不一样：按出现次数取多数，免得被冷门厂商的旧值带偏。 */
export function buildCatalog(j) {
  const byProv = new Map(), votes = new Map();
  for (const [pid, pv] of Object.entries(j || {})) {
    const m = new Map();
    for (const [mid, mv] of Object.entries((pv && pv.models) || {})) {
      const lim = (mv && mv.limit) || {};
      const ctx = Number(lim.context) || 0;
      if (!ctx) continue;
      const v = { context_window: ctx, max_output_tokens: Number(lim.output) || 0 };
      m.set(mid, v);
      let vs = votes.get(mid);
      if (!vs) votes.set(mid, vs = new Map());
      const k = v.context_window + "/" + v.max_output_tokens;
      vs.set(k, (vs.get(k) || 0) + 1);
    }
    if (m.size) byProv.set(pid, m);
  }
  const byId = new Map();
  for (const [mid, vs] of votes) {
    let best = "", n = 0;
    for (const [k, c] of vs) if (c > n) { n = c; best = k; }
    const [ctx, out] = best.split("/").map(Number);
    byId.set(mid, { context_window: ctx, max_output_tokens: out });
  }
  return { byProv, byId };
}

async function loadCatalog() {
  if (CAT && Date.now() - CAT_AT < CATALOG_TTL) return CAT;
  if (CAT_TRY) return CAT_TRY;
  if (Date.now() - CAT_FAIL_AT < CATALOG_BACKOFF) return null;
  CAT_TRY = (async () => {
    try {
      const r = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(9000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await fetchJsonCapped(r, 32 << 20);   // models.dev 全量目录，几 MB
      CAT = buildCatalog(j); CAT_AT = Date.now(); CAT_FAIL_AT = 0;
      log(`[catalog] models.dev 已载入：${CAT.byProv.size} 家 / ${CAT.byId.size} 个型号`);
      return CAT;
    } catch (e) {
      CAT_FAIL_AT = Date.now();
      log(`[catalog] 拉 models.dev 失败：${e.message}`);
      return null;
    } finally { CAT_TRY = null; }
  })();
  return CAT_TRY;
}

/** 这家厂商在目录里对应哪几家：先看配置里写死的 catalog，再按 baseUrl 的域名猜
 *  （opencode.ai 的订阅端点在 /go/ 下，目录里分 opencode 和 opencode-go 两份） */
export function catalogKeys(p) {
  const keys = [];
  if (p.catalog) keys.push(String(p.catalog));
  let host = "";
  try { host = new URL(p.baseUrl || "").hostname; } catch {}
  const name = (host.split(".")[0] || "").replace(/^api$/, host.split(".")[1] || "");
  if (name) keys.push(name + "-go", name);
  return keys;
}

/** 补窗口的纯函数：只按这家显式 catalog／同主机推导出的目录 key 查。
 *  不再退回全目录同 id 多数票：同一型号在不同宿主的窗口和输出可以不同。 */
export function applyCatalog(list, cat, keys) {
  if (!cat || !list.some((m) => !m.context_window)) return list;
  const maps = (keys || []).map((k) => cat.byProv.get(k)).filter(Boolean);
  if (!maps.length) return list;
  return list.map((m) => {
    if (m.context_window) return m;
    let lim = null;
    for (const mp of maps) { lim = mp.get(m.id); if (lim) break; }
    if (!lim) return m;
    return { ...m, context_window: lim.context_window, max_output_tokens: m.max_output_tokens || lim.max_output_tokens };
  });
}

/** 自定义接口在设置里写的默认/快速模型：上游不给清单时也列出来，面板里点得到（#66 第 5 项）。
 *  窗口用用户在接口设置里声明的 contextWindow（只给这两个型号补），没声明就是 0 = 不知道，不瞎编（#67） */
export function withConfigured(list, p) {
  if (!p || !p.custom || p.local || p.login) return list;
  const n = Number(p.contextWindow), cw = okWindow(n) ? n : 0;   // 手改配置文件塞的怪值不认
  const ids = [...new Set([p.defaultModel, p.fastModel].filter((x) => typeof x === "string" && x))];
  const one = (id, w) => ({ id, context_window: w, max_output_tokens: 0, input_modalities: ["text"], effort: null, configured: true });
  const out = !list.length ? ids.map((id) => one(id, cw))
    : cw ? list.map((m) => (ids.includes(m.id) && !m.context_window ? { ...m, context_window: cw, configured: true } : m)) : list;
  // 用户在接口卡里另加的型号（第三方端口清单拉不到、或清单里没有的）：接在后面，没写窗口的按这家声明的窗口算
  const more = extraModelsOf(p).filter((e) => !out.some((m) => m.id === e.id));
  return more.length ? [...out, ...more.map((e) => one(e.id, e.contextWindow || cw))] : out;
}

// 目录没有或过期时后台更新，下一次开清单会补窗口。
// 先 withConfigured 再 withCatalog：用户在接口设置里明说的窗口优先于公共目录按名字猜的（#102 04-001）。
// withConfigured 补出来的型号（configured）目录不碰：声明了就用声明的，没声明就是不知道（#67）
function withCatalog(list, p) {
  if (!list.some((m) => !m.context_window && !m.configured)) return list;
  if (!CAT || Date.now() - CAT_AT >= CATALOG_TTL) loadCatalog().then((c) => { if (c) expireModelCache(); });
  if (!CAT) return list;
  const done = applyCatalog(list.map((m) => m.configured ? { ...m, context_window: m.context_window || -1 } : m), CAT, catalogKeys(p));
  return done.map((m) => m.context_window === -1 ? { ...m, context_window: 0 } : m);
}

/** guess 只在用户打开清单时启用，避免启动一轮等待多次探测。 */
export async function fetchModels(force, p = PROVIDER, { guess = false, withSource = false, route } = {}) {
  if (route) p = route.provider;
  const r = await loadModelList(p, force, guess, async ({ cached: c, keep, hit, noteGuess }) => {
    if (p.local) return keep(localModels(), false, "local");   // 每次现扫，刚放进去的文件马上能选
    if (p.login && !(route ? route.keyOf() : keyOf(p))) return keep(p.fallbackModels?.length ? p.fallbackModels : LOGIN_MODELS, true, "login");
    // 写在配置里的内嵌清单（data:application/json,…）：本地解析，不发请求、不带密钥，网络那边的同主机限制不用放宽（#57）
    const inline = inlineModels(p.modelsUrl);
    if (inline) {
      const list = withCatalog(withConfigured(mergeKnown(inline, p.fallbackModels, true), p), p);
      if (list.length) return keep(list, true, "inline");
    }

    const key = route ? route.keyOf() : keyOf(p);
    // 一次拉取：头按 modelsAuth 配；拉到像样的清单返回 list，否则 null（失败原因记日志）
    const pull = async (url) => {
      try {
        const headers = {};
        if (key) {
          if (p.modelsAuth === "x-api-key") {
            headers["x-api-key"] = key;
            headers["anthropic-version"] = "2023-06-01";
          } else if (p.modelsAuth !== "none") {
            headers.Authorization = `Bearer ${key}`;
          }
        }
        const r = await fetchKeyed(url, { headers, signal: AbortSignal.timeout(15000) });
        if (r.ok) {
          const list = withCatalog(withConfigured(mergeKnown(normalizeModels(await morePages(url, headers, await fetchJsonCapped(r))), p.fallbackModels), p), p);
          if (list.length) {
            log(`[${p.id}] 模型清单：${list.map((m) => m.id).join(", ")}`);
            return list;
          }
        }
        log(`[${p.id}] 拉模型清单失败 HTTP ${r.status}${url !== p.modelsUrl ? `（试 ${url}）` : ""}`);
      } catch (e) {
        log(`[${p.id}] 拉模型清单出错: ${e.message}${url !== p.modelsUrl ? `（试 ${url}）` : ""}`);
      }
      return null;
    };
    // 不带密钥（modelsAuth:"none"）也一样要过 modelsUrlOk：配置能分享导入，不能让它拿网关当跳板，每轮去敲内网地址（v0513b 中-2）
    if (p.modelsUrl && (key || p.modelsAuth === "none") && modelsUrlOk(p)) {
      const list = await pull(p.modelsUrl);
      if (list) return keep(list, true, "remote");
    } else if (!p.modelsUrl && p.custom && key && (guess || hit)) {
      // 自定义端口没填清单地址：按接口地址猜几个同主机的 /models（第三方端口多半同时开着 OpenAI 形状的清单）。
      // 只试和接口同主机同端口的地址（照样过 modelsUrlOk），密钥不会被带去别处；猜中的记在这份配置名下，下次直接用
      for (const url of hit ? [hit] : guessModelsUrls(p.baseUrl)) {
        if (!modelsUrlOk({ baseUrl: p.baseUrl, modelsUrl: url })) continue;
        const list = await pull(url);
        if (list) { noteGuess(url); return keep(list, true, "remote"); }
      }
      if (hit) noteGuess(null);
    }
    // 该猜而这次没猜（开跑前那次）：先用兜底清单，但不记 10 分钟，用户打开清单时照样去猜
    const skipped = !p.modelsUrl && p.custom && key && !guess && !hit;
    const base = c && c.list ? c.list
      : withConfigured((p.fallbackModels || []).map((m) => ({ context_window: 0, max_output_tokens: 0, input_modalities: ["text"], effort: null, ...m })), p);
    keep(base, !skipped, c && c.source ? c.source : "fallback");
    // 本次没拉到真实清单：即使复用了旧缓存，也只把这次结果标成 fallback，启动校验不得据此改配置。
    return { list: base, source: "fallback" };
  });
  return withSource ? r : r.list;
}
/** 由接口地址猜清单地址：去掉末尾的 /anthropic、/v1 之类，拼 /v1/models、/models；再试主机根上的 /v1/models */
export function guessModelsUrls(baseUrl) {
  let u; try { u = new URL(String(baseUrl || "")); } catch { return []; }
  const root = u.origin;
  let p = u.pathname.replace(/\/+$/, "");
  const out = [];
  const add = (x) => { if (!out.includes(x)) out.push(x); };
  for (let i = 0; i < 3; i++) {
    const m = /\/(anthropic|claude|v1|messages)$/i.exec(p);
    if (!m) break;
    p = p.slice(0, -m[0].length);
  }
  add(root + p + "/v1/models");
  add(root + p + "/models");
  add(root + "/v1/models");
  return out;
}
/** 分页的清单（Anthropic 官方 /v1/models 默认一页 20 个，带 has_more / last_id）：顺着 after_id 接着拉，最多 10 页。
 *  不分页的厂商第一页里没有 has_more，原样返回；后面哪页出错就用已经拿到的（0.6.9 审计 195-U.7） */
async function morePages(url, headers, j) {
  if (!j || !Array.isArray(j.data)) return j;
  const data = [...j.data];
  let cur = j;
  for (let i = 0; i < 9 && cur && cur.has_more === true && typeof cur.last_id === "string" && cur.last_id; i++) {
    try {
      const u = new URL(url);
      u.searchParams.set("after_id", cur.last_id);
      if (!u.searchParams.has("limit")) u.searchParams.set("limit", "1000");
      const r = await fetchKeyed(u.href, { headers, signal: AbortSignal.timeout(15000) });
      if (!r.ok) { try { await r.body?.cancel(); } catch {} break; }
      cur = await fetchJsonCapped(r);
      if (!cur || !Array.isArray(cur.data) || !cur.data.length) break;
      data.push(...cur.data);
    } catch (e) { log(`拉模型清单第 ${i + 2} 页出错: ${e.message}`); break; }
  }
  return { ...j, data };
}
/** data: 形式的内嵌清单 → 归一后的列表；不是 data: 或解不开就 null。只认 JSON，限 256 KB */
export function inlineModels(url) {
  if (typeof url !== "string" || !/^data:/i.test(url) || url.length > 512 << 10) return null;
  const m = /^data:application\/json(;charset=[\w-]+)?(;base64)?,(.*)$/is.exec(url);
  if (!m) return null;
  try {
    const text = m[2] ? Buffer.from(m[3], "base64").toString("utf8") : decodeURIComponent(m[3]);
    if (text.length > 256 << 10) return null;
    const list = normalizeModels(JSON.parse(text));
    return list.length ? list : null;
  } catch { return null; }
}

/** 已缓存的那家清单（不发请求）；没拉过就是目录里写的（配了内嵌清单就用它，冷启动也拿得到窗口） */
export function cachedModels(p = PROVIDER) {
  const list = cacheOf(p)?.list;
  if (list) return withWindows(list, p);
  if (isLoginMode(p)) return withWindows(p.fallbackModels?.length ? p.fallbackModels : LOGIN_MODELS, p);
  const inline = inlineModels(p.modelsUrl);
  return withWindows(withConfigured(inline ? mergeKnown(inline, p.fallbackModels, true) : p.fallbackModels || [], p), p);
}
/** 这家的清单拉过没有（过期的也算）：拉过就不必让这一轮干等网络 */
export function modelsCached(p = PROVIDER) {
  const entry = cacheOf(p);
  if (!entry) return false;
  // 兜底目录可读，不代表已经知道目录外型号的能力。首轮仍给真实清单一次机会。
  const { model } = modelScope(p);
  return !model || entry.ids.has(model);
}

/** 厂商的 /models 多是 OpenAI 形状：不报窗口，还混着向量、语音、画图模型。
 *  自动发现去掉明显不能对话的；用户显式内嵌的清单不凭名字过滤。窗口按同名补，不知道就留 0。 */
function mergeKnown(list, known, configured = false) {
  const byId = new Map((known || []).filter((m) => m && typeof m.id === "string").map((m) => [m.id, m]));
  return list
    .filter((m) => m && typeof m.id === "string" && (configured || !/embed|rerank|tts|asr|whisper|speech|audio|wanx|cogview|cogvideo|image-|moderation/i.test(m.id)))
    .map((m) => {
      const k = byId.get(m.id);
      if (!k) return m;
      return { ...m, name: m.name && m.name !== m.id ? m.name : (k.name || m.id),
        context_window: m.context_window || k.context_window || 0,
        max_output_tokens: m.max_output_tokens || k.max_output_tokens || 0,
        effort: m.effort || k.effort || null };
    });
}

/** claude 的 --effort 档位比 DeepSeek 多，收敛到该模型真正支持的档位。
 *  没设过（want 为空）就保持不设 —— 由模型自己决定，别替用户做主。 */
export function normEffort(model, want, p = PROVIDER) {
  if (!want) return null;
  const ok = effortLevelsOf(model, p);
  if (ok.includes(want)) return want;
  return (model && model.effort && model.effort.default_level) || null;
}

/** 压缩线 = min(设置的自动压缩窗口, 已证实的模型窗口)；未知窗口不套用 200k。 */
/** 第三方型号没设压缩线时网关给的默认线（11-07 群友：deepseek-flash 涨到 1M 也不压缩）。
 *  网关原先对第三方带着 CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT（已去掉，见 claudeEnv），claude 这时不按阈值压，
 *  只等接口报「prompt is too long」；DeepSeek 报的是「maximum context length」，claude 认不出，于是一路涨到撞窗口，
 *  撞上之后连手动 /compact 都发不出去（全文 + 32k 输出超窗口）。所以窗口已知时总给一条线：
 *  窗口的八成，且至少给总结请求留 40k；claude 只认 100k–1M（大了按 1M、2.1.311 实测），够不着 100k 的窗口不给。
 *  原生厂商（claude 认得模型）和端侧小模型不给，见 claudeEnv */
export function defaultCompactLine(win, p) {
  if (!p || p.nativeModels || p.local || !(win > 0)) return null;
  const n = Math.floor(Math.min(win * 0.8, win - 40000, 1000000) / 1000) * 1000;
  return n >= 100000 ? n : null;
}
// 压缩线只知道用户设置和真实模型窗口；窗口未知时保留用户设置，不能伪造 200k 再参与计算。
export function compactLineOf(set, win, p) {
  if (!set) return null;
  return win > 0 ? Math.min(set, win) : set;
}
