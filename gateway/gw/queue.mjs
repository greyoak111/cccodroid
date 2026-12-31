import { defaultCatalog } from "./session-catalog.mjs";
import { clearQueue, dropSessionLane, editQueued, queueFirst, queueLast, takeQueued } from "./queue-lanes.mjs";
import { RECOVER_WARNS, INTERRUPTED, dropAllInterrupted, holdForStorage, restoreInterruptedSnapshot, interruptionDirty, saveRunMark, setInterrupted } from "./queue-journal.mjs";
import { runTag, runEmit, flushPend } from "./run-events.mjs";
export { RECOVER_WARNS, INTERRUPTED, saveRunMark, setInterrupted, runTag, runEmit, flushPend };
export { _resetRunMarkForTest, clearInterrupted, forgetRecoveryHandoff, RECOVER_HOOKS, recoverRunMark } from "./queue-journal.mjs";
import { bindRuntimePorts, dispatchReserved } from "./runtime-ports.mjs";
import { QUEUE, RESUMED, wasResumed, RUN_LANE, RUN_SESSIONS, laneOfItem, sidOfLane, sidForItem } from "./queue-lanes.mjs";
export { QUEUE, wasResumed, RUN_LANE, RUN_SESSIONS, laneOfItem, sidForItem };
import { forgetBookmarks } from "./bookmarks.mjs";
import { forgetSessModel } from "./sessmodel.mjs";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { CFG, HERE, LAST_LANG, log, tr, tz } from "./config.mjs";
import { onShutdown } from "./crashguard.mjs";
import { SETTINGS, updateSettings, capList } from "./settings-store.mjs";
import { keepBad, writeAtomic } from "./statefile.mjs";
import { clearIncomplete, markIncomplete } from "./incomplete.mjs";
import { PERM_MODES, PROVIDER, keyOf, providerById } from "./providers.mjs";
import { effectiveModel } from "./sessmodel.mjs";
// 这个会话真跑时用哪家：钉的 → 项目默认 → 全局（和 run.mjs 的 pickProvider 一致；只看钉的会漏掉项目，#102 04-004）
const runProvider = (sid, project = "") => providerById(effectiveModel(sid, null, undefined, project).provider) || PROVIDER;
import { isLoginMode } from "./models.mjs";
import { findSessionCopies, findSessionFile, validSessionProject } from "./session-index.mjs";
import { sessionPresence } from "./session-trash.mjs";
import { sealSession } from "./integrity.mjs";
import { killRunProcs, killTree, onSafeModeChange, safeModePerm } from "./claude.mjs";
import { forgetTasksSeen, goalCheck, goalCheckAsync, tasksCheck } from "./goal.mjs";
import { LAST_SESSION, RUNS, releaseRun, forgetPublicSession, SESSIONS, TRASH_HOOKS, isGatewayReady, latestRun, maxParallel, runFlag, runList } from "./runs.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { BOOT, publish } from "./bus.mjs";
import { execIntent, forgetRunSessionState, lostProvider, pickProvider, sessionRunError } from "./execution-plan.mjs";
import { cleanMergeFrom } from "./merge.mjs";
import { LOCAL_CMD_RE } from "./modelcmd.mjs";
import { tamperPending } from "./tamper.mjs";
import { RATE_LIMITS } from "./login.mjs";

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
        if (r.handle) r.handle.setPermissionMode(clamped); else r.setMode(clamped);
        for (const e of r.log || []) if (e.type === "init") e.permissionMode = clamped;
      }
    }
  }
  publish({ type: "perm_mode", mode: eff, runModes: permRunModes() });
});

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
  // 未建会话时按项目认领草稿。只投影项目 ID，不传重发参数、附加目录等字段。
  ...(!r.sessionId && typeof r.req?.projectId === "string" && r.req.projectId ? { req: { projectId: r.req.projectId } } : {}),
  perms: r.perms ? [...r.perms.values()].map(permView) : [],
  // sealed：答完了、后台任务还在，但 stdin 已关——插话、停单个任务都送不进去，只能等它结束或整个停掉
  idle: !!r.idle, sealed: !!r.idle && !r.inputOpen && !r.ended, bg: r.bgTasks || 0, bgList: r.bgList || [], auto: r.auto || null, permMode: r.permMode || null,
  ...(r.lastEvAt ? { lastEvAt: r.lastEvAt } : {}),
};

/** 改权限模式：存进设置（下一轮沿用），正在跑的那一轮当场切（set_permission_mode） */
/** 切全局权限模式。模式不认识回 false；否则回 { mode: 实际生效的, saved: 落盘没有 }——
 *  安全模式下不问人的几档会退回 default，接口要回生效的那个，别让界面显示「已切到全部放行」（0.6.9 审计 195-A.6） */
