import fs from "node:fs";
import path from "node:path";
import { CFG, PATHS, log, tz } from "./config.mjs";
import { NAMES, findSessionCopies, findSessionFile, peekSession, saveNames, stageSessionName } from "./session-index.mjs";
import { hasLiveCopy, lockSessionImport, occupied, validTrashId } from "./session-trash.mjs";
import { projectSlug, realWorkspace } from "./project-store.mjs";
import { sealSession } from "./integrity.mjs";
import { zipEntries, zipExtract, zipToFile } from "./bigfile.mjs";
import { archiveDb, archiveImport, saveArchive } from "./archive-store.mjs";
import { noteManaged } from "./sessmanaged.mjs";

// 保留旧入口的命名导出。网关内部按职责直接引用对应模块。
export { SID_RE } from "./config.mjs";
export { realWorkspace } from "./project-store.mjs";
export { deleteMessage, forkSession, locateUserTurn, undoDelete } from "./session-edit.mjs";
export { rewindFiles, rewindFixup, rewindTargetOk } from "./session-rewind.mjs";
export {
  TRASH_KEEP_DAYS, claudeTmpRoot, expireTrash, inTrash, listTrash, purgeTrash, recoverTrash, restoreSession,
  trashPresence, trashSession,
} from "./session-trash.mjs";

export { skillDirOk } from "./pathguard.mjs";
export { zipBuild, zipRead, zipReadAsync } from "./bigfile.mjs";

/** 导出：manifest.json + sessions/<id>.jsonl + sessions/<id>/…（子代理等） */
// 边读边压边写盘（gw/bigfile.mjs）：一个会话 1 GB 以上也导得出，网关内存不跟着涨。只受 zip32 的 4 GB 和剩余空间限制
const freeBytes = (dir) => { try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return Infinity; } };
/** 按顺序用 O_EXCL 先占住一个导出文件名（空文件占位）。
 *  以前先 existsSync 再写临时文件、最后 rename：同一秒的两个导出都看到名字空着，
 *  后 rename 的会把前一个覆盖掉（稳定性报告 FIND-030）。O_EXCL 让第二个从 -2 开始。
 *  跨进程同样成立；返回 null 表示名字用完了。写失败时调用方要删掉占位文件 */
export function reserveExportFile(dir, stamp) {
  const C = fs.constants;
  for (let k = 1; k < 100; k++) {
    const f = path.join(dir, k === 1 ? `sessions-${stamp}.zip` : `sessions-${stamp}-${k}.zip`);
    let fd;
    try { fd = fs.openSync(f, C.O_WRONLY | C.O_CREAT | C.O_EXCL | (C.O_NOFOLLOW || 0), 0o600); }
    catch (e) { if (e.code === "EEXIST") continue; throw e; }
    try { fs.closeSync(fd); } catch { /* 保留主写入错误 */ }
    return f;
  }
  return null;
}

