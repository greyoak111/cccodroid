import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CFG, PATHS, PREFIX, log, tz } from "./config.mjs";
import { SETTINGS, updateSettings } from "./settings-store.mjs";
import { MODEL_ID_RE, extraModelsOf } from "./model-codec.mjs";
import { dropModelCache } from "./model-cache.mjs";
import { BUILTIN_PROVIDER, PROVIDER_CATALOG } from "./provider-catalog.mjs";
import { plainRemote, probeProvider, discoverModels } from "./provider-probe.mjs";
import { billKind, billingForTest, canonBillId, queryBilling } from "./provider-billing.mjs";
import { publish } from "./bus.mjs";
import { RUNS } from "./runs.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { readSmallFile } from "./saferead.mjs";
import { writeAtomic, isObj, readStateStrict, stateUnread } from "./statefile.mjs";
import { isLoopbackHost, maskProxyOrigin, normalizeProxyUrl, proxyHasAuth, tryNormalizeProxyUrl } from "./proxy-agent.mjs";
export { BUILTIN_PROVIDER, billKind, plainRemote };
export { modelsUrlOk, fetchKeyed } from "./provider-probe.mjs";
export { noteTokens, noteTokenDelta, usdCny } from "./provider-billing.mjs";

// ── 厂商配置（不写死任何一家）─────────────────────────────────────────
// 端点 / 认证风格 / 模型清单来源 全部来自 ccapp-providers.json。
// 只要对端讲 Anthropic Messages 协议，就能在配置里加一条即可切换。
const PROVIDERS_FILE = path.join(CFG.home, "ccapp-providers.json");
export const SEED_FILE = process.env.CCAPP_SEED || "/sdcard/DeepSeekHarness/claude-apk/config.json";

// 外部传入的 id 不能命中原型上的属性。端侧条目由本机配置生成，内置目录保持纯数据。
const PRESETS = { __proto__: null, ...PROVIDER_CATALOG };
// 端侧小模型（cccodroid）：llama.cpp 的 llama-server 自带 Anthropic Messages 端点（/v1/messages），claude 直连本机。
// 模型清单就是模型目录里的 .gguf，服务由网关按需拉起，见「端侧小模型」一节
export const LLAMA_PORT = Number(process.env.CCAPP_LLAMA_PORT) || 8811;
// 端侧服务要密钥（审查 中9）：127.0.0.1 的端口全机共享，不设的话同机别的应用能白用算力、把 KV 缓存占满。
// llama-server 用 --api-key-file 读它（Bearer、X-Api-Key 两种头都认）。存在 home/.cache 里（0600），
// 跨网关重启不变 —— 还活着的 llama-server 和新起的网关对得上
export const LLAMA_KEY_FILE = path.join(CFG.home, ".cache", "llama-api-key");
let llamaKeyPending = false;
export const LLAMA_KEY = !PREFIX ? "local" : (() => {
  try { const k = fs.readFileSync(LLAMA_KEY_FILE, "utf8").trim(); if (/^[0-9a-f]{48}$/.test(k)) return k; } catch {}
  const k = crypto.randomBytes(24).toString("hex");
  llamaKeyPending = true;
  return k;
})();
if (PREFIX) PRESETS.local = {
  label: "端侧小模型（本机）", labelEn: "On-device model", group: "local", local: true,
  baseUrl: `http://127.0.0.1:${LLAMA_PORT}`, authStyle: "x-api-key", apiKey: LLAMA_KEY, defaultModel: null,
  // 手机上读一万多 token 的提示要几分钟：别让 claude 等两分钟就当超时。
  // 重试只给两次：本机服务挂了就是挂了，默认十次退避要白等三分钟
  extraEnv: { API_TIMEOUT_MS: "3000000", CLAUDE_CODE_MAX_RETRIES: "2" },
  hint: "用本机的 llama.cpp 跑小模型聊天，不联网、不花钱。手机算力有限，干活请用云端模型。",
  hintEn: "Chat with a small model running on this device via llama.cpp — offline and free. Phone hardware is limited; use a cloud model for real work.",
};
// 预置条目只从配置文件里取这些"属于用户"的字段；其余（名字、线路表、端点）以目录为准，
// 这样旧配置里抄死的 label/baseUrl 不会把目录更新挡住。自定义条目则整条都是用户的。
const USER_FIELDS = ["apiKey", "apiKeyEnv", "endpoint", "defaultModel", "fastModel", "extraEnv", "inlineImages"];

/** 配置文件里的模型清单也要过一遍形状：它和自定义厂商一样是用户可以手改/分享进来的。
 *  坏条目（null、缺 id、effort.supported_levels 不是数组）会让 /model、/effort 和每轮启动抛 TypeError（审查 11-05）。 */
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const cleanModel = (m) => {
  if (!m || typeof m !== "object") return null;
  const id = typeof m.id === "string" ? m.id.trim().slice(0, 200) : "";
  if (!id) return null;
  const out = { ...m, id, name: typeof m.name === "string" ? m.name.slice(0, 200) : id };
  if (Object.hasOwn(out, "effort") && out.effort !== undefined) {
    // 本地配置按整项校验。任何畸形声明都保留显式空档位，避免回退到目录或别名的能力。
    const effort = out.effort, lv = effort?.supported_levels, def = effort?.default_level;
    const levels = Array.isArray(lv) && lv.length <= 32 ? [...lv] : null;
    const valid = effort && typeof effort === "object" && !Array.isArray(effort) && levels &&
      levels.every(x => typeof x === "string" && EFFORT_LEVELS.includes(x)) && (def == null || levels.includes(def));
    out.effort = valid ? { supported_levels: levels, default_level: def ?? null }
      : { supported_levels: [], default_level: null };
  } else {
    delete out.effort;
  }
  for (const k of ["context_window", "max_output_tokens"]) if (!Number.isFinite(out[k]) || out[k] < 0) delete out[k];
  if (!Array.isArray(out.input_modalities)) delete out.input_modalities;
  return out;
};
const cleanModels = (a) => Array.isArray(a) ? a.slice(0, 500).map(cleanModel).filter(Boolean) : [];

/** 合成一条生效配置：目录 + 用户字段 + 所选线路 */
// 配置文件能手改、能分享导入：这几个字段该是字符串的不是（数字、对象、数组），拼进 --model / 环境变量 / 地址时
// 每一轮起跑就失败。先从 raw 里拿掉，内置条目就用目录 / 线路里的值，自定义条目当没填（0.6.9 审计 199-5-03）
const STR_FIELDS = ["defaultModel", "fastModel", "endpoint", "apiKey", "apiKeyEnv", "baseUrl", "modelsUrl", "proxy"];
function cleanRaw(id, raw) {
  if (!raw || !STR_FIELDS.some((k) => raw[k] != null && typeof raw[k] !== "string")) return raw;
  const out = { ...raw };
  for (const k of STR_FIELDS) if (out[k] != null && typeof out[k] !== "string") { log(`⚠️ 接口 ${id} 的 ${k} 不是字符串，不用`); delete out[k]; }
  return out;
}
const MERGED_PLAN_SOURCES = {
  kimi: { legacy: "kimi-plan", endpoints: { "cn-plan": "cn", "intl-plan": "intl" } },
  minimax: { legacy: "minimax-plan", endpoints: { "cn-plan": "cn", "intl-plan": "intl" } },
};
// apiKeys 是预置厂商的多作用域密钥袋；只接受字符串值，且绝不把整袋交给生效配置或界面。
function keyBag(raw) {
  const out = Object.create(null);
  if (!raw || !raw.apiKeys || typeof raw.apiKeys !== "object" || Array.isArray(raw.apiKeys)) return out;
  for (const [scope, key] of Object.entries(raw.apiKeys)) {
    if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(scope) && typeof key === "string" && key.trim()) out[scope] = key.trim();
  }
  return out;
}
const selectedEndpoint = (raw, pre) => {
  const eps = pre && Array.isArray(pre.endpoints) ? pre.endpoints : [];
  return eps.find((e) => e.id === (raw && raw.endpoint)) || eps[0] || null;
};
function mergedLegacyKey(id, ep, rawTable = PROVIDERS_RAW.providers) {
  const m = MERGED_PLAN_SOURCES[id], legacyEndpoint = m && m.endpoints[ep && ep.id];
  if (!legacyEndpoint) return "";
  const legacyPre = PRESETS[m.legacy];
  const legacyRaw = rawTable && rawTable[m.legacy];
  if (!legacyRaw || selectedEndpoint(legacyRaw, legacyPre)?.id !== legacyEndpoint) return "";
  if (typeof legacyRaw.apiKey === "string" && legacyRaw.apiKey.trim()) return legacyRaw.apiKey.trim();
  const envName = typeof legacyRaw.apiKeyEnv === "string" && legacyRaw.apiKeyEnv.trim()
    ? legacyRaw.apiKeyEnv.trim()
    : (legacyPre?.apiKeyEnv || "");
  if (envName && /^[A-Z][A-Z0-9_]{0,63}$/.test(envName) && process.env[envName]) {
    return String(process.env[envName]).trim();
  }
  return "";
}
function presetKeyAt(id, raw, ep, pre, rawTable = PROVIDERS_RAW.providers) {
  const bag = keyBag(raw), scope = ep && ep.keyScope;
  if (scope && Object.hasOwn(bag, scope)) return bag[scope];
  // 旧版只有 apiKey：它属于旧配置当时选中的线路，不能被同一接口的其他线路复用。
  if (raw && typeof raw.apiKey === "string" && raw.apiKey.trim() && selectedEndpoint(raw, pre)?.id === ep?.id) return raw.apiKey.trim();
  return ep ? mergedLegacyKey(id, ep, rawTable) : "";
}