export function setPermMode(mode, { persist = true, previous = SETTINGS.permissionMode } = {}) {
  if (!PERM_MODES.includes(mode)) return false;
  if (previous !== mode) log(`权限模式 ${previous} → ${mode}`);   // 排障时看得出是谁、何时切的
  // 设置路由要一次请求只写一次盘（中途写盘 + 后面校验失败就是半套设置，FIND-051），由它传 persist:false 自己落盘
  const saved = persist ? updateSettings({ permissionMode: mode }, { keepOnFailure: true }) : undefined;
  const eff = safeModePerm(mode);   // 安全模式下不问人的几档退回 default（见 claude.mjs），界面显示实际生效的
  const isPermissive = (m) => m === "bypassPermissions" || m === "acceptEdits" || m === "auto";
  for (const r of RUNS.values()) if (r.setMode) {
    // 无人值守 / 定时任务 / 非后台自动轮次绝不接受全局广播提权；仅在收紧权限时允许降权
    const isRestricted = !!(r.unattended || r.sched || (r.auto && r.auto !== "bg"));
    if (isRestricted) {
      if (!isPermissive(eff) && isPermissive(r.permMode || "default")) {
        if (r.handle) r.handle.setPermissionMode(eff); else r.setMode(eff);
        for (const e of r.log || []) if (e.type === "init") e.permissionMode = eff;
      }
      continue;
    }
    if (r.handle) r.handle.setPermissionMode(eff); else r.setMode(eff);
    // 重放（切回会话、断线重连）时 init 里还是起跑时的模式，会把界面改回去，用户想收紧也发不出去（安全通告 GHSA-2w6p）
    for (const e of r.log || []) if (e.type === "init") e.permissionMode = eff;
  }
  const runModes = permRunModes();
  publish({ type: "perm_mode", mode: eff, runModes });
  return { mode: eff, saved, runModes };
}
// 恢复失败得让用户看见（FIND-041）：以前只写进 gateway.log，界面上既没有中断卡、也没有任何提示。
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

