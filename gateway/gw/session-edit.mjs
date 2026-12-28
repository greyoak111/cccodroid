import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CFG, LAST_LANG, log, tr, tz } from "./config.mjs";
import {
  EDITS_DIR, NAMES, invalidateSessionPeek, absent, fileId, findSessionCopies, findSessionFile, peekSession, saveNames, stageSessionName,
} from "./session-index.mjs";
import { runOfSession } from "./runs.mjs";
import { recordPrimary } from "./lineage-store.mjs";
import { lineageForget } from "./lineage.mjs";
import { checkSession, neutralizeMarkers, resealAfterEdit, sealSession, isInjected } from "./integrity.mjs";
import { forEachLine, lineWriter } from "./bigfile.mjs";
import { isObj, loadState, saveState, stateUnread } from "./statefile.mjs";
import { noteManaged } from "./sessmanaged.mjs";

// ── 分叉：从某一轮之后另起一个会话 ──
// 把 transcript 从头抄到「这一轮的最后一行」（下一条用户消息之前），换个会话号写成新文件。
// 和 claude 自带的 --fork-session 是一回事，只是能挑从哪一轮分。原会话一个字节都不动。
// 定位那一轮：前端给出这一轮的用户消息原文 + 它后面还有几条用户消息（after）。
// 斜杠命令在界面上有气泡、在 transcript 里却是 <command-name> 行，单靠计数会错位，
// 所以先按原文找候选，再取倒数位置最接近 after 的那条；原文一条都对不上就拒绝，绝不切错地方。
const forkNorm = (t) => String(t || "").replace(/\[图片\]/g, "").replace(/\s+/g, " ").trim();
function forkUserText(ev) {
  if (!ev || ev.type !== "user" || ev.isSidechain || ev.isMeta || ev.isCompactSummary) return null;
  const c = ev.message?.content;
  if (typeof c === "string") return c && !isInjected(c) ? c : null;
  if (!Array.isArray(c)) return null;
  const texts = c.filter((x) => x.type === "text" && x.text && !isInjected(x.text)).map((x) => x.text);
  // 「图片随消息发」时原话里已有 @图片路径，不再补一行 [图片]
  if (c.some((x) => x.type === "image") && !texts.some((x) => /@\/\S+\.(png|jpe?g|gif|webp)\b/i.test(x))) texts.push("[图片]");
  return texts.length ? texts.join("\n") : null;
}

