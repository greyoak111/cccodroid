import fs from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { CFG, PREFIX, log, tz } from "./config.mjs";
import { readJsonObj, sendJson } from "./http.mjs";
import { termEnv } from "./terminal.mjs";
import { readSmall } from "./component-store.mjs";

// ── gh 登录卡：设备码流程（显示一次性码 → 用户在浏览器里授权 → gh 自己轮询到完成）──
// 令牌只由 gh 自己存（~/.config/gh/hosts.yml）：网关不读那个文件、不转发、不记 gh 的输出，
// 对外只给账号名与状态。登录成功后跑 gh auth setup-git，git 走 https 推送就能用
const GH = { job: null };
// cccodroid：gh 组件装在 $PREFIX/bin；开发端没有组件这一层，用终端 PATH 里的 gh（devbin/gh）
function ghBin() {
  if (PREFIX) return path.join(PREFIX, "bin", "gh");
  for (const d of String(termEnv().PATH || "").split(":")) if (d && fs.existsSync(path.join(d, "gh"))) return path.join(d, "gh");
  return "";
}
// targetSdk ≥ 29 经 /system/bin/linker64 启动 Go 编的 gh 时，os.Executable() 直发裸 SYS_readlinkat(/proc/self/exe)
// 读到加载器路径，gh auth setup-git 会在未设 GH_PATH 时把 !/system/bin/linker64 auth git-credential 写进 .gitconfig 且退出码仍为 0。
// 统一注入官方 GH_PATH，并在 setup-git 后用 git credential fill 实测端到端可用性（不读不记输出里的凭据内容）。
function resolveGhPath(base = {}, bin = "") {
  if (bin) return bin;
  if (base.GH_PATH) return String(base.GH_PATH);
  const pfx = base.CCAPP_PREFIX || base.PREFIX || "";
  if (pfx) return path.join(pfx, "bin", "gh");
  if (base.CCAPP_RUNTIME) return path.join(base.CCAPP_RUNTIME, "usr", "bin", "gh");
  return ghBin();
}
export function ghEnv(base = termEnv(), bin = "") {
  const env = { ...base };
  const gp = resolveGhPath(env, bin);
  if (gp) env.GH_PATH = gp;
  return env;
}
const POISONED_GH_HELPER_RE = /!\s*["']?(?:\/system\/bin\/linker(?:64)?|[^\r\n"']*\/(?:libldlinux\.so|ld-linux-[^\s/"']+))(?=["'\s])\s*["']?\s+auth\s+git-credential\b/;
export function hasPoisonedGhGitConfig(home = CFG.home, xdg = "") {
  const xdgDir = xdg || (home === CFG.home ? process.env.XDG_CONFIG_HOME || "" : "");
  const files = [...new Set([
    path.join(home, ".gitconfig"),
    path.join(home, ".config", "git", "config"),
    ...(xdgDir ? [path.join(xdgDir, "git", "config")] : []),
  ])];
  for (const f of files) {
    const txt = readSmall(f, 256 * 1024);
    if (txt && POISONED_GH_HELPER_RE.test(txt)) return true;
  }
  return false;
}
export function ghVerifyGitCred({ env, bin = "", home, host = "github.com", timeout = 10000 } = {}) {
  const base = env || termEnv();
  const resolvedHome = home || base.HOME || CFG.home;
  if (hasPoisonedGhGitConfig(resolvedHome, base.XDG_CONFIG_HOME)) {
    return Promise.resolve({ ok: false, reason: "poisoned-loader-helper" });
  }
  const runEnv = {
    ...ghEnv(base, bin),
    HOME: resolvedHome,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GCM_INTERACTIVE: "never",
    LC_ALL: "C.UTF-8",
  };
  let cwd;
  try { if (fs.statSync(resolvedHome).isDirectory()) cwd = resolvedHome; } catch {}
  return new Promise((resolve) => {
    let timedOut = false, spawnErr = null, over = false, len = 0;
    const chunks = [];
    const child = spawn("git", ["-c", "credential.interactive=never", "credential", "fill"],
      { cwd, env: runEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeout);
    timer.unref?.();
    child.stdout.on("data", (d) => {
      len += d.length;
      if (len > 16384) { over = true; killGroup(); } else chunks.push(d);
    });
    child.stderr.on("data", () => {});
    child.on("error", (e) => { spawnErr = e; });
    child.on("close", (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks).toString("utf8");
      chunks.length = 0;
      if (timedOut) return resolve({ ok: false, reason: "credential-fill-timeout" });
      if (spawnErr) return resolve({ ok: false, reason: `git-${spawnErr.code || "error"}` });
      if (over || code !== 0) return resolve({ ok: false, reason: `credential-fill-exit-${code ?? 1}` });
      const ok = /^username=\S+/m.test(out) && /^password=\S+/m.test(out);
      resolve(ok ? { ok: true } : { ok: false, reason: "credential-fill-empty" });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(`protocol=https\nhost=${host}\n\n`);
  });
}
export async function ghSetupGit({ env, bin = "", home, timeout = 20000, verifyTimeout = 10000 } = {}) {
  const resolvedBin = bin || ghBin();
  if (!resolvedBin || !fs.existsSync(resolvedBin)) return { ok: false, reason: "gh-missing" };
  const base = env || termEnv();
  const resolvedHome = home || base.HOME || CFG.home;
  const execEnv = { ...ghEnv(base, resolvedBin), HOME: resolvedHome };
  const s = await new Promise((resolve) => execFile(resolvedBin, ["auth", "setup-git", "-h", "github.com"],
    { env: execEnv, timeout },
    (e, out, err) => resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: String(out || ""), err: String(err || "") })));
  if (s.code !== 0) return { ok: false, reason: `setup-git-exit-${s.code}` };
  return ghVerifyGitCred({ env: execEnv, bin: resolvedBin, home: resolvedHome, timeout: verifyTimeout });
}
let ghHealFlight = null;
export async function ghHealGitCred({ loggedIn = null, env, bin = "", home } = {}) {
  const base = env || termEnv();
  const resolvedHome = home || base.HOME || CFG.home;
  if (!hasPoisonedGhGitConfig(resolvedHome, base.XDG_CONFIG_HOME)) return null;
  const resolvedBin = bin || ghBin();
  if (!resolvedBin || !fs.existsSync(resolvedBin)) return null;
  if (ghHealFlight) return ghHealFlight;
  ghHealFlight = (async () => {
    try {
      let canHeal = loggedIn;
      if (canHeal === null) {
        const execEnv = { ...ghEnv(base, resolvedBin), HOME: resolvedHome };
        const r = await new Promise((resolve) => execFile(resolvedBin, ["auth", "status", "--json", "hosts", "-h", "github.com"],
          { env: execEnv, timeout: 20000 },
          (e, out, err) => resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: String(out || ""), err: String(err || "") })));
        try { canHeal = (JSON.parse(r.out).hosts["github.com"] || []).some((a) => a.active && a.state === "success"); }
        catch { canHeal = false; }
      }
      if (!canHeal) return { ok: false, reason: "not-logged-in" };
      const res = await ghSetupGit({ env: base, bin: resolvedBin, home: resolvedHome });
      log(`[gh] 自动修复加载器写坏的 git 凭据助手：${res.ok ? "成功" : res.reason}`);
      return res;
    } finally { ghHealFlight = null; }
  })();
  return ghHealFlight;
}
const GH_USER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
function ghExec(args, timeout = 20000) {
  const bin = ghBin();
  return new Promise((resolve) => execFile(bin, args, { env: ghEnv(termEnv(), bin), timeout },
    (e, out, err) => resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: String(out || ""), err: String(err || "") })));
}
function ghKill(job) {
  if (!job.child) return;
  try { process.kill(-job.child.pid, "SIGKILL"); } catch { try { job.child.kill("SIGKILL"); } catch {} }
}
async function ghStatus() {
  const bin = ghBin();
  if (!bin || !fs.existsSync(bin)) return { installed: false };
  // 没登录时也是退出码 0、输出 {"hosts":{}}；令牌失效的账号 state 不是 success
  const r = await ghExec(["auth", "status", "--json", "hosts", "-h", "github.com"]);
  let accounts = [];
  try { accounts = (JSON.parse(r.out).hosts["github.com"] || []).map((a) => ({ login: String(a.login || ""), active: !!a.active, ok: a.state === "success" })); } catch {}
  if (accounts.some((a) => a.active && a.ok) && hasPoisonedGhGitConfig()) {
    await ghHealGitCred({ loggedIn: true, bin }).catch(() => {});
  }
  const j = GH.job;
  return { installed: true, accounts, job: j ? { state: j.state, code: j.code, url: j.url, error: j.error, git: j.git } : null };
}
export function parseGhDeviceOutput(raw) {
  const clean = String(raw || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  // 兼容 gh 两种输出格式：
  // 1) 无剪贴板或复制失败：First copy your one-time code: ABCD-1234
  // 2) 剪贴板复制成功（如 app/pre/termux-clipboard-set 或桌面 pbcopy/xclip/wl-copy）：
  //    ✓ One-time code (ABCD-1234) copied to clipboard
  const m = clean.match(/one-time code(?::\s*|\s*\()([A-Z0-9]{4}-[A-Z0-9]{4})\)?/i);
  const u = clean.match(/https:\/\/github\.com\/login\/device\b/);
  return { code: m ? m[1].toUpperCase() : "", url: u ? u[0] : "" };
}
export function ghLoginEnv(base = termEnv(), bin = "") {
  const env = { ...ghEnv(base, bin), NO_COLOR: "1" };
  // 扩展页 gh 登录卡自带一次性码展示与「复制并打开浏览器」按钮；
  // 剥离 PATH 中的 app/pre（含 termux-clipboard-set / xdg-open），避免 gh auth login --web
  // 暗中调用 termux-clipboard-set 弹出「允许写入剪贴板？」确认框阻塞申请流程。
  const skip = new Set();
  if (env.CCAPP_BIN) skip.add(path.resolve(env.CCAPP_BIN, "..", "pre"));
  if (env.CCAPP_RUNTIME) skip.add(path.resolve(env.CCAPP_RUNTIME, "app", "pre"));
  if (skip.size && env.PATH) {
    env.PATH = env.PATH.split(":").filter((d) => d && !skip.has(path.resolve(d))).join(":");
  }
  return env;
}
function ghLogin() {
  const bin = ghBin();
  if (!bin || !fs.existsSync(bin)) return { ok: false, message: tz("gh 没装") };
  if (GH.job && ["starting", "waiting"].includes(GH.job.state)) return { ok: true };
  // 没有终端时 gh 不等回车、不开浏览器，只把一次性码和网址打到 stderr；-s workflow 让推 .github/workflows 也行
  const child = spawn(bin, ["auth", "login", "--web", "-h", "github.com", "-p", "https", "-s", "workflow"],
    { env: ghLoginEnv(termEnv(), bin), stdio: ["ignore", "pipe", "pipe"], detached: true });
  const job = (GH.job = { state: "starting", code: "", url: "", error: "", git: null, child });
  let buf = "";
  const onData = (d) => {
    buf = (buf + d).slice(-4000);
    const parsed = parseGhDeviceOutput(buf);
    if (parsed.code && !job.code) { job.code = parsed.code; job.state = "waiting"; }
    if (parsed.url) job.url = parsed.url;
  };
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");   // 按流解码：多字节字符跨块不会被拆坏
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  // 设备码 15 分钟过期，过了还没授权就收掉
  const timer = setTimeout(() => { if (job.child) { job.state = "error"; job.error = "timeout"; ghKill(job); } }, 16 * 60000);
  timer.unref?.();
  child.on("error", (e) => { clearTimeout(timer); job.child = null; job.state = "error"; job.error = e.message; });
  child.on("exit", async (code) => {
    clearTimeout(timer);
    job.child = null;
    if (job.state === "cancelled" || job.error === "timeout") return;
    if (code !== 0) {
      // 只取最后一行报错给界面（剪贴板那两行提示是 gh 自己复制失败，不算错）
      const last = buf.split("\n").map((l) => l.trim()).filter((l) => l && !/clipboard|xsel|one-time code|Open this URL/i.test(l)).pop();
      job.state = "error"; job.error = (last || tz("gh 退出码 {code}", { code })).slice(0, 300);
      return;
    }
    const g = await ghSetupGit({ bin });
    job.git = g.ok;
    job.state = "done";
    log(`[gh] 登录完成${job.git ? "，已配好 git 凭据" : `，setup-git 未就绪（${g.reason}）`}`);
  });
  return { ok: true };
}
export async function handleGh(req, res, p) {
  if (req.method === "GET" && p === "/api/gh/auth") return sendJson(res, 200, await ghStatus());
  if (req.method !== "POST") return sendJson(res, 405, { error: "method" });
  const body = await readJsonObj(req, res);
  if (!body) return;
  if (p === "/api/gh/login") return sendJson(res, 200, ghLogin());
  if (p === "/api/gh/cancel") {
    const j = GH.job;
    if (j && j.child) { j.state = "cancelled"; ghKill(j); }
    GH.job = null;
    return sendJson(res, 200, { ok: true });
  }
  const user = String(body.user || "");
  if (!GH_USER.test(user)) return sendJson(res, 400, { ok: false, message: "bad user" });
  const args = { "/api/gh/logout": ["auth", "logout", "-h", "github.com", "-u", user], "/api/gh/switch": ["auth", "switch", "-h", "github.com", "-u", user] }[p];
  if (!args) return sendJson(res, 404, { error: "not found" });
  if (GH.job && GH.job.state !== "starting" && GH.job.state !== "waiting") GH.job = null;
  const r = await ghExec(args);
  if (p === "/api/gh/switch" && r.code === 0 && hasPoisonedGhGitConfig()) {
    await ghHealGitCred({ loggedIn: true }).catch(() => {});
  }
  return sendJson(res, 200, r.code === 0 ? { ok: true } : { ok: false, message: (r.err.trim().split("\n").pop() || "").slice(0, 300) });
}
