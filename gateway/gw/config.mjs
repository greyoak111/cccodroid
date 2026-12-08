import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Node 26 跨平台保护（Windows 上 process.getuid 可能不存在）
export const myUid = () => (typeof process.getuid === "function" ? process.getuid() : 0);

/** OpenPGP 验签模块：打包时拷进 app/bin；仓库里（开发布局、测试）在 devkit/。找不到就抛错，调用方不许放行 */
export async function loadPgp() {
  for (const f of [path.join(HERE, "bin", "pgp.mjs"), path.join(HERE, "..", "devkit", "pgp.mjs")]) {
    if (fs.existsSync(f)) return import(f);
  }
  throw new Error("pgp.mjs not found");
}

// ── 路径与配置 ────────────────────────────────────────────────────────
export const CFG = {
  runtime: process.env.CCAPP_RUNTIME || path.join(HERE, "..", "runtime"),
  home: process.env.CCAPP_HOME || process.env.HOME || process.env.USERPROFILE || HERE,
  workspace: process.env.CCAPP_WORKSPACE || path.join(HERE, "..", "workspace"),
  shared: process.env.CCAPP_SHARED || "",
  port: Number(process.argv[2] || process.env.CCAPP_PORT || 8790),
  host: process.env.CCAPP_HOST || "127.0.0.1",
  upstream: "https://daily-cloudcode-pa.googleapis.com",
  model: "gemini-4-neon",
  fastModel: "gemini-3.8-flash",
};

// 会话 / 目录 / 技能标识符安全正则（防路径穿越与原型污染）
export const SID_RE = /^(?!\.+$)(?!(__proto__|constructor|prototype)$)[A-Za-z0-9._-]{1,200}$/;

// 前缀布局（cccodroid）：工具链是原生 Termux 前缀，agy 是官方原版 Android arm64 原生二进制
export const PREFIX = process.env.CCAPP_PREFIX || "";
export const NO_BRIDGE = !!PREFIX || process.env.CCAPP_NO_BRIDGE === "1";

const agyBase = path.join(CFG.home, ".local/share/cccodroid/agy");
const geminiDir = path.join(CFG.home, ".gemini");
const agyCli = path.join(geminiDir, "antigravity-cli");

export const PATHS = {
  agyBase,
  agy: process.env.CCAPP_AGY || path.join(agyBase, "current/agy"),
  loader: process.env.CCAPP_LOADER || path.join(CFG.runtime, "glibc", "lib", "ld-linux-aarch64.so.1"),
  glibcLib: process.env.CCAPP_GLIBC_LIB || path.join(CFG.runtime, "glibc", "lib"),
  preload: process.env.CCAPP_AGY_PRELOAD || process.env.CCAPP_CLAUDE_PRELOAD || "",
  enosysRun: process.env.CCAPP_ENOSYS_RUN || (process.env.CCAPP_NATIVE_LIB ? path.join(process.env.CCAPP_NATIVE_LIB, "libccenosysrun.so") : ""),
  node: path.join(CFG.runtime, "node", "node"),
  nodeLib: path.join(CFG.runtime, "node", "lib"),
  web: path.join(HERE, "web"),
  toolchain: process.env.CCAPP_TOOLCHAIN || path.join(CFG.home, "..", "toolchain"),
  bridge: path.join(HERE, "localbridge.mjs"),
  geminiDir,
  agyCli,
  projects: path.join(agyCli, "conversations"),
  summariesDb: path.join(agyCli, "conversation_summaries.db"),
  agySettings: path.join(agyCli, "settings.json"),
  agyHooks: path.join(agyCli, "hooks.json"),
  mcpConfig: path.join(geminiDir, "config/mcp_config.json"),
  skillsDir: path.join(geminiDir, "skills"),
  commandsDir: path.join(geminiDir, "commands"),
  hooksDir: path.join(geminiDir, "hooks"),
  pluginsDir: path.join(geminiDir, "plugins"),
  config: path.join(CFG.home, "ccapp-config.json"),
  settings: path.join(CFG.home, "ccapp-settings.json"),
  providers: path.join(CFG.home, "ccapp-providers.json"),
  names: path.join(CFG.home, "ccapp-session-names.json"),
  pins: path.join(CFG.home, "ccapp-pins.json"),
  sessModels: path.join(CFG.home, "ccapp-session-models.json"),
  windows: path.join(CFG.home, "ccapp-model-windows.json"),
  modelsCache: path.join(CFG.home, "ccapp-models-cache.json"),
  seed: process.env.CCAPP_SEED || path.join(CFG.home, "seed.json"),
  tokenFile: process.env.CCAPP_TOKEN_FILE || path.join(CFG.home, ".gateway-token"),
  logFile: process.env.CCAPP_LOG || path.join(CFG.home, "gateway.log"),
};

// 给 glibc 程序 --preload 的库（冒号分隔）。经加载器时 Env.java 给的是 seccomp-enosys.so + exec-shim.so
export const GLIBC_PRELOAD = process.env.CCAPP_GLIBC_PRELOAD || (PATHS.preload && fs.existsSync(PATHS.preload) ? PATHS.preload : "");

