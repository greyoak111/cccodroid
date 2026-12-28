import { defaultCatalog } from "./session-catalog.mjs";
import fs from "node:fs";
import path from "node:path";
import { CFG, PATHS, SID_RE, log } from "./config.mjs";
import { archiveDb, archivedTitle } from "./archive-store.mjs";
import { projectSlug } from "./project-store.mjs";
import { isInjected } from "./integrity.mjs";
import { isObj, readStateStrict, saveState } from "./statefile.mjs";
import { looksBackground } from "./sessmanaged.mjs";

// ── 会话重命名表 ──────────────────────────────────────────────────────
// 文件坏了（解析不了、或是 null / 数组之类）：留底成 .bad-* 再当没有，别让整个会话列表跟着抛错（#98 03-012）
const namesShape = (j) => {
  if (!isObj(j)) return undefined;
  const out = {};
  for (const [id, v] of Object.entries(j)) if (typeof v === "string" && v) out[id] = v;
  return out;
};
export let NAMES = readStateStrict(PATHS.names, { shape: namesShape, fallback: () => ({}) }).data;
// 会话标题只在这里定：用户改过的 > 建档的最新一章题名 > 第一句提问。列表、详情、搜索都走它，免得顶栏和侧栏各说各的（#44）
export const sessionTitle = (id, meta) => NAMES[id] || archivedTitle(id) || meta.title;

// 改名表的版本：每次落盘加一。脉络/剖面的缓存戳带上它，改名（键数不变）也会重建（DeepSeek 复核 #6）
export let NAMES_REV = 0;
/** 写 JSON 表：走 statefile 的临时文件 + fsync + rename；返回是否写成，调用方要据此回 500（197-2.6） */
function writeJsonTable(file, obj) {
  return saveState(file, obj);
}
export function saveNames() {
  NAMES_REV++;
  const ok = writeJsonTable(PATHS.names, NAMES);
  if (!ok) log("会话标题没保存上（存储满了或没有权限）");
  return ok;
}
// 置顶表：会话号 → 置顶时刻
const PINS_FILE = path.join(CFG.home, "ccapp-session-pins.json");
const pinsShape = (j) => {
  if (!isObj(j)) return undefined;
  const out = {};
  for (const [id, v] of Object.entries(j)) if (Number.isFinite(+v)) out[id] = +v;
  return out;
};
// PINS 以前坏了不留下底，下一次保存就把用户置顶全盖掉（197-9.8）
export let PINS = readStateStrict(PINS_FILE, { shape: pinsShape, fallback: () => ({}) }).data;
export function savePins() {
  const ok = writeJsonTable(PINS_FILE, PINS);
  if (!ok) log("会话置顶没保存上（存储满了或没有权限）");
  return ok;
}

function updateTable(table, save, id, value, force) {
  const before = Object.getOwnPropertyDescriptor(table, id);
  if (!force && before?.value === value) return true;
  if (value === undefined) delete table[id]; else table[id] = value;
  if (save()) return true;
  if (before) Object.defineProperty(table, id, before); else delete table[id];
  return false;
}

export const updateSessionName = (id, value, force = false) => updateTable(NAMES, saveNames, id, value, force);
export const updateSessionPin = (id, value, force = false) => updateTable(PINS, savePins, id, value, force);

// 分叉和批量导入沿用先更新内存、最后合并写盘的语义。
export function stageSessionName(id, value) { NAMES[id] = value; }

const REWIND_BUSY = new Set();         // 跨最长 120s 异步 rewind 期间锁住该会话，防止并发 chat/delmsg/trash/rewind 踩踏
export const isSessionRewinding = (id) => !!(id && REWIND_BUSY.has(id));
export function beginSessionRewind(id) {
  if (REWIND_BUSY.has(id)) return false;
  REWIND_BUSY.add(id);
  return true;
}
export function endSessionRewind(id) { REWIND_BUSY.delete(id); }

// ── 会话（claude 的 transcript 文件）─────────────────────────────────
/** 项目目录名 → 真实 cwd（从 jsonl 里读，目录名本身不可逆） */
export const PEEK_CACHE = new Map();   // 标题/cwd 取自文件开头，写进去就不变了，没必要每次列表都重读
export function invalidateSessionPeek(file) { PEEK_CACHE.delete(file); }
/** st：调用方已经 stat 过就传进来。缓存带上 size/mtime/inode：同尺寸原地改写、删消息重写也能察觉（200-15-08） */
export function peekSession(file, st = null) {
  let cur = st;
  if (!cur) { try { cur = fs.statSync(file); } catch { cur = null; } }
  const hit = PEEK_CACHE.get(file);
  if (hit && cur && hit.size === cur.size && hit.mtimeMs === cur.mtimeMs && (hit.ino == null || cur.ino == null || hit.ino === cur.ino)) return hit;
  const rec = peekSessionRaw(file);
  if (cur) { rec.size = cur.size; rec.mtimeMs = cur.mtimeMs; rec.ino = cur.ino; }
  PEEK_CACHE.set(file, rec);
  if (PEEK_CACHE.size > 5000) PEEK_CACHE.delete(PEEK_CACHE.keys().next().value);   // 只增不减（200-6-05）
  return rec;
}
function peekSessionRaw(file) {
  let title = "", cwd = "", firstMsg = "", created = 0, entrypoint = "";
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(196608);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.toString("utf8", 0, n).split("\n")) {
      if (!line.trim()) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.cwd && !cwd) cwd = ev.cwd;
      if (!entrypoint && typeof ev.entrypoint === "string") entrypoint = ev.entrypoint;
      if (!created && ev.timestamp) created = Date.parse(ev.timestamp) || 0;
      if (ev.type === "attachment") continue;

      let text = "";
      const c = ev.message?.content;
      if (typeof c === "string") text = c;
      else if (Array.isArray(c)) {
        const t = c.find((x) => x && x.type === "text");
        if (t) text = t.text;
      }
      if (!text && typeof ev.content === "string" && ev.type === "queue-operation") text = ev.content;

      if (text && ev.type === "user" && !isInjected(text)) { firstMsg = text; break; }
      if (text && !firstMsg && !isInjected(text)) firstMsg = text;
    }
  } catch { /* 记录可能正在追加，保留已解析的头部 */ } finally {
    // read 抛错（比如路径是目录 → EISDIR）时也要关 fd；以前关闭在 try 里，列表每刷一次漏一个
    if (fd != null) try { fs.closeSync(fd); } catch { /* 只读句柄清理不影响返回 */ }
  }
  title = firstMsg.replace(/\s+/g, " ").trim().slice(0, 90);
  return { title: title || "(无标题)", cwd, created, entrypoint };
}

