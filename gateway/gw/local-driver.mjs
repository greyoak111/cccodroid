import { request } from "node:http";
import { LOCAL_HARNESS } from "./harness-contract.mjs";
import { createDriverEvents } from "./private-events.mjs";

// llama-server 已有 /v1/messages。固定 IPv4 回环和路径，拒绝跟随重定向，调用方不能指定地址或头。
// 只做纯文本单轮对话；旧的自定义工具模式仍归原有路径。
function send(port, key, body, signal) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1", port, method: "POST", path: "/v1/messages", signal, agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body),
        "anthropic-version": "2023-06-01", accept: "text/event-stream", "x-api-key": key },
    }, resolve);
    req.once("error", reject);
    req.setTimeout(3000000, () => req.destroy(new Error("local model timed out")));
    req.end(body);
  });
}

async function* frames(res) {
  let pending = "", received = 0;
  const parse = (block) => {
    const data = block.split(/\r?\n/).filter((s) => s.startsWith("data:")).map((s) => s.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return null;
    try { return JSON.parse(data); }
    catch { throw new Error("invalid local model event"); }
  };
  res.setEncoding("utf8");
  for await (const chunk of res) {
    received += Buffer.byteLength(chunk);
    if (received > 16 << 20) throw new Error("local response too large");
    pending += chunk;
    const parts = pending.split(/\r?\n\r?\n/);
    pending = parts.pop();
    if (pending.length > 1 << 20) throw new Error("local event too large");
    for (const block of parts) {
      const frame = parse(block);
      if (frame) yield frame;
    }
  }
  if (pending) {
    const frame = parse(pending);
    if (frame) yield frame;
  }
}

async function readReply(res, events, model) {
  if (res.statusCode !== 200 || !/^text\/event-stream(?:\s*;|$)/i.test(res.headers["content-type"] || "")) {
    res.destroy();
    throw new Error("local model rejected stream (" + res.statusCode + ")");
  }
  let text = "", started = false, stopReason = null;
  const usage = {};
  for await (const frame of frames(res)) {
    if (frame.type === "ping") continue;
    if (frame.type === "error") throw new Error("local model error");
    if (frame.type === "message_start") {
      if (started) throw new Error("duplicate local message");
      started = true;
    }
    if (!started) throw new Error("missing local message_start");
    const counts = frame.message?.usage ?? frame.usage;
    for (const key of ["input_tokens", "output_tokens"]) {
      if (Number.isSafeInteger(counts?.[key]) && counts[key] >= 0) usage[key] = counts[key];
    }
    if (frame.type === "message_delta" && typeof frame.delta?.stop_reason === "string") stopReason = frame.delta.stop_reason;
    if (frame.type === "message_stop") {
      if (!text || stopReason === "tool_use") throw new Error("incomplete local text");
      return { finalText: text, servedModel: model, stopReason, usage };
    }
    if (!["content_block_start", "content_block_delta"].includes(frame.type)) continue;
    const block = frame.content_block ?? frame.delta;
    if (!block || block.type === "tool_use" || block.type === "input_json_delta") throw new Error("local tools disabled");
    if (["text_delta", "text"].includes(block.type) && typeof block.text === "string") {
      text += block.text;
      if (text.length > 2 << 20) throw new Error("local text too large");
      if (block.text) events.push({ type: "delta", text: block.text });
    } else if (["thinking_delta", "thinking"].includes(block.type) && typeof block.thinking === "string") {
      if (block.thinking) events.push({ type: "thinking_delta", text: block.thinking });
    }
  }
  throw new Error("missing local message_stop");
}

// 装配方传入 local.mjs 的 ensureLlama 和 providers 的端口、专用密钥。
// 不导入公共队列，既有的模型校验、加载互斥、活性检查仍由 ensureLlama 管理。
export function createLocalDriver({ ensureLlama, port, key } = {}) {
  if (typeof ensureLlama !== "function" || !Number.isInteger(port) || port < 1 || port > 65535 ||
    typeof key !== "string" || !key || /[\r\n]/.test(key)) throw new TypeError("invalid local runtime");
  const leases = new Set();
  let disposed = false;
  const abort = (lease) => {
    lease.run.aborted = true;
    lease.controller.abort();
    lease.events.close();
  };
  return {
    id: LOCAL_HARNESS,
    traits: { readOnlyReview: true, usageReceipts: true },
    probe() { return { available: !disposed }; },
    prepare(plan) {
      if (disposed) throw new Error("local driver disposed");
      const { message, model } = plan.turn;
      if (typeof message !== "string" || !message.trim() || message.length > 2000000 ||
        (model != null && typeof model !== "string")) throw new TypeError("invalid local turn");
      if (plan.binding?.nativeSessionRef) throw new Error("local session resume unsupported");
      return plan;
    },
    acquire(plan) {
      const events = createDriverEvents();
      const localNote = (key, text) => events.push({ type: "note", key, text });
      const run = { aborted: false, ended: false, localNote };
      const lease = { plan, events, run, controller: new AbortController() };
      leases.add(lease);
      return lease;
    },
    openSession(lease, binding) {
      if (binding?.nativeSessionRef || !leases.has(lease)) throw new Error("invalid local lease");
    },
    events(lease) { return lease.events; },
    startTurn(lease, turn, signal) {
      if (!leases.has(lease) || lease.running) throw new Error("invalid local turn");
      const { run, events, controller } = lease;
      lease.running = (async () => {
        const model = await ensureLlama(turn.model || "", run.localNote, run);
        signal.throwIfAborted();
        controller.signal.throwIfAborted();
        if (!model?.id || (turn.model && turn.model !== model.id)) throw new Error("local model mismatch");
        const body = JSON.stringify({ model: model.id, stream: true, max_tokens: 2048,
          messages: [{ role: "user", content: turn.message }] });
        const response = await send(port, key, body, controller.signal);
        const result = await readReply(response, events, model.id);
        events.push({ type: "run_end", result });
        events.close();
      })();
      return lease.running;
    },
    answerPermission() { return false; },
    setPermissionMode() { return false; },
    cancelTurn(lease) { abort(lease); },
    async drain(lease) { if (lease.running) await lease.running; },
    release(lease) {
      lease.run.ended = true;
      lease.events.close();
      lease.controller.abort();
      leases.delete(lease);
    },
    dispose() {
      disposed = true;
      for (const lease of leases) abort(lease);
    },
  };
}
