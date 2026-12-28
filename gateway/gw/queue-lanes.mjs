import { log } from "./config.mjs";
import { RUNS } from "./runs.mjs";
// ── 生成与排队 ────────────────────────────────────────────────────────
export const QUEUE = [];                 // 等着跑的消息：{ id, message, sessionId, follow, model, permissionMode, addDirs, at }
export const RESUMED = new WeakSet();           // 解除挂起与仅挪到队首有不同含义；不把这个操作标记写进运行状态
export const wasResumed = (item) => RESUMED.has(item);
export const RUN_SESSIONS = new Map();   // runId → sessionId（新会话要等 init 才知道自己的会话号）
export const RUN_LANE = new Map();       // runId → 车道（跟在它后面排队的消息走同一条车道）

// ── 车道：同一个会话里的消息严格按顺序一条条跑，不同会话可以同时跑 ──
//   "s:<会话号>"  发给已有会话的
//   "n:<runId>"   新会话还没拿到会话号：以第一条消息的 runId 为名，后面跟着发的（follow）都进这条车道
function laneOf(item) {
  if (item.follow && RUN_LANE.get(item.follow)) return RUN_LANE.get(item.follow);
  // 跟着的那条自己还在排队、没起跑（RUN_LANE 里还没有它）：沿用它的车道，不然另开一条、变成两个会话（审查 #50 S2-03）
  const q = item.follow && QUEUE.find((x) => x.id === item.follow);
  if (q) return laneOfItem(q);
  return item.sessionId ? "s:" + item.sessionId : "n:" + (item.follow || item.id);
}
export const laneOfItem = (q) => q.lane || (q.lane = laneOf(q));
export function sidOfLane(lane) {
  if (lane.startsWith("s:")) return lane.slice(2);
  const direct = RUN_SESSIONS.get(lane.slice(2));
  if (direct) return direct;
  // 兼容根 run 没建会话、后续 run 才拿到会话号的旧车道：根没被回填时，沿同车道的 run 映射找回。
  // 新轮次会在 init 时回填根（run.mjs bindRunSession），所以这里只需兜住旧状态与故障窗口。
  for (const [rid, sid] of RUN_SESSIONS) if (RUN_LANE.get(rid) === lane) return sid;
  return null;
}
/** 这条消息真正该续的会话：明确给了 → 跟着的那条已经跑出了会话号 → 车道上记着的会话号（#120-1：
 *  跟的那条被撤销、从没启动时 RUN_SESSIONS 里没有它，但车道 n:<首条 runId> 还记着首条跑出来的会话，别因此另起一个会话） */
export const sidForItem = (item) => item.sessionId || (item.follow && RUN_SESSIONS.get(item.follow)) || sidOfLane(laneOfItem(item)) || null;

export function reserveLane(run) {
  RUN_LANE.set(run.id, run.lane);
  if (RUN_LANE.size > 1000) for (const k of [...RUN_LANE.keys()].slice(0, 500)) if (!RUNS.has(k)) RUN_LANE.delete(k);
}
export function restoreLane(r) { if (r.sessionId) RUN_SESSIONS.set(r.id, r.sessionId); }
export function dropSessionLane(id) {
  const n0 = QUEUE.length;
  for (let k = QUEUE.length - 1; k >= 0; k--) if (sidForItem(QUEUE[k]) === id) QUEUE.splice(k, 1);
  if (QUEUE.length !== n0) log(`  会话 ${id} 进了回收站，丢掉它排着的 ${n0 - QUEUE.length} 条消息`);
  for (const [rid, sid] of RUN_SESSIONS) if (sid === id) RUN_SESSIONS.delete(rid);
}
export function clearQueue() { QUEUE.length = 0; }
export function takeQueued(i) { return QUEUE.splice(i, 1)[0]; }
export function editQueued(i, message) { QUEUE[i].message = message; }
export function queueFirst(item) { QUEUE.unshift(item); }
export function queueLast(item) { QUEUE.push(item); }
export function bindRunSession(run) {
  if (!run.sessionId) return;
  RUN_SESSIONS.set(run.id, run.sessionId);
  // follow 链沿用第一条的 n:<root>。首条没建会话、后续轮次才拿到 sid 时，也必须回填根，
  // 否则根失效后 n:<root> 与 s:<sid> 会漏看彼此的占用，停止和撤销中间项也会失去会话归属。
  if (run.lane?.startsWith("n:")) {
    const root = run.lane.slice(2);
    // 既有根也刷新到新近一端；否则满 500 时循环淘汰可能立刻删掉当前车道根。
    RUN_SESSIONS.delete(root);
    RUN_SESSIONS.set(root, run.sessionId);
  }
  while (RUN_SESSIONS.size > 500) RUN_SESSIONS.delete(RUN_SESSIONS.keys().next().value);
}

// init 前追发的消息只认领了新会话车道。落盘确认目录后，连同尚在 stdin 中的消息一起补齐，
// 否则恢复时会得到只有 SID 没有项目的挂起项，严格比对项目的视图将看不见它。
export function bindFollowProject(run) {
  if (!run.sessionProject || !run.sessionId) return;
  for (const q of [...QUEUE, ...(run.pendingInject || []), ...(run.slashFlight || [])]) {
    if (q.sessionId || q.sessionProject || !q.follow || q.harnessId) continue;
    if ((q.follow === run.id || laneOfItem(q) === run.lane) && sidForItem(q) === run.sessionId)
      q.sessionProject = run.sessionProject;
  }
}

export function requeueUndelivered(run) {
  // 调用方明确要求清空时，未送达输入也一并丢弃，不能在收尾时悄悄加回来。
  if (run.dropQueue) { run.pendingInject = []; run.slashFlight = []; return; }
  if (run.pendingInject.length) {
    log(`插话 ${run.pendingInject.length} 条没来得及送达，退回队首`);
    // 用户点停止才挂起退回的插话；定时任务的时长 / 费用上限只停当前轮，用户的下一条照常可跑。
    // 若此前已经 holdLane，则 laneHeld 仍优先，后到的系统限额不能把用户主动停止解除掉。
    QUEUE.unshift(...run.pendingInject.map((it) => ({ ...it, injected: false, held: !!(((run.aborted && !run.retired) && !run.keepQueue) || run.laneHeld) })));
    run.pendingInject = [];
  }
  // 没办完的斜杠命令也退回（复核 v067b-2）。可能已经办了一半（比如压缩完了没等到 result）：一律挂起，等用户点 ⚡ 再发
  if (run.slashFlight.length) {
    log(`斜杠命令 ${run.slashFlight.length} 条没等到结果，挂起退回队首`);
    QUEUE.unshift(...run.slashFlight.map((it) => ({ ...it, injected: false, held: true })));
    run.slashFlight = [];
  }
}
