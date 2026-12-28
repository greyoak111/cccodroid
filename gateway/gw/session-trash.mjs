import { defaultCatalog } from "./session-catalog.mjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CFG, PATHS, PREFIX, SID_RE, log, tz } from "./config.mjs";
import {
  EDITS_DIR, NAMES, invalidateSessionPeek, PINS, TRASH_DIR, absent, fileId, peekSession, updateSessionName, updateSessionPin,
} from "./session-index.mjs";
import { forgetSessionEdits } from "./session-edit.mjs";
import { projectSlug, realWorkspace } from "./project-store.mjs";
import { agentsDir } from "./agents.mjs";
import { LAST_SESSION, forgetSession, runOfSession } from "./runs.mjs";
import { forgetChild } from "./lineage-store.mjs";
import { checkSession, forgetSeal, resealAfterEdit } from "./integrity.mjs";
import { forEachLine, lineWriter } from "./bigfile.mjs";
import { archiveForget } from "./archive-store.mjs";
import { isObj, saveState } from "./statefile.mjs";
import { onSessionRemoved } from "./runtime-ports.mjs";

// 回收站放在 claude 的 projects 目录之外（它看不见，--resume 也就找不回来），同一文件系统，挪进挪出都是 rename。
// 每个会话一格：<id>.jsonl + 同名目录（子代理、超长工具结果）+ meta.json（原项目目录、标题、删除时间）。
export const TRASH_KEEP_DAYS = 30;

/** 目录里所有普通文件的大小（不跟软链）：回收站界面按 meta.total 报占用，附件目录以前没算（196-真机.2） */
function dirBytes(dir) {
  let total = 0, ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of ents) {
    const f = path.join(dir, e.name);
    try {
      if (e.isDirectory()) total += dirBytes(f);
      else total += fs.lstatSync(f).size;
    } catch { /* 并发移除的附件不计入估计大小 */ }
  }
  return total;
}

// meta.json 仍是回收站条目的入口。tx.v=1：moving → notify → ready → restoring 或 purging。
// 文件搬移以 dev/ino 判断实际落点，不靠「上一步写到哪」。notify 是可重放的提交后钩子；
// purging 一旦落盘就不可恢复，条目保留到文件和状态表都清理成功。
const TRASH_PHASES = new Set(["moving", "notify", "ready", "restoring", "purging"]);
const SID_BUSY = new Map();   // 跨异步解包 / 批量清理；同步搬移不让出事件循环
export const validTrashId = (id) => typeof id === "string" && id !== ".edits" && SID_RE.test(id) && !defaultCatalog.isForeign(id);
const validProject = (name) => typeof name === "string" && /^(?!\.+$)[A-Za-z0-9._-]{1,255}$/.test(name);
const validName = (name) => typeof name === "string" && name && name !== "." && name !== ".." && !/[/\\\0]/.test(name);
const isEditFor = (name, id) => name.startsWith(id + ".") && /^\d+\.jsonl$/.test(name.slice(id.length + 1));
function holdTrashId(id) {
  let resolve;
  const done = new Promise((r) => { resolve = r; });
  SID_BUSY.set(id, done);
  return () => { SID_BUSY.delete(id); resolve(); };
}
const validFileId = (s) => typeof s === "string" && /^\d+:\d+$/.test(s);
const validCleanupTree = (tree) => Array.isArray(tree) && tree.length <= 100000 && tree.every((e) => Array.isArray(e) && e.length === 3 &&
  typeof e[0] === "string" && e[0] && !path.isAbsolute(e[0]) && path.normalize(e[0]) === e[0] && e[0].split("/").every(validName) &&
  validFileId(e[1]) && (e[2] === "d" || /^\d+:\d+:\d+$/.test(e[2])));