// ── 分叉（续）/ 回退 / 回收站 / 导出导入 ───────────────────────────────
// 界面给了这条消息的 uuid（从历史读出来的都有）就按 uuid 认；原文 + 后面还有几条只是兜底：
// 只读了中间一段时界面数不全后面的条数，同样的话问过两次就可能认到另一轮（审查 #49 P1-2）
export function locateUserTurn(id, userText, after, uuid = "", latest = false, replyUuid = "", project = "") {
  if (!project && findSessionCopies(id).length > 1) return { ok: false, status: 409, message: tz("这个会话号有多份记录，请从对话列表重新打开要操作的那一份。") };
  const found = findSessionFile(id, undefined, project);
  if (!found) return { ok: false, status: 404, message: tz("找不到这个会话。") };
  // 只加载了最近一页时，提问可能不在 DOM。回复 uuid 是精确定位依据：按它在主链里的行号找前一条真实提问，
  // 只多记一个行号，不为一整份大会话另建父子索引。给了 uuid 却对不上时仍拒绝，不能退回原文猜。
  const wantReply = String(replyUuid || "");
  if (wantReply && !/^[\w-]{1,100}$/.test(wantReply)) return { ok: false, status: 409, message: tz("在会话记录里找不到这一轮，刷新后再试。") };
  let replyAt = -1;
  // 按行流式读（gw/bigfile.mjs）：会话 1 GB 以上时整份读成字符串会超过 V8 单串上限，分叉、回退、删消息全挂
  const users = [];
  const count = forEachLine(found.file, (line, i) => {
    if (wantReply && replyAt < 0 && line.includes(wantReply)) {
      try { const ev = JSON.parse(line); if (ev?.uuid === wantReply && ev.type === "assistant" && !ev.isSidechain) replyAt = i; } catch { /* 损坏的行不能作为回复定位依据 */ }
    }
    if (!line.includes('"user"')) return;
    // 工具结果（带 toolUseResult 键）不是用户说的话：不解析，读几百 MB 的文件结果时省掉大部分时间（审查 v0513b 低-7）。
    // 认的是「,"toolUseResult":」——字符串值里的引号一定转义成 \"，正文里出现这个词不会被误认
    if (line.includes(',"toolUseResult":')) return;
    let ev; try { ev = JSON.parse(line); } catch { return; }
    const t = forkUserText(ev);
    // 只留比对要用的：全文的哈希和前 80 个字。存全文的话，每条都贴了大段文字的会话光这张表就能吃掉上 GB。
    // 前 80 字要另拷一份：V8 的 slice 只是切片，背后拽着整条原文不放
    if (t != null) { const n = forkNorm(t); users.push({ i, h: crypto.createHash("sha1").update(n).digest("hex"), t80: Buffer.from(n.slice(0, 80)).toString(), uuid: ev.uuid || null }); }
  });
  // 脉络卡片「从这里分叉」：不指哪一轮，就是最新一轮（整段抄过去）
  if (latest) return users.length ? { ok: true, found, count, users, best: users.length - 1 } : { ok: false, status: 409, message: tz("这个会话里还没有你的消息，没法分叉。") };
  if (uuid) {
    const j = users.findIndex((u) => u.uuid === uuid);
    if (j >= 0) return { ok: true, found, count, users, best: j };
    // 给了 uuid 却对不上：记录变过（压缩、别处改过），按原文或另一条回复猜都可能认错轮，宁可让人刷新（#52 P1-2）
    return { ok: false, status: 409, message: tz("在会话记录里找不到这一轮，刷新后再试。") };
  }
  if (wantReply) {
    if (replyAt < 0) return { ok: false, status: 409, message: tz("在会话记录里找不到这一轮，刷新后再试。") };
    let best = -1;
    for (let j = 0; j < users.length && users[j].i < replyAt; j++) best = j;
    if (best < 0) return { ok: false, status: 409, message: tz("这条回复前面没有你的消息，没法从这里分叉") };
    return { ok: true, found, count, users, best };
  }
  const want = forkNorm(neutralizeMarkers(userText)), head = want.slice(0, 80), wh = crypto.createHash("sha1").update(want).digest("hex");
  const same = (u) => u.h === wh || (head.length >= 8 && (u.t80.startsWith(head) || want.startsWith(u.t80)));
  // 没 uuid 的只会是这次刚发、还在尾巴上的消息，界面数「后面还有几条」是准的：
  // 只有一条同文就是它；好几条同文时必须恰好对上条数，对不上就拒绝，不挑「最接近的」去猜（#52 P1-2）
  const cand = users.map((u, j) => (same(u) ? j : -1)).filter((j) => j >= 0);
  const exact = cand.filter((j) => users.length - 1 - j === (Number(after) || 0));
  const best = cand.length === 1 ? cand[0] : exact.length === 1 ? exact[0] : -1;
  if (!cand.length) return { ok: false, status: 409, message: tz("在会话记录里找不到这一轮，刷新后再试。") };
  if (best < 0) return { ok: false, status: 409, message: tz("这句话在会话里出现了好几次，认不准是哪一轮。重新打开这个会话再试。") };
  return { ok: true, found, count, users, best };
}

