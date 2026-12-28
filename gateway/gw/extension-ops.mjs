import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { CFG, tz } from "./config.mjs";
import { claudeBlocked, claudeCmd, claudeEnv, killTree } from "./claude.mjs";
import { readHeadFile } from "./saferead.mjs";
import { ucAppBegin, ucAppWrote } from "./userconf.mjs";

// ── 扩展：插件 / 技能 / MCP ───────────────────────────────────────────
// 全部转给 claude 自己的命令行（claude plugin … / claude mcp …），网关不自己改它的配置文件 ——
// 格式随 claude 版本变，自己写迟早写坏。技能目录（~/.claude/skills）例外：它就是一堆文件夹，没有命令。
// 同一时刻只跑一个改配置的命令，免得两个安装同时写 settings.json。
let EXT_LOCK = Promise.resolve();
export function withExtLock(fn) {
  const job = EXT_LOCK.then(fn);
  EXT_LOCK = job.catch(() => {});
  return job;
}
export function extExecRaw(args, timeoutMs = 180000) {
  const writes = ["plugin", "mcp"].includes(args[0]) && !args.includes("list") && !args.includes("get");
  const appWrote = (ucb) => {
    if (!writes) return;
    if (args[0] === "mcp") ucAppWrote([".claude.json"], ucb);
    else ucAppWrote([".claude/settings.json", ".claude/plugins/"], ucb, { ".claude/settings.json": ["enabledPlugins", "extraKnownMarketplaces"] });
  };
  return Promise.resolve().then(() => claudeBlocked()).then((blocked) => blocked ? { code: -1, out: "", err: blocked } : new Promise((resolve) => {
    const [cmd0, args0] = claudeCmd(args);
    const ucb = writes ? ucAppBegin() : null;
    const child = spawn(cmd0, args0, {
      cwd: fs.existsSync(CFG.workspace) ? CFG.workspace : CFG.home,
      env: claudeEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true,
    });
    let out = "", err = "";
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");   // 按流解码：多字节字符跨块不会被拆坏
    child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d));
    const t = setTimeout(() => killTree(child), timeoutMs);
    child.on("close", (code) => { clearTimeout(t); appWrote(code === 0 ? ucb : null); resolve({ code, out, err }); });
    child.on("error", (e) => { clearTimeout(t); resolve({ code: -1, out, err: err + e.message }); });
  }));
}
export function extRun(args, timeoutMs = 180000) {
  return withExtLock(() => extExecRaw(args, timeoutMs));
}
export const cliMsg = (r) => (r.err || r.out || "").replace(/\x1b\[[0-9;]*m/g, "").trim().slice(-600);

// 界面传来的名字、地址原样进 claude 的命令行：横线开头会被当成 claude 自己的选项（11-01 独立审查低-2）
export function badArg(...xs) {
  return xs.some((x) => x != null && (!x || x.length > 1024 || x.startsWith("-") || /[\x00-\x1f\x7f]/.test(x)));
}

/** mcp add 的参数拼装（addMcp 与 editMcp 共用；parts 给 stdio 用，还原存量定义时按字段精确传，别再按空白重切） */
export const mcpAddArgs = (transport, name, target, env, headers, parts) => {
  // -e / --header 是可变参数，会把后面的名字吞掉：名字放前面，选项跟在后面、用 -- 收尾
  const args = ["mcp", "add", "-s", "user", "--transport", transport, name];
  if (transport !== "stdio") args.push(target);
  for (const kv of [].concat(env || [])) if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(kv)) args.push("-e", kv);
  for (const h of [].concat(headers || [])) if (String(h).includes(":")) args.push("--header", String(h));
  if (transport === "stdio") {
    // 命令行按 shell 引号规则切开（与 editMcp 共用 parseStdioTarget，支持双引号内转义 \" / \\ 与单引号）
    args.push("--", ...(parts || parseStdioTarget(target)));
  }
  return args;
};
export async function addMcp(b) {
  const name = String(b.name || "").trim();
  // 横线开头的名字会被当成 claude 的选项（11-03 审查 L-19，同 badArg）
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name) || badArg(name)) return { ok: false, message: tz("名字只能用字母、数字、点、下划线、横线") };
  const transport = ["stdio", "http", "sse"].includes(b.transport) ? b.transport : "stdio";
  const target = String(b.target || "").trim();
  if (!target) return { ok: false, message: tz("缺少命令或地址") };
  // http / sse 的地址是位置参数：只收 http(s) 网址，别的（横线开头、控制字符）不进命令行
  if (transport !== "stdio" && (badArg(target) || !/^https?:\/\/[^\s]+$/i.test(target))) return { ok: false, message: tz("地址要以 http:// 或 https:// 开头") };
  const envs = [].concat(b.env || []);
  // http / sse 没有子进程，-e 无处注入。前端已拦，这里再挡一次（API 直调 / 旧版页面），
  // 免得把 Authorization=Bearer … 当成环境变量，生成一条不带令牌、注定 401 的配置。
  if (transport !== "stdio" && envs.length) return { ok: false, message: tz("远程 MCP 不支持环境变量：请求头要写成 Header: 值，例如 Authorization: Bearer 你的令牌") };
  const r = await extRun(mcpAddArgs(transport, name, target, envs, [].concat(b.headers || [])), 60000);
  return r.code === 0 ? { ok: true } : { ok: false, message: cliMsg(r) };
}

