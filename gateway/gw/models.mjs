import fs from "node:fs";
import path from "node:path";
import { CFG, PATHS, log } from "./config.mjs";
import { isObj, loadState, saveState } from "./statefile.mjs";
import { SETTINGS } from "./settings-store.mjs";
import { PROVIDER, fetchKeyed, keyOf, modelsUrlOk, providerBrief, providerById } from "./providers.mjs";
import { NEXT, fetchJsonCapped, sendJson } from "./http.mjs";
import { localModels } from "./local.mjs";
import { effectiveModel } from "./sessmodel.mjs";
import { effectiveAutoCompact } from "./stream.mjs";
import { runAgy } from "./agy.mjs";

export let MODELS = null, MODELS_AT = 0, MODELS_FOR = null;
const CACHE = new Map();
const SIGS = new WeakMap();
function sigOf(p) {
  if (!p || typeof p !== "object") return "";
  let s = SIGS.get(p);
  if (s === undefined) {
    s = JSON.stringify([p.id, p.baseUrl, p.modelsUrl, p.modelsAuth, p.protocol, p.defaultModel, p.fastModel, p.contextWindow, p.fallbackModels, p.extraModels, String(keyOf(p) || "").slice(-6)]);
    SIGS.set(p, s);
  }
  return s;
}

export const LOGIN_MODELS = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon", context_window: 1048576, effort: { default_level: "high", supported_levels: ["low", "medium", "high", "xhigh"] } },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", context_window: 1048576, effort: { default_level: "high", supported_levels: ["low", "medium", "high"] } },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", context_window: 1048576, effort: { default_level: "high", supported_levels: ["low", "medium", "high", "xhigh"] } },
  { id: "gemini-4-argon", name: "Gemini 4 Argon", context_window: 1048576, effort: { default_level: "high", supported_levels: ["low", "medium", "high"] } },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", context_window: 1048576 },
  { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", context_window: 1048576 },
  { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", context_window: 1048576, effort: { default_level: "high", supported_levels: ["low", "medium", "high"] } },
  { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro", context_window: 1048576, effort: { default_level: "low", supported_levels: ["low", "high"] } },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5 (via Antigravity)", context_window: 1000000, effort: { default_level: "medium", supported_levels: ["low", "medium", "high"] } },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5 (via Antigravity)", context_window: 1000000, effort: { default_level: "medium", supported_levels: ["low", "medium", "high"] } },
];

const PRESET_GEMINI_FALLBACK = LOGIN_MODELS.filter((m) => m.id.startsWith("gemini-"));
export const AGY_EFFORT = ["low", "medium", "high", "xhigh", "max"];
export const ALIAS_SEEN = {};

/** 将不同厂商 /models（OpenAI/Anthropic `data` 或 Gemini `models`）归一成统一形状 */
export function normalizeModels(j) {
  const raw = Array.isArray(j && j.data) ? j.data
    : Array.isArray(j && j.models) ? j.models : [];
  const LV = ["low", "medium", "high", "xhigh", "max"];
  return raw
    .filter((m) => m && (m.id || (m.name && (!Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes("generateContent")))))
    .map((m) => {
      const caps = m.capabilities || {};
      let effort = m.effort && typeof m.effort === "object" && Array.isArray(m.effort.supported_levels)
        ? { supported_levels: m.effort.supported_levels.filter((x) => LV.includes(x)), default_level: LV.includes(m.effort.default_level) ? m.effort.default_level : null }
        : null;
      if (!effort && caps.effort && typeof caps.effort === "object") {
        const lv = LV.filter((k) => caps.effort[k] && caps.effort[k].supported);
        if (lv.length) effort = { supported_levels: lv, default_level: "high" };
      }
      let mods = Array.isArray(m.input_modalities)
        ? m.input_modalities.filter((x) => ["text", "image", "audio", "video", "pdf", "document", "file"].includes(x))
        : null;
      if (!mods || !mods.length) {
        const img = caps.image_input && caps.image_input.supported;
        mods = img ? ["text", "image"] : ["text"];
      }
      const rawId = m.id ? String(m.id) : String(m.name).replace(/^models\//, "");
      const rawName = m.displayName || m.name || m.display_name || rawId;
      return {
        id: rawId.slice(0, 200),
        name: String(rawName).slice(0, 200),
        context_window: Number(m.context_window || m.contextWindow || m.max_input_tokens || m.inputTokenLimit) || 0,
        max_output_tokens: Number(m.max_output_tokens || m.maxOutputTokens || m.max_tokens || m.outputTokenLimit) || 0,
        input_modalities: mods,
        effort,
      };
    });
}

let LOGGED_IN = null;
export function noteLoggedIn(v) { LOGGED_IN = v == null ? null : !!v; }
const hasAgyCreds = () =>
  fs.existsSync(path.join(CFG.home, ".gemini", "oauth_creds.json")) ||
  fs.existsSync(path.join(CFG.home, ".gemini", "antigravity-cli", "oauth_creds.json")) ||
  fs.existsSync(path.join(CFG.home, ".config", "antigravity", "oauth_creds.json"));
const loginReady = () => (LOGGED_IN != null ? LOGGED_IN : hasAgyCreds());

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
export function hasCredentials(p = PROVIDER) {
  if (!p) return false;
  if (p.local) return localReady();
  if (p.login) return loginReady();
  return !!keyOf(p);
}

export function effortLevelsOf(model, p = PROVIDER) {
  const lv = model && model.effort && model.effort.supported_levels;
  return Array.isArray(lv) ? lv : (p && p.nativeModels ? AGY_EFFORT : ["low", "high", "max"]);
}

export function normEffort(model, want, p = PROVIDER) {
  if (!want) return null;
  const ok = effortLevelsOf(model, p);
  if (ok.includes(want)) return want;
  if (want === "max" && ok.includes("xhigh")) return "xhigh";
  return (model && model.effort && model.effort.default_level) || null;
}

const windowsShape = (j) => {
  if (!isObj(j)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(j)) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      out[k] = { context_window: v, max_output_tokens: 0 };
      continue;
    }
    if (!isObj(v)) continue;
    const cw = Number(v.context_window);
    if (!Number.isFinite(cw) || cw <= 0) continue;
    out[k] = { context_window: cw, max_output_tokens: Number(v.max_output_tokens) || 0 };
  }
  return out;
};
const WIN_DB = loadState(PATHS.modelsCache, { shape: windowsShape, fallback: () => ({}) });
const WIN_DATA = WIN_DB.data;