export function forkSession(id, userText, after, { before = false, uuid = "", latest = false, replyUuid = "", project = "" } = {}) {
  const loc = locateUserTurn(id, userText, after, uuid, latest && !before, replyUuid, project);
  if (!loc.ok) return loc;
  const { found, count, users } = loc;
  const best = before ? loc.best - 1 : loc.best;      // 回退：只留这条之前的
  const cut = best + 1 < users.length ? users[best + 1].i : count;
  if (cut === count && runOfSession(id)) return { ok: false, status: 409, message: tz("这一轮还在生成，等它答完再分叉。") };
  const nid = crypto.randomUUID();
  const dir = path.dirname(found.file);
  const dirty = checkSession(id, found.file);          // 原会话不干净（导入的、在别处改过的），分出来的也带着标记
  let at = null;   // 分叉点：抄过去的最后一条链上消息（脉络的主父记录用）
  // 先写临时文件，抄完再换名：写到一半被杀不会在列表里留下一个 UUID 合法、内容只到一半的新会话（195-Y.6）
  const finalFile = path.join(dir, nid + ".jsonl"), tmpFile = path.join(dir, nid + ".jsonl.part-" + process.pid);
  const w = lineWriter(tmpFile);
  try {
    forEachLine(found.file, (line, i) => {
      if (i >= cut) return false;
      if (!line.trim()) return;
      if (line.includes('"uuid"')) { try { const e = JSON.parse(line); if (e.uuid && !e.isSidechain && /^(user|assistant|system)$/.test(e.type)) at = e.uuid; } catch { /* 非 JSON 行不参与链头推断 */ } }
      if (!line.includes(id)) return w.write(line);
      // 解析失败才原样抄；写盘出错不能落进这个 catch 再写一遍（BUG-P02：重复行、坏行照样发布）
      let out = line;
      try { const ev = JSON.parse(line); if (ev.sessionId === id) { ev.sessionId = nid; out = JSON.stringify(ev); } } catch { /* 无法解析的历史行原样保留 */ }
      w.write(out);
    });
    w.close();      // flush + fsync 出错也算失败：删临时文件，不发布（BUG-P02）
  } catch (e) {
    try { w.close(); } catch { /* 保留原写入异常 */ }
    try { fs.rmSync(tmpFile, { force: true }); } catch { /* 未提交的临时会话，清理失败不覆盖原错误 */ }
    throw e;
  }
  // 同名目录里是子代理记录、超长工具结果：一起抄过去，引用它们的路径照旧有效
  // 抄不全就不分叉：分出来的会话读不到子代理过程，还报成功（#98 03-003 同类）。原会话没动，删掉抄了一半的
  const side = path.join(dir, id);
  let sideDir = false; try { sideDir = fs.statSync(side).isDirectory(); } catch { /* 无同名附件目录则只分叉正文 */ }
  if (sideDir) try { fs.cpSync(side, path.join(dir, nid), { recursive: true }); }
  catch (e) {
    fs.rmSync(path.join(dir, nid), { recursive: true, force: true });
    fs.rmSync(tmpFile, { force: true });
    return { ok: false, status: 500, message: tz("会话附带的文件没抄过去，没有分叉：{err}", { err: e.code || e.message }) };
  }
  try { fs.renameSync(tmpFile, finalFile); }
  catch (e) { fs.rmSync(path.join(dir, nid), { recursive: true, force: true }); fs.rmSync(tmpFile, { force: true }); return { ok: false, status: 500, message: tz("分叉的会话没能落盘：{err}", { err: e.code || e.message }) }; }
  sealSession(nid, finalFile, { flag: dirty || undefined });
  noteManaged(nid);   // 新会话号是网关起的：不记的话会被当成外部会话归进杂项
  const title = (NAMES[id] || peekSession(found.file).title || "").slice(0, 100);
  stageSessionName(nid, title + " · " + tr(LAST_LANG, before ? tz("回退") : tz("分叉"))); saveNames();
  recordPrimary(nid, id, at, before ? "rewind" : "fork");
  log(`会话分叉 ${id.slice(0, 8)} → ${nid.slice(0, 8)}（保留 ${best + 1}/${users.length} 轮）`);
  return { ok: true, id: nid, project: found.project, title: NAMES[nid], kept: best + 1, total: users.length };
}

