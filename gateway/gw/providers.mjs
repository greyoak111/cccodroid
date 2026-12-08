import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { CFG, PATHS, PREFIX, log, tz } from "./config.mjs";
import { SETTINGS, saveSettings } from "./settings-store.mjs";
import { RUNS } from "./runs.mjs";
import { isObj, loadState, saveState, stateUnread } from "./statefile.mjs";
import { NEXT, fetchText, readJsonObj, sendJson } from "./http.mjs";
import { MODEL_ID_RE, dropModelCache, extraModelsOf, normalizeModels } from "./models.mjs";
import { clearKeyCache } from "./agy.mjs";
import { readSmallFile } from "./saferead.mjs";
import { onShutdown } from "./crashguard.mjs";

const PROVIDERS_FILE = PATHS.providers;
export const SEED_FILE = PATHS.seed;
export const LLAMA_KEY_FILE = path.join(CFG.home, ".cache", "llama-api-key");
export const LLAMA_PORT = Number(process.env.CCAPP_LLAMA_PORT) || 8811;
export const LLAMA_KEY = !PREFIX ? "local" : (() => {
  try {
    const k = fs.readFileSync(LLAMA_KEY_FILE, "utf8").trim();
    if (/^[0-9a-f]{48}$/.test(k)) return k;
  } catch {}
  const k = crypto.randomBytes(24).toString("hex");
  try { fs.mkdirSync(path.dirname(LLAMA_KEY_FILE), { recursive: true }); fs.writeFileSync(LLAMA_KEY_FILE, k + "\n", { mode: 0o600 }); } catch {}
  return k;
})();

const bare = (o = {}) => Object.assign(Object.create(null), o);

