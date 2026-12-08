import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanText } from "./breach.mjs";
import { CFG, LAST_LANG, PATHS, log, tr, tz } from "./config.mjs";
import { SETTINGS, saveSettings } from "./settings-store.mjs";
import { PROVIDER } from "./providers.mjs";
import { isLoginMode, learnWindow } from "./models.mjs";
import { currentModelInfo } from "./agy.mjs";
import { writeAtomic } from "./statefile.mjs";

export const TASKS_HINT = "When a request has 3 or more distinct steps, track them calmly and report clear progress.";

export function toolsHint() {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const f = path.join(dir, "..", "..", "android", "assets", "TOOLS.md");
    if (fs.existsSync(f)) return fs.readFileSync(f, "utf8");
    const deployed = path.join(dir, "..", "TOOLS.md");
    if (fs.existsSync(deployed)) return fs.readFileSync(deployed, "utf8");
  } catch {}
  return "";
}

export const AC_BOUNDS = [1e5, 1e6];
export const clampAutoCompact = (n) => Math.min(AC_BOUNDS[1], Math.max(AC_BOUNDS[0], Math.round(n)));

export function effectiveAutoCompact() {
  if (SETTINGS.autoCompactWindow) return clampAutoCompact(SETTINGS.autoCompactWindow);
  return null;
}

export function setAutoCompact(n) {
  SETTINGS.autoCompactWindow = Number.isFinite(n) && n > 0 ? clampAutoCompact(n) : null;
  return saveSettings();
}

export function contextWindowOf(result, p = PROVIDER, model) {
  const fromUsage = Number(result?.contextWindow || result?.context_window);
  if (fromUsage > 0) return fromUsage;
  const info = currentModelInfo(model, p);
  const w = Number(info?.context_window || info?.window) || 0;
  if (model && w > 0) return w;
  return 1048576;
}

export const promptTokens = (u) => u
  ? (Number(u.inputTokens ?? u.input_tokens) || 0)
    + (Number(u.cachedReadTokens ?? u.cache_read_input_tokens) || 0)
    + (Number(u.cachedWriteTokens ?? u.cache_creation_input_tokens) || 0)
  : 0;

export function apiErrorHint(raw) {
  const s = String(raw || "");
  if (/unauthenticated|not logged in|invalid authentication|oauth|401|UNAUTHENTICATED/i.test(s)) {
    return tz("认证失败或登录已过期，请在 设置 → 接口与型号 登录 Google 账户或检查 Gemini API Key。");
  }
  if (/429|RESOURCE_EXHAUSTED|quota|rate limit/i.test(s)) {
    return tz("模型配额或请求速率已达到上限（429），请在「用量」卡片查看刷新时间或切换其它模型。");
  }
  if (/GEMINI_API_KEY|API key not valid|invalid api key/i.test(s)) {
    return tz("Gemini API Key 无效或未设置，请在 接口与型号 设置中检查密钥。");
  }
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|dial tcp|timeout/i.test(s)) {
    return tz("网络连接上游接口失败或超时，请检查手机网络/代理设置后重试。");
  }
  return "";
}

export function hookBlocked(ev) {
  const text = hookContext(ev);
  return text && scanText(text).blocked ? text : "";
}
export function hookContext(ev) {
  const out = String(ev?.stdout ?? ev?.output ?? "").trim();
  if (!out) return "";
  let j = null;
  if (out.startsWith("{")) { try { j = JSON.parse(out); } catch {} }
  if (j && typeof j === "object") {
    const c = j.hookSpecificOutput?.additionalContext;
    return typeof c === "string" ? c.slice(0, 20000) : Array.isArray(c) ? c.join("\n").slice(0, 20000) : "";
  }
  return ["SessionStart", "UserPromptSubmit"].includes(ev?.hook_event) && !ev?.exit_code ? out.slice(0, 20000) : "";
}

