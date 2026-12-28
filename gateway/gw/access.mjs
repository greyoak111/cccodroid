import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CFG, PREFIX, log } from "./config.mjs";
import { writeAtomic } from "./statefile.mjs";

// ── 访问控制 ──────────────────────────────────────────────────────────
// 只监听 127.0.0.1 在安卓上不是安全边界：同机任何有联网权限的应用都能连 127.0.0.1，
// 手机浏览器里的网页也能向它发"简单请求"（text/plain 的 POST 不触发 CORS 预检）。
// 而 /api/chat 等于本机任意命令执行，经 priv 还能拿到 Shizuku 的 shell 身份。所以：
//   1. Host 必须是 127.0.0.1:端口 / localhost:端口 —— 挡 DNS 重绑定；
//   2. 带 Origin 的请求必须来自本页 —— 挡网页跨站发请求；
//   3. /api/* 必须带令牌：X-CC-Token 头，或 cc_t_<端口> Cookie（宿主 WebView 首次加载首页时带 ?t=令牌 换来）。
//      令牌在应用私有目录里（0600），别的应用读不到；首页带对 ?t= 时种一个 HttpOnly + SameSite=Strict 的 Cookie，
//      之后界面的 fetch / EventSource / <img src> 都自动带上，前端不用改。
//   令牌跨网关重启保持不变；删掉文件即轮换。Cookie 的值见下面 SESSION。
const TOKEN_FILE = process.env.CCAPP_TOKEN_FILE || path.join(CFG.home, ".gateway-token");
let generated = false;
export const TOKEN = (() => {
  try {
    const t = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(t)) return t;
  } catch (e) { if (e.code !== "ENOENT") throw e; }
  generated = true;
  return crypto.randomBytes(32).toString("hex");
})();
export function initializeAccess() {
  if (!generated) return fs.chmodSync(TOKEN_FILE, 0o600);
  if (!writeAtomic(TOKEN_FILE, TOKEN + "\n", { mode: 0o600 })) throw new Error("gateway token write failed");
  generated = false;
}
// Cookie 不按端口隔离：同一个浏览器里开着两个网关（开发端 8790 + cccodroid 8791）时，同名 Cookie 会互相覆盖，
// 所以名字里带上端口
export const COOKIE = `cc_t_${CFG.port}`;
// ── 界面专用地址（GHSA-hwmm 第 1 项）──
// Cookie 不按端口隔离：种在 127.0.0.1 上，内置浏览器打开同机别的应用起的 127.0.0.1:任意端口、或者回复里一张
// <img src="http://127.0.0.1:端口/…">，Cookie 都会跟着送过去，对方拿到就能用原生客户端重放 /api/*。
// cccodroid 的界面因此改走 127.0.0.2（同样是回环，网关两个地址都听），会话 Cookie 只认这个地址上来的请求；
// App 那边把内置浏览器里这个地址的所有端口、界面里这个地址的其他端口全拦掉，Cookie 就送不到别人手里。
// 开发端的外壳还是 127.0.0.1，照旧。
// 个别设备上 127.0.0.2 根本连不通（11-14 一加 PGP110 / Android 17：发往它的 SYN 被静默丢掉，127.0.0.1 正常）：
// App 核不了身份，每 40 秒杀一次网关重起，界面永远停在「等待网关」。App 拉起网关前先自连探测，不通就经
// CCAPP_UI_HOST=127.0.0.1 让界面改走主地址（见 Env.checkHost）。只认这两个值，别的一律按 127.0.0.2
export const UI_HOST = process.env.CCAPP_UI_HOST === "127.0.0.1" ? "127.0.0.1" : "127.0.0.2";
const UI_HOSTPORT = `${UI_HOST}:${CFG.port}`;
const ALLOWED_HOSTS = new Set([`127.0.0.1:${CFG.port}`, `localhost:${CFG.port}`, UI_HOSTPORT]);
/** 这个请求能不能凭 Cookie 认、能不能种 Cookie：cccodroid 里只有界面专用地址可以 */
// Host 头谁都能写：再核一下连接实际进的是哪个监听地址。冒牌的占住 127.0.0.2、把界面请求转发到 127.0.0.1 上来时，这里就不认
export const localAddr = (req) => String(req.socket?.localAddress || "").replace(/^::ffff:/, "");
export const cookieHostOk = (req) => !PREFIX || (String(req.headers.host || "").toLowerCase() === UI_HOSTPORT && localAddr(req) === UI_HOST);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map((h) => `http://${h}`));