// ── 删一条消息：用户的一条提问，或 Claude 的一整条回复（含它的工具调用和结果） ──
// 原地改 transcript：删掉的行从文件里拿走，后面挂在它们身上的行（parentUuid）顺着链接到最近一个没删的祖先，
// claude 下一轮 --resume 沿 parentUuid 回溯时就看不到它们了。改前整份抄进回收站的 .edits/（留 30 天），撤销就是抄回来。
// 文件检查点（file-history-snapshot）、摘要这些不在对话链上的行不动。
const UNDO = new Map();
// UNDO：会话号 → 最近一次删消息的 { backup, size, mtimeNs, file }：撤销前核对文件身份和内容元数据都没再变过
// ORPHAN_HEADS：会话号 → 提问被删掉的那几轮回复的第一行 uuid（见 deleteMessage 里的 B04）。
// 以前只在内存里：网关重启后守卫失效，删那条合并气泡会把上一轮的回复一起删掉（195-A.1）。落盘保存
const ORPHAN_FILE = path.join(CFG.home, "ccapp-session-orphans.json");
const ORPHAN_HEADS = new Map();
function loadOrphans() {
  const r = loadState(ORPHAN_FILE, {
    shape: (j) => {
      if (!isObj(j)) return undefined;
      const o = {};
      for (const [k, v] of Object.entries(j)) if (Array.isArray(v)) o[k] = v.filter((x) => typeof x === "string").slice(-200);
      return o;
    },
    fallback: () => ({}),
  });
  // 读盘故障解除后再补旧表；不能拿空的回落值当成已清理。
  if (r.bad && !r.kept) return false;
  for (const [k, v] of Object.entries(r.data)) if (v.length && !ORPHAN_HEADS.has(k)) ORPHAN_HEADS.set(k, new Set(v));
  return true;
}
let orphansLoaded = false;
function ensureOrphans() {
  if (!orphansLoaded || stateUnread(ORPHAN_FILE)) orphansLoaded = loadOrphans();
  return orphansLoaded;
}
function saveOrphans() {
  const o = {};
  for (const [k, s] of ORPHAN_HEADS) if (s.size) o[k] = [...s].slice(-200);
  const keys = Object.keys(o);
  for (const k of keys.slice(0, Math.max(0, keys.length - 3000))) delete o[k];   // 只增不减（200-6-05）
  return saveState(ORPHAN_FILE, o, { pretty: false });
}

/** 彻底删除时先写回持久表，写失败保留内存条目和撤销记录供重试。 */
export function forgetSessionEdits(id) {
  if (!ensureOrphans()) return false;
  if (ORPHAN_HEADS.has(id)) {
    const before = ORPHAN_HEADS.get(id);
    ORPHAN_HEADS.delete(id);
    if (!saveOrphans()) { ORPHAN_HEADS.set(id, before); return false; }
  }
  for (const key of [...UNDO.keys()]) if (key === id || key.startsWith(id + "\0")) UNDO.delete(key);
  return true;
}

