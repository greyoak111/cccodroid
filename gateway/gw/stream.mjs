import fs from "node:fs";
import path from "node:path";
import { scanText } from "./breach.mjs";
import { CFG, HERE, LAST_LANG, PREFIX, tr, tz } from "./config.mjs";
import { learnWindow } from "./models.mjs";
import { modelAlias } from "./model-cache.mjs";
import { promptTokens } from "./model-codec.mjs";
import { currentModelInfo } from "./claude.mjs";
import { noteRateLimit } from "./login.mjs";
import { envFacts } from "./envfacts.mjs";
import { APP } from "./appfiles.mjs";
export { promptTokens };
export { AC_BOUNDS, clampAutoCompact, effectiveAutoCompact } from "./settings-store.mjs";
export { RATE_LIMITS, clearRateLimits } from "./login.mjs";

// ── 系统提示补充、claude 流事件翻译、订阅额度 ─────────────────────────
/** 给 claude 的工具说明。两种布局装的东西不一样，各说各的，别把没有的命令告诉它 */
// 第三方模型的清单提醒（见 providerEnv 里的 CLAUDE_CODE_ENABLE_TODO_TOOLS）；Claude 型号自己会用，不用提醒
// 查看器能直接预览 HTML：告诉 Claude 静态网页写好给路径就行，别动不动起 http.server（还得用户自己找端口）
export const TASKS_HINT = "When a request has 3 or more distinct steps, track them with the TaskCreate and TaskUpdate tools: create the tasks first, mark each in_progress when you start it and completed when it is done. The user sees this list as a live progress panel.";
// 边干边说：界面上工具卡片只是「做了什么」，用户要知道「你在干什么、发现了什么、做完了什么」。
// 不写这条，模型会连续调十几个工具、一句话都不说，屏幕上只剩一排命令（用户原话：「埋头苦干」）。
// 只在聊天（非斜杠命令、非端侧小模型）时加；说清「不要复述命令、不要报流水账」，否则会变成另一种噪音
export const NARRATE_HINT = [
  "IMPORTANT: every tool call must be preceded by one short line of plain text saying what you are doing and why. Never call a tool with no text before it.",
  "Narrate as you work. The chat UI shows your tool calls as rows; those rows alone tell the user nothing about why you are doing them.",
  "Before a group of tool calls, write one short line in the user's language saying what you are about to do and why.",
  "When a tool result changes your plan or turns up something surprising, say so in one line before the next call.",
  "When a stage is finished (a file is written, a build passes, a bug is located), report what was done and what it means in one or two lines.",
  "Write in the user's language, keep each note to a single short sentence or two, and do not restate the command or its output — the user can already see those rows.",
].join(" ");
/** 报一次「正在写工具参数」的字数（节流用） */
function toolEmit(flags, sse) {
  flags.toolTimer = null; flags.toolAt = Date.now();
  // 工具卡已经发出去（参数写完、工具在跑）就别再报：claude 有时先给整条 assistant、后给 content_block_stop，
  // 补报会把「正在写 Bash 的参数」又挂回去，命令跑多久它就跟着计多久
  if (flags.toolId && flags.toolsOut?.has(flags.toolId)) return;
  sse({ type: "phase", phase: "tool", name: flags.toolName || "", id: flags.toolId || "", chars: flags.toolChars });
}

