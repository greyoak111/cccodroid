import fs from "node:fs";
import path from "node:path";
import { CFG } from "./config.mjs";
import { SETTINGS } from "./settings-store.mjs";
import { writeAtomic } from "./statefile.mjs";
import { guarded } from "./crashguard.mjs";

// ── 会话进程状态 ──────────────────────────────────────────────────────
export const SESSIONS = new Map();   // 内存里记录本次运行见过的会话
// 正在跑的轮次（并行多会话）：runId → run。同一个会话同时只跑一轮，不同会话按设置里的上限同时跑
export const RUNS = new Map();
export const runList = () => [...RUNS.values()];
export const latestRun = () => { let r = null; for (const x of RUNS.values()) if (!r || x.startedAt >= r.startedAt) r = x; return r; };
/** 会话进了回收站之后同步调用 f(id)：清中断记录、通知界面、定时任务放下 lastSid…
 *  只在搬移提交后调用；崩溃或钩子抛错时可能重放，钩子要能重复执行。
 *  放在这里而不是 sessionops：queue / sched 都已经引用这个模块，不会绕成循环引用（#173） */
export const TRASH_HOOKS = [];
export const runOfSession = (sid) => (sid && runList().find((r) => r.sessionId === sid)) || null;
// 同时跑几轮：每个 claude 进程要占几百 MB 内存，开多大由用户自己把握
export const MAX_PARALLEL_CAP = 16;
export const maxParallel = () => Math.max(1, Math.min(MAX_PARALLEL_CAP, Math.round(Number(SETTINGS.maxParallel)) || 3));
// 有任务在跑时落一个标记文件：cccodroid 的冻结检测只把「跑任务时被冻」算数 ——
// 空闲时被厂商冻结器冻住无害，以前每次都记，设置页的提醒就老是弹
const RUN_FLAG = path.join(CFG.home, ".run-active");
const RUN_LOCK = RUN_FLAG + ".lock";
const RUN_PID = String(process.pid);
let wantOn = false;    // 想要的状态
let flagOn = null;     // 上一次确认生效的状态：写失败时与 wantOn 不同，靠定时器重试
let flagTimer = null;
let flagTries = 0;
let gatewayReady = false;
export const isGatewayReady = () => gatewayReady;

/** 标记文件的主人还活着吗。pid 被复用成别的进程时也当活着：宁可当「有任务」，也别把另一个网关的标记删了 */
function ownerAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === "EPERM"; }
}

// 读旧 PID 与 unlink 之间必须互斥；写入也走同一把锁，否则旧网关仍可能删掉新网关刚换名的标记。
// O_EXCL 创建是跨进程原子的。持锁期间进程消失时按 PID 回收；空锁可能是另一进程刚 open 还没写内容，给短暂宽限。
function acquireFlagLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = `${RUN_PID}:${Date.now().toString(36)}:${Math.random().toString(16).slice(2)}`;
    let fd = null;
    try { fd = fs.openSync(RUN_LOCK, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); }
    catch (e) {
      if (e.code !== "EEXIST") return null;
      let stale = false;
      try {
        const m = /^(\d+):/.exec(fs.readFileSync(RUN_LOCK, "utf8"));
        if (m) stale = Number(m[1]) === process.pid || !ownerAlive(Number(m[1]));
        else stale = Date.now() - fs.statSync(RUN_LOCK).mtimeMs > 30000;
      } catch (readError) { if (readError.code === "ENOENT") continue; return null; }
      if (!stale) return null;
      try { fs.rmSync(RUN_LOCK, { force: true }); } catch { return null; }
      continue;
    }
    try {
      fs.writeFileSync(fd, token); fs.closeSync(fd); fd = null;
      return token;
    } catch {
      if (fd != null) try { fs.closeSync(fd); } catch { /* 保留原加锁异常 */ }
      try { if (fs.readFileSync(RUN_LOCK, "utf8") === token) fs.rmSync(RUN_LOCK, { force: true }); } catch { /* 仅尝试删除自己的残锁，失败时沿用存活探测 */ }
      return null;
    }
  }
  return null;
}
function withFlagLock(fn) {
  const token = acquireFlagLock();
  if (!token) return false;
  try { return fn(); }
  finally {
    // 只释放自己的锁；内容已变说明锁被外部动过，不能再 unlink 新主人的锁。
    try { if (fs.readFileSync(RUN_LOCK, "utf8") === token) fs.rmSync(RUN_LOCK, { force: true }); } catch { /* 锁已释放或更换，不能删除他人锁 */ }
  }
}

