import { log } from "./config.mjs";

// ── 最后一道兜底：漏网的异常别带走整个网关 ──
// 以前故意不接 uncaughtException：孤儿网关（App 已经不在了，stdout 断了）要靠往 stdout 写日志时的 EPIPE 异常退出。
// 代价是任何定时器 / 子进程回调里一个形状不对的 JSON 就让网关崩了重启、重启再崩（0.6.9 审计 P1-6/11/14/15/16/19）。
// 现在接住：stdout / stderr 断了（EPIPE 那一类）照旧退出，保住孤儿自己退出的机制；别的记日志接着跑。
// 一分钟里接住太多次说明状态已经乱了，退出等 App 重拉（重拉有退避），别在坏状态里空转。

const PIPE_GONE = new Set(["EPIPE", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"]);
const BURST = 20, WINDOW = 60e3;
let hits = [];

function isStdioPipeGone(e) {
  if (!e || !PIPE_GONE.has(e.code)) return false;
  if (e.syscall === "write" && (e.fd === 1 || e.fd === 2)) return true;
  if (process.stdout?.destroyed || process.stderr?.destroyed) return true;
  return false;
}

export function installCrashGuard() {
  for (const s of [process.stdout, process.stderr]) {
    s?.on?.("error", (e) => { if (e && PIPE_GONE.has(e.code)) process.exit(0); });
  }
  process.on("uncaughtException", (e) => {
    if (isStdioPipeGone(e)) process.exit(0);
    const now = Date.now();
    hits = hits.filter((t) => now - t < WINDOW); hits.push(now);
    try { log(`⚠️ 未捕获的异常（已接住，网关继续运行）: ${(e && e.stack) || e}`); } catch {}
    if (hits.length > BURST) { try { log("⚠️ 一分钟内接住的异常太多，退出等 App 重新拉起"); } catch {} process.exit(1); }
  });
  process.on("unhandledRejection", (e) => log(`未处理的 Promise 拒绝: ${(e && e.stack) || e}`));
}

/** 包一层：回调 / 定时器里抛的异常只记日志，不往外冒（label 写进日志，好查是谁） */
export function guarded(label, fn) {
  return function (...a) {
    try { return fn.apply(this, a); }
    catch (e) { log(`⚠️ ${label} 出错（已跳过）: ${(e && e.stack) || e}`); }
  };
}

// ── 退出前要做的事（SIGTERM / SIGINT）：防抖还没落盘的状态写下去、收掉自己起的子进程 ──
// 以前 SIGTERM 直接 exit：正在跑的 claude 成了孤儿接着写、接着计费，5 秒防抖的用量 / 300ms 的会话钉选没写下去（0.6.9 审计 P1-3、195-W.2）
const SHUTDOWN = [];
/** 登记一个退出前要跑的同步函数（异步的不等） */
export function onShutdown(label, fn) { SHUTDOWN.push([label, fn]); }
/** 依次跑登记过的退出钩子，单个出错不影响别的 */
export function runShutdown() {
  for (const [label, fn] of SHUTDOWN.splice(0)) { try { fn(); } catch (e) { try { log(`⚠️ 退出钩子 ${label} 出错: ${e.message}`); } catch {} } }
}
