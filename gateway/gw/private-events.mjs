// next 的 Promise 只能异步通知消费者。首读额外提供同步握手检查，允许驱动包装迭代器、
// 原样转交 next() 结果，不要求租约暴露内部队列。后续逐帧读取不登记。
const openingChecks = new WeakMap();
export const openingCheckFor = firstRead => openingChecks.get(firstRead);

// 仅在一次借用内传递数据。这里没有公共事件总线、运行索引或会话存储引用。
// 先订阅再 startTurn，让同步失败和第一帧也能送达。积压超过上限直接失败，不静默丢帧。
export function createDriverEvents({ maxPending = 2048 } = {}) {
  if (!Number.isSafeInteger(maxPending) || maxPending < 1) throw new RangeError("invalid maxPending");
  const pending = [];
  let reader = null, subscribed = false, closed = false, failure = null;
  let terminal = false;
  const end = { done: true, value: undefined };
  function checkOpen() {
    if (failure) throw failure;
    if (terminal) throw new Error("driver stream ended before startTurn");
    if (closed) throw new Error("driver stream closed before run_end");
  }
  function close(error) {
    if (closed) return false;
    closed = true;
    if (error) { pending.length = 0; failure = error; }
    if (reader) {
      if (failure) reader.reject(failure);
      else reader.resolve(end);
      reader = null;
    }
    return true;
  }
  return {
    push(value) {
      if (closed) return false;
      if (value?.type === "run_end") terminal = true;
      if (reader) {
        reader.resolve({ value, done: false });
        reader = null;
      } else {
        if (pending.length >= maxPending) {
          close(new Error("driver event queue full"));
          return false;
        }
        pending.push(value);
      }
      return true;
    },
    close: () => close(null),
    fail: (error) => close(error || new Error("driver event stream failed")),
    [Symbol.asyncIterator]() {
      if (subscribed) throw new Error("driver events already subscribed");
      subscribed = true;
      let first = true;
      function read() {
        if (reader) throw new Error("concurrent driver events read");
        if (pending.length) return Promise.resolve({ value: pending.shift(), done: false });
        if (failure) return Promise.reject(failure);
        if (closed) return Promise.resolve(end);
        return new Promise((resolve, reject) => { reader = { resolve, reject }; });
      }
      return {
        next() {
          const result = read();
          if (first) {
            first = false;
            openingChecks.set(result, checkOpen);
          }
          return result;
        },
        async return() { pending.length = 0; close(null); return end; },
      };
    },
  };
}

// 私有执行只交付一次终态，没有 listen/replay/log 等旁路。失败和取消不返回半截正文。
export class PrivateEventSink {
  #resolve;
  #runId;
  #harnessId;
  #text = "";
  constructor({ runId, harnessId }) {
    this.#runId = runId;
    this.#harnessId = harnessId;
    this.done = new Promise((resolve) => { this.#resolve = resolve; });
  }
  accept(event) {
    if (!this.#resolve || event.runId !== this.#runId || event.harnessId !== this.#harnessId) return false;
    if (event.type === "delta" && typeof event.text === "string") {
      if (this.#text.length + event.text.length > 2 << 20) throw new RangeError("private result too large");
      this.#text += event.text;
    }
    return true;
  }
  settle(outcome) {
    if (!this.#resolve || outcome.runId !== this.#runId || outcome.harnessId !== this.#harnessId) return false;
    const resolve = this.#resolve;
    this.#resolve = null;
    const { status, runId, harnessId } = outcome;
    const summary = { status, runId, harnessId };
    if (status === "completed") summary.result = outcome.result ?? { finalText: this.#text };
    else if (status === "failed") summary.error = "private turn failed";
    this.#text = "";
    resolve(Object.freeze(summary));
    return true;
  }
}