function composeProvider(id, raw, rawTable = PROVIDERS_RAW.providers) {
  const pre = PRESETS[id];
  raw = cleanRaw(id, raw);
  let v;
  if (pre) {
    v = { ...pre };
    for (const k of USER_FIELDS) if (raw && raw[k] != null && raw[k] !== "") v[k] = raw[k];
    if (pre.local) v.apiKey = LLAMA_KEY;    // 旧配置里存的占位 "local" 不算数
    // 旧配置里自己攒的模型清单（带真实窗口）比目录里的全，留着；显式线路白名单仍优先。
    if (raw && Array.isArray(raw.fallbackModels) && raw.fallbackModels.length) v.fallbackModels = cleanModels(raw.fallbackModels);
  } else {
    v = { group: "custom", authStyle: "bearer", modelsAuth: "bearer", ...raw, custom: true };
    // 这几个是内置条目才有的身份标志，自定义条目（能分享导入）自己写了也不认：
    // explicit:false 会让密钥回落到 DeepSeek 那把、送去它的地址；local/login 会关掉地址修正和防护提示（11-04 报告）
    for (const k of ["id", "explicit", "login", "local", "nativeModels", "harnessId", "providerId", "endpointId", "model"]) delete v[k];
    if (v.proxy != null) {
      const cp = tryNormalizeProxyUrl(v.proxy);
      if (cp) v.proxy = cp;
      else { log(`⚠️ 接口 ${id} 的 proxy 格式无效，已忽略`); delete v.proxy; }
    }
  }
  if (v.extraEnv && typeof v.extraEnv === "object" && !Array.isArray(v.extraEnv)) v.extraEnv = { ...v.extraEnv };
  // 线路表只认数组里像样的条目：自定义条目整条来自配置文件，endpoints 写成对象 / 字符串时 .find 抛错，
  // 而这里在模块加载时就跑 —— 网关启动即崩、重启再崩（0.6.9 审计 P1-15）
  if (v.endpoints != null) {
    v.endpoints = Array.isArray(v.endpoints) ? v.endpoints.filter((e) => e && typeof e === "object" && typeof e.id === "string" && typeof e.baseUrl === "string") : [];
    if (!v.endpoints.length) delete v.endpoints;
  }
  if (v.endpoints && v.endpoints.length) {
    const hit = v.endpoints.find((e) => e.id === v.endpoint);
    // 记着的线路已经不在了（厂商目录更新删了它）：照旧显示第一条，但不带旧 Key 过去——那把 Key 是给原线路的，
    // 新线路可能是另一个地区 / 另一家主机（0.6.9 审计 196-凭据.1）。用户重选线路、重填 Key 后恢复
    if (v.endpoint && !hit) v.endpointLost = v.endpoint;
    const ep = hit || v.endpoints[0];
    v.endpoint = ep.id;
    v.baseUrl = ep.baseUrl;
    v.modelsUrl = ep.modelsUrl || "";
    for (const k of ["keyUrl", "authStyle", "modelsAuth", "catalog", "billingMode", "billingKind", "keyScope"])
      if (ep[k] != null) v[k] = ep[k];
    if (Array.isArray(ep.fallbackModels)) v.fallbackModels = cleanModels(ep.fallbackModels);
    if (ep.extraEnv && typeof ep.extraEnv === "object" && !Array.isArray(ep.extraEnv)) v.extraEnv = { ...(v.extraEnv || {}), ...ep.extraEnv };
    // 线路自带的默认模型只在用户没改过时生效
    if (!(raw && raw.defaultModel) && ep.defaultModel) v.defaultModel = ep.defaultModel;
    if (!(raw && raw.fastModel) && ep.fastModel) v.fastModel = ep.fastModel;
    if (pre && !pre.local) {
      const key = v.endpointLost ? "" : presetKeyAt(id, raw, ep, pre, rawTable);
      if (key) v.apiKey = key; else delete v.apiKey;
    }
  } else if (pre && !pre.local && pre.keyScope) {
    const bag = keyBag(raw);
    if (Object.hasOwn(bag, pre.keyScope)) v.apiKey = bag[pre.keyScope];
  }
  // 自定义条目和线路清单都要清洗；空 effort 数组会保留，表示官方明确不支持调节。
  if (Array.isArray(v.fallbackModels)) v.fallbackModels = cleanModels(v.fallbackModels);
  return v;
}

const bare = (o) => Object.assign(Object.create(null), o);
let PROVIDERS_RAW = { active: null, providers: bare({}) };   // 配置文件原样（只含用户字段与自定义条目）
let PROV_DISK_H = null;    // 盘上那份最后读写时的样子（见 providersDiskCheck）
const provHash = (s) => crypto.createHash("sha256").update(s).digest("hex");
/** 配置文件的形状：顶层是对象，providers 是对象、每条也是对象（别的丢掉） */
function provShape(j) {
  if (!isObj(j)) return undefined;
  const providers = bare({});
  if (isObj(j.providers)) for (const [k, v] of Object.entries(j.providers)) if (isObj(v)) providers[k] = v;
  return { ...j, providers };
}
function loadProviders() {
  // 读坏了（语法错、形状不对）：原文件留底成 .bad-*（厂商 Key 都在里面），按空表起。
  // 以前是静默回落空表，下一次保存就把整份连 Key 一起覆盖掉（0.6.9 审计 P1-1）
  const r = readStateStrict(PROVIDERS_FILE, { shape: provShape, fallback: () => null, max: 4 << 20 });
  if (r.data) {
    PROVIDERS_RAW = r.data;
    const raw = readSmallFile(PROVIDERS_FILE, 4 << 20);
    PROV_DISK_H = raw == null ? null : provHash(raw);
  } else if (r.bad) PROV_DISK_H = null;
  const providers = bare({});
  for (const id of Object.keys(PRESETS)) providers[id] = composeProvider(id, PROVIDERS_RAW.providers[id]);
  for (const [id, raw] of Object.entries(PROVIDERS_RAW.providers)) {
    if (!PRESETS[id] && raw && raw.baseUrl) providers[id] = composeProvider(id, raw);
  }
  const active = providers[PROVIDERS_RAW.active] ? PROVIDERS_RAW.active : (PREFIX ? "anthropic" : "deepseek");
  return { active, providers };
}
function saveProvidersRaw() {
  // 若启动加载时因 EIO/权限故障读不到原文件，绝不用内存空表覆写磁盘（防止把用户 API Key 全抹掉，P1-29）
  if (stateUnread(PROVIDERS_FILE)) {
    throw new Error("providers file unreadable on load; refusing to overwrite");
  }
  // 随机、独占且不跟随链接的临时文件；旧固定 .tmp 或碰撞文件都不能接收凭据。
  const temp = PROVIDERS_FILE + "." + crypto.randomBytes(12).toString("hex") + ".tmp";
  let fd, created = false;
  try {
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    created = true;
    const out = JSON.stringify(PROVIDERS_RAW, null, 2);
    fs.writeFileSync(fd, out);
    fs.fsyncSync(fd);     // 先落盘再换名：掉电时不会换上一个还没写进去的空文件（密钥都在这里）
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temp, PROVIDERS_FILE);
    PROV_DISK_H = provHash(out);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (created) { try { fs.unlinkSync(temp); } catch {} }
  }
  PROVIDERS_CFG = loadProviders();
  PROVIDERS_REV++;
}
/** 网关跑着时厂商配置以内存为准：盘上被别人改了（换接口地址就能把密钥送出去），按内存写回，返回 true（调用方记留痕）。
 *  网关没跑时改的，启动时照常读进来 */
