// 一轮里反复调同一个东西时，提醒模型一句。
//
// 起因（2026-12-11 群友截图）：一轮 5 分 28 秒，39 次工具调用几乎全是 `ssh deck-remote` 只读查询，
// 96,330 字思考，正文 0 字。它在「这个更新值不值得更」这件事上打转——安装包下不了、转写只有片段，
// 于是一遍遍换着法儿读同一批本地文件。屏幕上一串「思考过程」卡片，看着像卡死。
//
// 这是模型行为，不是客户端 bug（那一轮 34 次请求、34 个唯一 digest，没有重试，上下文完整）。
// 提示词治不了它，得在工具层给个反馈回路。
//
// 力度：**只提示不拦**。回的是 hookSpecificOutput.additionalContext，不带 permissionDecision，
// 不 deny、不 ask，绝不会卡住正常流程。
//
// 三件容易做错的事，这里都按维护者意见处理了：
//   1. PreToolUse 在工具**执行前**跑，不可能知道结果。所以文案只陈述「调用了几次」，不断言结果一样。
//   2. 会改变读取/搜索范围的参数要进键（Read 的 offset/limit、Grep 的 glob/output_mode 等），
//      Bash 不做空白归一——`grep "a  b"` 和 `grep "a b"` 是两条不同的命令。
//   3. 「同一轮」不等于「同一个 session_id + 30 分钟」。真正的边界是最后一条用户输入：
//      从 transcript 尾部往回找最新的一条真实用户消息（不是 tool_result），拿它的 uuid 当轮次 id。
import fs from "node:fs";

/** 第几次开始提醒（第 4 次 = 已经调过 3 回） */
export const REPEAT_LIMIT = 4;
/** transcript 每次往回读的块大小；找不到真实用户输入就继续向文件头扫，不把块大小当功能上限 */
export const TAIL_WINDOW = 512 * 1024;
/** 状态文件最多留多少个会话，超了删最旧的 */
const KEEP = 64;

const str = (v) => (typeof v === "string" ? v.trim() : "");
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? String(v) : "");

/**
 * 一次工具调用归一成「查的是什么」。不认识的工具、或读不到关键参数的，返回 null（不计数）。
 * 原则：只把**语义等价**的调用并成一个键。任何会改变结果的参数都要进键。
 */
export function repeatKey(name, input) {
  if (!name || typeof input !== "object" || !input) return null;
  switch (name) {
    case "Read": {
      // offset/limit、PDF 页码和大文件开关都会改变读取范围或能否读取；offset:0 与缺省同义。
      const p = str(input.file_path);
      if (!p) return null;
      const off = num(input.offset), lim = num(input.limit), pages = str(input.pages);
      return "read:" + p + (off && off !== "0" ? "@" + off : "") + (lim ? "+" + lim : "") +
        (pages ? "\u0000pages=" + pages : "") + (input.allow_large === true ? "\u0000allow_large=true" : "");
    }
    case "Bash":
    case "PowerShell": {
      // 完全相同的命令才算。**不做空白归一**：引号里的多个空格是有语义的
      const c = str(input.command);
      return c ? "cmd:" + c : null;
    }
    case "Grep": {
      // 影响搜索范围的都进键：glob 限定文件、output_mode 换输出、-i 换大小写、上下文行数换内容
      const pat = str(input.pattern);
      if (!pat) return null;
      const bits = ["grep", str(input.path) || ".", pat];
      const defaults = { output_mode: "files_with_matches", "-A": 0, "-B": 0, "-C": 0, "-i": false, "-n": false,
        head_limit: 250, offset: 0, multiline: false };
      for (const k of ["glob", "type", "output_mode", "-A", "-B", "-C", "-i", "-n", "head_limit", "offset", "multiline"]) {
        const v = input[k];
        if (v !== undefined && v !== null && v !== "" && v !== false && v !== defaults[k]) bits.push(k + "=" + String(v));
      }
      return bits.join("\u0000");
    }
    case "Glob": {
      // 目录 + 模式都要，光看 pattern 会把不同目录的搜索结果混在一起
      const pat = str(input.pattern);
      if (!pat) return null;
      return "glob:" + (str(input.path) || ".") + "\u0000" + pat;
    }
    default:
      return null;
  }
}

/** 状态文件路径。turnId 只留安全字符，免得穿越 */
export function stateFile(dir, key) {
  const k = String(key || "unknown").replace(/[^\w.-]/g, "_").slice(0, 100);
  return dir + "/repeat-" + k + ".json";
}

function readState(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!j || typeof j !== "object" || Array.isArray(j) || !j.counts || typeof j.counts !== "object" || Array.isArray(j.counts)) return { counts: {} };
    return { counts: j.counts };
  } catch { return { counts: {} }; }
}

function writeState(file, counts, now) {
  try {
    fs.mkdirSync(file.slice(0, file.lastIndexOf("/")), { recursive: true });
    const keep = {};
    let n = 0;
    for (const [k, v] of Object.entries(counts)) {
      if (n >= 200) break;
      keep[k] = v; n++;
    }
    fs.writeFileSync(file, JSON.stringify({ at: now, counts: keep }), { mode: 0o600 });
    return true;
  } catch { return false; /* 写不了不算错：这层是锦上添花，不能因为它让工具跑不起来 */ }
}

