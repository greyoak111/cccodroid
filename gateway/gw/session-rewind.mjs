import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { CFG, log, tz } from "./config.mjs";
import { findSessionCopies, findSessionFile, peekSession, sessionFileMatchesCwd } from "./session-index.mjs";
import { claudeBlocked, claudeCmd, claudeEnv, killTree } from "./claude.mjs";
import { sealed } from "./edition.mjs";
import { sessionRetention } from "./retention.mjs";
import { checkSession, resealAfterEdit } from "./integrity.mjs";
import { forEachLine, writeAll } from "./bigfile.mjs";
import { UC_SEALED, ucPending } from "./userconf.mjs";

/** 把 Claude 改过的文件退回到某条用户消息之前（claude 的文件检查点，只覆盖 Edit / Write / NotebookEdit，命令改的不算）。
 *  每轮一个进程也没关系：检查点记在会话记录里，--resume 起来就能用（2026-10-19 实测）。dryRun 只算会动哪些文件。 */
export async function rewindFiles(sid, userUuid, dryRun, project = "") {
  if (!project && findSessionCopies(sid).length > 1)
    return { ok: false, error: tz("这个会话号有多份记录，请从对话列表重新打开要操作的那一份。") };
  const found = findSessionFile(sid, undefined, project);
  if (!found) return { ok: false, error: tz("找不到这个会话") };
  if (!sessionFileMatchesCwd(found))
    return { ok: false, error: tz("这份会话记录不在它工作目录对应的存储位置，只能查看或导出。先用“移到项目…”把它放回原项目，再续聊或回退。") };
  // 这里也 --resume 起了 claude：它要是往记录里写了什么，是我们起的，不算外部改动（见 integrity.mjs）
  const sf = found.file, dirty = checkSession(sid, sf);
  // 起 claude 就会加载用户级配置：有没确认的改动先别起（发行版亦核 UC_SEALED，与 run.mjs 对齐）
  if (ucPending(sealed() ? UC_SEALED : null)) return { ok: false, error: tz("Claude Code 的用户级配置有改动还没确认。先发一条消息，在弹出的卡片里确认后再试。") };
  const blocked = await claudeBlocked();
  if (blocked) return { ok: false, error: blocked };
  // --resume 只在会话原本所在的项目目录里找得到（同 run.mjs）：不能写死 CFG.workspace，否则项目会话回退必败
  const sessCwd = sf ? peekSession(sf)?.cwd : "";
  const cwd = sessCwd && fs.existsSync(sessCwd) ? sessCwd : (fs.existsSync(CFG.workspace) ? CFG.workspace : CFG.home);
  return new Promise((resolve) => {
    // 试算也会 --resume，和普通对话一样不能让默认或项目保留期清扫会话。
    const [cmd0, args0] = claudeCmd(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--resume", sid,
      "--settings", JSON.stringify({ cleanupPeriodDays: sessionRetention().days })]);
    const child = spawn(cmd0, args0, { cwd, env: claudeEnv(), stdio: ["pipe", "pipe", "pipe"], detached: true });
    let buf = "", done = false, err = "", exited = false, pendingRes = null, killTimer = null;
    const settle = (r) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      if (killTimer) clearTimeout(killTimer);
      resolve(r);
    };
    // 收到 control_response 后先结束 stdin 等进程退出并 resealAfterEdit 再返回，避免紧随其后的续聊撞上旧封条；
    // 最多等 3 秒强杀，防止子进程挂死拖住请求
    const finish = (r) => {
      if (done || pendingRes) return;
      pendingRes = r;
      clearTimeout(t);
      try { child.stdin.end(); } catch { /* 进程可能已先行退出 */ }
      if (exited) { if (sf) resealAfterEdit(sid, sf, dirty); settle(r); return; }
      killTimer = setTimeout(() => { if (!exited) killTree(child); }, 3000);
    };
    const t = setTimeout(() => finish({ ok: false, error: tz("回退超时") }), 60000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");   // 按流解码：多字节字符跨块不会被拆坏
    child.stdout.on("data", (d) => {
      buf += d; let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 1);
        let ev; try { ev = JSON.parse(l); } catch { continue; }
        if (ev.type !== "control_response") continue;
        const r = ev.response || {};
        if (r.subtype === "error") finish({ ok: false, error: String(r.error || "rewind failed") });
        else finish({ ok: true, ...(r.response || {}) });
      }
    });
    child.stderr.on("data", (d) => { err += d; });
    // spawn 失败（loader 缺失/EACCES/ENOMEM）只发 error：不接就是未捕获异常，整个网关退出
    child.on("error", (e) => { exited = true; settle({ ok: false, error: e.code || e.message }); });
    child.stdin.on("error", () => {});
    child.on("close", () => {
      exited = true;
      if (sf) resealAfterEdit(sid, sf, dirty);
      settle(pendingRes || { ok: false, error: err.trim().slice(-300) || "claude exited" });
    });
    child.stdin.write(JSON.stringify({ type: "control_request", request_id: "rw-" + Date.now(), request: { subtype: "rewind_files", user_message_id: userUuid, dry_run: !!dryRun } }) + "\n");
  });
}

