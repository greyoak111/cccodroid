import { createExecutionPlan } from "./harness-contract.mjs";
import { defaultRegistry } from "./harness-registry.mjs";
import { PrivateEventSink, openingCheckFor } from "./private-events.mjs";

const asyncResult = (value) => typeof value?.then === "function";
const cancelled = Symbol("cancelled");
const message = (error) => String(error?.message || error || "turn failed").slice(0, 1024);

async function bounded(promise, deadline) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("lease cleanup timed out")), Math.max(0, deadline - Date.now()));
    })]);
  } finally { clearTimeout(timer); }
}

// 清理共享一个时间预算。每一步都要尝试，即便前一步同步抛错、拒绝或耗尽了预算。
async function cleanupLease(driver, lease, deadline, { cancel, reason, iterator, error = null }) {
  if (cancel) {
    try { await bounded(driver.cancelTurn(lease, reason), deadline); }
    catch (e) { error ||= message(e); }
  }
  try { if (iterator?.return) await bounded(iterator.return(), deadline); }
  catch (e) { error ||= message(e); }
  try {
    if (await bounded(driver.drain(lease, deadline), deadline) === false) error ||= "lease not drained";
  } catch (e) { error ||= message(e); }
  try { await bounded(driver.release(lease, error || cancel ? "discard" : "reuse"), deadline); }
  catch (e) { error ||= message(e); }
  return error;
}

// 事件归属取自借出的租约。驱动可以省略信封字段，不能为别的轮次投递。
function ownedEvent(plan, value) {
  if (!value || typeof value.type !== "string" || !value.type) throw new Error("invalid driver event");
  for (const key of ["runId", "harnessId", "visibility"]) {
    if (Object.hasOwn(value, key) && value[key] !== plan[key]) throw new Error("driver event owner mismatch");
  }
  if (plan.binding && value.generation != null && value.generation !== plan.binding.generation) {
    throw new Error("stale session generation");
  }
  return { ...value, runId: plan.runId, harnessId: plan.harnessId };
}

export class RunKernel {
  #registry;
  #limit;
  #drainMs;

