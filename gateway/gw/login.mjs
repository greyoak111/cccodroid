import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { CFG, PATHS, log, tz } from "./config.mjs";
import { isLoginMode, noteLoggedIn } from "./models.mjs";
import { claudeArgv, claudeBlocked, claudeEnv, killTree } from "./claude.mjs";
import { RUNS } from "./runs.mjs";
import { providerById } from "./providers.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { toFront } from "./local.mjs";
import { publish } from "./bus.mjs";
import { writeAtomic } from "./statefile.mjs";

// ── 账户登录（OAuth 全程由 claude 自己完成；网关只转递地址，不碰凭据）────────
//
// 两条路，同一个进程：
//   自动：设了 BROWSER，claude 会把一个 redirect_uri=http://localhost:<端口>/callback 的地址
//         交给"浏览器"，自己在那个端口等回调。手机浏览器和 claude 在同一台机器上，
//         授权完浏览器跳回 localhost，claude 直接收到 —— 不用贴码。
//         我们的"浏览器"是个小脚本，只把地址写进文件，由界面交给系统浏览器打开。
//   手动：浏览器回不到 localhost 时（比如在别的设备上授权），页面会显示一个授权码。
//         这个码网关**不经手**：界面打开一个终端跑 claude auth login，用户把码直接贴给 claude 自己的提示
//         （终端只是通用的字节通道，和 Termux / SSH 一样）。以前的 /api/login/code 接收授权码再写进 stdin，
//         条款要求登录走 Anthropic 自己的流程、开发者不得经手凭据，所以拿掉了。
let LOGIN = null;
const LOGIN_DIR = path.join(CFG.home, ".cache", "ccapp-login");