/** glibc 进程的环境：摘掉 LD_PRELOAD */
export function glibcEnv(env = process.env) {
  const e = { ...env };
  delete e.LD_PRELOAD;
  delete e.CCAPP_SELF_EXE;
  return e;
}

// ── 测试模式 ──────────────────────────────────────────────────────────
export const LIVE = process.env.CCAPP_TEST !== "1";

// ── 工具函数 ──────────────────────────────────────────────────────────
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, "0");
export const logTime = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};
const LOG_FILE = PATHS.logFile;
export const noCred = (s) => String(s ?? "")
  .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1***@")
  .replace(/([?&](?:key|api_?key|token|access_token|auth|sig|signature|password|secret)=)[^&\s"']+/gi, "$1***")
  .replace(/\b(sk-(?:ant-)?[A-Za-z0-9_-]{4})[A-Za-z0-9_-]{8,}/g, "$1***")
  .replace(/\b(gh[pousr]_)[A-Za-z0-9]{8,}/g, "$1***")
  .replace(/\b(tp-|xai-|hf_|glpat-|AIza)([A-Za-z0-9_-]{4})[A-Za-z0-9_-]{8,}/g, "$1$2***")
  .replace(/\b((?=[A-Za-z]*\d)[A-Za-z0-9]{4})[A-Za-z0-9]{2,}\.[A-Za-z0-9]{10,}\b/g, "$1***")
  .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, "$1***")
  .replace(/(x-api-key["']?\s*[:=]\s*["']?)[^\s"',}]{8,}/gi, "$1***");

const LOG_MAX = 4 << 20;
let logSize = -1;
export const log = (...a) => {
  let line = noCred(`[${logTime()}] ${a.join(" ")}`);
  if (!LIVE) return;
  if (line.length > 4000) line = line.slice(0, 4000) + " …";
  console.log(line);
  try {
    if (logSize < 0) logSize = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE).size : 0;
    if (logSize > LOG_MAX) { fs.renameSync(LOG_FILE, LOG_FILE + ".1"); logSize = 0; }
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line + "\n");
    logSize += Buffer.byteLength(line) + 1;
  } catch {}
};

// ── 提示语的多语言 ────────────────────────────────────────────────────
const TZ_SEEN = new Map();
const tzFill = (k, v) => (v ? k.replace(/\{(\w+)\}/g, (m, n) => (n in v ? String(v[n]) : m)) : k);
export function tz(k, v) {
  const s = tzFill(k, v);
  TZ_SEEN.delete(s); TZ_SEEN.set(s, [k, v || null]);
  if (TZ_SEEN.size > 300) TZ_SEEN.delete(TZ_SEEN.keys().next().value);
  return s;
}
const LANG_DICTS = new Map();
export let LAST_LANG = "zh";
let LANG_READ = null;
export function setLangReader(fn) { LANG_READ = typeof fn === "function" ? fn : null; LANG_DICTS.clear(); }
const DEPLOYED = fs.existsSync(path.join(HERE, "FILES"));
function langDict(code) {
  if (!/^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(code)) return null;
  if (!LANG_DICTS.has(code)) {
    const rel = `web/lang-${code}.js`;
    if (DEPLOYED && !LANG_READ) return null;
    let d = null;
    try {
      const buf = LANG_READ ? LANG_READ(rel) : fs.readFileSync(path.join(HERE, rel));
      if (!buf) log(`⚠️ [应用文件] ${rel} 和安装包对不上，不用这份词典`);
      else {
        const sb = { window: {} };
        vm.runInNewContext(buf.toString("utf8"), sb, { timeout: 2000 });
        d = (sb.window.I18N_DICT || {})[code] || null;
      }
    } catch {}
    LANG_DICTS.set(code, d);
  }
  return LANG_DICTS.get(code);
}
export function reqLang(req) {
  const l = String((req && req.headers && req.headers["x-cc-lang"]) || "");
  if (/^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(l)) LAST_LANG = l;
  return LAST_LANG;
}
export function tr(lang, msg) {
  if (typeof msg !== "string" || !lang || lang === "zh") return msg;
  const hit = TZ_SEEN.get(msg) || [msg, null];
  for (const c of lang === "en" ? ["en"] : [lang, "en"]) {
    const d = langDict(c), x = d && d[hit[0]];
    if (x === undefined || x === null) continue;
    try { return typeof x === "function" ? String(x(hit[1] || {})) : tzFill(String(x), hit[1]); } catch {}
  }
  return msg;
}

export const PERM_MODES = ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"];
export const WIDE_PERM_MODES = ["bypassPermissions", "auto", "dontAsk"];

export function acpModeOf(permMode) {
  if (permMode === "acceptEdits") return "accept-edits";
  if (permMode === "plan") return "plan";
  return "default";
}

export function fromAcpMode(acpMode) {
  const m = String(acpMode || "").trim();
  if (m === "accept-edits" || m === "acceptEdits") return "acceptEdits";
  if (m === "plan") return "plan";
  if (PERM_MODES.includes(m)) return m;
  return "default";
}

export function permModeAction(behavior, mode, runPermMode) {
  if (behavior !== "allow" || !mode || !PERM_MODES.includes(mode)) return "none";
  if (!WIDE_PERM_MODES.includes(mode)) return "global";
  return mode === runPermMode ? "run" : "none";
}