const slotOf = (id) => path.join(TRASH_DIR, id);
const mainIn = (slot, id) => path.join(slot, id + ".jsonl");
const sideIn = (slot) => path.join(slot, "dir");
const metaIn = (slot) => path.join(slot, "meta.json");
// 同号多项目副本仍只占一个逻辑回收站条目。第一份沿用旧布局，其余按序号放 copies/；
// 路径只由序号生成，不把 meta 里的字符串当相对路径，避免损坏档案跳出槽位。
const copyRoot = (slot, i) => path.join(slot, "copies", String(i));
function validTxCopy(c, restoring = false) {
  return isObj(c) && validProject(c.project) && validFileId(c.file) && (c.side === null || validFileId(c.side)) &&
    typeof c.cwd === "string" && Number.isFinite(c.size) && Number.isFinite(c.mtime) &&
    (!restoring ? c.target === undefined || validProject(c.target) : validProject(c.target));
}
function copyPlaces(slot, meta, i, restoring = false) {
  const c = meta.tx.copies[i], live = projectParts(restoring ? c.target : c.project, meta.id);
  return {
    ...live, copy: c,
    trashFile: i ? path.join(copyRoot(slot, i), meta.id + ".jsonl") : mainIn(slot, meta.id),
    trashSide: i ? path.join(copyRoot(slot, i), "dir") : sideIn(slot),
  };
}
function trashCopiesExact(slot, meta) {
  return meta.tx.copies.every((c, i) => {
    const p = copyPlaces(slot, meta, i);
    return fileId(absent(p.trashFile)) === c.file && fileId(absent(p.trashSide)) === c.side;
  });
}
function syncCopyDirs(slot, meta, restoring = false) {
  const parents = new Set();
  for (let i = 0; i < meta.tx.copies.length; i++) {
    const p = copyPlaces(slot, meta, i, restoring);
    syncDir(p.dir);
    if (i) {
      // rename 的目标目录项在 copies/<i> 里：只 fsync 最外层 slot 不能保证这份正文持久化。
      syncDir(copyRoot(slot, i));
      parents.add(path.dirname(copyRoot(slot, i)));
    }
  }
  for (const dir of parents) syncDir(dir);
  syncDir(slot);
}
function syncDir(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function trashError(code, message) { return Object.assign(new Error(message), { code }); }
export const occupied = () => trashError("exists", tz("同名会话已存在"));
function writeTrash(slot, meta) {
  if (!saveState(metaIn(slot), meta, { pretty: false })) throw trashError("write_failed", tz("没保存上：存储满了或没有权限"));
  syncDir(slot);
}
function setTrashPhase(slot, meta, phase, extra = {}) {
  const next = { ...meta, tx: { ...meta.tx, phase, ...extra } };
  writeTrash(slot, next);
  return next;
}
function validTxCopies(m) {
  const tx = m.tx;
  if (tx.copies === undefined) return true;
  return Array.isArray(tx.copies) && tx.copies.length >= 2 && tx.copies.length <= 64 &&
    tx.copies.every((c) => validTxCopy(c, tx.phase === "restoring")) &&
    tx.copies[0].project === m.project && tx.copies[0].file === tx.file && tx.copies[0].side === tx.side;
}
function readTrash(slot, id) {
  const st = absent(slot);
  if (!st) return null;
  if (!st.isDirectory()) throw new Error(`Invalid trash slot: ${id}`);
  const mp = metaIn(slot), mst = absent(mp);
  if (!mst) {
    // 崩溃可能留下只建了目录、或只写了一半临时元数据的占位；里面不能有会话数据。
    if (fs.readdirSync(slot).every((n) => /^\.meta\.json\.tmp-[\da-z-]+$/.test(n))) return null;
    throw new Error(`Trash metadata missing: ${id}`);
  }
  if (!mst.isFile()) throw new Error(`Invalid trash metadata: ${id}`);
  const m = JSON.parse(fs.readFileSync(mp, "utf8"));
  if (!isObj(m) || m.id !== id) throw new Error(`Invalid trash metadata: ${id}`);
  const tx = m.tx;
  if (tx !== undefined && (!isObj(tx) || tx.v !== 1 || !TRASH_PHASES.has(tx.phase) ||
      !validFileId(tx.file) || (tx.side !== null && !validFileId(tx.side)) || !validProject(m.project) ||
      (tx.phase === "restoring" && !validProject(tx.target)) || !validTxCopies(m) ||
      (tx.phase === "purging" && (!Array.isArray(tx.files) || tx.files.some((f) => !Array.isArray(f) || f.length < 2 || f.length > 3 ||
        !cleanupPathOk(f[0], m) || !validFileId(f[1]) || (f.length === 3 && !validCleanupTree(f[2])))))))
    throw new Error(`Invalid trash transaction: ${id}`);
  return m;
}
function removeSlot(slot) {
  // 多副本目录只能逐级删空目录；有任何残留正文、附件或软链都停下，不能用 rm -r 带走证据。
  const copies = path.join(slot, "copies");
  const copiesSt = absent(copies);
  if (copiesSt) {
    // lstat 后必须认真实目录：readdir 会跟软链，旧实现遇到这个额外条目则会直接停下。
    if (!copiesSt.isDirectory()) throw new Error(`Trash slot still contains data: ${path.basename(slot)}`);
    const emptyTree = (dir) => {
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!d.isDirectory()) throw new Error(`Trash slot still contains data: ${path.basename(slot)}`);
        emptyTree(path.join(dir, d.name));
      }
      fs.rmdirSync(dir);
    };
    emptyTree(copies);
  }
  // 事务仍未完成时不能用 rm -r 删整格：meta 必须最后删。调用方先确认数据已搬回 / 删除。
  for (const n of fs.readdirSync(slot)) {
    if (n === "meta.json") continue;
    if (!/^\.meta\.json\.tmp-[\da-z-]+$/.test(n)) throw new Error(`Trash slot still contains data: ${path.basename(slot)}`);
    fs.rmSync(path.join(slot, n));
  }
  syncDir(slot);
  fs.rmSync(metaIn(slot), { force: true });
  fs.rmdirSync(slot);
  syncDir(TRASH_DIR);
}
function moveTrashEntry(src, dst, want) {
  if (fileId(absent(src)) !== want) throw new Error(`Trash source changed: ${path.basename(src)}`);
  if (absent(dst)) throw occupied();
  fs.renameSync(src, dst);
}
function syncMove(slot, dir) { syncDir(dir); syncDir(slot); }
function projectParts(project, id) {
  const dir = path.join(PATHS.projects, project);
  return { dir, file: path.join(dir, id + ".jsonl"), side: path.join(dir, id) };
}
function trashIds() {
  try { return fs.readdirSync(TRASH_DIR).filter(validTrashId); }
  catch (e) { if (e.code === "ENOENT") return []; throw e; }
}
// existsSync / findSessionFile 把 I/O 失败也当成没有：删按 SID 共用的状态之前不能这样判断。
function liveSessionCopies(id) {
  let dirs;
  try { dirs = fs.readdirSync(PATHS.projects, { withFileTypes: true }); }
  catch (e) { if (e.code === "ENOENT") return []; throw e; }
  const out = [];
  for (const d of dirs) if (d.isDirectory()) {
    const p = projectParts(d.name, id);
    if (absent(p.file)) out.push({ project: d.name, file: p.file });
  }
  return out;
}
export function hasLiveCopy(id, except) {
  let dirs;
  try { dirs = fs.readdirSync(PATHS.projects, { withFileTypes: true }); }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
  return dirs.some((d) => d.isDirectory() && d.name !== except && !!absent(projectParts(d.name, id).file));
}
function notifyTrash(id) {
  // 必须同步成功才能把 notify 推进到 ready，失败时保留可重试的意图。
  if (onSessionRemoved({ phase: "trash", id }) === false)
    throw trashError("write_failed", tz("没保存上：存储满了或没有权限"));
}
function completeTrash(slot, meta) {
  const { id, project, tx } = meta;
  if (tx.copies ? !trashCopiesExact(slot, meta) :
      fileId(absent(mainIn(slot, id))) !== tx.file || fileId(absent(sideIn(slot))) !== tx.side)
    throw new Error(`Trash files changed: ${id}`);
  // 不能用旧的删除事件清掉同号新会话的引用，也不能当作钩子已成功而丢掉撤销依据。
  if (hasLiveCopy(id)) throw occupied();
  let ok = updateSessionPin(id, undefined);
  ok = updateSessionName(id, undefined) && ok;
  if (LAST_SESSION?.id === id) ok = forgetSession() && ok;
  notifyTrash(id);
  if (!ok) throw trashError("write_failed", tz("没保存上：存储满了或没有权限"));
  syncDir(CFG.home);
  for (const p of tx.copies || [{ project }]) invalidateSessionPeek(projectParts(p.project, id).file);
  return setTrashPhase(slot, meta, "ready");
}
function settleCopiesMove(slot, meta) {
  if (trashCopiesExact(slot, meta)) {
    syncCopyDirs(slot, meta);
    return setTrashPhase(slot, meta, "notify");
  }
  // 尚未到 notify：不论挪了几份都按 inode 精确回滚。下一份目标被占就停下，绝不覆盖。
  for (let i = 0; i < meta.tx.copies.length; i++) {
    const p = copyPlaces(slot, meta, i), c = p.copy;
    const inSide = fileId(absent(p.trashSide));
    if (inSide) moveTrashEntry(p.trashSide, p.side, c.side);
    else if (fileId(absent(p.side)) !== c.side) throw new Error(`Trash attachment changed: ${meta.id}`);
    const inFile = fileId(absent(p.trashFile));
    if (inFile) moveTrashEntry(p.trashFile, p.file, c.file);
    else if (fileId(absent(p.file)) !== c.file) throw new Error(`Trash transcript changed: ${meta.id}`);
  }
  syncCopyDirs(slot, meta);
  removeSlot(slot);
  return null;
}
function settleTrashMove(slot, meta) {
  if (meta.tx.copies) return settleCopiesMove(slot, meta);
  const { id, project, tx } = meta;
  const { dir, file, side } = projectParts(project, id);
  const mf = mainIn(slot, id), sd = sideIn(slot);
  const inFile = fileId(absent(mf)), inSide = fileId(absent(sd));
  if (inFile === tx.file && inSide === tx.side) {
    syncMove(slot, dir);
    return setTrashPhase(slot, meta, "notify");
  }
  // 只有一段成功：先把附件归位，再放回主记录。若中途同名路径被占，拒绝覆盖并保留事务。
  if (inSide) moveTrashEntry(sd, side, tx.side);
  else if (fileId(absent(side)) !== tx.side) throw new Error(`Trash attachment changed: ${id}`);
  if (inFile) moveTrashEntry(mf, file, tx.file);
  else if (fileId(absent(file)) !== tx.file) throw new Error(`Trash transcript changed: ${id}`);
  syncMove(slot, dir);
  removeSlot(slot);
  return null;
}
export function trashSession(id) {
  if (!validTrashId(id)) return { ok: false, error: "bad id" };
  if (SID_BUSY.has(id)) return { ok: false, error: "busy" };
  const slot = slotOf(id);
  if (absent(slot)) {
    const pending = reconcileSlot(id, false);
    if (pending) {
      if (pending.tx?.phase === "purging") return { ok: false, error: "purge_pending" };
      if (!hasLiveCopy(id)) {
        // 回收通知上次没落盘（notify）：把没跑完的钩子补完，按已删除返回；ready 的整条都在回收站，重删直接算成功。
        // 补跑失败就把底层错误报出来，别给误导性的「同名会话已存在」（复核 P2-3）
        if (pending.tx?.phase === "notify") {
          try { completeTrash(slot, pending); } catch (e) { return { ok: false, error: "write_failed", message: e.message }; }
        }
        return { ok: true };
      }
      return { ok: false, error: "exists", message: occupied().message };
    }
  }
  const found = liveSessionCopies(id);
  if (!found.length) return { ok: false, error: "not found" };
  // 与 readTrash 的元数据上限严格一致，必须在任何换名之前拒绝，不能回收成功后才变成不可读槽位。
  if (found.length > 64) throw new Error("Too many session copies (max 64)");
  // 同号可能因手工复制/备份回迁出现在多个项目目录。它们是同一个逻辑会话：全部移动并分别记录身份，
  // 不能像旧版那样让副本互相挡住删除，也不能只删 findSessionFile 碰到的第一份。
  const details = found.map(({ project, file }) => {
    if (!validProject(project)) throw new Error("Invalid project directory");
    const { side } = projectParts(project, id), st = absent(file), sideSt = absent(side);
    if (!st?.isFile() || (sideSt && !sideSt.isDirectory())) throw new Error("Invalid session files");
    const { title, cwd } = peekSession(file);
    return { project, file: fileId(st), side: fileId(sideSt), title, cwd,
      mtime: Number(st.mtimeNs) / 1e6, size: Number(st.size), sideSize: dirBytes(side) };
  });
  const first = details[0], many = details.length > 1;
  const txCopies = details.map(({ title, sideSize, ...c }) => c);
  const meta = { id, project: first.project, title: NAMES[id] || first.title, renamed: !!NAMES[id], pinned: PINS[id] || 0,
    cwd: first.cwd, mtime: first.mtime, size: first.size, sideSize: first.sideSize,
    total: details.reduce((n, c) => n + c.size + c.sideSize, 0), deletedAt: Date.now(),
    tx: { v: 1, phase: "moving", file: first.file, side: first.side, ...(many ? { copies: txCopies } : {}) } };
  fs.mkdirSync(TRASH_DIR, { recursive: true });
  fs.mkdirSync(slot);   // 不覆盖上一代回收站条目
  try {
    writeTrash(slot, meta);
    syncDir(TRASH_DIR);
    syncDir(CFG.home);
  } catch (e) {
    // 还没搬过任何东西；保留意图亦无害，恢复时按现有落点撤销。
    try { removeSlot(slot); } catch (err) { log(`回收占位清理失败 ${id}: ${err.message}`); }
    if (e.code === "write_failed") return { ok: false, error: e.code, message: e.message };
    throw e;
  }
  try {
    // 元数据落盘后才建额外目录：若进程在空占位阶段退出，旧有的无 meta 清理规则仍然适用。
    if (many) for (let i = 1; i < details.length; i++) fs.mkdirSync(copyRoot(slot, i), { recursive: true });
    for (let i = 0; i < details.length; i++) {
      const c = details[i], live = projectParts(c.project, id);
      const trashFile = many && i ? path.join(copyRoot(slot, i), id + ".jsonl") : mainIn(slot, id);
      const trashSide = many && i ? path.join(copyRoot(slot, i), "dir") : sideIn(slot);
      moveTrashEntry(live.file, trashFile, c.file);
      if (c.side) moveTrashEntry(live.side, trashSide, c.side);
    }
  } catch (e) {
    try { settleTrashMove(slot, meta); } catch (err) { throw new Error(`回收失败，等待恢复 ${id}: ${e.message}; ${err.message}`, { cause: e }); }
    throw e;
  }
  if (many) syncCopyDirs(slot, meta); else syncMove(slot, projectParts(first.project, id).dir);
  completeTrash(slot, setTrashPhase(slot, meta, "notify"));
  return { ok: true };
}
/** 只把有证据的槽位当成明确删除，读错不能触发任何撤销。 */
export function trashPresence(id) {
  if (!validTrashId(id)) return "missing";
  const slot = slotOf(id);
  try {
    const m = readTrash(slot, id);
    if (!m) return "missing";
    const st = absent(mainIn(slot, id));
    const tx = m.tx;
    const filesOk = tx?.copies ? trashCopiesExact(slot, m) : tx ? fileId(st) === tx.file : true;
    if (tx && tx.phase !== "purging" && (tx.phase === "moving" || tx.phase === "restoring" || !filesOk)) return "unreadable";
    if (st?.isFile() || tx?.phase === "purging") return hasLiveCopy(id) ? "unreadable" : "present";
    return !tx && legacyRestoreTail(slot, m) ? "present" : "missing";
  } catch { return "unreadable"; }
}
export const inTrash = (id) => trashPresence(id) === "present";