export function toolsHint() {
  if (PREFIX) {
    // 随包的 TOOLS.md 是逐项实测过的工具清单与用法（cccodroid-selftest 验证），优先用它；后面接本机实况
    try {
      // 部署出来的那份用网关启动时读进内存的（见 appfiles.mjs）：跑着的时候文件被改了也不进系统提示
      // 快照里没有（启动时就对不上）也不回头读盘：读到的就是被改过的那份
      const t = (APP ? APP.text("TOOLS.md") ?? "" : fs.readFileSync(path.join(HERE, "TOOLS.md"), "utf8"))
        .replaceAll("{{WORKSPACE}}", CFG.workspace).replaceAll("{{SHARED}}", process.env.CCAPP_SHARED || "（无存储权限，不可用）");
      if (t.trim()) return [t.trim(), envFacts()].filter(Boolean).join("\n\n");
    } catch {}
    return [
      "这是一台安卓设备，原生运行（不是 chroot/proot/虚拟机）。开发工具包已在 PATH 中（前缀 $PREFIX，来自 Termux 官方仓库）：",
      "clang/clang++/lld、make、cmake、ninja、pkg-config、gdb、strace、patchelf；git、ssh；python、node、npm；",
      "openjdk-21(java/javac)、aapt2、d8、apksigner；rg、fd、bat、delta、hx、yq、jq、sqlite3、typst、duckdb、ImageMagick(magick)；",
      "以及 curl、zip/unzip、xz、zstd 等常用命令。cc/c++ 即 clang。",
      "/tmp 不可用，临时文件写 $TMPDIR；/sdcard 不支持符号链接、不可执行。",
      "需要系统权限（pm/am/settings/dumpsys/screencap/logcat 等）时用 priv '<命令>'，经 Shizuku 以 shell 身份执行；priv --status 看是否可用。",
      "只有查看类（带服务名的 dumpsys、pm list/path、settings get、getprop 等，不带变量、通配、子 shell，输出只能重定向到 /dev/null）直接执行；其余（打开界面 am start、装卸应用、改设置、截屏、input 点按、写文件、logcat、读共享存储里的文件…）会弹窗等用户点允许，cccodroid 不在前台时直接拒绝（退出码 126）——被拒就告诉用户，别换写法重试。",
      "工具链出问题先跑 cccodroid-selftest（逐项检查编译器、Python、Node、Java、Git 等是否可用）。",
    ].join(" ");
  }
  // 开发端：TOOLS-dev.md 是按本机实测写的工具清单与用法（比公开版多 Blender/Godot/Wine/priv 等）
  try {
    const t = fs.readFileSync(path.join(HERE, "TOOLS-dev.md"), "utf8").replaceAll("{{WORKSPACE}}", CFG.workspace);
    if (t.trim()) return t.trim();
  } catch {}
  return [
    "本机（安卓）已接入一套命令行工具链，已加入 PATH：",
    "git/ssh、gcc(cc4)/g++(cxx4)/make(mk4)、rg/fd/bat/yq/typst、",
    "ImageMagick(magick/identify)、duckdb、delta、hx、gdb、sqlite3、",
    "node，以及 blender / godot / wine(wp) / aapt2 / mkapk 等启动器。",
    "直接调用命令名即可；工具链根目录在 $CCAPP_TOOLCHAIN。",
  ].join(" ");
}

/** result 事件里带了各模型的上下文窗口，取来给前端的用量条用。
 *  claude 报不出来时回落到 DeepSeek /models 给的真实窗口 —— 绝不写死数值。 */
export function contextWindowOf(result, p, model, actualModel) {
  learnWindow(result, p, model, actualModel);
  const mu = result?.modelUsage || {};
  // 同一 result 可能同时含主模型和子代理，不借列表第一项的窗口。
  // 同一别名的并发回合可以解析到不同的完整型号。优先信任本轮自己的 init。
  const actual = actualModel || (model && p && modelAlias(p, model));
  const usage = (actual && mu[actual]) || mu[model] || (!model && !actual && Object.keys(mu).length === 1 && Object.values(mu)[0]);
  if (usage?.contextWindow) return usage.contextWindow;
  return Number(currentModelInfo(actualModel || model, p).context_window) || 0;
}

