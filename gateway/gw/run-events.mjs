import { publish } from "./bus.mjs";
import { saveRunMark } from "./queue-journal.mjs";

// 逐字增量太碎：攒 40ms 合成一条再发，其它事件到来前先冲掉，保证顺序不乱
export function runEmit(run, ev) {
  if (run.ended) return;
  ev.runId = run.id;
  ev.sessionProject = run.sessionProject || "";
  if (ev.type === "delta" || ev.type === "thinking_delta") {
    if (run.pend && run.pend.type === ev.type) run.pend.text += ev.text;
    else { flushPend(run); run.pend = ev; }
    if (!run.pendTimer) run.pendTimer = setTimeout(() => flushPend(run), 40);
    return;
  }
  flushPend(run);
  record(run, ev);
  publish(ev);
}
export function flushPend(run) {
  if (run.pendTimer) { clearTimeout(run.pendTimer); run.pendTimer = null; }
  const p = run.pend; run.pend = null;
  if (p) { record(run, p); publish(p); }
}
/** 记进 run.log 的工具入参：长字符串截到 LOG_STR_MAX。实时推送的事件照旧带全文，只有断线重放看到截短的（标 inputCut）。
 *  以前 Write / Edit 的全文原样留着，一轮写几十个大文件就是几十上百 MB 常驻，重连时再复制一份（0.6.9 审计 195-T.3） */
