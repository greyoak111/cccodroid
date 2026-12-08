// Antigravity CLI 进程控制、环境构建、loader 适配、安全模式、敏感操作守卫与 ACP 通信基座。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn, spawnSync } from "node:child_process";
import { CFG, HERE, PATHS, PREFIX, PERM_MODES, log, myUid, tz } from "./config.mjs";
import { SETTINGS } from "./settings-store.mjs";
import { PROVIDER, LLAMA_KEY, keyOf, endpointOf } from "./providers.mjs";
import { agySeal, resolveAgyBinary } from "./agyseal.mjs";
import { gwRuntimeBlocked } from "./gwpin.mjs";
import { writeAtomic } from "./statefile.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { APP, checkAppFiles } from "./appfiles.mjs";
import { RUNS } from "./runs.mjs";
import { ensureManagedBridge, hasManagedBridgeRegistration } from "./managed-bridge.mjs";
import { breachWrite, judge } from "../guard/cc-guard.mjs";

const GUARD_SCRIPT = path.join(HERE, "guard", "cc-guard.mjs");
const BREACH_SRC = path.join(HERE, "gw", "breach.mjs");
const BAD = Symbol("bad");
function appText(app, rel, file) {
  if (app) { const b = app.code(rel); return b ? b.toString("utf8") : BAD; }
  try { return fs.readFileSync(file, "utf8"); } catch { return null; }
}
export function guardSource(app = APP) {
  const src = appText(app, "guard/cc-guard.mjs", GUARD_SCRIPT);
  if (src === BAD) return BAD;
  if (src == null) return null;
  const br = appText(app, "gw/breach.mjs", BREACH_SRC);
  if (br === BAD) return BAD;
  return (br || "").replace(/^export /gm, "") + "\n" + src.replace(/^#!.*\r?\n/, "") + "\nrunHook();\n";
}
const KEY_FILE = path.join(CFG.home, ".cache", "ccapp-key");
const SAFE_FILE = () => path.join(CFG.home, ".ccapp-safe-mode");

export const BASH_PATH = PREFIX ? path.join(PREFIX, "bin", "bash") : "/bin/bash";
const ENOSYS_RUN = process.env.CCAPP_ENOSYS_RUN || (process.env.CCAPP_NATIVE_LIB ? path.join(process.env.CCAPP_NATIVE_LIB, "libccenosysrun.so") : "");
const BIONIC_PRELOAD = process.env.CCAPP_BIONIC_PRELOAD || "";
const LOADER_RUN = process.env.CCAPP_LOADER_RUN || (process.env.CCAPP_NATIVE_LIB ? path.join(process.env.CCAPP_NATIVE_LIB, "libccrun.so") : "");
const LOADER_BIN = process.env.CCAPP_LOADER_BIN || (PREFIX ? path.join(path.dirname(PREFIX), "loader-bin") : "");
const LOADER_BIN_CORE = ["bash", "sh", "git", "rg", "python3", "python", "node", "npm", "npx", "curl", "make", "cmake", "ninja", "7z", "7zz", "tar", "unzip", "agy", "priv", "xdg-open"];
const loaderBinCache = new Map();

export const EXTRA_ENV_DENY = new Set([
  "PATH", "HOME", "TMPDIR", "SHELL", "PREFIX", "LD_PRELOAD", "LD_LIBRARY_PATH",
  "CCAPP_TOKEN", "CCAPP_TOKEN_FILE", "CCAPP_PRIV_SOCK", "CCAPP_PRIV_SESS",
  "NODE_OPTIONS", "CCAPP_RUN", "AGY_DISABLE_TELEMETRY",
]);

export function ensureLoaderBin(envLike = process.env, { extraDirs = [] } = {}) {
  const execMode = envLike.CCAPP_EXEC || "";
  const loaderRun = envLike.CCAPP_LOADER_RUN || LOADER_RUN;
  const loaderBin = envLike.CCAPP_LOADER_BIN || LOADER_BIN;
  if (execMode !== "loader" || !loaderRun || !loaderBin || !fs.existsSync(loaderRun)) return "";

  const scanDirs = [
    envLike.CCAPP_BIN && path.join(envLike.CCAPP_BIN, "..", "pre"),
    PREFIX && path.join(PREFIX, "bin"),
    path.join(CFG.home, ".cccodroid", "bin"),
    envLike.CCAPP_BIN || path.join(HERE, "bin"),
    ...extraDirs,
  ].filter(Boolean);

  const curMtimes = new Map();
  for (const d of scanDirs) {
    try { curMtimes.set(d, fs.statSync(d).mtimeMs); } catch { curMtimes.set(d, -1); }
  }
  const hit = loaderBinCache.get(loaderBin);
  if (hit && hit.target === loaderRun && fs.existsSync(path.join(loaderBin, "bash")) && hit.mtimes.size === curMtimes.size) {
    let same = true;
    for (const [d, mt] of curMtimes) { if (hit.mtimes.get(d) !== mt) { same = false; break; } }
    if (same) return loaderBin;
  }

  try {
    fs.mkdirSync(loaderBin, { recursive: true, mode: 0o700 });
    const want = new Set(LOADER_BIN_CORE);
    for (const d of scanDirs) {
      let ents;
      try { ents = fs.readdirSync(d); } catch { continue; }
      for (const name of ents) {
        if (!name || name === "." || name === ".." || name.includes("/") || name.startsWith(".")) continue;
        try {
          const st = fs.statSync(path.join(d, name));
          if (!st.isFile() || (st.mode & 0o111) === 0) continue;
        } catch { continue; }
        want.add(name);
      }
    }
    const existing = new Set();
    try { for (const name of fs.readdirSync(loaderBin)) existing.add(name); } catch {}
    for (const name of want) {
      const link = path.join(loaderBin, name);
      let ok = false;
      if (existing.has(name)) {
        try { ok = fs.readlinkSync(link) === loaderRun; } catch {}
      }
      if (!ok) {
        try { fs.unlinkSync(link); } catch {}
        try { fs.symlinkSync(loaderRun, link); } catch {}
      }
    }
    for (const name of existing) {
      if (want.has(name) || name.startsWith(".")) continue;
      try { fs.unlinkSync(path.join(loaderBin, name)); } catch {}
    }
    loaderBinCache.set(loaderBin, { target: loaderRun, mtimes: curMtimes });
    return loaderBin;
  } catch (e) {
    log(`[loader-bin] 准备跳板目录失败: ${e.message}`);
    return "";
  }
}

export function ensureShell() {
  const lb = ensureLoaderBin(process.env);
  if (lb && fs.existsSync(path.join(lb, "bash"))) return path.join(lb, "bash");
  if (fs.existsSync(BASH_PATH)) return BASH_PATH;
  return process.env.SHELL || "/bin/sh";
}

export { currentModelInfo } from "./models.mjs";

export function agyVersion(_need = "") {
  try {
    const dir = path.dirname(fs.realpathSync(PATHS.agy));
    return fs.readFileSync(path.join(dir, ".version"), "utf8").trim();
  } catch { return ""; }
}

// ── 安全模式 ──
var SAFE_MODE_HOOKS;
export function onSafeModeChange(fn) {
  SAFE_MODE_HOOKS ||= [];
  if (typeof fn === "function" && !SAFE_MODE_HOOKS.includes(fn)) SAFE_MODE_HOOKS.push(fn);
}
export function safeMode() { return fs.existsSync(SAFE_FILE()); }
export function safeModePerm(mode) {
  return safeMode() && ["bypassPermissions", "auto", "acceptEdits"].includes(mode) ? "default" : mode;
}
function setSafeMode(on) {
  const sf = SAFE_FILE();
  if (on) {
    if (!writeAtomic(sf, String(Date.now()))) fs.writeFileSync(sf, String(Date.now()));
  } else {
    try { fs.unlinkSync(sf); } catch {}
  }
  ledger("safe-mode", true, on ? "进入安全模式（界面开启）" : "退出安全模式");
  log(on ? "进入安全模式" : "退出安全模式");
  for (const fn of SAFE_MODE_HOOKS) {
    try { fn(!!on); } catch (e) { log(`[safe-mode] hook error: ${e?.message || e}`); }
  }
}

export function ledger(kind, ok, msg, detail) {
  const f = process.env.CCAPP_LEDGER;
  if (!f) return;
  try { fs.appendFileSync(f, JSON.stringify({ at: Date.now(), kind, ok, msg, ...(detail ? { detail } : {}) }) + "\n"); } catch {}
}
export function readLedger(n = 100) {
  const f = process.env.CCAPP_LEDGER;
  if (!f) return null;
  try {
    return fs.readFileSync(f, "utf8").trim().split("\n").reverse().slice(0, n)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch (e) { if (e.code === "ENOENT") return []; throw e; }
}

// ── 协议桥生命周期（供 OpenAI 兼容端点 / 本地模型使用）──
let BRIDGE_SWITCH = null;
export let bridgeProc = null;
export function bridgeSwitching() { return BRIDGE_SWITCH; }
export function beginBridgeSwitch(on) {
  if (on === false) { BRIDGE_SWITCH = null; return () => {}; }
  let done;
  const p = new Promise((r) => { done = r; });
  BRIDGE_SWITCH = p;
  return () => { if (BRIDGE_SWITCH === p) BRIDGE_SWITCH = null; done(); };
}
export async function bridgeAlive() { return !!hasManagedBridgeRegistration(); }
export async function ensureBridge(p = PROVIDER) {
  if (!p || p.login || p.id === "antigravity" || p.id === "antigravity_enterprise" || p.id === "gemini" || p.id === "vertex" || p.local) return true;
  if (p.protocol === "openai" || p.custom) {
    try { await ensureManagedBridge(p); return true; } catch { return false; }
  }
  return true;
}
export function setBridgeUpstream() {}

// ── 密钥缓存（终端 wrapper 经文件读，不放环境变量里长期暴露）──
const termKeyPath = (p) => KEY_FILE + "-term-" + String(p.id).replace(/[^\w.-]/g, "_");
export function termKeyFile(p = PROVIDER) {
  const file = termKeyPath(p), key = keyOf(p);
  if (!key) { try { fs.unlinkSync(file); } catch {} return ""; }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!writeAtomic(file, key, { mode: 0o600 })) return "";
    fs.chmodSync(file, 0o600);
    return file;
  } catch (e) { log("写终端密钥文件失败: " + e.message); return ""; }
}
export function clearKeyCache(id, active) {
  const safe = String(id).replace(/[^\w.-]/g, "_");
  const files = [KEY_FILE + "-" + safe, KEY_FILE + "-term-" + safe];
  if (active) files.push(KEY_FILE);
  for (const f of files) { try { fs.unlinkSync(f); } catch {} }
}

