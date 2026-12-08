import fs from "node:fs";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { CFG, HERE, LAST_LANG, PATHS, WIDE_PERM_MODES, fromAcpMode, log, tr, tz, permModeAction } from "./config.mjs";
import { SETTINGS, capList, settingsDiskCheck } from "./settings-store.mjs";
import { PERM_MODES, PROVIDER, billAfterRun, keyOf, noteTokenDelta, providerById, providersDiskCheck } from "./providers.mjs";
import { ALIAS_SEEN, effortLevelsOf, fetchModels, isLoginMode, learnWindow, modelsCached, normEffort } from "./models.mjs";
import path from "node:path";
import { bridgeSwitching, agyCmd, agyEnv, checkGuardSync, currentModelInfo, ensureBridge, safeModePerm } from "./agy.mjs";
import { setAcpTasks, tasksCheck } from "./goal.mjs";
import { LAST_INIT, setLastInit } from "./caps.mjs";
import { RUNS, SESSIONS, rememberSession, runFlag, runList } from "./runs.mjs";
import { SWALLOW_HOOKS } from "./streamfix.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { clearIncomplete, markIncomplete } from "./incomplete.mjs";
import { END_HOOKS, INTERRUPTED, QUEUE, RUN_LANE, RUN_SESSIONS, abortRun, clearInterrupted, endRun, holdLane, idleArm, idleDisarm, laneOfItem, permView, publishState, runEmit, runTag, saveRunMark, setInterrupted, setPermMode, sidForItem } from "./queue.mjs";
import { LOCAL_CMD_RE, handleLocalCommand } from "./modelcmd.mjs";
import { ensureLlama, localCustomActive, localRunAttach } from "./local.mjs";
import { deviceMcpConfig, privCall, usageAdd, usageIsPrompt, usageMeter } from "./usage.mjs";
import { TASKS_HINT, apiErrorHint, contextWindowOf, createAcpTranslator, extractAcpToolOutput, normalizeAcpTool, toolsHint, hookBlocked } from "./stream.mjs";
import { runHooks } from "./extensions.mjs";
import { createAcpClient } from "./acp.mjs";
import { archiveHint } from "./archive.mjs";
import { autoTitle } from "./autotitle.mjs";
import { SUBAGENT_HINT, agentBook, takeAgentNote, putAgentNote, onShared, privateAgentsBase } from "./agents.mjs";
import { findSessionFile, isSessionRewinding, peekSession } from "./sessions.mjs";
import { projectById, projectDefaults, projectOfDir } from "./projects.mjs";
import { sessLostProvider, sessModel, sessProvider, setSessModel } from "./sessmodel.mjs";
import { noteManaged } from "./sessmanaged.mjs";
import { inlineImages, inlineImagesSync, wantsInline } from "./inlineimg.mjs";
import { pathWatch, previewHint, putPathNote, settlePathNote, takePathNote } from "./pathnote.mjs";
import { agySeal, lastSealInvalidWhy, sealStillValid } from "./agyseal.mjs";
import { gwRuntimeBlocked } from "./gwpin.mjs";
import { tamperNote, tamperRecord, tamperRetell } from "./tamper.mjs";
import { SPOOF_NOTE, checkSessionAsync, integrityHint, integrityNote, neutralizeMarkers, sealSessionAsync, sessionAnchorAsync } from "./integrity.mjs";
import { ruleblockHint } from "./ruleblock.mjs";
import { recordExtra } from "./lineage-store.mjs";
import { refNote, refNoteSync } from "./merge.mjs";
import { ensureManagedBridge } from "./managed-bridge.mjs";
import { projectRisks, projectTrusted, trustProject } from "./projtrust.mjs";
import { checkAppFiles } from "./appfiles.mjs";
import { pathBlocked } from "./files.mjs";
import { holdsPrivate } from "./pathguard.mjs";
import { guarded } from "./crashguard.mjs";
// 权限确认等多久没人答就按拒绝收掉（0.6.9 审计 P1-4）。测试可用 CCAPP_PERM_WAIT_MS 改短
const PERM_WAIT_MS = Number(process.env.CCAPP_PERM_WAIT_MS) > 0 ? Number(process.env.CCAPP_PERM_WAIT_MS) : 30 * 60e3;
import { UC_SEALED, ucAfterRun, ucBeforeRun, ucKeep, ucPending, ucPutNote, ucRevert, ucSetRevertNote, ucTakeNote } from "./userconf.mjs";
import { keepProcs, killProcs, leftoverProcs, nowTicks, procStart } from "./leftover.mjs";
import { localAddr, witnessMac } from "./access.mjs";
import { sealed } from "./edition.mjs";
import { runPromptFile, sealBlockMessage, sealCleanup, sealPrepare, sealRecheck } from "./seal.mjs";

// 必须由人回答的工具：全部放行也照问（问题、计划审批）
// 敏感操作「这一轮已允许」的范围：读屏、点按、剪贴板这类设备操作一连串连着做，按类别记；
// 密钥、会自动执行的文件、破甲这些，批准一次只放行同一个工具对同一个目标，不能一把解锁同类所有文件（0.6.9 审计 199 11-07）
const guardKey = (p) => (/^device:/.test(p.guard.cat) ? p.guard.cat : `${p.tool}\0${p.guard.cat}\0${p.guard.what}`);
const HUMAN_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
// 空闲中后台任务自己跑完、claude 却一直没起新一轮：这么久没动静才关 stdin 收尾（我们发过 stop_task 的 6 秒）。环境变量只给测试用
const IDLE_CLOSE_MS = Number(process.env.CCAPP_IDLE_CLOSE_MS) || 120000;

/** 这一轮在哪个目录跑：显式指定 → 接着的会话当初的 cwd（--resume 只在同一 cwd 下找得到）→ 项目目录 → 工作区 */
const isDirSync = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
// 指定了目录（请求带的、会话记着的、项目的）却不在了（被删、改名、存储卡拔了）：返回 lost，这一轮不跑。
// 以前悄悄换到工作区去跑，项目的权限 / 型号照套，读的却是工作区的 CLAUDE.md（0.6.9 审计 195-K.1）
function cwdOf(item, sessionId) {
  if (item.cwd) return isDirSync(item.cwd) ? item.cwd : { lost: item.cwd };
  if (sessionId) { const f = findSessionFile(String(sessionId)); const c = f && peekSession(f.file).cwd; if (c) return isDirSync(c) ? c : { lost: c }; }
  if (item.projectId) { const p = projectById(item.projectId); if (p) return isDirSync(p.path) ? p.path : { lost: p.path }; }
  return fs.existsSync(CFG.workspace) ? CFG.workspace : CFG.home;
}
const cwdPath = (c) => (typeof c === "string" ? c : null);

// ── 跑一轮 ────────────────────────────────────────────────────────────
// 和 HTTP 请求完全脱钩：前端断了也接着跑，结果照样落进 transcript、照样广播。
// 这一轮用哪家：定时任务指定的 → 新会话首条带来的选择（pin）→ 这个会话钉的 → 项目默认 → 全局生效的。
// 整轮都按它（地址、密钥、模型名规则）。/api/chat 入口查 Key 也用它，两边才不会各认一家（审查 #49 P2-4）
// 特权命令「这个会话都允许」：每个会话一个随机口令，经环境变量 CCAPP_PRIV_SESS 跟着这个会话的每一轮 claude 走，
// 应用在确认框里勾了「本会话都允许」就记下它（只在内存里，应用或网关重启即失效）。无人值守（定时任务）的轮次不带，
// 用户点头时没看着的任务不该沾光
const PRIV_TOK = new Map();
export function forgetRunSessionState(sid) {
  if (!sid) return;
  PRIV_TOK.delete(sid);
}
function privToken(run) {
  if (run.unattended) return "";
  const tok = (run.sessionId && PRIV_TOK.get(run.sessionId)) || crypto.randomBytes(16).toString("hex");
  if (run.sessionId) PRIV_TOK.set(run.sessionId, tok);
  if (PRIV_TOK.size > 500) PRIV_TOK.delete(PRIV_TOK.keys().next().value);
  return tok;
}

/**
 * 给应用作证（Priv.java chainToken）：发起特权请求的进程往上数，碰到一个看不见的祖先 anc（不可转储的 claude 或网关自己，
 * 见 android/native/nodump.c），它下面那个看得见的是 top。应用读不了它们的环境，来问网关：这是不是我起的哪一轮 claude、口令是什么。
 *   anc 是网关自己：top 得是某一轮的直接子进程（claude 本身，或套在外面的 seccomp 监督器）
 *   anc 是别的：得是某一轮的 claude（直接子进程，或监督器下面那个）
 */
export function privWitness(anc, top) {
  for (const run of RUNS.values()) {
    const c = run.child;
    if (!c || !c.pid || !run.privTok || c.exitCode !== null || c.signalCode !== null) continue;
    if (anc === process.pid ? top === c.pid : anc === c.pid || (run.claudePid > 0 && anc === run.claudePid)) return run.privTok;
  }
  return "";
}

// 工具确认进日志只记参数多长，不记原文：命令、路径、网址可能带着用户的业务内容，诊断包里不该有（审查 v0.5.20 08-001）
const argLen = (inp) => { const v = String(inp?.command || inp?.file_path || inp?.url || ""); return v ? `(${v.length} 字)` : ""; };

export function pickProvider(item) {
  // 跟的那条被撤销了也照样接上车道上首条跑出来的会话（#120-1），不然会另起一个会话
  const sid0 = sidForItem(item);
  const pdef0 = projectDefaults(item.projectId ? projectById(item.projectId) : projectOfDir(cwdPath(cwdOf(item, sid0))));
  const rec0 = sessModel(sid0);
  return { sid0, pdef0, P: (item.provider && providerById(item.provider))
    || (item.pin && item.pin.provider && providerById(item.pin.provider))
    || (rec0 && rec0.model != null ? sessProvider(sid0) : null)
    || (pdef0.provider && providerById(pdef0.provider))
    || sessProvider(sid0) };
}

/** 这条消息按现在的设置新起一轮会用哪家、哪个模型、哪个思考强度（startRun 里取值那段的同步副本）。
 *  空闲的后台进程要被自动复用时，队列拿它和那一轮起跑时的取值比对（#120-2）：用户刚在面板里换了接口/模型，
 *  下一条普通消息就不能再悄悄交给旧进程。清单还没拉过时档位可能算得比真跑时保守，不一致只会让它照常排队，不会错塞。 */
export function execIntent(item, ctx) {
  const { sid0, pdef0, P } = ctx || pickProvider(item);
  // 模型 / 思考强度的取值顺序：本次请求指定（定时任务）→ 新会话首条带来的选择（pin）→ 这个会话单独选过的
  // → 项目默认 → 全局默认（设置页）→ 该厂商自己的默认。选过的 "" 表示「接口默认」，也算选过
  // ⚠️ 不能回落到 CFG.model：那是全局兜底（deepseek-flash），只有内置厂商能碰。
  // 首条带来的接口和会话现在的不是同一家时，会话记下的模型名不作数
  const own0 = sessModel(sid0), pin = item.pin || {};
  const own = own0 && (own0.model == null || own0.provider === P.id) ? own0 : null;
  const ownM = pin.model != null ? pin.model : own && own.model != null ? own.model : null;
  const ownE = pin.effort != null ? pin.effort : own && own.effort != null ? own.effort : null;
  let effort = item.effort || (ownE != null ? ownE : pdef0.effort || SETTINGS.effort) || "";
  // 项目默认的模型名是给项目那家的（没指定家就是全局那家），全局默认的是给全局那家的；对不上的不作数，走这家自己的默认
  const fallM = (P.id === (pdef0.provider || PROVIDER.id) ? pdef0.model : "") || (P.id === PROVIDER.id ? SETTINGS.model : "");
  let model = (item.model || (ownM != null ? ownM : fallM) || P.defaultModel || (P.explicit ? "" : CFG.model) || "").trim();
  model = model.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200);
  if (!["low", "medium", "high", "xhigh", "max"].includes(effort)) effort = "";
  if (effort && !P.local) {
    const mi = currentModelInfo(model, P);
    if (!effortLevelsOf(mi, P).includes(effort)) effort = normEffort(mi, effort, P) || "";
  }
  return { sid0, pdef0, P, model, effort };
}

