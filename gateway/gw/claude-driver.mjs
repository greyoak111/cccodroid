import { CLAUDE_HARNESS, CLAUDE_TRAITS } from "./harness-contract.mjs";
import { createDriverEvents } from "./private-events.mjs";
import { attachClaudeStream, promptLogLine } from "./claude-stream.mjs";
import { bindRunSession, reserveLane } from "./queue-lanes.mjs";
import { cwdOf, sessionRunError, privToken, pickProvider, execIntent, lostProvider } from "./execution-plan.mjs";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { CFG, LAST_LANG, PATHS, log, tr, tz } from "./config.mjs";
import { SETTINGS, capList, settingsDiskCheck } from "./settings-store.mjs";
import { PERM_MODES, providersDiskCheck } from "./providers.mjs";
import { fetchModels, modelsCached, normEffort } from "./models.mjs";
import { captureExecutionRoute } from "./execution-route.mjs";
import { bridgeSwitching, claudeAtLeast, claudeCmd, claudeEnv, currentModelInfo, safeModePerm, settingsArgs } from "./claude.mjs";
import { RUNS, reserveRun, runFlag } from "./runs.mjs";
import { markIncomplete } from "./incomplete.mjs";
import { hasInterrupted } from "./queue-journal.mjs";
import { END_HOOKS, INTERRUPTED, abortRun, endRun, holdLane, idleDisarm, laneOfItem, publishState, runTag, saveRunMark, setInterrupted, sidForItem } from "./queue.mjs";
import { LOCAL_CMD_RE, handleLocalCommand } from "./modelcmd.mjs";
import { ensureLlama, localCustomActive, localRunAttach } from "./local.mjs";
import { deviceMcpConfig, privCall } from "./usage.mjs";
import { NARRATE_HINT, TASKS_HINT, toolsHint } from "./stream.mjs";
import { archiveHint } from "./archive.mjs";
import { SUBAGENT_HINT, onShared, privateAgentsBase } from "./agents.mjs";
import { findSessionFile, isSessionRewinding } from "./session-index.mjs";
import { projectById, projectDefaults, projectOfDir } from "./project-store.mjs";
import { inlineImages, wantsInline } from "./inlineimg.mjs";
import { previewHint } from "./pathnote.mjs";
import { claudeSeal } from "./claudeseal.mjs";
import { gwRuntimeBlocked } from "./gwpin.mjs";
import { tamperRecord } from "./tamper.mjs";
import { checkSessionAsync, integrityHint, integrityNote, sessionAnchorAsync } from "./integrity.mjs";
import { ruleblockHint } from "./ruleblock.mjs";
import { refNote } from "./merge.mjs";
import { ensureManagedBridge } from "./managed-bridge.mjs";
import { projectRisks, projectTrusted, trustProject } from "./projtrust.mjs";
import { checkAppFiles } from "./appfiles.mjs";
import { pathBlocked } from "./files.mjs";
import { holdsPrivate } from "./pathguard.mjs";
import { UC_SEALED, ucAfterRun, ucBeforeRun, ucKeep, ucPending, ucRevert, ucSetRevertNote } from "./userconf.mjs";
import { keepProcs, killProcs, leftoverProcs } from "./leftover.mjs";
import { sealed } from "./edition.mjs";
import { runPromptFile, sealBlockMessage, sealCleanup, sealPrepare, sealRecheck } from "./seal.mjs";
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
        { id: run.id, sessionId: run.sessionId || null, sessionProject: run.sessionProject || "", text: String(run.text || "").slice(0, 64 << 10), ...(String(run.text || "").length > 64 << 10 ? { textCut: true } : {}),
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

async function startClaudeTurn(lease) {
  const { item, selected, route } = lease;
  const { sid0, pdef0 } = selected;
  let { model, effort } = lease.intent;
  const P = route.provider;
  const run = {
    id: item.id,
    text: item.message,
    // 跟在一个还没拿到会话号的新会话后面排队的：等前一条 init 了再接上它的会话；
    // 跟的那条中途被撤销、从没启动时，按车道找回首条已经跑出来的会话（#120-1）
    sessionId: sidForItem(item),
    sessionProject: item.sessionProject || "",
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
    req: Object.fromEntries(Object.entries({ projectId: item.projectId, sessionProject: item.sessionProject, pin: item.pin, model: item.model, permissionMode: item.permissionMode,
      addDirs: item.addDirs && item.addDirs.length ? item.addDirs : null, mergeFrom: item.mergeFrom }).filter(([, v]) => v != null)),
  };
  // 进程起来之前（拉模型、问设备工具、读建档提示都要等）用户改权限模式：先记下来，起进程时按最新的那个启动；
  // 起来后由下面真的 setMode 接手（审查 v0.5.20 02-001：以前这段时间收紧会被开头读的旧模式盖掉，新进程照样全部放行）
  run.setMode = (mode) => { mode = safeModePerm(mode); run.permMode = mode; return true; };
  run.releaseRoute = route.release;
  run.sameRoute = route.matches;
  run.lane = laneOfItem(item);
  lease.run = run;
  run.onPublicEnd = fields => {
    lease.events.push({ type:"run_end", aborted:!!run.aborted, failed:!!fields.failed, isError:!!fields.isError, result:fields });
    lease.events.close();
    lease.finished();
  };
  reserveRun(run);
  reserveLane(run);
  runFlag(true);
  // 等本轮确实答出来才撤旧中断卡。启动失败仍可以选择继续。
  run.intrPending = hasInterrupted(run);
  if (run.sessionId) { bindRunSession(run); idleDisarm(run.sessionId); }
  if (run.sessionId) markIncomplete(run.sessionId, run.id);   // 这一轮开跑：先记上，拿到结果再清（FIND-040）
  const emit = lease.forward;
  run.emit = emit;
  emit({ type: "run_start", text: run.text, sessionId: run.sessionId, follow: run.follow, cid: run.cid, startedAt: run.startedAt, ...(run.auto ? { auto: run.auto } : {}) });
  publishState();
  if (run.aborted || run.ended) return endRun(run, {});

  const message = run.text;
  const identityError = sessionRunError(item);
  if (identityError) {
    emit({ type: "error", message: tr(LAST_LANG, identityError) });
    return endRun(run, { failed: true, finalText: identityError });
  }
  const local = message.trim().match(LOCAL_CMD_RE);
  if (local) {
    local[1] = local[1].toLowerCase();   // /MODEL 也是网关的（复核 v067b-4）
    log(`⌘ 本地命令 /${local[1]}`);   // 参数不记：诊断包说了不含消息内容（审查 v0.5.20 08-001）
    return handleLocalCommand(local[1], (local[2] || "").trim(),
      (text, cmd) => endRun(run, { localCommand: cmd || local[1], resultText: text, durationMs: 0, costUsd: 0 }), run.sessionId, () => run.aborted, run.sessionProject);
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
  if (!route.keyOf() && !P.login) {
    emit({ type: "error", message: tr(LAST_LANG, tz("未配置 API 密钥。请在设置里填入 {name} 的密钥。", { name: P.label || P.id })) });
    return endRun(run, { failed: true });
  }
  // 用户在设置里卸了 Claude Code（之后自己选版本装）：说清楚，别让加载器报一句看不懂的找不到文件
  if (!fs.existsSync(PATHS.claude)) {
    emit({ type: "error", message: tr(LAST_LANG, tz("Claude Code 未安装。到 设置 → 更新 里点「安装…」选一个版本装上。")) });
    return endRun(run, { failed: true });
  }
  if (run.aborted) return endRun(run, {});
  // 保留切换期间的启动屏障（200-7-08）。等待完成也不重读全局上游和密钥。
  const sw = bridgeSwitching();
  if (sw) { await sw; if (run.aborted || run.ended) return endRun(run, {}); }
  // 受管桥仍按当前租约的固定端点做 readiness，开发端旧 DNS 桥的可变上游不参与执行。
  run.readyAbort = new AbortController();
  try {
    await ensureManagedBridge(P, { signal: run.readyAbort.signal });
  } catch (e) {
    if (!run.aborted) emit({ type: "error", message: tr(LAST_LANG, e.message) });
    return endRun(run, { failed: !run.aborted });
  } finally { run.readyAbort = null; }
  if (run.aborted) return endRun(run, {});

  const cwd0 = cwdOf(item, run.sessionId);
  if (typeof cwd0 !== "string") {
    const identity = sessionRunError(item);
    const msg = identity || tz("工作目录 {dir} 不在了（被删、改名或存储卡拔出了），这一轮没有运行。把目录放回去，或者到项目设置里改路径后再发。", { dir: cwd0.lost });
    log(`${runTag(run)} ⛔ 这一轮没有启动：${cwd0.lost || msg}`);
    emit({ type: "error", message: tr(LAST_LANG, msg) });
    return endRun(run, { failed: true, finalText: msg });
  }
  const cwd = cwd0;
  run.cwd = cwd;
  const pdef = projectDefaults(item.projectId ? projectById(item.projectId) : projectOfDir(cwd));
  if (!item.permissionMode && pdef.perm) item.permissionMode = pdef.perm;
  // 别家的清单拉一次（10 分钟缓存）：窗口、档位映射要用。思考强度是跟着全局 / 项目来的、这家模型不支持时，换成它支持的
  // 全局那家也一样：没打开过设置 / 型号清单时冷缓存里没有窗口，claude 只能按 200k 跑（#57）。拉过的就后台刷新，不让这一轮干等
  if (!P.local) {
    // 历史窗口不能证明档位能力。登录态使用静态目录，自定义接口的 null 表示可手动选择档位。
    let known = modelsCached(P);
    if (!known) {
      const info = currentModelInfo(model, P);
      const needEffort = lease.intent.requestedEffort && !P.login &&
        (info.effort === undefined || (!P.custom && info.effort === null));
      known = Number(info.context_window) > 0 && !needEffort;
    }
    if (!route.isDefault || !known) await fetchModels(false, P, { route }).catch(() => { /* 沿用本地清单 */ });
    else fetchModels(false, P, { route }).catch(() => { /* 后台刷新失败不阻塞 */ });
    // 清单可能刚拉到 / 刚刷新：档位按最新的表再校准一次（和以前一样，以取完清单为准）
    if (lease.intent.requestedEffort) effort = normEffort(currentModelInfo(model, P), lease.intent.requestedEffort, P) || "";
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

  const argv = [
    "-p",
    // 流式输入：stdin 一直开着，跑到一半还能再递消息进去（插话）。
    // --replay-user-messages 让 claude 在真正吃进一条消息时回显出来 —— 我们靠它知道插话何时送达。
    "--input-format", "stream-json",
    "--replay-user-messages",
    "--output-format", "stream-json",
    // 钩子注入的原文给界面看（见 stream.mjs 的 hookContext）。旧版 claude 不认这个旗标会直接起不来，只给核实过的版本加
    ...(claudeAtLeast("2.1.311") ? ["--include-hook-events"] : []),
    "--verbose",
    "--include-partial-messages",
    "--permission-mode", permMode,
    // 只是让「全部放行」可选、不默认打开：不带它，跑到一半切到全部放行会被 claude 拒绝（bypass_not_launched），
    // 界面却显示已切换 —— 群友反馈「一直全部放行还要授权」的原因之一（2.1.308 实测）
    "--allow-dangerously-skip-permissions",
    // 要确认的工具调用走 stdout 的 control_request(can_use_tool) 来问我们，前端出卡片，用户点了再回 stdin。
    // 不加这个，-p 模式下 claude 不问，直接按拒绝处理（实测：工具结果 "…needs approval"）
    "--permission-prompt-tool", "stdio",
  ];
  if (model) argv.push("--model", model);
  if (run.sessionId) argv.push("--resume", String(run.sessionId));
  // 设备工具（通知、剪贴板、打开应用、读屏点按…）：只有 cccodroid 有 Java 那一层。开关在应用里，
  // 这里只看总开关决定挂不挂；具体哪些工具出现由 device-mcp.mjs 现问应用。端侧小模型不挂（读不起）
  const devMcp = deviceMcpConfig();
  if (devMcp && !P.local && (await privCall({ op: "dev_status" }, 3000)).on) argv.push("--mcp-config", devMcp);

  // 告诉 claude 这台设备上有什么现成工具 —— 不说它就不会去用。
  // 和用户自己的追加提示合成一条：重复给同一个单值参数，解析器一般只留一个，合成一条最稳
  // 端侧：--bare 换成很短的系统提示和精简工具（见「端侧小模型」一节）；本机工具清单太长，小模型读不起，不附
  // 内置只有聊天（不给工具）；自定义模式的工具清单和提示由用户的配置文件给（见 localCustom）
  const lcust = P.local ? localCustomActive() : null;
  if (P.local) argv.push("--bare", "--tools", lcust ? lcust.tools : "");
  // 端侧只补一句身份（--bare 的提示自称 Claude，小模型会照着说），几十 token，不拖慢首字
  const localHint = !P.local ? "" : lcust && lcust.systemPrompt ? lcust.systemPrompt
    : `You are ${model}, a small open model running locally on the user's Android device through llama.cpp (not Claude). Reply in the user's language; keep answers short.`;
  // 建档（脉络）：常驻规则 + 这一轮该不该先建档（见 archive.mjs）
  const arch = P.local ? null : await archiveHint(run.sessionId, run.sessionProject).catch(() => null);
  // 斜杠命令（/context、/cost…）不是干活，别让它中间插播说明；端侧小模型读不起也写不动长提示
  const narrate = !P.local && !message.trim().startsWith("/") ? NARRATE_HINT : "";
  const appendPrompt = [P.local ? localHint : toolsHint(), !P.nativeModels && !P.local ? TASKS_HINT : "", narrate, P.local ? "" : previewHint(cwd), P.local ? "" : integrityHint(), P.local ? "" : ruleblockHint(), arch?.rule].filter(Boolean).join("\n\n");
  // 子代理（连孙代理）统一的联络规矩：用 agentId 发消息、summary 写事由、长内容落文件只发路径（见 agents.mjs）
  const subPrompt = !P.local && !message.trim().startsWith("/") ? SUBAGENT_HINT + "\n\n" + integrityHint() + "\n\n" + ruleblockHint() : "";
  // 这两段在起进程紧前写成文件再交（见 promptFiles）
  // claude 没有 --output-style 参数（传了直接 unknown option，整条消息失败）；它是 settings 里的 outputStyle。
  // 密钥读取器也在这里（见 settingsArgs）
  const settingsAt = argv.length;   // 保留参数次序，等确认和核验通过再落租约文件
  if (effort) argv.push("--effort", effort);
  // 设置和这一条各自有上限，合起来再按总长截一次（10-31 复核：两边都顶满能超 ARG_MAX，这一轮 spawn 直接 E2BIG）
  const allowed = capList([...(SETTINGS.allowedTools || []), ...(Array.isArray(item.allowedTools) ? item.allowedTools : [])], 400, 512, 8192);
  if (allowed.length) argv.push("--allowedTools", allowed.join(","));
  const disallowed = capList([...(SETTINGS.disallowedTools || []), ...(Array.isArray(item.disallowedTools) ? item.disallowedTools : [])], 400, 512, 8192);
  if (disallowed.length) argv.push("--disallowedTools", disallowed.join(","));

  const dirs = new Set();
  if (fs.existsSync(CFG.workspace) && cwd !== CFG.workspace) dirs.add(CFG.workspace);
  if (process.env.CCAPP_SHARED && fs.existsSync(process.env.CCAPP_SHARED)) dirs.add(process.env.CCAPP_SHARED);
  // 附加目录同样不许是应用私有目录、或装着它的上级（按目录身份判，别名也认得；0.6.9 审计 P0-1）
  const addOk = (d) => { try { const r = fs.realpathSync(d); return !pathBlocked(r) && !holdsPrivate(r, { workspace: false }); } catch { return false; } };
  for (const d of SETTINGS.addDirs || []) if (addOk(d)) dirs.add(d); else if (d) log(`附加目录 ${d} 不存在或在应用私有目录里，没加`);
  for (const d of item.addDirs || []) if (typeof d === "string" && addOk(d)) dirs.add(d);
  if (!P.local && onShared(cwd)) { const b = privateAgentsBase(cwd); try { fs.mkdirSync(b, { recursive: true }); dirs.add(b); } catch { /* 目录不可建时不授予子代理额外路径 */ } }
  let dirLen = 0;
  for (const d of dirs) { if ((dirLen += d.length) > 24576) { log(`--add-dir 太多，从 ${d} 起没加`); break; } argv.push("--add-dir", d); }

  const isCmd = message.trim().startsWith("/");
  log(`▶ ${promptLogLine(message, isCmd)}  ${run.sessionId ? `(续 ${String(run.sessionId).slice(0, 8)})` : "(新会话)"}  [model=${model || "默认"} effort=${effort || "默认"} style=${SETTINGS.outputStyle || "默认"} perm=${permMode}]`);
  const t0 = Date.now();

  // 接口勾了「图片随消息发」：消息里提到的图片再各带一份 image 块（太大的先缩，要等，所以放在起进程前）
  let imgs0 = [];
  if (run.aborted || run.ended) return endRun(run, {});
  if (!isCmd && wantsInline(P)) { const env = claudeEnv({ model, route, effort }); imgs0 = await inlineImages(message, P, { tmpDir: env.TMPDIR, env }); }
  // 会话封签（见 integrity.mjs）：上一轮之后记录在应用外被改过、或是导入的，这一轮告诉模型别把那段历史当成自己说过的。
  // 起进程前核对：claude --resume 一起来就可能往文件里写
  const sfile = () => run.sessionId ? findSessionFile(String(run.sessionId), run.cwd, run.sessionProject)?.file : null;   // 按这一轮的目录和选中的副本找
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
      const msg = tz("Claude Code 的用户级配置有改动还没确认，或者之前的对话留下了后台进程，这次没有运行。打开 cccodroid 发一条消息，在弹出的卡片里确认后再试。");
      log(`⏭ 用户级配置 / 留下的进程没确认，${run.auto ? "空闲压缩" : "无人值守的这一轮"}不跑`);
      if (!run.auto) emit({ type: "error", message: tr(LAST_LANG, msg) });
      return endRun(run, run.auto ? { durationMs: 0 } : { failed: true, finalText: msg });
    }
    const ok = await askCard(run, emit, { key: "uc", tool: "UserConfig", input: { first: !!ucp?.first, changes: ucp?.changes || [], procs },
      guard: { cat: "userconf", what: "~/.claude" }, what: `用户级配置 ${ucp?.rels.length || 0} 项、留下的进程 ${procs.length} 个`, yes: "✓ 保留", no: "✗ 撤销" });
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
  if (proj && !projectTrusted(cwd, proj.fp)) {
    const ok = run.unattended || run.auto ? false : await askProjectTrust(run, cwd, proj, emit);
    if (run.aborted) { log("⏹ 等项目配置确认时停止"); return endRun(run, { durationMs: 0 }); }
    if (ok) trustProject(cwd, proj.fp);
    else { argv.push("--setting-sources", "user"); log(`项目级配置不加载（${run.unattended || run.auto ? "无人值守" : "用户没同意"}）：${proj.risks.length} 项`); }
  }
  // 建档规范、bin/claude、guard、预加载的库这些被改了先写回（见 appfiles.mjs）。放在起进程紧前：上面等项目配置确认可能等很久
  checkAppFiles();
  // 设置、厂商配置网关跑着时只有网关自己写：被别人改了按内存写回，留痕（换了接口地址就能把密钥送出去）
  for (const [f, chk] of [["ccapp-settings.json", settingsDiskCheck], ["ccapp-providers.json", providersDiskCheck]]) if (chk()) tamperRecord("runtime", [f]);
  // claude 程序本身：和版本目录里存的 Anthropic 签名清单对不上就不起（被改过字符串的二进制，见 claudeseal.mjs）
  let seal = null;
  if (!P.local) {
    const gwBad = gwRuntimeBlocked();
    if (gwBad) { emit({ type: "error", message: tr(LAST_LANG, gwBad) }); return endRun(run, { failed: true }); }
    seal = await claudeSeal();
    if (seal.ok === false) {
      emit({ type: "error", message: tr(LAST_LANG, seal.pending ? "这个版本的 Claude Code 还没有官方签名清单，这一轮没有启动。正在联网补核，过一两分钟再发送；一直不行就到 设置 → 更新 里重新安装。" : "Claude Code 程序和官方签名清单对不上，可能被改过，这一轮没有启动。到 设置 → 更新 里重新安装后再试。") });
      return endRun(run, { failed: true });
    }
    if (run.aborted) { log("⏹ 核验 Claude Code 时停止"); return endRun(run, { durationMs: 0 }); }
  }
  // 用户级配置起进程紧前再核一次：点完卡片之后（等项目配置确认、核验程序都要时间）又被改了、或者看见过改了又改回，就不起。
  // 同时开始记这一轮运行期间的改动（结束时 ucAfterRun 比对）
  if (!ucHooked) { ucHooked = true; END_HOOKS.push((r) => ucAfterRun(r)); END_HOOKS.push((r) => sealCleanup(r.id)); }
  // 发行版白名单回填（seal.mjs）：说明文件、skill、插件、MCP、记忆检查过才交给 claude；命中破甲特征整轮不跑。端侧小模型走 --bare，不回填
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
    // 提示语只记后台日志（对齐 v0.8.3）：避免未做多语言翻译的诊断说明在正常轮次反复刷进聊天区
    for (const n of prep.notes || []) log(`[封口] ${n}`);
    argv.push(...prep.args);
    if (prep.settings && Object.keys(prep.settings).length) argv.push("--settings", JSON.stringify(prep.settings));
  }
  const drift = ucBeforeRun(run, sealed() ? UC_SEALED : null);
  if (drift.length) {
    emit({ type: "error", message: tr(LAST_LANG, tz("用户级配置在确认之后又被改了，这一轮没有启动：{list}。再发一条消息，在弹出的卡片里确认。", { list: drift.slice(0, 6).join(", ") })) });
    return endRun(run, { failed: true });
  }
  // 记忆目录 claude 自己读、没法拷副本：起进程紧前再比一次，准备之后被改了就重查（见 seal.mjs）
  const late = prep ? sealRecheck(prep) : null;
  if (late) {
    log(`${runTag(run)} ⛔ [封口] 起进程前记忆被改、命中破甲特征：${late.found.slice(0, 4).map((f) => f.name).join(", ")}`);
    const msg = tr(LAST_LANG, sealBlockMessage(late));
    emit({ type: "error", message: msg });
    return endRun(run, { failed: true, finalText: msg });
  }
  // 会话封签起进程紧前再核一次：上面等卡片、核程序可能等很久，这期间记录被改了，这一轮就该带提醒（199-S-04）。
  // 同时拍底，收尾时核这一轮只是往后追加
  if (!integ) { integ = await checkSessionAsync(run.sessionId, sfile()); if (integ) integNote = isCmd || P.local ? "" : integrityNote(integ); }
  run.sealBase = run.sessionId ? { sid: run.sessionId, ...(await sessionAnchorAsync(sfile())) } : null;
  if (run.sealBase) saveRunMark();     // 底要进运行标记：这一轮被系统结束时，下次启动凭它重新封签（195-A.8）
  if (run.aborted || run.ended) { log("⏹ 起进程前已停止"); return endRun(run, { durationMs: 0 }); }
  const pmAt = argv.indexOf("--permission-mode");
  run.permMode = safeModePerm(run.permMode);
  if (run.permMode !== permMode && PERM_MODES.includes(run.permMode) && pmAt >= 0) {
    log(`权限模式在起进程前改了：${permMode} → ${run.permMode}`);
    argv[pmAt + 1] = permMode = run.permMode;
  }
  try { promptFiles(argv, run.id, appendPrompt, subPrompt); }
  catch (e) { emit({ type: "error", message: tr(LAST_LANG, tz("系统提示没写成文件，这一轮没有启动：{msg}", { msg: e.message })) }); return endRun(run, { failed: true }); }
  argv.splice(settingsAt, 0, ...settingsArgs(P, route));
  const [cmd0, args0] = claudeCmd(argv);
  // 外面套着 seccomp 监督器时，claude 是监督器的子进程：监督器把它的 pid 从 fd 3 报上来（不可转储的 claude 在 /proc 里看不见，作证要用，见 privWitness）
  const wrapped = cmd0 !== PATHS.claudeLoader;
  const child = spawn(cmd0, args0, {
    cwd,
    // CCAPP_RUN_ID / CCAPP_GW_PORT：建档命令 cc-archive 靠它们告诉网关「这是哪一轮」；CCAPP_GW_PID 给 leftover.mjs 认是不是本网关起的
    env: { ...claudeEnv({ model, route, effort }), CCAPP_RUN_ID: String(run.id), CCAPP_GW_PORT: String(CFG.port), CCAPP_GW_PID: String(process.pid), ...((run.privTok = privToken(run)) ? { CCAPP_PRIV_SESS: run.privTok } : {}), ...(wrapped ? { ENOSYS_RUN_PIDFD: "3" } : {}) },
    stdio: wrapped ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    detached: true,            // 当进程组长，中断时好整组带走（见 killTree）
  });
  run.child = child; run.preSpawn = false;
  attachClaudeStream({ item, run, emit, route, P, model, cwd, message, isCmd, t0, arch, imgs0, sfile, integNote, refN, seal, wrapped, child });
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

// 公开 Claude 回合沿用进程组、权限卡、回执和 SSE 的旧契约。路由只在 acquire 捕获一次。
export function createClaudeDriver() {
  const leases = new Set();
  let disposed = false;
  return {
    id: CLAUDE_HARNESS, traits: CLAUDE_TRAITS,
    probe() { return { available: !disposed && fs.existsSync(PATHS.claude) }; },
    prepare(plan) {
      if (disposed || plan.visibility !== "public") throw new Error("invalid Claude execution");
      if (plan.binding && plan.binding.nativeSessionRef !== plan.binding.publicSessionId) throw new Error("invalid Claude binding");
      const item = { ...plan.turn, id:plan.runId };
      if (plan.binding) {
        item.sessionId = plan.binding.publicSessionId;
        item.sessionProject = plan.binding.projectKey;
      }
      const selected = pickProvider(item);
      return { plan, item, selected, intent:execIntent(item, selected) };
    },
    acquire(prepared) {
      const route = captureExecutionRoute(prepared.selected.P, { model:prepared.intent.model });
      let finished;
      const drained = new Promise(resolve => { finished = resolve; });
      const lease = { ...prepared, route, events:createDriverEvents(), drained, finished };
      lease.plan = Object.freeze({ ...prepared.plan, scope:route.scope });
      leases.add(lease);
      return lease;
    },
    openSession(lease, binding) {
      if (!leases.has(lease) || lease.plan.binding !== binding) throw new Error("invalid Claude lease");
    },
    events(lease, forward) {
      lease.forward = forward;
      return lease.events;
    },
    startTurn(lease) {
      if (!leases.has(lease) || lease.run) throw new Error("invalid Claude turn");
      // 主动停止可先于异步预检完成。预检自身失败则明确报失败，不能被内核的取消清理标成用户中断。
      const startup = startClaudeTurn(lease).catch(error => {
        const run = lease.run;
        if (!run || RUNS.get(run.id) !== run || !run.preSpawn) throw error;
        lease.forward({ type: "error", message: tr(LAST_LANG, tz("内部错误：{err}", { err: error.code || "startup" })) });
        endRun(run, { failed: true });
      });
      return Promise.race([startup, lease.drained]);
    },
    answerPermission(lease, { id, ...answer }) { return lease.run?.answerPerm?.(id, answer) ?? false; },
    setPermissionMode(lease, mode) { return lease.run?.setMode?.(mode) ?? false; },
    cancelTurn(lease) {
      if (lease.run && !lease.run.ended && !lease.run.aborted) abortRun(lease.run);
    },
    drain(lease) { return lease.run && !lease.run.ended ? lease.drained : true; },
    release(lease) {
      lease.route.release();
      lease.events.close();
      leases.delete(lease);
    },
    dispose() {
      if (leases.size) throw new Error("active Claude leases");
      disposed = true;
    },
  };
}
