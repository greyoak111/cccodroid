// 跨存储目录移动会话的可恢复事务。
// Android 私有目录不能依赖 hard link；最终 .jsonl 只做原子换名，绝不逐块暴露半成品。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { log, tz } from "./config.mjs";
import { invalidateSessionPeek, validSessionProject } from "./session-index.mjs";
import { flushPendingSessModel, moveSessModel } from "./sessmodel.mjs";
import { moveBookmarks } from "./bookmarks.mjs";
import { readSmallFile } from "./saferead.mjs";
import { resealAfterEdit } from "./integrity.mjs";
import { rewriteLines } from "./bigfile.mjs";
import { lineageForget } from "./lineage.mjs";
import { writeAtomic } from "./statefile.mjs";

const KIND = "cccodroid-session-move-v1";
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const PHASES = new Set(["preparing", "rewriting", "ready", "publishing"]);

export function sessionMoveJournal(src, dst) {
  const key = crypto.createHash("sha256").update(path.resolve(src)).digest("hex").slice(0, 16);
  return `${dst}.mv-${key}.json`;
}
const newTmp = (dst) => `${dst}.mv-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
const identity = (st) => ({ dev: String(st.dev), ino: String(st.ino) });
const sameIdentity = (st, id) => !!st && !!id && String(st.dev) === id.dev && String(st.ino) === id.ino;
const sourceIdentity = (st) => ({ ...identity(st), size: String(st.size), mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs) });
const sameSource = (st, id) => sameIdentity(st, id) && String(st.size) === id.size && String(st.mtimeNs) === id.mtimeNs && String(st.ctimeNs) === id.ctimeNs;
function statOf(file, follow = false) {
  try { return follow ? fs.statSync(file, { bigint: true }) : fs.lstatSync(file, { bigint: true }); }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
}
function hashFile(file, noFollow = true) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (noFollow ? NOFOLLOW : 0));
  try {
    const h = crypto.createHash("sha256"), buf = Buffer.allocUnsafe(1024 * 1024);
    let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
    return h.digest("hex");
  } finally { fs.closeSync(fd); }
}
const published = (st, j) => !!st?.isFile() && sameIdentity(st, j.tmpId) && String(st.size) === j.tmpSize;
const placeholder = (st, j) => !!st?.isFile() && sameIdentity(st, j.placeholderId) && st.size === 0n && (Number(st.mode) & 0o777) === 0;
function conflict() {
  return new Error(tz("上次移动中断后，源或目标记录已经变了；为避免误删，没有继续。请先核对这两份会话记录。"));
}
function badJournal(e = null) {
  return new Error(tz("会话移动的恢复记录不完整；没有删除或覆盖会话，请先核对源和目标记录。"), e ? { cause: e } : undefined);
}
function writeJournal(file, j) {
  if (!writeAtomic(file, JSON.stringify(j), { mode: 0o600 })) throw new Error("session move journal write failed");
}
function createJournal(file, j) {
  let fd = null, created = false;
  try {
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    created = true;
    fs.writeFileSync(fd, JSON.stringify(j)); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
  } catch (e) {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    if (created) try { fs.rmSync(file, { force: true }); } catch {}
    throw e;
  }
}
function readJournal(file, base) {
  const raw = readSmallFile(file);
  if (!raw) throw badJournal();
  let j;
  try { j = JSON.parse(raw); } catch (e) { throw badJournal(e); }
  if (!j || j.kind !== KIND || !PHASES.has(j.phase) || j.sid !== base.sid || typeof j.src !== "string" || j.dst !== base.dst ||
      j.cwd !== base.cwd || j.project !== base.project || typeof j.tmp !== "string" || path.dirname(j.tmp) !== path.dirname(j.dst) ||
      !path.basename(j.tmp).startsWith(path.basename(j.dst) + ".mv-") || !j.srcId || !j.srcHash) throw badJournal();
  // 未传源项目的重试只能认领同一 projects 根目录内、路径和清单文件名都能互相校验的源。
  const from = path.basename(path.dirname(j.src));
  const src = path.join(path.dirname(path.dirname(base.dst)), from, path.basename(base.dst));
  if (!validSessionProject(from) || j.src !== src || (base.src && j.src !== base.src) || file !== sessionMoveJournal(src, base.dst)) throw badJournal();
  return j;
}
function removeIfIdentity(file, id, isDir = false) {
  const st = statOf(file);
  if (!st || !sameIdentity(st, id) || (isDir ? !st.isDirectory() : !st.isFile())) return false;
  fs.rmSync(file, { force: true, recursive: isDir });
  return true;
}

/** 准备完整临时记录。崩溃重入时，登记过 inode 的半成品可删；未登记的绝不按名字或权限猜。 */
function prepare(journal, j) {
  const old = statOf(j.tmp);
  if (old) {
    if (!j.tmpId) {
      // 极小窗口：临时文件已创建、inode 尚未写进清单。保留旧文件，换一个新事务名继续。
      j.tmp = newTmp(j.dst); j.phase = "preparing"; writeJournal(journal, j);
    } else if (sameIdentity(old, j.tmpId) && old.isFile()) fs.rmSync(j.tmp, { force: true });
    else throw conflict();
  }
  let fd = null;
  try {
    fd = fs.openSync(j.tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    j.tmpId = identity(fs.fstatSync(fd, { bigint: true })); j.phase = "rewriting";
    writeJournal(journal, j);
    fs.closeSync(fd); fd = null;
    rewriteLines(j.src, j.tmp, (line) => {
      if (!line.includes('"cwd"')) return line;
      try { const ev = JSON.parse(line); if (ev.cwd) ev.cwd = j.cwd; return JSON.stringify(ev); } catch { return line; }
    });
    const src = statOf(j.src, true);
    if (!src?.isFile() || !sameSource(src, j.srcId)) throw conflict();
    fs.utimesSync(j.tmp, new Date(j.atimeMs), new Date(j.mtimeMs));
    fs.chmodSync(j.tmp, j.mode);
    const tmp = statOf(j.tmp);
    if (!tmp?.isFile() || !sameIdentity(tmp, j.tmpId)) throw conflict();
    j.tmpSize = String(tmp.size); j.tmpHash = hashFile(j.tmp); j.phase = "ready";
    writeJournal(journal, j);
  } catch (e) {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    if (j.tmpId) try { removeIfIdentity(j.tmp, j.tmpId); } catch {}
    try { fs.rmSync(journal, { force: true }); } catch {}
    throw e;
  }
}

function resume(journal, j, recovered) {
  const sideSrc = path.join(path.dirname(j.src), j.sid), sideDst = path.join(path.dirname(j.dst), j.sid);
  let src = statOf(j.src, true);
  if (src && (!src.isFile() || !sameSource(src, j.srcId))) throw conflict();
  if (recovered && src && hashFile(j.src, false) !== j.srcHash) throw conflict();
  let preparedHere = false;
  if (j.phase === "preparing" || j.phase === "rewriting") {
    if (!src) throw conflict();
    prepare(journal, j); preparedHere = true;
  }

  let dst = statOf(j.dst), publishedHere = false;
  if (!published(dst, j)) {
    if (!src) throw conflict();
    const tmp = statOf(j.tmp);
    if (!tmp?.isFile() || !sameIdentity(tmp, j.tmpId) || String(tmp.size) !== j.tmpSize) throw conflict();
    if (recovered && !preparedHere && hashFile(j.tmp) !== j.tmpHash) throw conflict();
    let madePlaceholder = false;
    if (dst) {
      if (!placeholder(dst, j)) throw conflict();
    } else {
      let fd = null;
      try {
        fd = fs.openSync(j.dst, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0);
        j.placeholderId = identity(fs.fstatSync(fd, { bigint: true })); madePlaceholder = true;
      } finally { if (fd !== null) fs.closeSync(fd); }
    }
    j.phase = "publishing";
    try { writeJournal(journal, j); }
    catch (e) { if (madePlaceholder) try { removeIfIdentity(j.dst, j.placeholderId); } catch {} throw e; }
    dst = statOf(j.dst);
    if (!placeholder(dst, j)) throw conflict();
    try { fs.renameSync(j.tmp, j.dst); }
    catch (e) {
      try { removeIfIdentity(j.dst, j.placeholderId); } catch {}
      try { removeIfIdentity(j.tmp, j.tmpId); } catch {}
      try { fs.rmSync(journal, { force: true }); } catch {}
      throw e;
    }
    dst = statOf(j.dst); publishedHere = true;
  }
  if (!published(dst, j)) throw conflict();
  if (recovered && !publishedHere && !preparedHere && hashFile(j.dst) !== j.tmpHash) throw conflict();

  if (j.side) {
    const ss = statOf(sideSrc), ds = statOf(sideDst);
    if (ss) {
      if (!ss.isDirectory() || !sameIdentity(ss, j.side)) throw conflict();
      if (ds) throw conflict();
      try { fs.renameSync(sideSrc, sideDst); }
      catch (e) {
        try { removeIfIdentity(j.dst, j.tmpId); } catch {}
        try { fs.rmSync(journal, { force: true }); } catch {}
        throw new Error(tz("会话附带的文件没搬过去，会话留在原处：{err}", { err: e.code || e.message }));
      }
    } else if (!ds?.isDirectory() || !sameIdentity(ds, j.side)) throw conflict();
  }

  src = statOf(j.src, true);
  if (src) {
    if (!src.isFile() || !sameSource(src, j.srcId)) throw conflict();
    try { fs.rmSync(j.src, { force: true }); }
    catch (e) {
      if (j.side && !statOf(sideSrc) && sameIdentity(statOf(sideDst), j.side)) {
        try { fs.renameSync(sideDst, sideSrc); } catch (e2) { log(`⚠️ 会话 ${j.sid.slice(0, 8)} 的附件没能搬回：${e2.code || e2.message}`); }
      }
      try { removeIfIdentity(j.dst, j.tmpId); } catch {}
      try { fs.rmSync(journal, { force: true }); } catch {}
      throw new Error(tz("原来的会话记录删不掉，会话留在原处：{err}", { err: e.code || e.message }));
    }
  }
  resealAfterEdit(j.sid, j.dst, j.dirty);
  invalidateSessionPeek(j.src); invalidateSessionPeek(j.dst); lineageForget(j.sid);
  // 源可能已经不存在，旧版清单也可能没传 sourceProject。只认事务实际搬动的目录。
  // 任一表未提交就保留清单。重试沿用目标身份检查，已迁移的表是幂等的。
  const from = path.basename(path.dirname(j.src));
  if (!moveSessModel(j.sid, from, j.project) || !moveBookmarks(j.sid, from, j.project))
    throw new Error(tz("没保存上：存储满了或没有权限"));
  try { fs.rmSync(journal, { force: true }); }
  catch (e) { log(`会话移动：事务清单没清掉（${e.code || e.message}）`); }
  log(`📁 会话 ${j.sid.slice(0, 8)} → ${j.label || j.project}`);
  return { ok: true, project: j.project, cwd: j.cwd };
}

export function startSessionMove({ journal, sid, src, dst, cwd, project, sourceProject = "", dirty, st, label = "" }) {
  const srcBig = statOf(src, true);
  if (!srcBig?.isFile()) throw conflict();
  if (!flushPendingSessModel()) throw new Error(tz("没保存上：存储满了或没有权限"));
  const side = statOf(path.join(path.dirname(src), sid));
  const j = {
    kind: KIND, phase: "preparing", sid, src, dst, cwd, project, sourceProject, label,
    tmp: newTmp(dst), tmpId: null, tmpSize: "", tmpHash: "", placeholderId: null,
    srcId: sourceIdentity(srcBig), srcHash: hashFile(src, false),
    mode: st.mode & 0o777, atimeMs: st.atimeMs, mtimeMs: st.mtimeMs, dirty: dirty || null,
    side: side?.isDirectory() ? identity(side) : null, createdAt: Date.now(),
  };
  createJournal(journal, j);
  return resume(journal, j, false);
}

export function resumeSessionMove({ journal, sid, src, dst, cwd, project }) {
  return resume(journal, readJournal(journal, { sid, src, dst, cwd, project }), true);
}

// 删源后崩溃，再从列表重试时只能看到目标。不能把仍有清单的移动直接判成 same。
export function resumePublishedMove({ sid, dst, cwd, project }) {
  const dir = path.dirname(dst), prefix = path.basename(dst) + ".mv-";
  const files = fs.readdirSync(dir).filter((name) => name.startsWith(prefix) && /^[0-9a-f]{16}\.json$/.test(name.slice(prefix.length)));
  if (!files.length) return null;
  if (files.length !== 1) throw conflict();
  const journal = path.join(dir, files[0]);
  const j = readJournal(journal, { sid, dst, cwd, project });
  if (j.phase !== "publishing" || statOf(j.src) || !published(statOf(dst), j)) throw conflict();
  return resume(journal, j, true);
}