export async function removeMcp(name) {
  if (badArg(String(name ?? ""))) return { ok: false, message: tz("名字格式不对") };
  const r = await extRun(["mcp", "remove", String(name)], 60000);
  return r.code === 0 ? { ok: true } : { ok: false, message: cliMsg(r) };
}

/** stdio MCP 参数拼回单行命令行时按需加引号，避免含空格 / 引号的参数在编辑保存时被切碎 */
export function quoteStdioArg(v) {
  const s = String(v);
  if (s === "") return '""';
  if (!/[\s"'\\]/.test(s)) return s;
  return '"' + s.replace(/([\\"])/g, "\\$1") + '"';
}
/** 拆单行 stdio MCP 命令行：支持双引号内转义（\"、\\）与单引号，与 quoteStdioArg 互逆 */
export function parseStdioTarget(target) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  for (let m; (m = re.exec(String(target || ""))); ) {
    if (m[1] != null) out.push(m[1].replace(/\\([\\"])/g, "$1"));
    else if (m[2] != null) out.push(m[2]);
    else out.push(m[3]);
  }
  return out;
}

export const SKILLS_DIR = path.join(CFG.home, ".claude", "skills");
// SKILL.md 开头的 YAML：只取顶层的单个键；支持 description: > / | 这类多行块
export function fmField(md, k) {
  const fm = String(md).replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---/);
  if (!fm) return "";
  const lines = fm[1].split("\n"), i = lines.findIndex((l) => l.startsWith(k + ":"));
  if (i < 0) return "";
  const v = lines[i].slice(k.length + 1).trim();
  if (!/^[>|][+-]?$/.test(v)) {
    // 双引号标量按转义解开（自定义组件的说明用 JSON.stringify 写，里面的 \" 不该显示成反斜杠）；单引号里 '' 是一个 '
    if (v.length >= 2 && v[0] === '"' && v.endsWith('"')) try { return String(JSON.parse(v)).trim(); } catch {}
    if (v.length >= 2 && v[0] === "'" && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'").trim();
    return v.replace(/^["']|["']$/g, "").trim();
  }
  const body = [];
  for (const l of lines.slice(i + 1)) { if (l.trim() && !/^\s/.test(l)) break; body.push(l.trim()); }
  return (v[0] === ">" ? body.join(" ") : body.join("\n")).replace(/\s+$/, "").trim();
}
export function skillMeta(dir) {
  try {
    const s = readHeadFile(path.join(dir, "SKILL.md"), 4000); if (s == null) return null;
    return { name: fmField(s, "name"), description: fmField(s, "description").slice(0, 300) };
  } catch { return null; }
}