/** 恢复待发消息时用：existsSync 把读错也当作不存在。没能检查完项目目录时宁可保留消息。 */
export function sessionPresence(id, project = "") {
  if (typeof id !== "string" || !SID_RE.test(id)) return "missing";
  if (!defaultCatalog.isClaude(id, project)) return defaultCatalog.supports(id, "resumableSession", project) ? "present" : "unreadable";
  let dirs;
  try { dirs = fs.readdirSync(PATHS.projects, { withFileTypes: true }); }
  catch { return "unreadable"; }
  let result = "missing";
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const file = path.join(PATHS.projects, dir.name, id + ".jsonl");
    try {
      const st = fs.statSync(file, { throwIfNoEntry: false });
      if (!st) continue;
      if (!st.isFile()) { result = "unreadable"; continue; }
      fs.accessSync(file, fs.constants.R_OK);
      return "present";
    } catch (e) {
      // 有一处读错仍继续找：同一会话可能被复制到另一个项目。
      if (e.code !== "ENOENT") result = "unreadable";
    }
  }
  // 不把回收搬移未收口时短暂不可见的历史当作已删除；队列可等存储恢复再判断。
  return result === "missing" && trashPresence(id) === "unreadable" ? "unreadable" : result;
}

export function listTrash({ strict = false } = {}) {
  const out = [];
  for (const id of trashIds()) {
    try {
      const slot = slotOf(id), m = readTrash(slot, id);
      if (!m || (!m.tx && !absent(mainIn(slot, id)) && !legacyRestoreTail(slot, m))) continue;
      const { tx, ...item } = m;
      if (tx?.phase === "purging") item.purgePending = true;
      out.push({ ...item, size: m.total ?? m.size });   // 老条目没有 total，仍报主记录大小
    } catch (e) {
      // 单格读错不挡住其他会话；用户明确选「清空」时不能跳过故障还报成功。
      if (strict) throw e;
      log(`回收站条目读不了 ${id}: ${e.message}`);
    }
  }
  return out.sort((a, b) => b.deletedAt - a.deletedAt);
}