/** 清掉过多个会话状态（只按数量，不看时间——轮次边界已经由 turnId 保证） */
function sweep(dir, now, current = "") {
  try {
    const names = fs.readdirSync(dir).filter((n) => n.startsWith("repeat-") && n.endsWith(".json"));
    const rows = names.map((n) => {
      const f = dir + "/" + n;
      let at = 0;
      try { at = +JSON.parse(fs.readFileSync(f, "utf8")).at || 0; } catch {}
      return { f, at };
    }).sort((a, b) => b.at - a.at);
    // 同一毫秒创建很多轮次时也不能把刚写入的当前轮删掉；当前项固定占一个保留名额。
    const active = rows.find((r) => r.f === current);
    const ordered = active ? [active, ...rows.filter((r) => r !== active)] : rows;
    for (const [i, r] of ordered.entries()) if (i >= KEEP) { try { fs.unlinkSync(r.f); } catch {} }
  } catch {}
}

/**
 * 从 transcript 尾部往回找最后一条真实用户输入，拿它的 uuid 当轮次 id。
 * 真实用户输入 = type 是 user、且 content 不是 tool_result（tool_result 也是 type:user，
 * 但它属于同一轮里工具跑完的回执，不是新的一轮）。
 * 返回 null 表示判不出来——这时不计数（宁可少提醒，也不在错误的边界上打扰）。
 */
function realUserId(ln) {
  ln = ln.trim();
  if (!ln.startsWith("{")) return null;
  let r; try { r = JSON.parse(ln); } catch { return null; }
  if (r.type !== "user" || r.isMeta === true || r.isCompactSummary === true) return null;
  const c = r.message?.content;
  if (Array.isArray(c) && c.some((b) => b && b.type === "tool_result")) return null;   // 工具回执，不是新的一轮
  const id = r.uuid || r.timestamp;
  return id ? String(id) : null;
}

export function turnIdOf(transcriptPath, window = TAIL_WINDOW) {
  if (!transcriptPath) return null;
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile() || st.size <= 0) return null;
    const fd = fs.openSync(transcriptPath, "r");
    try {
      // 每块仍封顶 512KiB，但找不到时继续向文件头读；跨块 UTF-8 和半截行用原始字节接到前一块。
      // 正常的工具轮次在找到本轮用户输入后立即停，不会为了计数重读整份历史。
      const step = Math.max(1, Math.min(st.size, Math.floor(Number(window) || TAIL_WINDOW)));
      let end = st.size, carry = Buffer.alloc(0);
      while (end > 0) {
        const start = Math.max(0, end - step), buf = Buffer.alloc(end - start);
        const got = fs.readSync(fd, buf, 0, buf.length, start);
        if (got <= 0) break;
        const data = carry.length ? Buffer.concat([buf.subarray(0, got), carry]) : buf.subarray(0, got);
        const lines = data.toString("utf8").split("\n");
        if (start > 0) {
          const firstNewline = data.indexOf(10);
          if (firstNewline < 0) { carry = data; end = start; continue; }
          carry = Buffer.from(data.subarray(0, firstNewline));
          lines.shift();   // 本块第一行要到前一块才完整，避免把半截 JSON 当记录
        }
        for (let i = lines.length - 1; i >= 0; i--) {
          const id = realUserId(lines[i]);
          if (id) return id;
        }
        end = start;
      }
      return null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

/** 记一次调用，返回要递给模型的提醒（不需要就返回 ""）。 */
export function noteCall({ dir, turnId, name, input, now = Date.now() }) {
  if (!turnId) return "";                    // 判不出轮次就不打扰
  const key = repeatKey(name, input);
  if (!key) return "";
  const file = stateFile(dir, turnId);
  const fresh = !fs.existsSync(file);
  const st = readState(file);
  const counts = st.counts;
  counts[key] = (+counts[key] || 0) + 1;
  const wrote = writeState(file, counts, now);
  // 每个新轮次只调一次也要触发清理；同一 key 满 100 次的老低频兜底保留。
  if (wrote && (fresh || counts[key] % 100 === 0)) sweep(dir, now, file);
  if (counts[key] < REPEAT_LIMIT) return "";
  return reminder(key, counts[key]);
}

const ellip = (s, n) => (s.length > n ? s.slice(0, n) + "…" : s);

/**
 * 递给模型的那句话。
 * 只陈述**已经发生的事实**（这一轮调用了几次），不断言结果——PreToolUse 还没跑，
 * 我们不知道这次会返回什么，说「结果都一样」是编的。
 */
export function reminder(key, n) {
  const what = key.startsWith("read:") ? "读同一段文件「" + ellip(key.slice(5), 100) + "」"
    : key.startsWith("cmd:") ? "跑同一条命令「" + ellip(key.slice(4), 100) + "」"
    : key.startsWith("grep:") ? "用同样的条件搜「" + ellip(key.slice(5).split("\u0000").slice(1).join(" "), 100) + "」"
    : key.startsWith("glob:") ? "用同样的条件找文件「" + ellip(key.slice(5).split("\u0000").join(" "), 100) + "」"
    : "调同一个工具";
  return [
    "提醒：这一轮里你已经" + what + " " + n + " 次了。",
    "如果前几次已经拿到了你要的信息，就别再调它——直接用现有信息给出结论；",
    "如果还缺关键信息，直接问用户，不要反复试同一个调用。",
  ].join("");
}

/**
 * PreToolUse 钩子主体：读 stdin 的钩子输入，需要时往 stdout 写一句提醒。
 * 注意是 additionalContext（附加上下文），不是 permissionDecision——不改变这次调用能不能跑。
 */
export function runHook({ input, dir, now = Date.now() }) {
  try {
    const ev = JSON.parse(input || "{}");
    const turnId = turnIdOf(ev.transcript_path);
    const text = noteCall({ dir, turnId, name: ev.tool_name, input: ev.tool_input, now });
    if (!text) return "";
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } });
  } catch {
    return "";   // 任何异常都不能影响工具本身
  }
}
