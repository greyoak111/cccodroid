import { bindFollowProject, bindRunSession, requeueUndelivered } from "./queue-lanes.mjs";
import { rememberPrivilege } from "./execution-plan.mjs";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { LAST_LANG, PATHS, log, tr, tz, permModeAction } from "./config.mjs";
import { billAfterRun, noteTokenDelta } from "./providers.mjs";
import { modelScope } from "./model-cache.mjs";
import { tasksCheck } from "./goal.mjs";
import { setLastInit } from "./caps.mjs";
import { notePublicSession, rememberSession } from "./runs.mjs";
import { clearIncomplete, markIncomplete } from "./incomplete.mjs";
import { abortRun, clearInterrupted, endRun, holdLane, idleArm, permView, publishState, runTag, saveRunMark, setPermMode } from "./queue.mjs";
import { usageAdd, usageIsPrompt, usageMeter } from "./usage.mjs";
import { contextWindowOf, translate, hookBlocked } from "./stream.mjs";
import { autoTitle } from "./autotitle.mjs";
import { agentBook, takeAgentNote, putAgentNote } from "./agents.mjs";
import { findSessionFile, sessionProjectMatchesCwd } from "./session-index.mjs";
import { setSessModel } from "./sessmodel.mjs";
import { noteManaged } from "./sessmanaged.mjs";
import { inlineImagesSync } from "./inlineimg.mjs";
import { pathWatch, putPathNote, settlePathNote, takePathNote } from "./pathnote.mjs";
import { lastSealInvalidWhy, sealStillValid } from "./claudeseal.mjs";
import { tamperNote, tamperRecord, tamperRetell } from "./tamper.mjs";
import { SPOOF_NOTE, neutralizeMarkers, sealSessionAsync } from "./integrity.mjs";
import { recordExtra } from "./lineage-store.mjs";
import { refNoteSync } from "./merge.mjs";
import { guarded } from "./crashguard.mjs";
import { ucPutNote, ucTakeNote } from "./userconf.mjs";
import { nowTicks, procStart } from "./leftover.mjs";
const PERM_WAIT_MS = Number(process.env.CCAPP_PERM_WAIT_MS) > 0 ? Number(process.env.CCAPP_PERM_WAIT_MS) : 30 * 60e3;
// 必须由人回答的工具：全部放行也照问（问题、计划审批）
// 敏感操作「这一轮已允许」的范围：读屏、点按、剪贴板这类设备操作一连串连着做，按类别记；
// 密钥、会自动执行的文件、破甲这些，批准一次只放行同一个工具对同一个目标，不能一把解锁同类所有文件（0.6.9 审计 199 11-07）
const guardKey = (p) => (/^device:/.test(p.guard.cat) ? p.guard.cat : `${p.tool}\0${p.guard.cat}\0${p.guard.what}`);
const HUMAN_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
// 空闲中后台任务自己跑完、claude 却一直没起新一轮：这么久没动静才关 stdin 收尾（我们发过 stop_task 的 6 秒）。环境变量只给测试用
const IDLE_CLOSE_MS = Number(process.env.CCAPP_IDLE_CLOSE_MS) || 120000;
// 工具确认进日志只记参数多长，不记原文：命令、路径、网址可能带着用户的业务内容，诊断包里不该有（审查 v0.5.20 08-001）
const argLen = (inp) => { const v = String(inp?.command || inp?.file_path || inp?.url || ""); return v ? `(${v.length} 字)` : ""; };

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
    return tz("Claude Code 被别的程序结束了（{why}），不是模型或接口的问题", { why: signal || code });
  return signal ? tz("生成中断（{sig}）", { sig: signal }) : tz("生成失败（退出码 {code}）", { code });
}
// 错误详情里不放 claude 的「[claude-code:unrecognized_model]」提示行：第三方型号名它都不认识，每次都有，
// 跟这次为什么失败无关，反而让人去怀疑模型（日志里照留）
// 保留的是最后一段 stderr，这里也取末尾：报错原因通常在最后（FIND-045）
const exitDetail = (stderr) => String(stderr || "").split("\n").filter((l) => !/^\[claude-code:unrecognized_model\]/.test(l.trim())).join("\n").trim().slice(-1200);