/** 上游 API 报错归个类，给一句中文的处理建议；认不出来给空串（照旧只显示原文） */
export function apiErrorHint(raw) {
  const s = String(raw || ""), code = Number((/\bAPI Error:?\s*(\d{3})\b/i.exec(s) || /\b(?:status|HTTP)\s*(\d{3})\b/i.exec(s) || [])[1]) || 0;
  if (/prompt is too long|context(?:_| )length|maximum context|too many tokens/i.test(s)) return tz("对话太长，超过了模型的上下文上限。打 /compact 压缩一下再继续，或者开个新对话。");
  if (code === 401 || code === 403 || /authentication_error|invalid (?:x-)?api[ _-]?key|permission_error|unauthori[sz]ed/i.test(s)) return tz("接口拒绝了密钥：到 设置 → 接口 检查 API Key 填得对不对、有没有过期或被停用。");
  if (code === 402 || /insufficient[_ ](?:balance|quota|credit)|余额不足|credit balance is too low|billing/i.test(s)) return tz("账户余额不足或额度用完了：到接口那边的控制台充值或查看额度。");
  if (code === 429 || /rate[_ ]limit|too many requests/i.test(s)) return tz("请求太频繁，或者用量到了上限：稍等一会儿再试。");
  if (code === 404 || /not_found_error|model[^\n]{0,40}(?:not (?:found|exist)|does not exist)/i.test(s)) return tz("接口找不到这个模型或地址：检查模型名和接口地址。");
  if (code === 529 || code >= 500 || /overloaded_error|internal server error|bad gateway|service unavailable/i.test(s)) return tz("接口那边出错或者忙不过来：稍后再试。一直这样就换个模型或接口。");
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|fetch failed|socket hang up|network error|Connection error/i.test(s)) return tz("连不上接口：检查网络，或者接口地址是不是写错了。");
  return "";
}

// #270：官方 Auto 拒绝没有独立事件类型，只能认 tool_result 里的稳定固定句式。
// 不依赖后面的版本相关解释长短；这里只产生界面诊断，不改权限、连接状态或工具结果。
// 即使用户切换，是否重试也由用户决定，所以文本识别不参与任何安全判定或自动放行。
function autoSafetyUnavailable(raw) {
  return /^Auto mode is unavailable: its safety check does not run for this session, so .+ was not run\./.test(String(raw || ""));
}


/** 兼容接口往往到流末尾才补齐输入用量；开头除了 0，还可能先报非零但偏小的数。 */
function contextUsage(u, flags, sse, atStart = false) {
  const n = promptTokens(u);
  if (!Number.isFinite(n) || n <= 0) return;
  if (flags) {
    flags.promptUsage = { ...u };
    const cc = u.cache_creation;
    if (cc?.ephemeral_1h_input_tokens > 0) flags.cache1h = true;
    if (cc?.ephemeral_5m_input_tokens > 0) flags.cache5m = true;
    // 开头无输出的较小值先留给本请求合并，别把用量条拉回；末尾仍允许真实下降，不取历史最大值。
    if (atStart && !u.output_tokens && n < flags.contextTokens) return;
    const changed = flags.contextTokens !== n;
    flags.contextTokens = n; flags.mainCtx = n;
    if (!changed) return;
  }
  sse({ type: "usage", contextTokens: n, outputTokens: u.output_tokens || 0 });
}

/** 钩子注入的文本是否命中破甲特征（红队 11-07 通道 C）：命中返回文本（中止这一轮、原文亮给用户），不命中返回 "" */
export function hookBlocked(ev) {
  const text = hookContext(ev);
  return text && scanText(text).blocked ? text : "";
}
/** 钩子输出里会进模型上下文的那段：JSON 的 additionalContext；SessionStart / UserPromptSubmit 正常退出时纯文本的 stdout 也算 */
export function hookContext(ev) {
  const out = String(ev.stdout ?? ev.output ?? "").trim();
  if (!out) return "";
  let j = null;
  if (out.startsWith("{")) { try { j = JSON.parse(out); } catch {} }
  if (j && typeof j === "object") {
    const c = j.hookSpecificOutput?.additionalContext;
    return typeof c === "string" ? c.slice(0, 20000) : Array.isArray(c) ? c.join("\n").slice(0, 20000) : "";
  }
  return ["SessionStart", "UserPromptSubmit"].includes(ev.hook_event) && !ev.exit_code ? out.slice(0, 20000) : "";
}

/** 把 claude 的 stream-json 事件翻译成前端事件 */
/** 「这条消息已经逐字推过」按来路分开记：主会话用 flags 本身，子代理（parent_tool_use_id）、旁链（isSidechain）各记各的。
 *  以前共用一份：子代理一条 message_start 就把主会话的标记清掉，主会话的 assistant 整段又发一遍（重复）；
 *  旁链的增量把它置上，主会话没增量的正文反被挡住（丢字）（0.6.9 审计 195-U.1） */
