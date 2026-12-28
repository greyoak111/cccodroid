import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CFG, HERE, log, SID_RE } from "./config.mjs";
import { onShutdown } from "./crashguard.mjs";
import { keepBad, readStateStrict, stateUnread, writeAtomic } from "./statefile.mjs";
import { RUNS, isGatewayReady, runFlag, runList } from "./runs.mjs";
import { RUN_SESSIONS, QUEUE, restoreLane, sidOfLane, sidForItem, queueLast } from "./queue-lanes.mjs";
import { sessionPresence } from "./session-trash.mjs";
import { defaultCatalog } from "./session-catalog.mjs";
import { CLAUDE_HARNESS } from "./harness-contract.mjs";
import { findSessionCopies, findSessionFile } from "./session-index.mjs";
import { sealSession } from "./integrity.mjs";
import { markIncomplete } from "./incomplete.mjs";
// 存中文键 + 变量，界面用同一份词典翻（状态经 SSE 下发，不经过 sendJson 的按请求翻译）
export const RECOVER_WARNS = [];
const warnRecover = (key, vars) => { if (!RECOVER_WARNS.some((w) => w.key === key)) RECOVER_WARNS.push({ key, vars: vars || {} }); };
export function holdForStorage(q) {
  q.held = q.storageHold = true;
  warnRecover("读取历史失败：{msg}", { msg: "I/O" });
}
// ── 被系统杀掉后接得上（A2）──────────────────────────────────────────
// 正在跑的这一轮 + 排队的消息，每次状态变化都落盘；正常收尾、队列清空时删掉。
// App 连同网关被系统结束时它留下来：下次启动把那一轮记成「已中断」（前端给「继续」），
// 排队的消息原样放回队列、一律挂起 —— 杀掉之后不许自己发出去，用户点 ⚡ 才发。
const RUN_MARK = path.join(CFG.home, "ccapp-run-mark.json");
const INTR_FILE = path.join(CFG.home, "ccapp-interrupted.json");
const TEXT_KEEP = 64 << 10;     // 运行标记里每轮留的提问字数（标记每次排队变化都重写，别存整条 200 万字）
// 中断的原因要分得清（0.6.9 审计 195-A.11：以前一律说「App 在后台被系统结束」）：
//   标记里记着安装包清单的指纹，下次启动对不上 → App 更新了；收到 SIGTERM / SIGINT 正常退出时记一笔 stop → 网关被关闭或重启；
//   两样都没有 → 没打招呼就没了（系统回收、强行停止）
const APP_ID = (() => { try { return crypto.createHash("sha256").update(fs.readFileSync(path.join(HERE, "FILES"))).digest("hex").slice(0, 16); } catch { return ""; } })();
let STOPPING = false;
let recoveryHandoffs = [];   // 调度账本暂时写不了时，从旧运行标记带到下一次启动的交接证据
export function forgetRecoveryHandoff(taskId, at) {
  recoveryHandoffs = recoveryHandoffs.filter((s) => s.taskId !== taskId || s.scheduledAt !== at);
}
onShutdown("运行标记", () => {
  // 主端口都没拿到的重复网关没有自己的运行状态；退出时绝不能替活跃网关提交/删除恢复记录。
  if (!isGatewayReady()) return;
  STOPPING = true; if (RUNS.size || INTERRUPTED !== savedInterrupted) saveRunMark();
});
export function saveRunMark() {
  // 「有任务」标记跟着同步：在跑的，加上排着、会自己发出去的（挂起等 ⚡ 的不算）。外壳据此判断划掉时能不能停服务（审查 0601b）
  runFlag(RUNS.size > 0 || QUEUE.some((q) => !q.held));
  const dirty = INTERRUPTED !== savedInterrupted && !persistInterrupted();
  // 回执暂时写不上时不能冻结整份运行标记：把回执、当前轮次和待发项一起原子写下。
  return writeRunMark(dirty ? INTERRUPTED : null);
}
let markedInterrupted = null;
// 只给测试用：模拟「重启是新进程」——恢复时记下的标记快照同步状态归零（真实重启本来就是新的模块状态）
export function _resetRunMarkForTest() { markedInterrupted = null; }
function warnRunMarkWrite() {
  warnRecover("运行状态没保存上（存储可能满了或没有权限）：App 被系统结束时，这一轮可能没法恢复或继续。");
  return false;
}
function writeRunMark(interrupted) {
  try {
    if (!RUNS.size && !QUEUE.length && !interrupted && !recoveryHandoffs.length) {
      fs.rmSync(RUN_MARK, { force: true }); markedInterrupted = null; return true;
    }
    const live = runList().filter((r) => !r.ended);
    const ok = writeAtomic(RUN_MARK, JSON.stringify({
      ...(APP_ID ? { app: APP_ID } : {}), ...(STOPPING ? { stop: true } : {}),
      // done：已经答完、只是进程还留着等后台任务回报，而且任务也都清零了 —— 这时被结束不算中断
      // text 以前截 4000 字、别的都不存：没建会话的「重发」长消息后半截悄悄没了，项目 / 模型 / 权限也回落全局（195-AA.5）。
      // 现在存到 64K（更长的标 textCut，界面要说），连同发送参数 req、定时任务身份 sched（AA.3）
      ...(interrupted ? { interrupted } : {}), ...(recoveryHandoffs.length ? { schedHandoffs: recoveryHandoffs } : {}),
      runs: live.map((r) => ({ id: r.id, sessionId: r.sessionId, ...(r.harnessId ? { harnessId:r.harnessId, generation:r.generation } : {}), ...(r.sessionProject ? { sessionProject: r.sessionProject } : {}), ...(r.cwd ? { cwd: r.cwd } : {}), text: r.text.slice(0, TEXT_KEEP), ...(r.text.length > TEXT_KEEP ? { textCut: true } : {}),
        startedAt: r.startedAt, ...(r.req && Object.keys(r.req).length ? { req: r.req } : {}), ...(r.sched ? { sched: r.sched } : {}),
        // 有副作用、还没等到结果的工具（FIND-039/049）：恢复后由「继续」卡提示，界面才知道哪些操作不能当没发生
        ...(r.sideTools?.size ? { sideTools: [...r.sideTools.values()].slice(-20) } : {}),
        // 还没起进程（等确认卡、等桥、核验程序…）：claude 根本没收到这条，恢复后只能「重发」不能「继续」（195-P.3）
        ...(r.preSpawn ? { unstarted: true } : {}),
        ...(r.sealBase?.hash && r.sealBase.sid === r.sessionId ? { sealBase: { size: r.sealBase.size, hash: r.sealBase.hash } } : {}),
        ...(r.idle && !r.bgTasks ? { done: true } : {}) })),
      // 已经写进 stdin、claude 还没吃进去的插话也算排队的：一起留下
      // 新会话首条还没拿到会话号时跟着发的（只有 follow）：首条已经结束、不在 runs 里了，重启后就认不出属于哪个会话。
      // 落盘时把会话号补实（#97 02-005；跟的那条被撤销时按车道找首条跑出来的会话，#120-1）
      // 送进去还没等到结果的斜杠命令也留下，挂起（可能已经办了一半，等用户点 ⚡ 再发）
      queue: [...live.flatMap((r) => [...(r.pendingInject || []).map((it) => ({ ...it, injected: false })), ...(r.slashFlight || []).map((it) => ({ ...it, injected: false, held: true }))]), ...QUEUE]
        .map((q) => { const sid = sidForItem(q); return sid ? { ...q, sessionId: sid, lane: "s:" + sid } : q; }),
    }));
    if (ok) markedInterrupted = interrupted;
    return ok || warnRunMarkWrite();
  } catch {
    // 写不上（满盘、没有权限）：这一轮被结束时可能恢复不了，得让界面知道（FIND-041）
    return warnRunMarkWrite();
  }
}
// 中断记录是个列表：并行时一次会断好几轮，每个会话都要有自己的「继续」卡（群友 Yhaizg 11-01：升级时三个会话在跑，只提示了一个）
// 旧版本存的是单条对象，读的时候包成列表
const INTR_MAX = 20;
const unsent = e => e.unstarted || e.why === "card" || e.why === "unstarted";
const projectOf = e => e.sessionProject || e.req?.sessionProject || "";
// 运行 ID 只用于同一轮的幂等重放。续答、覆盖和清理则必须指向同一副本及同一异构代次。
function matchesReceipt(e, run) {
  if (!run?.sessionId || run.sessionId !== e.sessionId) return false;
  const harness = run.harnessId || CLAUDE_HARNESS;
  if ((e.harnessId || CLAUDE_HARNESS) !== harness) return false;
  const a = projectOf(e), b = projectOf(run);
  if (harness !== CLAUDE_HARNESS) return a === b && e.generation === run.generation;
  if (a && b) return a === b;
  const copies = findSessionCopies(e.sessionId, { strict: true });
  if (!copies || copies.length > 1 || (!copies.length && unsent(e))) return false;
  return (!a && !b) || copies[0]?.project === (a || b);
}
export const hasInterrupted = run => INTERRUPTED.some(e => matchesReceipt(e, run));
function holdForeign(e, sid = e.sessionId) {
  if (!sid || !e.harnessId || e.harnessId === CLAUDE_HARNESS) return;
  try {
    defaultCatalog.holdRecovered({ publicSessionId: sid, projectKey: projectOf(e),
      harnessId: e.harnessId, generation: e.generation });
  } catch (err) {
    // 坏标记不能阻止其余队列恢复。合法 SID 至少隔离为不可调度地址，不从 Claude 同号文件接管。
    log("无法恢复会话归属: " + err.message);
    if (typeof sid === "string" && SID_RE.test(sid) && !defaultCatalog.isForeign(sid)) {
      defaultCatalog.holdRecovered({ publicSessionId: sid, harnessId: "invalid-recovery" });
    }
  }
}
const intrList = (v) => (Array.isArray(v) ? v : v ? [v] : []).filter((e) => e && typeof e === "object" && e.id).slice(-INTR_MAX)
  .map(e => !e.sessionProject && projectOf(e) ? { ...e, sessionProject: projectOf(e) } : e);
