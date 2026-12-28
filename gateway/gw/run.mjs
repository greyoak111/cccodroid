import { CLAUDE_HARNESS, LOCAL_HARNESS } from "./harness-contract.mjs";
import { defaultRegistry } from "./harness-registry.mjs";
import { defaultKernel } from "./run-kernel.mjs";
import { createClaudeDriver } from "./claude-driver.mjs";
import { createLocalDriver } from "./local-driver.mjs";
import { LLAMA_PORT, LLAMA_KEY } from "./providers.mjs";
export { askCard, CARD, promptFiles } from "./claude-driver.mjs";
export { promptLogLine } from "./claude-stream.mjs";
import { autoTitle } from "./autotitle.mjs";
import { clearInterrupted } from "./queue-journal.mjs";
import { defaultCatalog } from "./session-catalog.mjs";
import { clearQueue, bindRunSession, reserveLane, laneOfItem, sidForItem } from "./queue-lanes.mjs";
import { bindRuntimePorts } from "./runtime-ports.mjs";
import { sessionRunError, privSessionKey, pickProvider, execIntent, lostProvider } from "./execution-plan.mjs";
import { LAST_LANG, log, tr, tz } from "./config.mjs";
import { SETTINGS } from "./settings-store.mjs";
import { RUNS, runList, reserveRun, runFlag, notePublicSession } from "./runs.mjs";
import { SWALLOW_HOOKS } from "./streamfix.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { abortRun, endRun, publishState, runEmit, setPermMode } from "./queue.mjs";
import { ensureLlama } from "./local.mjs";
import { localAddr, witnessMac } from "./access.mjs";
export { sessionRunError, privSessionKey, pickProvider, execIntent, lostProvider };
export { forgetRunSessionState } from "./execution-plan.mjs";
/** 给应用作证（Priv.java chainToken）：发起特权请求的进程往上数，碰到一个看不见的祖先 anc（不可转储的 claude 或网关自己，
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
    const candidates = b.runId ? [RUNS.get(String(b.runId))] : runList().filter(r => r.perms?.has(String(b.id || "")));
    const run = candidates.length === 1 ? candidates[0] : null;
    if (!run || !run.answerPerm) return sendJson(res, 409, { error: "gone", message: tz("这一轮已经结束了") });
    const answer = (id, fields) => run.handle ? run.handle.answerPermission({ id, ...fields }) : run.answerPerm(id, fields);
    if (!answer(String(b.id || ""), {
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
    return sendJson(res, 200, { ok: true, mode: r.mode, wanted: SETTINGS.permissionMode, saved: r.saved, runModes: r.runModes, live: RUNS.size > 0 });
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
    if (b.clearQueue) clearQueue();
    // 带 id 只停那一轮；不带 id（旧前端）停掉全部
    const stop = (run) => { if (run && b.clearQueue) run.dropQueue = true; return abortRun(run, { userStopped: true }); };
    const killed = b.id ? stop(RUNS.get(String(b.id))) : runList().map(stop).some(Boolean);
    if (b.clearQueue) publishState();
    return sendJson(res, 200, { ok: true, killed });
  }
  return NEXT;
}


if (!defaultRegistry.has(CLAUDE_HARNESS)) defaultRegistry.register(createClaudeDriver());
if (!defaultRegistry.has(LOCAL_HARNESS)) defaultRegistry.register(createLocalDriver({
  ensureLlama, port: LLAMA_PORT, key: LLAMA_KEY,
}));

// 保留原 startRun 的同步占槽与异步启动语义，handle.done 仅在真实末帧结算。
export async function startRun(item) {
  // follow 的车道根由原始消息决定，解析后的 sessionId 不能覆盖 n:<root>。
  laneOfItem(item);
  const sid = sidForItem(item);
  const binding = sid ? defaultCatalog.resolve(sid, item.sessionProject || "") : null;
  if (binding && binding.harnessId !== CLAUDE_HARNESS) return startBoundRun(item, binding);
  const handle = defaultKernel.start({ runId:item.id, harnessId:CLAUDE_HARNESS, binding, turn:item }, {
    onEvent({ harnessId, ...event }) {
      const run = RUNS.get(item.id);
      if (run && event.type !== "run_end") runEmit(run, event);
    },
  });
  const run = RUNS.get(item.id);
  if (run && !run.handle) run.handle = handle;
  const ready = await handle.ready;
  if (!ready.ok) throw new Error(ready.error);
}
bindRuntimePorts({ dispatchReserved: startRun });

// 只有网关已绑定的公开地址可分派。客户端不能通过请求体指定驱动或原生引用。
// 驱动只产生标准帧，公开地址、首尾帧、车道、状态和中断快照由队列掌管。
async function startBoundRun(item, binding) {
  const { publicSessionId: sessionId, projectKey: sessionProject, harnessId, generation } = binding;
  const run = {
    id: item.id, cid: item.cid, text: item.message, follow: item.follow, lane: laneOfItem(item),
    sessionId, sessionProject, harnessId, generation, startedAt: Date.now(),
    perms: new Map(), log: [], logBytes: 0, sched: item.sched,
  };
  const unpin = defaultCatalog.pin(binding);
  try {
    reserveRun(run);
    reserveLane(run);
    bindRunSession(run);
    runFlag(true);
    notePublicSession(sessionId, run.text);
    publishState();
    runEmit(run, { type: "run_start", text: run.text, sessionId, cid: run.cid, follow: run.follow, startedAt: run.startedAt });
    let publicText = "";
    const handle = defaultKernel.start({ runId: item.id, harnessId, binding, turn: item, requiredTraits: ["resumableSession"] }, {
      onEvent(event) {
        // 目前公开非 Claude 接缝只接纳文本帧。禁止驱动伪造状态、权限卡和其他会话的首尾。
        if (["delta", "thinking_delta", "text"].includes(event.type) && typeof event.text === "string") {
          if (event.type !== "thinking_delta" && publicText.length < 64 << 10)
            publicText = (publicText + event.text).slice(0, 64 << 10);
          runEmit(run, { type: event.type === "text" ? "assistant_text" : event.type, sessionId, text: event.text });
        }
      },
    });
    run.handle = handle;
    run.readyAbort = { abort: () => handle.cancel() };
    const done = await handle.done;
    if (done.status === "cancelled") run.aborted = true;
    if (done.status === "failed" && !run.aborted) {
      runEmit(run, { type: "error", message: tr(LAST_LANG, tz("内部错误：{err}", { err: harnessId })) });
    }
    if (done.status === "completed" && !run.aborted) {
      clearInterrupted(run);
      if (!run.sched) autoTitle(sessionId, null, null, null, sessionProject);
    }
    endRun(run, {
      durationMs: Date.now() - run.startedAt,
      ...(done.status === "completed" && publicText ? { resultText: publicText } : {}),
      ...(done.status === "failed" ? { failed: true } : {}),
    });
  } catch (e) {
    if (RUNS.get(run.id) === run && !run.ended) {
      runEmit(run, { type: "error", message: tr(LAST_LANG, tz("内部错误：{err}", { err: harnessId })) });
      endRun(run, { durationMs: Date.now() - run.startedAt, failed: true });
    }
    throw e;
  } finally { unpin(); }
}