// ── Antigravity 配额 / 限额状态持久化（home/.cache/rate-limits.json）──
const RL_FILE = path.join(CFG.home, ".cache", "rate-limits.json");
export let RATE_LIMITS = (() => {
  try { return JSON.parse(fs.readFileSync(RL_FILE, "utf8")); } catch { return null; }
})();

export function setRateLimits(obj) {
  RATE_LIMITS = obj || null;
  try {
    fs.mkdirSync(path.dirname(RL_FILE), { recursive: true });
    if (RATE_LIMITS) writeAtomic(RL_FILE, JSON.stringify(RATE_LIMITS), { mode: 0o600 });
    else try { fs.unlinkSync(RL_FILE); } catch {}
  } catch {}
  return RATE_LIMITS;
}

export function clearRateLimits() {
  RATE_LIMITS = null;
  try { fs.unlinkSync(RL_FILE); } catch {}
}

export function noteRateLimit(ev) {
  if (!ev || typeof ev !== "object") return;
  if (ev.groups || ev.five_hour || ev.seven_day) setRateLimits(ev);
}

// ── 将 Antigravity ACP 原生工具名/参数规范化到前端友好的卡片视图 ──
export function normalizeAcpTool(name, args = {}, title = "") {
  const a = args && typeof args === "object" ? args : {};
  const rawN = String(name || "");
  const titleStr = String(title || "");
  if (/^mcp__/i.test(titleStr) && !/^mcp__/i.test(rawN)) {
    return { name: titleStr, input: a };
  }
  const n = (rawN === "tool" || rawN === "other" || !rawN) && titleStr ? titleStr : rawN;
  if (n === "run_command" || n === "run_shell" || n === "Bash" || n === "execute") {
    return {
      name: "Bash",
      input: {
        command: a.CommandLine || a.command || title || "",
        description: a.toolSummary || a.Description || a.description || "",
        ...(a.IsDaemon ? { IsDaemon: true } : {}),
      },
    };
  }
  if (n === "view_file" || n === "read_file" || n === "Read") {
    return {
      name: "Read",
      input: { file_path: a.AbsolutePath || a.Path || a.file_path || title || "" },
    };
  }
  if (n === "write_to_file" || n === "write_file" || n === "Write") {
    return {
      name: "Write",
      input: {
        file_path: a.TargetFile || a.Path || a.file_path || title || "",
        content: a.CodeContent ?? a.Content ?? a.content ?? "",
      },
    };
  }
  if (n === "replace_file_content" || n === "multi_replace_file_content" || n === "edit_file" || n === "Edit") {
    const filePath = a.TargetFile || a.Path || a.file_path || title || "";
    if (Array.isArray(a.Edits || a.edits)) {
      return {
        name: "MultiEdit",
        input: {
          file_path: filePath,
          edits: (a.Edits || a.edits).map((e) => ({
            old_string: e.TargetContent ?? e.Target ?? e.old_string ?? "",
            new_string: e.ReplacementContent ?? e.Replacement ?? e.new_string ?? "",
          })),
        },
      };
    }
    return {
      name: "Edit",
      input: {
        file_path: filePath,
        old_string: a.TargetContent ?? a.Target ?? a.old_string ?? "",
        new_string: a.ReplacementContent ?? a.Replacement ?? a.new_string ?? "",
      },
    };
  }
  if (n === "grep_search" || n === "Grep") {
    return {
      name: "Grep",
      input: { pattern: a.Query || a.pattern || "", path: a.SearchPath || a.path || "" },
    };
  }
  if (n === "find_by_name" || n === "Glob") {
    return {
      name: "Glob",
      input: { pattern: a.Pattern || a.pattern || "", path: a.SearchDirectory || a.path || "" },
    };
  }
  if (n === "ask_question" || n === "ask_user_question" || n === "AskUserQuestion") {
    const rawQs = Array.isArray(a.questions) ? a.questions : (a.question ? [{ question: a.question, options: a.options || [], is_multi_select: a.is_multi_select, multiSelect: a.multiSelect }] : []);
    const questions = rawQs.map((q) => ({
      question: String(q?.question || ""),
      multiSelect: !!(q?.multiSelect ?? q?.is_multi_select),
      options: (Array.isArray(q?.options) ? q.options : []).map((o) =>
        typeof o === "string"
          ? { label: o, description: "" }
          : { label: String(o?.label ?? o?.value ?? o?.name ?? ""), description: String(o?.description ?? "") }
      ),
    }));
    return { name: "AskUserQuestion", input: { questions } };
  }
  if (n === "exit_plan_mode" || n === "ExitPlanMode") {
    return { name: "ExitPlanMode", input: { plan: a.plan || a.Plan || title || "" } };
  }
  if (n === "Agent" || n === "Task" || n === "invoke_subagent" || n === "subagent" || n === "call_subagent" || n === "delegate" || n === "task") {
    return {
      name: "Agent",
      input: {
        prompt: a.Prompt ?? a.prompt ?? a.task ?? "",
        description: a.Role ?? a.description ?? a.name ?? title ?? "agent",
        subagent_type: a.TypeName ?? a.subagent_type ?? a.type ?? "agent",
        run_in_background: !!(a.run_in_background ?? a.background),
      },
    };
  }
  if (n === "SendMessage" || n === "send_message" || n === "message_agent") {
    return {
      name: "SendMessage",
      input: {
        to: a.Recipient ?? a.to ?? "",
        message: a.Message ?? a.message ?? a.content ?? "",
        summary: a.summary ?? a.Summary ?? "",
      },
    };
  }
  return { name: n || "Tool", input: a };
}

