import { acpModeOf, log } from "./config.mjs";

const EFFORT_RE = /-(minimal|low|medium|high|xhigh)$/i;

/** Split "gemini-3.1-pro-high" -> { base: "gemini-3.1-pro", suffix: "high" } when configOptions uses base model IDs. */
export function resolveAcpModelValue(configOptions, wantModel, wantEffort) {
  const optList = Array.isArray(configOptions) ? configOptions : [];
  const modelCfg = optList.find((c) => c && c.id === "model");
  const thoughtCfg = optList.find((c) => c && c.id === "thought_level");
  const raw = String(wantModel || "").trim();
  const baseFromRaw = raw.replace(EFFORT_RE, "");
  const suffixFromRaw = (EFFORT_RE.exec(raw)?.[1] || "").toLowerCase();

  let modelVal = raw;
  if (modelCfg?.options?.length && raw) {
    const vals = new Set(modelCfg.options.map((o) => o.value));
    if (vals.has(raw)) modelVal = raw;
    else if (vals.has(baseFromRaw)) modelVal = baseFromRaw;
  } else if (!raw) {
    modelVal = "";
  }

  let eff = String(wantEffort || suffixFromRaw || "").toLowerCase();
  if (eff === "max") eff = "xhigh";
  if (eff === "minimal") eff = "low";
  if (thoughtCfg?.options?.length && eff) {
    const allowed = thoughtCfg.options.map((o) => String(o.value).toLowerCase());
    if (!allowed.includes(eff)) {
      if (eff === "xhigh" && allowed.includes("high")) eff = "high";
      else if (eff === "medium" && allowed.includes("high")) eff = "high";
      else if (eff === "medium" && allowed.includes("low")) eff = "low";
      else eff = "";
    }
  }
  return { modelVal, effortVal: eff };
}

/** Pick ACP authenticate() methodId for the configured provider. */
export function acpAuthMethodOf(provider) {
  if (!provider) return "oauth-personal";
  if (provider.acpAuthMethod) return provider.acpAuthMethod;
  if (provider.login) return provider.enterprise ? "oauth-business" : "oauth-personal";
  if (provider.vertex || provider.authMode === "adc") return "agent-platform";
  return "gemini-api-key";
}

/** Build ACP prompt content blocks from string or gateway content parts. */
export function toAcpPromptBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [{ type: "text", text: String(content || "") }];
  const out = [];
  for (const part of content) {
    if (!part) continue;
    if (part.type === "text" && part.text != null) {
      out.push({ type: "text", text: String(part.text) });
    } else if (part.type === "image" && part.source?.data) {
      out.push({
        type: "image",
        data: String(part.source.data),
        mimeType: String(part.source.media_type || "image/png"),
      });
    } else if (part.type === "image" && part.data) {
      out.push({
        type: "image",
        data: String(part.data),
        mimeType: String(part.mimeType || "image/png"),
      });
    }
  }
  return out.length ? out : [{ type: "text", text: "" }];
}

/**
 * Create a bidirectional NDJSON-RPC 2.0 client over an `agy acp --stdio` child process.
 */