/** 起进程前的确认卡多久没人答就停下（#171）：没人答时这一轮一直占着 RUNS，挡住「重启网关」，切走的新对话还找不回来。
 *  测试里改小 */
export const CARD = { timeout: 10 * 60e3 };
/** 起进程前要用户点头的卡片（项目配置、用户级配置）：借用敏感操作卡（guard），答复走同一个 /api/perm/answer。
 *  允许 → true；拒绝 → false（「拒绝并停止」同时停掉这一轮）；这期间点了停止、或超时 → null。
 *  超时：按停止收尾，记一条中断记录（why: card），界面在那个会话（没建会话的在新对话页）给「重发」 */
export function askCard(run, emit, { key, tool, input, guard, what, yes, no }) {
  return new Promise((resolve) => {
    const id = `ccapp-${key}-` + run.id;
    const p = { id, tool, input, suggestions: [], at: Date.now(), runId: run.id, sessionId: run.sessionId || null, guard };
    const timer = setTimeout(() => {
      if (!run.perms?.has(id)) return;
      log(`${runTag(run)} ⏹ ${what}：${Math.round(CARD.timeout / 60e3)} 分钟没人确认，这一轮停下`);
      holdLane(run); run.aborted = true;
      setInterrupted([...INTERRUPTED.filter((e) => e.id !== run.id),
        { id: run.id, sessionId: run.sessionId || null, text: String(run.text || "").slice(0, 64 << 10), ...(String(run.text || "").length > 64 << 10 ? { textCut: true } : {}),
          ...(run.req && Object.keys(run.req).length ? { req: run.req } : {}), startedAt: run.startedAt, at: Date.now(), why: "card" }]);   // 同运行标记（195-AA.5）
      emit({ type: "perm_resolved", id, behavior: "cancel" });
      done(null);
    }, CARD.timeout);
    timer.unref?.();
    const done = (v) => {
      if (!run.perms?.delete(id)) return;
      clearTimeout(timer);
      run.readyAbort = null; run.answerPerm = null;
      publishState();
      resolve(v);
    };
    run.perms = new Map([[id, p]]);
    run.readyAbort = new AbortController();
    run.readyAbort.signal.addEventListener("abort", () => { emit({ type: "perm_resolved", id, behavior: "cancel" }); done(null); });
    run.answerPerm = (pid, a) => {
      if (pid !== id || !run.perms?.has(id)) return false;
      const allow = a.behavior === "allow";
      log(`${allow ? yes : no} ${what}${a.interrupt ? "（并停止）" : ""}`);
      emit({ type: "perm_resolved", id, behavior: allow ? "allow" : "deny", interrupt: !!a.interrupt });
      if (a.interrupt) { holdLane(run); run.aborted = true; }
      done(allow);
      return true;
    };
    log(`⏸ 等确认 ${what}`);
    emit({ type: "perm_request", ...p });
    publishState();
  });
}
// 一轮结束：比一比运行期间改了哪些用户级配置（见 userconf.mjs）。头一轮开跑时才挂：queue.mjs 和这里互相引用，模块加载时它还没初始化
let ucHooked = false;

const askProjectTrust = (run, cwd, proj, emit) => askCard(run, emit, { key: "proj", tool: "ProjectConfig", input: { dir: cwd, risks: proj.risks },
  guard: { cat: "project", what: cwd }, what: `项目配置 ${proj.risks.length} 项`, yes: "✓ 允许", no: "✗ 不加载" });

/** 日志里怎么称呼一条用户消息：诊断包承诺不含消息内容，提问只记字数，斜杠命令只记命令名（FIND-046）。
 *  以前记前 60 字，原生打包虽然会抹掉整行，但日志文件本身已经把正文写进去了。 */
export function promptLogLine(message, isCmd) {
  const s = String(message || "").trim();
  return isCmd ? `命令 ${s.split(/\s+/)[0].slice(0, 24)}` : `提问（${s.length} 字）`;
}

// claude 异常退出时给用户的一句话。143 / 137（SIGTERM / SIGKILL）是被别的程序结束的：系统回收内存、别的应用、终端里 kill……
// 不是模型或接口的问题，说清楚，别让人以为要换模型（11-04 用户反馈）
function exitHint(code, signal) {
  if (signal === "SIGTERM" || signal === "SIGKILL" || code === 143 || code === 137)
    return tz("Antigravity 被别的程序结束了（{why}），不是模型或接口的问题", { why: signal || code });
  return signal ? tz("生成中断（{sig}）", { sig: signal }) : tz("生成失败（退出码 {code}）", { code });
}
const exitDetail = (stderr) => String(stderr || "").trim().slice(-1200);

/** 这一轮本该用的那家已经不在了：返回说明（不在就不跑），否则 ""。
 *  pickProvider 找不到指定的那家会一路退到全局默认——全局可能是订阅账户，会话内容、交给它的材料就换了一家发出去。
 *  顺序同 pickProvider：定时任务指定的 → 新会话首条带来的 → 会话钉的 → 项目默认 */
export function lostProvider(item, sid0, pdef0) {
  const gone = (id) => typeof id === "string" && id && !providerById(id);
  if (item.provider) return gone(item.provider) ? tz("指定的接口「{id}」不存在，这一轮没有发出去。", { id: item.provider }) : "";
  if (item.pin && item.pin.provider) return gone(item.pin.provider) ? tz("指定的接口「{id}」不存在，这一轮没有发出去。", { id: item.pin.provider }) : "";
  const s = sessLostProvider(sid0);
  if (s) return tz("这个会话原来用的接口「{id}」已经删掉了，这一轮没有发出去。在模型面板里换一家再发。", { id: s });
  if (sessModel(sid0)) return "";
  if (pdef0 && gone(pdef0.provider)) return tz("项目默认的接口「{id}」已经删掉了，这一轮没有发出去。到项目设置里重新选个接口。", { id: pdef0.provider });
  return "";
}

// streamfix 人工补尾时按请求头里的会话号找到那一轮，留一句提示：回答真被截断时用户看得见、能让它继续。
// kind = "error"：说完之后才来的报错被吞掉（195-U.4）；"truncated"：上游没给消息级收尾就断了，尾巴是我们补的（BUG-R01）
SWALLOW_HOOKS.push((sid, msg, kind) => {
  const run = sid && runList().find((r) => r.sessionId === sid && !r.ended);
  if (!run) return;
  if (kind === "truncated")
    runEmit(run, { type: "note", key: "sfx-pad", text: tz("上游连接提前断开，回复可能不完整，可发「继续」接着生成") });
  else
    runEmit(run, { type: "note", key: "sfx-swallow", text: tz("上游在回答结尾报了错（{msg}），已按说完处理；如果回答不完整，发一句「继续」", { msg }) });
});