// 项目目录名是会话正文的第二段身份：显示标题、短号和 SID 都不足以区分手工复制出的多份记录。
export const validSessionProject = (p) => typeof p === "string" && p.length > 0 && p.length <= 220 &&
  p !== "." && p !== ".." && !/[/\\\0]/.test(p);
export function findSessionCopies(id, { strict = false } = {}) {
  if (!SID_RE.test(id) || !defaultCatalog.isClaude(id)) return [];
  let dirs = [];
  try { dirs = fs.readdirSync(PATHS.projects, { withFileTypes: true }).filter((d) => d.isDirectory()); }
  catch (e) { return strict && e.code !== "ENOENT" ? null : []; }
  const out = [];
  for (const d of dirs) {
    const file = path.join(PATHS.projects, d.name, id + ".jsonl");
    try { if (fs.statSync(file).isFile()) out.push({ file, project: d.name }); } catch (e) {
      // 清除无项目的旧回执必须能证明没有其他副本，I/O 失败不能算作缺失。
      if (strict && e.code !== "ENOENT") return null;
    }
  }
  return out;
}
/** 找会话记录。project 是列表/搜索返回的存储目录名：给了就只认这一份，缺失也绝不退回别的副本。
 *  cwd 只用于按 Claude --resume 的目录优先定位；两者都没给时保留旧的目录顺序供逻辑 SID 状态操作使用。 */
export function findSessionFile(id, cwd, project = "") {
  if (!SID_RE.test(id) || !defaultCatalog.isClaude(id, project)) return null;   // 防目录穿越
  if (project) {
    if (!validSessionProject(project)) return null;
    const full = path.join(PATHS.projects, project, id + ".jsonl");
    try { return fs.statSync(full).isFile() ? { file: full, project } : null; } catch { return null; }
  }
  if (cwd && typeof cwd === "string") {
    let real = cwd; try { real = fs.realpathSync(cwd); } catch { /* 目录不可解析时按原路径匹配 */ }
    for (const name of new Set([projectSlug(real), projectSlug(path.resolve(cwd))])) {
      const full = path.join(PATHS.projects, name, id + ".jsonl");
      if (fs.existsSync(full)) return { file: full, project: name };
    }
  }
  let dirs = [];
  try {
    dirs = fs.readdirSync(PATHS.projects, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch { return null; }
  for (const d of dirs) {
    const full = path.join(PATHS.projects, d.name, id + ".jsonl");
    if (fs.existsSync(full)) return { file: full, project: d.name };
  }
  return null;
}

/** Claude --resume 按这个 cwd 推导出的存储目录是否就是 project。显式 cwd 也不能把选中的副本换到另一项目。 */
export function sessionProjectMatchesCwd(project, cwd) {
  if (!validSessionProject(project) || typeof cwd !== "string" || !cwd) return false;
  let real = cwd; try { real = fs.realpathSync(cwd); } catch { /* 目录不可解析时按原路径匹配 */ }
  return new Set([projectSlug(real), projectSlug(path.resolve(cwd))]).has(project);
}

/** --resume 实际按 cwd 推导存储目录。选中的文件若只是被手工拷到别处，可读取/导出，但不能假装能原地续写。 */
export function sessionFileMatchesCwd(found) {
  if (!found) return false;
  return sessionProjectMatchesCwd(found.project, peekSession(found.file).cwd);
}

/** 列表 / 脉络共用：档案里的杂项标记，加上「外部 / 无头会话自动归杂项」。
 *  用户在菜单里归入或移出过（miscBy=user）、改过名、置顶过的，都以用户为准，不自动归。 */
export function sessionMisc(id, archived, meta) {
  if (archived) return true;
  if (archiveDb().sessions[id]?.miscBy === "user" || NAMES[id] || PINS[id]) return false;
  return !!meta && looksBackground(id, meta.created, meta.entrypoint);
}

// 编辑撤销和回收事务共用 lstat 身份，只有 ENOENT 才能判定文件不存在。
export const TRASH_DIR = path.join(CFG.home, ".ccapp-trash");
export const EDITS_DIR = path.join(TRASH_DIR, ".edits");
export const absent = (f) => { try { return fs.lstatSync(f, { bigint: true }); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
export const fileId = (st) => st ? `${st.dev}:${st.ino}` : null;