/** claude 自己的回退跨文件系统时会悄悄失败：备份在应用私有目录，工作区在 /sdcard（FUSE），
 *  改过的文件写不回去（新建的文件删得掉），响应照样说成功（2026-10-19 实测）。
 *  这里按会话记录里的快照逐个核对 files（试算给的清单），不对的自己从备份拷回去 / 删掉。
 *  目标状态：这条消息的快照里有 → 用它的备份（备份名为 null 表示那时文件不存在）；
 *  没有（之后才第一次改到）→ 用之后最早一份快照里的备份，那就是第一次改之前的样子。 */
// 回退补救要写的地方：会话记录（可以是导入进来的）决定写哪、写什么，所以应用私有目录里只许写工作区——
// 不然一个构造的会话能把备份写进 ~/.bashrc、~/.claude/settings.json 这类文件，下次启动就跑起来（审查 v0.5.7 L6）。
// 工作区以外的项目目录（/sdcard 上的）照常，回退本来就要能改它们。按真实路径判，软链绕不过去
function realOf(p) {
  let cur = path.resolve(p), rest = "";
  for (;;) {
    try { return path.join(fs.realpathSync(cur), rest); } catch { /* 继续向上查找可解析的祖先目录 */ }
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(p);
    rest = path.join(path.basename(cur), rest); cur = up;
  }
}
const inside = (p, root) => p === root || p.startsWith(root + path.sep);
/** 会话记录里出现过的 cwd（老记录/导入包都可能有；用来限定回退补救能碰的目录）。
 *  只读前 500 行（forEachLine 返回 false 会提前停），避免在超大记录上多扫一遍。
 *  500 行之后才出现的 cwd 不会进 roots，那种项目的回退会被跳过（宁可少修，不写错地方）。 */
