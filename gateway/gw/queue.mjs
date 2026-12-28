import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { CFG, HERE, LAST_LANG, log, tr, tz } from "./config.mjs";
import { onShutdown } from "./crashguard.mjs";
import { SETTINGS, saveSettings, capList } from "./settings-store.mjs";
import { keepBad, writeAtomic } from "./statefile.mjs";
import { clearIncomplete, markIncomplete } from "./incomplete.mjs";
import { PERM_MODES, PROVIDER, keyOf, providerById } from "./providers.mjs";
import { effectiveModel } from "./sessmodel.mjs";
// 这个会话真跑时用哪家：钉的 → 项目默认 → 全局（和 run.mjs 的 pickProvider 一致；只看钉的会漏掉项目，#102 04-004）
const runProvider = (sid, project = "") => providerById(effectiveModel(sid, null, undefined, project).provider) || PROVIDER;
import { isLoginMode } from "./models.mjs";
import { findSessionCopies, findSessionFile, sessionPresence, validSessionProject } from "./sessions.mjs";
import { sealSession } from "./integrity.mjs";
import { killRunProcs, killTree, onSafeModeChange, safeModePerm } from "./claude.mjs";
import { forgetTasksSeen, goalCheck, goalCheckAsync, tasksCheck } from "./goal.mjs";
import { LAST_SESSION, RUNS, SESSIONS, TRASH_HOOKS, isGatewayReady, latestRun, maxParallel, runFlag, runList } from "./runs.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { BOOT, publish } from "./bus.mjs";
import { execIntent, forgetRunSessionState, lostProvider, pickProvider, sessionRunError, startRun } from "./run.mjs";
import { cleanMergeFrom } from "./merge.mjs";
import { LOCAL_CMD_RE } from "./modelcmd.mjs";
import { tamperPending } from "./tamper.mjs";
import { RATE_LIMITS } from "./stream.mjs";

// 全局权限事件也必须带每轮真实模式：受限轮次不会被全局提权，重放旧事件时不能把它们误写成全局值。
const permRunModes = () => Object.fromEntries([...RUNS].flatMap(([id, r]) => typeof r?.permMode === "string" && r.permMode ? [[id, r.permMode]] : []));

// 安全模式切换：开启时立即降权所有在跑轮次（含项目覆盖）
onSafeModeChange((on) => {
  const eff = safeModePerm(SETTINGS.permissionMode);
  if (on) {
    for (const r of RUNS.values()) {
      if (!r.setMode) continue;
      const cur = r.permMode || SETTINGS.permissionMode || "default";
      const clamped = safeModePerm(cur);
      if (clamped !== cur || cur === "bypassPermissions" || cur === "auto" || cur === "acceptEdits") {
        r.setMode(clamped);
        for (const e of r.log || []) if (e.type === "init") e.permissionMode = clamped;
      }
    }
  }
  publish({ type: "perm_mode", mode: eff, runModes: permRunModes() });
});