// 删消息的整份备份会越攒越多（本机 63 MB）：每个会话只留最近 20 份、全局最多 300 份（195-A.10）
const EDITS_PER_SID = 20, EDITS_MAX_FILES = 300;
function pruneEdits(sid) {
  let names = [];
  try { names = fs.readdirSync(EDITS_DIR); } catch { return; }
  const mine = names.filter((n) => n.startsWith(sid + ".")).sort();
  for (const n of mine.slice(0, Math.max(0, mine.length - EDITS_PER_SID))) { try { fs.rmSync(path.join(EDITS_DIR, n), { force: true }); } catch { /* 清理旧备份不影响新备份提交 */ } }
  if (names.length <= EDITS_MAX_FILES) return;
  const old = names.map((n) => { let t = 0; try { t = fs.statSync(path.join(EDITS_DIR, n)).mtimeMs; } catch { /* 已被清理的备份按最旧处理 */ } return { n, t }; }).sort((a, b) => a.t - b.t);
  for (const { n } of old.slice(0, names.length - EDITS_MAX_FILES)) { try { fs.rmSync(path.join(EDITS_DIR, n), { force: true }); } catch { /* 旧备份可下次清理 */ } }
}
const CHAIN_TYPES = new Set(["user", "assistant", "system", "progress", "attachment"]);
export function deleteMessage(id, userText, after, which, uuid = "", replyUuid = "", offs = [], project = "") {
  if (runOfSession(id)) return { ok: false, status: 409, message: tz("这个会话正在生成中，等它答完再删。") };
  const loc = locateUserTurn(id, userText, after, uuid, false, which === "user" ? "" : replyUuid, project);
  if (!loc.ok) return loc;
  const { found, count, users, best } = loc;
  ensureOrphans();
  const from = users[best].i, to = best + 1 < users.length ? users[best + 1].i : count;
  // 第二遍只看这一轮的行：哪些要删、它们各自的父消息
  const drop = new Set(), parentOf = new Map();
  forEachLine(found.file, (l, i) => {
    if (i >= to) return false;
    if (i < from || (which === "user" ? i !== from : i === from) || !l.trim()) return;
    let ev; try { ev = JSON.parse(l); } catch { return; }
    if (which !== "user" && !(CHAIN_TYPES.has(ev.type) && !ev.isSidechain)) return;
    // 回复中途压缩过：压缩边界和摘要是章节分界，不属于这条回复。删了它章号整体前移、按章号存的题名就套错章（审查 B11）
    if (which !== "user" && (ev.isCompactSummary || (ev.type === "system" && ev.subtype === "compact_boundary"))) return;
    drop.add(i);
    if (ev.uuid) parentOf.set(ev.uuid, ev.parentUuid ?? null);
  });
  if (!drop.size) return { ok: false, status: 409, message: tz("这条消息在会话记录里没有可删的内容。") };
  // 界面给了回复自己的 uuid：它必须在这一轮要删的行里；而且不能落在「提问已删掉的回复」起点或之后——那时界面把它当成单独一轮，
  // 记录里它却和上一轮的回复连成一片，按轮删会把上一轮的回复一起带走（审查 B04）。重新打开会话后两段画成一个气泡，带的是前一段的 uuid，照常放行
  if (which !== "user" && replyUuid) {
    if (!parentOf.has(replyUuid)) return { ok: false, status: 409, message: tz("这条回复和会话记录对不上，重新打开会话再删。") };
    const heads = ORPHAN_HEADS.get(id), order = [...parentOf.keys()];
    if (heads && order.slice(0, order.indexOf(replyUuid) + 1).some((u) => heads.has(u)))
      return { ok: false, status: 409, message: tz("这条回复的提问已经删掉了，没法再单独删它。撤销刚才的删除，或者先删回复再删提问。") };
  }
  const up = (u) => { let n = 0; while (u && parentOf.has(u) && n++ < 100000) u = parentOf.get(u); return u; };
  const bdir = EDITS_DIR;
  fs.mkdirSync(bdir, { recursive: true });
  const backup = id + "." + Date.now() + "." + crypto.randomBytes(4).toString("hex") + ".jsonl";
  fs.copyFileSync(found.file, path.join(bdir, backup));
  const dirty = checkSession(id, found.file);          // 改之前先核对，改完重新封签：网关自己改的不算外部改动，原本不干净的也不洗白
  const tmp = found.file + ".tmp-del-" + process.pid + "-" + crypto.randomBytes(6).toString("hex");
  const w = lineWriter(tmp);
  // 界面手里的字节游标（续读起点、各页起止）换算成改写后的位置：删掉的行、改了父链接的行都会让后面的偏移挪动，
  // 拿旧偏移接着往下读会跳过没读的内容（#153-1）。旧偏移 X → 改写后第一条旧起点 ≥ X 的行的新起点
  const want = [...new Set(offs)].filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const moved = {};
  let oldAt = 0, newAt = 0, k = 0;
  const put = (s) => { w.write(s); newAt += Buffer.byteLength(s) + 1; };
  try {
    forEachLine(found.file, (l, i) => {
      for (; k < want.length && want[k] <= oldAt; k++) moved[want[k]] = newAt;
      oldAt += Buffer.byteLength(l) + 1;
      if (drop.has(i) || !l.trim()) return;
      if (!parentOf.size || !l.includes("arentUuid")) return put(l);
      let ev; try { ev = JSON.parse(l); } catch { return put(l); }
      let ch = false;
      for (const k of ["parentUuid", "logicalParentUuid"]) if (ev[k] && parentOf.has(ev[k])) { ev[k] = up(ev[k]); ch = true; }
      put(ch ? JSON.stringify(ev) : l);
    });
    for (; k < want.length; k++) moved[want[k]] = newAt;
    w.close();      // flush + fsync 出错也算失败：删临时文件，不发布（BUG-P02）
  } catch (e) {
    // 清理自身别再抛：否则原始错误被盖住、临时文件也留在原处（200-8-04）
    try { w.close(); } catch { /* 保留原写入异常 */ }
    try { fs.rmSync(tmp, { force: true }); } catch { /* 未提交的临时文件，保留原错误 */ }
    throw e;
  }
  fs.renameSync(tmp, found.file);
  resealAfterEdit(id, found.file, dirty);
  invalidateSessionPeek(found.file);
  lineageForget(id);
  let orphanHead = null;
  if (which === "user") {
    // 记下这一轮回复的起点：之后界面再单独删它，要能认出来（文件已经换掉，按旧行号从备份里找）
    let head = null;
    forEachLine(path.join(bdir, backup), (l, i) => {
      if (head || i <= from || i >= to || !l.trim()) return head ? false : undefined;
      try { const ev = JSON.parse(l); if (ev.uuid && CHAIN_TYPES.has(ev.type) && !ev.isSidechain) head = ev.uuid; } catch { /* 无效行不更新链头 */ }
    });
    if (head) { orphanHead = head; if (!ORPHAN_HEADS.has(id)) ORPHAN_HEADS.set(id, new Set()); ORPHAN_HEADS.get(id).add(head); saveOrphans(); }
  }
  pruneEdits(id);
  const st = fs.statSync(found.file), identity = absent(found.file);
  const undoKey = id + (project ? "\0" + project : "");
  UNDO.set(undoKey, { backup, size: st.size, mtimeNs: String(identity.mtimeNs), file: fileId(identity), orphanHead });
  log(`删消息 ${id.slice(0, 8)}：第 ${best + 1} 轮的${which === "user" ? "提问" : "回复"}，${drop.size} 行`);
  return { ok: true, removed: drop.size, undo: backup, moved, size: st.size };
}
/** 撤销删消息：把备份抄回去。只认这次网关运行里最近一次删除，且之后会话文件没再变过（免得吞掉新的一轮） */
export function undoDelete(id, backup, project = "") {
  if (!project && findSessionCopies(id).length > 1)
    return { ok: false, status: 409, message: tz("这个会话号有多份记录，请从对话列表重新打开要操作的那一份。") };
  const undoKey = id + (project ? "\0" + project : "");
  const u = UNDO.get(undoKey);
  if (!u || u.backup !== backup) return { ok: false, status: 409, message: tz("只能撤销最近一次删除。") };
  if (runOfSession(id)) return { ok: false, status: 409, message: tz("这个会话正在生成中。") };
  const found = findSessionFile(id, undefined, project), src = path.join(EDITS_DIR, backup);
  if (!found || !fs.existsSync(src)) return { ok: false, status: 404, message: tz("备份已经不在了。") };
  const st = absent(found.file);
  if (!st || Number(st.size) !== u.size || String(st.mtimeNs) !== u.mtimeNs || fileId(st) !== u.file)
    return { ok: false, status: 409, message: tz("删除之后会话又有了新内容，没法撤销。") };
  const dirty = checkSession(id, found.file);
  // 直接 copyFileSync 到活文件会先截断：写一半被杀/满盘会毁掉会话，而备份还在、size/mtime 校验却让重试被 409。
  // 先抄到同目录临时文件，成功后再 rename 替换。
  const tmp = found.file + ".undo-" + process.pid + "-" + crypto.randomBytes(6).toString("hex");
  try {
    fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
    const fd = fs.openSync(tmp, "r+");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, found.file);
  }
  catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件尽力清理，重新抛出换名错误 */ } throw e; }
  lineageForget(id);
  resealAfterEdit(id, found.file, dirty);
  invalidateSessionPeek(found.file);
  UNDO.delete(undoKey);
  if (u.orphanHead) {
    const set = ORPHAN_HEADS.get(id);
    if (set) {
      set.delete(u.orphanHead);
      if (!set.size) ORPHAN_HEADS.delete(id);
      saveOrphans();
    }
  }
  log(`撤销删消息 ${id.slice(0, 8)}`);
  return { ok: true };
}