function authEnv() {
  const env = claudeEnv();
  for (const k of ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"]) delete env[k];
  return env;
}

/** 登录子进程环境：剥离 PATH 中的 app/pre（含 xdg-open / termux-open-url / termux-clipboard-set），
 *  并在最前挂载仅写入 urlFile 的 xdg-open / termux-open-url 垫片——避免登录 CLI 无视或回落
 *  xdg-open 命中 app/pre/xdg-open 弹出原生「允许打开网址？」确认框阻塞登录流程。 */
export function loginBrowserEnv(base, loginDir, browserScript) {
  const env = { ...base, BROWSER: browserScript };
  const skip = new Set();
  if (env.CCAPP_BIN) skip.add(path.resolve(env.CCAPP_BIN, "..", "pre"));
  if (env.CCAPP_RUNTIME) skip.add(path.resolve(env.CCAPP_RUNTIME, "app", "pre"));
  const parts = String(env.PATH || "").split(":").filter((d) => d && !skip.has(path.resolve(d)));
  if (loginDir && browserScript) {
    const shimDir = path.join(loginDir, "bin");
    try {
      fs.mkdirSync(shimDir, { recursive: true });
      const shim = `#!/system/bin/sh\nexec "${browserScript}" "$@"\n`;
      for (const name of ["xdg-open", "termux-open-url"]) {
        fs.writeFileSync(path.join(shimDir, name), shim, { mode: 0o700 });
      }
      parts.unshift(shimDir);
    } catch {}
  }
  env.PATH = parts.join(":");
  return env;
}

async function loginStart(flag) {
  const blocked = await claudeBlocked();
  if (blocked) return { ok: false, message: blocked };
  if (LOGIN && LOGIN.child.exitCode === null) try { killTree(LOGIN.child); } catch {}
  fs.mkdirSync(LOGIN_DIR, { recursive: true });
  const urlFile = path.join(LOGIN_DIR, "url");
  const browser = path.join(LOGIN_DIR, "browser.sh");
  try { fs.unlinkSync(urlFile); } catch {}
  fs.writeFileSync(browser, '#!/system/bin/sh\nprintf "%s\\n" "$1" > "' + urlFile + '"\n', { mode: 0o700 });
  const env = loginBrowserEnv(authEnv(), LOGIN_DIR, browser);
  const child = spawn(PATHS.claudeLoader, claudeArgv(["auth", "login", flag]), { cwd: CFG.home, env, stdio: ["ignore", "pipe", "pipe"] });
  const L = LOGIN = { child, out: "", startedAt: Date.now(), done: false, ok: false, flag, urlFile };
  // 登录不完成不能永久挂：设备码流程最多 15 分钟，到点收掉子进程并把状态结掉（0.6.9 审计 195-R.9）
  const expire = setTimeout(() => {
    if (L.done) return;
    L.done = true; L.ok = false; L.out += "\n" + tz("登录超时（15 分钟）");
    try { killTree(child); } catch {}
    log("登录：超时");
  }, 15 * 60e3);
  expire.unref?.();
  const LOGIN_OUT_CAP = 256 << 10;
  const onData = (d) => {
    const s = String(d);
    if (L.out.length + s.length > LOGIN_OUT_CAP) L.out = (L.out + s).slice(-LOGIN_OUT_CAP);
    else L.out += s;
  };
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");   // 按流解码：多字节字符跨块不会被拆坏
  child.stdout.on("data", onData); child.stderr.on("data", onData);
  let exitTimer = null;
  const finishLogin = (code) => {
    clearTimeout(expire);
    if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
    if (L.done) return;   // error / 超时之后可能还会补一个 close，已经结过账了
    L.done = true;
    L.ok = code === 0 && /success/i.test(L.out);
    log("登录：" + (L.ok ? "成功" : "结束（退出码 " + code + "）"));
    // 浏览器授权完停在 claude 的托管成功页上，用户不知道怎么回来 —— 主动把界面叫回前台
    if (L.ok) toFront("登录成功").then((r) => log("登录：回到前台 → " + (r.via || r.message || "?")));
  };
  // loader 起不来（缺失/无权限/EAGAIN）只发 error：不接会把整个网关带走（#102 04-005）。runAuth 早就接了，这里补上
  child.on("error", (e) => {
    clearTimeout(expire);
    if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
    if (L.done) return;
    L.done = true; L.ok = false; L.out += "\n" + (e.code || e.message);
    log("登录：没起来（" + (e.code || e.message) + "）");
  });
  child.on("exit", (code) => {
    if (L.done || exitTimer) return;
    exitTimer = setTimeout(() => {
      try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
      try { killTree(child); } catch {}
      finishLogin(code);
    }, 2000);
    exitTimer.unref?.();
  });
  child.on("close", (code) => finishLogin(code));
  log("登录：已启动 claude auth login " + flag);
  return new Promise((resolve) => {
    const tick = setInterval(() => {
      let auto = "";
      try { auto = fs.readFileSync(urlFile, "utf8").trim(); } catch {}
      const manual = (L.out.match(/https:\/\/\S+/) || [""])[0];
      if ((auto && manual) || L.done || Date.now() - L.startedAt > 20000) {
        clearInterval(tick);
        if (auto || manual) return resolve({ ok: true, url: auto || manual, manualUrl: manual, auto: !!auto });
        // 20 秒还没拿到地址，但 claude 还在跑：别判失败（晚到的地址还能从 /api/login/status 取），
        // 交给界面继续轮询；真退出了才算失败（0.6.9 审计 195-G.4）
        if (!L.done) return resolve({ ok: true, pending: true, url: null, message: tz("登录还在进行，拿到授权地址后会打开") });
        resolve({ ok: false, message: tz("没拿到登录地址"), output: L.out.slice(-1500) });
      }
    }, 200);
  });
}

/** 登录状态由 claude 自己报（claude auth status），网关不读凭据文件 */
async function runAuth(args, timeoutMs = 20000) {
  const blocked = await claudeBlocked();
  if (blocked) return { code: -1, out: blocked };
  return new Promise((resolve) => {
    const child = spawn(PATHS.claudeLoader, claudeArgv(["auth", ...args]), { cwd: CFG.home, env: authEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "", stdout = "";
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");   // 按流解码：多字节字符跨块不会被拆坏
    child.stdout.on("data", (d) => { out += d; stdout += d; }); child.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => { try { killTree(child); } catch {} }, timeoutMs);
    child.on("close", (code) => { clearTimeout(t); resolve({ code, out, stdout }); });
    child.on("error", (e) => { clearTimeout(t); resolve({ code: -1, out: e.message, stdout: "" }); });
  });
}
export let AUTH_CACHE = null;
let AUTH_GOOD = null;   // 最后一次问出结果的状态
/** 从 claude auth status 的 stdout 里找状态对象：优先「带 boolean loggedIn」的那一段，
 *  并从后往前找 —— 前面夹的 JSON 警告不能被当成 status（审查 11-05）。 */
function statusJson(text) {
  const s = String(text || ""), cands = [];
  const push = (v) => { if (v && typeof v === "object" && !Array.isArray(v)) cands.push(v); };
  try { push(JSON.parse(s.trim())); } catch {}
  for (const line of s.split("\n").reverse()) {
    const t = line.trim();
    if (!t.includes("{")) continue;
    try { push(JSON.parse(t)); } catch {}
  }
  // 兜底：整段里从第一个 { 到后面某个 } 逐个试（状态 JSON 被别的话包住时）
  const at = s.indexOf("{");
  for (let e = s.lastIndexOf("}"), n = 0; at >= 0 && e > at && n < 50; e = s.lastIndexOf("}", e - 1), n++) {
    try { push(JSON.parse(s.slice(at, e + 1))); } catch {}
  }
  return cands.find((x) => typeof x.loggedIn === "boolean") || cands[0] || null;
}
let authInFlight = null;
export async function authStatus(force) {
  if (!force && AUTH_CACHE && Date.now() - AUTH_CACHE.at < 30000) return AUTH_CACHE.v;
  if (authInFlight) return authInFlight;
  const run = (async () => {
    const r = await runAuth(["status"]);
    // 状态 JSON 走 stdout；stderr 只用于没解析出 loggedIn 时的「未登录」判断和错误提示
    let j = statusJson(r.stdout) || statusJson(r.out) || {};
    // 只转出界面要显示的几项；令牌之类的东西它本来也不报
    // 问不出结果（claude 起不来、超时、输出解析不了）：不能当成「未登录」—— 有上次问出的就沿用并标明是旧的，
    // 没有就标「不知道」，把原因带给界面（#102 04-010）
    // 退出码是 0 也一样：解析不出 loggedIn 就不算知道（DeepSeek 复核 #2）；只有输出明说没登录才给确定的 false
    if (typeof j.loggedIn !== "boolean" && !/not logged in|not authenticated/i.test(r.out || "")) {
      const error = String(r.out || "").trim().split("\n").pop().slice(0, 300) || "exit " + r.code;
      const v = AUTH_GOOD ? { ...AUTH_GOOD, stale: true, error } : { loggedIn: false, authMethod: "none", email: null, org: null, plan: null, unknown: true, error };
      AUTH_CACHE = { at: Date.now(), v };
      return v;
    }
    const v = {
      loggedIn: !!j.loggedIn, authMethod: j.authMethod || "none",
      email: j.email || j.account?.email || null,
      org: j.orgName || j.organization?.name || null,
      plan: j.subscriptionType || j.plan || null,
    };
    AUTH_CACHE = { at: Date.now(), v }; AUTH_GOOD = v;
    noteLoggedIn(v.loggedIn);
    return v;
  })().finally(() => { if (authInFlight === run) authInFlight = null; });
  authInFlight = run;
  return run;
}

// ── 路由：/api/login/start /api/login/status /api/login/cancel /api/login/logout ──
export async function routeLogin(req, res, u, p) {
  if (req.method === "POST" && p === "/api/login/start") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    return sendJson(res, 200, await loginStart(b.method === "console" ? "--console" : "--claudeai"));
  }
  if (req.method === "GET" && p === "/api/login/status") {
    // 先置 reported 再 await：并发请求以前会各拉一次 claude auth status（0.6.9 审计 195-G.8）
    const need = !!(LOGIN && LOGIN.done && !LOGIN.reported);
    if (LOGIN && LOGIN.done) LOGIN.reported = true;
    const st = await authStatus(need || u.searchParams.get("refresh") === "1");
    let url = "";
    if (LOGIN && !LOGIN.done) {
      try { url = fs.readFileSync(LOGIN.urlFile, "utf8").trim(); } catch {}
      if (!url) url = (LOGIN.out.match(/https:\/\/\S+/) || [""])[0];
    }
    return sendJson(res, 200, {
      ...st,
      pending: !!(LOGIN && !LOGIN.done),
      url: url || null,          // 20 秒后才拿到的授权地址，界面轮询时补开（0.6.9 审计 195-G.4）
      limits: st.loggedIn && RATE_LIMITS && (!RATE_LIMITS.email || RATE_LIMITS.email === st.email) ? RATE_LIMITS : null,
      last: LOGIN && LOGIN.done ? { ok: LOGIN.ok, output: LOGIN.ok ? "" : LOGIN.out.slice(-800) } : null,
    });
  }
  if (req.method === "POST" && p === "/api/login/cancel") {
    if (LOGIN && !LOGIN.done) try { killTree(LOGIN.child); } catch {}
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/login/logout") {
    // 看每一轮实际用的那家，不只看全局默认：全局是第三方、某个会话单独选了官方账户时也算（审查 B19）
    if ([...RUNS.values()].some((r) => !r.ended && isLoginMode(providerById(r.provider) || undefined))) return sendJson(res, 409, { error: "busy", message: tz("这一轮还在生成，等它跑完再退出登录。") });
    const r = await runAuth(["logout"]);
    AUTH_CACHE = null;
    if (r.code === 0) { noteLoggedIn(false); AUTH_GOOD = null; }
    clearRateLimits();
    return sendJson(res, 200, { ok: r.code === 0, output: r.out.slice(-500) });
  }
  return NEXT;
}

/** 订阅额度（5 小时 / 每周）。
 *  claude 每轮都会在 stream-json 里报一条 rate_limit_event，unifiedWindows 里就是两个窗口的占用比例和重置时间。
 *  网关只是记下 claude 自己吐出来的这条 —— 不拿令牌去查任何接口。
 *  所以额度要「发过一条消息」之后才有，之后每轮刷新；记下当时的账户，换账户就不显示旧数。 */
const RL_FILE = path.join(CFG.home, ".cache", "ccapp-ratelimits.json");
export let RATE_LIMITS = (() => { try { return JSON.parse(fs.readFileSync(RL_FILE, "utf8")); } catch { return null; } })();
export function clearRateLimits() { RATE_LIMITS = null; try { fs.unlinkSync(RL_FILE); } catch { /* 额度快照是可重建的缓存 */ } }
export function noteRateLimit(info, p) {
  const w = info && info.unifiedWindows;
  if (!w || !isLoginMode(p)) return;    // 这一轮用的是登录态那家才记（全局可能是别家）
  const win = (x) => x && Number.isFinite(+x.utilization)
    // utilization 是占用比例（claude 的 schema 说明：通常 0–1，真用超了会 >1）——一律换成百分数，超额度如实显示 120%（0.6.9 审计 197-5.7）
    ? { used: Math.round(+x.utilization * 1000) / 10, resetsAt: x.resetsAt || null }
    : null;
  const now = Date.now(), email = AUTH_CACHE?.v?.email || null;
  // 分模型的周窗口（Opus / Sonnet 各自的周额度）：unifiedWindows 里没有，只在它成了当前最紧的那个窗口时，
  // 由事件顶层的 rateLimitType + utilization 报出来（同样是 0–1 比例）。报过就记着，到重置时间才丢；
  // 换了账户不沿用（用户定：只用现成事件，不为此另开网络请求）
  const prev = RATE_LIMITS && RATE_LIMITS.modelWeek && (!email || !RATE_LIMITS.email || RATE_LIMITS.email === email) ? RATE_LIMITS.modelWeek : {};
  const modelWeek = {};
  for (const [k, v] of Object.entries(prev)) if (v && (!v.resetsAt || v.resetsAt * 1000 > now)) modelWeek[k] = v;
  const mk = { seven_day_opus: "opus", seven_day_sonnet: "sonnet" }[info.rateLimitType];
  if (mk && Number.isFinite(+info.utilization)) modelWeek[mk] = { used: Math.round(+info.utilization * 1000) / 10, resetsAt: info.resetsAt || null };
  RATE_LIMITS = {
    at: now,
    email,
    status: info.status || null,
    fiveHour: win(w.five_hour), sevenDay: win(w.seven_day),
    ...(Object.keys(modelWeek).length ? { modelWeek } : {}),
  };
  saveRateLimits();
  publish({ type: "quota" });       // 前端看得见额度的地方即时重画，不用切页面
  // 账户缓存是冷的就补查一次，把这份额度钉到账户上（换账户后不显示旧数）
  if (!RATE_LIMITS.email) authStatus().then((v) => { if (RATE_LIMITS && v.email) { RATE_LIMITS.email = v.email; saveRateLimits(); } }).catch(() => { /* 额度事件不依赖登录状态查询 */ });
}
function saveRateLimits() {
  try {
    fs.mkdirSync(path.dirname(RL_FILE), { recursive: true });
    writeAtomic(RL_FILE, JSON.stringify(RATE_LIMITS));
  } catch { /* 额度快照是可重建的缓存 */ }
}