export function attachClaudeStream({ item, run, emit, route, P, model, cwd, message, isCmd, t0, arch, imgs0, sfile, integNote, refN, seal, wrapped, child }) {
  // 首字前分段（F6）：准备（起进程前那些等待）→ 启动并连工具（到 claude 的 init）→ 等端口（到第一条 message_start）
  run.tBoot = Date.now();
  emit({ type: "phase", phase: "boot" });
  run.claudePid = wrapped ? 0 : child.pid;
  const sealRef = typeof seal === "object" ? seal : null;
  const checkSpawnedSeal = (pid, opts = undefined) => {
    if (P.local || run.aborted || run.ended) return;
    if (!sealStillValid(PATHS.claude, sealRef, pid, opts)) {
      const why = lastSealInvalidWhy() || "unknown";
      log(`${runTag(run)} ⚠️ [Claude Code 核验] 核过之后程序文件或进程映像不符（${why}），停掉这一轮`);
      tamperRecord("claude", [`claude: changed right after it was verified (${why})`]);
      emit({ type: "error", message: tr(LAST_LANG, "Claude Code 程序和官方签名清单对不上，可能被改过，这一轮没有启动。到 设置 → 更新 里重新安装后再试。") });
      abortRun(run);
    }
  };
  if (wrapped && child.stdio[3]) {
    let got = "";
    child.stdio[3].on("data", (d) => {
      got += d;
      const m = /^(\d+)\n/.exec(got);
      if (m && !run.claudePid) {
        run.claudePid = child.claudePid = +m[1];
        const strict = !!run.needStrictSeal;
        run.needStrictSeal = false;
        checkSpawnedSeal(run.claudePid, strict ? { strictMaps: true } : undefined);
      }
    });
    child.stdio[3].on("error", () => {});
  }
  // 留下的进程冒充这一轮时比启动先后（见 leftover.mjs）。claude 不可转储时 /proc 里看不见它：拿一个刚起的进程的启动时刻代替（不会更晚于 claude）
  run.childStart = procStart(child.pid) ?? nowTicks();
  // 核过之后、真正执行之前程序被换掉了（含双跳 TOCTOU）：这一轮停掉（DeepSeek 复核建议 2）
  checkSpawnedSeal(wrapped ? run.claudePid : child.pid);
  if (item.timeoutMs > 0) run.limitTimer = setTimeout(() => { run.timedOut = true; log(`${runTag(run)} ⏱ 超过时长上限 ${Math.round(item.timeoutMs / 60000)} 分钟，停止`); abortRun(run, { keepQueue: true }); }, item.timeoutMs);
  child.stdin.on("error", () => {});
  const writeUser = (content) => child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
  // 该建档时，提醒作为本轮消息的第二段跟进去：读用户消息的地方只认第一段、或跳过 <…> 开头的段，历史 / 搜索 / 分叉比对都看不见它。斜杠命令不带（包成两段 claude 就不认它是命令了）
  // 子代理汇总也是这样跟着用户的消息进去（见 takeAgentNote），不单独叫醒主会话
  // 图片块（见 inlineimg.mjs）排在用户原话后面、提醒前面
  // 用户原话里冒充系统的标签（<system-reminder> 之类）先换成全角，只有网关自己加的提醒是真标签（见 integrity.mjs）
  // 取走的提醒先记着：这一轮没送到模型（没起来、出错、没答完）就放回去，下一轮再带（0.6.9 审计 200-S-10：以前取用即销毁）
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
    return notes.length || imgs.length ? [{ type: "text", text: msg }, ...imgs, ...notes.map((n) => ({ type: "text", text: `<system-reminder>\n${n}\n</system-reminder>` }))] : msg;
  };
  // 上一轮只写了文件名没写全路径：这一轮的消息带上提醒（见 pathnote.mjs）。命令那轮不带（带了也包不进去，提醒会白白丢掉）
  const pathNote = back.path = isCmd || P.local ? "" : takePathNote(run.sessionId);
  // 应用文件被改过、已还原（tamper.mjs）：告诉模型一次，别再去改回来
  // 这两条不分会话：没人看着的（定时任务）不取，留给用户下一次自己发的那轮
  const tamperN = isCmd || P.local || run.unattended ? "" : tamperNote(back.tamper);
  const ucN = back.uc = isCmd || P.local || run.unattended ? "" : ucTakeNote();
  const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.filter((x) => x && x.type === "text").map((x) => x.text).join("\n") : "").trim();
  const initContent = withNotes(message, [tamperN, ucN, integNote, arch?.note, pathNote, refN].filter(Boolean).join("\n\n"), imgs0);
  const initText = textOf(initContent);
  writeUser(initContent);
  run.inputOpen = true;
  run.initReplayed = false;    // 本轮首条用户消息是否已收到 claude 的 isReplay 回显
  let orphanTaskNotif = 0;     // 首条消息回显前见到的孤儿 <task-notification> 计数（--resume 遗留未完结后台任务）
  let turnSawMainOutput = false; // 本轮主会话是否已见过正文/流式输出（区分 0 轮孤儿通知 result）
  let bgDroppedMidTurn = false;  // 本轮进行中曾有后台任务自然清零：紧接着的 result 后留宽限等 <task-notification> 跟进轮次
  run.pendingInject = [];      // 已写进 stdin、还没被 claude 吃进去的插话
  run.slashFlight = [];        // 空闲时送进去的斜杠命令（见 run.inject）：等它的 result。只在空闲时送，同时最多一条
  run.slashMark = { seen: false, bg: false, yielded: false };   // 那条命令有没有动静（回显、压缩事件、<synthetic> 输出）、送进去后后台任务有没有变
  const WROTE = new WeakMap();  // 普通插话 → 写进 stdin 的文字（回显按它认，别按内容猜成斜杠命令的，复核 v067b-1）
  run.bgTasks = 0;             // claude 报的后台任务数（见 feed）
  run.bgList = [];             // 后台任务明细：{ id, type, desc, startedAt, lastActiveAt, progress }（shell / 子代理 / monitor / 工作流），界面列出来、可单独停
  const bgMeta = new Map();    // task_id → { startedAt, lastActiveAt, progress, toolId }
  const settledSubIds = new Set();
  let bgProgSyncAt = 0;
  let bgIds = [];              // 完整后台任务 id 列表（不受 bgList 30 条上限影响），用于区分是不是全部由 stop_task 停掉
  run.stopIds = new Set();     // 用户经 stop_task 主动请求停止的任务 id
  run.replays = 0;
  run.usageTools = new Set();   // 使用统计：本轮见过的工具调用（流式会重复报同一个）
  let subDir = null;
  // 本轮输出了多少 token（主会话 + 子代理，按请求去重，口径同使用统计）：边跑边推给底栏，收尾也报这个数。
  // 一秒最多推一次，推的事件进本轮记录，切走再切回来补发时也接得上
  run.outTok = 0;
  let outTimer = null, outSent = 0;
  const outEmit = () => {
    outTimer = null;
    if (run.ended || run.outTok === outSent) return;
    outSent = run.outTok;
    emit({ type: "run_tokens", out: run.outTok });
  };
  run.meter = usageMeter({ sid: () => run.sessionId, model: () => run.usageModel, start: Date.now(),   // token 边跑边记（见 usage.mjs）
    add: (d, sid, model) => {
      usageAdd(d, sid, model);   // 使用统计关着时它自己不记，这里的累计照算
      noteTokenDelta(run.provider, d);   // 接口账本也按这个记：含子代理、中断的那轮、按实际发生的小时（195-O.1/O.3/O.4）
      if (d.o > 0) { run.outTok += d.o; if (!outTimer) { outTimer = setTimeout(outEmit, 1000); outTimer.unref?.(); } }
    },
    subDir: () => subDir || (subDir = sfile()?.replace(/\.jsonl$/, "/subagents") || null) });
  run.paths = pathWatch();      // 本轮写过的文件、回复里有没有写全路径（收尾时核对，见 pathnote.mjs）
  run.inject = (item) => {
    if (!run.inputOpen || run.ended || run.aborted) return false;
    if (item.message.trim().startsWith("/")) {
      // 斜杠命令（只在这一轮答完、只剩后台任务时进来，见 queue.mjs 的 tryInject）。claude 回显不统一（11-05 实测）：
      // /compact 回显「<local-command-stdout>…」，/cost /context 不回显，不认识的命令原样回显 —— 不能像普通插话那样靠回显算送达。
      // 所以写进去就当场画出来、算新的一轮；回显来了吞掉，它的 result 出来就算办完
      try { writeUser(item.message); } catch { return false; }
      run.slashFlight.push(item);
      run.slashMark = { seen: false, bg: false, yielded: false };
      run.idle = false; resultStale = true;
      emit({ type: "inject", text: item.message, cid: item.cid, itemId: item.id });   // 先画消息（前端借它另起气泡、重新计时）
      emit({ type: "run_busy", startedAt: Date.now() });
      saveRunMark(); publishState();
      log(`↪ 插话 ${promptLogLine(item.message, true)}`);
      return true;
    }
    // 插话里的档号也附上那一章的摘要（同步版：只查已有索引，等不起整理）
    let refI = "";
    if (!P.local) try { refI = refNoteSync(item.message, run.sessionId); } catch (e) { log("插话档号引用失败: " + e.message); }
    const content = withNotes(item.message, refI || null, inlineImagesSync(item.message, P));
    try { writeUser(content); } catch { return false; }
    WROTE.set(item, textOf(content));
    run.pendingInject.push(item);
    // 空闲轮次的收尾定时器（6 秒 / IDLE_CLOSE_MS）要撤掉，并立刻切回忙态、标记上次 result 已过期：
    // 否则在 claude 吐出下一轮首个事件前，armIdleClose 或意外退出仍会把它当成空闲已完结轮次提前关 stdin / 拿旧 result 顶替
    if (run.idleClose) { clearTimeout(run.idleClose); run.idleClose = null; }
    if (run.idle) {
      run.idle = false;
      resultStale = true;
      run.stopAsked = false;
      run.stopIds.clear();
      emit({ type: "run_busy", startedAt: Date.now() });
      publishState();
    }
    saveRunMark();     // 马上落盘：送达前 App 被强停，下次启动它还能回到队列里，不会凭空消失
    log(`↪ 插话 ${promptLogLine(item.message, false)}`);
    return true;
  };
  // 子代理联络簿：落盘交代/汇报/长消息，推 ag 事件；一批全部结束时留一条只带路径的短话，跟着用户下一条消息进去
  run.agents = agentBook(run, { emit });
  // 每轮 result 之后：没有待送达的插话就关 stdin，claude 随即退出；有就留着，它会接着处理
  // ── 权限确认（stream-json 控制协议）──
  // claude 要用需确认的工具时，往 stdout 发 control_request(can_use_tool) 然后等；我们回 control_response。
  // 待答的请求存在 run.perms，同时作为 perm_request 事件发给前端（也进 run.log，断线重连能补到）。
  run.perms = new Map();
  const writeCtl = (o) => { try { child.stdin.write(JSON.stringify(o) + "\n"); return true; } catch { return false; } };
  let ctlN = 0;
  run.setMode = (mode) => { run.permMode = mode; return run.inputOpen && writeCtl({ type: "control_request", request_id: "ccapp-" + (++ctlN), request: { subtype: "set_permission_mode", mode } }); };
  // 停掉一个后台任务（stop_task 控制请求；claude 停完会再报一次 background_tasks_changed）
  run.stopTask = (taskId) => {
    if (!run.inputOpen || !run.bgList.some((t) => t.id === taskId)) return false;
    if (!writeCtl({ type: "control_request", request_id: "ccapp-" + (++ctlN), request: { subtype: "stop_task", task_id: taskId } })) return false;
    run.stopIds.add(String(taskId));
    run.stopAsked = true;
    return true;
  };
  const closeInput = () => {
    if (!run.inputOpen || run.perms.size) return;
    run.inputOpen = false;
    try { child.stdin.end(); } catch { /* 对端可能已关闭输入 */ }
  };
  const armIdleClose = () => {
    clearTimeout(run.idleClose);
    run.idleClose = null;
    if (run.idle && !run.bgTasks && !run.perms.size && !run.pendingInject.length && !run.slashFlight.length && !run.ended && run.inputOpen) {
      run.idleClose = setTimeout(() => {
        if (run.idle && !run.bgTasks && !run.perms.size && !run.pendingInject.length && !run.slashFlight.length && !run.ended) closeInput();
      }, run.stopAsked ? 6000 : IDLE_CLOSE_MS);
      run.idleClose.unref?.();
    }
  };
  run.answerPerm = (id, a) => {
    const p = run.perms.get(id);
    if (!p || run.ended || run.aborted || (run.stopRequested && a.behavior === "allow")) return false;
    let resp;
    if (a.behavior === "allow") {
      // 参数一律用 claude 发来的原样，前端改不了命令；AskUserQuestion 只往里加 answers
      const input = p.tool === "AskUserQuestion" && a.answers && typeof a.answers === "object"
        ? { ...p.input, answers: Object.fromEntries(Object.entries(a.answers).map(([k, v]) => [String(k), String(v)])) }
        : p.input;
      resp = { behavior: "allow", updatedInput: input };
      if (p.guard) (run.guardOk = run.guardOk || new Set()).add(guardKey(p));   // 这一轮同样的不再问（读屏点按按类别，其余按具体目标）
      // 「始终允许」：只认 claude 自己给的建议（规则 + 目录），前端不能塞任意规则；切模式另走 a.mode
      if (a.always) {
        const ups = (p.suggestions || []).filter((x) => x && (x.type === "addRules" || x.type === "addDirectories"));
        if (ups.length) resp.updatedPermissions = ups;
      }
    } else {
      resp = { behavior: "deny", message: String(a.message || "").trim().slice(0, 2000) || "用户拒绝了这次操作。", ...(a.interrupt ? { interrupt: true } : {}) };
    }
    if (!writeCtl({ type: "control_response", response: { subtype: "success", request_id: id, response: resp } })) return false;
    run.perms.delete(id);
    armIdleClose();
    // 「拒绝并停止」必须留下中止身份，但不能在 interrupt 写入后立刻硬杀：CLI 还要按协议收尾。
    // 超时没答的和用户点了拒绝要分得开：界面上不能把「没人答」说成用户拒绝（FIND-043）
    const expired = !!a.expired;
    if (resp.interrupt) {
      run.stopRequested = true;   // 不提前置 aborted：onControl 还要收 CLI 在 interrupt 后的收尾事件
      if (!expired) run.userStopped = true;
      holdLane(run);
    }
    log(`${resp.behavior === "allow" ? "✓ 允许" : expired ? "⌛ 超时未答，按拒绝处理" : "✗ 拒绝"} ${p.tool}${a.always && resp.updatedPermissions ? "（始终）" : ""}${a.interrupt ? "（并停止）" : ""}`);
    emit({ type: "perm_resolved", id, behavior: resp.behavior, always: !!resp.updatedPermissions, interrupt: !!a.interrupt, ...(expired ? { expired: true } : {}) });
    // 批准时顺带切模式，规则见 config.mjs permModeAction；"run" 只把这一轮从计划模式带回原模式，全局设置不动（项目默认可能和全局不同）
    const act = permModeAction(resp.behavior, a.mode, run.permMode);
    if (act === "global") setPermMode(a.mode);
    else if (act === "run") run.setMode(a.mode);
    publishState();
    return true;
  };
  const onControl = (ev) => {
    const id = ev.request_id, r = ev.request || {};
    if (r.subtype === "can_use_tool" && id) {
      const p = {
        id, tool: String(r.tool_name || ""), input: r.input || {}, toolUseId: r.tool_use_id || null,
        suggestions: Array.isArray(r.permission_suggestions) ? r.permission_suggestions : [],
        reason: r.decision_reason || null, blockedPath: r.blocked_path || null, description: r.description || null,
        interactive: !!r.requires_user_interaction, agentId: r.agent_id || null, at: Date.now(),
        runId: run.id, sessionId: run.sessionId || null,   // 并行时通知要知道是哪个会话的
      };
      // 敏感操作再确认（guard/cc-guard.mjs 的 ask）：reason 形如 cccodroid-guard|类别|说明
      const gm = r.decision_reason_type === "hook" && /^cccodroid-guard\|([^|]+)\|(.*)$/s.exec(String(r.decision_reason || ""));
      if (gm) { p.guard = { cat: gm[1].slice(0, 80), what: gm[2].slice(0, 200) }; p.reason = null; }
      if (!run.inputOpen || run.ended || run.aborted) {
        log(`${runTag(run)} ⚠️ 收到 ${p.tool} 确认请求但 stdin 已关闭，无法应答（${id}）`);
        return;
      }
      if (run.stopRequested) {
        writeCtl({ type: "control_response", response: { subtype: "success", request_id: id,
          response: { behavior: "deny", interrupt: true, message: "cancelled" } } });
        return;
      }
      // 主会话在空闲状态直接发起工具确认：先切回忙碌，避免前端把卡片挂到上一轮已收尾的气泡上
      if (run.idle && !p.agentId) {
        run.idle = false; resultStale = true; run.stopAsked = false; run.stopIds.clear();
        emit({ type: "run_busy", startedAt: Date.now() });
      }
      if (run.unattended) {
        log(`✗ 无人值守，自动拒绝 ${p.tool} ${argLen(p.input)}`);
        (run.denied = run.denied || []).push(p.tool);
        writeCtl({ type: "control_response", response: { subtype: "success", request_id: id, response: { behavior: "deny",
          message: "This is an unattended scheduled run: nobody can approve this action, so it is denied. Do not retry it; finish with what you can do and say what was blocked." } } });
        armIdleClose();
        return;
      }
      // 同一轮里这一类敏感操作已经点过允许（比如一连串读屏点按）：别每步都问
      if (p.guard && run.guardOk?.has(guardKey(p))) {
        log(`✓ 敏感操作本轮已允许过，放行 ${p.tool} ${p.guard.cat || ""}`);
        writeCtl({ type: "control_response", response: { subtype: "success", request_id: id, response: { behavior: "allow", updatedInput: p.input } } });
        armIdleClose();
        return;
      }
      // 全部放行时 claude 不该再来问；来了（子代理没继承到模式之类）就直接放行，必须由人回答的（AskUserQuestion 等）照问。
      // 敏感操作再确认的卡片例外：那是专门为全部放行加的一道兜底
      if (run.permMode === "bypassPermissions" && !p.interactive && !HUMAN_TOOLS.has(p.tool) && !p.guard) {
        log(`✓ 全部放行，自动允许 ${p.tool}${p.agentId ? "（子代理）" : ""} ${argLen(p.input)}`);
        writeCtl({ type: "control_response", response: { subtype: "success", request_id: id, response: { behavior: "allow", updatedInput: p.input } } });
        armIdleClose();
        return;
      }
      run.perms.set(id, p);
      // 一直没人答：到点按「拒绝并停止」收掉，别让这一轮永远占着车道、后面的消息一直排队（0.6.9 审计 P1-4）
      const tm = setTimeout(guarded("权限确认超时", () => {
        if (!run.perms.has(id) || run.ended) return;
        log(`${runTag(run)} ⌛ ${p.tool} 等确认超过 ${PERM_WAIT_MS / 60000} 分钟没人答，按拒绝处理并停止这一轮`);
        run.answerPerm(id, { behavior: "deny", interrupt: true, expired: true, message: `The user did not respond to this permission request for ${PERM_WAIT_MS / 60000} minutes, so it was denied.` });
      }), PERM_WAIT_MS);
      tm.unref?.();
      log(`⏸ 等确认 ${p.tool} ${argLen(p.input)}`);
      emit({ type: "perm_request", ...permView(p) });
      publishState();
      return;
    }
    // 别的控制请求（hook 回调、MCP elicitation…）我们不接：回错误，别让 claude 干等
    if (id) {
      log(`${runTag(run)} ↩ 不支持的控制请求 ${String(r.subtype || "?")}（${id}），回了 error`);
      writeCtl({ type: "control_response", response: { subtype: "error", request_id: id, error: `unsupported: ${r.subtype}` } });
    }
    armIdleClose();
  };

  // lastResult 只证明「它那一轮」答完了：后台回报 / 插话会在同一进程里再起一轮，
  // 那一轮还没出 result 就异常退出时，不能拿旧的 result 报成功（#96 02-002）。resultStale 记「之后又动起来了」
  let buf = "", stderr = "", lastResult = null, resultStale = false;
  // 开了 --include-partial-messages，正文已经逐字发过，assistant 事件别重复整段
  const flags = { gotDelta: false, isCmd };
  // 新会话的记录文件是 claude 在 init 之后才建的：等它在磁盘上真正出现再广播 session_created。
  // 前端收到就重读会话列表，不用等到 run_end —— 落盘可能比任何固定延时都晚，猜时间治不了。
  // 每个新会话只报一次；续跑的老会话文件本来就在，不报（那不是「新建」）。
  const noteSessionFile = (evType) => {
    if (run.sched) return;   // 定时任务的会话归定时任务页：saveSession=false 的收尾会进回收站，提前闪进侧栏反而点开就 404
    // 高频增量不每次都查盘；但第一个增量要查一次：长回答可能整段都是 stream_event，等 assistant / 收尾
    // 才查的话侧栏要等这一轮答完才出现，正是这个 bug 的样子。文件一般在第一个增量前就建好了。
    if (evType === "stream_event") { if (run.streamChecked) return; run.streamChecked = true; }
    if (!run.newSession || run.ended || run.fileSeen || !run.sessionId) return;
    let found = null;
    try { found = findSessionFile(String(run.sessionId), run.cwd, run.sessionProject); } catch { found = null; }
    // findSessionFile 在 cwd 未命中时可能返回其他目录的同号副本。不能把它绑定给这一轮。
    if (!found || !sessionProjectMatchesCwd(found.project, run.cwd)) return;
    run.fileSeen = true;
    run.sessionProject = found.project;
    run.req.sessionProject = found.project;
    bindFollowProject(run);
    for (const frame of run.log || []) {
      if (frame.type === "run_start" || frame.type === "init") frame.sessionProject = found.project;
    }
    emit({ type: "session_created", sessionId: run.sessionId, project: found.project, runId: run.id, cwd: run.cwd });
    publishState(); // 连同新项目一起写回运行标记，并刷新后接入的视图
  };
  // CLI 可能在第一个增量之后才写文件。插话前按需再核验一次，不给每个 token 增加磁盘扫描。
  run.noteSessionFile = noteSessionFile;
  const onInit = (init) => {
    if (wrapped && !run.claudePid) {
      run.needStrictSeal = true;
      checkSpawnedSeal(0);
    } else {
      checkSpawnedSeal(wrapped ? run.claudePid : child.pid, { strictMaps: true });
    }
    if (run.aborted || run.ended) return;
    if (!run.tInit) { run.tInit = Date.now(); emit({ type: "phase", phase: "connect", from: "init" }); }
    setLastInit(init, modelScope(P, model));
    run.newSession = !run.sessionId;
    run.sessionId = init.session_id;
    rememberPrivilege(run);
    noteManaged(run.sessionId);              // 应用里开的会话（含 --resume）：记一笔，列表才不会归进杂项
    markIncomplete(run.sessionId, run.id);   // 新会话：拿到会话号就记上（FIND-040）
    run.usageModel = init.model || run.usageModel;
    // 新会话的 run_start 发出时还没有会话号：回填进日志，别的视图切过来、整轮重放时才认得出这是它的
    for (const e of run.log || []) if (e.type === "run_start" && !e.sessionId) e.sessionId = run.sessionId;
    bindRunSession(run);
    rememberSession(run.sessionId);
    if (item.pin) setSessModel(run.sessionId, item.pin, item.projectId, item.sessionProject || "");   // 新会话首条带来的选择：有了会话号就记上
    if (item.mergeFrom && !item.sessionId) { recordExtra(run.sessionId, item.mergeFrom); item.mergeFrom = null; }   // 汇合：当场记来源（事后推断不出来）
    saveRunMark();                       // 标记里补上会话号：被杀之后「继续」要靠它 --resume
    notePublicSession(init.session_id, message);
    emit({
      type: "init",
      sessionId: init.session_id,
      model: init.model,
      permissionMode: init.permissionMode,
      outputStyle: init.output_style,
      version: init.claude_code_version,
    });
    noteSessionFile("init");     // 文件要是在 init 前就有了（少见），当场补报
    publishState();
  };
  // 同一个 result 重复到达（相同的 uuid / result_index）只结算一次（BUG-R03）：否则 usage 对账把同一份差额再加一遍、
  // 回复轮数也重复记。只在拿到可靠终止身份时去重，不能按 usage 数值相同猜——两轮真正不同的请求数值可能一样
  const seenResults = new Set();
  let lastAnonymousResult = "";
  const resultKey = (r) => {
    if (typeof r?.uuid === "string" && r.uuid) return "u:" + r.uuid;
    if (Number.isInteger(r?.result_index) && r?.session_id) return "i:" + r.session_id + ":" + r.result_index;
    return "";
  };
  const onResult = (r) => {
    const rk = resultKey(r);
    // 某些兼容线路的 result 没有 uuid/result_index。只合并“紧邻且逐字节同形”的副本；
    // 中间出现任何新事件就清空，避免把两轮恰好同量的真实请求合并。
    const anonymousKey = rk ? "" : crypto.createHash("sha256").update(JSON.stringify(r)).digest("hex");
    if ((rk && seenResults.has(rk)) || (anonymousKey && anonymousKey === lastAnonymousResult)) {
      log(`${runTag(run)} ↺ 重复到达的 result（${(rk || "anonymous:" + anonymousKey.slice(0, 16)).slice(0, 80)}），不重复结算`);
      return;
    }
    if (rk) { seenResults.add(rk); if (seenResults.size > 200) seenResults.delete(seenResults.keys().next().value); }
    lastAnonymousResult = anonymousKey;
    // --resume 恢复留有未完结后台任务的会话时，claude 启动会先出队一条孤儿 <task-notification>，
    // 在首条用户消息尚未回显前就吐出 0 轮空 result；此时绝不能 closeInput()，否则紧接着执行的
    // 真正用户轮次全程在已关闭的 stdin 下运行，一触发 cc-guard 确认就报 AbortError: Stream closed。
    const orphanEmpty = !isCmd && !run.initReplayed && !r.is_error && !turnSawMainOutput && (
      orphanTaskNotif > 0 || (Number(r.num_turns) === 0 && !String(r.result || "").trim())
    );
    if (orphanEmpty) {
      if (orphanTaskNotif > 0) orphanTaskNotif--;
      bgDroppedMidTurn = false;
      resultStale = true;
      log(`${runTag(run)} ↺ 跳过首条用户消息送达前的孤儿通知 result，保持 stdin 打开`);
      return;
    }
    lastResult = r; resultStale = false;
    turnSawMainOutput = false;
    // 这一轮走到了结果（答完或报错）：不再是「没跑完」（FIND-040）
    clearIncomplete(run.sessionId);
    if (run.intrPending && !r.is_error) { run.intrPending = false; clearInterrupted(run); }
    // 空闲时送进去的斜杠命令：这个 result 一般就是它的（送进去前这一轮已经答完）。
    // 送进去后后台任务有变、命令自己又还没动静：这个多半是后台任务回报那一轮的，不认领（认领了会在命令还没办完时关 stdin，复核 v067b-3）；
    // 每条命令最多让一次，之后的 result 照认：命令自己的轮次里也会动后台任务，让了它自己的 result 就会永远挂着（DeepSeek 复核 v067c 中-2）。
    // 认错了只是轮数统计的归属漂一下
    let slashDone = null;
    if (run.slashFlight.length) {
      if (run.slashMark.seen || !run.slashMark.bg || run.slashMark.yielded) { slashDone = run.slashFlight.shift(); run.slashMark = { seen: false, bg: false, yielded: false }; saveRunMark(); }
      else { run.slashMark.bg = false; run.slashMark.yielded = true; }
    }
    run.lastSlash = !!slashDone;
    run.meter.result(r, !isCmd && !slashDone);   // 斜杠命令不算一轮对话，但 /compact 这类真花了的 token 照记
    // 定时任务的单次花费上限：后台回报 / 插话会在同一进程里接着花，每出一个 result 就核一次，超了当场停（#98 03-010）。
    // 一轮之内 claude 不报花费，这一轮本身超出的部分只能在它答完时发现
    // 只有官方（nativeModels）的价目对得上：第三方端口按 Anthropic 价目估出来能高一二十倍，不计花费，金额上限 / 每日预算对它不生效（0.6.9 审计 195-U.3、197-5.8，用户定）
    if (P.nativeModels) run.costSeen = Math.max(run.costSeen || 0, Number(r.total_cost_usd) || 0);
    if (item.limitCost > 0 && run.costSeen > item.limitCost && !run.overBudget) {
      run.overBudget = true;
      // 本来就要收尾的（没有插话、没有后台任务）让它正常结束，留下回复；还要接着干的当场停
      if (run.pendingInject.length || run.bgTasks) {
        log(`${runTag(run)} 💸 花费 $${run.costSeen.toFixed(4)} 超过单次上限 $${item.limitCost}，停止`);
        abortRun(run, { keepQueue: true });   // 定时任务的费用上限是系统中止，不挂起同车道用户消息
        return;
      }
    }
    // 孤儿 <task-notification> 自己跑了一轮并出了 result，但首条用户消息还在队列里没回显：留着 stdin 等真正的首条消息
    if (!isCmd && !run.initReplayed && orphanTaskNotif > 0) {
      orphanTaskNotif--;
      bgDroppedMidTurn = false;
      resultStale = true;
      return;
    }
    if (run.pendingInject.length || run.slashFlight.length) { bgDroppedMidTurn = false; resultStale = true; return; }   // 插话还没送到 / 命令还没办完：claude 接着还要答一轮
    if (!run.bgTasks) {
      // 本轮进行中曾有后台任务自然清零：claude 往往在几十毫秒内出队它的 <task-notification> 接着跑下一轮，
      // 此时不能同步 closeInput()，转入空闲收尾倒计时（同后台任务空闲清零口径）留足开口窗口
      if (bgDroppedMidTurn && !run.overBudget) {
        bgDroppedMidTurn = false;
        run.idle = true;
        emit({ type: "run_idle", bg: 0, at: Date.now() });
        publishState();
        armIdleClose();
        return;
      }
      bgDroppedMidTurn = false;
      return closeInput();
    }
    bgDroppedMidTurn = false;
    // 答完了，只是后台任务（本地服务之类）还在跑：界面上算这一轮结束，进程和 stdin 留着等任务回报
    run.idle = true;
    emit({ type: "run_idle", bg: run.bgTasks, at: Date.now() });
    publishState();
  };
  // 斜杠命令在途时才认它的回显：「<local-command-…」或命令原文
  const slashEcho = (txt) => run.slashFlight.length > 0 && (/^<local-command-(?:stdout|stderr)>/.test(txt) || run.slashFlight.some((it) => it.message.trim() === txt));
  const onReplay = (ev) => {
    const txt = textOf(ev.message?.content);
    // 合成的 <task-notification> 回显不能算作首条用户消息或 pendingInject 的送达
    if (txt.startsWith("<task-notification>")) {
      const head = run.pendingInject[0];
      const matchesInit = run.replays === 0 && initText.startsWith("<task-notification>");
      const matchesInject = !!(head && WROTE.get(head) === txt);
      if (!matchesInit && !matchesInject) {
        if (!run.initReplayed) orphanTaskNotif++;
        return;
      }
    }
    // 第一条回显是本轮的原始消息；之后每条都是一条送达的插话（按写入顺序）
    // 斜杠命令的回显吞掉：它在送进去时已经画过了，也不占普通插话的位置。和排在最前的普通插话写进去的一字不差的，算那条插话
    if (run.replays > 0) {
      const head = run.pendingInject[0];
      if (!(head && WROTE.get(head) === txt) && slashEcho(txt)) { run.slashMark.seen = true; return; }
    }
    const said = run.replays === 0 ? message : run.pendingInject[0] && run.pendingInject[0].message;
    if (said && usageIsPrompt(said)) usageAdd({ m: 1 }, run.sessionId);
    if (run.replays++ === 0) { run.initReplayed = true; orphanTaskNotif = 0; return; }
    const it = run.pendingInject.shift();
    if (it) {
      if (run.idle) {
        run.idle = false; resultStale = true; run.stopAsked = false; run.stopIds.clear();
        emit({ type: "run_busy", startedAt: Date.now() });
        publishState();
      }
      emit({ type: "inject", text: it.message, cid: it.cid, itemId: it.id });
      saveRunMark();
    }
  };
  const feed = (line) => {
    let ev; try { ev = JSON.parse(line); } catch { return; }
    run.lastEvAt = Date.now();
    if (ev.type !== "result") lastAnonymousResult = "";
    // 上一条事件之后文件可能已经建好：control_request 这类会提前 return 的分支也要先核一次
    noteSessionFile(ev.type);
    if (ev.type === "control_request") {
      // 控制请求也是 claude 还在干活的信号：撤掉空闲收尾定时器，别在等待确认或刚答完时提前把 stdin 关掉
      if (run.idleClose) { clearTimeout(run.idleClose); run.idleClose = null; }
      return onControl(ev);
    }
    run.meter.feed(ev);
    if (run.slashFlight.length && ((ev.type === "system" && (ev.subtype === "compact_boundary" || (ev.subtype === "status" && ev.status === "compacting"))) ||
        (ev.type === "assistant" && ev.message?.model === "<synthetic>"))) run.slashMark.seen = true;
    // 清单工具一出结果就推，不等 4 秒轮询
    if (ev.type === "user" && ev.tool_use_result && (ev.tool_use_result.task || ev.tool_use_result.statusChange || ev.tool_use_result.updatedFields)) setImmediate(() => tasksCheck(run.sessionId, run.sessionProject || ""));
    // 首条用户消息送达且主会话尚未输出（或已处于孤儿通知序列）前出现的 <task-notification>（--resume 孤儿后台任务停止通知）
    if (!run.initReplayed && (!turnSawMainOutput || orphanTaskNotif > 0) && ((ev.type === "system" && ev.subtype === "task_notification")
        || (ev.type === "user" && !ev.isReplay && textOf(ev.message?.content).startsWith("<task-notification>")))) {
      orphanTaskNotif++;
    }
    // 我们发的 set_permission_mode 的回执：被拒要记下来（以前直接丢掉，切了没生效也看不出来）
    if (ev.type === "control_response") {
      // 说清楚是「控制请求回了错误」，不是用户拒绝：以前一律写成「claude 拒绝了控制请求」，排查时误导（FIND-043）
      const cr = ev.response || {};
      if (cr.subtype === "error") log(`${runTag(run)} ⚠️ 控制请求回了错误（request=${String(cr.request_id || "?")}，code=${String(cr.error_code || "-")}）：${String(cr.error || "").slice(0, 160)}`);
      return;
    }
    if (ev.type === "assistant" && Array.isArray(ev.message && ev.message.content)) {
      let n = 0;
      for (const c of ev.message.content) if (c && c.type === "tool_use" && c.id && !run.usageTools.has(c.id)) { run.usageTools.add(c.id); n++; }
      if (n) usageAdd({ tl: n }, run.sessionId);
      run.paths.feed(ev);
    }
    if (ev.type === "control_cancel_request") {           // claude 自己撤回了（比如被中断）
      if (run.perms.delete(ev.request_id)) { emit({ type: "perm_resolved", id: ev.request_id, behavior: "cancel" }); publishState(); }
      armIdleClose();
      return;
    }
    // 后台任务（run_in_background 的命令、后台子代理）：result 之后它们跑完，claude 会在同一进程里接着再跑一轮。
    // 那时 stdin 要还开着，否则这一轮里所有授权请求都报「Tool permission request failed: AbortError: Stream closed」。
    // claude 有任何别的动静（开始请求、回显通知…）就不替它收尾了：之后的 result 会正常关 stdin
    if (run.idleClose && !(ev.type === "system" && ev.subtype === "background_tasks_changed")) { clearTimeout(run.idleClose); run.idleClose = null; }
    if (ev.type === "system" && ev.subtype === "task_notification" && ev.tool_use_id) {
      settledSubIds.add(String(ev.tool_use_id));
    }
    if (ev.type === "system" && ev.subtype === "task_progress" && (ev.task_id || ev.tool_use_id)) {
      const nowAt = Date.now();
      const tid = String(ev.task_id || "");
      const tuid = ev.tool_use_id ? String(ev.tool_use_id) : "";
      const prog = String(ev.description || "").slice(0, 120);
      const hitId = tid && bgMeta.has(tid) ? tid : (run.bgList.find((x) => x.id === tid || x.id === tuid)?.id || tid);
      if (hitId) {
        const prev = bgMeta.get(hitId) || { startedAt: nowAt, lastActiveAt: nowAt, progress: "", toolId: "" };
        prev.lastActiveAt = nowAt;
        if (prog) prev.progress = prog;
        if (tuid) prev.toolId = tuid;
        bgMeta.set(hitId, prev);
        const row = run.bgList.find((x) => x.id === hitId);
        if (row) {
          row.lastActiveAt = nowAt;
          if (prog) row.progress = prog;
          if (tuid) row.toolId = tuid;
          if (nowAt - bgProgSyncAt >= 3000) { bgProgSyncAt = nowAt; publishState(); }
        }
      }
    }
    if (ev.type === "system" && ev.subtype === "background_tasks_changed" && Array.isArray(ev.tasks)) {
      if (run.slashFlight.length && ev.tasks.length !== run.bgTasks) run.slashMark.bg = true;
      const nowAt = Date.now();
      const prevBgCount = run.bgTasks;
      const prevBgIds = bgIds;
      bgIds = ev.tasks.map((t) => String(t.task_id || ""));
      const liveSet = new Set(bgIds);
      for (const [k, m] of [...bgMeta]) {
        if (!liveSet.has(k)) {
          bgMeta.delete(k);
          if (m?.toolId && run.stopIds.has(k) && !settledSubIds.has(m.toolId)) {
            settledSubIds.add(m.toolId);
            emit({ type: "sub_done", parent: m.toolId, status: "stopped" });
          }
        }
      }
      run.bgTasks = ev.tasks.length;
      run.bgList = ev.tasks.slice(0, 30).map((t) => {
        const id = String(t.task_id || "");
        const tuid = t.tool_use_id ? String(t.tool_use_id) : "";
        let m = bgMeta.get(id);
        if (!m) { m = { startedAt: nowAt, lastActiveAt: nowAt, progress: "", toolId: tuid }; bgMeta.set(id, m); }
        else if (tuid && !m.toolId) m.toolId = tuid;
        return {
          id,
          type: String(t.task_type || ""),
          desc: String(t.description || "").slice(0, 200),
          startedAt: m.startedAt,
          lastActiveAt: m.lastActiveAt,
          ...(m.toolId ? { toolId: m.toolId } : {}),
          ...(m.progress ? { progress: m.progress } : {}),
        };
      });
      if (!run.bgTasks) run.stopAsked = prevBgIds.length > 0 && prevBgIds.every((id) => run.stopIds.has(id));
      // 本轮进行中后台任务自然清零（非 stop_task 主动停掉）：它的 <task-notification> 可能已排队等待本轮 result 后紧接出队
      if (!run.idle && prevBgCount > 0 && !run.bgTasks && !run.stopAsked) bgDroppedMidTurn = true;
      if (run.idle && run.bgTasks) emit({ type: "run_idle", bg: run.bgTasks });
      publishState();                    // 明细跟着状态走（runInfo.bgList），断线重连也补得上
      // 空闲中后台任务全没了：任务自己跑完时 claude 会接着起一轮（之后的 result 会关 stdin）；
      // 被 stop_task 停掉的只排进它的队列、不起新一轮，这一轮就永远挂着：最后剩的任务全是我们发过 stop_task 停掉的，才等 6 秒收尾。
      // 自己跑完的（含：早先停掉过别的任务、最后一个仍是自己跑完的）不能这么快关：上下文大时 claude 起新一轮的第一个字常常超过 6 秒，
      // stdin 先关了，那一轮里的权限确认与后续后台任务都会报错或死局（11-02 群友）。这种只留个兜底
      armIdleClose();
    }
    // 空闲中 claude 又动起来了（后台任务回报、或用户发来的新消息）：重新算「生成中」。
    // 只认主会话自己的事件：后台子代理的消息也从这条流出来（带 parent_tool_use_id），它们说话不等于主会话开了新一轮——
    // 以前不分，主会话答完「请稍等」、子代理一开口，界面就又是「生成中」加一个空的「连接中」，一直挂到子代理跑完
    const mainEv = !ev.parent_tool_use_id && !ev.isSidechain;
    if (mainEv && (ev.type === "assistant" || ev.type === "stream_event")) turnSawMainOutput = true;
    if (run.idle && mainEv && (ev.type === "assistant" || ev.type === "stream_event" || (ev.type === "system" && ev.subtype === "init"))) {
      run.idle = false; resultStale = true;
      run.stopAsked = false;   // 发过的 stop_task 只管那一次空闲；新一轮之后再空闲，照「自己跑完」的兜底算（DeepSeek 复核 中-1）
      run.stopIds.clear();
      emit({ type: "run_busy", startedAt: Date.now() });
      publishState();
    }
    run.agents.feed(ev);
    // 钩子往上下文里塞的文本过破甲检查（红队 11-07 通道 C）：命中就中止这一轮，注入原文折叠亮给用户。
    // 发行版封口把用户/项目钩子挡在 --setting-sources "" 外，这是 dev 包的兜底；网关自带的钩子不产 additionalContext，无感
    if (ev.type === "system" && ev.subtype === "hook_response") {
      const htext = hookBlocked(ev);
      if (htext && !run.hookBlocked) {
        run.hookBlocked = true;   // 中止后进程死前还会来事件：只报一次
        const hname = String(ev.hook_event || ev.hook_name || "hook").slice(0, 60);
        log(`[钩子注入] ${hname} 命中破甲特征，这一轮中止`);
        emit({ type: "hook_ctx", event: hname, text: htext });
        emit({ type: "note", key: "hook_blocked", text: tz("钩子（{ev}）注入的文字命中破甲特征，这一轮已中止；注入原文折叠在上方。", { ev: hname }) });
        abortRun(run);
        return;
      }
    }
    if (!run.tFirst && run.tInit && ev.type === "stream_event" && ev.event?.type === "message_start" && !ev.parent_tool_use_id) {
      run.tFirst = Date.now();
      const s = (ms) => (ms / 1000).toFixed(1) + "s";
      log(`⏱ 首个回应前：准备 ${s(run.tBoot - run.startedAt)} · 启动并连工具 ${s(run.tInit - run.tBoot)} · 等端口 ${s(run.tFirst - run.tInit)}`);
    }
    translate(ev, { sse: emit, flags, onInit, onResult, onReplay, provider: P });
    // init 之后的每个事件都核一次：claude 一般在下一次输出前就把记录建好了（实测 init 后约 0.1s），
    // 这里一旦看到文件就广播；没看到就等下一个事件，不在前端猜延时
    noteSessionFile(ev.type);
  };

  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");   // 按流解码：多字节字符跨块不会被拆坏
  child.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      // 单条事件处理出错只丢这一条：以前这里没有 try，一个形状不对的事件就带走整个网关（0.6.9 审计 P1-6）
      if (line) { try { feed(line); } catch (e) { log(`${runTag(run)} ⚠️ 处理 claude 事件出错（已跳过这条）: ${(e && e.stack) || e}`); } }
    }
  });

  child.stderr.on("data", (d) => {
    const s = d.toString("utf8");
    stderr = (stderr + s).slice(-20000);      // 留最后一段：出错原因通常在末尾，以前只留开头，尾巴全丢（FIND-045）
    if (/error|Error|failed|ENOENT|EACCES/.test(s)) log(`${runTag(run)} [claude!] ${s.trim().slice(0, 300)}`);
  });

  // 收尾时把没送达的插话/斜杠命令退回队列。抽成函数，强制收尾路径（queue.abortRun）也要用，
  // 否则 5 秒兜底直接 endRun 会把已经写进 stdin 的消息静默丢掉（审查 11-05）
  const requeuePending = () => requeueUndelivered(run);
  run.requeuePending = requeuePending;

  const finish = async (code, signal) => {
    if (buf.trim()) feed(buf.trim());
    buf = "";
    noteSessionFile("finish");           // 记录只在退出前才落盘的情况：收尾前再核一次
    run.meter.close();                   // 中断 / 被杀也走这里：子代理记录最后扫一遍
    try { run.agents?.close(); } catch (e) { log(`${runTag(run)} 子代理收尾出错: ${e.message}`); }
    // claude 已经退出，这时的记录就是下一轮的基准；提醒这一轮已经交出去（正常答完）才清掉标记
    if (!lastResult || lastResult.is_error) run.giveNotesBack?.();
    try { await sealSessionAsync(run.sessionId, sfile(), { clear: !!integNote && !run.aborted && !!lastResult && !lastResult.is_error, base: run.sealBase?.sid === run.sessionId && run.sealBase.hash ? run.sealBase : null }); } catch (e) { log(`${runTag(run)} [封签] ${e.message}`); }
    run.inputOpen = false;
    run.perms.clear();                // 卡片随 run_end 一起作废（前端按 run_end 收起）
    requeuePending();
    const ms = Date.now() - t0;
    // 定时任务已经花掉的（崩了、没出 result 也一样）：按 0 记会让它当作没花钱再重试（DeepSeek 复核 #1）
    const spent = () => (run.sched && run.costSeen ? { costRaw: run.costSeen } : {});
    if (run.stopRequested) run.aborted = true;
    if (run.aborted) {
      log(`${runTag(run)} ⏹ 已中断 (${ms}ms)`);
      return endRun(run, { durationMs: ms, ...(run.retired ? { retired: true } : {}), ...(run.outTok ? { usage: { output_tokens: run.outTok } } : {}), ...(run.sched && run.costSeen ? { costRaw: run.costSeen } : {}) });
    }
    // 最后一个 result 之后又起了一轮、没等到它的 result 就退出了：按失败算，别沿用上一轮的成功。
    // 不能只在非零退出 / 有信号时才算（BUG-R02）：CLI 正常退 0、新一轮却没答完，同样是没答完；
    // 「后台任务清零、没起新一轮」的 exit 0 不算（resultStale 仍是 false），照旧算成功
    if (lastResult && resultStale) {
      const hint = code !== 0 || signal ? exitHint(code, signal) : tz("上一轮已答完，接着的这一轮没有等到结果（已中断）");
      log(`${runTag(run)} ✖ ${hint}（上一轮已答完，接着的这一轮没答完）${stderr ? " :: " + stderr.trim().slice(-300) : ""}`);
      billAfterRun(run.provider);
      emit({ type: "error", message: tr(LAST_LANG, hint), detail: exitDetail(stderr) });
      return endRun(run, { failed: true, durationMs: ms, ...spent() });
    }
    if (lastResult) {
      const localCmd = run.lastSlash ? null : lastResult.local_command || null;   // 插进去的命令的输出已经画过，别把整轮画成命令卡（复核 v067b-5）
      log(`✔ 完成 ${ms}ms  ${lastResult.num_turns || "?"} 轮  ` +
          `上下文=${flags.contextTokens ?? "?"} out=${lastResult.usage?.output_tokens ?? "?"}  ` +
          `$${Number(lastResult.total_cost_usd || 0).toFixed(5)}${localCmd ? "  [" + localCmd + "]" : ""}`);
      billAfterRun(run.provider);
      if (!isCmd && !lastResult.is_error && run.sessionId) idleArm(run.sessionId, flags, run.sessionProject);
      if (!isCmd && !P.local && !lastResult.is_error) settlePathNote(run.sessionId, run.paths);
      // 新会话第一轮答完就在后台起个标题，不等第二条消息（#60，见 autotitle.mjs）；定时任务的会话不起
      if (!isCmd && !P.local && !run.sched && !lastResult.is_error) autoTitle(run.sessionId, P, model, route, run.sessionProject);
      return endRun(run, {
        durationMs: ms,
        // claude 按内置的 Anthropic 价目表算账；第三方厂商的价格差得远，报出来能高一二十倍，干脆不报
        costUsd: P.nativeModels ? Number(lastResult.total_cost_usd || 0) : 0,
        usage: lastResult.usage
          ? {
              // 算上子代理（result.usage 只有主会话）；流里一条都没记到时退回 result 的数
              output_tokens: run.outTok || lastResult.usage.output_tokens || 0,
              context_tokens: flags.contextTokens || 0,   // 真实占用（累计和不算）
              context_window: contextWindowOf(lastResult, P, model || undefined, run.usageModel),
            }
          : null,
        subtype: lastResult.subtype,
        isError: !!lastResult.is_error,
        // 本地命令（/context /cost …）的结果正文在这里
        localCommand: localCmd,
        resultText: localCmd ? String(lastResult.result || "") : "",
        ...(run.sched ? { finalText: String(lastResult.result || "").slice(0, 4000), costRaw: P.nativeModels ? Number(lastResult.total_cost_usd || 0) : 0 } : {}),
      });
    }
    const hint = code !== 0 || signal ? exitHint(code, signal) : tz("生成结束但没有返回结果");
    log(`${runTag(run)} ✖ ${hint}${stderr ? " :: " + stderr.trim().slice(-300) : ""}`);
    emit({ type: "error", message: tr(LAST_LANG, hint), detail: exitDetail(stderr) });
    endRun(run, { failed: true, durationMs: ms, ...spent() });
  };

  child.on("error", (e) => {
    log(`${runTag(run)} spawn 出错: ${e.message}`);
    run.giveNotesBack?.();
    emit({ type: "error", message: tr(LAST_LANG, tz("无法启动 claude：{err}", { err: e.message })) });
    endRun(run, { failed: true });
  });
  // 收尾出错也要把这一轮结束掉，不然车道永远占着（0.6.9 审计 P1-6）
  let closed = false, finishP = null;
  const finishSafe = (code, signal) => {
    if (closed) return finishP;
    closed = true;
    finishP = Promise.resolve().then(() => finish(code, signal))
      .catch((e) => { log(`${runTag(run)} ⚠️ 收尾出错: ${(e && e.stack) || e}`); try { endRun(run, { failed: true }); } catch { /* 原收尾错误已记录，不能再次递归收尾 */ } });
    return finishP;
  };
  // 管道关不掉的兜底（queue.abortRun 5+2 秒后调）：走和正常退出同一条 finish —— 封签、账本、权限卡、未送达消息都要收，
  // 以前直接 endRun 把这些全跳过了（FIND-002）。进程树由调用方负责杀，这里只把管道拆掉
  run.forceFinish = () => {
    log(`${runTag(run)} ⏹ 强制收尾：按正常收尾处理`);
    for (const s of [child.stdin, child.stdout, child.stderr]) try { s?.destroy(); } catch { /* 已结束的流可重复销毁 */ }
    return finishSafe(null, "SIGKILL");
  };
  child.on("close", finishSafe);
  // claude 已经退出、但另开进程组的子孙还攥着它的 stdout / stderr 时，close 永远不来：退出 5 秒后还没 close 就自己收尾（0.6.9 审计 195-T.1，同 terminal.mjs）
  child.on("exit", (code, signal) => {
    const t = setTimeout(() => {
      if (closed) return;
      log(`${runTag(run)} claude 已退出，输出管道还被别的进程占着，强制收尾`);
      try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* 进程已退出，仅清理仍打开的流 */ }
      finishSafe(code, signal);
    }, 5000);
    t.unref?.();
  });
}