  constructor({ registry = defaultRegistry, maxParallel = Infinity, drainMs = 5000 } = {}) {
    if (maxParallel !== Infinity && !(Number.isSafeInteger(maxParallel) && maxParallel > 0)) throw new RangeError("invalid maxParallel");
    if (!Number.isSafeInteger(drainMs) || drainMs < 1 || drainMs > 60000) throw new RangeError("invalid drainMs");
    this.#registry = registry;
    this.#limit = maxParallel;
    this.#drainMs = drainMs;
  }
  startPrivate(input, { signal } = {}) {
    return this.start({ ...input, visibility: "private" }, { signal });
  }
  start(input, { onEvent, signal } = {}) {
    const plan = createExecutionPlan(input);
    const { runId, harnessId, visibility } = plan;
    if (signal != null && !(signal instanceof AbortSignal)) throw new TypeError("invalid signal");
    if (this.#registry.activeCount >= this.#limit) throw new Error("harness busy");
    const sink = visibility === "private" ? new PrivateEventSink(plan) : null;
    const send = sink ? (event) => sink.accept(event) : onEvent;
    const grant = this.#registry.reserve(plan);
    const { driver } = grant;
    const controller = new AbortController();
    const stop = controller.signal;
    const cleanupMs = this.#drainMs;
    let markStarted;
    // 公共队列需要区分“已经接管”与“子进程真正退出”。启动收据自身永不产生无人接收的 rejection。
    const ready = new Promise(resolve => { markStarted = resolve; });
    let wake, lease = null, iterator = null, turnActive = false, finishing = false;
    const interrupted = new Promise((resolve) => { wake = resolve; });
    const cancel = (reason = "cancelled") => {
      if (finishing || stop.aborted || !grant.current()) return false;
      controller.abort(reason);
      wake(cancelled);
      return true;
    };
    const externalAbort = () => cancel(signal.reason);
    if (signal?.aborted) externalAbort();
    else signal?.addEventListener("abort", externalAbort, { once: true });
    const canControl = () => turnActive && !finishing && !stop.aborted && grant.current()
      && !sink && this.#registry.supports(harnessId, "toolPermissions");

    // stream-json 的同步推送必须在下一条权限请求前生效。与异步迭代共用归属校验。
    function forward(value) {
      if (finishing || stop.aborted || !grant.current()) return;
      const event = ownedEvent(plan, value);
      if (event.type === "run_end") throw new Error("terminal frame requires iterator");
      if (sink && event.type === "perm_request") throw new Error("private permission request");
      return send?.(event);
    }
    async function listen(firstRead) {
      let read = firstRead;
      while (!finishing && !stop.aborted) {
        const packet = await read;
        if (finishing || stop.aborted || !grant.current()) return cancelled;
        if (packet.done) throw new Error("driver stream closed before run_end");
        const event = ownedEvent(plan, packet.value);
        if (event.type === "run_end") {
          if (!turnActive) throw new Error("driver stream ended before startTurn");
          return event;
        }
        if (sink && event.type === "perm_request") throw new Error("private permission request");
        if (send) await send(event);
        if (!finishing && !stop.aborted) read = iterator.next();
      }
      return cancelled;
    }

    async function execute() {
      let end = null, error = null;
      try {
        stop.throwIfAborted();
        // 同步驱动保持同步进入 startTurn，兼容公共队列开跑时立即占槽的约定。
        const prepared = driver.prepare(plan, stop);
        const ready = asyncResult(prepared) ? await Promise.race([prepared, interrupted]) : prepared;
        stop.throwIfAborted();
        // acquire 是唯一会转移资源所有权的阶段。取消后仍接收迟到的租约并负责释放。
        const acquired = driver.acquire(ready, stop);
        let candidate = acquired;
        if (asyncResult(acquired)) {
          const pending = Promise.resolve(acquired);
          candidate = await Promise.race([pending, interrupted]);
          if (candidate === cancelled) {
            try { candidate = await bounded(pending, Date.now() + cleanupMs); }
            catch (e) {
              // 迟到的租约不能启动、发帧或继续占据已取消的 runId。
              pending.then(value => grant.discardLate(value, late =>
                cleanupLease(driver, late, Date.now() + cleanupMs, { cancel: true, reason: stop.reason })
              )).catch(() => { /* 已取消且无可用收件人，禁止将驱动错误转发到公共通道 */ });
              throw e;
            }
          }
        }
        grant.claim(candidate);
        lease = candidate;
        stop.throwIfAborted();
        // openSession 发出首帧前须已调用 next()。收帧先于开放回合控制权限。
        iterator = driver.events(lease, forward)[Symbol.asyncIterator]();
        const firstRead = iterator.next();
        const checkOpen = openingCheckFor(firstRead);
        const stream = listen(firstRead);
        let started;
        try {
          stop.throwIfAborted();
          const opened = driver.openSession(lease, plan.binding, stop);
          // 握手时流先失败也须清理，不能只等可能永远不返回的 openSession。
          if (asyncResult(opened)) await Promise.race([opened, interrupted, stream]);
          // 同步打开与已兑现的打开回执都可能先于 listen 消费终止帧。标准队列直接检查
          // 生产侧状态；第三方异步迭代器没有同步状态，须让已就绪的读回执先交付。
          if (checkOpen) checkOpen();
          else await Promise.race([stream, interrupted, new Promise(resolve => setImmediate(resolve))]);
          stop.throwIfAborted();
          turnActive = true;
          started = driver.startTurn(lease, plan.turn, stop);
        } catch (e) {
          // 同步打开或启动失败也让下方 Promise.all 接管已在途的收帧异常。
          started = Promise.reject(e);
        }
        const startup = Promise.resolve(started).then(() => markStarted({ ok:true }));
        const result = await Promise.race([Promise.all([stream, startup]), interrupted]);
        if (result !== cancelled && result[0] !== cancelled) end = result[0];
      } catch (e) {
        if (!stop.aborted) error = message(e);
      }
      markStarted({ ok:false, error:sink ? "private turn failed" : error || "cancelled" });
      finishing = true;
      signal?.removeEventListener("abort", externalAbort);
      const aborted = stop.aborted || !!end?.aborted;
      if (end?.failed || end?.isError) error = message(end.error);
      if (lease) {
        error = await cleanupLease(driver, lease, Date.now() + cleanupMs, {
          cancel: !end || aborted, reason: stop.reason ?? "driver failure", iterator, error,
        });
      }
      grant.finish();
      const status = aborted ? "cancelled" : error ? "failed" : "completed";
      const outcome = { runId, harnessId, status };
      if (status === "completed") outcome.result = end?.result;
      if (status === "failed") outcome.error = error;
      if (sink) sink.settle(outcome);
      else if (send) {
        const terminal = { ...(end || {}), type: "run_end", runId, harnessId };
        if (aborted) terminal.aborted = true;
        if (error) { terminal.failed = true; terminal.error = error; }
        try { await send(terminal); }
        catch (e) { return { runId, harnessId, status: "failed", error: message(e) }; }
      }
      return Object.freeze(outcome);
    }
    const done = execute();
    return Object.freeze({
      runId, harnessId, cancel, ready, done: sink?.done ?? done,
      answerPermission: (answer) => canControl() && driver.answerPermission(lease, answer),
      // 保持同步返回值、异步回执与异常原样透传，不能将 { ok:false } 转成真值。
      setPermissionMode: (mode) => canControl() && driver.setPermissionMode(lease, mode),
    });
  }
}

export const createRunKernel = (options) => new RunKernel(options);
export const defaultKernel = createRunKernel();