// 读的时候顺手丢掉会话已经不在了的（老版本回收时没清）：没建会话的照留
const diskInterrupted = readStateStrict(INTR_FILE, { shape: intrList, fallback: () => [] }).data;
// 非法标识不需要探测历史文件。合法标识等回收站事务恢复完成再判定。
const validInterrupted = diskInterrupted.filter(e => !e.sessionId || SID_RE.test(e.sessionId));
export let INTERRUPTED = validInterrupted.length === diskInterrupted.length ? diskInterrupted : validInterrupted;
let filteredOnBoot = false;
function filterInterrupted() {
  // 只在启动识别上一任留下的旧卡。恢复重放时刚生成的中断记录可能尚无 JSONL。
  if (filteredOnBoot) return;
  filteredOnBoot = true;
  const filtered = INTERRUPTED.filter(e => !e.sessionId || e.harnessId || unsent(e) || sessionPresence(e.sessionId, projectOf(e)) !== "missing");
  if (filtered.length !== INTERRUPTED.length) INTERRUPTED = filtered;
}
// 加载时滤掉的中断卡也要落盘；否则恢复同号会话后旧卡会回来。
let savedInterrupted = diskInterrupted;
function persistInterrupted() {
  // 空回执走 unlink，同样不能覆盖尚未读出、也没有留底的原件。
  if (stateUnread(INTR_FILE)) {
    let gone = false;
    try { fs.lstatSync(INTR_FILE); } catch (e) { gone = e.code === "ENOENT"; }
    if (!gone) return warnRunMarkWrite();
  }
  // 若运行标记里已有权威快照，先更新它，才提交另一份。否则两次写之间被结束，旧快照会盖掉新回执。
  if (markedInterrupted && markedInterrupted !== INTERRUPTED && !writeRunMark(INTERRUPTED)) return false;
  try {
    if (!INTERRUPTED.length) fs.rmSync(INTR_FILE, { force: true });
    else if (!writeAtomic(INTR_FILE, JSON.stringify(INTERRUPTED))) return warnRunMarkWrite();
    savedInterrupted = INTERRUPTED;
    return true;
  } catch { return warnRunMarkWrite(); }
}
/** 落盘成功回 true（写到一半被杀不留半个 JSON：临时文件 + fsync + 换名） */
export function restoreInterruptedSnapshot(previous) { INTERRUPTED = previous; }
export function setInterrupted(list) {
  INTERRUPTED = intrList(list);
  return persistInterrupted();
}
/** 这个会话又跑起来了：去掉它的中断记录。没建立会话的（sid 为空）互相分不清，一律不在这里清 ——
 *  界面「重发」「忽略」时按记录 id 单独清（/api/interrupted/dismiss）。以前空会话号会把别的未建会话的中断记录一起清掉（#149-2） */