export function learnWindow(idOrResult, winOrProvider) {
  let changed = false;
  if (typeof idOrResult === "string") {
    const win = Number(winOrProvider);
    if (!idOrResult || !Number.isFinite(win) || win <= 0) return;
    if (!WIN_DATA[idOrResult] || WIN_DATA[idOrResult].context_window !== win) {
      WIN_DATA[idOrResult] = { context_window: win, max_output_tokens: WIN_DATA[idOrResult]?.max_output_tokens || 0 };
      changed = true;
    }
  } else if (idOrResult && typeof idOrResult === "object") {
    const p = winOrProvider || PROVIDER;
    if (!p || !p.nativeModels) return;
    for (const [id, u] of Object.entries(idOrResult.modelUsage || {})) {
      const w = { context_window: Number(u && u.contextWindow) || 0, max_output_tokens: Number(u && u.maxOutputTokens) || 0 };
      if (!w.context_window) continue;
      for (const k of [id, ...Object.keys(ALIAS_SEEN).filter((a) => ALIAS_SEEN[a] === id)]) {
        if (JSON.stringify(WIN_DATA[k]) !== JSON.stringify(w)) { WIN_DATA[k] = w; changed = true; }
      }
    }
  }
  if (changed) saveState(PATHS.modelsCache, WIN_DATA, { pretty: false });
}

export function withWindows(list) {
  return (list || []).map((m) => {
    const w = WIN_DATA[m.id];
    const cw = typeof w === "number" ? w : Number(w && w.context_window) || 0;
    const mo = typeof w === "object" && w ? Number(w.max_output_tokens) || 0 : 0;
    return cw > 0 && !m.context_window ? { ...m, context_window: cw, ...(mo && !m.max_output_tokens ? { max_output_tokens: mo } : {}) } : m;
  });
}

// ── models.dev 目录补全 ──
const CATALOG_URL = "https://models.dev/api.json";
const CATALOG_TTL = 12 * 3600e3, CATALOG_BACKOFF = 30 * 60e3;
let CAT = null, CAT_AT = 0, CAT_TRY = null, CAT_FAIL_AT = 0;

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
      const j = await fetchJsonCapped(r, 32 << 20);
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