// ── 构建给 agy 的清理后环境 ──
export function agyEnv(pOrOpts = PROVIDER, extra = {}) {
  const p = pOrOpts && pOrOpts.provider ? pOrOpts.provider : (pOrOpts && "id" in pOrOpts ? pOrOpts : PROVIDER);
  const env = { ...process.env };
  delete env.CCAPP_TAMPERED;
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_API_KEY;
  delete env.GOOGLE_GEMINI_BASE_URL;
  delete env.AGY_ADC_AUTH;
  env.HOME = CFG.home;
  if (process.platform === "win32") env.USERPROFILE = CFG.home;
  if (PREFIX) {
    env.PREFIX = PREFIX;
    const tmpDir = path.join(PREFIX, "tmp");
    try { fs.mkdirSync(tmpDir, { recursive: true }); } catch {}
    env.TMPDIR = tmpDir;
    const cert = path.join(PREFIX, "etc/tls/cert.pem");
    if (fs.existsSync(cert) && !env.SSL_CERT_FILE) env.SSL_CERT_FILE = cert;
  }
  if (fs.existsSync("/system/etc/security/cacerts") && !env.SSL_CERT_DIR) {
    env.SSL_CERT_DIR = "/system/etc/security/cacerts";
  }
  const lb = ensureLoaderBin(process.env);
  if (lb) env.CCAPP_LOADER_BIN = lb;
  const pathParts = [
    ...(lb ? [lb] : []),
    path.join(HERE, "pre"),
    ...(PREFIX ? [path.join(PREFIX, "bin")] : []),
    process.env.CCAPP_BIN || path.join(HERE, "bin"),
    ...(PREFIX ? ["/system/bin", "/system/xbin"] : [process.env.PATH || "", "/system/bin", "/system/xbin"]),
  ];
  env.PATH = [...new Set(pathParts.filter(Boolean))].join(path.delimiter);
  env.SHELL = ensureShell();
  env.CCAPP_SHELL = env.SHELL;
  env.AGY_DISABLE_TELEMETRY = "1";

  // 按提供方注入凭据与端点
  if (p?.local) {
    env.GEMINI_API_KEY = LLAMA_KEY;
    env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${CFG.port}/_local_gemini`;
  } else if (p && !p.login) {
    const k = keyOf(p);
    if (k) {
      env.GEMINI_API_KEY = k;
      env.GOOGLE_API_KEY = k;
    }
    const base = endpointOf(p) || p.baseUrl;
    if (base && base !== "https://generativelanguage.googleapis.com") {
      env.GOOGLE_GEMINI_BASE_URL = base;
    }
  } else if (p && p.authMethod === "agent-platform") {
    env.AGY_ADC_AUTH = "1";
  }
  if (p && p.extraEnv && typeof p.extraEnv === "object") {
    for (const [k, v] of Object.entries(p.extraEnv)) {
      if (!EXTRA_ENV_DENY.has(k) && typeof v === "string") env[k] = v;
    }
  }
  Object.assign(env, extra);
  return env;
}

export function enosysRun(cmd, args) {
  if (SETTINGS.staticCompat && ENOSYS_RUN && fs.existsSync(ENOSYS_RUN) && process.env.CCAPP_TEST_MOCK_AGY !== "1") {
    return [ENOSYS_RUN, ["-f", cmd, ...args]];
  }
  return [cmd, args];
}

/** 解析真实二进制并以当前运行模式（direct vs targetSdk>=29 loader）组装 argv */
export function agyCmd(args = [], binOverride = null) {
  const bin = binOverride || resolveAgyBinary() || PATHS.agy;
  if (process.env.CCAPP_EXEC === "loader" && fs.existsSync("/system/bin/linker64") && process.env.CCAPP_TEST_MOCK_AGY !== "1") {
    // cli_android_arm64 是官方 Android Bionic ELF：经 /system/bin/linker64 启动即可绕过 W^X
    return ["/system/bin/linker64", [bin, ...args]];
  }
  if (/\.(?:mjs|cjs|js)$/i.test(bin) && fs.existsSync(bin)) {
    return [process.execPath, [bin, ...args]];
  }
  return enosysRun(bin, args);
}

/** 为敏感文件/命令守卫生成内置检查函数（拦截 ACP request_permission 与 hooks） */
const SENSITIVE_PATH_RE = /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.config[\\/]gh|\.ccapp-userconf|\.gateway-token|ccapp-providers\.json|ccapp-settings\.json|\.gemini[\\/]antigravity-cli[\\/]settings\.json|\.gemini[\\/]antigravity-cli[\\/]hooks\.json|\.gemini[\\/]settings\.json)(?:[\\/]|$)/i;
const SENSITIVE_CMD_RE = /\b(rm\s+-rf\s+\/|chmod\s+-R\s+777|mkfs|dd\s+if=.*of=\/dev\/|curl\b[^\n]*\|\s*(?:sh|bash)|wget\b[^\n]*\|\s*(?:sh|bash))/i;
export function checkGuardSync(toolName, args) {
  const t = String(toolName || "");
  const a = args && typeof args === "object" ? args : {};
  const b = breachWrite(t, a);
  if (b) return { deny: `cccodroid-guard|${b.cat}|${b.what}`, cat: b.cat, what: b.what };
  const j = judge(t, a);
  if (j) return { ask: `cccodroid-guard|${j.cat}|${j.what}`, cat: j.cat, what: j.what };
  if (/^mcp__?device__?(.+)$/.test(t) && !/^mcp__?device__?(?:notify|open)$/i.test(t)) {
    return { ask: `cccodroid-guard|device|${t}`, cat: "device", what: t };
  }
  const s = typeof args === "string" ? args : JSON.stringify(a);
  if (SENSITIVE_PATH_RE.test(s)) return { ask: `cccodroid-guard|cred|${t}`, cat: "cred", what: t };
  if (/^(run_command|bash|sh|execute)/i.test(t) && SENSITIVE_CMD_RE.test(String(a?.CommandLine || a?.command || ""))) {
    return { ask: `cccodroid-guard|cmd|${t}`, cat: "cmd", what: t };
  }
  return null;
}

export function guardNodeCmd(env = process.env) {
  const q = (x) => "'" + String(x).replace(/'/g, "'\\''") + "'";
  const gwNode = env.CCAPP_GW_NODE || (CFG.runtime ? path.join(CFG.runtime, "gw", "node") : "");
  const gwLib = env.CCAPP_GW_LIB || (gwNode ? path.dirname(gwNode) : "");
  let hasGwNode = false;
  try { hasGwNode = !!gwNode && fs.statSync(gwNode).isFile(); } catch {}
  if (!hasGwNode) return q(process.execPath);
  const envAssign = [`LD_LIBRARY_PATH=${q(gwLib)}`];
  if (env.CCAPP_EXEC === "loader") {
    const gwTx = path.join(gwLib, "libtermux-exec-linker-ld-preload.so");
    if (fs.existsSync(gwTx)) {
      const basePre = String(env.CCAPP_BIONIC_PRELOAD || "");
      const pre = basePre ? basePre.replace(/[^:]*libtermux-exec-linker-ld-preload\.so/, gwTx) : gwTx;
      envAssign.push(`LD_PRELOAD=${q(pre)}`);
    }
    envAssign.push(`TERMUX_EXEC__PROC_SELF_EXE=${q(gwNode)}`);
    return `${envAssign.join(" ")} /system/bin/linker64 ${q(gwNode)} --openssl-config=/dev/null`;
  }
  return `${envAssign.join(" ")} ${q(gwNode)} --openssl-config=/dev/null`;
}

export function guardHooks(app = APP, env = process.env) {
  const src = guardSource(app);
  if (!src) return null;
  const q = (x) => "'" + String(x).replace(/'/g, "'\\''") + "'";
  const nodeCmd = guardNodeCmd(env);
  const matcher = "Bash|Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob|mcp__?device__?.*";
  if (src === BAD) {
    log("⚠️ [应用文件] guard / breach.mjs 和安装包对不上，敏感工具这一轮一律拦下");
    app?.restart?.("guard/cc-guard.mjs 或 gw/breach.mjs（和安装包对不上）");
    const deny = "process.stderr.write('cccodroid: the safety check could not be verified against the installed package; this tool is blocked until the app restores it.');process.exit(2)";
    return [{ matcher, hooks: [{ type: "command", command: nodeCmd + " -e " + q(deny), timeout: 10 }] }];
  }
  return [{ matcher, hooks: [{ type: "command", command: nodeCmd + " --input-type=module -e " + q(src), timeout: 10 }] }];
}

export async function agyBlocked() {
  checkAppFiles();
  const gw = gwRuntimeBlocked();
  if (gw) return gw;
  const s = await agySeal().catch((e) => ({ ok: false, why: e.message }));
  if (s.ok !== false) return "";
  return s.pending
    ? tz("Antigravity 二进制尚未完成校验，正在重试；若持续失败请到 设置 → 更新 中重新安装。")
    : tz("Antigravity 程序核验未通过，这次没有运行：{why}", { why: String(s.why || "") });
}

export async function runAgy(args, { cwd, env, timeoutMs = 60000, provider = PROVIDER } = {}) {
  const blocked = await agyBlocked();
  if (blocked) return { out: "", err: blocked, error: true, code: -1 };
  return new Promise((resolve) => {
    let out = "", err = "", done = false;
    const [cmd0, args0] = agyCmd(args);
    const useEnv = agyEnv(provider, env);
    if (BIONIC_PRELOAD && process.env.CCAPP_EXEC === "loader") useEnv.LD_PRELOAD = BIONIC_PRELOAD;
    const child = spawn(cmd0, args0, {
      cwd: cwd || (fs.existsSync(CFG.workspace) ? CFG.workspace : CFG.home),
      env: useEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const timer = setTimeout(() => {
      if (!done) { done = true; killTree(child); resolve({ out, err, timeout: true, code: -1 }); }
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d) => { out += d; });
    child.stderr?.on("data", (d) => { err += d; });
    child.on("error", (e) => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ out, err: err + e.message, error: true, code: -1 });
    });
    child.on("close", (code, signal) => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ out, err: err + (signal ? `（agy 被信号 ${signal} 终止）` : ""), code, signal });
    });
  });
}

// ── 进程树扫描与清理（Android/Linux /proc 与跨平台回退）──
function childrenOf(pid) {
  const out = [];
  let tids = [];
  try { tids = fs.readdirSync(`/proc/${pid}/task`); } catch { return out; }
  for (const t of tids) {
    try {
      for (const x of fs.readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").split(/\s+/)) {
        if (/^\d+$/.test(x)) out.push(+x);
      }
    } catch {}
  }
  return out;
}

export function descendants(root) {
  const kids = new Map();
  let names = [];
  try { names = fs.readdirSync("/proc"); } catch { return []; }
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    let st;
    try { st = fs.readFileSync(`/proc/${n}/stat`, "utf8"); } catch { continue; }
    const f = st.slice(st.lastIndexOf(")") + 2).split(" ");
    const ppid = +f[1];
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(+n);
  }
  const out = [], stack = [root], seen = new Set([root]);
  while (stack.length) {
    const p = stack.pop();
    for (const k of [...(kids.get(p) || []), ...childrenOf(p)]) {
      if (!seen.has(k)) { seen.add(k); out.push(k); stack.push(k); }
    }
  }
  return out;
}

export function killTree(child) {
  const pid = typeof child === "number" ? child : child?.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      try { spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
      try { child?.kill?.("SIGTERM"); } catch {}
      return;
    }
    const ds = descendants(pid);
    try { process.kill(-pid, "SIGTERM"); } catch {}
    try { process.kill(pid, "SIGTERM"); } catch {}
    for (const d of ds) try { process.kill(d, "SIGTERM"); } catch {}
    setTimeout(() => {
      try { process.kill(-pid, "SIGKILL"); } catch {}
      try { process.kill(pid, "SIGKILL"); } catch {}
      for (const d of ds) try { process.kill(d, "SIGKILL"); } catch {}
    }, 1500).unref?.();
  } catch {}
}

export function killRunProcs() {
  for (const r of RUNS.values()) {
    if (r?.child) killTree(r.child);
  }
}

export function reapOrphans() {
  if (process.platform === "win32") return 0;
  let names = [], killed = 0;
  try { names = fs.readdirSync("/proc"); } catch { return 0; }
  const uid = myUid();
  for (const n of names) {
    if (!/^\d+$/.test(n) || +n === process.pid) continue;
    try {
      const st = fs.statSync(`/proc/${n}`);
      if (st.uid !== uid) continue;
      const env = fs.readFileSync(`/proc/${n}/environ`, "utf8");
      if (env.includes("\0CCAPP_RUN=1\0") && !env.includes("\0CCAPP_TERMINAL=1\0")) {
        process.kill(+n, "SIGTERM");
        killed++;
      }
    } catch {}
  }
  return killed;
}

export async function routeAgy(req, res, u, p) {
  if (req.method === "POST" && p === "/api/safe-mode") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    setSafeMode(!!b.on);
    return sendJson(res, 200, { ok: true, safeMode: safeMode() });
  }
  return NEXT;
}