export function dropInterrupted(run) {
  const left = INTERRUPTED.filter(e => !matchesReceipt(e, run));
  if (left.length === INTERRUPTED.length) return false;
  INTERRUPTED = left;
  return true;
}
// 仅整会话回收时允许清除同 SID 下全部项目的回执。
export function dropAllInterrupted(sid) {
  if (sid && INTERRUPTED.some(e => e.sessionId === sid)) INTERRUPTED = INTERRUPTED.filter(e => e.sessionId !== sid);
}
export function clearInterrupted(target) {
  const run = typeof target === "string" ? { sessionId: target } : target;
  const prev = INTERRUPTED, prevMarked = markedInterrupted;
  if (!dropInterrupted(run)) return true;
  if (!persistInterrupted()) {
    INTERRUPTED = prev;
    // MARK 已先写成功、INTR 后写失败时，两份权威不能只回滚其中一份。
    // 按进入时的快照补写 MARK；markedInterrupted 只随成功补写恢复，否则崩溃后会按半套状态恢复。
    if (markedInterrupted !== prevMarked) {
      // writeRunMark 只在成功时推进 markedInterrupted；补写也失败就保留 MARK(B) 对应的标记，
      // 让下一次 persistInterrupted 仍能看出 A 尚未写回，而不是谎称回滚已完成。
      if (!writeRunMark(prevMarked)) warnRunMarkWrite();
    }
    return false;
  }
  return true;
}
/** 启动时要认领投递结果的模块在这里挂（定时任务记失败、去重）。若销账失败，钩子可返回仍需保留的交接证据。 */
export const RECOVER_HOOKS = [];
function readRunMark() {
  let m;
  try { m = JSON.parse(fs.readFileSync(RUN_MARK, "utf8")); } catch (e) {
    if (e.code !== "ENOENT") {
      keepBad(RUN_MARK, `读不了（${e.code || "JSON 坏了"}），中断记录没恢复`);
      warnRecover("上次的运行状态没恢复（记录读不了或格式不对），中断的轮次和排队的消息不会出现；原文件已留底。");
    }
    return;
  }
  if (!m || typeof m !== "object") {
    keepBad(RUN_MARK, "形状不对，中断记录没恢复");
    warnRecover("上次的运行状态没恢复（记录读不了或格式不对），中断的轮次和排队的消息不会出现；原文件已留底。");
    return;
  }
  return m;
}
/** 启动时调一次：上一任留下的标记 → 中断记录 + 挂起的队列。
 *  标记是唯一的来源：中断记录和队列都落了盘才把它换掉 / 删掉。以前一读完就删，
 *  这时再被系统结束（或中断记录没写上），没建会话的那几轮和排着的消息就都没了（0.6.9 审计 #183）。
 *  写好了但标记没来得及删、下次又读一遍：按记录 id、消息 id 去重，不会出两张卡、两条消息 */