const isDirPath = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
/** 把会话记录里的 cwd 改写成当前工作区（恢复 / 导入用来让 --resume 找得到）。临时文件 + 换名；改完重新封签 */
function rewriteCwd(file, cwd, sid) {
  const dirty = checkSession(sid, file);
  const tmp = file + ".cwd-" + process.pid + "-" + crypto.randomBytes(6).toString("hex");
  const w = lineWriter(tmp);
  try {
    forEachLine(file, (l) => {
      if (!l.includes('"cwd"')) return w.write(l);
      let out = l;     // 同 forkSession（BUG-P02）：只有解析失败才原样抄，写错照常往外抛
      try { const e = JSON.parse(l); if (e && typeof e.cwd === "string") { e.cwd = cwd; out = JSON.stringify(e); } } catch { /* 不改写非 JSON 历史行 */ }
      w.write(out);
    });
    w.close();      // flush + fsync 出错也算失败：删临时文件，不发布（BUG-P02）
  } catch (e) {
    try { w.close(); } catch { /* 保留主写入异常 */ }
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清理失败不掩盖原错误 */ }
    throw e;
  }
  fs.renameSync(tmp, file);
  resealAfterEdit(sid, file, dirty);
}

function saveRestoreMeta(meta) {
  const { id, title, renamed, pinned } = meta;
  if ((renamed && title && !updateSessionName(id, title)) ||
      (pinned && !updateSessionPin(id, pinned))) return false;
  syncDir(CFG.home);
  return true;
}
function finishRestore(slot, meta, file) {
  removeSlot(slot);
  // 原 cwd 不见了则沿用以前的补救；改写会换掉 inode，要在搬移事务收口之后做。
  if (meta.tx?.copies) {
    for (let i = 0; i < meta.tx.copies.length; i++) {
      const p = copyPlaces(slot, meta, i, true), c = p.copy;
      if (c.cwd && !isDirPath(c.cwd)) {
        try { rewriteCwd(p.file, realWorkspace(), meta.id); } catch (e) { log(`恢复会话：cwd 改写失败（${e.code || e.message}），保留原 cwd`); }
      }
    }
  } else if (meta.cwd && !isDirPath(meta.cwd)) {
    try { rewriteCwd(file, realWorkspace(), meta.id); } catch (e) { log(`恢复会话：cwd 改写失败（${e.code || e.message}），保留原 cwd`); }
  }
}
function settleCopiesRestore(slot, meta) {
  const places = meta.tx.copies.map((c, i) => copyPlaces(slot, meta, i, true));
  const allLive = places.every((p) => !absent(p.trashFile) && !absent(p.trashSide) &&
    fileId(absent(p.file)) === p.copy.file && fileId(absent(p.side)) === p.copy.side);
  if (allLive) {
    syncCopyDirs(slot, meta, true);
    finishRestore(slot, meta, places[0].file);
    return null;
  }
  // 半截恢复先全部退回槽内，再重新开放重试。任何位置出现非本事务 inode 都拒绝碰。
  for (const p of places) {
    const c = p.copy, inSide = fileId(absent(p.trashSide)), liveSide = fileId(absent(p.side));
    if (inSide !== c.side) {
      if (c.side && liveSide === c.side) moveTrashEntry(p.side, p.trashSide, c.side);
      else throw new Error(`Restore attachment changed: ${meta.id}`);
    }
    const inFile = fileId(absent(p.trashFile)), liveFile = fileId(absent(p.file));
    if (inFile !== c.file) {
      if (liveFile === c.file) moveTrashEntry(p.file, p.trashFile, c.file);
      else throw new Error(`Restore transcript changed: ${meta.id}`);
    }
  }
  syncCopyDirs(slot, meta, true);
  if (!hasLiveCopy(meta.id)) {
    if (!updateSessionName(meta.id, undefined) || !updateSessionPin(meta.id, undefined))
      throw trashError("write_failed", tz("没保存上：存储满了或没有权限"));
    syncDir(CFG.home);
  }
  return setTrashPhase(slot, meta, "ready");
}
function settleRestore(slot, meta) {
  if (meta.tx?.copies) return settleCopiesRestore(slot, meta);
  const { id, tx } = meta;
  const { dir, file, side } = projectParts(tx.target, id);
  const mf = mainIn(slot, id), sd = sideIn(slot);
  const inFile = fileId(absent(mf)), inSide = fileId(absent(sd));
  if (!inFile && fileId(absent(file)) === tx.file) {
    if (inSide && inSide === tx.side) moveTrashEntry(sd, side, tx.side); // 老版已放回主记录，只差附件
    else if (inSide || fileId(absent(side)) !== tx.side) throw new Error(`Restore attachment changed: ${id}`);
    syncMove(slot, dir);
    finishRestore(slot, meta, file);
    return null;
  }
  if (inFile !== tx.file) throw new Error(`Restore transcript changed: ${id}`);
  if (inSide !== tx.side) moveTrashEntry(side, sd, tx.side);
  syncMove(slot, dir);
  // 会话仍在回收站。撤回刚为恢复写入的名字/置顶，不重放删除事件。
  if (!hasLiveCopy(id)) {
    if (!updateSessionName(id, undefined) || !updateSessionPin(id, undefined))
      throw trashError("write_failed", tz("没保存上：存储满了或没有权限"));
    syncDir(CFG.home);
  }
  return setTrashPhase(slot, meta, "ready");
}
// 旧版没有 inode，只认原项目里大小、时间均吻合的记录。
function legacyMainMatches(st, meta) {
  return st?.isFile() && Number(st.size) === meta.size && Math.abs(Number(st.mtimeNs) / 1e6 - meta.mtime) < 1;
}
function legacyRestoreTail(slot, meta) {
  const { id, project } = meta;
  if (!validProject(project) || !Number.isFinite(meta.mtime) || hasLiveCopy(id, project)) return false;
  const { file, side } = projectParts(project, id);
  return !absent(mainIn(slot, id)) && absent(sideIn(slot))?.isDirectory() && !absent(side) && legacyMainMatches(absent(file), meta);
}
function reconcileSlot(id, hooks = true) {
  const slot = slotOf(id);
  let m = readTrash(slot, id);
  if (!m) { if (absent(slot)) removeSlot(slot); return null; }
  if (!m.tx) {
    const main = absent(mainIn(slot, id)), side = absent(sideIn(slot));
    if (!main) {
      // 老版可能在第一段换名前退出。只在原主记录吻合、槽里也没附件时清掉旧占位。
      if (!side && validProject(m.project) && legacyMainMatches(absent(projectParts(m.project, id).file), m)) {
        removeSlot(slot);
        return null;
      }
      return m; // 证据不足时不动原路径
    }
    if (!main.isFile() || (side && !side.isDirectory())) throw new Error(`Invalid legacy trash files: ${id}`);
    const project = validProject(m.project) ? m.project : projectSlug(realWorkspace());
    // 老版没有事务。完整槽位可以升级，旧版漏在项目目录里的附件不能凭 SID 判定归属。
    m = { ...m, project, tx: { v: 1, phase: "notify", file: fileId(main), side: fileId(side), ...(!side ? { legacyNoSide: true } : {}) } };
    if (m.total == null) m.total = m.size + (side ? dirBytes(sideIn(slot)) : 0);
    writeTrash(slot, m);
  }
  if (m.tx.phase === "moving") m = settleTrashMove(slot, m);
  else if (m.tx.phase === "restoring") m = settleRestore(slot, m);
  if (hooks && m?.tx?.phase === "notify") m = completeTrash(slot, m);
  return m;
}
/** 只能在网关拿到主端口后跑：先修文件供队列恢复使用，再在队列恢复之后重放通知。 */
export function recoverTrash({ hooks = true } = {}) {
  for (const id of trashIds()) {
    if (SID_BUSY.has(id)) continue;
    try { reconcileSlot(id, hooks); } catch (e) { log(`回收站恢复失败 ${id}: ${e.message}`); }
  }
}
function restoreUnlocked(id) {
  const slot = slotOf(id), before = readTrash(slot, id);
  let meta = reconcileSlot(id, false);
  if (!meta) return before?.tx?.phase === "restoring" ? { ok: true } : { ok: false, error: "not found" };
  if (meta.tx?.phase === "purging") return { ok: false, error: "purge_pending" };
  const target = validProject(meta.project) ? meta.project : projectSlug(realWorkspace());
  const { dir, file, side } = projectParts(target, id);
  const mf = mainIn(slot, id), sd = sideIn(slot), main = absent(mf), attached = absent(sd);
  if (runOfSession(id)) return { ok: false, error: "busy" };
  if (hasLiveCopy(id)) {
    // 老版先放回主记录留下的附件尾巴：只在原项目、记录身份吻合、附件目标空着时补回。
    if (main || !attached?.isDirectory() || absent(side) || hasLiveCopy(id, target)) return { ok: false, error: "exists" };
    const live = absent(file);
    if (!live?.isFile() || (meta.tx ? fileId(live) !== meta.tx.file || fileId(attached) !== meta.tx.side : !legacyRestoreTail(slot, meta)))
      return { ok: false, error: "exists" };
    if (!meta.tx) notifyTrash(id);  // 旧版有可能没跑完 post-commit 钩子；失败时槽位仍可辨认、重试
    if (!saveRestoreMeta(meta)) return { ok: false, error: "write_failed" };
    const normalized = meta.tx ? meta : { ...meta, tx: { v: 1, file: fileId(live), side: fileId(attached) } };
    const restoring = setTrashPhase(slot, normalized, "restoring", { target });
    settleRestore(slot, restoring);
    return { ok: true };
  }
  if (meta.tx.copies) {
    if (!trashCopiesExact(slot, meta)) throw new Error(`Trash files changed: ${id}`);
    // 先检查所有落点，再开始任何换名：同号新一代或任一路径残留都不能被覆盖。
    for (let i = 0; i < meta.tx.copies.length; i++) {
      const p = copyPlaces(slot, meta, i);
      if (absent(p.file) || absent(p.side)) return { ok: false, error: "exists" };
    }
    if (meta.tx.phase === "notify") meta = completeTrash(slot, meta);
    for (let i = 0; i < meta.tx.copies.length; i++) fs.mkdirSync(copyPlaces(slot, meta, i).dir, { recursive: true });
    syncDir(PATHS.projects);
    const restoring = setTrashPhase(slot, meta, "restoring", {
      target, copies: meta.tx.copies.map((c) => ({ ...c, target: c.project })),
    });
    if (!saveRestoreMeta(meta)) {
      settleRestore(slot, restoring);
      return { ok: false, error: "write_failed" };
    }
    try {
      for (let i = 0; i < restoring.tx.copies.length; i++) {
        const p = copyPlaces(slot, restoring, i, true), c = p.copy;
        if (c.side) moveTrashEntry(p.trashSide, p.side, c.side);
        moveTrashEntry(p.trashFile, p.file, c.file);
      }
    } catch (e) {
      try { settleRestore(slot, restoring); } catch (err) { throw new Error(`恢复失败，等待恢复 ${id}: ${e.message}; ${err.message}`, { cause: e }); }
      throw e;
    }
    syncCopyDirs(slot, restoring, true);
    finishRestore(slot, restoring, copyPlaces(slot, restoring, 0, true).file);
    return { ok: true };
  }
  if (!main) return { ok: false, error: "not found" };
  if (fileId(main) !== meta.tx.file || fileId(attached) !== meta.tx.side) throw new Error(`Trash files changed: ${id}`);
  if (absent(side)) {
    // 旧版「主记录已进回收站、附件还留在项目目录」的中断状态：那目录正是没搬完的附件（主记录在格子里
    // 说明没有同号活副本），恢复时认作本会话附件、只搬回主记录，别让用户卡在无法恢复也无法清理（复核 P2-2）
    if (!(meta.tx?.legacyNoSide && !attached)) return { ok: false, error: "exists" }; // 不能吃掉早期留下的附件或同号导入正在写的数据
  }
  if (meta.tx.phase === "notify") meta = completeTrash(slot, meta);
  fs.mkdirSync(dir, { recursive: true });
  syncDir(PATHS.projects);
  const restoring = setTrashPhase(slot, meta, "restoring", { target });
  if (!saveRestoreMeta(meta)) {
    settleRestore(slot, restoring);
    return { ok: false, error: "write_failed" };
  }
  try {
    if (attached) moveTrashEntry(sd, side, meta.tx.side);
    moveTrashEntry(mf, file, meta.tx.file);
  } catch (e) {
    try { settleRestore(slot, restoring); } catch (err) { throw new Error(`恢复失败，等待恢复 ${id}: ${e.message}; ${err.message}`, { cause: e }); }
    throw e;
  }
  syncMove(slot, dir);
  finishRestore(slot, restoring, file);
  return { ok: true };
}
export function restoreSession(id) {
  if (!validTrashId(id)) return { ok: false, error: "bad id" };
  if (SID_BUSY.has(id)) return { ok: false, error: "busy" };
  return restoreUnlocked(id);
}