const LOG_STR_MAX = 64 << 10;
const LOG_OUT_MAX = 256 << 10;
const RUN_LOG_MAX_BYTES = 32 << 20;
function trimInput(v, st, d = 0) {
  if (typeof v === "string") { if (v.length <= LOG_STR_MAX) return v; st.cut = true; return v.slice(0, LOG_STR_MAX) + "…"; }
  if (!v || typeof v !== "object" || d > 8) return v;
  if (Array.isArray(v)) return v.map((x) => trimInput(x, st, d + 1));
  const o = {};
  for (const k of Object.keys(v)) o[k] = trimInput(v[k], st, d + 1);
  return o;
}
function approxBytes(v, d = 0) {
  if (typeof v === "string") return v.length * 2;
  if (!v || typeof v !== "object" || d > 6) return 16;
  let n = 32;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) n += approxBytes(v[i], d + 1);
    return n;
  }
  for (const k of Object.keys(v)) n += k.length * 2 + approxBytes(v[k], d + 1);
  return n;
}
function logCopy(ev) {
  const out = { ...ev };
  if ((ev.type === "tool_use" || ev.type === "tool_update") && ev.input && typeof ev.input === "object") {
    const st = { cut: false }, input = trimInput(ev.input, st);
    if (st.cut) { out.input = input; out.inputCut = true; }
  }
  if (ev.type === "tool_update" && typeof out.output === "string" && out.output.length > LOG_OUT_MAX) {
    out.output = "…" + out.output.slice(-LOG_OUT_MAX);
  }
  return out;
}
function rebuildLogIndexes(run) {
  run.tokAt = null;
  const idx = new Map();
  let bytes = 0;
  for (let i = 0; i < run.log.length; i++) {
    const e = run.log[i];
    if (!e) continue;
    bytes += approxBytes(e);
    if (e.type === "run_tokens") run.tokAt = i;
    else if (e.type === "tool_update" && e.id) idx.set(e.id, i);
  }
  run._toolUpdIdx = idx;
  run.logBytes = bytes;
}
function trimRunLogIfNeeded(run) {
  if ((run.logBytes || 0) <= RUN_LOG_MAX_BYTES) return;
  const target = (RUN_LOG_MAX_BYTES * 3) >> 2;
  // run_start / init 无论在什么位置都保留；phase("boot") 常插在二者之间，不能只保留连续前缀。
  // 原地双指针压缩，保持 run.log 的引用不变；只丢最早的非固定帧，且永远留下最后一条。
  let read = 0, write = 0, drop = 0;
  let bytes = run.logBytes || 0;
  const originalLength = run.log.length;
  while (read < originalLength) {
    const ev = run.log[read];
    const pinned = ev?.type === "run_start" || ev?.type === "init";
    if (!pinned && read < originalLength - 1 && bytes > target) {
      bytes -= approxBytes(ev);
      drop++;
    } else run.log[write++] = ev;
    read++;
  }
  if (drop > 0) {
    run.log.length = write;
    rebuildLogIndexes(run);
  }
}
// 有副作用的工具（改文件、跑命令；只读的 Read/Grep/WebFetch 不算）：中断时结果没回来，
// 它到底执行了没有谁也不知道，得在「继续」卡上说清楚（FIND-039/049）。
// MCP 工具副作用不可知，不列；漏报一个只是回到清单之外的旧行为，误报会吓人，所以只收确定的这几类
const SIDE_TOOLS = new Set(["Bash", "PowerShell", "Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** 卡片上那一行：工具名 + 最能认出来的一句话（命令 / 文件路径） */
function sideLabel(name, input) {
  const i = input && typeof input === "object" ? input : {};
  const v = (typeof i.description === "string" && i.description.trim()) || i.command || i.file_path || i.notebook_path || "";
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  return name + (s ? " " + (s.length > 80 ? s.slice(0, 80) + "…" : s) : "");
}
/** 台账变化返回 true（发起 / 销账），调用方据此决定要不要马上重写运行标记 */
function noteSide(run, ev) {
  if (!ev || typeof ev !== "object") return false;
  if (ev.type === "tool_use" && ev.id && SIDE_TOOLS.has(ev.name)) {
    const m = (run.sideTools ||= new Map());
    m.delete(ev.id); m.set(ev.id, sideLabel(ev.name, ev.input));
    if (m.size > 50) m.delete(m.keys().next().value);   // 一轮里挂起几百个没结果的也算极端情况，留最近的
    return true;
  }
  if (ev.type === "tool_result" && ev.id && run.sideTools?.has(ev.id)) { run.sideTools.delete(ev.id); return true; }
  return false;
}

/** 这一轮的完整事件记录 —— 断线太久环形缓冲续不上时，靠它把整轮重放给前端。
 *  相邻增量就地合并，一轮再长也只有"块数"那么多条。 */
function record(run, ev) {
  // 有副作用的工具：发起时记一笔、结果回来销账（FIND-039/049）。进程被杀时这一笔留在运行标记里，
  // 下次启动的「继续」卡据此说清楚哪些操作的结果不知道 —— 点「继续」要不要重做，用户得先能判断
  const side = noteSide(run, ev);
  const last = run.log[run.log.length - 1];
  run.logBytes = run.logBytes || 0;
  if (last && last.type === ev.type && (ev.type === "delta" || ev.type === "thinking_delta")) {
    const t = String(ev.text || "");
    last.text += t;
    run.logBytes += t.length * 2;
  } else if (last && last.type === "usage" && ev.type === "usage") {
    const next = { ...ev };
    run.logBytes += approxBytes(next) - approxBytes(last);
    run.log[run.log.length - 1] = next;
  } else if (last && last.type === "phase" && ev.type === "phase") {
    const next = { ...ev };
    run.logBytes += approxBytes(next) - approxBytes(last);
    run.log[run.log.length - 1] = next;
  } else if (ev.type === "run_tokens" && run.tokAt != null && run.log[run.tokAt]?.type === "run_tokens") {
    const next = { ...ev };
    run.logBytes += approxBytes(next) - approxBytes(run.log[run.tokAt]);
    run.log[run.tokAt] = next;
  } else if (ev.type === "tool_update" && ev.id && run._toolUpdIdx?.has(ev.id) && run.log[run._toolUpdIdx.get(ev.id)]?.type === "tool_update" && run.log[run._toolUpdIdx.get(ev.id)]?.id === ev.id) {
    const idx = run._toolUpdIdx.get(ev.id);
    const prev = run.log[idx];
    const next = logCopy(ev);
    const merged = {
      ...prev,
      ...next,
      ...(prev.input && !next.input ? { input: prev.input } : {}),
      ...(prev.output && !next.output ? { output: prev.output } : {}),
      ...(prev.inputCut || next.inputCut ? { inputCut: true } : {}),
    };
    run.logBytes += approxBytes(merged) - approxBytes(prev);
    run.log[idx] = merged;
  } else {
    const cp = logCopy(ev);
    if (ev.type === "run_tokens") run.tokAt = run.log.length;
    else if (ev.type === "tool_update" && ev.id) (run._toolUpdIdx ||= new Map()).set(ev.id, run.log.length);
    run.log.push(cp);
    run.logBytes += approxBytes(cp);
  }
  trimRunLogIfNeeded(run);
  // 台账变了马上落盘：被强杀时磁盘上那份就是最后一次工具结果之后的真实状态
  if (side) saveRunMark();
}

/** 日志里的轮次/会话标记：错误行和关键收尾行带上，合并后的 gateway.log 能直接定位是哪一轮、哪个会话（FIND-047） */
export const runTag = (run) => `[${run?.id ?? "?"}${run?.sessionId ? " " + String(run.sessionId).slice(0, 8) : ""}]`;