// 会话进了回收站：它的中断记录没用了（不然启动时还会拿它当目标会话打开、挂一张「继续」卡，#173-5）；
// 正开着它的界面收到 session_gone 自己退回新对话（服务端删的：项目连目录删、定时任务不存对话、别的窗口，#173-4）
TRASH_HOOKS.push((id) => {
  forgetPublicSession(id);
  idleDisarm(id);
  forgetRunSessionState(id);
  forgetTasksSeen(id);
  dropAllInterrupted(id);
  const incompleteSaved = clearIncomplete(id);   // 别把旧未完成标记留给同号的将来（FIND-040）
  // 排着的消息也丢掉：不然名额一空就拿已删的会话号去 --resume，claude 报 No conversation found，这条消息悄悄没了（0.6.9 审计 195-W.1）
  // 注意：必须先借 RUN_SESSIONS 反查挂起跟进项所属会话并清掉队列，最后再删 RUN_SESSIONS 映射
  dropSessionLane(id);
  publish({ type: "session_gone", id });
  // 状态先从界面撤下，但磁盘未更新时不能把回收通知标成完成。
  const saved = publishState();
  if (!incompleteSaved || !saved || interruptionDirty()) throw new Error(tz("没保存上：存储满了或没有权限"));
});
/** 开跑前的最后一道核对（定时任务：入队后任务被删 / 被关就不跑）。返回 "ok" / "drop" / "hold"（异常 Fail-Closed 挂起防误跑，P1-19） */
export const START_GUARDS = [];
function checkStartable(q, mutate = true) {
  const options = { dryRun: !mutate };
  if (q.harnessId || defaultCatalog.isForeign(sidForItem(q))) {
    // 尚未重新绑定的恢复项继续挂起，尤其不能作为同号 Claude 任务放行。
    let bound;
    try { bound = defaultCatalog.resolve(sidForItem(q), q.sessionProject || ""); }
    catch { bound = null; }
    if (!bound || bound.harnessId !== q.harnessId || bound.generation !== q.generation) {
      if (mutate) q.held = true;
      return "hold";
    }
  }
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
  run.onPublicEnd?.(fields);
  run.releaseRoute?.();
  releaseRun(run);
  for (const h of END_HOOKS) { try { h(run, fields); } catch (e) { log("结束钩子出错: " + e.message); } }
  if (!RUNS.size && !QUEUE.some((q) => !q.held)) runFlag(false);
  // at：真正结束的时刻。断线后增量补发的 run_end 晚到几分钟，回复用时不能按收到的时刻算（#142-4）
  publish({ type: "run_end", at: Date.now(), runId: run.id, sessionId: run.sessionId, sessionProject: run.sessionProject || "", aborted: !!run.aborted, ...(run.auto ? { auto: run.auto } : {}), ...(run.sched ? { sched: true } : {}), ...fields });
  if (!run.harnessId && (!run.sessionId || defaultCatalog.isClaude(run.sessionId, run.sessionProject || ""))) {
    goalCheckAsync(run.sessionId, run.sessionProject || "").catch(() => { /* 后台进度探测可下次重试 */ });
    tasksCheck(run.sessionId, run.sessionProject || "");
  }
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
  try { run.cancelPerms?.(); } catch { /* 停止时继续强制回收进程 */ }
  let pending = null;
  if (typeof run.forceFinish === "function") {
    try { pending = run.forceFinish(); } catch (e) { log(`${runTag(run)} 强制收尾出错: ${e.message}`); }
  }
  if (run.id) killRunProcs(run.id, run.childStart);
  if (run.ended) return true;
  const fallback = () => {
    if (run.ended) return;
    try { run.meter?.close(); } catch { /* 允许重复关闭用量采集器 */ }
    try { run.agents?.close(); } catch { /* 子代理通道可能已关闭 */ }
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
      for (const s of [c.stdin, c.stdout, c.stderr]) try { s?.destroy(); } catch { /* 子进程可能已经断开 */ }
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
  if (sid && !defaultCatalog.isClaude(sid, sessionProject)) return;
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
    if (st === "drop") { takeQueued(i); publishState(); continue; }
    if (st === "hold") { publishState(); i++; continue; }
    const lane = laneOfItem(q), key = sidOfLane(lane) || lane;
    if (blocked.has(key) || laneRun(lane)) { blocked.add(key); i++; continue; }
    // 会话文件已经不在了（别的途径删的）：同启动恢复那道检查，不拿它去 --resume（195-W.1）。
    // 这次运行里起过的会话不算：claude 写记录文件比 init 晚，刚开的会话接着排的消息不能当成删了
    const qsid = sidForItem(q);
    if (qsid) {
      const at = sessionPresence(qsid, q.sessionProject || "");
      if (at === "missing" && !SESSIONS.has(qsid)) {
        log(`  会话 ${qsid} 已不在，丢掉它排着的一条消息`);
        takeQueued(i); publishState(); continue;
      }
      if (at === "unreadable") { holdForStorage(q); publishState(); i++; continue; }
    }
    blocked.add(key);
    const item = takeQueued(i);
    dispatchReserved(item).catch((e) => {                   // startRun 同步占槽，RUNS.size 立刻算上它
      log(`run 异常: ${e.stack || e.message}`);
      const r = RUNS.get(item.id);
      if (r) {
        runEmit(r, { type: "error", message: tr(LAST_LANG, tz("内部错误：{err}", { err: e.message })) });
        endRun(r, { failed: true });
      } else if (!RUN_LANE.has(item.id)) {
        // RUNS.set 之前就失败：item 已从数组摘下，不能静默丢。放回队首并挂起整条车道，
        // 防止后续 follow 项在下一次 pump 越过失败项、以错误会话另起一轮；由用户显式重试。
        queueFirst(item);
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
  if (body.sessionId && !sessionProject && !defaultCatalog.isForeign(String(body.sessionId))) {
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
  const target = sidForItem(item);
  if (target && !defaultCatalog.isClaude(target, sessionProject)) {
    if (!defaultCatalog.supports(target, "resumableSession", sessionProject))
      return { status: 409, error: "unsupported_harness" };
    const binding = defaultCatalog.resolve(target, sessionProject);
    item.sessionProject = binding.projectKey;
    item.harnessId = binding.harnessId;
    item.generation = binding.generation;
  }
  // 定时计划等自动投递必须先有崩溃恢复副本；有人工重试入口的普通聊天仍保持原来的尽力落盘语义。
  // 有交接回调时先把待发项落盘，再销掉计划收据。两步都成功之前不广播、不运行。
  if (commitHandoff || requireDurable) {
    queueLast(item);
    if (!saveRunMark() || (commitHandoff && !commitHandoff(item))) {
      const at = QUEUE.lastIndexOf(item);
      if (at >= 0) takeQueued(at);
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
    queueFirst(item);
  } else {
    queueLast(item);
  }
  publishState();
  pump();
  return item;
}

function tryInject(run, item) {
  if (!run.inject) return false;
  if (run.newSession && !run.fileSeen) run.noteSessionFile?.("inject");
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
  if (run.harnessId || item.harnessId) return false;
  if (!run.exec) return false;
  try {
    const now = execIntent(item);
    return now.P.id === run.exec.provider && now.model === run.exec.model && now.effort === run.exec.effort &&
      (!run.sameRoute || run.sameRoute(now.P));
  } catch { return false; }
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
    for (const k of ["sessionId", "follow"]) if (b[k] != null && b[k] !== "" && !SID_OK.test(String(b[k]))) return sendJson(res, 400, { error: "bad " + k });
    const target = sidForItem(q0);
    if (target && !defaultCatalog.isClaude(target, sessionProject)) {
      if (!defaultCatalog.supports(target, "resumableSession", sessionProject))
        return sendJson(res, 409, { error: "unsupported_harness" });
    } else {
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
    }
    if (QUEUE.length >= 50) return sendJson(res, 429, { error: "queue_full", message: tz("排队的消息太多了。") });
    // 字段都有上限（审查 v0513b 低-3）：排队 50 条 × 不限长的正文能把内存吃满；会话号这类直接进 claude 的参数
    if (String(b.message).length > MSG_MAX) return sendJson(res, 413, { error: "too_long", message: tz("这条消息太长了（超过 200 万字），改成文件发吧。") });
    const item = enqueue({ ...b, internal: false, auto: undefined });   // auto（空闲压缩轮）也只许网关自己设（审查 10-30 第九份 后端低8）
    if (item.error) return sendJson(res, item.status, { error: item.error });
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
      restoreInterruptedSnapshot(prev);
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
      if (Array.isArray(b.ids)) { const ids = new Set(b.ids.map(String)); for (let k = QUEUE.length - 1; k >= 0; k--) if (ids.has(QUEUE[k].id)) takeQueued(k); }
      else clearQueue();
    } else if (i < 0) return sendJson(res, 404, { error: "not queued" });
    else if (act === "remove") takeQueued(i);
    else if (act === "promote") {          // ⚡ 插话：塞进正在跑的这一轮（不打断）；塞不进就挪到队首
      const it = takeQueued(i);
      if (it.held) RESUMED.add(it);
      it.held = false;                      // 挂起的消息靠这个放行
      const storageHold = it.storageHold;
      delete it.storageHold;
      const lr = laneRun(laneOfItem(it));
      // 读错后让 pump 先核对存储，不能绕过检查直接插话；执行配置变了也仍走排队。
      if (!(lr && !storageHold && sameExec(lr, it) && tryInject(lr, it))) {
        queueFirst(it);
        // 那一轮答完了、只剩后台任务：这条只能等它结束。用户点了 ⚡ 就是不等——连同后台任务结束它，收尾后这条接着发。
        // 输入还开着也要结束：配置已经变了，继续等它不会变成能注入的状态（#139 回归）
        if (lr && lr.idle && !lr.ended) { log("⚡ 上一轮只剩后台任务，结束它好发出排着的消息"); abortRun(lr, { hold: false }); }
      }
    } else if (act === "edit") {
      const t = String(b.text || "").trim();
      if (t.length > MSG_MAX) return sendJson(res, 413, { error: "too_long", message: tz("这条消息太长了（超过 200 万字），改成文件发吧。") });
      if (!t) takeQueued(i); else editQueued(i, t);
    } else return sendJson(res, 404, { error: "unknown action" });
    publishState();
    pump();
    return sendJson(res, 200, { ok: true, queue: snapshot().queue });
  }
  return NEXT;
}

function onSessionRemoved({ phase, id }) {
  if (phase === "purge") {
    if (!forgetBookmarks(id)) throw new Error("bookmarks");
    if (!forgetSessModel(id)) throw new Error("session model");
    return true;
  }
  if (phase !== "trash") throw new Error("invalid session removal");
  let failure;
  for (const f of TRASH_HOOKS) {
    try { f(id); } catch (e) { failure ??= e; log(`回收后续处理出错：${e.message}`); }
  }
  if (failure) throw failure;
  return true;
}
bindRuntimePorts({
  readPublicFrame({ flush, counts } = {}) {
    if (flush) { for (const run of RUNS.values()) flushPend(run); return; }
    if (counts) {
      const held = QUEUE.filter(q => q.held).length;
      return { queued: QUEUE.length - held, held };
    }
    return snapshot();
  },
  retireIdle: run => abortRun(run, { hold:false }),
  onSessionRemoved,
});