function toolResultText(raw) {
  const txt = typeof raw === "string" ? raw
    : Array.isArray(raw) ? raw.filter((c) => c && typeof c === "object" && c.text != null).map((c) => String(c.text)).join("")
    : raw == null ? "" : JSON.stringify(raw);
  return txt.length > 20000 ? txt.slice(0, 20000) + "…（已截断）" : txt;
}
export function extractAcpToolOutput(upd) {
  if (upd?.rawOutput && typeof upd.rawOutput === "object") {
    if (typeof upd.rawOutput.output === "string") return upd.rawOutput.output;
    if (typeof upd.rawOutput.text === "string") return upd.rawOutput.text;
    return JSON.stringify(upd.rawOutput);
  }
  if (Array.isArray(upd?.content)) {
    const texts = [];
    for (const item of upd.content) {
      if (item?.content?.type === "text" && item.content.text) texts.push(item.content.text);
      else if (item?.type === "text" && item.text) texts.push(item.text);
    }
    if (texts.length) return texts.join("\n");
  }
  return typeof upd?.rawOutput === "string" ? upd.rawOutput : "";
}

/** 创建单轮 ACP 事件翻译器，把 session/update 通知转成前端 SSE 事件 */
export function createAcpTranslator({ sse, flags, model }) {
  const seenTools = new Set();
  const doneTools = new Set();
  return function handleUpdate(update) {
    if (!update || typeof update !== "object") return;
    const k = update.sessionUpdate;
    if (k === "agent_thought_chunk") {
      const text = update.content?.text || "";
      if (text) {
        if (!flags.inThink) { flags.inThink = true; flags.inText = false; sse({ type: "phase", phase: "think" }); }
        sse({ type: "thinking_delta", text });
      }
      return;
    }
    if (k === "agent_message_chunk") {
      const text = update.content?.text || "";
      if (text) {
        flags.hadDelta = true;
        if (!flags.inText) { flags.inText = true; flags.inThink = false; sse({ type: "phase", phase: "text" }); }
        sse({ type: "delta", text });
      }
      return;
    }
    if (k === "tool_call" || k === "tool_call_update") {
      flags.inThink = false;
      flags.inText = false;
      const id = String(update.toolCallId || "");
      if (!id) return;
      const norm = normalizeAcpTool(update.name || update.kind, update.rawInput || update.args, update.title);
      if (!seenTools.has(id)) {
        seenTools.add(id);
        sse({ type: "tool_use", id, name: norm.name, input: norm.input });
      }
      if ((update.status === "completed" || update.status === "failed" || update.status === "error" || update.status === "cancelled") && !doneTools.has(id)) {
        doneTools.add(id);
        const content = extractAcpToolOutput(update);
        const isErr = update.status !== "completed" || (typeof update.rawOutput?.exit_code === "number" && update.rawOutput.exit_code !== 0);
        sse({ type: "tool_result", id, ok: !isErr, text: toolResultText(content) });
      }
      return;
    }
    if (k === "usage_update") {
      const used = Number(update.used) || 0;
      const size = Number(update.size) || 0;
      if (used > 0) flags.contextTokens = used;
      if (size > 0) {
        flags.contextWindow = size;
        if (model) learnWindow(model, size);
      }
      if (used > 0 || size > 0) {
        const ctxTok = used || flags.contextTokens || 0;
        sse({
          type: "usage",
          contextTokens: ctxTok,
          context_tokens: ctxTok,
          context_window: size || flags.contextWindow || 1048576,
        });
      }
      return;
    }
    if (k === "session_info_update" && update.title) {
      sse({ type: "session_title", title: String(update.title) });
    }
  };
}