export async function exportSessions(refs) {
  const entries = [], list = [], selected = new Set();
  const walk = (dir, rel) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, d.name);
      if (d.isDirectory()) walk(f, rel + "/" + d.name);
      else if (d.isFile()) entries.push({ name: rel + "/" + d.name, file: f });
    }
  };
  for (const raw of refs) {
    const ref = raw && typeof raw === "object" ? raw : { id: String(raw) };
    const id = String(ref.id || ""), project = typeof ref.project === "string" ? ref.project : "";
    // zip v1 的主记录路径是 sessions/<id>.jsonl，同 ID 两份无法无损共存在一个包里；必须逐条精确导出。
    if (selected.has(id) || (!project && findSessionCopies(id).length > 1))
      throw new Error(tz("这个会话号有多份记录，请从该条目的菜单单独导出。"));
    selected.add(id);
    const found = findSessionFile(id, undefined, project);
    if (!found) continue;
    const meta = peekSession(found.file);
    entries.push({ name: `sessions/${id}.jsonl`, file: found.file });
    const side = path.join(PATHS.projects, found.project, id);
    if (fs.existsSync(side)) walk(side, `sessions/${id}`);
    // 建档（章节题名、状态、卷关系）也带上：只带 jsonl 的话，换台机器导回来整理过的章节全没了（#98 03-001）
    const arch = archiveDb().sessions[id];
    list.push({ id, project: found.project, title: NAMES[id] || meta.title, renamed: !!NAMES[id], cwd: meta.cwd, mtime: fs.statSync(found.file).mtimeMs, ...(arch ? { archive: arch } : {}) });
  }
  if (!list.length) throw new Error(tz("没有可导出的会话"));
  entries.unshift({ name: "manifest.json", data: JSON.stringify({ format: "cccodroid-sessions", version: 1, exportedAt: Date.now(), sessions: list }, null, 1) });
  const base = process.env.CCAPP_SHARED && fs.existsSync(process.env.CCAPP_SHARED) ? process.env.CCAPP_SHARED : CFG.home;
  const dir = path.join(base, "exports");
  fs.mkdirSync(dir, { recursive: true });
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(tz("导出目录是个软链接，不往里写"));
  if (freeBytes(dir) < (256 << 20)) throw new Error(tz("存储空间不够了"));
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  // 先占名字，再写同目录临时文件，写完再换名：写到一半失败不会在导出目录里留下半截 zip，
  // 也不会毁掉已有导出（197-9.9）。占位和临时文件都用 O_EXCL + O_NOFOLLOW，不跟软链（11-03 审查 L-1）
  const file = reserveExportFile(dir, stamp);
  if (!file) throw new Error(tz("导出目录里同名文件太多了"));
  const C = fs.constants;
  let tmp = null, fd;
  try {
    tmp = file + ".part-" + process.pid + "-" + Math.random().toString(16).slice(2, 6);
    fd = fs.openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | (C.O_NOFOLLOW || 0), 0o600);
  } catch (e) { try { fs.rmSync(file, { force: true }); } catch { /* 不掩盖原导入异常 */ } throw e; }
  let bytes;
  try {
    bytes = await zipToFile(tmp, entries, fd);
    fs.renameSync(tmp, file);   // 覆盖自己占住的空文件
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件尽力清理 */ }
    try { fs.rmSync(file, { force: true }); } catch { /* 导入失败后尽力清理 */ }
    throw e;
  }
  return { file, count: list.length, bytes };
}

// 上次导入的档案没写进磁盘（saveArchive 失败）：同一进程里内存还留着这份，下次导入时顺手再落一次盘，
// 别因为「正文已在、跳过」就永远补不上（BUG-P03）
let archivePending = false;

/** 导入：一律落进当前工作区（cwd 改写成本机工作区，--resume 才找得到）；同 id 已有的跳过。
 *  file 是已经落盘的会话包（路由把请求体直接写到盘上）。逐条按字节范围解到目标位置，主记录边解边改 cwd；
 *  解出来的总量不许吃到只剩 512 MB 空间（目录里写的大小可能是假的，按实际解出来的扣） */