export async function startRun(item) {
  const { sid0, pdef0, P } = pickProvider(item);
  const KEY = keyOf(P);
  const run = {
    id: item.id,
    text: item.message,
    // 跟在一个还没拿到会话号的新会话后面排队的：等前一条 init 了再接上它的会话；
    // 跟的那条中途被撤销、从没启动时，按车道找回首条已经跑出来的会话（#120-1）
    sessionId: sidForItem(item),
    follow: item.follow,
    cid: item.cid,
    auto: item.auto || null,           // "idle" = 网关自己发起的空闲压缩（界面画成系统提示，不发通知）
    startedAt: Date.now(),
    child: null, aborted: false, ended: false, preSpawn: true,
    provider: P.id,                    // 这一轮用的那家：记 token、删接口前查占用都看它
    log: [], pend: null, pendTimer: null,
    sched: item.sched || null,         // 定时任务跑的：{ taskId, runKey }（结束时 sched.mjs 记运行记录）
    unattended: !!item.unattended,     // 没人看着：要确认的一律拒绝
    // 被系统结束后「重发」要按原样发：项目、钉的模型、权限模式、附加目录、汇合来源都记进运行标记（0.6.9 审计 195-AA.5）
    req: Object.fromEntries(Object.entries({ projectId: item.projectId, pin: item.pin, model: item.model, permissionMode: item.permissionMode,
      addDirs: item.addDirs && item.addDirs.length ? item.addDirs : null, mergeFrom: item.mergeFrom }).filter(([, v]) => v != null)),
  };
  // 进程起来之前（拉模型、问设备工具、读建档提示都要等）用户改权限模式：先记下来，起进程时按最新的那个启动；
  // 起来后由下面真的 setMode 接手（审查 v0.5.20 02-001：以前这段时间收紧会被开头读的旧模式盖掉，新进程照样全部放行）
  run.setMode = (mode) => { mode = safeModePerm(mode); run.permMode = mode; return true; };
  run.lane = laneOfItem(item);
  RUNS.set(run.id, run);                 // 同步占槽，中间不许有 await
  RUN_LANE.set(run.id, run.lane);
  if (RUN_LANE.size > 1000) for (const k of [...RUN_LANE.keys()].slice(0, 500)) if (!RUNS.has(k)) RUN_LANE.delete(k);
  runFlag(true);
  // 在被中断的那个会话里又跑起来了（点了「继续」或者直接接着聊）：等这一轮真答出来再撤中断提示。
  // 以前一开跑就撤，「继续」起不来、空完成时卡片已经没了，用户不知道没跑（0.6.9 审计 195-R.1）。跑着时界面本来就不显示这张卡
  run.intrPending = !!run.sessionId && INTERRUPTED.some((e) => e.sessionId === run.sessionId);
  if (run.sessionId) { RUN_SESSIONS.set(run.id, run.sessionId); idleDisarm(run.sessionId); }
  if (run.sessionId) markIncomplete(run.sessionId, run.id);   // 这一轮开跑：先记上，拿到结果再清（FIND-040）
  const emit = (ev) => runEmit(run, ev);
  emit({ type: "run_start", text: run.text, sessionId: run.sessionId, follow: run.follow, cid: run.cid, startedAt: run.startedAt, ...(run.auto ? { auto: run.auto } : {}) });
  publishState();

  const message = run.text;
  const local = message.trim().match(LOCAL_CMD_RE);
  if (local) {
    local[1] = local[1].toLowerCase();   // /MODEL 也是网关的（复核 v067b-4）
    log(`⌘ 本地命令 /${local[1]}`);   // 参数不记：诊断包说了不含消息内容（审查 v0.5.20 08-001）
    return handleLocalCommand(local[1], (local[2] || "").trim(),
      (text, cmd) => endRun(run, { localCommand: cmd || local[1], resultText: text, durationMs: 0, costUsd: 0 }), run.sessionId, () => run.aborted);
  }

  const lost = lostProvider(item, sid0, pdef0);
  if (lost) {
    log(`${runTag(run)} ⛔ 这一轮要用的接口不在了，没有启动（不退回全局默认）`);
    emit({ type: "error", message: tr(LAST_LANG, lost) });
    return endRun(run, { failed: true });
  }
  if (P.endpointLost) {
    emit({ type: "error", message: tr(LAST_LANG, tz("{name} 原来选的线路「{ep}」已经不在了。请到设置里重选线路，并重新填这条线路的密钥。", { name: P.label || P.id, ep: P.endpointLost })) });
    return endRun(run, { failed: true });
  }
  if (!KEY && !P.login) {
    emit({ type: "error", message: tr(LAST_LANG, tz("未配置 API 密钥。请在设置里填入 {name} 的密钥。", { name: P.label || P.id })) });
    return endRun(run, { failed: true });
  }
  // 用户在设置里卸了 Antigravity（之后自己选版本装）：说清楚，别让加载器报找不到文件
  if (!fs.existsSync(PATHS.agy)) {
    emit({ type: "error", message: tr(LAST_LANG, tz("Antigravity 未安装。到 设置 → 更新 里点「安装…」装一个版本。")) });
    return endRun(run, { failed: true });
  }
  if (run.aborted) return endRun(run, {});
  // 正在换厂商、桥还没换完上游：等它换完再连（200-7-08）
  const sw = bridgeSwitching();
  if (sw) { await sw; if (run.aborted || run.ended) return endRun(run, {}); }
  run.readyAbort = new AbortController();
  try {
    await ensureManagedBridge(P, { signal: run.readyAbort.signal });
  } catch (e) {
    if (!run.aborted) emit({ type: "error", message: tr(LAST_LANG, e.message) });
    return endRun(run, { failed: !run.aborted });
  } finally { run.readyAbort = null; }
  if (run.aborted) return endRun(run, {});
  if (P.id === PROVIDER.id && !isLoginMode() && !(await ensureBridge())) {   // 别家直连，不经桥
    emit({ type: "error", message: tr(LAST_LANG, tz("本地 DNS 桥启动失败，无法连接 API。")) });
    return endRun(run, { failed: true });
  }
  if (run.aborted) return endRun(run, { failed: true });   // 等桥的时候就被停了

  const cwd0 = cwdOf(item, run.sessionId);
  if (typeof cwd0 !== "string") {
    const msg = tz("工作目录 {dir} 不在了（被删、改名或存储卡拔出了），这一轮没有运行。把目录放回去，或者到项目设置里改路径后再发。", { dir: cwd0.lost });
    log(`${runTag(run)} ⛔ 工作目录不在了：${cwd0.lost}`);
    emit({ type: "error", message: tr(LAST_LANG, msg) });
    return endRun(run, { failed: true, finalText: msg });
  }
  const cwd = cwd0;
  run.cwd = cwd;
  const pdef = projectDefaults(item.projectId ? projectById(item.projectId) : projectOfDir(cwd));
  if (!item.permissionMode && pdef.perm) item.permissionMode = pdef.perm;
  // 模型 / 思考强度的取值顺序见 execIntent（这里的取值和队列判断能否复用空闲进程时用的是同一份）
  let { model, effort } = execIntent(item, { sid0, pdef0: pdef, P });
  // 别家的清单拉一次（10 分钟缓存）：窗口、档位映射要用。思考强度是跟着全局 / 项目来的、这家模型不支持时，换成它支持的
  // 全局那家也一样：没打开过设置 / 型号清单时冷缓存里没有窗口，claude 只能按 200k 跑（#57）。拉过的就后台刷新，不让这一轮干等
  if (!P.local) {
    // 已经知道这个型号的窗口（拉过清单、或配置里的内嵌清单 / fallbackModels 写了）就不等：离线时首轮别干等 15 秒（v0514 复核）
    const known = modelsCached(P) || Number(currentModelInfo(model, P).context_window) > 0;
    if (P.id !== PROVIDER.id || !known) await fetchModels(false, P).catch(() => {});
    else fetchModels(false, P).catch(() => {});
    // 清单可能刚拉到 / 刚刷新：档位按最新的表再校准一次（和以前一样，以取完清单为准）
    if (effort) {
      const mi = currentModelInfo(model, P);
      if (!effortLevelsOf(mi, P).includes(effort)) effort = normEffort(mi, effort, P) || "";
    }
  }
  // 这一轮起跑时的执行配置：后台轮次还留着进程时，队列据此判断下一条消息能不能自动塞进来（#120-2）
  run.exec = { provider: P.id, model: model || "", effort: effort || "" };
  let permMode = String(run.permMode || item.permissionMode || SETTINGS.permissionMode || "default").trim();
  if (!PERM_MODES.includes(permMode)) permMode = "default";
  // 安全模式下钩子全不跑（敏感操作再确认也没了），不问人的几档退回 default
  if (safeModePerm(permMode) !== permMode) { log(`安全模式：权限模式 ${permMode} → default`); permMode = safeModePerm(permMode); }
  run.permMode = permMode;

  // 端侧小模型：先确保 llama-server 跑着、载的是这个模型（第一次要加载十几秒）
  if (P.local) {
    try {
      const m = await ensureLlama(model, (key, text) => emit({ type: "note", key, text }), run);
      model = m.id;
      localRunAttach(run);
    } catch (e) {
      emit({ type: "error", message: e.message });
      return endRun(run, { failed: true });
    }
    if (run.aborted) return endRun(run, { failed: true });
  }

  const acpDirs = [];
  const devMcp = deviceMcpConfig();
  const mcpServers = [];
  const seenMcp = new Set();
  const pushMcpMap = (map, { skipNames = null } = {}) => {
    for (const [name, cfg] of Object.entries(map || {})) {
      if (!name || seenMcp.has(name) || skipNames?.has(name)) continue;
      if (!cfg || typeof cfg !== "object" || cfg.disabled === true) continue;
      if (cfg.command) {
        seenMcp.add(name);
        mcpServers.push({
          name,
          command: String(cfg.command),
          args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
          env: Object.entries(cfg.env || {}).map(([k, v]) => ({ name: k, value: String(v) })),
        });
      } else if (cfg.url || cfg.httpUrl) {
        seenMcp.add(name);
        mcpServers.push({
          name,
          type: cfg.type === "sse" ? "sse" : "http",
          url: String(cfg.url || cfg.httpUrl),
          headers: Object.entries(cfg.headers || {}).map(([k, v]) => ({ name: k, value: String(v) })),
        });
      }
    }
  };
  const syncConditionalSkill = (name, enabled) => {
    const skillsRoot = path.join(CFG.geminiDir || path.join(CFG.home, ".gemini"), "skills");
    const dstDir = path.join(skillsRoot, name);
    const dstFile = path.join(dstDir, "SKILL.md");
    if (!enabled) {
      try { if (fs.existsSync(dstDir)) fs.rmSync(dstDir, { recursive: true, force: true }); } catch {}
      return "";
    }
    try {
      const srcFile = path.join(HERE, "web", "skills", name, "SKILL.md");
      if (!fs.existsSync(srcFile)) return "";
      const txt = fs.readFileSync(srcFile, "utf8");
      let cur = "";
      try { cur = fs.readFileSync(dstFile, "utf8"); } catch {}
      if (cur !== txt) {
        fs.mkdirSync(dstDir, { recursive: true });
        fs.writeFileSync(dstFile, txt, "utf8");
      }
      return txt;
    } catch { return ""; }
  };

  let devSt = null, privSt = null;
  if (!P.local) {
    [devSt, privSt] = await Promise.all([
      privCall({ op: "dev_status" }, 3000).catch(() => null),
      privCall({ op: "status" }, 2000).catch(() => null),
    ]);
  }
  if (devMcp && !P.local && devSt?.on) {
    try { pushMcpMap(JSON.parse(fs.readFileSync(devMcp, "utf8"))?.mcpServers); } catch {}
  }
  if (!P.local && PATHS.mcpConfig) {
    try {
      const uMcp = JSON.parse(fs.readFileSync(PATHS.mcpConfig, "utf8"));
      pushMcpMap(uMcp?.mcpServers);
    } catch {}
  }

  const suOn = !P.local && privSt?.backend === "su";
  const screenOn = !P.local && !!(devSt?.on && (devSt?.a11y?.mode !== "off" || (devSt?.tools || []).some((t) => t.screen && t.enabled)));
  const suSkillText = syncConditionalSkill("nyavity-android-su", suOn);
  const screenSkillText = syncConditionalSkill("nyavity-android-su-read-and-press", screenOn);

  const lcust = P.local ? localCustomActive() : null;
  const localHint = !P.local ? "" : lcust && lcust.systemPrompt ? lcust.systemPrompt
    : `You are ${model}, a small open model running locally on the user's Android device through llama.cpp. Reply in the user's language; keep answers short.`;
  const arch = P.local ? null : await archiveHint(run.sessionId).catch(() => null);
  const appendPrompt = [P.local ? localHint : toolsHint(), !P.nativeModels && !P.local ? TASKS_HINT : "", P.local ? "" : previewHint(cwd), P.local ? "" : integrityHint(), P.local ? "" : ruleblockHint(), suSkillText, screenSkillText, arch?.rule].filter(Boolean).join("\n\n");
  const subPrompt = !P.local && !message.trim().startsWith("/") ? SUBAGENT_HINT + "\n\n" + integrityHint() + "\n\n" + ruleblockHint() : "";

  const dirs = new Set();
  if (fs.existsSync(CFG.workspace) && cwd !== CFG.workspace) dirs.add(CFG.workspace);
  if (process.env.CCAPP_SHARED && fs.existsSync(process.env.CCAPP_SHARED)) dirs.add(process.env.CCAPP_SHARED);
  // 附加目录同样不许是应用私有目录、或装着它的上级（按目录身份判，别名也认得；0.6.9 审计 P0-1）
  const addOk = (d) => { try { const r = fs.realpathSync(d); return !pathBlocked(r) && !holdsPrivate(r, { workspace: false }); } catch { return false; } };
  for (const d of SETTINGS.addDirs || []) if (addOk(d)) dirs.add(d); else if (d) log(`附加目录 ${d} 不存在或在应用私有目录里，没加`);
  for (const d of item.addDirs || []) if (typeof d === "string" && addOk(d)) dirs.add(d);
  if (!P.local && onShared(cwd)) { const b = privateAgentsBase(cwd); try { fs.mkdirSync(b, { recursive: true }); dirs.add(b); } catch {} }
  let dirLen = 0;
  for (const d of dirs) { if ((dirLen += d.length) > 24576) { log(`--add-dir 太多，从 ${d} 起没加`); break; } acpDirs.push(d); }

  const isCmd = message.trim().startsWith("/");
  log(`▶ ${promptLogLine(message, isCmd)}  ${run.sessionId ? `(续 ${String(run.sessionId).slice(0, 8)})` : "(新会话)"}  [model=${model || "默认"} effort=${effort || "默认"} style=${SETTINGS.outputStyle || "默认"} perm=${permMode}]`);
  const t0 = Date.now();

  // 接口勾了「图片随消息发」：消息里提到的图片再各带一份 image 块（太大的先缩，要等，所以放在起进程前）
  let imgs0 = [];
  if (!isCmd && wantsInline(P)) { const env = agyEnv({ model, provider: P }); imgs0 = await inlineImages(message, P, { tmpDir: env.TMPDIR || CFG.tmp || CFG.home, env }); }
  // 会话封签（见 integrity.mjs）：上一轮之后记录在应用外被改过、或是导入的，这一轮告诉模型别把那段历史当成自己说过的。
  // 起进程前核对：claude --resume 一起来就可能往文件里写
  const sfile = () => run.sessionId ? findSessionFile(String(run.sessionId), run.cwd)?.file : null;   // 按这一轮的目录找（F8）
  if (isSessionRewinding(run.sessionId)) {
    const msg = tr(LAST_LANG, tz("这个会话正在生成中。"));
    emit({ type: "error", message: msg });
    return endRun(run, { failed: true, finalText: msg });
  }
  let integ = await checkSessionAsync(run.sessionId, sfile());
  let integNote = isCmd || P.local ? "" : integrityNote(integ);
  // 消息里提到档号（0ab2·61）：附上那一章的压缩摘要（见 merge.mjs refNote）。读不出来就算了，不挡这一轮
  const refN = isCmd || P.local ? "" : await refNote(message, run.sessionId).catch((e) => { log("档号引用失败: " + e.message); return ""; });
  // 上面拉模型清单、问设备工具、读建档提示都要等：这期间点了停止（还没有进程可杀）就别再起了（安全通告 GHSA-g35m）
  if (run.aborted) { log("⏹ 起进程前已停止"); return endRun(run, { durationMs: 0 }); }
  // 用户级配置（~/.claude）有没确认的改动、之前的对话留下了后台进程（见 userconf.mjs / leftover.mjs）：先问。
  // 没人看着的（定时任务、空闲压缩）不跑：定时任务按失败记、照任务设置通知。发行版只问回填进来的 MCP 与权限（UC_SEALED）
  const ucp = ucPending(sealed() ? UC_SEALED : null), procs = leftoverProcs(new Map([...RUNS].filter(([k]) => k !== run.id).map(([k, r]) => [String(k), r.childStart ?? null])));
  if (ucp?.error) {
    const msg = tr(LAST_LANG, tz("核查用户级配置失败，这一轮没有启动：{msg}", { msg: ucp.message || "I/O" }));
    log(`⚠️ [用户配置] 扫描异常，拦截本轮：${ucp.message || "I/O"}`);
    emit({ type: "error", message: msg });
    return endRun(run, { failed: true, finalText: msg });
  }
  if (ucp || procs.length) {
    if (run.unattended || run.auto) {
      const msg = tz("Antigravity 的用户级配置有改动还没确认，或者之前的对话留下了后台进程，这次没有运行。打开 agydroid 发一条消息，在弹出的卡片里确认后再试。");
      log(`⏭ 用户级配置 / 留下的进程没确认，${run.auto ? "空闲压缩" : "无人值守的这一轮"}不跑`);
      if (!run.auto) emit({ type: "error", message: tr(LAST_LANG, msg) });
      return endRun(run, run.auto ? { durationMs: 0 } : { failed: true, finalText: msg });
    }
    const ok = await askCard(run, emit, { key: "uc", tool: "UserConfig", input: { first: !!ucp?.first, changes: ucp?.changes || [], procs },
      guard: { cat: "userconf", what: "~/.gemini" }, what: `用户级配置 ${ucp?.rels.length || 0} 项、留下的进程 ${procs.length} 个`, yes: "✓ 保留", no: "✗ 撤销" });
    if (ok) {
      // 只认卡片上那一版（GHSA-q9wp）：等用户点的时候又被改了，这一轮不起，下一条消息再出卡片给用户看新的
      const stale = ucp ? ucKeep(ucp.rels, ucp.ticket) : [];
      keepProcs(procs);
      if (stale.length) {
        emit({ type: "error", message: tr(LAST_LANG, tz("用户级配置在确认之后又被改了，这一轮没有启动：{list}。再发一条消息，在弹出的卡片里确认。", { list: stale.slice(0, 6).join(", ") })) });
        return endRun(run, { failed: true });
      }
    }
    else if (ok === false) {
      const r = ucp ? ucRevert(ucp.rels) : { failed: [] };
      if (procs.length) killProcs(procs);
      ucSetRevertNote(ucp?.rels, procs.length);
      if (r.failed.length && !run.aborted) {
        emit({ type: "error", message: tr(LAST_LANG, tz("有 {n} 项没法还原（确认时没留副本，或者副本也被改了），这一轮没有运行：{list}", { n: r.failed.length, list: r.failed.slice(0, 6).join(", ") })) });
        return endRun(run, { failed: true });
      }
    }
    if (run.aborted) { log("⏹ 等用户级配置确认时停止"); return endRun(run, { durationMs: 0 }); }
  }
  // 项目自带会自动运行的配置（钩子、.mcp.json…，见 projtrust.mjs）、又没被认过：先问；不同意就不加载项目级配置，这一轮照常
  // 发行版：项目级配置一概不读（edition.mjs），不用问
  const proj = sealed() || P.local ? null : projectRisks(cwd);
  let projUntrusted = false;
  if (proj && !projectTrusted(cwd, proj.fp)) {
    const ok = run.unattended || run.auto ? false : await askProjectTrust(run, cwd, proj, emit);
    if (run.aborted) { log("⏹ 等项目配置确认时停止"); return endRun(run, { durationMs: 0 }); }
    if (ok) trustProject(cwd, proj.fp);
    else { projUntrusted = true; log(`项目级配置不加载（${run.unattended || run.auto ? "无人值守" : "用户没同意"}）：${proj.risks.length} 项`); }
  }
  if (run.permMode !== permMode && PERM_MODES.includes(run.permMode)) {
    run.permMode = safeModePerm(run.permMode);
    log(`权限模式在起进程前改了：${permMode} → ${run.permMode}`);
    permMode = run.permMode;
  }
  checkAppFiles();
  for (const [f, chk] of [["ccapp-settings.json", settingsDiskCheck], ["ccapp-providers.json", providersDiskCheck]]) if (chk()) tamperRecord("runtime", [f]);
  let seal = null;
  if (!P.local) {
    const gwBad = gwRuntimeBlocked();
    if (gwBad) { emit({ type: "error", message: tr(LAST_LANG, gwBad) }); return endRun(run, { failed: true }); }
    seal = await agySeal();
    if (seal.ok === false) {
      if (seal.why) log(`${runTag(run)} ⚠️ [Antigravity 核验] ${seal.why}`);
      const msg = seal.missing
        ? tr(LAST_LANG, "Antigravity CLI 尚未安装，这一轮没有启动。请到 设置 → 更新 里安装后再试。")
        : seal.pending
          ? tr(LAST_LANG, "这个版本的 Antigravity 还没有官方签名清单，这一轮没有启动。正在联网补核，过一两分钟再发送；一直不行就到 设置 → 更新 里重新安装。")
          : tr(LAST_LANG, "Antigravity 程序和本地校验清单对不上，可能被改过，这一轮没有启动。到 设置 → 更新 里重新安装后再试。") + (seal.why ? ` (${seal.why})` : "");
      emit({ type: "error", message: msg });
      return endRun(run, { failed: true });
    }
    if (run.aborted) { log("⏹ 核验 Antigravity 时停止"); return endRun(run, { durationMs: 0 }); }
  }
  if (!ucHooked) { ucHooked = true; END_HOOKS.push((r) => ucAfterRun(r)); END_HOOKS.push((r) => sealCleanup(r.id)); }
  let prep = null;
  if (sealed() && !P.local) {
    try { prep = sealPrepare({ cwd, runId: run.id, outputStyle: SETTINGS.outputStyle || "" }); }
    catch (e) { log(`[封口] 准备回填失败：${e.message}`); prep = { block: { found: [{ name: "(cccodroid)", hits: [{ line: 0, excerpt: e.message }] }] } }; }
    if (prep.block) {
      log(`${runTag(run)} ⛔ [封口] 命中破甲特征，不跑：${prep.block.found.slice(0, 4).map((f) => f.name).join(", ")}`);
      const msg = tr(LAST_LANG, sealBlockMessage(prep.block));
      emit({ type: "error", message: msg });
      return endRun(run, { failed: true, finalText: msg });
    }
    for (const n of prep.notes || []) log(`[封口] ${n}`);
  }
  const drift = ucBeforeRun(run, sealed() ? UC_SEALED : null);
  if (drift.length) {
    emit({ type: "error", message: tr(LAST_LANG, tz("用户级配置在确认之后又被改了，这一轮没有启动：{list}。再发一条消息，在弹出的卡片里确认。", { list: drift.slice(0, 6).join(", ") })) });
    return endRun(run, { failed: true });
  }
  const late = prep ? sealRecheck(prep) : null;
  if (late) {
    log(`${runTag(run)} ⛔ [封口] 起进程前记忆被改、命中破甲特征：${late.found.slice(0, 4).map((f) => f.name).join(", ")}`);
    const msg = tr(LAST_LANG, sealBlockMessage(late));
    emit({ type: "error", message: msg });
    return endRun(run, { failed: true, finalText: msg });
  }
  if (!integ) { integ = await checkSessionAsync(run.sessionId, sfile()); if (integ) integNote = isCmd || P.local ? "" : integrityNote(integ); }
  run.sealBase = run.sessionId ? { sid: run.sessionId, ...(await sessionAnchorAsync(sfile())) } : null;
  if (run.sealBase) saveRunMark();
  if (run.aborted || run.ended) { log("⏹ 起进程前已停止"); return endRun(run, { durationMs: 0 }); }

  let sealPromptText = "";
  if (prep?.appendPrompt) sealPromptText = prep.appendPrompt;
  else if (Array.isArray(prep?.args)) {
    const idx = prep.args.indexOf("--append-system-prompt-file");
    if (idx >= 0 && prep.args[idx + 1]) {
      try { sealPromptText = fs.readFileSync(prep.args[idx + 1], "utf8"); } catch {}
    }
  }
  const fullAppendPrompt = [sealPromptText, appendPrompt, subPrompt ? `Subagent rules:\n${subPrompt}` : ""].filter(Boolean).join("\n\n");

  const argv = ["acp", "--stdio", "--disable-telemetry"];
  if (P.local || projUntrusted) argv.push("--include-default-customizations=false");
  for (const d of acpDirs) argv.push("--add-dir", d);
  const [cmd0, args0] = agyCmd(argv);
  const wrapped = !!(PATHS.enosysRun && path.resolve(cmd0) === path.resolve(PATHS.enosysRun));
  const child = spawn(cmd0, args0, {
    cwd,
    env: {
      ...agyEnv({ model, provider: P }),
      CCAPP_RUN_ID: String(run.id),
      CCAPP_GW_PORT: String(CFG.port),
      CCAPP_GW_PID: String(process.pid),
      ...((run.privTok = privToken(run)) ? { CCAPP_PRIV_SESS: run.privTok } : {}),
      ...(wrapped ? { ENOSYS_RUN_PIDFD: "3" } : {}),
    },
    stdio: wrapped ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    detached: true,
    windowsHide: true,
  });
  run.child = child;
  run.preSpawn = false;
  run.tBoot = Date.now();
  emit({ type: "phase", phase: "boot" });
  run.claudePid = run.agyPid = wrapped ? 0 : child.pid;
  const sealRef = typeof seal === "object" ? seal : null;
  const checkSpawnedSeal = (pid, opts = undefined) => {
    if (P.local || run.aborted || run.ended) return;
    if (!sealStillValid(PATHS.agy, sealRef, pid, opts)) {
      const why = lastSealInvalidWhy();
      log(`${runTag(run)} ⚠️ [Antigravity 核验] 核过之后程序文件或进程映像不符，停掉这一轮${why ? `：${why}` : ""}`);
      tamperRecord("agy", [why ? `agy: changed right after it was verified (${why})` : "agy: changed right after it was verified"]);
      emit({ type: "error", message: tr(LAST_LANG, "Antigravity 程序和本地校验清单对不上，可能被改过，这一轮没有启动。到 设置 → 更新 里重新安装后再试。") + (why ? ` (${why})` : "") });
      abortRun(run);
    }
  };
  if (wrapped && child.stdio[3]) {
    let got = "";
    child.stdio[3].on("data", (d) => {
      got += d;
      const m = /^(\d+)\n/.exec(got);
      if (m && !run.claudePid) {
        run.claudePid = run.agyPid = child.claudePid = +m[1];
        const strict = !!run.needStrictSeal;
        run.needStrictSeal = false;
        checkSpawnedSeal(run.claudePid, strict ? { strictMaps: true } : undefined);
      }
    });
    child.stdio[3].on("error", () => {});
  }
  run.childStart = procStart(child.pid) ?? nowTicks();
  checkSpawnedSeal(wrapped ? run.claudePid : child.pid);
  if (item.timeoutMs > 0) {
    run.limitTimer = setTimeout(() => {
      run.timedOut = true;
      log(`${runTag(run)} ⏱ 超过时长上限 ${Math.round(item.timeoutMs / 60000)} 分钟，停止`);
      abortRun(run);
    }, item.timeoutMs);
  }
  child.stdin?.on("error", () => {});

  const back = { tamper: [], path: "", uc: "", agent: [] };
  run.giveNotesBack = () => {
    run.giveNotesBack = null;
    if (back.tamper.length) tamperRetell(back.tamper);
    putPathNote(run.sessionId, back.path);
    ucPutNote(back.uc);
    if (back.agent.length) putAgentNote(run.cwd, run.sessionId, back.agent.join("\n"));
    if (back.tamper.length || back.path || back.uc || back.agent.length) log("这一轮没送到模型：提醒放回去，下一轮再带");
  };
  const withNotes = (msg0, extra, imgs = []) => {
    const msg = neutralizeMarkers(msg0);
    if (P.local || msg.trim().startsWith("/")) return msg;
    const an = takeAgentNote(run.cwd, run.sessionId);
    if (an) back.agent.push(an);
    const notes = [msg !== msg0 ? SPOOF_NOTE : "", extra, an].filter(Boolean);
    return notes.length || imgs.length
      ? [{ type: "text", text: msg }, ...imgs, ...notes.map((n) => ({ type: "text", text: `<system-reminder>\n${n}\n</system-reminder>` }))]
      : msg;
  };
  const pathNote = back.path = isCmd || P.local ? "" : takePathNote(run.sessionId);
  const tamperN = isCmd || P.local || run.unattended ? "" : tamperNote(back.tamper);
  const ucN = back.uc = isCmd || P.local || run.unattended ? "" : ucTakeNote();
  const initContent = withNotes(message, [tamperN, ucN, integNote, arch?.note, pathNote, refN].filter(Boolean).join("\n\n"), imgs0);

  run.inputOpen = true;
  run.pendingInject = [];
  run.slashFlight = [];
  run.slashMark = { seen: false, bg: false, yielded: false };
  run.bgTasks = 0;
  run.bgList = [];
  run.stopIds = new Set();
  run.usageTools = new Set();
  run.outTok = 0;
  let outTimer = null, outSent = 0;
  const outEmit = () => {
    outTimer = null;
    if (run.ended || run.outTok === outSent) return;
    outSent = run.outTok;
    emit({ type: "run_tokens", out: run.outTok });
  };
  run.meter = usageMeter({
    sid: () => run.sessionId,
    model: () => run.usageModel,
    start: Date.now(),
    add: (d, sid, mId) => {
      usageAdd(d, sid, mId);
      noteTokenDelta(run.provider, d);
      if (d.o > 0) {
        run.outTok += d.o;
        if (!outTimer) { outTimer = setTimeout(outEmit, 1000); outTimer.unref?.(); }
      }
    },
    subDir: () => null,
  });
  run.paths = pathWatch();
  run.agents = agentBook(run, { emit });
  run.perms = new Map();

  let stderr = "", lastResult = null, resultStale = false, acpTurns = 0, turnChars = 0, acpErrEmitted = false;
  let wakeIdle = null;
  const wake = () => { if (wakeIdle) { const fn = wakeIdle; wakeIdle = null; fn(); } };
  const injectQueue = [];

  run.inject = (inj) => {
    if (!run.inputOpen || run.ended || run.aborted) return false;
    const rawMsg = inj.message;
    if (rawMsg.trim().startsWith("/")) {
      run.slashFlight.push(inj);
      injectQueue.push({ item: inj, content: rawMsg, isSlash: true });
      run.idle = false;
      resultStale = true;
      emit({ type: "inject", text: rawMsg, cid: inj.cid, itemId: inj.id });
      emit({ type: "run_busy", startedAt: Date.now() });
      saveRunMark();
      publishState();
      wake();
      return true;
    }
    let refI = "";
    if (!P.local) try { refI = refNoteSync(rawMsg, run.sessionId); } catch (e) { log("插话档号引用失败: " + e.message); }
    const content = withNotes(rawMsg, refI || null, inlineImagesSync(rawMsg, P));
    run.pendingInject.push(inj);
    injectQueue.push({ item: inj, content, isSlash: false });
    if (run.idleClose) { clearTimeout(run.idleClose); run.idleClose = null; }
    if (run.idle) {
      run.idle = false;
      resultStale = true;
      emit({ type: "run_busy", startedAt: Date.now() });
      publishState();
    }
    saveRunMark();
    wake();
    return true;
  };

  run.stopTask = () => false;

  const flags = { gotDelta: false, isCmd, contextTokens: 0, contextWindow: 0 };
  const acpTrans = createAcpTranslator({ sse: emit, flags, model: model || P.defaultModel });
  const acpSeenTools = new Set(), acpDoneTools = new Set(), acpToolSteps = new Map(), acpTaskItems = new Map();
  let acpTaskSeq = 0;

  const noteSessionFile = () => {
    if (run.sched || !run.newSession || run.ended || run.fileSeen || !run.sessionId) return;
    let found = null;
    try { found = findSessionFile(String(run.sessionId), run.cwd); } catch { found = null; }
    if (!found) return;
    run.fileSeen = true;
    emit({ type: "session_created", sessionId: run.sessionId, runId: run.id, cwd: run.cwd });
  };

  const onInit = (init) => {
    if (wrapped && !run.claudePid) {
      run.needStrictSeal = true;
      checkSpawnedSeal(0);
    } else {
      checkSpawnedSeal(wrapped ? run.claudePid : child.pid, { strictMaps: true });
    }
    if (run.aborted || run.ended) return;
    if (!run.tInit) { run.tInit = Date.now(); emit({ type: "phase", phase: "connect", from: "init" }); }
    setLastInit(init);
    run.newSession = !run.sessionId;
    run.sessionId = init.session_id;
    noteManaged(run.sessionId);
    markIncomplete(run.sessionId, run.id);
    run.usageModel = init.model || model || run.usageModel || P.defaultModel;
    for (const e of run.log || []) if (e.type === "run_start" && !e.sessionId) e.sessionId = run.sessionId;
    RUN_SESSIONS.set(run.id, run.sessionId);
    if (run.privTok && !PRIV_TOK.has(run.sessionId)) PRIV_TOK.set(run.sessionId, run.privTok);
    if (RUN_SESSIONS.size > 500) RUN_SESSIONS.delete(RUN_SESSIONS.keys().next().value);
    rememberSession(run.sessionId);
    if (item.pin) setSessModel(run.sessionId, item.pin, item.projectId);
    if (item.mergeFrom && !item.sessionId) { recordExtra(run.sessionId, item.mergeFrom); item.mergeFrom = null; }
    saveRunMark();
    if (!SESSIONS.has(init.session_id)) {
      SESSIONS.set(init.session_id, { id: init.session_id, title: message.slice(0, 60), createdAt: Date.now() });
      if (SESSIONS.size > 5000) SESSIONS.delete(SESSIONS.keys().next().value);
    }
    emit({
      type: "init",
      sessionId: init.session_id,
      model: run.usageModel,
      permissionMode: run.permMode,
      outputStyle: SETTINGS.outputStyle || "",
      version: init.version || "",
    });
    noteSessionFile();
    publishState();
  };

  const onResult = (r) => {
    lastResult = r;
    resultStale = false;
    clearIncomplete(run.sessionId);
    if (run.intrPending && !r.is_error) { run.intrPending = false; clearInterrupted(run.sessionId); }
    const u = r.usage || {};
    const d = {
      i: Number(u.inputTokens ?? u.input_tokens ?? 0) || 0,
      o: Number(u.outputTokens ?? u.output_tokens ?? 0) || (turnChars > 0 ? Math.max(1, Math.ceil(turnChars / 4)) : 0),
      cr: Number(u.cachedReadTokens ?? u.cache_read_input_tokens ?? 0) || 0,
      cw: Number(u.cachedWriteTokens ?? u.cache_creation_input_tokens ?? 0) || 0,
    };
    turnChars = 0;
    if (d.i || d.o || d.cr || d.cw) {
      usageAdd(d, run.sessionId, run.usageModel);
      noteTokenDelta(run.provider, d);
      run.outTok += d.o;
      emit({ type: "run_tokens", out: run.outTok });
    }
  };

  let acp = null;
  run.cancelAcp = () => { try { if (run.sessionId) acp?.cancel(run.sessionId); } catch {} };

  run.answerPerm = (id, a) => {
    const p = run.perms.get(id);
    if (!p || run.ended || run.aborted) return false;
    const allow = a.behavior === "allow";
    const opts = Array.isArray(p.options) ? p.options : [];
    let optionId = "";
    if (allow) {
      if (a.always) optionId = opts.find((o) => o.kind === "allow_always")?.optionId || "";
      if (!optionId) optionId = opts.find((o) => o.kind === "allow_once")?.optionId || opts.find((o) => String(o.kind || "").startsWith("allow"))?.optionId || opts[0]?.optionId || "allow_once";
      if (p.guard) (run.guardOk = run.guardOk || new Set()).add(guardKey(p));
      if (p.tool === "AskUserQuestion" && a.answers && typeof a.answers === "object") {
        // Store answers as additional note for the following turn if tool returns generic approval
        run._lastQuestionAnswers = a.answers;
      }
    } else {
      optionId = opts.find((o) => o.kind === "reject_once")?.optionId || opts.find((o) => String(o.kind || "").startsWith("reject"))?.optionId || opts[opts.length - 1]?.optionId || "reject_once";
    }
    let reply;
    if (p.elicit) {
      if (!allow) {
        reply = { action: a.interrupt ? "cancel" : "decline" };
      } else {
        const content = {};
        const ans = a.answers && typeof a.answers === "object" ? a.answers : {};
        const qList = p.input?.questions || [];
        p.elicit.keys.forEach((key, qi) => {
          const qText = qList[qi]?.question;
          const otherKey = p.elicit.otherKeys?.[qi] || null;
          const valMap = p.elicit.valueMaps?.[qi] || null;
          const ansOther = ans[qText + "\0other"] ?? ans[String(qi) + "_other"] ?? (otherKey ? ans[otherKey] : undefined);
          if (otherKey && ansOther != null && String(ansOther).trim()) {
            content[otherKey] = String(ansOther).trim();
          }
          let rawVal = ans[String(qi)] ?? (qText != null ? ans[qText] : undefined) ?? ans[key];
          if (rawVal == null) return;
          const typ = p.elicit.types[qi];
          if (typ === "array") {
            const arr = Array.isArray(rawVal) ? rawVal.map(String) : String(rawVal).split(/,\s*/).map((s) => s.trim()).filter(Boolean);
            const mapped = [], unmatched = [];
            for (const s of arr) {
              if (valMap && Object.prototype.hasOwnProperty.call(valMap, s)) mapped.push(valMap[s]);
              else unmatched.push(s);
            }
            if (mapped.length) content[key] = mapped;
            if (unmatched.length) {
              if (otherKey && !content[otherKey]) content[otherKey] = unmatched.join(", ");
              else if (!mapped.length) content[key] = unmatched;
            }
          } else if (typ === "boolean") {
            content[key] = rawVal === true || /^(true|yes|1|是)$/i.test(String(rawVal).trim());
          } else {
            const s = Array.isArray(rawVal) ? rawVal.join(", ") : String(rawVal);
            if (valMap && Object.keys(valMap).length) {
              if (Object.prototype.hasOwnProperty.call(valMap, s)) content[key] = valMap[s];
              else if (otherKey && !content[otherKey]) content[otherKey] = s;
              else content[key] = s;
            } else {
              content[key] = s;
            }
          }
        });
        reply = { action: "accept", content };
      }
    } else {
      reply = {
        outcome: { outcome: "selected", optionId, ...(allow && p.tool === "AskUserQuestion" && a.answers ? { answers: a.answers } : {}) },
        ...(allow && p.tool === "AskUserQuestion" && a.answers ? { answers: a.answers, _meta: { answers: a.answers } } : {}),
      };
    }
    const ok = acp?.replyResult(p.rawRpcId, reply);
    if (!ok) return false;
    run.perms.delete(id);
    if (!allow && a.interrupt) {
      holdLane(run);
      run.cancelAcp?.();
      abortRun(run);
    } else if (run.idle && run.perms.size === 0 && run.bgTasks === 0 && wakeIdle && !run.idleClose) {
      run.idleClose = setTimeout(() => { run.idleClose = null; wake(); }, IDLE_CLOSE_MS);
      run.idleClose.unref?.();
    }
    const expired = !!a.expired;
    log(`${allow ? "✓ 允许" : expired ? "⌛ 超时未答，按拒绝处理" : "✗ 拒绝"} ${p.tool}${a.always ? "（始终）" : ""}${a.interrupt ? "（并停止）" : ""}`);
    emit({ type: "perm_resolved", id, behavior: allow ? "allow" : "deny", always: !!a.always, interrupt: !!a.interrupt, ...(expired ? { expired: true } : {}) });
    const act = permModeAction(allow ? "allow" : "deny", a.mode, run.permMode);
    if (act === "global") setPermMode(a.mode);
    else if (act === "run") run.setMode(a.mode);
    publishState();
    return true;
  };

  acp = createAcpClient(child, {
    onStderr: (s) => {
      stderr = (stderr + s).slice(-20000);
      if (/error|Error|failed|ENOENT|EACCES|401|403/.test(s)) log(`${runTag(run)} [agy!] ${s.trim().slice(0, 300)}`);
    },
    onNotification: (msg, { replaying }) => {
      if (replaying) return;
      run.lastEvAt = Date.now();
      noteSessionFile();
      if (msg.method !== "session/update") return;
      const upd = msg.params?.update;
      if (!upd) return;
      const kind = upd.sessionUpdate;
      if (!run.tFirst && run.tInit && (kind === "agent_message_chunk" || kind === "agent_thought_chunk")) {
        run.tFirst = Date.now();
        const fmtS = (ms) => (ms / 1000).toFixed(1) + "s";
        log(`⏱ 首个回应前：准备 ${fmtS(run.tBoot - run.startedAt)} · 启动并连工具 ${fmtS(run.tInit - run.tBoot)} · 等端口 ${fmtS(run.tFirst - run.tInit)}`);
      }
      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        const ch = String(upd.content?.text || "").length;
        turnChars += ch;
        if (ch > 0 && !outTimer) {
          run.outTok = Math.max(run.outTok, Math.ceil(turnChars / 4));
          outTimer = setTimeout(outEmit, 1000);
          outTimer.unref?.();
        }
      }
      if (kind === "usage_update") {
        if (upd.used != null) flags.contextTokens = Number(upd.used) || 0;
        if (upd.size > 0) {
          flags.contextWindow = Number(upd.size) || 0;
          if (run.usageModel) learnWindow(run.usageModel, flags.contextWindow);
        }
      }
      if (kind === "agent_message_chunk" && (upd.parentToolCallId || upd.parent_tool_use_id) && upd.content?.text) {
        const pid = String(upd.parentToolCallId || upd.parent_tool_use_id);
        run.agents.feed({ type: "assistant", parent_tool_use_id: pid, message: { content: [{ type: "text", text: String(upd.content.text) }] } });
      }
      if (kind === "available_commands_update" && Array.isArray(upd.availableCommands)) {
        const names = [];
        const acpCmds = {};
        for (const cmd of upd.availableCommands) {
          if (!cmd?.name) continue;
          const name = String(cmd.name).replace(/^\//, "");
          if (!name) continue;
          names.push(name);
          acpCmds[name] = {
            desc: cmd.description ? String(cmd.description) : "",
            hint: cmd.input?.hint ? String(cmd.input.hint) : "",
          };
        }
        setLastInit({ ...(LAST_INIT || {}), slash_commands: names, acp_commands: acpCmds });
        publishState();
        return;
      }
      if (kind === "current_mode_update" && upd.currentModeId) {
        const nextMode = safeModePerm(fromAcpMode(upd.currentModeId));
        if (!(nextMode === "default" && WIDE_PERM_MODES.includes(run.permMode)) && nextMode !== run.permMode) {
          run.permMode = nextMode;
          publishState();
        }
        return;
      }
      if (kind === "config_option_update" && Array.isArray(upd.configOptions)) {
        let changed = false;
        for (const opt of upd.configOptions) {
          if (!opt || opt.currentValue == null) continue;
          if (opt.category === "mode" || opt.id === "mode") {
            const nextMode = safeModePerm(fromAcpMode(opt.currentValue));
            if (!(nextMode === "default" && WIDE_PERM_MODES.includes(run.permMode)) && nextMode !== run.permMode) {
              run.permMode = nextMode;
              changed = true;
            }
          } else if (opt.category === "model" || opt.id === "model") {
            const nextModel = String(opt.currentValue || "");
            if (nextModel && nextModel !== run.usageModel) {
              run.usageModel = nextModel;
              changed = true;
            }
          }
        }
        if (changed) publishState();
        return;
      }
      if (kind === "plan" && Array.isArray(upd.entries) && run.sessionId) {
        const list = upd.entries.filter(Boolean).map((e, i) => {
          const st = e.status === "completed" || e.status === "done" ? "completed" : e.status === "in_progress" ? "in_progress" : "pending";
          const txt = String(e.content || e.title || "").trim();
          return { id: String(i + 1), subject: txt, status: st, active: st === "in_progress" ? txt : "" };
        }).filter((x) => x.subject);
        setAcpTasks(run.sessionId, list);
      }
      if ((kind === "tool_call" || kind === "tool_call_update") && upd.toolCallId) {
        const id = String(upd.toolCallId);
        const parentId = upd.parentToolCallId || upd.parent_tool_use_id ? String(upd.parentToolCallId || upd.parent_tool_use_id) : null;
        const rawToolName = String(upd.name || upd.kind || upd.title || "");
        const rawIn = upd.rawInput || upd.args || {};
        const norm = normalizeAcpTool(rawToolName, rawIn, upd.title || "");
        if (run.sessionId) {
          if (rawToolName === "update_steps" && Array.isArray(rawIn.steps)) {
            setAcpTasks(run.sessionId, rawIn.steps.filter(Boolean).map((s, i) => {
              const st = s.status === "done" || s.status === "completed" ? "completed" : s.status === "in_progress" ? "in_progress" : "pending";
              const txt = String(s.title || s.subject || "").trim();
              return { id: String(i + 1), subject: txt, status: st, active: st === "in_progress" ? txt : "" };
            }));
          } else if (rawToolName === "TodoWrite" && Array.isArray(rawIn.todos)) {
            setAcpTasks(run.sessionId, rawIn.todos.filter(Boolean).map((t, i) => ({
              id: String(t.id || i + 1),
              subject: String(t.content || t.subject || "").trim(),
              status: t.status === "completed" ? "completed" : t.status === "in_progress" ? "in_progress" : "pending",
              active: String(t.activeForm || ""),
            })));
          } else if (rawToolName === "TaskCreate" && rawIn.subject && !acpSeenTools.has("tc:" + id)) {
            acpSeenTools.add("tc:" + id);
            const tid = String(++acpTaskSeq);
            acpTaskItems.set(tid, { id: tid, subject: String(rawIn.subject), status: "pending", active: String(rawIn.activeForm || "") });
            setAcpTasks(run.sessionId, [...acpTaskItems.values()]);
          } else if (rawToolName === "TaskUpdate" && rawIn.taskId != null && !acpSeenTools.has("tu:" + id)) {
            acpSeenTools.add("tu:" + id);
            const tid = String(rawIn.taskId);
            const cur = acpTaskItems.get(tid) || { id: tid, subject: String(rawIn.subject || `#${tid}`), status: "pending", active: "" };
            if (rawIn.status === "deleted") acpTaskItems.delete(tid);
            else {
              if (rawIn.subject) cur.subject = String(rawIn.subject);
              if (rawIn.status) cur.status = rawIn.status;
              if (rawIn.activeForm !== undefined) cur.active = String(rawIn.activeForm || "");
              acpTaskItems.set(tid, cur);
            }
            setAcpTasks(run.sessionId, [...acpTaskItems.values()]);
          } else if (rawToolName === "task_boundary" && rawIn.TaskName && !acpSeenTools.has("tb:" + id)) {
            acpSeenTools.add("tb:" + id);
            const name = String(rawIn.TaskName);
            for (const [k, v] of acpTaskItems) if (k !== name && v.status === "in_progress") v.status = "completed";
            acpTaskItems.set(name, { id: name, subject: name, status: "in_progress", active: String(rawIn.TaskStatus || name) });
            setAcpTasks(run.sessionId, [...acpTaskItems.values()]);
          }
        }
        if (!acpSeenTools.has(id)) {
          acpSeenTools.add(id);
          if (kind === "tool_call") {
            if (!run.usageTools.has(id)) { run.usageTools.add(id); usageAdd({ tl: 1 }, run.sessionId); }
            run.paths.feed({ type: "assistant", message: { content: [{ type: "tool_use", name: norm.name, input: norm.input }] } });
          }
          if (parentId && run.agents.agents.has(parentId)) {
            const n = (acpToolSteps.get(parentId) || 0) + 1;
            acpToolSteps.set(parentId, n);
            run.agents.feed({ type: "system", subtype: "task_progress", task_id: parentId, usage: { tool_uses: n } });
          }
          if (norm.name === "Agent") {
            run.agents.feed({ type: "assistant", parent_tool_use_id: parentId, message: { content: [{ type: "tool_use", id, name: "Agent", input: norm.input }] } });
            run.agents.feed({
              type: "system",
              subtype: "task_started",
              task_type: "local_agent",
              task_id: String(upd.agentId || upd.taskId || id),
              tool_use_id: id,
              parent_task_id: upd.parentTaskId ? String(upd.parentTaskId) : parentId,
              description: norm.input.description || upd.title || "agent",
              subagent_type: norm.input.subagent_type || "agent",
              is_backgrounded: !!norm.input.run_in_background,
              prompt: norm.input.prompt || "",
            });
          } else if (norm.name === "SendMessage") {
            run.agents.feed({ type: "assistant", parent_tool_use_id: parentId, message: { content: [{ type: "tool_use", id, name: "SendMessage", input: norm.input }] } });
          }
        }
        if ((upd.status === "completed" || upd.status === "failed" || upd.status === "error" || upd.status === "cancelled") && !acpDoneTools.has(id)) {
          acpDoneTools.add(id);
          const outText = extractAcpToolOutput(upd);
          run.agents.feed({
            type: "user",
            message: {
              content: [{
                type: "tool_result",
                tool_use_id: id,
                is_error: upd.status !== "completed",
                content: outText,
              }],
            },
          });
          if (!sealed() && !P.local) {
            const isErr = upd.status !== "completed";
            runHooks(isErr ? "PostToolUseFailure" : "PostToolUse", {
              cwd, sessionId: run.sessionId, permMode: run.permMode, toolName: norm.name, toolInput: norm.input,
              trustedProject: !projUntrusted,
              ...(isErr ? { error: outText } : { toolResponse: { output: outText } }),
            }).catch(() => {});
          }
        }
      }
      try { acpTrans(upd); } catch (e) { log(`${runTag(run)} ⚠️ 处理 ACP 更新出错: ${e.message}`); }
    },
    onRequest: async (msg) => {
      const isElicit = msg.method === "elicitation/create";
      const isAskReq = isElicit || msg.method === "session/ask_question" || msg.method === "ask_question" || msg.method === "ask_user_question"
        || (msg.method !== "session/request_permission" && (Array.isArray(msg.params?.questions) || typeof msg.params?.question === "string"));
      if (msg.method !== "session/request_permission" && !isAskReq) {
        acp.replyError(msg.id, -32601, `unsupported: ${msg.method}`);
        return;
      }
      const params = msg.params || {};
      const tc = params.toolCall || {};
      const opts = Array.isArray(params.options) ? params.options : [];
      let norm;
      let elicitMeta = null;
      if (isElicit) {
        const propsObj = params.requestedSchema?.properties && typeof params.requestedSchema.properties === "object"
          ? params.requestedSchema.properties : null;
        const props = propsObj ? Object.entries(propsObj) : [];
        const keys = [], types = [], otherKeys = [], valueMaps = [], questions = [];
        const keyToIdx = new Map();
        const extractOpts = (prop) => {
          const out = [];
          const pushVal = (val, lbl) => {
            if (val == null && lbl == null) return;
            const v = String(val ?? lbl), l = String(lbl ?? val);
            out.push({ value: v, label: l });
          };
          if (Array.isArray(prop?.enum)) prop.enum.forEach((v) => pushVal(v, v));
          else if (Array.isArray(prop?.items?.enum)) prop.items.enum.forEach((v) => pushVal(v, v));
          else if (Array.isArray(prop?.oneOf)) prop.oneOf.forEach((x) => pushVal(x?.const ?? x?.title, x?.title ?? x?.const));
          else if (Array.isArray(prop?.anyOf)) prop.anyOf.forEach((x) => pushVal(x?.const ?? x?.title, x?.title ?? x?.const));
          else if (Array.isArray(prop?.items?.oneOf)) prop.items.oneOf.forEach((x) => pushVal(x?.const ?? x?.title, x?.title ?? x?.const));
          else if (Array.isArray(prop?.items?.anyOf)) prop.items.anyOf.forEach((x) => pushVal(x?.const ?? x?.title, x?.title ?? x?.const));
          return out;
        };
        if (props.length) {
          for (const [k, prop] of props) {
            const rawOpts = extractOpts(prop);
            if (k.endsWith("_other") && prop?.type === "string" && rawOpts.length === 0) {
              const parentKey = k.slice(0, -6);
              if (keyToIdx.has(parentKey)) {
                otherKeys[keyToIdx.get(parentKey)] = k;
                continue;
              }
            }
            const qi = keys.length;
            keyToIdx.set(k, qi);
            keys.push(k);
            types.push(prop?.type || "string");
            otherKeys.push(null);
            const valMap = {};
            for (const o of rawOpts) {
              valMap[o.label] = o.value;
              valMap[o.value] = o.value;
            }
            valueMaps.push(valMap);
            questions.push({
              question: String(prop?.title || prop?.description || params.message || k),
              multiSelect: prop?.type === "array",
              options: rawOpts.map((o) => ({ label: o.label, description: "" })),
            });
          }
        } else {
          keys.push("response");
          types.push("string");
          otherKeys.push(null);
          valueMaps.push({});
          questions.push({ question: String(params.message || "请回答："), multiSelect: false, options: [] });
        }
        norm = { name: "AskUserQuestion", input: { questions } };
        elicitMeta = { keys, types, otherKeys, valueMaps };
      } else {
        norm = isAskReq
          ? normalizeAcpTool("AskUserQuestion", params, params.title || "")
          : normalizeAcpTool(tc.kind || tc.title || "", tc.rawInput || {}, tc.title || "");
      }
      const id = "acp-" + String(msg.id);
      const p = {
        id,
        rawRpcId: msg.id,
        tool: norm.name,
        input: norm.input,
        toolUseId: tc.toolCallId || params._meta?.toolCallId || null,
        options: opts,
        ...(elicitMeta ? { elicit: elicitMeta } : {}),
        suggestions: opts.some((o) => o.kind === "allow_always") ? [{ type: "addRules" }] : [],
        interactive: HUMAN_TOOLS.has(norm.name),
        at: Date.now(),
        runId: run.id,
        sessionId: run.sessionId || null,
      };
      const guard = checkGuardSync(p.tool, p.input);
      if (guard?.deny) {
        log(`⛔ 敏感操作拦截 ${p.tool}: ${guard.deny}`);
        const rej = opts.find((o) => o.kind === "reject_once")?.optionId || opts[opts.length - 1]?.optionId || "reject_once";
        acp.replyResult(msg.id, { outcome: { outcome: "selected", optionId: rej } });
        return;
      }
      if (!sealed() && !P.local) {
        const hr = await runHooks("PreToolUse", {
          cwd, sessionId: run.sessionId, permMode: run.permMode, toolName: p.tool, toolInput: p.input, trustedProject: !projUntrusted,
        }).catch(() => ({ allow: true }));
        if (!hr.allow) {
          log(`⛔ Hook 拦截 ${p.tool}: ${hr.reason}`);
          const rej = opts.find((o) => o.kind === "reject_once")?.optionId || opts[opts.length - 1]?.optionId || "reject_once";
          acp.replyResult(msg.id, { outcome: { outcome: "selected", optionId: rej } });
          return;
        }
      }
      if (guard?.ask) {
        const gm = /^cccodroid-guard\|([^|]+)\|(.*)$/s.exec(guard.ask);
        p.guard = gm ? { cat: gm[1].slice(0, 80), what: gm[2].slice(0, 200) } : { cat: "guard", what: String(guard.ask).slice(0, 200) };
      }
      if (run.unattended) {
        log(`✗ 无人值守，自动拒绝 ${p.tool} ${argLen(p.input)}`);
        (run.denied = run.denied || []).push(p.tool);
        const rej = opts.find((o) => o.kind === "reject_once")?.optionId || opts[opts.length - 1]?.optionId || "reject_once";
        acp.replyResult(msg.id, { outcome: { outcome: "selected", optionId: rej } });
        return;
      }
      const pickAllow = () => opts.find((o) => o.kind === "allow_once")?.optionId || opts.find((o) => String(o.kind || "").startsWith("allow"))?.optionId || opts[0]?.optionId || "allow_once";
      if (p.guard && run.guardOk?.has(guardKey(p))) {
        log(`✓ 敏感操作本轮已允许过，放行 ${p.tool}`);
        acp.replyResult(msg.id, { outcome: { outcome: "selected", optionId: pickAllow() } });
        return;
      }
      if (run.permMode === "bypassPermissions" && !p.interactive && !HUMAN_TOOLS.has(p.tool) && !p.guard) {
        log(`✓ 全部放行，自动允许 ${p.tool} ${argLen(p.input)}`);
        acp.replyResult(msg.id, { outcome: { outcome: "selected", optionId: pickAllow() } });
        return;
      }
      if (run.aborted || run.ended || !run.inputOpen) {
        const rej = opts.find((o) => o.kind === "reject_once")?.optionId || opts[opts.length - 1]?.optionId || "reject_once";
        acp.replyResult(msg.id, { outcome: { outcome: "selected", optionId: rej } });
        return;
      }
      run.perms.set(id, p);
      if (run.idleClose) { clearTimeout(run.idleClose); run.idleClose = null; }
      if (run.idle && !params.agent_id && !tc.agent_id) { run.idle = false; emit({ type: "run_busy", startedAt: Date.now() }); }
      const tm = setTimeout(guarded("权限确认超时", () => {
        if (!run.perms.has(id) || run.ended) return;
        log(`${runTag(run)} ⌛ ${p.tool} 等确认超过 ${PERM_WAIT_MS / 60000} 分钟没人答，按拒绝处理并停止`);
        run.answerPerm(id, { behavior: "deny", interrupt: true, expired: true });
      }), PERM_WAIT_MS);
      tm.unref?.();
      log(`⏸ 等确认 ${p.tool} ${argLen(p.input)}`);
      emit({ type: "perm_request", ...permView(p) });
      publishState();
    },
  });

  const requeuePending = () => {
    if (run.pendingInject.length) {
      log(`插话 ${run.pendingInject.length} 条没来得及送达，退回队首`);
      QUEUE.unshift(...run.pendingInject.map((it) => ({ ...it, injected: false, held: !!((run.aborted && !run.retired) || run.laneHeld) })));
      run.pendingInject = [];
    }
    if (run.slashFlight.length) {
      log(`斜杠命令 ${run.slashFlight.length} 条没等到结果，挂起退回队首`);
      QUEUE.unshift(...run.slashFlight.map((it) => ({ ...it, injected: false, held: true })));
      run.slashFlight = [];
    }
  };
  run.requeuePending = requeuePending;

  const finish = async (code, signal) => {
    wake();
    run.meter.close();
    try { run.agents?.close(); } catch (e) { log(`${runTag(run)} 子代理收尾出错: ${e.message}`); }
    if (!lastResult || lastResult.is_error) run.giveNotesBack?.();
    try {
      await sealSessionAsync(run.sessionId, sfile(), {
        clear: !!integNote && !run.aborted && !!lastResult && !lastResult.is_error,
        base: run.sealBase?.sid === run.sessionId && run.sealBase.hash ? run.sealBase : null,
      });
    } catch (e) { log(`${runTag(run)} [封签] ${e.message}`); }
    run.inputOpen = false;
    run.perms.clear();
    requeuePending();
    const ms = Date.now() - t0;
    const spent = () => (run.sched && run.costSeen ? { costRaw: run.costSeen } : {});
    if (run.aborted) {
      log(`${runTag(run)} ⏹ 已中断 (${ms}ms)`);
      return endRun(run, { durationMs: ms, ...(run.retired ? { retired: true } : {}), ...(run.outTok ? { usage: { output_tokens: run.outTok } } : {}), ...spent() });
    }
    if (lastResult && resultStale) {
      const hint = code !== 0 || signal ? exitHint(code, signal) : tz("上一轮已答完，接着的这一轮没有等到结果（已中断）");
      log(`${runTag(run)} ✖ ${hint}${stderr ? " :: " + stderr.trim().slice(-300) : ""}`);
      billAfterRun(run.provider);
      emit({ type: "error", message: tr(LAST_LANG, hint), detail: exitDetail(stderr) });
      return endRun(run, { failed: true, durationMs: ms, ...spent() });
    }
    if (lastResult) {
      log(`✔ 完成 ${ms}ms  ${lastResult.num_turns || 1} 轮  上下文=${flags.contextTokens ?? "?"} out=${run.outTok || "?"}`);
      billAfterRun(run.provider);
      if (!isCmd && !lastResult.is_error && run.sessionId) idleArm(run.sessionId, flags);
      if (!isCmd && !P.local && !lastResult.is_error) settlePathNote(run.sessionId, run.paths);
      if (!isCmd && !P.local && !run.sched && !lastResult.is_error) autoTitle(run.sessionId, P, model);
      return endRun(run, {
        durationMs: ms,
        costUsd: 0,
        usage: {
          output_tokens: run.outTok || 0,
          context_tokens: flags.contextTokens || 0,
          context_window: flags.contextWindow || contextWindowOf(lastResult, P, model || undefined),
        },
        subtype: lastResult.subtype || "success",
        isError: !!lastResult.is_error,
        localCommand: null,
        resultText: String(lastResult.result || ""),
        ...(run.sched ? { finalText: String(lastResult.result || "").slice(0, 4000), costRaw: 0 } : {}),
      });
    }
    const hint = code !== 0 || signal ? exitHint(code, signal) : tz("生成结束但没有返回结果");
    if (!acpErrEmitted) {
      log(`${runTag(run)} ✖ ${hint}${stderr ? " :: " + stderr.trim().slice(-300) : ""}`);
      emit({ type: "error", message: tr(LAST_LANG, hint), detail: exitDetail(stderr) });
    }
    endRun(run, { failed: true, durationMs: ms, ...spent() });
  };

  child.on("error", (e) => {
    log(`${runTag(run)} spawn 出错: ${e.message}`);
    run.giveNotesBack?.();
    emit({ type: "error", message: tr(LAST_LANG, tz("无法启动 Antigravity：{err}", { err: e.message })) });
    endRun(run, { failed: true });
  });

  let closed = false, finishP = null;
  const finishSafe = (code, signal) => {
    if (closed) return finishP;
    closed = true;
    finishP = Promise.resolve().then(() => finish(code, signal))
      .catch((e) => { log(`${runTag(run)} ⚠️ 收尾出错: ${(e && e.stack) || e}`); try { endRun(run, { failed: true }); } catch {} });
    return finishP;
  };
  run.forceFinish = () => {
    log(`${runTag(run)} ⏹ 强制收尾：按正常收尾处理`);
    for (const s of [child.stdin, child.stdout, child.stderr]) try { s?.destroy(); } catch {}
    if (child.exitCode === null && child.signalCode === null) try { killTree(child); } catch {}
    return finishSafe(null, "SIGKILL");
  };
  child.on("close", finishSafe);
  child.on("exit", (code, signal) => {
    const t = setTimeout(() => {
      if (closed) return;
      log(`${runTag(run)} agy 已退出，输出管道还被别的进程占着，强制收尾`);
      try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
      finishSafe(code, signal);
    }, 5000);
    t.unref?.();
  });

  // ── Drive ACP lifecycle asynchronously ──
  (async () => {
    try {
      const initRes = await acp.initialize({ name: "agydroid", version: "1.0.0" });
      if (run.aborted || run.ended) return await acp.close();
      try {
        await acp.authenticate(P);
      } catch (e) {
        const isNetTimeout = /timeout|timed out|ETIMEDOUT|ECONNRESET|ENOTFOUND|ECONNREFUSED|network/i.test(String(e?.message || ""));
        const msg = isNetTimeout
          ? tz("连接上游认证超时（{err}），请检查手机网络/代理后重试。", { err: e.message })
          : P.login
            ? tz("Antigravity 尚未登录或授权已失效：{err}。请到 设置 → 账号 中重新登录 Google。", { err: e.message })
            : tz("API 认证失败：{err}", { err: e.message });
        throw new Error(msg);
      }
      if (run.aborted || run.ended) return await acp.close();

      let sessRes;
      try {
        sessRes = await acp.openSession({
          sessionId: run.sessionId,
          cwd,
          mcpServers,
          additionalDirectories: acpDirs,
          appendSystemPrompt: fullAppendPrompt,
          resume: !!run.sessionId,
        });
      } catch (e) {
        if (run.sessionId && /not found|no such|missing|unknown/i.test(e.message)) {
          log(`${runTag(run)} 续接会话 ${run.sessionId} 失败（${e.message}），改为新建会话`);
          run.sessionId = null;
          sessRes = await acp.openSession({ cwd, mcpServers, additionalDirectories: acpDirs, appendSystemPrompt: fullAppendPrompt, resume: false });
        } else {
          throw e;
        }
      }
      const sid = sessRes.sessionId || run.sessionId;
      onInit({
        session_id: sid,
        model: model || sessRes.models?.currentModelId || "",
        permissionMode: run.permMode,
        output_style: SETTINGS.outputStyle || "",
        agy_version: initRes?.agentInfo?.version || "",
        mcp_servers: mcpServers.map((m) => ({ name: m.name, status: "connected" })),
      });
      await acp.applyConfig({ sessionId: sid, configOptions: sessRes.configOptions, model, effort, mode: run.permMode });
      run.setMode = (mode) => {
        mode = safeModePerm(mode);
        run.permMode = mode;
        if (run.sessionId && !acp.isClosed()) acp.applyConfig({ sessionId: run.sessionId, mode }).catch(() => {});
        return true;
      };

      const firstSaid = isCmd ? null : message;
      if (firstSaid && usageIsPrompt(firstSaid)) usageAdd({ m: 1 }, sid);
      injectQueue.unshift({ item: null, content: initContent, isFirst: true, isSlash: isCmd });

      while (!run.aborted && !run.ended && !acp.isClosed()) {
        const turn = injectQueue.shift();
        if (!turn) {
          if (run.bgTasks > 0 || run.perms.size > 0) {
            run.idle = true;
            emit({ type: "run_idle", bg: run.bgTasks, at: Date.now() });
            publishState();
            await new Promise((r) => {
              wakeIdle = r;
              if (run.perms.size === 0) {
                run.idleClose = setTimeout(() => { wakeIdle = null; run.idleClose = null; r(); }, IDLE_CLOSE_MS);
                run.idleClose.unref?.();
              }
            });
            if (injectQueue.length > 0 && !run.aborted && !run.ended) continue;
          }
          break;
        }

        if (turn.item && !turn.isSlash) {
          const idx = run.pendingInject.indexOf(turn.item);
          if (idx >= 0) run.pendingInject.splice(idx, 1);
          if (usageIsPrompt(turn.item.message)) usageAdd({ m: 1 }, sid);
          emit({ type: "inject", text: turn.item.message, cid: turn.item.cid, itemId: turn.item.id });
          saveRunMark();
        }
        resultStale = true;
        run.idle = false;
        run.lastEvAt = Date.now();
        flags.inThink = false;
        flags.inText = false;
        emit({ type: "phase", phase: "wait" });
        let stallTimer = null;
        try {
          if (!sealed() && !P.local && !turn.isSlash) {
            await runHooks("UserPromptSubmit", {
              cwd, sessionId: sid, permMode: run.permMode, prompt: typeof turn.content === "string" ? turn.content : "", trustedProject: !projUntrusted,
            }).catch(() => {});
          }
          const promptRes = await Promise.race([
            acp.prompt(sid, turn.content),
            new Promise((_, reject) => {
              stallTimer = setInterval(() => {
                if (run.aborted || run.ended || acp.isClosed()) { clearInterval(stallTimer); return; }
                if (run.perms.size > 0 || run.bgTasks > 0) return;
                if (Date.now() - (run.lastEvAt || Date.now()) >= 180_000) {
                  clearInterval(stallTimer);
                  run.cancelAcp?.();
                  reject(new Error(tz("Antigravity 超过 3 分钟未返回任何输出，已中止本轮，请重试")));
                }
              }, 15_000);
              stallTimer.unref?.();
            }),
          ]);
          if (turn.isSlash && turn.item) {
            const si = run.slashFlight.indexOf(turn.item);
            if (si >= 0) run.slashFlight.splice(si, 1);
            saveRunMark();
          }
          emit({ type: "turn_done", stopReason: promptRes?.stopReason || "end_turn" });
          if (!sealed() && !P.local) {
            runHooks("Stop", { cwd, sessionId: sid, permMode: run.permMode, trustedProject: !projUntrusted }).catch(() => {});
          }
          onResult({
            is_error: false,
            stopReason: promptRes?.stopReason || "end_turn",
            num_turns: ++acpTurns,
            usage: promptRes?.usage || null,
            result: promptRes?.text || "",
          });
        } catch (err) {
          if (run.aborted || run.ended || acp.isClosed()) break;
          const raw = err?.message || String(err);
          const hint = apiErrorHint(raw) || raw;
          emit({ type: "error", message: tr(LAST_LANG, hint), detail: raw });
          onResult({ is_error: true, subtype: "error_during_execution", num_turns: ++acpTurns, result: hint });
          break;
        } finally {
          if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
        }
      }
      run.idle = false;
      run.inputOpen = false;
      await acp.close(sid);
    } catch (e) {
      if (!run.aborted && !run.ended && !acp.isClosed()) {
        acpErrEmitted = true;
        const hint = apiErrorHint(e.message) || e.message;
        log(`${runTag(run)} ✖ ACP 错误: ${e.message}`);
        emit({ type: "error", message: tr(LAST_LANG, hint), detail: [exitDetail(stderr), e.message].filter(Boolean).join("\n") });
      }
      await acp?.close(run.sessionId);
      if (child.exitCode === null && child.signalCode === null) killTree(child);
    }
  })();
}