function same(t, want) {
  if (typeof t !== "string") return false;
  // 按字节比长度：非 ASCII 的字符串字符数相同、字节数不同，timingSafeEqual 会直接抛错把网关带走
  const a = Buffer.from(t), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
export const tokenOk = (t) => same(t, TOKEN);

// ── App 自己的请求按次签名（GHSA-hwmm 附录 B）──
// 以前 App 核完身份（有 3 秒缓存）再另开一个连接带上令牌原文：中间这段时间网关要是换了人，令牌就交出去了。
// 现在 App 不发令牌，发 X-CC-Sig: 时间戳.随机数.HMAC(令牌, sig:时间戳:随机数:路径)。冒牌的收到也只能原样转发这一个请求，
// 随机数用过一次就作废，时间戳差一分钟以上也不认。
// 一并签进去的还有：这次启动的编号 BOOT（随机数表在内存里，重启就清空；崩溃空档里被冒牌的截走的签名到了重启后的网关不认）、
// 连接进的监听地址（App 只连 127.0.0.2，冒牌的占住它再转发到 127.0.0.1 就对不上）、方法、请求体的 sha256（X-CC-Body，读体时核，见 http.mjs）
const SIG_SEEN = new Map();
const SIG_SEEN_MAX = 2000;
const SIG_SEEN_TTL = 120e3;
export const EMPTY_SHA = crypto.createHash("sha256").update("").digest("hex");
export function sigOk(v, pathAndQuery, { method = "GET", local = UI_HOST, body = EMPTY_SHA } = {}) {
  const m = /^(\d{10,16})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(String(v || ""));
  if (!m || !/^[0-9a-f]{64}$/.test(body)) return false;
  const now = Date.now(), ts = Number(m[1]);
  if (Math.abs(now - ts) > 60e3) return false;
  if (!same(m[3], crypto.createHmac("sha256", TOKEN).update(`sig2:${BOOT}:${local}:${method}:${m[1]}:${m[2]}:${body}:${pathAndQuery}`).digest("hex"))) return false;
  if (SIG_SEEN.has(m[2])) return false;
  if (SIG_SEEN.size >= SIG_SEEN_MAX) {
    // 只清已过期项；容量仍满就拒绝新签名，绝不通过淘汰新鲜 nonce 让旧签名重新可用。
    for (const [k, t] of SIG_SEEN) if (now - t > SIG_SEEN_TTL) SIG_SEEN.delete(k);
    if (SIG_SEEN.size >= SIG_SEEN_MAX) return false;
  }
  SIG_SEEN.set(m[2], now);
  return true;
}

// ── 证明「我是真网关」（审查 S1）──
// 安卓上 127.0.0.1 的端口全机共享：网关没起来（开机、崩溃后重拉的空档）时别的应用能先占住 8791。
// 以前 App 只看端口上有没有人答话，就把令牌头、带 ?t=&k= 的首页地址交过去。现在 App 先发一个随机数 n，
// 真网关用令牌算 HMAC 回过来（令牌只在双方私有目录里，冒牌的算不出），过了才交凭据。
// BOOT 是这次启动的编号，一并算进去，App 据此知道网关换过了没有。
export const BOOT = crypto.randomBytes(16).toString("hex");
// 防冒名（反破甲 11-03）：令牌在 home 里，同 uid 的程序读得到，自己另起一个网关也能算对上面这些 HMAC。
// 所以应用（GatewayService）每次拉起网关都现造一个随机数，经 stdin 管道交过来（不落盘、不进环境变量），
// 证明身份、静态资源签名、Cookie 都改用「令牌 + 这个随机数」派生的钥匙：不是应用亲手拉起的网关算不出来，界面一律不认。
// 开发端、测试没有这一步（CCAPP_SPAWN_KEY 不是 stdin），照旧用令牌
const SPAWN = (() => {
  if (process.env.CCAPP_SPAWN_KEY !== "stdin") return "";
  delete process.env.CCAPP_SPAWN_KEY;
  const buf = Buffer.alloc(128), sab = new Int32Array(new SharedArrayBuffer(4)), t0 = Date.now();
  let got = "";
  // 管道默认是阻塞的：应用不写、或者晚写时 fs.readSync(0) 会一直等下去，下面的 5 秒期限根本轮不到，
  // 网关在 listen 之前就挂住（0.6.9 审计 195-G.5）。经 /proc/self/fd/0 重开一份带 O_NONBLOCK 的描述符，
  // 没数据时拿到 EAGAIN，才能 20ms 一轮地看期限。重开不了就不读——宁可认不出这个网关，也不能挂死在启动阶段。
  const pump = (fd, nonblock) => {
    while (!got.includes("\n") && got.length < 100 && Date.now() - t0 < 5000) {
      let n = 0;
      try { n = fs.readSync(fd, buf, 0, buf.length, null); } catch (e) { if (!nonblock || e.code !== "EAGAIN") break; Atomics.wait(sab, 0, 0, 20); continue; }
      if (!n) break;
      got += buf.subarray(0, n).toString("latin1");
    }
  };
  let rfd = -1;
  try { rfd = fs.openSync("/proc/self/fd/0", fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); } catch {}
  if (rfd >= 0) {
    try { pump(rfd, true); } finally { try { fs.closeSync(rfd); } catch {} }
  } else {
    // 应用给的是真管道，重开得了；重开不了的是 Node 自己起的子进程（stdio: "pipe" / spawnSync 的 input），
    // stdin 是 socketpair。它要么数据已经到了、要么父进程写完就关，退回阻塞读不会像应用那样一直挂着；
    // 别的类型（重开失败的真管道）照旧不读，宁可认不出也不挂死。
    let sock = false;
    try { sock = (fs.fstatSync(0).mode & fs.constants.S_IFMT) === fs.constants.S_IFSOCK; } catch {}
    if (sock) pump(0, false);
  }
  const k = got.split("\n")[0].trim();
  if (!/^[0-9a-f]{64}$/.test(k)) { log("⚠️ 没收到应用给的启动随机数，界面会认不出这个网关"); return "x"; }
  return k;
})();
const KEY = SPAWN ? crypto.createHmac("sha256", TOKEN).update("spawn:" + SPAWN).digest("hex") : TOKEN;
const mac = (s) => crypto.createHmac("sha256", KEY).update(s).digest("hex");
// local 是连接实际进的监听地址：冒牌的占住 127.0.0.2、把 /__proof 转发给 127.0.0.1 上的真网关，算出来的是 127.0.0.1 的，App 不认
export function proof(n, local = UI_HOST) {
  return /^[0-9a-f]{32,128}$/.test(String(n || "")) ? `${BOOT} ${mac(`proof:${n}:${BOOT}:${local}`)}` : null;
}
// 终端里的工具（cccodroid-selftest、cc-archive）用的证明：它们手里只有令牌，算不出上面那个按应用随机数派生的钥匙 ——
// 0.6.3 起 proof 换了钥匙，它们就永远核不过、不交凭据，建档 / 补档和自检对账全失败（11-04 真机自检发现）。
// 这里直接用令牌、换个前缀：别的应用（不同 uid）读不到令牌，照样冒充不了；同 uid 的本来就读得到令牌，没多给什么。
// 前缀不同，算出来的东西当不了界面那条证明，也当不了 sig2 签名
/** /__proof 的应答：带 for=tool 的是终端工具，答令牌域的那条；其余（App）答派生钥匙那条 */
export function proofFor(u, local) {
  return (u.searchParams.get("for") === "tool" ? toolProof : proof)(u.searchParams.get("n"), local);
}
/** 给应用（Priv.java）作证的应答签名：哪一轮 claude 的特权会话口令（见 run.mjs privWitness） */
export function witnessMac(n, anc, top, tok, local = UI_HOST) { return mac(`witness:${n}:${BOOT}:${local}:${anc}:${top}:${tok}`); }
export function toolProof(n, local = UI_HOST) {
  return /^[0-9a-f]{32,128}$/.test(String(n || "")) ? `${BOOT} ${crypto.createHmac("sha256", TOKEN).update(`tproof:${n}:${BOOT}:${local}`).digest("hex")}` : null;
}
// 界面的页面与静态资源由 App 在原生层代取（MainActivity.shouldInterceptRequest，审查 10-29 第六份 中3）：
// App 带一个随机数 X-CC-Nonce，这里用令牌对「随机数 + 请求行 + 内容哈希」算 HMAC 放在 X-CC-Mac 里回去。
// 网关没起来的空档里抢占端口的应用算不出来，它给的页面和脚本 App 一律不交给 WebView
export function staticMac(nonce, url, body, local = UI_HOST) {
  if (!/^[0-9a-f]{32}$/.test(String(nonce || ""))) return null;
  return mac(`static:${nonce}:${local}:${url}:${crypto.createHash("sha256").update(body).digest("hex")}`);
}
// cccodroid 里 Cookie 不用令牌本身，用按这次启动派生的会话值：会话中途网关挂了、端口被抢，
// 界面重连时送出去的 Cookie 到了下一个真网关就作废。网关重启后 App 按新的 BOOT 种上新 Cookie（Env.proveGateway），
// 界面的事件总线 2 秒一重连，自己就接上了。开发端照旧用令牌：gw-swap 热换网关时界面不能掉线
export const SESSION = PREFIX ? mac("cookie:" + BOOT) : TOKEN;
const sessionOk = (t) => same(t, SESSION);
/** 同名 Cookie 可能不止一个：Cookie 不分端口，本机别的端口上的页面能种一个同名的排在前面，只认第一个就被它顶掉（200 3-03）。
 *  逐个比，有一个对得上就算 */
function cookieOk(req) {
  const re = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})(?=;|$)`, "g");
  const c = String(req.headers.cookie || "");
  let m;
  // 不设应用内条数截断：Node 的请求头总大小上限是外边界，第 9 个及之后的正确 Cookie 也不能被漏掉。
  while ((m = re.exec(c))) if (sessionOk(m[1])) return true;
  return false;
}
export const denyLog = { at: 0, n: 0 };
/** 返回 null 表示放行；否则返回拒绝的状态码 */
export function denyReason(req, u) {
  const host = String(req.headers.host || "").toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return 421;
  const origin = req.headers.origin;
  // Origin 必须与当前请求 Host 同源绑定，防止 127.0.0.1 与 127.0.0.2 / localhost 跨回环源访问（P2-11）
  if (origin !== undefined) {
    const o = String(origin).toLowerCase();
    if (!ALLOWED_ORIGINS.has(o) || o !== `http://${host}`) return 403;
  }
  // 静态页面与资源不含秘密，照旧放行；但只有带着凭据来的才记成「自己人」（连接槽快满时不挤它，见 server.mjs guardSlots）
  if (!u.pathname.startsWith("/api/")) {
    const site = req.headers["sec-fetch-site"];
    if (tokenOk(String(req.headers["x-cc-token"] || "")) || ((!site || site === "same-origin" || site === "none") && cookieHostOk(req) && cookieOk(req))) req.ccAuthed = 1;
    return null;
  }
  if (tokenOk(String(req.headers["x-cc-token"] || ""))) { req.ccAuthed = 1; return null; }
  if (req.headers["x-cc-sig"]) {
    const body = String(req.headers["x-cc-body"] || EMPTY_SHA);
    // 按请求行原样比，不经 URL 规范化
    if (sigOk(req.headers["x-cc-sig"], String(req.url || ""), { method: req.method, local: localAddr(req), body })) { req.ccBodySha = body; req.ccAuthed = 1; return null; }
  }
  // 凭 Cookie 的：浏览器标明是别的源发起的就不认。SameSite 不看端口，内置浏览器里开的本机页面（127.0.0.1:3000 之类）
  // 发的 <img> / no-cors 请求不带 Origin、却会带上 Cookie（审查 H7）。界面自己的请求是 same-origin；
  // 地址栏直接打开是 none；claude、curl 这类不发这个头。写请求不能与读请求一样在两个来源头都缺失时放行。
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return 403;
  const method = req.method || "GET";
  const cookieWrite = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  // 正常 UI 写请求带 same-origin Fetch Metadata；兼容只带已验证同源 Origin 的客户端。两者都没有就 fail-closed。
  if (cookieWrite && origin === undefined && site !== "same-origin") return 403;
  if (cookieHostOk(req) && cookieOk(req)) { req.ccAuthed = 1; return null; }
  return 403;
}