export async function importSessions(file) {
  const ents = zipEntries(file);
  const man = ents.find((e) => e.name === "manifest.json");
  let manifest = {};
  try {
    if (!man || man.usize > (16 << 20)) throw 0;
    const tmp = file + ".manifest";
    await zipExtract(file, man, tmp, { left: 16 << 20 });
    try { manifest = JSON.parse(fs.readFileSync(tmp, "utf8")); } finally { fs.rmSync(tmp, { force: true }); }
  } catch { throw new Error(tz("缺少 manifest.json，不是会话包")); }
  if (manifest.format !== "cccodroid-sessions") throw new Error(tz("不是 cccodroid 会话包"));
  if (!Array.isArray(manifest.sessions) || manifest.sessions.length > 5000) throw new Error(tz("会话包里的会话太多了，分几次导入"));
  // 条目按名字、按会话目录先分好：以前每个会话都把全部条目扫一遍，会话多、条目多时卡住网关（11-03 审查 L-3）
  const byName = new Map(), bySide = new Map();
  for (const e of ents) {
    byName.set(e.name, e);
    const m = /^sessions\/([^/]+)\//.exec(e.name);
    if (m) (bySide.get(m[1]) || bySide.set(m[1], []).get(m[1])).push(e);
  }
  const ws = realWorkspace();
  const dir = path.join(PATHS.projects, projectSlug(ws));
  fs.mkdirSync(dir, { recursive: true });
  const budget = { left: freeBytes(dir) - (512 << 20) };
  if (budget.left <= 0) throw new Error(tz("存储空间不够了"));
  const res = { imported: [], skipped: [] };
  const fixCwd = (l) => {
    if (!l.includes('"cwd"')) return l;
    try { const ev = JSON.parse(l); if (ev.cwd) ev.cwd = ws; return JSON.stringify(ev); } catch { return l; }
  };
  // 后面某条坏了会抛错跳出：前面已经放好的几条，标题照样要落盘（#98 03-002），并告诉前端放好了哪些
  let archDirty = false, namesSaved = true, archSaved = true;
  // 标题 / 档案只补不覆盖：同 ID 的正文已经在本地（重试导入、回收站里恢复出来）时也走这里。
  // 上次元数据写失败、或正文导进来后重启丢了元数据，再导一次同一个包就能补上；本地已有的用户标题 /
  // 用户档案不动（NAMES 先到先得；archiveImport 自己会挡住已有题名的旧档案）——BUG-P03
  const absorbMeta = (s, id) => {
    if (s.renamed && s.title && !NAMES[id]) stageSessionName(id, String(s.title).slice(0, 120));
    if (archiveImport(id, s.archive)) archDirty = true;
  };
  try { for (const s of manifest.sessions || []) {
    const id = String(s.id || "");
    if (!validTrashId(id)) continue;
    const main = byName.get(`sessions/${id}.jsonl`);
    if (!main) continue;
    // 彻底删除、恢复和两个同号导入不能在解包期间交错。失败的删除在发布新会话前先收口，
    // 否则旧档案/封签/文件检查点仍按 SID 共用，后续重试就分不清新旧。
    const release = await lockSessionImport(id);
    try {
      if (hasLiveCopy(id)) { absorbMeta(s, id); res.skipped.push(id); continue; }
      const dst = path.join(dir, id + ".jsonl"), side = path.join(dir, id), hadSide = fs.existsSync(side);
      try {
        // 先解到临时名，整条会话（含子代理记录）都解完再改名：中途失败不留半截会话
        await zipExtract(file, main, dst + ".part", budget, fixCwd);
        const pre = `sessions/${id}/`;
        for (const e of bySide.get(id) || []) {
          if (!e.name.startsWith(pre)) continue;
          const rel = e.name.slice(pre.length);
          if (rel.split("/").some((x) => !x || x === "." || x === "..")) continue;   // 防目录穿越
          const out = path.join(side, rel);
          fs.mkdirSync(path.dirname(out), { recursive: true });
          await zipExtract(file, e, out, budget);
        }
        if (hasLiveCopy(id)) throw occupied();
        fs.renameSync(dst + ".part", dst);
      } catch (err) {
        fs.rmSync(dst + ".part", { force: true });
        if (!hadSide && !hasLiveCopy(id)) fs.rmSync(side, { recursive: true, force: true });
        throw err;
      }
      // 导入的会话按 mtime 排：沿用包里的旧时间会被排到最近 150 条之外、折进旧月份，用户看不到（196-会话.5）。
      // 改成「现在导入的」，列表里立刻能看到
      try { const now = new Date(); fs.utimesSync(dst, now, now); } catch { /* 导入已提交，排序时间可沿用原值 */ }
      sealSession(id, dst, { flag: "imported" });   // 包里的历史谁都能写：第一次接着聊时提醒模型（见 integrity.mjs）
      absorbMeta(s, id);
      noteManaged(id);    // 用户自己导进来的，当应用会话
      res.imported.push(id);
    } finally { release(); }
  } } catch (e) { e.imported = res.imported; throw e; }
  finally {
    namesSaved = saveNames();
    // 档案写错也要如实报（以前只记日志，接口回 200「导入了」但重启后章节档案没了 —— BUG-P03）。
    // 上次没写成的（archivePending）这次一并重试：正文跳过时也得有机会把元数据补上
    if (archDirty || archivePending) {
      if (saveArchive()) archivePending = false;
      else { archivePending = true; archSaved = false; }
    }
  }
  // 标题 / 档案没落盘：正文已经导进来了，别让接口回 200 就完事，调用方要把这条提示给用户（FIND-014、BUG-P03）
  if (!namesSaved) { res.titleWarning = true; log("导入会话：自定义标题没写进去（存储满了或没有权限）"); }
  if (!archSaved) { res.archiveWarning = true; log("导入会话：档案没写进去（存储满了或没有权限）"); }
  return res;
}