export function providersDiskCheck() {
  if (PROV_DISK_H == null) return false;
  const raw = readSmallFile(PROVIDERS_FILE, 4 << 20);
  if (raw != null && provHash(raw) === PROV_DISK_H) return false;
  try { saveProvidersRaw(); return true; } catch (e) { log(`[厂商配置] 写回失败：${e.message}`); return false; }
}
export let PROVIDERS_CFG = loadProviders();
export let PROVIDERS_REV = 1;
// 受控修复会重写整表，必须核对整份原始配置，包括删除的字段、无关接口和 active。
export const providersDiskMatches = (disk) => isDeepStrictEqual(disk, { ...PROVIDERS_RAW, providers: { ...PROVIDERS_RAW.providers } });

/** 给界面看的一家：密钥只露末四位 */
function providerView(id, v) {
  if (id === PROVIDER.id) v = PROVIDER;
  const key = String(v.apiKey || "").trim();
  const raw = PROVIDERS_RAW.providers[id], pre = PRESETS[id];
  const scopedEndpoints = pre && Array.isArray(pre.endpoints) ? pre.endpoints.filter((e) => e && e.keyScope) : [];
  const keyScopes = scopedEndpoints.map((e) => {
    const scopedKey = presetKeyAt(id, raw, e, pre);
    return {
      id: e.keyScope, endpoint: e.id, label: e.label || e.id, labelEn: e.labelEn || e.label || e.id,
      billingMode: e.billingMode || null, hasKey: !!scopedKey, keyTail: scopedKey ? scopedKey.slice(-4) : "",
    };
  });
  const pAuth = !!(v.custom && v.proxy && proxyHasAuth(v.proxy));
  return {
    id, label: v.label || id, labelEn: v.labelEn || "", group: v.group || "custom", custom: !!v.custom,
    login: !!v.login, nativeModels: !!v.nativeModels, local: !!v.local,
    baseUrl: v.baseUrl || "", modelsUrl: v.modelsUrl || "", authStyle: v.authStyle || "bearer",
    proxy: v.custom && v.proxy && !pAuth ? v.proxy : "", proxyAuth: pAuth, proxyHint: pAuth ? maskProxyOrigin(v.proxy) : "",
    endpoints: (v.endpoints || []).map((e) => ({ id: e.id, label: e.label, labelEn: e.labelEn || "", keyScope: e.keyScope || null, billingMode: e.billingMode || null })), endpoint: v.endpoint || null,
    defaultModel: v.defaultModel || null, fastModel: v.fastModel || null, inlineImages: !!v.inlineImages, contextWindow: Number(v.contextWindow) || 0,
    billingMode: v.billingMode || null, keyScopes,
    extraModels: v.custom ? extraModelsOf(v) : [],
    keyUrl: v.keyUrl || null, hint: v.hint || "", hintEn: v.hintEn || "",
    hasKey: !!key, keyTail: key ? key.slice(-4) : "", endpointLost: v.endpointLost || null,   // 记着的线路不在了：界面提示重选（196-凭据.1）
    plainHttp: plainRemote(v.baseUrl),   // 远程明文 http：Key 明文过网，只警告不拦（0.6.9 审计 199-9-02，用户定）
    active: id === PROVIDER.id,
  };
}

/** home 下网关自己的状态文件（会话钉选、项目、定时任务、设置…）里还记着的最大 custom-N。只是数号，读不了的跳过 */
function maxCustomReferenced() {
  let n = 0;
  let names = []; try { names = fs.readdirSync(CFG.home).filter((f) => /^ccapp-.*\.json$/.test(f)); } catch {}
  for (const f of names) {
    const raw = readSmallFile(path.join(CFG.home, f), 8 << 20);
    if (raw) for (const m of raw.matchAll(/"custom-(\d{1,9})"/g)) n = Math.max(n, Number(m[1]));
  }
  return n;
}

// 受管桥按接口号认领。同一次保存若同时改远端地址和代理，也不能把代理写入该映射。
function isManagedBridgeProvider(id) {
  const raw = readSmallFile(path.join(CFG.home, ".cccodroid", "services", "openai-bridge-app.json"), 4096);
  if (!raw) return false;
  try {
    const mapping = JSON.parse(raw);
    return mapping?.schema === 1 && mapping.id === "openai-bridge" && mapping.providerId === id;
  } catch { /* 映射损坏时由 bridge-config 处理，回环目标仍一律禁止代理 */ return false; }
}