function sessionRoots(sessionFile) {
  const roots = new Set();
  let n = 0;
  try {
    forEachLine(sessionFile, (l) => {
      if (n++ >= 500) return false;
      if (!l.includes('"cwd"')) return;
      try { const e = JSON.parse(l); if (typeof e.cwd === "string" && path.isAbsolute(e.cwd)) roots.add(realOf(e.cwd)); } catch { /* 损坏的行不能授权新的根目录 */ }
    });
  } catch { /* 历史不可读时不扩展授权根目录 */ }
  return [...roots];
}
export function rewindTargetOk(want, roots = []) {
  if (typeof want !== "string" || !path.isAbsolute(want)) return false;
  // 私有目录按整个 App 数据目录算（files 之外还有 shared_prefs、databases、app_webview…，11-03 审查 M-7）
  const r = realOf(want), ws = realOf(CFG.workspace), priv = realOf(path.dirname(path.dirname(CFG.home)));
  // 只允许工作区或这条会话自己记录过的项目目录：以前「不在私有目录内就放行」，
  // 导入的恶意会话能把 /sdcard 下的任意文件写/删掉（审查 11-05）
  if (r === ws) return false;
  if (inside(r, ws)) return true;
  if (inside(r, priv)) return false;   // .claude、shared_prefs 等私有数据，即使会话 cwd=home 也不许
  return roots.some((root) => { if (typeof root !== "string" || !root) return false; const rr = realOf(root); return rr !== ws && inside(r, rr); });
}
export function rewindFixup(sessionFile, sid, uuid, files) {
  const snaps = [];   // [{ id, backups }]，同一条消息的快照更新合并进去
  try {
    forEachLine(sessionFile, (l) => {
      // 两种记录：每条用户消息一份快照（file-history-snapshot）；轮次中途第一次改到某个文件时补一条 file-history-delta，挂到它所属的快照上
      const snap = l.includes('"file-history-snapshot"'), delta = l.includes('"file-history-delta"');
      if (!snap && !delta) return;
      let ev; try { ev = JSON.parse(l); } catch { return; }
      const sn = ev.snapshot || {}, id = delta ? ev.snapshotMessageId : (ev.messageId || sn.messageId);
      if (!id) return;
      let cur = snaps.find((x) => x.id === id);
      if (!cur) snaps.push(cur = { id, backups: {} });
      if (delta) { if (ev.trackingPath && ev.backup) cur.backups[ev.trackingPath] = ev.backup; }
      else Object.assign(cur.backups, sn.trackedFileBackups || {});
    });
  } catch { return { fixed: 0, failed: 0 }; }
  const at = snaps.findIndex((x) => x.id === uuid);
  if (at < 0) return { fixed: 0, failed: 0 };
  // 项目会话的相对快照路径相对该会话的 cwd，不能写死 CFG.workspace（同 rewindFiles）
  const sessCwd = peekSession(sessionFile)?.cwd;
  const roots = sessionRoots(sessionFile);
  const baseCwd = sessCwd && path.isAbsolute(sessCwd) ? sessCwd : (roots[0] || CFG.workspace);
  const absOf = (k, b) => b && b.realParentDir ? path.join(b.realParentDir, path.basename(k)) : path.resolve(baseCwd, k);
  const hist = path.join(CFG.home, ".claude", "file-history", sid);
  let fixed = 0, failed = 0;
  for (const want of files || []) {
    const wantReal = realOf(want);
    let entry;
    for (let i = at; i < snaps.length && entry === undefined; i++) {
      for (const [k, b] of Object.entries(snaps[i].backups)) {
        const p = absOf(k, b);
        if (p === want || realOf(p) === wantReal) { entry = b; break; }
      }
    }
    if (entry === undefined) continue;                 // 快照里查不到：不碰
    if (!rewindTargetOk(want, roots)) { failed++; log(`回退补救跳过 ${want}：不在工作区或这条会话的项目目录里`); continue; }
    // 备份文件名只许是 file-history 目录里的一个文件，不许带路径跳出去
    if (entry.backupFileName && (typeof entry.backupFileName !== "string" || entry.backupFileName !== path.basename(entry.backupFileName) || entry.backupFileName.startsWith("."))) { failed++; continue; }
    try {
      if (!entry.backupFileName) {                     // 那时还不存在
        if (fs.existsSync(want)) { fs.unlinkSync(want); fixed++; }
        continue;
      }
      const src = path.join(hist, entry.backupFileName);
      const data = fs.readFileSync(src);
      let curr = null; try { curr = fs.readFileSync(want); } catch { /* 目标不存在也需从备份恢复 */ }
      if (curr && curr.equals(data)) continue;
      fs.mkdirSync(path.dirname(want), { recursive: true });
      // 建完上级再按真实路径判一次（中途换成软链的），最后一段不跟软链
      if (!rewindTargetOk(want, roots)) { failed++; continue; }
      // 直接 O_TRUNC 写目标：满盘/写入中断会留下半截或空文件，原内容不在目标路径（195-Y.5）。
      // 先写同目录临时文件，写完 fsync 再换名；目标本身是软链/目录就不碰
      let mode = 0o644; try { const st = fs.lstatSync(want); if (!st.isFile()) { failed++; continue; } mode = st.mode & 0o777; } catch { /* 创建新文件时使用默认权限 */ }
      const tmp = path.join(path.dirname(want), `.rewind-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`);
      let fd = null;
      try {
        fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
        writeAll(fd, data); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
        if (!rewindTargetOk(want, roots)) throw new Error("target changed");
        try { if (!fs.lstatSync(want).isFile()) throw new Error("not a file"); } catch (e) { if (e.code !== "ENOENT") throw e; }
        fs.renameSync(tmp, want);
        fixed++;
      } catch (e) { try { if (fd != null) fs.closeSync(fd); } catch { /* 保留写入错误 */ } try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清理失败不覆盖写入错误 */ } throw e; }
    } catch (e) { failed++; log(`回退补救失败 ${want}: ${e.message}`); }
  }
  return { fixed, failed };
}