export const PRESETS = {
  antigravity: {
    label: "Google Antigravity 账户",
    labelEn: "Google Antigravity",
    group: "official",
    login: true,
    authMethod: "oauth-personal",
    nativeModels: true,
    baseUrl: "https://daily-cloudcode-pa.googleapis.com",
    defaultModel: "gemini-4-neon",
    fastModel: "gemini-3.8-flash",
    effort: "high",
    hint: "使用 Google 账号 OAuth 登录 Antigravity，直接调用 Gemini 4 与合作模型并支持 5 小时/周配额显示。",
    hintEn: "Sign in with Google for Antigravity, unlocking Gemini 4 & partner models with live 5h/weekly quota tracking.",
  },
  antigravity_enterprise: {
    label: "Gemini Enterprise（企业账户）",
    labelEn: "Gemini Enterprise",
    group: "official",
    login: true,
    authMethod: "oauth-business",
    nativeModels: true,
    baseUrl: "https://daily-cloudcode-pa.googleapis.com",
    defaultModel: "gemini-4-neon",
    fastModel: "gemini-3.8-flash",
    effort: "high",
    hint: "使用 Gemini Enterprise 工作区账户登录。",
    hintEn: "Sign in with your Gemini Enterprise work account.",
  },
  gemini: {
    label: "Gemini Developer API（密钥）",
    labelEn: "Gemini Developer API (Key)",
    group: "official",
    login: false,
    authMethod: "gemini-api-key",
    nativeModels: false,
    baseUrl: "https://generativelanguage.googleapis.com",
    modelsUrl: "https://generativelanguage.googleapis.com/v1beta/models",
    keyUrl: "https://aistudio.google.com/apikey",
    defaultModel: "gemini-4-neon",
    fastModel: "gemini-3.8-flash",
    effort: "high",
    hint: "使用 Gemini API Key（AI Studio），支持自定义网关/中转地址（GOOGLE_GEMINI_BASE_URL）。",
    hintEn: "Use a Gemini API Key from Google AI Studio, with optional custom base URL (GOOGLE_GEMINI_BASE_URL).",
    fallbackModels: [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", context_window: 1048576 },
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon", context_window: 1048576 },
      { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", context_window: 1048576 },
      { id: "gemini-4-argon", name: "Gemini 4 Argon", context_window: 1048576 },
      { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", context_window: 1048576 },
      { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro", context_window: 1048576 },
    ],
  },
  vertex: {
    label: "Vertex AI / GCP（ADC）",
    labelEn: "Vertex AI / Agent Platform (ADC)",
    group: "third",
    login: true,
    authMethod: "agent-platform",
    nativeModels: true,
    baseUrl: "https://aiplatform.googleapis.com",
    defaultModel: "gemini-4-neon",
    fastModel: "gemini-3.8-flash",
    extraEnv: { AGY_ADC_AUTH: "1" },
    hint: "使用 GCP Application Default Credentials 认证。",
    hintEn: "Use Google Cloud Application Default Credentials (AGY_ADC_AUTH=1).",
  },
  local: {
    label: "端侧模型（llama.cpp）",
    labelEn: "On-device (llama.cpp)",
    group: "local",
    local: true,
    login: false,
    baseUrl: `http://127.0.0.1:${LLAMA_PORT}`,
    defaultModel: "local",
    hint: "在手机本地通过 llama-server 运行 GGUF 模型。",
    hintEn: "Run local GGUF models directly on-device via llama-server.",
  },
};

export const BUILTIN_PROVIDER = { id: "antigravity", ...PRESETS.antigravity, explicit: false };

const LEGACY_KEYS = new Map();
function readLegacyKeys() {
  if (LEGACY_KEYS.size) return;
  try {
    const s = JSON.parse(fs.readFileSync(SEED_FILE, "utf8"));
    if (s && s.geminiApiKey) LEGACY_KEYS.set("gemini", String(s.geminiApiKey));
  } catch {}
  try {
    const c = JSON.parse(fs.readFileSync(PATHS.config, "utf8"));
    if (c && c.apiKey && c.provider) LEGACY_KEYS.set(String(c.provider), String(c.apiKey));
  } catch {}
}

export function loadApiKey(p = PROVIDER) {
  if (!p || p.login || p.local || p.endpointLost) return null;
  if (p.apiKey) return String(p.apiKey).trim() || null;
  if (p.explicit) return null;
  if (p.id === "gemini" && process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim() || null;
  readLegacyKeys();
  return LEGACY_KEYS.get(p.id) || null;
}

export function keyOf(p = PROVIDER) {
  if (!p || p === PROVIDER) return API_KEY;
  return loadApiKey(p);
}

export function endpointOf(p = PROVIDER) {
  if (!p) return null;
  if (Array.isArray(p.endpoints) && p.endpoints.length) {
    const ep = p.endpoints.find((e) => e && e.id === p.endpoint) || p.endpoints[0];
    if (ep && ep.baseUrl) return ep.baseUrl;
  }
  return p.baseUrl || null;
}

export function normalizeBaseUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const u = new URL(s.startsWith("http") ? s : `https://${s}`);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("invalid protocol");
  return u.origin + u.pathname.replace(/\/+$/, "");
}

const loopHost = (h) => h === "localhost" || h === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(h);
export function plainRemote(u) {
  try { const x = new URL(u); return x.protocol === "http:" && !loopHost(x.hostname.toLowerCase().replace(/\.$/, "")); } catch { return false; }
}

/** modelsUrl 必须与 baseUrl 同主机同端口，且为 https（或本机回环 http），防止导入配置跨站外泄 Key */
export function modelsUrlOk(p) {
  try {
    const m = new URL(p.modelsUrl), b = new URL(p.baseUrl);
    if (m.username || m.password) return false;
    const mh = m.hostname.toLowerCase().replace(/\.$/, "");
    const bh = b.hostname.toLowerCase().replace(/\.$/, "");
    if (mh !== bh || m.port !== b.port) return false;
    return m.protocol === "https:" || (loopHost(mh) && m.protocol === "http:");
  } catch { return false; }
}

export async function fetchKeyed(url, opts = {}) {
  let u = new URL(url);
  for (let i = 0; i < 4; i++) {
    const r = await fetch(u, { ...opts, redirect: "manual" });
    if (r.status < 300 || r.status >= 400 || r.status === 304) return r;
    const loc = r.headers.get("location");
    if (!loc) return r;
    const next = new URL(loc, u);
    if (next.origin !== u.origin) throw new Error("cross-origin redirect blocked");
    if (r.status !== 307 && r.status !== 308 && opts.method && opts.method !== "GET" && opts.method !== "HEAD") return r;
    u = next;
  }
  throw new Error("too many redirects");
}

export function composeProvider(id, userEntry = {}) {
  const pre = PRESETS[id];
  const u = isObj(userEntry) ? userEntry : {};
  const merged = {
    ...(pre || {}),
    ...u,
    id,
    custom: !pre,
    ...(!pre ? { local: false, login: false, nativeModels: false } : {}),
  };
  for (const k of ["defaultModel", "fastModel", "endpoint", "label"]) {
    if (merged[k] !== undefined && typeof merged[k] !== "string") {
      if (pre && typeof pre[k] === "string") merged[k] = pre[k];
      else delete merged[k];
    }
  }
  if (!merged.group) merged.group = pre ? pre.group : (merged.local ? "local" : "custom");
  if (!merged.authMethod) merged.authMethod = pre ? pre.authMethod : "gemini-api-key";
  if (!merged.label) merged.label = id;
  if (!merged.baseUrl && pre?.baseUrl) merged.baseUrl = pre.baseUrl;
  const rawEps = merged.endpoints;
  if (Array.isArray(rawEps)) {
    merged.endpoints = rawEps.filter((e) => e && typeof e === "object" && typeof e.id === "string" && e.id);
    if (merged.endpoints.length && u.endpoint) {
      const hit = merged.endpoints.find((e) => e.id === u.endpoint);
      if (!hit) {
        merged.endpointLost = String(u.endpoint);
        merged.apiKey = "";
      } else {
        if (hit.baseUrl) merged.baseUrl = hit.baseUrl;
        if (hit.modelsUrl) merged.modelsUrl = hit.modelsUrl;
      }
    }
  } else {
    merged.endpoints = [];
  }
  if (pre && u.baseUrl && !u.modelsUrl && merged.baseUrl && !merged.local) {
    const b = merged.baseUrl.replace(/\/+$/, "");
    if (merged.protocol === "openai" || (!pre && !/generativelanguage\.googleapis\.com/i.test(b))) {
      merged.modelsUrl = /\/v1$/.test(b) ? `${b}/models` : `${b}/v1/models`;
    } else {
      merged.modelsUrl = /\/v1(?:beta|alpha)?$/.test(b) ? `${b}/models` : `${b}/v1beta/models`;
    }
  }
  return merged;
}

function provShape(j) {
  if (!isObj(j)) return undefined;
  const providers = bare({});
  if (isObj(j.providers)) for (const [k, v] of Object.entries(j.providers)) if (isObj(v)) providers[k] = v;
  return {
    ...j,
    active: typeof j.active === "string" && j.active ? j.active : "antigravity",
    providers,
    bills: isObj(j.bills) ? j.bills : {},
  };
}

const provHash = (s) => crypto.createHash("sha256").update(s).digest("hex");
let PROV_DISK_H = null;
export let PROVIDERS_RAW = { active: "antigravity", providers: bare({}), bills: {} };

function loadProviders() {
  const r = loadState(PROVIDERS_FILE, { shape: provShape, fallback: () => null, max: 4 << 20 });
  if (r.data) {
    PROVIDERS_RAW = r.data;
    const raw = readSmallFile(PROVIDERS_FILE, 4 << 20);
    PROV_DISK_H = raw == null ? null : provHash(raw);
  } else if (r.bad) {
    PROV_DISK_H = null;
  }
  if (!PROVIDERS_RAW.active || ["claudeai", "console", "anthropic", "deepseek", "zhipu", "qwen", "kimi", "minimax", "ark", "mimo", "stepfun"].includes(PROVIDERS_RAW.active)) {
    if (!PROVIDERS_RAW.providers?.[PROVIDERS_RAW.active]) PROVIDERS_RAW.active = "antigravity";
  }
  const providers = bare({});
  for (const id of Object.keys(PRESETS)) providers[id] = composeProvider(id, PROVIDERS_RAW.providers?.[id]);
  for (const [id, v] of Object.entries(PROVIDERS_RAW.providers || {})) {
    if (!PRESETS[id] && isObj(v) && v.baseUrl) providers[id] = composeProvider(id, v);
  }
  const active = providers[PROVIDERS_RAW.active] ? PROVIDERS_RAW.active : "antigravity";
  return { active, providers };
}

function saveProvidersRaw() {
  if (stateUnread(PROVIDERS_FILE)) throw new Error("providers file unreadable on load; refusing to overwrite");
  fs.mkdirSync(path.dirname(PROVIDERS_FILE), { recursive: true });
  const temp = PROVIDERS_FILE + "." + crypto.randomBytes(12).toString("hex") + ".tmp";
  let fd, created = false;
  try {
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    created = true;
    const out = JSON.stringify(PROVIDERS_RAW, null, 2);
    fs.writeFileSync(fd, out);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temp, PROVIDERS_FILE);
    PROV_DISK_H = provHash(out);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (created) { try { fs.unlinkSync(temp); } catch {} }
  }
  PROVIDERS_CFG = loadProviders();
}

export function providersDiskCheck() {
  if (PROV_DISK_H == null) return false;
  const raw = readSmallFile(PROVIDERS_FILE, 4 << 20);
  if (raw != null && provHash(raw) === PROV_DISK_H) return false;
  try { saveProvidersRaw(); return true; } catch (e) { log(`[厂商配置] 写回失败：${e.message}`); return false; }
}

export let PROVIDERS_CFG = loadProviders();
export let PROVIDER = BUILTIN_PROVIDER;
export let API_KEY = "";

export const providersDiskMatches = (disk) => isDeepStrictEqual(disk, { ...PROVIDERS_RAW, providers: { ...PROVIDERS_RAW.providers } });

export function providerById(id) {
  if (!id || typeof id !== "string") return null;
  if (!Object.hasOwn(PROVIDERS_CFG.providers, id)) return null;
  const v = PROVIDERS_CFG.providers[id];
  return v ? { ...v, id, explicit: !!Object.hasOwn(PROVIDERS_RAW.providers, id) || id !== BUILTIN_PROVIDER.id } : null;
}

export function providerBrief() {
  const ids = PROVIDERS_CFG ? Object.keys(PROVIDERS_CFG.providers) : [BUILTIN_PROVIDER.id];
  if (!ids.includes(PROVIDER.id)) ids.unshift(PROVIDER.id);
  return ids.map((id) => {
    const p = PROVIDERS_CFG?.providers?.[id] || BUILTIN_PROVIDER;
    const key = keyOf(p);
    return {
      id,
      label: p.label || id,
      labelEn: p.labelEn || "",
      group: p.group || "custom",
      custom: !!p.custom,
      login: !!p.login,
      local: !!p.local,
      nativeModels: !!p.nativeModels,
      keyMode: p.local ? "local" : p.login ? "login" : key ? "key" : "none",
      usable: !!(p.local || p.login || key),
      hasKey: !!key,
      defaultModel: p.defaultModel || "",
      fastModel: p.fastModel || "",
    };
  });
}

function resolveProvider() {
  const want = SETTINGS.provider;
  if (want && Object.hasOwn(PROVIDERS_CFG.providers, want)) return providerById(want);
  const a = PROVIDERS_CFG.active;
  if (a && Object.hasOwn(PROVIDERS_CFG.providers, a)) return providerById(a);
  return BUILTIN_PROVIDER;
}

export function applyProvider() {
  PROVIDER = resolveProvider();
  CFG.upstream = endpointOf(PROVIDER) || BUILTIN_PROVIDER.baseUrl;
  API_KEY = loadApiKey(PROVIDER);
}

export function providerView(id, p = PROVIDERS_CFG.providers[id]) {
  const key = keyOf(p);
  const mask = key ? `${key.slice(0, 4)}…${key.slice(-4)}` : "";
  return {
    id,
    label: p.label || id,
    labelEn: p.labelEn || "",
    group: p.group || "custom",
    custom: !!p.custom,
    preset: !!PRESETS[id],
    login: !!p.login,
    local: !!p.local,
    authMethod: p.authMethod || "gemini-api-key",
    nativeModels: !!p.nativeModels,
    protocol: p.protocol || "gemini",
    baseUrl: endpointOf(p) || "",
    modelsUrl: p.modelsUrl || "",
    keyUrl: p.keyUrl || null,
    defaultModel: p.defaultModel || null,
    fastModel: p.fastModel || null,
    inlineImages: !!p.inlineImages,
    contextWindow: Number(p.contextWindow) || 0,
    extraModels: p.custom ? extraModelsOf(p) : [],
    hasKey: !!key,
    keyTail: key ? key.slice(-4) : "",
    keyMask: mask,
    endpointLost: p.endpointLost || null,
    plainHttp: plainRemote(p.baseUrl),
    active: id === PROVIDER.id,
    hint: p.hint || "",
    hintEn: p.hintEn || "",
    endpoints: (Array.isArray(p.endpoints) ? p.endpoints : []).map((e) => ({ id: e.id, label: e.label, labelEn: e.labelEn || "" })),
    endpoint: p.endpoint || null,
    models: Array.isArray(p.models) ? p.models : null,
  };
}

function maxCustomReferenced() {
  let n = 0;
  let names = [];
  try { names = fs.readdirSync(CFG.home).filter((f) => /^ccapp-.*\.json$/.test(f)); } catch {}
  for (const f of names) {
    const raw = readSmallFile(path.join(CFG.home, f), 8 << 20);
    if (raw) for (const m of raw.matchAll(/"custom-(\d{1,9})"/g)) n = Math.max(n, Number(m[1]));
  }
  return n;
}

export function upsertProvider(id, b = {}, prepare) {
  const isNew = !id;
  const str = (v) => String(v == null ? "" : v).trim();
  if (isNew) {
    if (!b.baseUrl) return { error: "need_baseUrl", message: tz("自定义接口至少要填端点地址") };
    let n = Number(PROVIDERS_RAW.nextCustom) || 0;
    for (const k of [...Object.keys(PRESETS), ...Object.keys(PROVIDERS_RAW.providers)]) {
      const m = /^custom-(\d+)$/.exec(k);
      if (m) n = Math.max(n, Number(m[1]));
    }
    n = Math.max(n, maxCustomReferenced()) + 1;
    while (Object.hasOwn(PROVIDERS_RAW.providers, "custom-" + n) || Object.hasOwn(PRESETS, "custom-" + n)) n++;
    id = "custom-" + n;
    PROVIDERS_RAW.nextCustom = n;
  }
  if (!isNew && !Object.hasOwn(PRESETS, id) && !Object.hasOwn(PROVIDERS_RAW.providers, id)) return { error: "unknown provider" };
  const cur = { ...(PROVIDERS_RAW.providers[id] || {}) };
  let keyCleared = false;
  if ("apiKey" in b && str(b.apiKey)) cur.apiKey = str(b.apiKey);
  if (b.clearKey) { delete cur.apiKey; keyCleared = true; }
  if ("inlineImages" in b) { if (b.inlineImages === true) cur.inlineImages = true; else delete cur.inlineImages; }

  const eps = PRESETS[id] && Array.isArray(PRESETS[id].endpoints) ? PRESETS[id].endpoints : null;
  if (eps && cur.apiKey && !("apiKey" in b && str(b.apiKey)) && "endpoint" in b) {
    const next = str(b.endpoint);
    const known = (x) => eps.some((e) => e && e.id === x);
    const oldLost = !!cur.endpoint && !known(cur.endpoint);
    const oldEff = oldLost || !cur.endpoint ? eps[0].id : cur.endpoint;
    const nextEff = next ? (known(next) ? next : null) : eps[0].id;
    if (oldLost || (nextEff && nextEff !== oldEff)) { delete cur.apiKey; keyCleared = true; }
  }
  for (const k of ["endpoint", "defaultModel", "fastModel"]) {
    if (k in b) { if (str(b[k])) cur[k] = str(b[k]); else delete cur[k]; }
  }
  if (Array.isArray(b.models)) cur.models = b.models.slice(0, 200);

  if (!Object.hasOwn(PRESETS, id)) {
    if ("label" in b) cur.label = str(b.label).slice(0, 80);
    if ("baseUrl" in b) {
      const s = str(b.baseUrl);
      if (!/^https?:\/\//.test(s)) return { error: "bad_baseUrl", message: tz("端点地址要以 http:// 或 https:// 开头") };
      try { cur.baseUrl = normalizeBaseUrl(s); } catch { return { error: "bad_baseUrl", message: tz("端点地址格式不正确") }; }
    }
    if ("modelsUrl" in b) {
      const mu = str(b.modelsUrl);
      if (!mu) delete cur.modelsUrl;
      else if (/^data:/i.test(mu)) cur.modelsUrl = mu;
      else {
        try { cur.modelsUrl = normalizeBaseUrl(mu); } catch { return { error: "bad_url", message: tz("模型清单地址格式不正确") }; }
      }
    }
    if ("protocol" in b) cur.protocol = b.protocol === "openai" ? "openai" : "gemini";
    if ("authStyle" in b) cur.authStyle = b.authStyle === "x-api-key" ? "x-api-key" : "bearer";
    if ("modelsAuth" in b) cur.modelsAuth = b.modelsAuth;
    if (!cur.modelsAuth) cur.modelsAuth = cur.authStyle || "bearer";
    if ("contextWindow" in b) {
      const n = Number(b.contextWindow);
      if (b.contextWindow === null || b.contextWindow === "" || n === 0) delete cur.contextWindow;
      else if (Number.isInteger(n) && n >= 1024 && n <= 16777216) cur.contextWindow = n;
      else return { error: "bad_context_window", message: tz("上下文窗口填 1024 到 16777216 之间的整数") };
    }
    if ("extraModels" in b) {
      const list = Array.isArray(b.extraModels) ? b.extraModels : null;
      if (!list || list.length > 64) return { error: "bad_extra_models", message: tz("更多模型最多 64 个") };
      for (const e of list) {
        const mid = e && typeof e.id === "string" ? e.id.trim() : "", n = Number(e && e.contextWindow);
        if (!MODEL_ID_RE.test(mid)) return { error: "bad_extra_models", message: tz("模型名格式无效：{id}", { id: String((e && e.id) || "").slice(0, 40) }) };
        if (e.contextWindow && !(Number.isInteger(n) && n >= 1024 && n <= 16777216)) return { error: "bad_context_window", message: tz("上下文窗口填 1024 到 16777216 之间的整数") };
      }
      const clean = extraModelsOf({ extraModels: list });
      if (clean.length) cur.extraModels = clean; else delete cur.extraModels;
    }
    if (!cur.label) cur.label = id;
    if (!/^https?:\/\//.test(cur.baseUrl || "")) return { error: "bad_baseUrl", message: tz("端点地址要以 http:// 或 https:// 开头") };
    const origin = (u) => { try { return new URL(u).origin; } catch { return u || ""; } };
    const prev = PROVIDERS_RAW.providers[id] || {};
    const newRecipient = origin(cur.baseUrl) !== origin(prev.baseUrl) ||
      origin(cur.modelsUrl || cur.baseUrl) !== origin(prev.modelsUrl || prev.baseUrl);
    if (!isNew && cur.apiKey && !("apiKey" in b && str(b.apiKey)) && newRecipient) {
      delete cur.apiKey;
      keyCleared = true;
    }
  } else {
    if ("baseUrl" in b && id === "gemini") {
      const s = str(b.baseUrl);
      if (!s) delete cur.baseUrl;
      else {
        try { cur.baseUrl = normalizeBaseUrl(s); } catch { return { error: "bad_baseUrl", message: tz("端点地址格式不正确") }; }
      }
    }
    if ("modelsUrl" in b) {
      const mu = str(b.modelsUrl);
      if (!mu) delete cur.modelsUrl;
      else {
        try { cur.modelsUrl = normalizeBaseUrl(mu); } catch { return { error: "bad_url", message: tz("模型清单地址格式不正确") }; }
      }
    }
  }

  const conn = (v) => [v.apiKey, v.baseUrl, v.authStyle, v.endpoint].map((x) => String(x || "")).join("\0");
  if (!isNew && conn(PROVIDERS_RAW.providers[id] || {}) !== conn(cur) && [...RUNS.values()].some((r) => !r.ended && r.provider === id)) {
    return { error: "busy", status: 409, message: tz("这一家正在用，等这一轮跑完再改地址或密钥。") };
  }

  const rollback = prepare?.(id), previous = PROVIDERS_RAW.providers[id];
  const prevActive = PROVIDERS_RAW.active, prevSetProv = SETTINGS.provider;
  PROVIDERS_RAW.providers[id] = cur;
  if (b.activate) {
    PROVIDERS_RAW.active = id;
    if (SETTINGS.provider !== id) { SETTINGS.provider = id; }
  }
  try { saveProvidersRaw(); } catch (error) {
    if (previous === undefined) delete PROVIDERS_RAW.providers[id]; else PROVIDERS_RAW.providers[id] = previous;
    PROVIDERS_RAW.active = prevActive; SETTINGS.provider = prevSetProv;
    try { rollback?.(); } catch { log("[provider] 受管映射回滚未完成"); }
    throw error;
  }
  if (b.activate && SETTINGS.provider !== prevSetProv) saveSettings();
  if (id === PROVIDER.id || b.activate) applyProvider();
  dropModelCache();
  if (b.clearKey || keyCleared) clearKeyCache(id, id === PROVIDER.id);
  return {
    ok: true, id,
    provider: providerView(id, PROVIDERS_CFG.providers[id]),
    ...(keyCleared ? { keyCleared: true } : {}),
    ...(plainRemote(cur.baseUrl) ? { plainHttp: true, warning: tz("这个地址是明文 http，密钥和对话内容会不加密地发到对方机器上；能用 https 就换成 https。") } : {}),
  };
}

export async function testProvider(id = PROVIDER.id) {
  const p = providerById(id) || PROVIDER;
  if (p.login || p.local) return { ok: true, message: p.login ? tz("账户登录状态请在登录卡片检查") : tz("端侧模型状态请在模型面板查看") };
  const key = keyOf(p);
  if (!key) return { ok: false, message: tz("请先填写 API Key") };
  const base = (endpointOf(p) || p.baseUrl || "").replace(/\/+$/, "");
  const headersFor = (url) => {
    const h = {};
    if (p.modelsAuth === "x-api-key") { h["x-api-key"] = key; h["anthropic-version"] = "2023-06-01"; }
    else if (p.modelsAuth !== "none") {
      if (p.authMethod === "gemini-api-key" && /\/v1beta\b/i.test(url)) h["x-goog-api-key"] = key;
      else h.Authorization = `Bearer ${key}`;
    }
    return h;
  };
  try {
    if (p.modelsUrl && p.modelsAuth !== "none" && modelsUrlOk(p)) {
      const r = await fetchKeyed(p.modelsUrl, { headers: headersFor(p.modelsUrl), signal: AbortSignal.timeout(12000) });
      const text = await fetchText(r, 2 << 20);
      let j = null; try { j = JSON.parse(text); } catch {}
      if (!r.ok) return { ok: false, message: `HTTP ${r.status}: ${(j && (j.error?.message || j.message || j.msg)) || text.slice(0, 180)}` };
      if (!j || j.success === false || j.error || (!Array.isArray(j.models) && !Array.isArray(j.data))) {
        return { ok: false, message: (j && (j.error?.message || j.msg || j.message)) || tz("清单响应不是合法的模型列表 JSON") };
      }
      const list = normalizeModels(j);
      return { ok: true, message: list.length ? tz("连接正常，发现 {n} 个模型", { n: list.length }) : tz("连接正常") };
    }
    const probeUrl = p.protocol === "openai" || p.custom ? `${base}/v1/messages` : `${base}/v1beta/models?key=${encodeURIComponent(key)}`;
    const isMsg = probeUrl.endsWith("/v1/messages");
    const r = await fetch(probeUrl, {
      ...(isMsg ? { method: "POST", headers: { "content-type": "application/json", ...(p.authStyle === "x-api-key" ? { "x-api-key": key } : { Authorization: `Bearer ${key}` }) }, body: JSON.stringify({ model: p.defaultModel || "gemini-4-neon", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }) } : {}),
      signal: AbortSignal.timeout(12000),
    });
    const text = await fetchText(r, 2 << 20);
    let j = null; try { j = JSON.parse(text); } catch {}
    if (r.ok && j && !j.error && j.success !== false && (Array.isArray(j.models) || j.type === "message" || Array.isArray(j.content) || Array.isArray(j.candidates))) {
      return { ok: true, message: tz("连接正常") };
    }
    return { ok: false, message: (j && (j.error?.message || j.msg || j.message)) || `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

const BILL_FILE = path.join(CFG.home, "ccapp-billing.json");
function billShape(j) {
  if (!j || typeof j !== "object" || Array.isArray(j)) return {};
  for (const [id, b] of Object.entries(j)) {
    if (!b || typeof b !== "object" || Array.isArray(b)) { delete j[id]; continue; }
    if (!Array.isArray(b.spends)) b.spends = [];
    else b.spends = b.spends.filter((x) => Array.isArray(x) && x.length >= 2 && Number.isFinite(x[0]) && Number.isFinite(x[1]));
    if (!Array.isArray(b.tok)) b.tok = [];
    else b.tok = b.tok.filter((x) => Array.isArray(x) && x.length >= 4 && Number.isFinite(x[0]) && Number.isFinite(x[1]) && Number.isFinite(x[2]) && Number.isFinite(x[3]));
    if (!b.tokOld || typeof b.tokOld !== "object") b.tokOld = { in: 0, out: 0, cache: 0 };
    else for (const k of ["in", "out", "cache"]) if (typeof b.tokOld[k] !== "number") b.tokOld[k] = 0;
    if (typeof b.spentOld !== "number") b.spentOld = 0;
    if (typeof b.since !== "number") b.since = Date.now();
  }
  return j;
}
let BILL = (() => { const out = Object.create(null); Object.assign(out, loadState(BILL_FILE, { shape: (j) => (isObj(j) ? billShape(j) : undefined) }).data); return out; })();
let billSaveT = null;
const flushBill = () => { if (!billSaveT) return; clearTimeout(billSaveT); billSaveT = null; saveState(BILL_FILE, BILL, { pretty: false }); };
const saveBill = () => { clearTimeout(billSaveT); billSaveT = setTimeout(flushBill, 500); };
onShutdown("账本", flushBill);
export function billOf(id) {
  const b = (BILL[id] ||= {});
  b.since ||= Date.now(); b.spends ||= []; b.spentOld ||= 0; b.tok ||= []; b.tokOld ||= { in: 0, out: 0, cache: 0 };
  return b;
}
const KEEP_MS = 92 * 86400e3;

const BILL_HOSTS = {
  "api.deepseek.com": { kind: "deepseek" },
  "api.moonshot.cn": { kind: "kimi", host: "https://api.moonshot.cn", currency: "CNY" },
  "api.moonshot.ai": { kind: "kimi", host: "https://api.moonshot.ai", currency: "USD" },
  "open.bigmodel.cn": { kind: "glm", host: "https://open.bigmodel.cn" },
  "api.z.ai": { kind: "glm", host: "https://api.z.ai" },
  "openrouter.ai": { kind: "openrouter", currency: "USD" },
};
export function billKind(v) {
  let u; try { u = new URL(String((v && v.baseUrl) || "")); } catch { return { kind: "none" }; }
  if (u.protocol !== "https:" || u.username || u.password) return { kind: "none" };
  const hit = Object.hasOwn(BILL_HOSTS, u.hostname) ? BILL_HOSTS[u.hostname] : null;
  return hit ? { ...hit } : { kind: "none" };
}

function redactKey(s, key) {
  const t = String(s == null ? "" : s);
  return key && key.length >= 8 ? t.split(key).join("…") : t;
}

async function fetchJson(url, headers) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  const text = await fetchText(r);
  let j = null; try { j = JSON.parse(text); } catch {}
  if (!r.ok) throw new Error(`HTTP ${r.status}：${(j && (j.error?.message || j.message || j.msg)) || text.slice(0, 120)}`);
  return j;
}

async function queryBalance(v, k) {
  const key = String(v.apiKey || "").trim();
  if (k.kind === "deepseek") {
    const j = await fetchJson("https://api.deepseek.com/user/balance", { Authorization: `Bearer ${key}` });
    const infos = (j.balance_infos || []).filter((x) => x && x.currency);
    if (!infos.length) throw new Error("no balance_infos");
    const b = infos.slice().sort((x, y) => (+y.total_balance || 0) - (+x.total_balance || 0) || (x.currency === "CNY" ? -1 : y.currency === "CNY" ? 1 : 0))[0];
    const parts = [{ k: "granted", v: +b.granted_balance }, { k: "topped", v: +b.topped_up_balance }];
    for (const o of infos) if (o !== b && +o.total_balance > 0) parts.push({ k: o.currency, v: +o.total_balance, currency: o.currency });
    return { currency: b.currency, balance: +b.total_balance, parts, available: j.is_available !== false };
  }
  if (k.kind === "kimi") {
    const j = await fetchJson(k.host + "/v1/users/me/balance", { Authorization: `Bearer ${key}` });
    if (j.code !== 0 || !j.data) throw new Error(j.error?.message || j.message || "code " + j.code);
    return { currency: k.currency, balance: +j.data.available_balance, parts: [{ k: "voucher", v: +j.data.voucher_balance }, { k: "cash", v: +j.data.cash_balance }] };
  }
  if (k.kind === "openrouter") {
    const j = await fetchJson("https://openrouter.ai/api/v1/key", { Authorization: `Bearer ${key}` });
    const d = j.data || {};
    if (d.limit_remaining == null) return { currency: "USD", balance: null, usage: +d.usage || 0 };
    return { currency: "USD", balance: +d.limit_remaining, usage: +d.usage || 0 };
  }
  if (k.kind === "glm") {
    let j, err;
    for (const auth of [key, `Bearer ${key}`]) {
      try { j = await fetchJson(k.host + "/api/monitor/usage/quota/limit", { Authorization: auth, "Accept-Language": "zh-CN,zh" }); break; } catch (e) { err = e; }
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
  return null;
}

const acctOf = (v) => crypto.createHash("sha256").update(String(v.baseUrl || "") + "\0" + String(v.apiKey || "").trim()).digest("hex").slice(0, 16);
export function noteBalance(id, cur, bal, acct) {
  if (!Number.isFinite(bal)) return;
  const b = billOf(id);
  if (acct && b.last && b.last.acct !== acct) { b.last = null; log(`[账本] ${id} 换了账户（或基准是升级前记的），余额基准重新起算`); }
  if (b.currency && b.currency !== cur) {
    b.last = null;
    const r = FX && FX.rate, k = r && b.currency === "CNY" && cur === "USD" ? 1 / r : r && b.currency === "USD" && cur === "CNY" ? r : 0;
    if (k) { b.spends = b.spends.map(([t, v]) => [t, +(v * k).toFixed(6)]); b.spentOld = +(b.spentOld * k).toFixed(6); }
    else if (b.spends.length || b.spentOld) {
      (b.oldLedgers ||= []).push({ currency: b.currency, spent: +(b.spentOld + b.spends.reduce((a, x) => a + x[1], 0)).toFixed(6), until: Date.now() });
      if (b.oldLedgers.length > 10) b.oldLedgers.shift();
      b.spends = []; b.spentOld = 0;
    }
    log(`[账本] ${id} 币种 ${b.currency} → ${cur}${k ? "，旧消费按汇率折算" : "，旧账本另存"}`);
  }
  b.currency = cur;
  const now = Date.now();
  if (b.last && Number.isFinite(b.last.bal)) {
    const d = +(b.last.bal - bal).toFixed(6);
    if (d > 0) b.spends.push([now, d]);
    else if (d < 0) b.topups = (b.topups || 0) + 1;
  }
  b.last = { at: now, bal, ...(acct ? { acct } : {}) };
  const cut = now - KEEP_MS;
  while (b.spends.length && b.spends[0][0] < cut) b.spentOld += b.spends.shift()[1];
  saveBill();
}

export function noteTokens(id, u) {
  if (!id || !u) return;
  noteAdd(id, [u.input_tokens || 0, u.output_tokens || 0, (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)]);
}
export function noteTokenDelta(id, d) {
  if (!id || !d) return;
  const add = d.c != null
    ? [Math.max(0, (d.i || 0) - (d.c || 0)), d.o || 0, d.c || 0]
    : [d.i || 0, d.o || 0, (d.cr || 0) + (d.cw || 0)];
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

let FX = null, FX_FAIL = 0, FX_NEXT = 0, FX_FLY = null;
export async function usdCny() {
  if (FX && Date.now() - FX.at < 12 * 3600e3) return FX;
  if (Date.now() < FX_NEXT) return FX;
  if (FX_FLY) return FX_FLY;
  FX_FLY = (async () => {
    try {
      const j = await fetchJson("https://open.er-api.com/v6/latest/USD", {});
      if (j.result === "success" && j.rates && j.rates.CNY) { FX = { rate: +j.rates.CNY, at: Date.now(), src: "open.er-api.com" }; FX_FAIL = 0; return FX; }
      throw new Error("返回不对");
    } catch (e) {
      FX_FAIL++; FX_NEXT = Date.now() + Math.min(3600e3, 60e3 * 2 ** (FX_FAIL - 1));
      log(`汇率获取失败：${e.message}（${Math.round((FX_NEXT - Date.now()) / 60e3)} 分钟内不再试）`);
      return FX;
    } finally { FX_FLY = null; }
  })();
  return FX_FLY;
}

const BAL_CACHE = new Map();
export async function billingInfo(id = PROVIDER.id, force = false) {
  const v = PROVIDERS_CFG.providers[id] || providerById(id);
  if (!v) return { error: tz("没有这家厂商") };
  const k = billKind(v);
  const out = { ok: true, id, kind: k.kind, hasKey: !!String(v.apiKey || "").trim() };
  if (k.kind !== "none" && out.hasKey) {
    const c = BAL_CACHE.get(id), acct = acctOf(v);
    if (!force && c && c.acct === acct && Date.now() - c.at < 60000) Object.assign(out, c.data);
    else {
      try {
        const d = await queryBalance(v, k);
        if (d && d.currency && Number.isFinite(d.balance)) noteBalance(id, d.currency, d.balance, acct);
        BAL_CACHE.set(id, { at: Date.now(), acct, data: { ...(d || {}), balanceAt: Date.now() } });
        Object.assign(out, d || {}, { balanceAt: Date.now() });
      } catch (e) { out.balanceError = redactKey(e.message, String(v.apiKey || "").trim()); }
    }
  }
  const b = BILL[id];
  if (b) Object.assign(out, { since: b.since, spends: b.spends, spentOld: b.spentOld, ledgerCurrency: b.currency || null, tok: b.tok, tokOld: b.tokOld, checkedAt: b.last ? b.last.at : null });
  out.fx = await usdCny();
  return out;
}

const billPending = new Map();
export function billAfterRun(id) {
  const v = PROVIDERS_CFG.providers[id];
  if (!v || billKind(v).kind === "none" || !String(v.apiKey || "").trim()) return;
  for (const t of billPending.get(id) || []) clearTimeout(t);
  const done = () => import("./bus.mjs").then((m) => m.publish({ type: "billing", id })).catch(() => {});
  billPending.set(id, [30e3, 180e3, 600e3].map((ms) => { const t = setTimeout(() => billingInfo(id, true).then(done, () => {}), ms); t.unref?.(); return t; }));
}

export { PERM_MODES } from "./config.mjs";

export async function routeProviders(req, res, u, p) {
  if (req.method === "POST" && p === "/api/key") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const k = String(b.apiKey || "").trim();
    if (!k) return sendJson(res, 400, { error: "empty" });
    const r = upsertProvider(b.provider ? String(b.provider) : (PROVIDER.login ? "gemini" : PROVIDER.id), { apiKey: k, activate: true });
    return sendJson(res, r.error ? r.status || 400 : 200, r);
  }
  if (req.method === "GET" && p === "/api/providers") {
    const list = Object.entries(PROVIDERS_CFG.providers).map(([id, v]) => providerView(id, v));
    return sendJson(res, 200, {
      active: PROVIDER.id,
      configFile: PROVIDERS_FILE,
      configFound: fs.existsSync(PROVIDERS_FILE),
      providers: list,
    });
  }
  if (req.method === "POST" && p === "/api/providers/save") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const r = upsertProvider(b.id ? String(b.id) : null, b);
    return sendJson(res, r.error ? r.status || 400 : 200, r);
  }
  if (req.method === "POST" && p === "/api/providers/delete") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const id = String(b.id || "");
    if ([...RUNS.values()].some((r) => !r.ended && r.provider === id)) {
      return sendJson(res, 409, { error: "busy", message: tz("这一家正在用，等这一轮跑完再删。") });
    }
    const previous = PROVIDERS_RAW.providers[id];
    if (!Object.hasOwn(PRESETS, id) && !previous) return sendJson(res, 404, { error: "unknown provider" });
    const wasActive = id === PROVIDER.id;
    delete PROVIDERS_RAW.providers[id];
    const resetSettings = !Object.hasOwn(PRESETS, id) && SETTINGS.provider === id;
    const settingsOld = resetSettings ? { provider: SETTINGS.provider, model: SETTINGS.model } : null;
    if (resetSettings) { SETTINGS.provider = null; SETTINGS.model = null; }
    try {
      saveProvidersRaw();
    } catch (e) {
      if (previous === undefined) delete PROVIDERS_RAW.providers[id]; else PROVIDERS_RAW.providers[id] = previous;
      if (settingsOld) { SETTINGS.provider = settingsOld.provider; SETTINGS.model = settingsOld.model; }
      throw e;
    }
    if (resetSettings) saveSettings();
    applyProvider();
    dropModelCache();
    clearKeyCache(id, wasActive);
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/providers/test") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    return sendJson(res, 200, await testProvider(String(b.id || PROVIDER.id)));
  }
  if (req.method === "GET" && p === "/api/billing") {
    return sendJson(res, 200, await billingInfo(String(u.searchParams.get("id") || PROVIDER.id), u.searchParams.get("refresh") === "1"));
  }
  return NEXT;
}

applyProvider();
export const _billForTest = { noteBalance, billOf, billShape, noteTokens };