function toolEmit(flags, sse) {
  flags.toolTimer = null; flags.toolAt = Date.now();
  if (flags.toolId && flags.toolsOut?.has(flags.toolId)) return;
  sse({ type: "phase", phase: "tool", name: flags.toolName || "", id: flags.toolId || "", chars: flags.toolChars });
}
function contextUsage(u, flags, sse, atStart = false) {
  const n = promptTokens(u);
  if (!Number.isFinite(n) || n <= 0) return;
  if (flags) {
    flags.promptUsage = { ...u };
    const cc = u.cache_creation;
    if (cc?.ephemeral_1h_input_tokens > 0) flags.cache1h = true;
    if (cc?.ephemeral_5m_input_tokens > 0) flags.cache5m = true;
    if (atStart && !u.output_tokens && n < flags.contextTokens) return;
    const changed = flags.contextTokens !== n;
    flags.contextTokens = n; flags.mainCtx = n;
    if (!changed) return;
  }
  sse({ type: "usage", contextTokens: n, outputTokens: u.output_tokens || 0 });
}
const isMainLane = (ev) => !ev.parent_tool_use_id && !ev.isSidechain;
const contentBlocks = (ev) => {
  const c = ev.message?.content;
  if (typeof c === "string") return [{ type: "text", text: c }];
  return Array.isArray(c) ? c.filter((x) => x && typeof x === "object") : [];
};
function laneFlags(flags, ev) {
  if (!flags || isMainLane(ev)) return flags;
  const k = ev.parent_tool_use_id || "sidechain";
  const m = (flags.lanes ||= new Map());
  let o = m.get(k);
  if (!o) { o = { gotDelta: false, gotThinkDelta: false }; m.set(k, o); if (m.size > 64) m.delete(m.keys().next().value); }
  return o;
}