// ── 生成与排队 ────────────────────────────────────────────────────────
export const QUEUE = [];                 // 等着跑的消息：{ id, message, sessionId, follow, model, permissionMode, addDirs, at }
const RESUMED = new WeakSet();           // 解除挂起与仅挪到队首有不同含义；不把这个操作标记写进运行状态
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
function sidOfLane(lane) {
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
/** 这条车道上正在跑的那一轮（没有就 null）。新会话 init 之后会话号和车道名对得上 */
function laneRun(lane) {
  const sid = sidOfLane(lane);
  for (const r of RUNS.values()) if (r.lane === lane || (sid && r.sessionId === sid)) return r;
  return null;
}
const sameLane = (q, run) => { const l = laneOfItem(q), sid = sidOfLane(l); return l === run.lane || (!!sid && sid === run.sessionId); };
let RUN_N = 0;
const newRunId = () => `r${BOOT}${(++RUN_N).toString(36)}`;

// 待批的写文件请求给界面看的样子：要写的内容几 MB 时，每次 state / hello 和事件回放里都是整份（实测 2 MB 输入 → 4 MB 事件，
// 几次广播就挤掉 32 MB 的回放环，0.6.9 审计 195-B.4）。只截文件内容这几个字段（卡片本来也只显示前几十行），
// 命令、路径不截：批的是什么必须看全。批准时网关照旧用 claude 发来的原样（run.perms 里存的是全的）
const PERM_FIELD_MAX = 64 << 10;
const CUT_FIELDS = ["content", "old_string", "new_string", "new_source"];
const cutStr = (s) => (typeof s === "string" && s.length > PERM_FIELD_MAX ? s.slice(0, PERM_FIELD_MAX) : s);
export function permView(p) {
  const i = p && p.input;
  if (!i || typeof i !== "object" || JSON.stringify(i).length <= PERM_FIELD_MAX) return p;
  const out = { ...i }, cut = {};
  for (const k of CUT_FIELDS) if (typeof out[k] === "string" && out[k].length > PERM_FIELD_MAX) { cut[k] = { chars: out[k].length, lines: out[k].split("\n").length }; out[k] = cutStr(out[k]); }
  if (Array.isArray(out.edits)) out.edits = out.edits.slice(0, 50).map((e) => (e && typeof e === "object" ? { ...e, old_string: cutStr(e.old_string), new_string: cutStr(e.new_string) } : e));
  return { ...p, input: out, ...(Object.keys(cut).length ? { inputCut: cut } : {}) };
}

const runInfo = (r) => r && {
  id: r.id, cid: r.cid, text: r.text.slice(0, 2000), sessionId: r.sessionId, sessionProject: r.sessionProject || "", follow: r.follow, startedAt: r.startedAt,
  perms: r.perms ? [...r.perms.values()].map(permView) : [],
  // sealed：答完了、后台任务还在，但 stdin 已关——插话、停单个任务都送不进去，只能等它结束或整个停掉
  idle: !!r.idle, sealed: !!r.idle && !r.inputOpen && !r.ended, bg: r.bgTasks || 0, bgList: r.bgList || [], auto: r.auto || null, permMode: r.permMode || null,
  ...(r.lastEvAt ? { lastEvAt: r.lastEvAt } : {}),
};

/** 改权限模式：存进设置（下一轮沿用），正在跑的那一轮当场切（set_permission_mode） */
/** 切全局权限模式。模式不认识回 false；否则回 { mode: 实际生效的, saved: 落盘没有 }——
 *  安全模式下不问人的几档会退回 default，接口要回生效的那个，别让界面显示「已切到全部放行」（0.6.9 审计 195-A.6） */
export function setPermMode(mode, { persist = true } = {}) {
  if (!PERM_MODES.includes(mode)) return false;
  if (SETTINGS.permissionMode !== mode) log(`权限模式 ${SETTINGS.permissionMode} → ${mode}`);   // 排障时看得出是谁、何时切的
  SETTINGS.permissionMode = mode;
  // 设置路由要一次请求只写一次盘（中途写盘 + 后面校验失败就是半套设置，FIND-051），由它传 persist:false 自己落盘
  const saved = persist ? saveSettings() !== false : undefined;
  const eff = safeModePerm(mode);   // 安全模式下不问人的几档退回 default（见 claude.mjs），界面显示实际生效的
  const isPermissive = (m) => m === "bypassPermissions" || m === "acceptEdits" || m === "auto";
  for (const r of RUNS.values()) if (r.setMode) {
    // 无人值守 / 定时任务 / 非后台自动轮次绝不接受全局广播提权；仅在收紧权限时允许降权
    const isRestricted = !!(r.unattended || r.sched || (r.auto && r.auto !== "bg"));
    if (isRestricted) {
      if (!isPermissive(eff) && isPermissive(r.permMode || "default")) {
        r.setMode(eff);
        for (const e of r.log || []) if (e.type === "init") e.permissionMode = eff;
      }
      continue;
    }
    r.setMode(eff);
    // 重放（切回会话、断线重连）时 init 里还是起跑时的模式，会把界面改回去，用户想收紧也发不出去（安全通告 GHSA-2w6p）
    for (const e of r.log || []) if (e.type === "init") e.permissionMode = eff;
  }
  const runModes = permRunModes();
  publish({ type: "perm_mode", mode: eff, runModes });
  return { mode: eff, saved, runModes };
}
// 恢复失败得让用户看见（FIND-041）：以前只写进 gateway.log，界面上既没有中断卡、也没有任何提示。
// 存中文键 + 变量，界面用同一份词典翻（状态经 SSE 下发，不经过 sendJson 的按请求翻译）
export const RECOVER_WARNS = [];
const warnRecover = (key, vars) => { if (!RECOVER_WARNS.some((w) => w.key === key)) RECOVER_WARNS.push({ key, vars: vars || {} }); };
function holdForStorage(q) {
  q.held = q.storageHold = true;
  warnRecover("读取历史失败：{msg}", { msg: "I/O" });
}
export function snapshot() {
  return {
    run: runInfo(latestRun()),           // 旧字段：最近开始的那一轮
    runs: runList().map(runInfo),
    maxParallel: maxParallel(),
    tamper: tamperPending(),           // 应用文件被改过、已还原：界面提示一次（见 tamper.mjs）
    queue: QUEUE.map((q) => ({ id: q.id, cid: q.cid, text: q.message.slice(0, 500), sessionId: q.sessionId, sessionProject: q.sessionProject || "", follow: q.follow, at: q.at, held: !!q.held, intr: !!q.intr,
      ...(q.sched ? { sched: true } : {}), ...(q.held && q.storageHold ? { storageHold: true } : {}) })),
    provider: PROVIDER.id,
    model: SETTINGS.model || PROVIDER.defaultModel || null,
    lastSessionId: LAST_SESSION ? LAST_SESSION.id : null,
    interrupted: INTERRUPTED,
    recoverWarns: RECOVER_WARNS,
  };
}
export const publishState = () => { const saved = saveRunMark(); publish({ type: "state", ...snapshot() }); return saved; };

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
      runs: live.map((r) => ({ id: r.id, sessionId: r.sessionId, ...(r.sessionProject ? { sessionProject: r.sessionProject } : {}), ...(r.cwd ? { cwd: r.cwd } : {}), text: r.text.slice(0, TEXT_KEEP), ...(r.text.length > TEXT_KEEP ? { textCut: true } : {}),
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
const intrList = (v) => (Array.isArray(v) ? v : v ? [v] : []).filter((e) => e && typeof e === "object" && e.id).slice(-INTR_MAX);
// 读的时候顺手丢掉会话已经不在了的（老版本回收时没清）：没建会话的照留
const diskInterrupted = (() => {
  try { return intrList(JSON.parse(fs.readFileSync(INTR_FILE, "utf8"))); } catch {}
  return [];
})();
export let INTERRUPTED = diskInterrupted;
function filterInterrupted() {
  const filtered = INTERRUPTED.filter(e => !e.sessionId || !sessionGone(e.sessionId));
  if (filtered.length !== INTERRUPTED.length) INTERRUPTED = filtered;
}
// 加载时滤掉的中断卡也要落盘；否则恢复同号会话后旧卡会回来。
let savedInterrupted = INTERRUPTED.length === diskInterrupted.length ? INTERRUPTED : diskInterrupted;
function persistInterrupted() {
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
export function setInterrupted(list) {
  INTERRUPTED = intrList(list);
  return persistInterrupted();
}
/** 这个会话又跑起来了：去掉它的中断记录。没建立会话的（sid 为空）互相分不清，一律不在这里清 ——
 *  界面「重发」「忽略」时按记录 id 单独清（/api/interrupted/dismiss）。以前空会话号会把别的未建会话的中断记录一起清掉（#149-2） */
function dropInterrupted(sid) {
  if (!sid) return false;
  const left = INTERRUPTED.filter((e) => e.sessionId !== sid);
  if (left.length === INTERRUPTED.length) return false;
  INTERRUPTED = left;
  return true;
}
export function clearInterrupted(sid) {
  const prev = INTERRUPTED, prevMarked = markedInterrupted;
  if (!dropInterrupted(sid)) return true;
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
// 会话进了回收站：它的中断记录没用了（不然启动时还会拿它当目标会话打开、挂一张「继续」卡，#173-5）；
// 正开着它的界面收到 session_gone 自己退回新对话（服务端删的：项目连目录删、定时任务不存对话、别的窗口，#173-4）
TRASH_HOOKS.push((id) => {
  SESSIONS.delete(id);
  idleDisarm(id);
  forgetRunSessionState(id);
  forgetTasksSeen(id);
  dropInterrupted(id);
  const incompleteSaved = clearIncomplete(id);   // 别把旧未完成标记留给同号的将来（FIND-040）
  // 排着的消息也丢掉：不然名额一空就拿已删的会话号去 --resume，claude 报 No conversation found，这条消息悄悄没了（0.6.9 审计 195-W.1）
  // 注意：必须先借 RUN_SESSIONS 反查挂起跟进项所属会话并清掉队列，最后再删 RUN_SESSIONS 映射
  const n0 = QUEUE.length;
  for (let k = QUEUE.length - 1; k >= 0; k--) if (sidForItem(QUEUE[k]) === id) QUEUE.splice(k, 1);
  if (QUEUE.length !== n0) log(`  会话 ${id} 进了回收站，丢掉它排着的 ${n0 - QUEUE.length} 条消息`);
  for (const [rid, sid] of RUN_SESSIONS) if (sid === id) RUN_SESSIONS.delete(rid);
  publish({ type: "session_gone", id });
  // 状态先从界面撤下，但磁盘未更新时不能把回收通知标成完成。
  const saved = publishState();
  if (!incompleteSaved || !saved || INTERRUPTED !== savedInterrupted) throw new Error(tz("没保存上：存储满了或没有权限"));
});
/** 启动时要认领投递结果的模块在这里挂（定时任务记失败、去重）。若销账失败，钩子可返回仍需保留的交接证据。 */
export const RECOVER_HOOKS = [];
/** 启动时调一次：上一任留下的标记 → 中断记录 + 挂起的队列。
 *  标记是唯一的来源：中断记录和队列都落了盘才把它换掉 / 删掉。以前一读完就删，
 *  这时再被系统结束（或中断记录没写上），没建会话的那几轮和排着的消息就都没了（0.6.9 审计 #183）。
 *  写好了但标记没来得及删、下次又读一遍：按记录 id、消息 id 去重，不会出两张卡、两条消息 */
export function recoverRunMark() {
  filterInterrupted();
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
  // 被结束的那几轮没走收尾，会话记录没重新封签：下一轮会被当成「在应用外被改过」去提醒模型（0.6.9 审计 195-A.8）。
  // 起进程时拍的底存在标记里：记录只是在那之后往后追加了（claude 自己写的），照常封签；前面被改了才标 edited
  for (const r of Array.isArray(m.runs) ? m.runs : []) {
    if (!r || !r.sessionId || !r.sealBase || !Number.isFinite(r.sealBase.size) || typeof r.sealBase.hash !== "string") continue;
    try { const f = findSessionFile(String(r.sessionId), typeof r.cwd === "string" ? r.cwd : undefined, r.sessionProject || "")?.file; if (f) sealSession(String(r.sessionId), f, { base: r.sealBase }); } catch (e) { log(`[封签] ${e.message}`); }
  }
  // 已完成的轮次也能替排队项补全会话号，但不生成中断卡。
  const runs = (Array.isArray(m.runs) ? m.runs : m.run ? [m.run] : []).filter((r) => r && r.id).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  const queued = (Array.isArray(m.queue) ? m.queue : []).filter((q) => q && q.id && typeof q.message === "string");
  for (const r of runs) if (r.sessionId) RUN_SESSIONS.set(r.id, r.sessionId);
  const cause = m.app && APP_ID && m.app !== APP_ID ? "update" : m.stop ? "stop" : null;
  const now = Date.now(), fresh = runs.filter((r) => !r.done).map((r) => {
    log(`⚠️ 上一轮没跑完就被结束了（会话 ${r.sessionId || "未建立"}），已标为中断`);
    const e = { ...r, at: now, ...(cause ? { cause } : {}), ...(r.unstarted && !r.why ? { why: "unstarted" } : {}) };
    // 标记可能被手改坏：台账只收字符串、条数和长度都封顶（FIND-039/049）
    const side = Array.isArray(r.sideTools) ? r.sideTools.filter((x) => typeof x === "string").slice(-20).map((s) => s.slice(0, 200)) : [];
    if (side.length) e.sideTools = side; else delete e.sideTools;
    return e;
  });
  const hasSnapshot = Array.isArray(m.interrupted);
  const interrupted = hasSnapshot ? intrList(m.interrupted) : INTERRUPTED;
  let committed = true;
  markedInterrupted = null;
  if (fresh.length || hasSnapshot) {
    // 上次没处理的中断记录留着；同一个会话以这次的为准。
    const sids = new Set(fresh.map((r) => r.sessionId).filter(Boolean)), ids = new Set(fresh.map((r) => r.id));
    INTERRUPTED = intrList([...interrupted.filter((e) => !ids.has(e.id) && !(e.sessionId && sids.has(e.sessionId))), ...fresh]);
    // 无论原标记带不带快照，都记下「标记必须与这份回执一致」：之后 INTR 的任何变化都会先同步标记；
    // 标记写不进时清 INTR 也会一并失败，不留「界面说已忽略、旧 runs 还在盘上、下次启动复活」的窗口（复核 P2-1）。
    markedInterrupted = INTERRUPTED;
    committed = persistInterrupted();
    // 旧版本留下的运行标记里没有这个标记：接着补上（FIND-040）
    for (const e of fresh) if (e.sessionId) markIncomplete(e.sessionId, e.id);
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
function restoreQueue(queued) {
  for (const q of queued) {
    const sid = q.sessionId || RUN_SESSIONS.get(q.follow) || (typeof q.lane === "string" && sidOfLane(q.lane));
    const at = sid && sessionPresence(sid);
    // 确认删除后才清理；临时读错不能把唯一的待发正文从磁盘抹掉。
    if (at === "missing") { log(`  会话 ${sid} 已不在，丢掉它排着的一条消息`); continue; }
    if (QUEUE.some((x) => x.id === q.id)) continue;
    const restored = { ...q, ...(sid ? { sessionId: sid, lane: "s:" + sid } : {}), held: true, intr: true };
    if (at === "unreadable") holdForStorage(restored);
    QUEUE.push(restored);
  }
  if (QUEUE.length) log(`  排队的 ${QUEUE.length} 条消息已放回队列（挂起，等用户点 ⚡）`);
}

// 逐字增量太碎：攒 40ms 合成一条再发，其它事件到来前先冲掉，保证顺序不乱
export function runEmit(run, ev) {
  if (run.ended) return;
  ev.runId = run.id;
  ev.sessionProject = run.sessionProject || "";
  if (ev.type === "delta" || ev.type === "thinking_delta") {
    if (run.pend && run.pend.type === ev.type) run.pend.text += ev.text;
    else { flushPend(run); run.pend = ev; }
    if (!run.pendTimer) run.pendTimer = setTimeout(() => flushPend(run), 40);
    return;
  }
  flushPend(run);
  record(run, ev);
  publish(ev);
}
export function flushPend(run) {
  if (run.pendTimer) { clearTimeout(run.pendTimer); run.pendTimer = null; }
  const p = run.pend; run.pend = null;
  if (p) { record(run, p); publish(p); }
}
/** 记进 run.log 的工具入参：长字符串截到 LOG_STR_MAX。实时推送的事件照旧带全文，只有断线重放看到截短的（标 inputCut）。
 *  以前 Write / Edit 的全文原样留着，一轮写几十个大文件就是几十上百 MB 常驻，重连时再复制一份（0.6.9 审计 195-T.3） */
const LOG_STR_MAX = 64 << 10;
const LOG_OUT_MAX = 256 << 10;
const RUN_LOG_MAX_BYTES = 32 << 20;
function trimInput(v, st, d = 0) {
  if (typeof v === "string") { if (v.length <= LOG_STR_MAX) return v; st.cut = true; return v.slice(0, LOG_STR_MAX) + "…"; }
  if (!v || typeof v !== "object" || d > 8) return v;
  if (Array.isArray(v)) return v.map((x) => trimInput(x, st, d + 1));
  const o = {};
  for (const k of Object.keys(v)) o[k] = trimInput(v[k], st, d + 1);
  return o;
}
function approxBytes(v, d = 0) {
  if (typeof v === "string") return v.length * 2;
  if (!v || typeof v !== "object" || d > 6) return 16;
  let n = 32;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) n += approxBytes(v[i], d + 1);
    return n;
  }
  for (const k of Object.keys(v)) n += k.length * 2 + approxBytes(v[k], d + 1);
  return n;
}
function logCopy(ev) {
  const out = { ...ev };
  if ((ev.type === "tool_use" || ev.type === "tool_update") && ev.input && typeof ev.input === "object") {
    const st = { cut: false }, input = trimInput(ev.input, st);
    if (st.cut) { out.input = input; out.inputCut = true; }
  }
  if (ev.type === "tool_update" && typeof out.output === "string" && out.output.length > LOG_OUT_MAX) {
    out.output = "…" + out.output.slice(-LOG_OUT_MAX);
  }
  return out;
}
function rebuildLogIndexes(run) {
  run.tokAt = null;
  const idx = new Map();
  let bytes = 0;
  for (let i = 0; i < run.log.length; i++) {
    const e = run.log[i];
    if (!e) continue;
    bytes += approxBytes(e);
    if (e.type === "run_tokens") run.tokAt = i;
    else if (e.type === "tool_update" && e.id) idx.set(e.id, i);
  }
  run._toolUpdIdx = idx;
  run.logBytes = bytes;
}
function trimRunLogIfNeeded(run) {
  if ((run.logBytes || 0) <= RUN_LOG_MAX_BYTES) return;
  const target = (RUN_LOG_MAX_BYTES * 3) >> 2;
  // run_start / init 无论在什么位置都保留；phase("boot") 常插在二者之间，不能只保留连续前缀。
  // 原地双指针压缩，保持 run.log 的引用不变；只丢最早的非固定帧，且永远留下最后一条。
  let read = 0, write = 0, drop = 0;
  let bytes = run.logBytes || 0;
  const originalLength = run.log.length;
  while (read < originalLength) {
    const ev = run.log[read];
    const pinned = ev?.type === "run_start" || ev?.type === "init";
    if (!pinned && read < originalLength - 1 && bytes > target) {
      bytes -= approxBytes(ev);
      drop++;
    } else run.log[write++] = ev;
    read++;
  }
  if (drop > 0) {
    run.log.length = write;
    rebuildLogIndexes(run);
  }
}
// 有副作用的工具（改文件、跑命令；只读的 Read/Grep/WebFetch 不算）：中断时结果没回来，
// 它到底执行了没有谁也不知道，得在「继续」卡上说清楚（FIND-039/049）。
// MCP 工具副作用不可知，不列；漏报一个只是回到清单之外的旧行为，误报会吓人，所以只收确定的这几类
const SIDE_TOOLS = new Set(["Bash", "PowerShell", "Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** 卡片上那一行：工具名 + 最能认出来的一句话（命令 / 文件路径） */
function sideLabel(name, input) {
  const i = input && typeof input === "object" ? input : {};
  const v = (typeof i.description === "string" && i.description.trim()) || i.command || i.file_path || i.notebook_path || "";
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  return name + (s ? " " + (s.length > 80 ? s.slice(0, 80) + "…" : s) : "");
}
/** 台账变化返回 true（发起 / 销账），调用方据此决定要不要马上重写运行标记 */
function noteSide(run, ev) {
  if (!ev || typeof ev !== "object") return false;
  if (ev.type === "tool_use" && ev.id && SIDE_TOOLS.has(ev.name)) {
    const m = (run.sideTools ||= new Map());
    m.delete(ev.id); m.set(ev.id, sideLabel(ev.name, ev.input));
    if (m.size > 50) m.delete(m.keys().next().value);   // 一轮里挂起几百个没结果的也算极端情况，留最近的
    return true;
  }
  if (ev.type === "tool_result" && ev.id && run.sideTools?.has(ev.id)) { run.sideTools.delete(ev.id); return true; }
  return false;
}

/** 这一轮的完整事件记录 —— 断线太久环形缓冲续不上时，靠它把整轮重放给前端。
 *  相邻增量就地合并，一轮再长也只有"块数"那么多条。 */
function record(run, ev) {
  // 有副作用的工具：发起时记一笔、结果回来销账（FIND-039/049）。进程被杀时这一笔留在运行标记里，
  // 下次启动的「继续」卡据此说清楚哪些操作的结果不知道 —— 点「继续」要不要重做，用户得先能判断
  const side = noteSide(run, ev);
  const last = run.log[run.log.length - 1];
  run.logBytes = run.logBytes || 0;
  if (last && last.type === ev.type && (ev.type === "delta" || ev.type === "thinking_delta")) {
    const t = String(ev.text || "");
    last.text += t;
    run.logBytes += t.length * 2;
  } else if (last && last.type === "usage" && ev.type === "usage") {
    const next = { ...ev };
    run.logBytes += approxBytes(next) - approxBytes(last);
    run.log[run.log.length - 1] = next;
  } else if (last && last.type === "phase" && ev.type === "phase") {
    const next = { ...ev };
    run.logBytes += approxBytes(next) - approxBytes(last);
    run.log[run.log.length - 1] = next;
  } else if (ev.type === "run_tokens" && run.tokAt != null && run.log[run.tokAt]?.type === "run_tokens") {
    const next = { ...ev };
    run.logBytes += approxBytes(next) - approxBytes(run.log[run.tokAt]);
    run.log[run.tokAt] = next;
  } else if (ev.type === "tool_update" && ev.id && run._toolUpdIdx?.has(ev.id) && run.log[run._toolUpdIdx.get(ev.id)]?.type === "tool_update" && run.log[run._toolUpdIdx.get(ev.id)]?.id === ev.id) {
    const idx = run._toolUpdIdx.get(ev.id);
    const prev = run.log[idx];
    const next = logCopy(ev);
    const merged = {
      ...prev,
      ...next,
      ...(prev.input && !next.input ? { input: prev.input } : {}),
      ...(prev.output && !next.output ? { output: prev.output } : {}),
      ...(prev.inputCut || next.inputCut ? { inputCut: true } : {}),
    };
    run.logBytes += approxBytes(merged) - approxBytes(prev);
    run.log[idx] = merged;
  } else {
    const cp = logCopy(ev);
    if (ev.type === "run_tokens") run.tokAt = run.log.length;
    else if (ev.type === "tool_update" && ev.id) (run._toolUpdIdx ||= new Map()).set(ev.id, run.log.length);
    run.log.push(cp);
    run.logBytes += approxBytes(cp);
  }
  trimRunLogIfNeeded(run);
  // 台账变了马上落盘：被强杀时磁盘上那份就是最后一次工具结果之后的真实状态
  if (side) saveRunMark();
}

/** 日志里的轮次/会话标记：错误行和关键收尾行带上，合并后的 gateway.log 能直接定位是哪一轮、哪个会话（FIND-047） */
export const runTag = (run) => `[${run?.id ?? "?"}${run?.sessionId ? " " + String(run.sessionId).slice(0, 8) : ""}]`;

/** 开跑前的最后一道核对（定时任务：入队后任务被删 / 被关就不跑）。返回 "ok" / "drop" / "hold"（异常 Fail-Closed 挂起防误跑，P1-19） */
export const START_GUARDS = [];
function checkStartable(q, mutate = true) {
  const options = { dryRun: !mutate };
  for (const g of START_GUARDS) {
    try {
      if (g(q, options) === false) return "drop";
    } catch (e) {
      log("开跑核对出错（已挂起，防误发）: " + e.message);
      if (mutate) q.held = true;
      return "hold";
    }
  }
  return "ok";
}
/** 一轮结束时要知道的模块（定时任务记运行记录）在这里挂；钩子出错不影响收尾 */
export const END_HOOKS = [];
export function endRun(run, fields = {}) {
  if (run.ended) return;
  if (run.stopRequested) run.aborted = true;
  // 所有收尾出口都不能丢未送达输入；正常 finish / forceEnd 已调用过时这里是空操作。
  try { run.requeuePending?.(); } catch (e) { log("退回未送达消息失败: " + e.message); }
  // finishSafe.catch、forceEnd fallback 等异常出口也保留完整回答和已发生成本的身份。
  fields = { ...(run.retired ? { retired: true } : {}),
    ...(run.sched && run.costSeen && fields.costRaw === undefined ? { costRaw: run.costSeen } : {}), ...fields };
  if (run.limitTimer) clearTimeout(run.limitTimer);
  flushPend(run);
  run.ended = true;
  RUNS.delete(run.id);
  for (const h of END_HOOKS) { try { h(run, fields); } catch (e) { log("结束钩子出错: " + e.message); } }
  if (!RUNS.size && !QUEUE.some((q) => !q.held)) runFlag(false);
  // at：真正结束的时刻。断线后增量补发的 run_end 晚到几分钟，回复用时不能按收到的时刻算（#142-4）
  publish({ type: "run_end", at: Date.now(), runId: run.id, sessionId: run.sessionId, sessionProject: run.sessionProject || "", aborted: !!run.aborted, ...(run.auto ? { auto: run.auto } : {}), ...(run.sched ? { sched: true } : {}), ...fields });
  goalCheckAsync(run.sessionId, run.sessionProject || "").catch(() => {});
  tasksCheck(run.sessionId, run.sessionProject || "");
  run.log = [];
  run.logBytes = 0;
  run._toolUpdIdx?.clear();
  publishState();
  setImmediate(pump);
}

/** abortRun 5+2 秒后的兜底收尾：优先走这一轮自己的 finish（封签、账本、权限卡、未送达消息都收，
 *  见 run.mjs 的 run.forceFinish，FIND-002）；没有 forceFinish 的才用最小收尾，保证车道不会一直占着 */
export function forceEnd(run) {
  if (!run || run.ended) return false;
  try { run.cancelPerms?.(); } catch {}
  let pending = null;
  if (typeof run.forceFinish === "function") {
    try { pending = run.forceFinish(); } catch (e) { log(`${runTag(run)} 强制收尾出错: ${e.message}`); }
  }
  if (run.id) killRunProcs(run.id, run.childStart);
  if (run.ended) return true;
  const fallback = () => {
    if (run.ended) return;
    try { run.meter?.close(); } catch {}
    try { run.agents?.close(); } catch {}
    try { run.requeuePending?.(); } catch (e) { log("退回未送达消息失败: " + e.message); }
    endRun(run, run.sched && run.costSeen ? { costRaw: run.costSeen } : {});
  };
  if (pending && typeof pending.then === "function") {
    const t = setTimeout(fallback, 2000);
    t.unref?.();
    pending.then(() => clearTimeout(t), () => { clearTimeout(t); fallback(); });
    return true;
  }
  fallback();
  return true;
}

export function abortRun(run, { hold = true, userStopped = false, keepQueue = false } = {}) {
  if (!run || run.ended) return false;
  if (userStopped) run.userStopped = true;   // 起进程前可能同步收尾，必须先记下停止意图
  if (keepQueue) run.keepQueue = true;        // 收尾退回 pendingInject 时也要知道：这不是用户点停止
  run.aborted = true;
  run.readyAbort?.abort();
  // 停止要和排队的消息严格隔开：此刻排着的一律挂起，不许这一轮一结束就自动发出去
  // （以前点停止反而是"立刻发下一条"）。用户点 ⚡ 才发；停止之后新发的消息不受影响，照常先跑
  // 并行时只挂起这个会话自己排着的，别的会话不受影响。
  // keepQueue 只给定时任务的系统性限额：停当前轮，但排着的用户消息和未送达插话都应继续。
  // hold:false 只给「答完了、只剩后台任务、输入已关」的那种：用户要的是让排着的消息发出去，不是停对话
  if (keepQueue) { /* 不 holdLane，也不 retired：当前轮仍按中断收尾 */ }
  else if (hold) holdLane(run); else run.retired = true;   // retired：这一轮的回答早就完整了，收尾别报成「已中断」
  // 还没起进程（在等桥、拉模型清单、起端侧模型、核验程序…）：这些等待不全能中断，等它们回来才收尾的话，
  // 这段时间槽一直占着、界面一直「生成中」。现在就收尾；等待回来后 startRun 看到 aborted / ended 不再起进程（0.6.9 审计 200-7-07）
  if (!run.child && run.preSpawn) { log(`${runTag(run)} ⏹ 起进程前停止，立即收尾`); endRun(run, { durationMs: 0 }); return true; }
  if (run.child) {
    const c = run.child;
    killTree(c);
    // setsid / nohup 双 fork 出去的已经不在进程树、也不在 claude 的进程组里，killTree 够不着：按这一轮的编号清掉（FIND-044）。
    // 只认在这一轮 claude 之后起来的，编号被别的进程抄去的不算
    const gone = killRunProcs(run.id, run.childStart);
    if (gone) log(`${runTag(run)} ⏹ 清掉这一轮脱出进程树的进程 ${gone} 个`);
    // 收尾靠 claude 的输出管道关掉（close 事件）。要是哪个子孙另开了进程组、攥着管道没被杀到，close 就永远不来，
    // 这一轮一直挂在「生成中」：5 秒还没收尾就再杀一遍、把管道关掉，还不行就直接收尾
    setTimeout(() => {
      if (run.ended) return;
      log(`${runTag(run)} ⏹ 停止 5 秒后还没收尾，强制关掉 claude 的输出管道`);
      killTree(c);
      const again = killRunProcs(run.id, run.childStart);
      if (again) log(`${runTag(run)} ⏹ 清掉这一轮脱出进程树的进程 ${again} 个`);
      for (const s of [c.stdin, c.stdout, c.stderr]) try { s?.destroy(); } catch {}
      setTimeout(() => forceEnd(run), 2000).unref();
    }, 5000).unref();
  }
  return true;
}

/** 把这个会话排着的消息全挂起：点停止、权限卡上「拒绝并停止」都走这里 */
export function holdLane(run) {
  run.laneHeld = true;   // 已写进 stdin、还没被吃的插话，结束退回队首时也要挂起（#52 P2-3）
  for (const q of QUEUE) if (sameLane(q, run)) { q.held = true; q.intr = false; }
}

// ── 空闲压缩（上游 2.1.299 起只在终端交互模式里有；网关每轮起一个进程，用不上，照它的条件自己做）──
// 上游的条件：自动压缩开着、没关空闲压缩、1 小时缓存、缓存还热、上下文 ≥ 20 万、之后没有新请求、额度没逼近上限。
// 1 小时缓存从接口返回的 cache_creation.ephemeral_1h_input_tokens 看出来（订阅账户就是这种）；
// 第三方厂商的缓存规则各不相同，不做。计时从这一轮结束算起，54 分钟时缓存还剩约 6 分钟。
// 两个环境变量只给测试用（缩短等待、降低门槛）
const IDLE_MS = Number(process.env.CCAPP_IDLE_MS) || 54 * 60 * 1000, IDLE_MIN_TOKENS = Number(process.env.CCAPP_IDLE_MIN) || 200000;
const IDLE = new Map();   // 会话号 → { timer, ctx, at, size }
export function idleDisarm(sid) { const x = IDLE.get(sid); if (x) { clearTimeout(x.timer); IDLE.delete(sid); } }
export function idleDisarmAll() { for (const sid of [...IDLE.keys()]) idleDisarm(sid); }
function autoCompactOff() {
  if (/^(1|true)$/i.test(process.env.DISABLE_COMPACT || "") || /^(1|true)$/i.test(process.env.DISABLE_AUTO_COMPACT || "")) return true;
  try { return JSON.parse(fs.readFileSync(path.join(CFG.home, ".claude", "settings.json"), "utf8")).autoCompactEnabled === false; } catch { return false; }
}
export function idleArm(sid, flags, sessionProject = "") {
  idleDisarm(sid);
  if (!sessionProject && findSessionCopies(sid).length > 1) return;   // 身份不明的同号副本不做后台改写
  const ctx = flags.mainCtx || 0;
  const P = runProvider(sid, sessionProject);            // 按这个会话用的那家（缓存计时只对原生家有意义）
  if (SETTINGS.idleCompaction === false || !P.nativeModels || P.local) return;
  if (!flags.cache1h || flags.cache5m || ctx < IDLE_MIN_TOKENS || autoCompactOff()) return;
  let size = -1; try { size = fs.statSync(findSessionFile(sid, undefined, sessionProject).file).size; } catch { return; }
  const timer = setTimeout(() => idleFire(sid), IDLE_MS);
  timer.unref?.();
  IDLE.set(sid, { timer, ctx, at: Date.now(), size, sessionProject });
  log(`⏲ 空闲压缩已挂上：会话 ${sid.slice(0, 8)} 上下文 ${ctx}，${IDLE_MS / 60000} 分钟后没动静就压缩`);
}
function idleFire(sid) {
  const x = IDLE.get(sid);
  IDLE.delete(sid);
  if (!x) return;
  const P = runProvider(sid, x.sessionProject);
  if (SETTINGS.idleCompaction === false || !P.nativeModels) return;
  const why = (() => {
    if (laneRun("s:" + sid)) return "正在跑";
    if (QUEUE.some((q) => sidOfLane(laneOfItem(q)) === sid)) return "有排队的消息";
    try { if (fs.statSync(findSessionFile(sid, undefined, x.sessionProject).file).size !== x.size) return "会话有新内容"; } catch { return "会话文件不见了"; }
    const rl = RATE_LIMITS;
    if (rl && isLoginMode(P) && Math.max(rl.fiveHour?.used || 0, rl.sevenDay?.used || 0) >= 90) return "额度逼近上限";
    return null;
  })();
  if (why) { log(`⏲ 空闲压缩跳过（${why}）：会话 ${sid.slice(0, 8)}`); return; }
  log(`⏲ 空闲压缩：会话 ${sid.slice(0, 8)} 闲置 ${Math.round((Date.now() - x.at) / 60000)} 分钟，上下文 ${x.ctx}`);
  enqueue({ message: "/compact", sessionId: sid, sessionProject: x.sessionProject, auto: "idle", internal: true });
}

export function sessionGone(sid) { return sessionPresence(sid) === "missing"; }

/** 统计当前队列中「可立即起跑且不被运行中车道阻塞」的待跑项数，与 pump() 同口径（S-5 / P2-8a） */
export function runnableQueueCount() {
  const seen = new Set();
  let count = 0;
  for (const q of QUEUE) {
    if (q.held || checkStartable(q, false) !== "ok") continue;
    const lane = laneOfItem(q), key = sidOfLane(lane) || lane;
    if (seen.has(key) || laneRun(lane)) { seen.add(key); continue; }
    seen.add(key);
    count++;
  }
  return count;
}

/** 有空位就从队列里挑能跑的：车道空闲、且是这条车道上排在最前的（同一会话不许插队、不许同时跑两轮） */
export function pump() {
  const blocked = new Set();
  for (let i = 0; i < QUEUE.length && RUNS.size < maxParallel(); ) {
    const q = QUEUE[i];
    if (q.held) { i++; continue; }                  // 停止时挂起的不自动发，也不挡后面新发的
    const st = checkStartable(q, true);
    if (st === "drop") { QUEUE.splice(i, 1); publishState(); continue; }
    if (st === "hold") { publishState(); i++; continue; }
    const lane = laneOfItem(q), key = sidOfLane(lane) || lane;
    if (blocked.has(key) || laneRun(lane)) { blocked.add(key); i++; continue; }
    // 会话文件已经不在了（别的途径删的）：同启动恢复那道检查，不拿它去 --resume（195-W.1）。
    // 这次运行里起过的会话不算：claude 写记录文件比 init 晚，刚开的会话接着排的消息不能当成删了
    const qsid = sidForItem(q);
    if (qsid) {
      const at = sessionPresence(qsid);
      if (at === "missing" && !SESSIONS.has(qsid)) {
        log(`  会话 ${qsid} 已不在，丢掉它排着的一条消息`);
        QUEUE.splice(i, 1); publishState(); continue;
      }
      if (at === "unreadable") { holdForStorage(q); publishState(); i++; continue; }
    }
    blocked.add(key);
    const item = QUEUE.splice(i, 1)[0];
    startRun(item).catch((e) => {                   // startRun 同步占槽，RUNS.size 立刻算上它
      log(`run 异常: ${e.stack || e.message}`);
      const r = RUNS.get(item.id);
      if (r) {
        runEmit(r, { type: "error", message: tr(LAST_LANG, tz("内部错误：{err}", { err: e.message })) });
        endRun(r, { failed: true });
      } else if (!RUN_LANE.has(item.id)) {
        // RUNS.set 之前就失败：item 已从数组摘下，不能静默丢。放回队首并挂起整条车道，
        // 防止后续 follow 项在下一次 pump 越过失败项、以错误会话另起一轮；由用户显式重试。
        QUEUE.unshift(item);
        holdLane({ lane, sessionId: qsid });
        publishState();
      }
    });
  }
}

const MSG_MAX = 2000000;                        // 字（UTF-16 码元）：两百万字早超过任何模型的上下文
const SID_OK = /^[A-Za-z0-9_-]{1,80}$/;
/** 字符串数组：只留字符串，条数、每条长度、总长都有上限（总长见 settings-store 的 capList） */
export const strList = (a, n, len, total) => capList(a, n, len, total);
export function enqueue(body, commitHandoff, { requireDurable = false } = {}) {
  let sessionProject = body.sessionId && typeof body.sessionProject === "string" ? body.sessionProject : "";
  if (body.sessionId && !sessionProject) {
    const copies = findSessionCopies(String(body.sessionId));
    if (copies.length === 1) sessionProject = copies[0].project;
  }
  const item = {
    id: newRunId(),
    message: String(body.message || ""),
    sessionId: body.sessionId ? String(body.sessionId) : null,
    sessionProject,
    follow: body.follow ? String(body.follow) : null,
    cid: body.cid ? String(body.cid).slice(0, 64) : null,   // 前端自己的消息号：SSE 可能比 POST 的响应先到
    model: typeof body.model === "string" ? body.model.slice(0, 200) : null,
    // 新会话（还没会话号）在输入栏面板里选的模型 / 思考强度：跑起来拿到会话号时记成这个会话自己的（gw/sessmodel.mjs）
    pin: !body.sessionId && body.pin && typeof body.pin === "object" ? Object.fromEntries(["model", "effort", "provider"].filter((k) => typeof body.pin[k] === "string").map((k) => [k, body.pin[k].slice(0, 200)])) : null,
    permissionMode: typeof body.permissionMode === "string" ? body.permissionMode.slice(0, 40) : null,
    addDirs: strList(body.addDirs, 64, 4096, 16384),
    projectId: body.projectId ? String(body.projectId).slice(0, 100) : null,
    // 汇合（脉络阶段 2）：新会话第一条带来的来源，拿到会话号时记进 ccapp-lineage.json
    mergeFrom: !body.sessionId && !body.follow ? cleanMergeFrom(body.mergeFrom) : null,
    at: Date.now(),
    // 只有网关自己（定时任务）会带的：前端发来的 /api/chat 不许设这些
    ...(body.internal ? { cwd: body.cwd || null, effort: body.effort || null, provider: body.provider || null, sched: body.sched || null, unattended: !!body.unattended,
      allowedTools: body.allowedTools || null, disallowedTools: body.disallowedTools || null, timeoutMs: body.timeoutMs || 0, limitCost: +body.limitCost || 0 } : {}),
    ...(body.auto ? { auto: body.auto } : {}),
  };
  // 定时计划等自动投递必须先有崩溃恢复副本；有人工重试入口的普通聊天仍保持原来的尽力落盘语义。
  // 有交接回调时先把待发项落盘，再销掉计划收据。两步都成功之前不广播、不运行。
  if (commitHandoff || requireDurable) {
    QUEUE.push(item);
    if (!saveRunMark() || (commitHandoff && !commitHandoff(item))) {
      const at = QUEUE.lastIndexOf(item);
      if (at >= 0) QUEUE.splice(at, 1);
      saveRunMark();
      return null;
    }
    publish({ type: "state", ...snapshot() });
    pump();
    return item;
  }
  // 插话（"inject"，旧前端叫 "interrupt"）：不打断。消息直接写进正在跑的 claude 的 stdin，
  // claude 会在当前这一步（比如一次工具调用）结束后把它并进对话，同一轮里接着干 —— 和终端里边干边打字一样。
  // 塞不进去（这一轮已在收尾、或者不是同一个会话）就排到队首，这一轮一结束马上发。
  const busyRun = laneRun(laneOfItem(item));
  // 定时任务不走这条：塞进别人的轮次，它自己的工具限制、无人值守、时长上限都没了，结束时也认不出是它（审查 B05）。排队等那一轮结束
  // 自动复用空闲进程前还要核对执行配置：面板里刚换了接口/模型/思考强度，消息就不能再悄悄交给旧进程（#120-2）
  if (busyRun && busyRun.idle && !item.sched && sameExec(busyRun, item) && tryInject(busyRun, item)) { item.injected = true; publishState(); return item; }
  if ((body.mode === "inject" || body.mode === "interrupt") && busyRun) {
    // 显式插话也要核对执行配置：面板刚换了接口/模型/思考强度，塞进旧进程就等于还按旧配置跑（同 #120-2）
    if (sameExec(busyRun, item) && tryInject(busyRun, item)) { item.injected = true; return item; }
    QUEUE.unshift(item);
  } else {
    QUEUE.push(item);
  }
  publishState();
  pump();
  return item;
}

function tryInject(run, item) {
  if (!run.inject) return false;
  // 同 SID 的另一份项目副本绝不能共享 stdin：否则正文直接写进当前进程正在续的那份记录。
  if ((run.sessionProject || "") !== (item.sessionProject || "")) return false;
  // 定时任务 / 无人值守的条目只能自己单跑一轮：塞进别人的轮次，它的工具限制、预算、时长上限、收尾钩子全不生效（审查 B05；
  // ⚡ 插队走 promote 也到这里，以前只在 enqueue 拦了，0.6.9 审计 199-7-02）
  if (item.sched || item.unattended) return false;
  // 反向同样要拦：普通用户消息也不能进入定时 / 无人值守 / 自动轮次，否则会共享其预算、权限和日志。
  if (run.sched || run.unattended || run.auto) return false;
  // 斜杠命令：这一轮答完、只剩后台任务在跑时直接送进 claude（stdin 上照样认 /compact /context 这类，11-05 实测：
  // 就地压缩、后台任务不受影响）。还在生成时照旧排队等这一轮结束；网关自己处理的（/model 等）得自己单跑一轮
  const msg = item.message.trim();
  if (msg.startsWith("/") && (!run.idle || LOCAL_CMD_RE.test(msg))) return false;
  const same = item.sessionId ? item.sessionId === run.sessionId : (!!item.follow && (item.follow === run.id || laneOfItem(item) === run.lane));
  if (!same) return false;
  return run.inject(item);
}

/** 空闲的后台进程能不能自动收下这条普通消息：除了会话对得上，执行配置也得还是它起跑时那份（#120-2）。
 *  用户在面板里换了接口 / 模型 / 思考强度后保存已经生效；再把消息塞进旧进程就等于还按旧配置跑。
 *  没记下配置的轮次一律不复用（照常排队），宁可慢一步也不静默用错配置。 */
function sameExec(run, item) {
  if (!run.exec) return false;
  let now;
  try { now = execIntent(item); } catch { return false; }
  return now.P.id === run.exec.provider && now.model === run.exec.model && now.effort === run.exec.effort;
}

// ── /api/chat 请求级幂等（FIND-048/036）──────────────────────────────
// 客户端每次发送给一把发送键（idem），同一条消息重发沿用同一把。窗口内同一个键只入队一次，
// 重发直接回原来那条（同一个 run id）：POST 已被网关受理、回执丢了再发一次，不会跑出第二轮，也不会拆出两个会话。
// 只对带 idem 的 /api/chat 请求生效；网关自己 enqueue 的不经过这里。窗口只在内存里，网关重启后从头算。
const IDEM_TTL = 10 * 60 * 1000;
const IDEM_MAX = 200;
export const IDEM = new Map();      // 键 → { at, hash, res }（导出给测试看）
const idemStable = (v) => Array.isArray(v) ? v.map(idemStable)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, idemStable(v[k])])) : v;
// 同一把键换任何会改变执行语义的字段都算冲突，不能只比正文。递归排键保证正常重试不受 JSON 字段顺序影响；
// cid / idem 本身只是回执关联，不参与哈希。alias interrupt 与 inject 同义，缺省 mode 与 auto 同义。
const idemHash = (b) => {
  const sessionId = b.sessionId ? String(b.sessionId) : null, follow = b.follow ? String(b.follow) : null;
  const pin = !sessionId && b.pin && typeof b.pin === "object" ? Object.fromEntries(["model", "effort", "provider"]
    .filter((k) => typeof b.pin[k] === "string").map((k) => [k, b.pin[k].slice(0, 200)])) : null;
  const request = {
    message: String(b.message), sessionId, follow,
    sessionProject: sessionId && typeof b.sessionProject === "string" ? b.sessionProject : "",
    projectId: b.projectId ? String(b.projectId).slice(0, 100) : null,
    mode: b.mode === "interrupt" ? "inject" : typeof b.mode === "string" && b.mode ? b.mode : "auto",
    model: typeof b.model === "string" ? b.model.slice(0, 200) : null,
    permissionMode: typeof b.permissionMode === "string" ? b.permissionMode.slice(0, 40) : null,
    addDirs: strList(b.addDirs, 64, 4096, 16384), pin,
    mergeFrom: !sessionId && !follow ? cleanMergeFrom(b.mergeFrom) : null,
  };
  return crypto.createHash("sha256").update(JSON.stringify(idemStable(request))).digest("hex").slice(0, 32);
};
const idemKey = (v) => (typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : null);
function idemPrune() {
  const now = Date.now();
  for (const [k, v] of IDEM) if (now - v.at > IDEM_TTL) IDEM.delete(k);
  while (IDEM.size > IDEM_MAX) IDEM.delete(IDEM.keys().next().value);
}

// ── 路由：/api/chat /api/interrupted/dismiss /api/queue/ ──
export async function routeQueue(req, res, u, p) {
  if (req.method === "POST" && p === "/api/chat") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    if (!String(b.message || "").trim()) return sendJson(res, 400, { error: "empty message" });
    // 幂等放在最前：第一次已经受理过了就直接回原来那条，别让「期间改了接口 / 队列满了 / Provider 没了」把重发拦成另一个错误
    const idem = idemKey(b.idem), fingerprint = idem ? idemHash(b) : null;
    if (idem) {
      idemPrune();
      const prev = IDEM.get(idem);
      if (prev) {
        // 同一把键换了正文或执行上下文：客户端把键用串了。回 409，别把新消息悄悄吞掉
        if (prev.hash !== fingerprint) return sendJson(res, 409, { error: "idem_conflict", message: tz("发送状态冲突，请重发。") });
        return sendJson(res, 200, { ...prev.res, duplicate: true });
      }
    }
    const sessionProject = typeof b.sessionProject === "string" ? b.sessionProject : "";
    if ((sessionProject && !validSessionProject(sessionProject)) || (sessionProject && !b.sessionId))
      return sendJson(res, 400, { error: "bad sessionProject" });
    // 看这条消息要用的那家（新会话首条选的 / 会话钉的 / 全局的），不是只看全局
    const q0 = { sessionId: b.sessionId ? String(b.sessionId) : null, sessionProject, follow: b.follow || null, projectId: b.projectId ? String(b.projectId) : null,
      pin: !b.sessionId && b.pin && typeof b.pin.provider === "string" ? { provider: b.pin.provider } : null };
    const identityError = sessionRunError(q0);
    if (identityError) return sendJson(res, 409, { error: "ambiguous_session", message: identityError });
    const pk = pickProvider(q0), bp = pk.P;
    // 要用的那家不在了（写错、删了）：当场拒，不悄悄换成全局默认那家发出去（起跑时 startRun 还会再挡一次）
    const lost = lostProvider(q0, pk.sid0, pk.pdef0);
    if (lost) return sendJson(res, 409, { error: "provider_gone", message: lost });
    if (!keyOf(bp) && !bp.login && !/^\/(model|models|effort|autocompact)\b/i.test(String(b.message).trim())) {
      return sendJson(res, 503, {
        error: "no_api_key",
        message: tz("「{name}」还没填 Key。到 设置 → 接口 里填好保存，或换一个接口。", { name: bp.label || bp.id }),
      });
    }
    if (QUEUE.length >= 50) return sendJson(res, 429, { error: "queue_full", message: tz("排队的消息太多了。") });
    // 字段都有上限（审查 v0513b 低-3）：排队 50 条 × 不限长的正文能把内存吃满；会话号这类直接进 claude 的参数
    if (String(b.message).length > MSG_MAX) return sendJson(res, 413, { error: "too_long", message: tz("这条消息太长了（超过 200 万字），改成文件发吧。") });
    for (const k of ["sessionId", "follow"]) if (b[k] != null && b[k] !== "" && !SID_OK.test(String(b[k]))) return sendJson(res, 400, { error: "bad " + k });
    const item = enqueue({ ...b, internal: false, auto: undefined });   // auto（空闲压缩轮）也只许网关自己设（审查 10-30 第九份 后端低8）
    const out = { ok: true, id: item.id, injected: !!item.injected, started: RUNS.has(item.id) };
    if (idem) { IDEM.set(idem, { at: Date.now(), hash: fingerprint, res: out }); idemPrune(); }
    return sendJson(res, 200, out);
  }
  if (req.method === "POST" && p === "/api/interrupted/dismiss") {
    // 带 id 只忽略那一条；不带（旧界面）全清
    const b = await readJsonObj(req, res);
    if (!b) return;
    const prev = INTERRUPTED;
    const saved = setInterrupted(b && typeof b.id === "string" ? INTERRUPTED.filter((e) => e.id !== b.id) : []);
    const pub = publishState();   // 回执文件写不进时，运行标记里的中断快照是第二份权威（兜底）
    // 两份权威都落不了盘就回滚内存并报 500：界面别把「下次启动还会回来」的卡片报成已忽略（复核 P2-1）
    if (!saved && !pub) {
      INTERRUPTED = prev;
      publish({ type: "state", ...snapshot() });
      return sendJson(res, 500, { ok: false, error: "write_failed", message: tz("没保存上：存储满了或没有权限") });
    }
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && p.startsWith("/api/queue/")) {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const act = p.slice("/api/queue/".length);
    const i = QUEUE.findIndex((q) => q.id === b.id);
    if (act === "clear") {
      // 带 ids 只清这些（前端只清当前会话的）；不带就全清
      if (Array.isArray(b.ids)) { const ids = new Set(b.ids.map(String)); for (let k = QUEUE.length - 1; k >= 0; k--) if (ids.has(QUEUE[k].id)) QUEUE.splice(k, 1); }
      else QUEUE.length = 0;
    } else if (i < 0) return sendJson(res, 404, { error: "not queued" });
    else if (act === "remove") QUEUE.splice(i, 1);
    else if (act === "promote") {          // ⚡ 插话：塞进正在跑的这一轮（不打断）；塞不进就挪到队首
      const it = QUEUE.splice(i, 1)[0];
      if (it.held) RESUMED.add(it);
      it.held = false;                      // 挂起的消息靠这个放行
      const storageHold = it.storageHold;
      delete it.storageHold;
      const lr = laneRun(laneOfItem(it));
      // 读错后让 pump 先核对存储，不能绕过检查直接插话；执行配置变了也仍走排队。
      if (!(lr && !storageHold && sameExec(lr, it) && tryInject(lr, it))) {
        QUEUE.unshift(it);
        // 那一轮答完了、只剩后台任务：这条只能等它结束。用户点了 ⚡ 就是不等——连同后台任务结束它，收尾后这条接着发。
        // 输入还开着也要结束：配置已经变了，继续等它不会变成能注入的状态（#139 回归）
        if (lr && lr.idle && !lr.ended) { log("⚡ 上一轮只剩后台任务，结束它好发出排着的消息"); abortRun(lr, { hold: false }); }
      }
    } else if (act === "edit") {
      const t = String(b.text || "").trim();
      if (t.length > MSG_MAX) return sendJson(res, 413, { error: "too_long", message: tz("这条消息太长了（超过 200 万字），改成文件发吧。") });
      if (!t) QUEUE.splice(i, 1); else QUEUE[i].message = t;
    } else return sendJson(res, 404, { error: "unknown action" });
    publishState();
    pump();
    return sendJson(res, 200, { ok: true, queue: snapshot().queue });
  }
  return NEXT;
}