/** claude 放后台命令输出的地方：它的 TMPDIR（claudeEnv 给的 $PREFIX/tmp）下的 claude-<uid> */
export const claudeTmpRoot = () => path.join(PREFIX ? path.join(PREFIX, "tmp") : CFG.home, "claude-" + process.getuid());
function readDirIfPresent(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { if (e.code === "ENOENT") return []; throw e; }
}
function exactCleanupPaths({ id, cwd }) {
  const c = (...parts) => path.join(CFG.home, ".claude", ...parts);
  const files = [c("file-history", id), c("session-env", id), c("tasks", id), c("debug", id + ".txt")];
  // 联络簿只用 SID 前八位；保留存在同前缀会话时有歧义的目录。
  if (typeof cwd === "string" && path.isAbsolute(cwd) && validName(id.slice(0, 8))) {
    files.push(path.join(cwd, ".cccodroid", "agents", id.slice(0, 8)), agentsDir(cwd, id));
  }
  return files;
}
function exactCleanupForMeta(meta) {
  if (!meta.tx?.copies) return exactCleanupPaths(meta);
  return [...new Set(meta.tx.copies.flatMap((c) => exactCleanupPaths({ id: meta.id, cwd: c.cwd })))];
}
function cleanupPathOk(file, meta) {
  if (typeof file !== "string" || !path.isAbsolute(file) || path.normalize(file) !== file) return false;
  const { id } = meta;
  const tmp = path.relative(claudeTmpRoot(), file).split(path.sep);
  return exactCleanupForMeta(meta).includes(file) ||
    (path.dirname(file) === EDITS_DIR && isEditFor(path.basename(file), id)) ||
    (tmp.length === 2 && validName(tmp[0]) && tmp[1] === id);
}
function directoryTree(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const d of readDirIfPresent(dir).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (!validName(d.name)) throw new Error(`Invalid cleanup entry: ${d.name}`);
      const file = path.join(dir, d.name), r = rel ? rel + "/" + d.name : d.name, st = absent(file);
      if (!st) continue;
      // 目录里新增/删除子项会改目录 mtime，不能拿它判断上次已删一半的旧项；文件则连内容元数据一起认。
      out.push([r, fileId(st), st.isDirectory() ? "d" : `${st.size}:${st.mtimeNs}:${st.ctimeNs}`]);
      if (st.isDirectory()) walk(file, r);   // lstat：软链只记链接本身，不跟出清理根目录
    }
  };
  walk(root, "");
  return out;
}
function cleanupFiles(id, meta) {
  const files = exactCleanupForMeta(meta);
  const head = id.slice(0, 8);
  if (files.length > 4) {
    const collision = trashIds().some((x) => x !== id && x.startsWith(head)) || readDirIfPresent(PATHS.projects).some((d) =>
      d.isDirectory() && readDirIfPresent(path.join(PATHS.projects, d.name)).some((s) => s.name.startsWith(head) && s.name.endsWith(".jsonl") && s.name !== id + ".jsonl"));
    if (collision) files.length = 4;
  }
  for (const d of readDirIfPresent(claudeTmpRoot())) if (d.isDirectory() && validName(d.name)) files.push(path.join(claudeTmpRoot(), d.name, id));
  for (const d of readDirIfPresent(EDITS_DIR)) if (isEditFor(d.name, id)) files.push(path.join(EDITS_DIR, d.name));
  return [...new Set(files)].flatMap((f) => {
    const st = absent(f);
    return st ? [st.isDirectory() ? [f, fileId(st), directoryTree(f)] : [f, fileId(st)]] : [];
  });
}
function removeCleanupFile(file, want, strict = false, tree) {
  const st = absent(file);
  if (st && fileId(st) !== want) {
    if (strict) throw new Error(`Trash file changed: ${path.basename(file)}`);
    return;   // 路径已经被新一代使用，不能再按原路径删
  }
  if (st && !strict && st.isDirectory()) {
    // 旧版正在 purging 的事务没有目录清单：宁可保留，也不能把事务落盘后新写进去的内容一起递归删掉。
    if (!validCleanupTree(tree)) return;
    const known = new Map(tree.map((e) => [e[0], e[1] + ":" + e[2]]));
    const changed = directoryTree(file).some(([rel, id, sig]) => known.get(rel) !== id + ":" + sig);
    // 上次删了一半后，旧项缺失是正常重试；仍在的每一项都必须和原清单相同，新项或新正文则整棵保留。
    if (changed) { log(`清理目录出现新内容，跳过递归删除：${file}`); return; }
  }
  if (st) fs.rmSync(file, { recursive: true, force: true });
  const dir = path.dirname(file);
  if (absent(dir)) syncDir(dir);
}
async function purgeUnlocked(id, { allowRebase = false } = {}) {
  // 检查、写意图、清理和关联状态销账之间不让出事件循环。
  const slot = slotOf(id);
  let meta = reconcileSlot(id, false);
  if (!meta) return false;
  if (!meta.tx) throw new Error(`Cannot purge an incomplete legacy trash slot: ${id}`);
  if (runOfSession(id)) throw trashError("busy", tz("这个会话正在生成中。"));
  const detached = hasLiveCopy(id);
  // 复制回迁 / 备份恢复可能换了 inode。只有界面明确确认「彻底删除、不可恢复」的调用允许重基线；
  // 自动过期、恢复、moving/restoring 都不放宽。先确认正文仍在且类型没变，再把当前身份写进同一事务。
  if (allowRebase && (meta.tx.phase === "ready" || meta.tx.phase === "notify")) {
    if (meta.tx.copies) {
      const states = meta.tx.copies.map((c, i) => {
        const p = copyPlaces(slot, meta, i);
        return { c, main: absent(p.trashFile), side: absent(p.trashSide) };
      });
      if (states.every(({ main, side }) => main?.isFile() && (!side || side.isDirectory()))) {
        const copies = states.map(({ c, main, side }) => ({ ...c, file: fileId(main), side: fileId(side) }));
        if (copies.some((c, i) => c.file !== meta.tx.copies[i].file || c.side !== meta.tx.copies[i].side))
          meta = setTrashPhase(slot, meta, meta.tx.phase, { file: copies[0].file, side: copies[0].side, copies });
      }
    } else {
      const mainSt = absent(mainIn(slot, id)), sideSt = absent(sideIn(slot));
      if (mainSt?.isFile() && (!sideSt || sideSt.isDirectory())) {
        const nextFile = fileId(mainSt), nextSide = fileId(sideSt);
        if (nextFile !== meta.tx.file || nextSide !== meta.tx.side)
          meta = setTrashPhase(slot, meta, meta.tx.phase, { file: nextFile, side: nextSide });
      }
    }
  }
  if (meta.tx.phase === "notify" && !detached) meta = completeTrash(slot, meta);
  if (meta.tx.phase !== "purging") {
    const main = mainIn(slot, id), side = sideIn(slot);
    if (meta.tx.copies ? !trashCopiesExact(slot, meta) :
        fileId(absent(main)) !== meta.tx.file || fileId(absent(side)) !== meta.tx.side) throw new Error(`Trash files changed: ${id}`);
    if (!detached && meta.tx.legacyNoSide && absent(projectParts(meta.project, id).side))
      throw new Error(`旧回收站条目的附件仍在项目目录，无法确认归属：${id}`);
    // 同号已经有活会话，清理范围只能是回收站这格，不能碰共用的文件和状态表。
    meta = setTrashPhase(slot, meta, "purging", { files: detached ? [] : cleanupFiles(id, meta), detached });
  }
  if (detached && !meta.tx.detached) meta = setTrashPhase(slot, meta, "purging", { detached: true });
  // 换名成功但 fsync 失败后的重试也要先确认意图持久化，不能留下看似可恢复的半格。
  syncDir(slot);
  if (!meta.tx.detached) {
    for (const [f, want, tree] of meta.tx.files) removeCleanupFile(f, want, false, tree);
    if (!archiveForget(id)) throw trashError("write_failed", `回收站清理失败 ${id}: archive`);
    if (onSessionRemoved({ phase: "purge", id }) === false)
      throw trashError("write_failed", `回收站清理失败 ${id}: bookmarks / session model`);
    for (const [name, forget] of [["seal", forgetSeal], ["lineage", forgetChild], ["orphan messages", forgetSessionEdits]]) {
      if (!forget(id)) throw trashError("write_failed", `回收站清理失败 ${id}: ${name}`);
    }
    syncDir(CFG.home);
  }
  if (meta.tx.copies) {
    for (let i = meta.tx.copies.length - 1; i >= 0; i--) {
      const p = copyPlaces(slot, meta, i), c = p.copy;
      if (c.side) removeCleanupFile(p.trashSide, c.side, true);
      removeCleanupFile(p.trashFile, c.file, true);
    }
  } else {
    if (meta.tx.side) removeCleanupFile(sideIn(slot), meta.tx.side, true);
    removeCleanupFile(mainIn(slot, id), meta.tx.file, true);
  }
  removeSlot(slot);
  return true;
}