export function upsertProvider(id, b, prepare) {
  const isNew = !id;
  if (isNew) {
    if (!b.baseUrl) return { error: "need_baseUrl", message: tz("自定义接口至少要填端点地址") };
    // 接口号只增不减（#122-1）：删掉的 custom-N 不再发给新接口，旧会话 / 项目 / 定时任务里记着的 id
    // 才不会在另一个端点上「复活」。老配置没有 nextCustom 时，从现有最大号接着往后数。
    let n = Number(PROVIDERS_RAW.nextCustom) || 0;
    for (const k of [...Object.keys(PRESETS), ...Object.keys(PROVIDERS_RAW.providers)]) {
      const m = /^custom-(\d+)$/.exec(k);
      if (m) n = Math.max(n, Number(m[1]));
    }
    // 老配置没有 nextCustom、最大号又刚被删掉时，上面数不到它：会话钉选、项目、定时任务、设置里还记着的 custom-N 也算进来，
    // 否则新接口拿到同一个号，旧会话 / 任务被悄悄送到新端点（0.6.9 审计 P1-8）
    n = Math.max(n, maxCustomReferenced());
    n += 1;
    while (PROVIDERS_RAW.providers["custom-" + n] || PRESETS["custom-" + n]) n++;
    id = "custom-" + n;
    PROVIDERS_RAW.nextCustom = n;
  }
  if (!PRESETS[id] && !PROVIDERS_RAW.providers[id] && !isNew) return { error: "unknown provider" };
  const cur = { ...(PROVIDERS_RAW.providers[id] || {}) };
  let keyCleared = false, keyChanged = false;
  const clearLegacyScopes = new Set();
  const str = (v) => String(v == null ? "" : v).trim();
  const pre = PRESETS[id];
  const eps = pre && Array.isArray(pre.endpoints) ? pre.endpoints : null;
  const scoped = !!(eps && eps.some((e) => e && e.keyScope));
  const declaredScopes = new Set((eps || []).map((e) => e && e.keyScope).filter(Boolean));
  if (pre && pre.keyScope) declaredScopes.add(pre.keyScope);
  const requestedScope = "keyScope" in b ? str(b.keyScope) : "";
  const validScope = (s) => declaredScopes.has(s);
  if (requestedScope && !validScope(requestedScope)) return { error: "bad_key_scope", message: tz("密钥作用域不属于这家接口") };
  // 只对官方明确写出前缀的线路防呆（当前是 MiMo sk-/tp-）；示例或猜测不能变成拒绝规则。
  const keyPrefixError = (scope, value) => {
    const ep = (eps || []).find((e) => e && e.keyScope === scope);
    const prefixes = ep?.keyPrefixes || (pre?.keyScope === scope ? pre.keyPrefixes : null);
    return Array.isArray(prefixes) && prefixes.length && !prefixes.some((p) => value.startsWith(p))
      ? { error: "bad_key_prefix", message: tz("密钥无效或与线路不匹配") } : null;
  };
  const incomingKeys = Object.create(null);
  if ("apiKeys" in b) {
    if (!isObj(b.apiKeys)) return { error: "bad_key_scope", message: tz("密钥作用域格式不正确") };
    for (const [scope, value] of Object.entries(b.apiKeys)) {
      if (!validScope(scope) || (typeof value !== "string" && value != null)) return { error: "bad_key_scope", message: tz("密钥作用域不属于这家接口") };
      if (str(value)) {
        const bad = keyPrefixError(scope, str(value));
        if (bad) return bad;
        incomingKeys[scope] = str(value);
      }
    }
  }
  const clearScopes = [];
  if ("clearKeys" in b) {
    if (!Array.isArray(b.clearKeys)) return { error: "bad_key_scope", message: tz("密钥作用域格式不正确") };
    for (const value of b.clearKeys) {
      const scope = str(value);
      if (!validScope(scope)) return { error: "bad_key_scope", message: tz("密钥作用域不属于这家接口") };
      if (!clearScopes.includes(scope)) clearScopes.push(scope);
    }
  }
  if (b.clearKey && requestedScope && !clearScopes.includes(requestedScope)) clearScopes.push(requestedScope);
  // 预置厂商还没 Key、这次又什么都没给：别回「已保存」，其实什么都没配上（审查 P3-3）
  const anyExistingKey = !!str(cur.apiKey) || Object.keys(keyBag(cur)).length > 0 ||
    !!(eps && pre && eps.some((ep) => ep.keyScope && presetKeyAt(id, cur, ep, pre)));
  const anyIncomingKey = !!str(b.apiKey) || Object.keys(incomingKeys).length > 0;
  const keyIntent = "apiKey" in b || "apiKeys" in b;
  if (pre && !isNew && keyIntent && !anyIncomingKey && !anyExistingKey && !b.clearKey && !clearScopes.length
    && !["endpoint", "defaultModel", "fastModel"].some((k) => k in b && str(b[k]) && str(b[k]) !== str(cur[k]))) return { error: "need_key", message: tz("先把 API Key 粘进来再保存") };

  // 先把旧单 Key 归档到它原来的线路，再切换 endpoint。新线路可以取回自己以前保存的 Key，另外几把不受影响。
  if (eps && "endpoint" in b) {
    const next = str(b.endpoint);
    const known = (x) => eps.some((e) => e && e.id === x);
    const oldLost = !!cur.endpoint && !known(cur.endpoint);
    const oldEp = oldLost || !cur.endpoint ? eps[0] : eps.find((e) => e.id === cur.endpoint);
    const nextEff = next ? (known(next) ? next : null) : eps[0].id;
    if (oldLost && cur.apiKey) {
      delete cur.apiKey;
      if (!("apiKey" in b && str(b.apiKey))) keyCleared = true;
      keyChanged = true;
    }
    else if (nextEff && nextEff !== oldEp?.id && cur.apiKey) {
      if (scoped && oldEp?.keyScope) {
        cur.apiKeys = { ...keyBag(cur), [oldEp.keyScope]: str(cur.apiKey) };
        delete cur.apiKey;
      } else if (!("apiKey" in b && str(b.apiKey)) && !requestedScope && !("apiKeys" in b)) {
        // 没声明 keyScope 的旧线路目录沿用原有 fail-closed 行为。
        delete cur.apiKey;
        keyCleared = true;
      }
      keyChanged = true;
    }
  }
  for (const k of ["endpoint", "defaultModel", "fastModel"]) if (k in b) { if (str(b[k])) cur[k] = str(b[k]); else delete cur[k]; }
  const currentScope = () => selectedEndpoint(cur, pre)?.keyScope || pre?.keyScope || "";
  const putScopedKey = (scope, value) => {
    cur.apiKeys = { ...keyBag(cur), [scope]: value };
    if (currentScope() === scope) delete cur.apiKey;
    keyChanged = true;
  };
  if (requestedScope && str(b.apiKey)) {
    const bad = keyPrefixError(requestedScope, str(b.apiKey));
    if (bad) return bad;
    putScopedKey(requestedScope, str(b.apiKey));
  } else if (!("apiKeys" in b) && str(b.apiKey)) {
    const scope = currentScope();
    if (scope && validScope(scope)) {
      const bad = keyPrefixError(scope, str(b.apiKey));
      if (bad) return bad;
      putScopedKey(scope, str(b.apiKey));
    } else { cur.apiKey = str(b.apiKey); keyChanged = true; }
  }
  for (const [scope, value] of Object.entries(incomingKeys)) if (!(requestedScope && scope === requestedScope)) putScopedKey(scope, value);
  if (b.clearKey && !requestedScope) {
    delete cur.apiKey;
    delete cur.apiKeys;
    for (const e of eps || []) if (e.keyScope) clearLegacyScopes.add(e.keyScope);
    keyCleared = true; keyChanged = true;
  }
  if (clearScopes.length) {
    const bag = keyBag(cur);
    for (const scope of clearScopes) {
      delete bag[scope];
      clearLegacyScopes.add(scope);
      if (currentScope() === scope) delete cur.apiKey;
    }
    if (Object.keys(bag).length) cur.apiKeys = bag; else delete cur.apiKeys;
    keyCleared = true; keyChanged = true;
  }
  // 图片随消息发（兼容兜底，见 inlineimg.mjs）：预置和自定义都能开
  if ("inlineImages" in b) { if (b.inlineImages === true) cur.inlineImages = true; else delete cur.inlineImages; }
  if (!PRESETS[id]) {
    for (const k of ["label", "baseUrl", "modelsUrl"]) if (k in b) cur[k] = str(b[k]);
    if ("authStyle" in b) cur.authStyle = b.authStyle === "x-api-key" ? "x-api-key" : "bearer";
    cur.modelsAuth = cur.authStyle || "bearer";
    // 上下文窗口（自己声明）：上游清单不报窗口、或者根本没清单时，默认/快速模型就按它算（#67）
    if ("contextWindow" in b) {
      const n = Number(b.contextWindow);
      if (b.contextWindow === null || b.contextWindow === "" || n === 0) delete cur.contextWindow;
      else if (Number.isInteger(n) && n >= 1024 && n <= 16777216) cur.contextWindow = n;
      else return { error: "bad_context_window", message: tz("上下文窗口填 1024 到 16777216 之间的整数，也可以写 256k、1m") };
    }
    // 另加的型号（接口卡「更多模型」）：[{ id, contextWindow }]，空数组 = 清掉
    if ("extraModels" in b) {
      const list = Array.isArray(b.extraModels) ? b.extraModels : null;
      if (!list || list.length > 64) return { error: "bad_extra_models", message: tz("更多模型最多 64 个") };
      for (const e of list) {
        const id = e && typeof e.id === "string" ? e.id.trim() : "", n = Number(e && e.contextWindow);
        if (!MODEL_ID_RE.test(id)) return { error: "bad_extra_models", message: tz("模型名不能有空格、逗号或控制字符，不超过 128 个字符：{id}", { id: String(e && e.id || "").slice(0, 40) }) };
        if (e.contextWindow && !(Number.isInteger(n) && n >= 1024 && n <= 16777216)) return { error: "bad_context_window", message: tz("上下文窗口填 1024 到 16777216 之间的整数，也可以写 256k、1m") };
      }
      const clean = extraModelsOf({ extraModels: list });
      if (clean.length) cur.extraModels = clean; else delete cur.extraModels;
    }
    if (!cur.label) cur.label = id;
    if (!/^https?:\/\//.test(cur.baseUrl || "")) return { error: "bad_baseUrl", message: tz("端点地址要以 http:// 或 https:// 开头") };
    cur.baseUrl = cur.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");   // claude 自己会补 /v1/messages
    if (b.clearProxy) delete cur.proxy;
    else if ("proxy" in b) {
      const rawProxy = str(b.proxy);
      if (rawProxy) {
        try { cur.proxy = normalizeProxyUrl(rawProxy); }
        catch (e) { return { error: "bad_proxy", message: e.message }; }
      } else if (!proxyHasAuth(cur.proxy)) {
        delete cur.proxy;
      }
    }
    if (cur.proxy) {
      let target;
      try { target = new URL(cur.baseUrl); }
      catch { return { error: "bad_baseUrl", message: tz("端点地址要以 http:// 或 https:// 开头") }; }
      if (isLoopbackHost(target.hostname) || isManagedBridgeProvider(id)) {
        return { error: "bad_proxy", message: `${tz("本地服务")} · proxy · ${tz("不支持")}` };
      }
    }
    // 改了端点（或模型清单）的来源、这次又没给新 Key：旧 Key 不能跟着送去新来源，清掉，要用户重新填（0.6.9 审计 P1-2）。
    // 对话与模型清单端点各自按 origin（协议+主机+端口）绑定比较：同源改路径不动 Key；
    // 两端点互换主机这种「集合整体没变、但各自接收方都变了」的情况也照样清
    const origin = (u) => { try { return new URL(u).origin; } catch { return u || ""; } };
    const prev = PROVIDERS_RAW.providers[id] || {};
    const newRecipient = origin(cur.baseUrl) !== origin(prev.baseUrl) ||
      origin(cur.modelsUrl || cur.baseUrl) !== origin(prev.modelsUrl || prev.baseUrl);
    if (!isNew && cur.apiKey && !("apiKey" in b && str(b.apiKey)) && newRecipient) {
      delete cur.apiKey;
      keyCleared = true;
    }
  }
  // 保留使用中的连接修改保护（审查 B01），为主接口与旧 *-plan 建立双向关联集合，覆盖单会话钉住与全局合并（active / SETTINGS.provider）两条路径。
  const conn = (v) => [v.apiKey, JSON.stringify(Object.entries(keyBag(v)).sort()), v.baseUrl, v.authStyle, v.endpoint, v.proxy].map((x) => String(x || "")).join("\0");
  const legacyIdsToClear = new Set([...clearLegacyScopes].map((scope) => {
    const m = MERGED_PLAN_SOURCES[id];
    return m && Object.keys(m.endpoints).some((epId) => PRESETS[id]?.endpoints?.find((e) => e.id === epId)?.keyScope === scope) ? m.legacy : null;
  }).filter(Boolean));
  const stagedLegacyUpdates = new Map();
  for (const legacyId of legacyIdsToClear) {
    const m = Object.values(MERGED_PLAN_SOURCES).find((x) => x.legacy === legacyId);
    const legacyRaw = PROVIDERS_RAW.providers[legacyId];
    if (!m || !legacyRaw) continue;
    const nextLegacy = { ...legacyRaw };
    let changed = false;
    for (const scope of clearLegacyScopes) {
      const epId = Object.keys(MERGED_PLAN_SOURCES[id]?.endpoints || {}).find((candidate) => PRESETS[id]?.endpoints?.find((e) => e.id === candidate)?.keyScope === scope);
      if (!epId || selectedEndpoint(legacyRaw, PRESETS[legacyId])?.id !== m.endpoints[epId]) continue;
      if (nextLegacy.apiKey != null) { delete nextLegacy.apiKey; changed = true; }
    }
    if (changed) stagedLegacyUpdates.set(legacyId, nextLegacy);
  }
  const simRawTable = { ...PROVIDERS_RAW.providers, [id]: cur };
  for (const [legacyId, nextLegacy] of stagedLegacyUpdates) simRawTable[legacyId] = nextLegacy;
  const changedIds = computeChangedProviderIds(id, isNew, PROVIDERS_RAW.providers, simRawTable, conn);
  if (changedIds.size > 0 && [...RUNS.values()].some((r) => !r.ended && changedIds.has(r.provider)))
    return { error: "busy", status: 409, message: tz("这一家正在用，等这一轮跑完再改地址或密钥。") };
  // 受管桥先持久化非秘密的旧/新指纹，再同步写接口；回调不接收密钥，HTTP 请求也不能提供它。
  const rollback = prepare?.(id), previous = PROVIDERS_RAW.providers[id];
  const previousLegacy = new Map();
  for (const [legacyId, nextLegacy] of stagedLegacyUpdates) {
    previousLegacy.set(legacyId, PROVIDERS_RAW.providers[legacyId]);
    PROVIDERS_RAW.providers[legacyId] = nextLegacy;
  }
  PROVIDERS_RAW.providers[id] = cur;
  try { saveProvidersRaw(); }
  catch (error) {
    if (previous === undefined) delete PROVIDERS_RAW.providers[id]; else PROVIDERS_RAW.providers[id] = previous;
    for (const [legacyId, legacyRaw] of previousLegacy) PROVIDERS_RAW.providers[legacyId] = legacyRaw;
    try { rollback?.(); } catch { log("[provider] 受管映射回滚未完成"); }
    throw error;
  }
  if (id === PROVIDER.id || PRESETS[id]?.mergedInto === PROVIDER.id) applyProvider();
  dropModelCache();   // 会话可能钉在不是全局的这家上：哪家改了都清，免得清单/窗口还是旧的
  if (keyCleared || keyChanged) clearKeyCache(id, id === PROVIDER.id);
  log(`[provider] 已保存 ${id}${keyChanged && anyIncomingKey ? "（含密钥）" : ""}`);
  return { ok: true, id, provider: providerView(id, PROVIDERS_CFG.providers[id]), ...(keyCleared ? { keyCleared: true } : {}),
    ...(plainRemote(cur.baseUrl) ? { plainHttp: true, warning: tz("这个地址是明文 http，密钥和对话内容会不加密地发到对方机器上；能用 https 就换成 https。") } : {}) };
}

function mergedActiveProvider(id) {
  const want = SETTINGS.provider && PROVIDERS_CFG.providers[SETTINGS.provider] ? SETTINGS.provider : PROVIDERS_CFG.active;
  return id === PROVIDER.id && PRESETS[want]?.mergedInto === id;
}
function providerAtScope(id, scope, rawTable = PROVIDERS_RAW.providers) {
  const pre = PRESETS[id];
  const configured = rawTable === PROVIDERS_RAW.providers ? PROVIDERS_CFG.providers[id] : (pre || rawTable[id] ? composeProvider(id, rawTable[id], rawTable) : null);
  if (!configured) return null;
  if (!scope) return rawTable === PROVIDERS_RAW.providers && mergedActiveProvider(id) ? PROVIDER : configured;
  if (!pre) return null;
  const ep = (pre.endpoints || []).find((e) => e.keyScope === scope);
  if (!ep) return pre.keyScope === scope && !pre.endpoints ? configured : null;
  const oldRaw = (rawTable && rawTable[id]) || {}, raw = { ...oldRaw };
  const oldEp = selectedEndpoint(oldRaw, pre);
  const lost = oldRaw.endpoint && !(pre.endpoints || []).some((e) => e.id === oldRaw.endpoint);
  if (raw.apiKey && (lost || oldEp?.id !== ep.id)) {
    if (!lost && oldEp?.keyScope) raw.apiKeys = { ...keyBag(oldRaw), [oldEp.keyScope]: String(raw.apiKey).trim() };
    delete raw.apiKey;
  }
  raw.endpoint = ep.id;
  return { ...composeProvider(id, raw, rawTable), id };
}
export async function testProvider(id, keyScope = "") {
  const scope = String(keyScope || "").trim();
  const v = providerAtScope(id, scope);
  if (!v) return { ok: false, message: tz(scope ? "密钥作用域不属于这家接口" : "没有这家厂商") };
  return probeProvider(v);
}

/** 自定义接口保存前或保存时按所填参数拉取模型清单；未重填密钥时仅在端点与清单同源未变时复用已存密钥 */
export async function discoverProviderModels(b = {}) {
  const str = (x) => (typeof x === "string" ? x.trim() : "");
  const id = b && b.id ? String(b.id) : "";
  const rawBase = str(b?.baseUrl), cleanBase = rawBase.replace(/\/+$/, "").replace(/\/v1$/, "");
  const modelsUrl = str(b?.modelsUrl), authStyle = b?.authStyle === "x-api-key" ? "x-api-key" : "bearer";
  let proxy = "";
  const rawProxy = str(b?.proxy);
  if (rawProxy) {
    try { proxy = normalizeProxyUrl(rawProxy); }
    catch (e) { return { ok: false, error: "bad_proxy", message: e.message }; }
  } else if (!b?.clearProxy && id && !PRESETS[id]) {
    const prev = PROVIDERS_RAW.providers[id] || {};
    if (prev.proxy && proxyHasAuth(prev.proxy)) proxy = tryNormalizeProxyUrl(prev.proxy);
  }
  let apiKey = str(b?.apiKey);
  if (!apiKey && id && !PRESETS[id]) {
    const prev = PROVIDERS_RAW.providers[id] || {};
    if (prev.apiKey) {
      const origin = (u) => { try { return new URL(u).origin; } catch { return u || ""; } };
      const sameOrigin = origin(cleanBase) && origin(cleanBase) === origin(prev.baseUrl) &&
        (/^data:/i.test(modelsUrl) || origin(modelsUrl || cleanBase) === origin(prev.modelsUrl || prev.baseUrl));
      if (!sameOrigin) return { ok: false, error: "key_host_changed", message: tz("换了主机，请先填写新地址的 API Key") };
      apiKey = str(prev.apiKey);
    }
  }
  return discoverModels({ baseUrl: rawBase, modelsUrl, authStyle, apiKey, proxy });
}

function ownConfiguredKey(id, v, rawTable = PROVIDERS_RAW.providers) {
  if (!v || v.login || v.endpointLost) return "";
  const explicit = !!(rawTable && rawTable[id]) || id !== BUILTIN_PROVIDER.id;
  return String(loadApiKey({ ...v, id, explicit }) || "").trim();
}

// 旧独立 Plan 的全局选择会合成主接口的 Plan 线路；钉在旧 ID 上的会话/项目若用户后来在主接口换了新 Plan Key，
// 先解析旧条目自身合法密钥来源（含内置 apiKeyEnv），仅在自身未配置且线路有效时按地区借用主接口对应 Plan 作用域密钥。
function withMergedPlanKey(id, v, rawTable = PROVIDERS_RAW.providers) {
  if (!v || v.endpointLost) return v;
  const own = ownConfiguredKey(id, v, rawTable);
  if (own) return String(v.apiKey || "").trim() ? v : { ...v, apiKey: own };
  const mainId = PRESETS[id]?.mergedInto;
  if (!mainId) return v;
  const scoped = providerAtScope(mainId, `${v.endpoint || "cn"}-plan`, rawTable);
  const scopedKey = scoped ? ownConfiguredKey(mainId, scoped, rawTable) : "";
  return scopedKey ? { ...v, apiKey: scopedKey } : v;
}

function billingTarget(id) {
  if (mergedActiveProvider(id)) {
    const k = keyOf(PROVIDER);
    return k && !String(PROVIDER.apiKey || "").trim() ? { ...PROVIDER, apiKey: k } : PROVIDER;
  }
  const v = PROVIDERS_CFG.providers[id];
  if (!v) return v;
  const merged = withMergedPlanKey(id, v);
  const own = ownConfiguredKey(id, merged);
  return own && !String(merged.apiKey || "").trim() ? { ...merged, apiKey: own } : merged;
}
function billingTargetAtScope(id, scope) {
  const scoped = providerAtScope(id, scope);
  if (!scoped) return null;
  const own = ownConfiguredKey(id, scoped);
  return own && !String(scoped.apiKey || "").trim() ? { ...scoped, apiKey: own } : scoped;
}
function billingInfo(id, force) {
  return queryBilling(id, billingTarget(id), force);
}

/** 一轮跑完补查余额（能查的平台），消费记录才连得上。
 *  平台扣费有延迟（DeepSeek 实测跑完 20 秒还没扣、几分钟后才扣），所以分几次查：30 秒、3 分钟、10 分钟。
 *  排定补查时固定当时的计费作用域与非敏感账户指纹，回调触发时按原作用域重核有效配置，避免同 ID 切线路后补查目标漂移。 */
const billPending = new Map();
export function billAfterRun(id) {
  const v = billingTarget(id);
  const k = v ? billKind(v, id) : { kind: "none" };
  if (!v || k.kind === "none" || !String(v.apiKey || "").trim()) return;
  const snapScope = !PRESETS[id]?.mergedInto
    ? (PRESETS[id]?.endpoints?.find((e) => e.id === v.endpoint)?.keyScope || PRESETS[id]?.keyScope || "")
    : "";
  const snapKey = String(v.apiKey || "").trim();
  const snapBase = String(v.baseUrl || "");
  const acctFp = crypto.createHash("sha256").update(`${snapBase}\0${snapKey}`).digest("hex").slice(0, 16);
  const timerSlot = `${id}\0${k.kind}\0${acctFp}`;
  const notifyId = canonBillId(id);
  for (const t of billPending.get(timerSlot) || []) clearTimeout(t);
  const resolveStillValidTarget = () => {
    const cur = snapScope ? billingTargetAtScope(id, snapScope) : billingTarget(id);
    if (!cur || String(cur.baseUrl || "") !== snapBase || String(cur.apiKey || "").trim() !== snapKey) return null;
    return cur;
  };
  // 查完推一条 billing，顶栏和用量页跟着更新；最后一拍结束后若槽位未被新批次替换则自动清出 Map 防累积。
  const done = () => publish({ type: "billing", id: notifyId, rawId: id });
  const delays = [30e3, 180e3, 600e3];
  const batch = [];
  delays.forEach((ms, idx) => {
    const t = setTimeout(() => {
      if (idx === delays.length - 1 && billPending.get(timerSlot) === batch) {
        billPending.delete(timerSlot);
      }
      const target = resolveStillValidTarget();
      if (!target) return;
      queryBilling(id, target, true).then(done).catch(() => { /* 下次定时查询重试 */ });
    }, ms);
    t.unref?.();
    batch.push(t);
  });
  billPending.set(timerSlot, batch);
}

export const KEY_FILE = path.join(CFG.home, ".cache", "ccapp-key");
/** 接口删掉后清掉它留在 .cache 里的密钥文件（FIND-052）：按 id 一份、终端一份；
 *  正在用的那家文件名不带 id，删的是当前接口时也要清（否则已删接口的 Key 一直留在盘上）。 */
export function clearKeyCache(id, active) {
  const safe = String(id).replace(/[^\w.-]/g, "_");
  const files = [KEY_FILE + "-" + safe, KEY_FILE + "-term-" + safe];
  if (active) files.push(KEY_FILE);
  for (const f of files) { try { fs.unlinkSync(f); } catch { /* 可能从未生成过 */ } }
}

export let PROVIDER = BUILTIN_PROVIDER;

/** 逐级回落取密钥：生效厂商自带 → 环境变量 → 历史配置文件 */
let seedKey = null;
function loadApiKey(p) {
  if (!p || p.login) return null;
  if (p.endpointLost) return null;   // 线路失配：哪把 Key 都不带（196-凭据.1）
  if (p.apiKey) return String(p.apiKey).trim();

  // 显式配置过的厂商（ccapp-providers.json 里有它一条），密钥就只认它自己那一条。
  // ⚠️ 这里的"留空"是**故意的**，不是"没配"：官方账户条目留空 = 不注入任何密钥，
  //    让 claude 用 ~/.claude/.credentials.json 里的登录态。
  //    以前没有这道闸，留空会一路回落到 ccapp-config.json —— 那里面躺的是 DeepSeek 的钥匙，
  //    于是切到官方账户时被注成 ANTHROPIC_API_KEY（它优先级高于登录态），
  //    拿 DeepSeek 钥匙打 api.anthropic.com，全网 401。
  if (p && p.explicit) {
    // apiKeyEnv 只认内置厂商的（地址是我们定的）；自定义接口的配置能分享导入，填个别的变量名就把网关环境里的值送去它的地址（v0513b 低-1）
    if (p.apiKeyEnv && !p.custom && /^[A-Z][A-Z0-9_]{0,63}$/.test(p.apiKeyEnv) && process.env[p.apiKeyEnv]) return String(process.env[p.apiKeyEnv]).trim();
    return null;                     // 不注入 = 登录态原样透传
  }

  if (process.env.ANTHROPIC_AUTH_TOKEN) return process.env.ANTHROPIC_AUTH_TOKEN;
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;

  for (const f of [PATHS.config, path.join(CFG.home, "ccapp-seed.json")]) {
    try {
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      const k = j.apiKey || j.API_KEY || j.token || j.DEEPSEEK_API_KEY;
      if (k) return k;
    } catch {}
  }
  // 共享区的种子只给开发端（claude-apk）用：cccodroid 从不往那里放密钥，却会在没配密钥时去读 ——
  // 别的应用往那里写一把自己的 key，用户的对话就全走它的账、它在控制台看得到全部提示词（审查 中6）。
  // 显式给了 CCAPP_SEED 的照旧
  if (PREFIX && !process.env.CCAPP_SEED) return null;
  try {
    const j = JSON.parse(fs.readFileSync(SEED_FILE, "utf8"));
    const k = j.apiKey || j.API_KEY || j.token || j.DEEPSEEK_API_KEY;
    if (k) {
      seedKey = k;
      return k;
    }
  } catch { /* 未配置共享种子 */ }
  return null;
}
export function initializeProviderFiles() {
  if (llamaKeyPending && writeAtomic(LLAMA_KEY_FILE, LLAMA_KEY + "\n")) llamaKeyPending = false;
  if (seedKey && seedKey === API_KEY) {
    const k = seedKey;
      try {
        fs.mkdirSync(path.dirname(PATHS.config), { recursive: true });
        fs.writeFileSync(PATHS.config, JSON.stringify({ apiKey: k }, null, 2), { mode: 0o600 });
        log(`[key] 已从共享位置导入密钥到私有目录`);
        // 导完立刻把共享区那份清空 —— 明文密钥不该在 /sdcard 上多留一秒，
        // 那是任何有存储权限的应用都读得到的地方。密钥已进私有目录，清空不影响使用。
        try {
          fs.writeFileSync(SEED_FILE, "{}");
          log(`[key] 已清空共享区的 seed 文件 ${SEED_FILE}`);
        } catch (e) { log(`[key] 共享区清空失败（不影响使用）: ${e.message}`); }
      } catch (e) { log(`[key] 私有目录写入失败: ${e.message}`); }
    seedKey = null;
  }
}

export let API_KEY = null;   // 在 SETTINGS 载入后按「生效厂商」解析
/** 按 id 取一家（0.3.16 起各会话可以用不同的接口）：生效的那家直接给 PROVIDER；配置里没有的给 null */
export function providerById(id) {
  if (!id || id === PROVIDER.id) return PROVIDER;
  if (PROVIDERS_CFG && PROVIDERS_CFG.providers[id]) return pickProvider(id);
  return id === BUILTIN_PROVIDER.id ? BUILTIN_PROVIDER : null;
}
/** 各家能不能用（有钥匙 / 走登录 / 本机），给输入栏的模型面板按接口分组用。钥匙本身不出网关 */
export function providerBrief() {
  const ids = (PROVIDERS_CFG ? Object.keys(PROVIDERS_CFG.providers) : [BUILTIN_PROVIDER.id]).filter((id) => !PROVIDERS_CFG?.providers[id]?.legacyHidden);
  if (!ids.includes(PROVIDER.id)) ids.unshift(PROVIDER.id);
  return ids.map((id) => {
    const p = providerById(id);
    return p && { id, label: p.label || id, labelEn: p.labelEn || "", login: !!p.login, local: !!p.local,
      nativeModels: !!p.nativeModels, usable: !!(p.login || p.local || keyOf(p)), active: id === PROVIDER.id,
      keyMode: keyOf(p) ? "key" : p.login ? "login" : "none", defaultModel: p.defaultModel || null };
  }).filter(Boolean);
}
/** 这一家的密钥：生效的那家用已解析好的 API_KEY，别家现取（同样的回落规则，见 loadApiKey） */
export function keyOf(p) {
  if (!p || p === PROVIDER) return API_KEY;
  if (p.id === PROVIDER.id && !p.apiKey && !p.apiKeyEnv) return API_KEY;
  return loadApiKey(p);
}

/** 应用当前厂商：更新上游与密钥。
 *  模型清单缓存无需在此清除 —— 缓存按作用域和接口配置指纹存取（model-cache.mjs），
 *  换厂商自然对不上。 */
export function applyProvider() {
  PROVIDER = resolveProvider();
  CFG.upstream = PROVIDER.baseUrl || BUILTIN_PROVIDER.baseUrl;
  API_KEY = loadApiKey(PROVIDER);
}

// PERM_MODES 挪到 config.mjs：settings.mjs 加载时就要用，放这里会因循环依赖在单独导入时撞上暂时性死区（审查 10-30 v0.5.12 低5）
export { PERM_MODES } from "./config.mjs";

// id / explicit 放最后：条目里自带的同名字段不能盖过它们（见 composeProvider）
function pickProvider(id) {
  const base = withMergedPlanKey(id, PROVIDERS_CFG.providers[id]);
  return { ...base, id, explicit: !!PROVIDERS_RAW.providers[id] || id !== BUILTIN_PROVIDER.id };
}
// 旧全局 active / SETTINGS.provider 指向独立 Plan 时，新全局选择显示主接口的对应 Plan 线路。
// 会话里已经钉住的旧 id 不走这里，providerById(oldId) 仍返回旧兼容条目。
function mergedGlobalProvider(id, rawTable = PROVIDERS_RAW.providers) {
  const legacyPre = PRESETS[id], mainId = legacyPre && legacyPre.mergedInto;
  if (!mainId || !PRESETS[mainId]) return null;
  const legacyRaw = (rawTable && rawTable[id]) || {};
  const legacyEp = selectedEndpoint(legacyRaw, legacyPre);
  const targetEndpoint = `${legacyEp?.id || "cn"}-plan`;
  const mainPre = PRESETS[mainId], oldMainRaw = (rawTable && rawTable[mainId]) || {};
  const mainRaw = { ...oldMainRaw };
  // 不能把主接口原来的按量 apiKey 连同 endpoint 一起改写为 Plan；先归档到原作用域。
  if (mainRaw.apiKey) {
    const oldMainEp = selectedEndpoint(oldMainRaw, mainPre);
    if (oldMainEp?.keyScope) mainRaw.apiKeys = { ...keyBag(oldMainRaw), [oldMainEp.keyScope]: strKey(mainRaw.apiKey) };
    delete mainRaw.apiKey;
  }
  mainRaw.endpoint = targetEndpoint;
  if (!oldMainRaw.defaultModel && legacyRaw.defaultModel) mainRaw.defaultModel = legacyRaw.defaultModel;
  if (!oldMainRaw.fastModel && legacyRaw.fastModel) mainRaw.fastModel = legacyRaw.fastModel;
  const composed = { ...composeProvider(mainId, mainRaw, rawTable), id: mainId, explicit: true };
  if (!strKey(composed.apiKey)) {
    // 兼容全局 active 或 SETTINGS.provider 指向仅通过内置 apiKeyEnv 提供密钥的旧 *-plan 条目
    const legacyComposed = composeProvider(id, legacyRaw, rawTable);
    const legacyOwn = ownConfiguredKey(id, legacyComposed, rawTable);
    if (legacyOwn) composed.apiKey = legacyOwn;
  }
  return composed;
}

function computeChangedProviderIds(id, isNew, beforeTable, afterTable, rawConnFn = null) {
  const related = new Set([id]);
  if (MERGED_PLAN_SOURCES[id]?.legacy && PRESETS[MERGED_PLAN_SOURCES[id].legacy]) {
    related.add(MERGED_PLAN_SOURCES[id].legacy);
  }
  if (PRESETS[id]?.mergedInto && PRESETS[PRESETS[id].mergedInto]) {
    related.add(PRESETS[id].mergedInto);
  }
  const activeGlobalChoice = (table) => {
    const want = SETTINGS.provider;
    if (want && (PRESETS[want] || table[want])) return want;
    const a = PROVIDERS_RAW.active;
    if (a && (PRESETS[a] || table[a])) return a;
    return "";
  };
  const effSnap = (cid, table) => {
    if (!PRESETS[cid] && !table[cid]) return "";
    const composed = composeProvider(cid, table[cid], table);
    const merged = withMergedPlanKey(cid, composed, table);
    const effKey = ownConfiguredKey(cid, merged, table);
    let snap = [effKey, merged.baseUrl, merged.authStyle, merged.endpoint, merged.proxy].map((x) => String(x || "")).join("\0");
    const gChoice = activeGlobalChoice(table);
    if (gChoice && PRESETS[gChoice]?.mergedInto === cid) {
      const mg = mergedGlobalProvider(gChoice, table);
      const mgKey = mg ? ownConfiguredKey(cid, mg, table) : "";
      snap += "\nGLOBAL:" + [mgKey, mg?.baseUrl, mg?.authStyle, mg?.endpoint, mg?.proxy].map((x) => String(x || "")).join("\0");
    }
    return snap;
  };
  const changed = new Set();
  if (!isNew && rawConnFn && rawConnFn(beforeTable[id] || {}) !== rawConnFn(afterTable[id] || {})) {
    changed.add(id);
  }
  for (const cid of related) {
    if (isNew && cid === id) continue;
    if (effSnap(cid, beforeTable) !== effSnap(cid, afterTable)) {
      changed.add(cid);
    }
  }
  return changed;
}
const strKey = (v) => String(v || "").trim();
/** 生效厂商：设置里的 provider 优先，其次配置文件 active，最后内置兜底 */
function resolveProvider() {
  const want = SETTINGS.provider;
  if (PROVIDERS_CFG) {
    // explicit=true：这个厂商是配置文件里显式写着的 —— 它的密钥只认自己那一条，
    // 不再往历史配置回落（见 loadApiKey 里那段血泪注释）。
    // explicit：密钥只认这条自己的，不往历史配置回落。唯一例外是老版 DeepSeek ——
    // 它的密钥可能还躺在 ccapp-config.json 里、配置文件里没它这一条。
    // （官方账户条目绝不能回落：那会把 DeepSeek 的钥匙注成 ANTHROPIC_API_KEY，见 loadApiKey）
    const pick = pickProvider;
    if (want && PROVIDERS_CFG.providers[want]) return mergedGlobalProvider(want) || pick(want);
    const a = PROVIDERS_CFG.active;
    if (a && PROVIDERS_CFG.providers[a]) return mergedGlobalProvider(a) || pick(a);
  }
  return BUILTIN_PROVIDER;
}

// ── 路由：/api/key /api/providers /api/providers/save /api/providers/delete /api/providers/test /api/billing ──
export async function routeProviders(req, res, u, p) {
  // 老接口：只存密钥。新界面走 /api/providers/save
  if (req.method === "POST" && p === "/api/key") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const k = String(b.apiKey || "").trim();
    if (!k) return sendJson(res, 400, { error: "empty" });
    const r = upsertProvider(b.provider ? String(b.provider) : PROVIDER.id, { apiKey: k });
    return sendJson(res, r.error ? r.status || 400 : 200, r);
  }
  // ── 厂商列表（供界面切换用）──
  if (req.method === "GET" && p === "/api/providers") {
    const list = Object.entries(PROVIDERS_CFG.providers).filter(([, v]) => !v.legacyHidden).map(([id, v]) => providerView(id, v));
    return sendJson(res, 200, {
      active: PROVIDER.id,
      configFile: PROVIDERS_FILE,
      configFound: fs.existsSync(PROVIDERS_FILE),
      providers: list,
    });
  }
  // 存一家：预置厂商只收密钥 / 线路 / 默认模型；自定义厂商收全部字段，id 为空就新建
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
    const previous = PROVIDERS_RAW.providers[id];
    if (!PRESETS[id] && !previous) return sendJson(res, 404, { error: "unknown provider" });
    const simAfterDel = { ...PROVIDERS_RAW.providers };
    delete simAfterDel[id];
    const delAffected = computeChangedProviderIds(id, false, PROVIDERS_RAW.providers, simAfterDel, null);
    delAffected.add(id);
    if ([...RUNS.values()].some((r) => !r.ended && delAffected.has(r.provider)))
      return sendJson(res, 409, { error: "busy", message: tz("这一家正在用，等这一轮跑完再删。") });
    const wasActive = id === PROVIDER.id;   // 在 applyProvider() 换掉当前厂商之前记下
    // 预置厂商删不掉，只清空用户字段（密钥等）；自定义的整条删掉
    delete PROVIDERS_RAW.providers[id];
    const resetSettings = !PRESETS[id] && SETTINGS.provider === id;
    try {
      saveProvidersRaw();
    } catch (e) {
      // 写盘失败：把它放回内存里的原始表，和磁盘（没变）保持一致；这样再删一次还是这家，不会 404，
      // 也不会被之后保存别的接口时顺手写死（#122-5）
      if (previous === undefined) delete PROVIDERS_RAW.providers[id]; else PROVIDERS_RAW.providers[id] = previous;
      throw e;
    }
    if (resetSettings) updateSettings({ provider: null, model: null }, { keepOnFailure: true });   // 接口已经删掉了；设置即使没写进去，加载时也会按「那家不在了」回落
    applyProvider();
    dropModelCache();
    // claude 每次要钥匙都读 .cache 里的密钥文件；接口都删了，缓存不能继续留着（FIND-052）
    try { clearKeyCache(id, wasActive); }
    catch (e) { log(`[provider] 清理密钥缓存失败：${e.message}`); }
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/providers/test") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    return sendJson(res, 200, await testProvider(String(b.id || PROVIDER.id), String(b.keyScope || "")));
  }
  if (req.method === "POST" && p === "/api/providers/models") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    return sendJson(res, 200, await discoverProviderModels(b));
  }
  if (req.method === "GET" && p === "/api/billing") {
    return sendJson(res, 200, await billingInfo(String(u.searchParams.get("id") || PROVIDER.id), u.searchParams.get("refresh") === "1"));
  }
  return NEXT;
}

// 设置已在 settings-store.mjs 载入；本模块的变量此时都已初始化，在这里解析生效厂商（原来在 settings.mjs 顶层调，单独导入时会撞死区）
applyProvider();
export const _billForTest = { ...billingForTest, billingInfo };   // 只给测试用
export const _providerForTest = { composeProvider, PRESETS, providerAtScope };