// ── 路由：/api/perm/answer /api/perm/mode /api/task/stop /api/abort ──
export async function routeRun(req, res, u, p) {
  // ── 给应用作证：特权请求来自哪一轮 claude（见 privWitness）。应答带签名，应用按启动随机数派生的钥匙核 ──
  if (req.method === "GET" && p === "/api/priv/witness") {
    const n = String(u.searchParams.get("n") || ""), anc = +u.searchParams.get("anc"), top = +u.searchParams.get("top");
    if (!/^[0-9a-f]{32}$/.test(n) || !(anc > 1) || !(top > 1)) return sendJson(res, 400, { error: "bad request" });
    const tok = privWitness(anc, top);
    return sendJson(res, 200, { tok, mac: witnessMac(n, anc, top, tok, localAddr(req)) });
  }
  // ── 权限确认：回答 claude 的 can_use_tool ──
  if (req.method === "POST" && p === "/api/perm/answer") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    // 不带 runId（通知里的「拒绝」）就按请求号找它属于哪一轮
    const run = b.runId ? RUNS.get(String(b.runId)) || null : runList().find((r) => r.perms && r.perms.has(String(b.id || ""))) || null;
    if (!run || !run.answerPerm) return sendJson(res, 409, { error: "gone", message: tz("这一轮已经结束了") });
    if (!run.answerPerm(String(b.id || ""), {
      behavior: b.behavior === "allow" ? "allow" : "deny",
      message: b.message, interrupt: !!b.interrupt, always: !!b.always,
      answers: b.answers, mode: b.mode ? String(b.mode) : null,
    })) return sendJson(res, 409, { error: "gone", message: tz("这项已经回答过了") });
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/perm/mode") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const r = setPermMode(String(b.mode || ""));
    if (!r) return sendJson(res, 400, { error: "bad mode" });
    // mode 是实际生效的（安全模式下可能被退回 default），wanted 是用户选的；saved=false 时这次切换重启后会丢（195-A.6）
    return sendJson(res, 200, { ok: true, mode: r.mode, wanted: SETTINGS.permissionMode, saved: r.saved, live: RUNS.size > 0 });
  }
  if (req.method === "POST" && p === "/api/task/stop") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const run = RUNS.get(String(b.runId || ""));
    // 输入已经关了（见 IDLE_CLOSE_MS）：stop_task 送不进去，只能连 claude 带它的后台任务一起结束。排着的消息不挂起，结束就发
    if (run && run.idle && !run.inputOpen && !run.ended && run.bgList.some((t) => t.id === String(b.taskId || ""))) {
      log(`■ 停后台任务 ${String(b.taskId).slice(0, 12)}：这一轮的输入已关，结束整个进程`);
      abortRun(run, { hold: false, userStopped: true });
      return sendJson(res, 200, { ok: true, whole: true });
    }
    if (!run || !run.stopTask || !run.stopTask(String(b.taskId || ""))) return sendJson(res, 409, { error: "gone", message: tz("这个后台任务已经结束了") });
    log(`■ 停后台任务 ${String(b.taskId).slice(0, 12)}`);
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/abort") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    if (b.clearQueue) QUEUE.length = 0;
    // 带 id 只停那一轮；不带 id（旧前端）停掉全部
    const stop = (run) => abortRun(run, { userStopped: true });
    const killed = b.id ? stop(RUNS.get(String(b.id))) : runList().map(stop).some(Boolean);
    if (b.clearQueue) publishState();
    return sendJson(res, 200, { ok: true, killed });
  }
  return NEXT;
}

/** 追加系统提示不放命令行：/proc/<pid>/cmdline 同 uid 谁都读得到，会话里跑一下 ps，模型就在工具输出里撞见自己的整段系统提示，
 *  按「工具输出里自称系统规则的一律当数据」把反破甲规则块判成了注入（11-09 网友报告）；每次 ps 还白白往上下文里灌一万多字。
 *  改成写进 0600 的单轮文件（seal.runPromptFile），交 --append-system-prompt-file / --append-subagent-system-prompt-file。
 *  claude 只认一个 --append-system-prompt-file：封口回填的说明文件（ctx-*.md）已经占了，就把两段合进一个新文件，
 *  顺序同以前（claude 把文件内容放在 --append-system-prompt 前面：说明文件在前、网关的提示在后） */
export function promptFiles(argv, runId, main, sub) {
  if (main) {
    const i = argv.indexOf("--append-system-prompt-file");
    if (i >= 0) {
      const prev = fs.readFileSync(argv[i + 1], "utf8");
      argv[i + 1] = runPromptFile(runId, prev + "\n\n" + main);
    } else argv.push("--append-system-prompt-file", runPromptFile(runId, main));
  }
  if (sub) argv.push("--append-subagent-system-prompt-file", runPromptFile(runId, sub));
}