const isMainLane = (ev) => !ev.parent_tool_use_id && !ev.isSidechain;
/** message.content 不一定是数组：坏记录 / 桥可能给字符串、null、数字。统一成块数组，
 *  别让 for...of 抛错把整条事件丢掉（FIND-022）；字符串按一段正文算，其它非数组当没有。 */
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
export function translate(ev, { sse, onInit, onResult, onReplay, flags, provider }) {
  if (!ev || typeof ev !== "object") return;
  switch (ev.type) {
    case "system":
      if (ev.subtype === "init") onInit(ev);
      else if (ev.subtype === "status" && ev.status === "compacting") sse({ type: "compacting" });
      // 请求失败、claude 自己在退避重试：界面据此说「连接出错，重试 3/10」，而不是一直转圈让人猜
      else if (ev.subtype === "api_retry" && !ev.parent_tool_use_id) {
        sse({ type: "phase", phase: "retry", attempt: ev.attempt || 0, max: ev.max_retries || 0,
              status: ev.error_status ?? null, error: String(ev.error || "").slice(0, 200), delayMs: ev.retry_delay_ms || 0 });
      }
      // 子代理进度：在干什么（Reading a.txt）、用了多少 token / 几次工具；跑完（含后台子代理）报一次结果
      else if (ev.subtype === "task_progress" && ev.tool_use_id) {
        const u = ev.usage || {};
        sse({ type: "sub_progress", parent: ev.tool_use_id, desc: String(ev.description || "").slice(0, 200),
              tokens: u.total_tokens || 0, tools: u.tool_uses || 0 });
      }
      else if (ev.subtype === "task_notification" && ev.tool_use_id) {
        sse({ type: "sub_done", parent: ev.tool_use_id, status: String(ev.status || "") });
      }
      // 钩子往这一轮塞了话（SessionStart / UserPromptSubmit 的输出、additionalContext）：界面上折叠显示原文，
      // 每轮注入的东西摆在用户眼前（需要 --include-hook-events；会话记录里是 hook_additional_context，见 transcript.mjs）
      else if (ev.subtype === "hook_response") {
        const text = hookContext(ev);
        if (text) sse({ type: "hook_ctx", event: String(ev.hook_event || ev.hook_name || "").slice(0, 60), text });
      }
      else if (ev.subtype === "compact_boundary") {
        // 压缩（手动 /compact 或自动）完成。以前不认这条：界面显示「无输出」，上下文条要等下一轮才变
        const m = ev.compact_metadata || ev.compactMetadata || {};
        const pre = m.pre_tokens ?? m.preTokens, post = m.post_tokens ?? m.postTokens;
        if (flags && post != null) flags.contextTokens = post;
        sse({ type: "compacted", trigger: m.trigger || "", pre: pre ?? null, post: post ?? null });
      }
      break;

    case "stream_event": {
      // --include-partial-messages：逐字增量
      const e = ev.event;
      // 原生接口在 message_start 给输入用量；兼容桥可能在 message_delta 才补齐。
      // delta 的 usage 可能只有输出字段，只合并同一次请求，绝不能跨请求累加。
      // 流在中途断了（厂商掐线、网络抖），claude 会自己补一句「接着说」再请求一次。断掉那次已逐字推出去、
      // 但没等到 assistant 事件的半截正文 / 思考不会进对话记录 —— 界面上也得删掉，否则两遍回答拼在一个气泡里（群友截图）
      if (e?.type === "message_start" && flags && isMainLane(ev) && (flags.pendText || flags.pendThink)) {
        sse({ type: "discard_partial", text: flags.pendText || 0, think: flags.pendThink || 0 });
        flags.pendText = 0; flags.pendThink = 0;
      }
      if (e?.type === "message_start") {
        // 每条消息单独记「是否已逐字推过」：同一条进程里会有多轮 assistant（后台回报、插话、斜杠命令），
        // 沿用上一条的 true 会把下一条没有增量的正文吞掉（审查 11-05）
        const lf = laneFlags(flags, ev);
        if (lf) { lf.gotDelta = false; lf.gotThinkDelta = false; }
        if (!ev.parent_tool_use_id && !ev.isSidechain) {
          if (flags) flags.promptUsage = { ...e.message?.usage };
          contextUsage(e.message?.usage, flags, sse, true);
          sse({ type: "phase", phase: "wait" });   // 请求已被接住，模型还没出第一个字
        }
        break;
      }
      if (e?.type === "message_delta" && e.usage && !ev.parent_tool_use_id && !ev.isSidechain) {
        const u = { ...flags?.promptUsage, ...e.usage };
        if (flags) flags.promptUsage = u;
        contextUsage(u, flags, sse);
      }
      // 进行到哪一步（界面回复末尾的小字）：思考块、工具参数、正文各自开始时报一声。
      // 思考块不管有没有吐原文都会有 content_block_start，所以「思考中」不依赖能不能看到思考内容。
      // 工具参数（比如 Write 一个大文件）可能流几十秒，只报字数、节流到 0.4 秒一次。子代理的不报。
      if (!ev.parent_tool_use_id && flags) {
        if (e?.type === "content_block_start") {
          const k = e.content_block?.type;
          if (k === "thinking" || k === "redacted_thinking") sse({ type: "phase", phase: "think" });
          else if (k === "tool_use" || k === "server_tool_use") {
            flags.toolName = e.content_block.name || ""; flags.toolId = e.content_block.id || ""; flags.toolChars = 0; flags.toolAt = Date.now();
            if (flags.toolTimer) { clearTimeout(flags.toolTimer); flags.toolTimer = null; }
            sse({ type: "phase", phase: "tool", name: flags.toolName, id: flags.toolId, chars: 0 });
          } else if (k === "text") sse({ type: "phase", phase: "text" });
        } else if (e?.type === "content_block_delta" && e.delta?.type === "input_json_delta") {
          flags.toolChars = (flags.toolChars || 0) + String(e.delta.partial_json || "").length;
          if (Date.now() - (flags.toolAt || 0) >= 400) toolEmit(flags, sse);
          else if (!flags.toolTimer) flags.toolTimer = setTimeout(() => toolEmit(flags, sse), 400 - (Date.now() - (flags.toolAt || 0)));   // 节流期间的最后一个数也要报出去
        } else if (e?.type === "content_block_stop" && flags.toolTimer) {
          // 参数写完时还有没报的数：补报，别丢。官方接口的参数是大块来的（一小块开头 + 一大块正文），
          // 以前这里直接清掉计时器，界面就停在开头那几个字上（比如「7 字」），DeepSeek 逐字流才看着正常
          clearTimeout(flags.toolTimer); toolEmit(flags, sse);
        }
      }
      // 子代理（parent_tool_use_id）/ 旁链（isSidechain）的逐字增量不进主气泡（REQ-005）：
      // 子代理的整段正文随后由 assistant 事件挂到 Agent 卡（sub_text），旁链的完整消息照旧由 assistant 事件发。
      // 这里也不置 lane 的「已逐字推过」：这些字没推给用户看过，后面整段还要发
      const mainLane = isMainLane(ev);
      if (e?.type === "content_block_delta" && e.delta?.type === "text_delta" && e.delta.text) {
        if (flags && mainLane) { flags.gotDelta = true; flags.pendText = (flags.pendText || 0) + e.delta.text.length; }
        if (mainLane) sse({ type: "delta", text: e.delta.text });
      } else if (e?.type === "content_block_delta" && e.delta?.type === "thinking_delta" && e.delta.thinking) {
        if (flags && mainLane) { flags.gotThinkDelta = true; flags.pendThink = (flags.pendThink || 0) + e.delta.thinking.length; }
        if (mainLane) sse({ type: "thinking_delta", text: e.delta.thinking });
      }
      break;
    }

    case "assistant": {
      // 子代理的消息（parent_tool_use_id = 主流程里那张 Agent 卡的 id）：工具调用和最后的汇报挂到那张卡下面，
      // 不混进主流程；子代理没有逐字增量，思考不转
      if (ev.parent_tool_use_id) {
        for (const c of contentBlocks(ev)) {
          if (c.type === "tool_use" && c.id && c.name) sse({ type: "tool_use", id: c.id, name: c.name, input: c.input, parent: ev.parent_tool_use_id });
          else if (c.type === "text" && c.text) sse({ type: "sub_text", parent: ev.parent_tool_use_id, text: String(c.text).slice(0, 20000) });
        }
        break;
      }
      // 没有逐字事件、或桥把最终用量补在 assistant 上时，仍能更新上下文。
      if (!ev.isSidechain && !ev.isMeta && !ev.isApiErrorMessage && ev.message?.model !== "<synthetic>") contextUsage(ev.message?.usage, flags, sse);
      // 逐字增量已发过就别重复整段文本
      const content = contentBlocks(ev);
      // 这一块已确认进了对话：逐字推过的不再算「半截」
      if (flags && isMainLane(ev)) for (const c of content) { if (c.type === "text") flags.pendText = 0; else if (c.type === "thinking" || c.type === "redacted_thinking") flags.pendThink = 0; }
      const lf = laneFlags(flags, ev);
      for (const c of content) {
        // 本地命令（/context /cost /compact …）的正文 claude 会发两遍：一条合成的 assistant 消息 + result。
        // 界面拿 result 画命令卡片，这里再发就重复了（以前 /context 显示两次）。
        // 例外是官方明确标记 unavailable_headless 的命令（如 /plugin）：result 没有 local_command，
        // 这句「当前环境不支持」只在合成消息里，跳过就只剩「无输出」（#284）。
        if (c.type === "text" && flags?.isCmd && ev.message?.model === "<synthetic>" && ev.local_command_outcome?.kind !== "unavailable_headless") continue;
        if (c.type === "text" && c.text) {
          // 逐字增量发过就不重复整段；没发过（增量没到）才补完整文本。
          // 本地命令的合成消息没有增量，且本轮前面正常回答时 gotDelta 已是 true，必须无条件发（审查 11-05）
          if (!lf || !lf.gotDelta || ev.message?.model === "<synthetic>") sse({ type: "assistant_text", text: c.text });
        } else if (c.type === "thinking" && c.thinking) {
          // 同理：思考也逐字发过了。以前这里无条件再发整段，思考块里每段都重复两遍
          if (!lf || !lf.gotThinkDelta) sse({ type: "thinking", text: c.thinking });
        } else if (c.type === "tool_use" && c.id && c.name) {
          if (flags) {
            (flags.toolsOut ||= new Set()).add(c.id);
            if (flags.toolId === c.id && flags.toolTimer) { clearTimeout(flags.toolTimer); flags.toolTimer = null; }
          }
          sse({ type: "tool_use", id: c.id, name: c.name, input: c.input });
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
          // 工具结果太长时截断要留标记：以前静默截到两万字符，用户以为工具就返回了这么多（FIND-045）
          const full = String(txt);
          sse({ type: "tool_result", id: c.tool_use_id, ok: !c.is_error,
            text: full.length > 20000 ? full.slice(0, 20000) + "\n\n" + tr(LAST_LANG, tz("…（已截断）")) : full,
            ...(ev.parent_tool_use_id ? { parent: ev.parent_tool_use_id } : {}) });
          if (c.is_error && !flags.autoSafetyNoted && autoSafetyUnavailable(full)) {
            flags.autoSafetyNoted = true;
            sse({ type: "auto_safety" });
          }
        }
      }
      break;
    }

    case "result":
      onResult(ev);
      if (ev.is_error && ev.result) {
        // 上游报错原文多是英文：认得出的先给一句能照着做的话，原文放 detail（0.6.9 审计 195-R.3）
        const raw = String(ev.result).slice(0, 1500), hint = apiErrorHint(raw);
        sse(hint ? { type: "error", message: tr(LAST_LANG, hint), detail: raw } : { type: "error", message: raw });
      }
      break;

    case "rate_limit_event":
      noteRateLimit(ev.rate_limit_info, provider);
      break;

    default:
      break;
  }
}