export function catalogKeys(p) {
  const keys = [];
  if (p && p.catalog) keys.push(String(p.catalog));
  let host = "";
  try { host = new URL((p && p.baseUrl) || "").hostname; } catch {}
  const name = (host.split(".")[0] || "").replace(/^api$/, host.split(".")[1] || "");
  if (name) keys.push(name + "-go", name);
  return keys;
}

export function applyCatalog(list, cat, keys) {
  if (!cat || !list.some((m) => !m.context_window)) return list;
  const maps = (keys || []).map((k) => cat.byProv.get(k)).filter(Boolean);
  return list.map((m) => {
    if (m.context_window) return m;
    let lim = null;
    for (const mp of maps) { lim = mp.get(m.id); if (lim) break; }
    if (!lim) lim = cat.byId.get(m.id);
    if (!lim) return m;
    return { ...m, context_window: lim.context_window, max_output_tokens: m.max_output_tokens || lim.max_output_tokens };
  });
}

const okWindow = (n) => Number.isInteger(n) && n >= 1024 && n <= 16777216;
export const MODEL_ID_RE = /^[^\s,\p{Cc}\p{Cf}]{1,128}$/u;

export function extraModelsOf(p) {
  const seen = new Set(), out = [];
  for (const e of Array.isArray(p && p.extraModels) ? p.extraModels : []) {
    const id = e && typeof e.id === "string" ? e.id.trim() : "";
    if (!MODEL_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, contextWindow: okWindow(Number(e.contextWindow)) ? Number(e.contextWindow) : 0 });
    if (out.length >= 64) break;
  }
  return out;
}

export function withConfigured(list, p) {
  if (!p || !p.custom || p.local || p.login) return list;
  const n = Number(p.contextWindow), cw = okWindow(n) ? n : 0;
  const ids = [...new Set([p.defaultModel, p.fastModel].filter((x) => typeof x === "string" && x))];
  const one = (id, w) => ({ id, context_window: w, max_output_tokens: 0, input_modalities: ["text"], effort: null, configured: true });
  const out = !list.length ? ids.map((id) => one(id, cw))
    : cw ? list.map((m) => (ids.includes(m.id) && !m.context_window ? { ...m, context_window: cw, configured: true } : m)) : list;
  const more = extraModelsOf(p).filter((e) => !out.some((m) => m.id === e.id));
  return more.length ? [...out, ...more.map((e) => one(e.id, e.contextWindow || cw))] : out;
}

function withCatalog(list, p) {
  if (!list.some((m) => !m.context_window && !m.configured)) return list;
  if (!CAT || Date.now() - CAT_AT >= CATALOG_TTL) loadCatalog().then((c) => { if (c) expireModelCache(); });
  if (!CAT) return list;
  const done = applyCatalog(list.map((m) => m.configured ? { ...m, context_window: m.context_window || -1 } : m), CAT, catalogKeys(p));
  return done.map((m) => m.context_window === -1 ? { ...m, context_window: 0 } : m);
}

let CACHE_GEN = 0, REQ_SEQ = 0;
const MODELS_INFLIGHT = new Map();
export function dropModelCache() { CACHE_GEN++; MODELS = null; MODELS_AT = 0; MODELS_FOR = null; CACHE.clear(); MODELS_INFLIGHT.clear(); }
export function expireModelCache() { CACHE_GEN++; MODELS_AT = 0; for (const c of CACHE.values()) c.at = 0; MODELS_INFLIGHT.clear(); }

/** 将 `agy models` 输出的 `-low/-medium/-high/-xhigh` 变体折叠成基础模型 + supported_levels */
export function parseAgyModelsText(raw) {
  const map = new Map();
  for (const line of String(raw || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || /^fetching /i.test(t) || !t.includes("\t")) continue;
    const [fullId, disp] = t.split("\t").map((s) => s.trim());
    if (!fullId || /\s/.test(fullId)) continue;
    const m = /^(.+)-(low|medium|high|xhigh)$/.exec(fullId);
    const baseId = m ? m[1] : fullId;
    const level = m ? m[2] : null;
    const cleanName = disp ? disp.replace(/\s*\((Low|Medium|High|XHigh|Extra)\)\s*$/i, "").trim() : baseId;
    let entry = map.get(baseId);
    if (!entry) {
      entry = {
        id: baseId,
        name: cleanName || baseId,
        context_window: 1048576,
        ...(level ? { effort: { default_level: "high", supported_levels: [] } } : {}),
      };
      map.set(baseId, entry);
    }
    if (level && entry.effort && !entry.effort.supported_levels.includes(level)) {
      entry.effort.supported_levels.push(level);
      if (level === "high" || entry.effort.supported_levels.length === 1) entry.effort.default_level = level;
    }
  }
  return [...map.values()];
}