export function recoverRunMark() {
  const m = readRunMark();
  // MARK 的回执快照先于 INTR 提交，不能让已被取代的旧文件占住会话地址。
  const hasSnapshot = Array.isArray(m?.interrupted);
  const receipts = hasSnapshot ? intrList(m.interrupted) : INTERRUPTED;
  for (const e of receipts) holdForeign(e);
  if (!hasSnapshot) filterInterrupted();
  if (!m) return;
  const interrupted = hasSnapshot ? receipts : INTERRUPTED;
  // 已完成的轮次也能替排队项补全会话号，但不生成中断卡。
  const runs = (Array.isArray(m.runs) ? m.runs : m.run ? [m.run] : []).filter((r) => r && r.id).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  const queued = (Array.isArray(m.queue) ? m.queue : []).filter((q) => q && q.id && typeof q.message === "string");
  for (const r of runs) {
    restoreLane(r);
    if (!r.done) holdForeign(r);
  }
  for (const q of queued) holdForeign(q, restoredSid(q));
  // 被结束的那几轮没走收尾，会话记录没重新封签：下一轮会被当成「在应用外被改过」去提醒模型（0.6.9 审计 195-A.8）。
  // 起进程时拍的底存在标记里：记录只是在那之后往后追加了（claude 自己写的），照常封签；前面被改了才标 edited
  for (const r of Array.isArray(m.runs) ? m.runs : []) {
    if (!r || r.harnessId || !r.sessionId || !r.sealBase || !Number.isFinite(r.sealBase.size) || typeof r.sealBase.hash !== "string") continue;
    try { const f = findSessionFile(String(r.sessionId), typeof r.cwd === "string" ? r.cwd : undefined, r.sessionProject || "")?.file; if (f) sealSession(String(r.sessionId), f, { base: r.sealBase }); } catch (e) { log(`[封签] ${e.message}`); }
  }
  const cause = m.app && APP_ID && m.app !== APP_ID ? "update" : m.stop ? "stop" : null;
  const now = Date.now(), fresh = runs.filter((r) => !r.done).map((r) => {
    log(`⚠️ 上一轮没跑完就被结束了（会话 ${r.sessionId || "未建立"}），已标为中断`);
    const e = { ...r, at: now, ...(cause ? { cause } : {}), ...(r.unstarted && !r.why ? { why: "unstarted" } : {}) };
    // 标记可能被手改坏：台账只收字符串、条数和长度都封顶（FIND-039/049）
    const side = Array.isArray(r.sideTools) ? r.sideTools.filter((x) => typeof x === "string").slice(-20).map((s) => s.slice(0, 200)) : [];
    if (side.length) e.sideTools = side; else delete e.sideTools;
    return e;
  });
  let committed = true;
  markedInterrupted = null;
  if (fresh.length || hasSnapshot) {
    // 上次没处理的中断记录留着；同一个会话以这次的为准。
    const ids = new Set(fresh.map(r => r.id));
    INTERRUPTED = intrList([...interrupted.filter(e => !ids.has(e.id) && !fresh.some(r => matchesReceipt(e, r))), ...fresh]);
    // 无论原标记带不带快照，都记下「标记必须与这份回执一致」：之后 INTR 的任何变化都会先同步标记；
    // 标记写不进时清 INTR 也会一并失败，不留「界面说已忽略、旧 runs 还在盘上、下次启动复活」的窗口（复核 P2-1）。
    markedInterrupted = INTERRUPTED;
    committed = persistInterrupted();
    // 旧版本留下的运行标记里没有这个标记：接着补上（FIND-040）
    for (const e of fresh) if (e.sessionId && !e.harnessId) markIncomplete(e.sessionId, e.id);
  }
  restoreQueue(queued);
  // 投递证据也包括已完成的轮次、恢复时因会话不存在而丢掉的队列项；不依赖中断回执写成功。
  const handoffs = Array.isArray(m.schedHandoffs) ? m.schedHandoffs.filter((s) => s && typeof s.taskId === "string" && Number.isFinite(s.scheduledAt)) : [];
  recoveryHandoffs = [];
  for (const h of RECOVER_HOOKS) {
    try { recoveryHandoffs.push(...(h(fresh, { runs, queue: queued, handoffs }) || [])); }
    catch (e) { log("中断恢复钩子出错: " + e.message); }
  }
  // 第一次回执写失败时保留原件；以后状态变了，saveRunMark 把未提交的回执和新工作一起存。
  if (committed && !saveRunMark()) log("⚠️ 运行标记没更新上，下次启动会再恢复一次（按 id 去重）");
}
function restoredSid(q) {
  return q.sessionId || RUN_SESSIONS.get(q.follow) || (typeof q.lane === "string" && sidOfLane(q.lane));
}
function restoreQueue(queued) {
  for (const q of queued) {
    const sid = restoredSid(q);
    const at = !q.harnessId && sid && sessionPresence(sid, q.sessionProject || "");
    // 确认删除后才清理；临时读错不能把唯一的待发正文从磁盘抹掉。
    if (at === "missing") { log(`  会话 ${sid} 已不在，丢掉它排着的一条消息`); continue; }
    if (QUEUE.some((x) => x.id === q.id)) continue;
    const restored = { ...q, ...(sid ? { sessionId: sid, lane: "s:" + sid } : {}), held: true, intr: true };
    if (at === "unreadable") holdForStorage(restored);
    queueLast(restored);
  }
  if (QUEUE.length) log(`  排队的 ${QUEUE.length} 条消息已放回队列（挂起，等用户点 ⚡）`);
}


export const interruptionDirty = () => INTERRUPTED !== savedInterrupted;