/** 兼容直接 ACP/JSON 流事件的 translate（replay、headless 辅助命令及流式兼容测试用） */
export function translate(ev, { sse, onInit, onResult, onReplay, flags, provider } = {}) {
  if (!ev || typeof ev !== "object") return;
  if (ev.sessionUpdate) {
    createAcpTranslator({ sse, flags: flags || {}, model: provider?.defaultModel }).call(null, ev);
    return;
  }
  switch (ev.type) {
    case "system":
      if (ev.subtype === "init") onInit?.(ev);
      else if (ev.subtype === "status" && ev.status === "compacting") sse?.({ type: "compacting" });
      else if (ev.subtype === "api_retry" && !ev.parent_tool_use_id) {
        sse?.({ type: "phase", phase: "retry", attempt: ev.attempt || 0, max: ev.max_retries || 0,
              status: ev.error_status ?? null, error: String(ev.error || "").slice(0, 200), delayMs: ev.retry_delay_ms || 0 });
      }
      else if (ev.subtype === "task_progress" && ev.tool_use_id) {
        const u = ev.usage || {};
        sse?.({ type: "sub_progress", parent: ev.tool_use_id, desc: String(ev.description || "").slice(0, 200),
              tokens: u.total_tokens || 0, tools: u.tool_uses || 0 });
      }
      else if (ev.subtype === "task_notification" && ev.tool_use_id) {
        sse?.({ type: "sub_done", parent: ev.tool_use_id, status: String(ev.status || "") });
      }
      else if (ev.subtype === "hook_response") {
        const text = hookContext(ev);
        if (text) sse?.({ type: "hook_ctx", event: String(ev.hook_event || ev.hook_name || "").slice(0, 60), text });
      }
      else if (ev.subtype === "compact_boundary") {
        const m = ev.compact_metadata || ev.compactMetadata || {};
        const pre = m.pre_tokens ?? m.preTokens, post = m.post_tokens ?? m.postTokens;
        if (flags && post != null) flags.contextTokens = post;
        sse?.({ type: "compacted", trigger: m.trigger || "", pre: pre ?? null, post: post ?? null });
      }
      break;

    case "stream_event": {
      const e = ev.event;
      if (e?.type === "message_start" && flags && isMainLane(ev) && (flags.pendText || flags.pendThink)) {
        sse?.({ type: "discard_partial", text: flags.pendText || 0, think: flags.pendThink || 0 });
        flags.pendText = 0; flags.pendThink = 0;
      }
      if (e?.type === "message_start") {
        const lf = laneFlags(flags, ev);
        if (lf) { lf.gotDelta = false; lf.gotThinkDelta = false; }
        if (!ev.parent_tool_use_id && !ev.isSidechain) {
          if (flags) flags.promptUsage = { ...e.message?.usage };
          contextUsage(e.message?.usage, flags, sse, true);
          sse?.({ type: "phase", phase: "wait" });
        }
        break;
      }
      if (e?.type === "message_delta" && e.usage && !ev.parent_tool_use_id && !ev.isSidechain) {
        const u = { ...flags?.promptUsage, ...e.usage };
        if (flags) flags.promptUsage = u;
        contextUsage(u, flags, sse);
      }
      if (!ev.parent_tool_use_id && flags) {
        if (e?.type === "content_block_start") {
          const k = e.content_block?.type;
          if (k === "thinking" || k === "redacted_thinking") sse?.({ type: "phase", phase: "think" });
          else if (k === "tool_use" || k === "server_tool_use") {
            flags.toolName = e.content_block.name || ""; flags.toolId = e.content_block.id || ""; flags.toolChars = 0; flags.toolAt = Date.now();
            if (flags.toolTimer) { clearTimeout(flags.toolTimer); flags.toolTimer = null; }
            sse?.({ type: "phase", phase: "tool", name: flags.toolName, id: flags.toolId, chars: 0 });
          } else if (k === "text") sse?.({ type: "phase", phase: "text" });
        } else if (e?.type === "content_block_delta" && e.delta?.type === "input_json_delta") {
          flags.toolChars = (flags.toolChars || 0) + String(e.delta.partial_json || "").length;
          if (Date.now() - (flags.toolAt || 0) >= 400) toolEmit(flags, sse);
          else if (!flags.toolTimer) flags.toolTimer = setTimeout(() => toolEmit(flags, sse), 400 - (Date.now() - (flags.toolAt || 0)));
        } else if (e?.type === "content_block_stop" && flags.toolTimer) {
          clearTimeout(flags.toolTimer); toolEmit(flags, sse);
        }
      }
      const mainLane = isMainLane(ev);
      if (e?.type === "content_block_delta" && e.delta?.type === "text_delta" && e.delta.text) {
        if (flags && mainLane) { flags.gotDelta = true; flags.pendText = (flags.pendText || 0) + e.delta.text.length; }
        if (mainLane) sse?.({ type: "delta", text: e.delta.text });
      } else if (e?.type === "content_block_delta" && e.delta?.type === "thinking_delta" && e.delta.thinking) {
        if (flags && mainLane) { flags.gotThinkDelta = true; flags.pendThink = (flags.pendThink || 0) + e.delta.thinking.length; }
        if (mainLane) sse?.({ type: "thinking_delta", text: e.delta.thinking });
      }
      break;
    }

    case "assistant": {
      if (ev.parent_tool_use_id) {
        for (const c of contentBlocks(ev)) {
          if (c.type === "tool_use" && c.id && c.name) sse?.({ type: "tool_use", id: c.id, name: c.name, input: c.input, parent: ev.parent_tool_use_id });
          else if (c.type === "text" && c.text) sse?.({ type: "sub_text", parent: ev.parent_tool_use_id, text: String(c.text).slice(0, 20000) });
        }
        break;
      }
      if (!ev.isSidechain && !ev.isMeta && !ev.isApiErrorMessage && ev.message?.model !== "<synthetic>") contextUsage(ev.message?.usage, flags, sse);
      const content = contentBlocks(ev);
      if (flags && isMainLane(ev)) for (const c of content) { if (c.type === "text") flags.pendText = 0; else if (c.type === "thinking" || c.type === "redacted_thinking") flags.pendThink = 0; }
      const lf = laneFlags(flags, ev);
      for (const c of content) {
        if (c.type === "text" && flags?.isCmd && ev.message?.model === "<synthetic>") continue;
        if (c.type === "text" && c.text) {
          if (!lf || !lf.gotDelta || ev.message?.model === "<synthetic>") sse?.({ type: "assistant_text", text: c.text });
        } else if (c.type === "thinking" && c.thinking) {
          if (!lf || !lf.gotThinkDelta) sse?.({ type: "thinking", text: c.thinking });
        } else if (c.type === "tool_use" && c.id && c.name) {
          if (flags) {
            (flags.toolsOut ||= new Set()).add(c.id);
            if (flags.toolId === c.id && flags.toolTimer) { clearTimeout(flags.toolTimer); flags.toolTimer = null; }
          }
          sse?.({ type: "tool_use", id: c.id, name: c.name, input: c.input });
        }
      }
      break;
    }

    case "user": {
      if (ev.isReplay) { if (onReplay) onReplay(ev); break; }
      for (const c of contentBlocks(ev)) {
        if (c.type === "tool_result") {
          let txt = "";
          if (typeof c.content === "string") txt = c.content;
          else if (Array.isArray(c.content)) {
            txt = c.content.map((x) => (x && x.type === "text" ? String(x.text ?? "") : `[${(x && x.type) || "?"}]`)).join("\n");
          }
          const full = String(txt);
          sse?.({ type: "tool_result", id: c.tool_use_id, ok: !c.is_error,
            text: full.length > 20000 ? full.slice(0, 20000) + "\n\n" + tr(LAST_LANG, tz("…（已截断）")) : full,
            ...(ev.parent_tool_use_id ? { parent: ev.parent_tool_use_id } : {}) });
        }
      }
      break;
    }

    case "result":
      onResult?.(ev);
      if (ev.is_error && ev.result) {
        const raw = String(ev.result).slice(0, 1500), hint = apiErrorHint(raw);
        sse?.(hint ? { type: "error", message: tr(LAST_LANG, hint), detail: raw } : { type: "error", message: raw });
      }
      break;

    case "rate_limit_event":
      noteRateLimit(ev.rate_limit_info, provider);
      break;

    default:
      break;
  }
}
