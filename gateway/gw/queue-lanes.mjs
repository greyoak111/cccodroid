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