export async function purgeTrash(ids, options = {}) {
  let n = 0;
  const failed = [], selected = [];
  // 一次批量操作先锁住整批：等待前一条清理时，后面的槽位不能被恢复又换成同 ID 的新一代。
  for (const id of new Set(ids)) {
    if (!validTrashId(id)) continue;
    if (SID_BUSY.has(id)) { failed.push(`${id}: busy`); continue; }
    selected.push([id, holdTrashId(id)]);
  }
  for (const [id, release] of selected) {
    try { if (await purgeUnlocked(id, options)) n++; }
    catch (e) { failed.push(`${id}: ${e.message}`); }
    finally { release(); }
  }
  if (failed.length) throw Object.assign(new Error(`回收站清理失败：${failed.join("；").slice(0, 500)}`), { purged: n });
  return n;
}

/** 回收站里放满 30 天的自动清掉，也重试已经确认但未收口的彻底删除。 */
export async function expireTrash() {
  try {
    recoverTrash();
    const cut = Date.now() - TRASH_KEEP_DAYS * 86400000;
    const old = listTrash().filter((m) => !SID_BUSY.has(m.id) && (m.purgePending || m.deletedAt < cut)).map((m) => m.id);
    if (old.length) log(`回收站：清掉 ${await purgeTrash(old)} 个会话`);
    for (const f of readDirIfPresent(EDITS_DIR)) {
      const p = path.join(EDITS_DIR, f.name);
      if (fs.statSync(p).mtimeMs < cut) fs.rmSync(p, { force: true });
    }
  } catch (e) { log("回收站清理失败: " + e.message); }
}

/** 导入和批量清理共用一把 SID 锁。失败在这里释放，成功由导入方在解包完成后释放。 */
export async function lockSessionImport(id) {
  if (!validTrashId(id)) throw new Error("bad id");
  while (SID_BUSY.has(id)) await SID_BUSY.get(id);
  const release = holdTrashId(id);
  try {
    if (absent(slotOf(id))) {
      const pending = reconcileSlot(id, false);
      if (pending?.tx?.phase === "purging") await purgeUnlocked(id);
      else if (pending && !hasLiveCopy(id)) {
        const restored = restoreUnlocked(id);
        if (!restored.ok) throw new Error(`恢复回收站会话失败 ${id}: ${restored.error}`);
      }
    }
    return release;
  } catch (e) {
    release();
    throw e;
  }
}