export async function fetchModels(force, p = PROVIDER, { guess = false } = {}) {
  const gen = CACHE_GEN, list = await fetchModelsOf(p, force, guess);
  if (gen === CACHE_GEN && p && p.id === PROVIDER.id) {
    const c = CACHE.get(p.id);
    MODELS = c && c.sig === sigOf(p) ? c.list : list;
    MODELS_AT = Date.now();
    MODELS_FOR = sigOf(p);
  }
  return list;
}

async function fetchModelsOf(p, force, guess) {
  if (!p) return [];
  const sig = sigOf(p), c0 = CACHE.get(p.id), c = c0 && c0.sig === sig ? c0 : null, gen = CACHE_GEN, seq = ++REQ_SEQ;
  const keep = (list, ttl = true) => {
    const cur = CACHE.get(p.id);
    if (gen === CACHE_GEN && !(cur && cur.sig === sig && cur.seq > seq)) CACHE.set(p.id, { list, at: ttl ? Date.now() : 0, sig, seq });
    return list;
  };
  if (!force && c && c.at && Date.now() - c.at < 600000) return c.list;
  if (p.local) return keep(localModels(), false);
  if (isLoginMode(p) || p.login) {
    let list = null;
    try {
      const r = await runAgy(["models"], { timeoutMs: 12000, provider: p });
      const parsed = parseAgyModelsText(r.out || r.err);
      if (parsed.length) list = parsed;
    } catch {}
    return keep((list && list.length) ? list : (p.fallbackModels && p.fallbackModels.length ? p.fallbackModels : LOGIN_MODELS));
  }
  const fkey = `${p.id}|${sig}|${guess ? 1 : 0}|${gen}`;
  if (!force && MODELS_INFLIGHT.has(fkey)) return MODELS_INFLIGHT.get(fkey);
  const run = (async () => {
    const inline = inlineModels(p.modelsUrl);
    if (inline) {
      const list = withCatalog(withConfigured(mergeKnown(inline, p.fallbackModels, true), p), p);
      if (list.length) return keep(list);
    }
    const key = keyOf(p);
    const pull = async (url) => {
      try {
        const headers = {};
        if (key) {
          if (p.modelsAuth === "x-api-key") {
            headers["x-api-key"] = key;
            headers["anthropic-version"] = "2023-06-01";
          } else if (p.modelsAuth !== "none") {
            if (p.authMethod === "gemini-api-key" && /\/v1beta\b/i.test(url)) headers["x-goog-api-key"] = key;
            else headers.Authorization = `Bearer ${key}`;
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
    if (p.modelsUrl && (key || p.modelsAuth === "none") && modelsUrlOk(p)) {
      const list = await pull(p.modelsUrl);
      if (list) return keep(list);
    } else if (!p.modelsUrl && p.custom && key && (guess || GUESSED.has(sig))) {
      const hit = GUESSED.get(sig);
      for (const url of hit ? [hit] : guessModelsUrls(p.baseUrl)) {
        if (!modelsUrlOk({ baseUrl: p.baseUrl, modelsUrl: url })) continue;
        const list = await pull(url);
        if (list) { GUESSED.set(sig, url); return keep(list); }
      }
      if (hit) GUESSED.delete(sig);
    }
    const skipped = !p.modelsUrl && p.custom && key && !guess && !GUESSED.has(sig);
    return keep(c && c.list ? c.list
      : withConfigured((p.fallbackModels || []).map((m) => ({ context_window: 0, max_output_tokens: 0, input_modalities: ["text"], effort: null, ...m })), p), !skipped);
  })().finally(() => { if (MODELS_INFLIGHT.get(fkey) === run) MODELS_INFLIGHT.delete(fkey); });
  if (!force) MODELS_INFLIGHT.set(fkey, run);
  return run;
}

const GUESSED = new Map();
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

function cacheOf(p) { const c = CACHE.get(p.id); return c && c.sig === sigOf(p) ? c : null; }

export function cachedModels(p = PROVIDER) {
  const c = cacheOf(p);
  const list = (c && c.list) || (MODELS_FOR === sigOf(p) && MODELS);
  if (list) return withWindows(list);
  const inline = inlineModels(p.modelsUrl);
  if (inline) return withWindows(withConfigured(mergeKnown(inline, p.fallbackModels, true), p));
  if (Array.isArray(p.models) && p.models.length) return withWindows(withConfigured(p.models, p));
  const base = p.fallbackModels || (p.login ? LOGIN_MODELS : p.custom ? [] : PRESET_GEMINI_FALLBACK);
  return withWindows(withConfigured(base, p));
}

export function modelsCached(p = PROVIDER) {
  const c = cacheOf(p);
  return !!((c && c.list) || (MODELS_FOR === sigOf(p) && MODELS));
}

export function currentModelInfo(id = SETTINGS.model, p = PROVIDER) {
  const list = cachedModels(p);
  const want = id || (p && p.defaultModel);
  return (want ? list.find((m) => m.id === want) : list[0]) || {};
}

function mergeKnown(list, known, configured = false) {
  const byId = new Map((known || []).filter((m) => m && typeof m.id === "string").map((m) => [m.id, m]));
  return list
    .filter((m) => m && typeof m.id === "string" && (configured || !/embed|rerank|tts|asr|whisper|speech|audio|wanx|cogview|cogvideo|image-|moderation/i.test(m.id)))
    .map((m) => {
      const k = byId.get(m.id);
      if (!k) return m;
      return {
        ...m,
        name: m.name && m.name !== m.id ? m.name : (k.name || m.id),
        context_window: m.context_window || k.context_window || 0,
        max_output_tokens: m.max_output_tokens || k.max_output_tokens || 0,
        effort: m.effort || k.effort || null,
      };
    });
}

export function defaultCompactLine(win, p) {
  if (!p || p.nativeModels || p.local || !(win > 0)) return null;
  const n = Math.floor(Math.min(win * 0.8, win - 40000, 1000000) / 1000) * 1000;
  return n >= 100000 ? n : null;
}

export function compactLineOf(set, win, p) {
  if (!set) return null;
  const w = win > 0 ? win : (p && !p.nativeModels && !p.local ? 200000 : 0);
  return w ? Math.min(set, w) : set;
}

export async function routeModels(req, res, u, p) {
  if (req.method === "GET" && p === "/api/models") {
    const sid = u.searchParams.get("sid") || "", q = (k) => (u.searchParams.has(k) ? u.searchParams.get(k) : null);
    const now = effectiveModel(sid, q("project"), { provider: q("provider"), model: q("model"), effort: q("effort") });
    const pp = providerById(now.provider) || PROVIDER;
    const bp = (u.searchParams.get("browse") && providerById(u.searchParams.get("browse"))) || pp;
    const ms = withWindows(await fetchModels(u.searchParams.get("refresh") === "1", bp, { guess: true }));
    const own = withWindows(bp === pp ? ms : cachedModels(pp));
    const want = now.model || pp.defaultModel;
    const cur = (want ? own.find((m) => m.id === want) : own[0]) || {};
    return sendJson(res, 200, {
      models: ms,
      current: now.model || null,
      provider: pp.id,
      listProvider: bp.id,
      globalProvider: PROVIDER.id,
      providers: providerList(),
      nativeModels: !!bp.nativeModels,
      defaultModel: bp.defaultModel || null,
      effort: now.effortRun || null,
      effortLevels: effortLevelsOf(cur, pp),
      effortDefault: (cur.effort && cur.effort.default_level) || (pp.nativeModels ? null : "high"),
      contextWindow: Number(cur.context_window) || 0,
      maxOutputTokens: Number(cur.max_output_tokens) || 0,
      autoCompactWindow: effectiveAutoCompact(),
      compactLine: compactLineOf(effectiveAutoCompact(), Number(cur.context_window) || 0, pp) ?? defaultCompactLine(Number(cur.context_window) || 0, pp),
      compactDefault: effectiveAutoCompact() ? null : defaultCompactLine(Number(cur.context_window) || 0, pp),
    });
  }
  return NEXT;
}