/** 删标记。只删自己的，或主人已经不在了的残留 —— 另一个还活着的网关（开发时手起第二个、热替换的交接间隙）
 *  写的标记不能碰：删了它，界面一划走外壳就把正在跑任务的服务停了（0.6.9 审计 13-03） */
function dropFlagLocked() {
  let pid = "";
  try { pid = fs.readFileSync(RUN_FLAG, "utf8").trim(); } catch { return true; }   // 本来就没有
  if (pid !== RUN_PID) {
    const n = /^\d+$/.test(pid) ? Number(pid) : 0;
    if (n > 0 && n !== process.pid && ownerAlive(n)) return true;
  }
  try { fs.rmSync(RUN_FLAG, { force: true }); return true; } catch { return false; }
}

function syncFlag() {
  flagTimer = null;
  const want = wantOn;
  const ok = withFlagLock(() => want ? writeAtomic(RUN_FLAG, RUN_PID, { mode: 0o600 }) : dropFlagLocked());
  if (ok) { flagOn = want; flagTries = 0; return; }
  // 写不上（存储满、home 暂时不可写、另一进程正持锁）：开始跑时没写上，界面一划走服务就停；跑完没删掉，服务永远不退出。
  // 退避重试到写成为止，状态又变了就按新的来（0.6.9 审计 13-03）
  flagOn = null;
  const ms = Math.min(30000, 500 * (1 << Math.min(flagTries++, 6)));
  flagTimer = setTimeout(guarded("同步 .run-active", syncFlag), ms);
}

export const runFlag = (on) => {
  on = !!on;
  if (on === wantOn && flagTimer) return;   // 同一状态的重试已经排着，别每次调用都立刻重来
  // 状态翻转时旧链不能继续活着：否则每次翻转都会留下一条独立重试链，之后集中写盘。
  if (flagTimer) { clearTimeout(flagTimer); flagTimer = null; }
  wantOn = on;
  if (flagOn === wantOn) return;
  syncFlag();
};
/** 主端口 listening 后才清启动残留。重复网关导入模块 / 收到退出信号时保持 false，不能碰活跃网关的状态。 */
export function markGatewayReady() {
  if (gatewayReady) return;
  gatewayReady = true;
  runFlag(false);
}

// 最近真正跑过的会话。落盘保存 —— 网关重启（热替换/重开 App）后前端还能接回原来的对话。
const LAST_SESSION_FILE = path.join(CFG.home, "ccapp-last-session.json");
export let LAST_SESSION = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(LAST_SESSION_FILE, "utf8"));
    if (j && j.id) return { id: String(j.id), at: Number(j.at) || 0 };
  } catch { /* 无最近会话时从欢迎页启动 */ }
  return null;
})();
export function rememberSession(id) {
  if (!id) return;
  LAST_SESSION = { id: String(id), at: Date.now() };
  // 临时文件 + 换名：以前直接写目标文件，写到一半被结束就留下半截 JSON，下次启动退回欢迎页（FIND-013）
  writeAtomic(LAST_SESSION_FILE, JSON.stringify(LAST_SESSION));
}
export function forgetSession() {
  try { fs.rmSync(LAST_SESSION_FILE, { force: true }); } catch { return false; }
  LAST_SESSION = null;
  return true;
}

export function reserveRun(run) {
  if (RUNS.has(run.id)) throw new Error("duplicate run id");
  RUNS.set(run.id, run);
}
export function releaseRun(run) {
  if (RUNS.get(run.id) === run) RUNS.delete(run.id);
}
export function forgetPublicSession(id) { SESSIONS.delete(id); }
export function notePublicSession(id, message) {
  if (!SESSIONS.has(id)) {
    SESSIONS.set(id, { id: id, title: message.slice(0, 60), createdAt: Date.now() });
    // 网关长跑不重启时别一直涨（0.6.9 审计 200-6-05 剩下的一半，v4pro 复核）。只拿来判断「本次起过的会话」，淘汰掉的退回查文件在不在
    if (SESSIONS.size > 5000) SESSIONS.delete(SESSIONS.keys().next().value);
  }
}