export function createAcpClient(child, { onNotification, onRequest, onStderr, onExit } = {}) {
  let nextId = 1;
  let buf = "";
  let closed = false;
  let replaying = false;
  const pending = new Map();

  const rejectAll = (reason) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  };

  const writeMsg = (obj) => {
    if (closed || !child.stdin?.writable) return false;
    try {
      child.stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  };

  const handleLine = (line) => {
    const s = line.trim();
    if (!s || s[0] !== "{") return;
    let msg;
    try {
      msg = JSON.parse(s);
    } catch {
      return;
    }
    if (msg.id != null && !msg.method && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || JSON.stringify(msg.error));
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.method && msg.id != null) {
      Promise.resolve(onRequest?.(msg)).catch((e) => {
        log(`[ACP] onRequest error (${msg.method}): ${e.message}`);
        replyError(msg.id, -32603, e.message);
      });
      return;
    }
    if (msg.method) {
      onNotification?.(msg, { replaying });
    }
  };

  child.stdout?.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line) handleLine(line);
    }
  });

  child.stderr?.on("data", (chunk) => {
    onStderr?.(chunk.toString("utf8"));
  });

  child.on("close", (code, sig) => {
    closed = true;
    if (buf.trim()) handleLine(buf);
    buf = "";
    rejectAll(`ACP process exited (code=${code}, sig=${sig || "-"})`);
    onExit?.(code, sig);
  });

  child.on("error", (err) => {
    closed = true;
    rejectAll(`ACP spawn error: ${err.message}`);
  });

  const request = (method, params = {}, timeoutMs = 120000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error(`ACP request timeout (${method})`));
      }, timeoutMs)
      : null;
    timer?.unref?.();
    pending.set(id, { resolve, reject, timer });
    if (!writeMsg({ jsonrpc: "2.0", id, method, params })) {
      clearTimeout(timer);
      pending.delete(id);
      reject(new Error(`ACP stdin closed while sending ${method}`));
    }
  });

  const notify = (method, params = {}) => writeMsg({ jsonrpc: "2.0", method, params });

  const replyResult = (id, result = {}) => writeMsg({ jsonrpc: "2.0", id, result });

  const replyError = (id, code = -32603, message = "Error", data = undefined) =>
    writeMsg({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });

  return {
    request,
    notify,
    replyResult,
    replyError,
    isReplaying: () => replaying,
    isClosed: () => closed,
    async initialize({ name = "agydroid", version = "1.0.0" } = {}) {
      return request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
          _meta: { antigravity: { elicitation: true }, elicitation: { form: {} } },
        },
        clientInfo: { name, version },
      }, 30000);
    },
    async authenticate(provider) {
      return request("authenticate", { methodId: acpAuthMethodOf(provider) }, 60000);
    },
    async openSession({ sessionId, cwd, mcpServers = [], additionalDirectories = [], appendSystemPrompt = "", resume = false } = {}) {
      const common = {
        cwd,
        mcpServers,
        ...(additionalDirectories.length ? { additionalDirectories } : {}),
        ...(appendSystemPrompt ? { _meta: { antigravity: { systemPrompt: { append: appendSystemPrompt } } } } : {}),
      };
      if (resume && sessionId) {
        replaying = true;
        try {
          const res = await request("session/load", { sessionId, ...common }, 60000);
          return { sessionId, resumed: true, ...res };
        } finally {
          replaying = false;
        }
      }
      const res = await request("session/new", common, 60000);
      return { resumed: false, ...res };
    },
    async applyConfig({ sessionId, configOptions, model, effort, mode }) {
      const { modelVal, effortVal } = resolveAcpModelValue(configOptions, model, effort);
      let latest = configOptions;
      const setOne = async (configId, value) => {
        if (!value) return;
        try {
          const r = await request("session/set_config_option", { sessionId, configId, value }, 15000);
          if (r?.configOptions) latest = r.configOptions;
        } catch (e) {
          log(`[ACP] set_config_option(${configId}=${value}) skipped: ${e.message}`);
        }
      };
      if (modelVal) await setOne("model", modelVal);
      if (effortVal) await setOne("thought_level", effortVal);
      if (mode) await setOne("mode", acpModeOf(mode));
      return latest;
    },
    async prompt(sessionId, content) {
      return request("session/prompt", { sessionId, prompt: toAcpPromptBlocks(content) }, 0);
    },
    cancel(sessionId) {
      return notify("session/cancel", { sessionId });
    },
    async close(sessionId) {
      if (closed) return;
      if (sessionId) await request("session/close", { sessionId }, 3000).catch(() => {});
      closed = true;
      try { child.stdin?.end(); } catch {}
    },
  };
}
