import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { PREFIX, log, tz } from "./config.mjs";
import { SKILLS_DIR, skillMeta } from "./extension-ops.mjs";
import { baseOwnedPaths } from "./devkit-manifest.mjs";
import {
  COMP_DIR, compNeeds, compPkgFiles, compRecFile, compRecord, compRecords, compWriteRecord, devkitIdentity, readSmall,
} from "./component-store.mjs";
import { COMP_RUN_DIR, bootId, breathe, rmTreeBatched, uptimeMs } from "./component-runtime.mjs";
import { ucAppBegin, ucAppWrote } from "./userconf.mjs";
import { writeAtomic } from "./statefile.mjs";

// 跨组件的文件操作串行链。COMP_JOBS 只按组件 id 独占，两个不同组件同时装 / 卸时，
// 各自都要「看别的组件还要用哪些文件」（compRemoveFiles 还会把共享文件转记到别的组件名下），
// 中间隔着下载解包、首启脚本这些 await，两段能交错；两边各读一份记录再各写回去就会丢改动。
// 会改 $PREFIX 文件清单、组件记录、技能目录的阶段都排进这条链（196-供应链.1）。
// 链上一步失败不影响后面排队的人；返回值 / 异常原样交给调用方。
let compFsTail = Promise.resolve();
export function compFsExclusive(fn) {
  const run = compFsTail.catch(() => {}).then(fn);
  compFsTail = run.catch(() => {});
  return run;
}

/** 把暂存区里的 usr/ 树逐个搬进 $PREFIX；返回搬进去的相对路径（文件与软链）。
 *  每 256 条让出一次事件循环（组件安装报告 §3：数千文件的包搬移时 /__proof 也能答），
 *  beat 把进度写进心跳文件（应用看门狗据它放宽「证明不了自己」的时限）。 */
async function compMoveIn(stageUsr, rel = "", moved = [], skipped = [], orphans = new Set(), beat = () => {}) {
  const ents = fs.readdirSync(path.join(stageUsr, rel), { withFileTypes: true });
  for (let i = 0; i < ents.length; i++) {
    const d = ents[i];
    const r = rel ? rel + "/" + d.name : d.name;
    const src = path.join(stageUsr, r), dst = path.join(PREFIX, r);
    if (d.isDirectory()) {
      let st = null; try { st = fs.lstatSync(dst); } catch {}
      if (st && !st.isDirectory()) { skipped.push(r); continue; }
      if (!st) fs.mkdirSync(dst, { recursive: true });
      await compMoveIn(stageUsr, r, moved, skipped, orphans, beat);
      continue;
    }
    // 工具包已有的同名文件不覆盖（组件只带底座里没有的包，撞名多半是共用的目录索引之类）
    let exists = false; try { fs.lstatSync(dst); exists = true; } catch {}
    if (exists && !orphans.has(r)) { skipped.push(r); continue; }
    fs.renameSync(src, dst);
    moved.push(r);
    await breathe();   // 单次 rename 也可能被存储卡住：按时间让出，别只按条数（复核 P2-13）
    if ((moved.length & 255) === 0) { beat(moved.length); await new Promise((r2) => setImmediate(r2)); }
  }
  return { moved, skipped };
}

// ── 悬空的文档软链（196-真机.3）──
// Termux 的包把 share/doc/<包>/copyright 做成指向 ../../LICENSES/<协议>.txt 的软链，LICENSES 又不在包里：
// 装进 $PREFIX 就是一堆断链（真机上 86 个），界面和对账都当异常。只碰 share/doc/ 下的软链，普通文件不碰。
// glibc 底座的包在 glibc/share/doc/，同样算（devkit-2026.10.28 的 glibc 2.44 不再带 LICENSES，
// 2026-11-16 真机验证时 gpu-driver-glibc / speech 装完被这批断链判成「共享文件被删」）。
const DOC_PREFIX = "share/doc/";
/** 这条相对路径是不是「share/doc/ 或 glibc/share/doc/ 下、目标已经断了的软链」 */
export function docLinkDangling(rel) {
  if (typeof rel !== "string" || !/^(?:glibc\/)?share\/doc\//.test(rel)) return false;
  const abs = path.join(PREFIX, rel);
  try { if (!fs.lstatSync(abs).isSymbolicLink()) return false; } catch { return false; }
  try { fs.statSync(abs); return false; }
  catch (e) { return e.code === "ENOENT" || e.code === "ENOTDIR"; }
}
/** 安装收尾：本组件放进来的文档软链，目标不在（包里没带 LICENSES 之类）就删掉、不记进清单。
 *  返回删掉的条数；rec.files 同步改，最后那条 ok 记录里就不会再有它们。 */
export function compDropDanglingDocs(rec) {
  const keep = [];
  let n = 0;
  for (const r of rec.files || []) {
    if (!docLinkDangling(r)) { keep.push(r); continue; }
    try { fs.rmSync(path.join(PREFIX, r), { force: true }); n++; } catch { keep.push(r); }
  }
  if (n) { rec.files = keep; log(`[comp] ${rec.id}：${n} 个文档软链是断的（目标不在包里），没留`); }
  return n;
}
/** 卸载 / 升级后扫一遍 share/doc/，把已经断掉的软链清掉（目标可能刚被这次卸载删了，或是旧工具包留下的）。
 *  只删软链本身；返回清掉的条数。 */
export function compSweepDanglingDocs() {
  let n = 0;
  const walk = (rel) => {
    let list; try { list = fs.readdirSync(path.join(PREFIX, rel), { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      const r = rel + "/" + d.name;
      if (d.isDirectory()) { walk(r); continue; }
      if (!d.isSymbolicLink()) continue;
      try { fs.statSync(path.join(PREFIX, r)); }
      catch (e) {
        if (e.code !== "ENOENT" && e.code !== "ENOTDIR") continue;
        try { fs.rmSync(path.join(PREFIX, r), { force: true }); n++; } catch {}
      }
    }
  };
  for (const base of ["share/doc", "glibc/share/doc"]) {
    try { if (fs.lstatSync(path.join(PREFIX, base)).isDirectory()) walk(base); } catch {}
  }
  if (n) log(`[comp] 清掉 ${n} 个悬空的文档软链`);
  return n;
}

/** 没人认领的文件：不在任何包的清单（工具包 + 已装组件带进来的 .list）里，也没有已装组件在用。
 *  0.3.9 及以前升级工具包时 carryOver 认错了路径，把旧工具包 / 旧组件 bin/ 下的东西当成用户自己装的搬了过来
 *  （10.18 带的 poppler 的 pdfinfo 就这样留下，配上组件新带的 libpoppler 链接失败）。装组件撞上这种文件就覆盖 */
function compOrphans(list, selfId) {
  const owned = new Set();
  try {
    for (const f of fs.readdirSync(path.join(PREFIX, "var/lib/dpkg/info")))
      if (f.endsWith(".list")) for (const r of compPkgFiles(f.slice(0, -5))) owned.add(r);
  } catch {}
  for (const [id, rec] of compRecords()) if (id !== selfId) for (const r of compNeeds(id, rec)) owned.add(r);
  const out = new Set();
  for (const r of list) {
    // 只管 bin/：carryOver 只搬过 bin/ 这类目录；share/ 下的目录索引、缓存（gschemas.compiled 等）本来就不在清单里，不能动。
    // 另加组件自己的命名空间 lib/<id>/、share/<id>/：手工装过、旧版残留的同名入口没人认领，
    // 留着就成了「新包旧入口」，装完显示成功却用不了（#66 第 1 项）
    const own = selfId && (r.startsWith("lib/" + selfId + "/") || r.startsWith("share/" + selfId + "/"));
    if (!(r.startsWith("bin/") || own) || owned.has(r)) continue;
    try { const st = fs.lstatSync(path.join(PREFIX, r)); if (st.isFile() || (own && st.isSymbolicLink())) out.add(r); } catch {}
  }
  return out;
}

/** 删掉一个组件放进去的文件。两个组件带了同一个依赖包（浏览器和 GPU 驱动都带 mesa）时，
 *  后装的那个跳过了已存在的文件、记录里没有它们 —— 所以删之前先看别的组件要不要用：要用的留下、记到它名下，
 *  不然卸一个，另一个就悄悄坏了。keep 里的路径不删：升级时新版里还有的同名文件（已经换成新内容） */
export async function compRemoveFiles(id, rec, keep = null, beat = () => {}) {
  // 记录文件同 uid 可改：卸载/升级只认普通相对路径，别让 ../ 把前缀外的文件删了
  const safeRel = (r) => typeof r === "string" && r && !r.startsWith("/") && !r.split("/").includes("..");
  const files = (Array.isArray(rec.files) ? rec.files : []).filter(safeRel);
  const others = [];
  for (const [oid, orec] of compRecords()) if (oid !== id) others.push({ id: oid, rec: orec, needs: compNeeds(oid, orec), gained: [] });
  // 工具包升级后新底座 / 模块可能接管了同名路径，旧记录还写着它：底座认领的一律不删（审查 B23）。
  // 记录装在旧工具包上时（base 明确对不上），它列的 .list 已经不是它的了（同名路径现在是新底座的），
  // 不能再当 skip 传进去；base 缺失的老记录照旧当自己的，免得升级 / 卸载留下包文件
  const dk = devkitIdentity();
  const ownLists = rec && (!rec.base || (dk && rec.base === dk.sha256));
  const base = baseOwnedPaths(ownLists ? new Set(files) : new Set());
  let baseKept = 0;
  const dirs = new Set();
  // Python 运行时在旁边的 __pycache__ 里生成 .pyc（不在组件清单里）：删 .py 时一并删掉，不然卸载后留下几十 MB
  const pyc = new Map();
  const pycOf = (d) => { if (!pyc.has(d)) { let l = []; try { l = fs.readdirSync(path.join(PREFIX, d)); } catch {} pyc.set(d, l); } return pyc.get(d); };
  for (let i = 0; i < files.length; i++) {
    const r = files[i];
    const keeper = others.find((o) => o.needs.has(r));
    if (keeper) { keeper.gained.push(r); continue; }
    if (keep && keep.has(r)) continue;    // 新版里还有这个路径：已经换成新内容，别删
    if (base.has(r)) { baseKept++; continue; }
    try { fs.unlinkSync(path.join(PREFIX, r)); } catch {}
    for (let d = path.dirname(r); d && d !== "."; d = path.dirname(d)) dirs.add(d);
    if (r.endsWith(".py")) {
      const pc = path.join(path.dirname(r), "__pycache__"), stem = path.basename(r, ".py") + ".";
      for (const f of pycOf(pc)) if (f.startsWith(stem) && f.endsWith(".pyc")) try { fs.unlinkSync(path.join(PREFIX, pc, f)); } catch {}
      dirs.add(pc);
    }
    await breathe();                          // 删旧文件同样按时间让出 + 心跳（复核 P2-13）
    if ((i & 255) === 0) beat(i + 1);
  }
  for (const o of others) {
    if (!o.gained.length) continue;
    o.rec.files = [...new Set([...(o.rec.files || []), ...o.gained])];
    // 写不进去就如实记日志：文件留在原处不删（安全方向），只是没归到 o 名下，以后卸 o 会剩下
    if (compWriteRecord(o.id, o.rec)) log(`[comp] ${id}：${o.gained.length} 个文件 ${o.id} 也要用，留下归它`);
    else log(`[comp] ⚠️ ${id}：${o.gained.length} 个文件 ${o.id} 也要用，但 ${o.id} 的记录写不进去，没归到它名下`);
  }
  if (baseKept) log(`[comp] ${id}：${baseKept} 个文件现在归工具包，留下`);
  // 由深到浅删掉变空的目录（工具包自己的目录不空，自然删不掉）
  const dirsSorted = [...dirs].sort((a, b) => b.length - a.length);
  for (let i = 0; i < dirsSorted.length; i++) {
    try { fs.rmdirSync(path.join(PREFIX, dirsSorted[i])); } catch {}
    if ((i & 1023) === 0) await breathe();
  }
  const sk = rec.skill && skillDst(rec.skill);
  // 标记写着别的组件（那边接管了同名目录）就不删；没有标记的是旧版装的，照旧删
  let owner = sk ? (readSmall(path.join(sk, SKILL_OWNER), 512) || "").trim() : "";
  if (sk && (!owner || owner === id)) { const ucb = ucAppBegin(); fs.rmSync(sk, { recursive: true, force: true }); ucAppWrote([sk], ucb); }
  // 这次删掉的文件可能让别的文档软链变得悬空；旧工具包留下的断链也顺手清掉（196-真机.3）
  compSweepDanglingDocs();
}

/** 把组件带的 skill 目录拷进 ~/.claude/skills。skill 路径相对 files/（以 usr/ 开头），PREFIX 已经是 files/usr */
// 技能目录名来自组件包里 SKILL.md 的 name：先过和手动导入一样的白名单，再确认拼出来的路径就在技能目录下一层，
// 不然 ".."、带斜杠的名字能把下面的 rmSync 引到技能目录外面去（审查 v0.5.7 M1：索引签名之外再加一道）
export const skillDst = (name) => {
  if (typeof name !== "string" || !SKILL_NAME_RE.test(name)) return null;
  const dst = path.join(SKILLS_DIR, name);
  return path.dirname(dst) === path.resolve(SKILLS_DIR) ? dst : null;
};
export const SKILL_OWNER = ".cccodroid-component";
const SKILL_NAME_RE = /^(?!\.+$)[A-Za-z0-9._-]{1,64}$/;
export function compInstallSkill(id, rel, rec) {
  const src = path.join(PREFIX, rel.replace(/^usr\//, ""));
  const name = (skillMeta(src) || {}).name || id;
  const dst = skillDst(name);
  if (!dst) { log(`[comp] ${id} 技能名不合法，没装：${String(name).slice(0, 80)}`); return; }
  // 同名目录已经在：用户自己的、手动导入的、别的组件的 —— 不是本组件的就不碰（#104 05-010）。
  // 本组件上一版的技能在升级/重装时已由 compRemoveFiles 按 rec.skill 删掉；空目录（v0.1.9 留下的）照旧删。
  // 目录里的 .cccodroid-component 记着是哪个组件放的：装到一半被杀、记录还没写上 skill 的，重装时认得出是自己的
  const ucb = ucAppBegin();
  try { fs.rmdirSync(dst); } catch {}
  let owner = (readSmall(path.join(dst, SKILL_OWNER), 512) || "").trim();
  if (owner === id) fs.rmSync(dst, { recursive: true, force: true });
  if (fs.existsSync(dst)) { log(`[comp] ${id} 的技能 ${name} 跟已有技能同名，没装（保留原来的）`); return; }
  const stage = path.join(SKILLS_DIR, `.stage-${id}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  const copyDirNoLink = (from, to, depth = 0) => {
    if (depth > 8) return;
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      const s = path.join(from, e.name), d = path.join(to, e.name);
      const st = fs.lstatSync(s);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) copyDirNoLink(s, d, depth + 1);
      else if (st.isFile()) fs.copyFileSync(s, d);
    }
  };
  try {
    fs.mkdirSync(SKILLS_DIR, { recursive: true });
    copyDirNoLink(src, stage);
    fs.writeFileSync(path.join(stage, SKILL_OWNER), id + "\n");
    fs.renameSync(stage, dst);
    rec.skill = name;
    ucAppWrote([dst], ucb);    // 组件带的技能是应用装的：认下（见 userconf.mjs）
  } catch (e) {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
    log(`[comp] ${id} 技能没装上：${e.message}`);
  }
}

// ── 安装中断恢复（组件安装报告 §2；独立复核 67ea9ba/9c33900 后重写）──
// 上一任网关在组件安装中途被杀（F2FS 卡住被看门狗结束、掉电之类），残留 installing 记录 + .old 备份 + 半搬移的 $PREFIX。
// 按残留状态回滚或收口：
//  · committed（提交点落盘）/ moved（搬完落盘）/ 无备份计划且文件全在 → 补成 ok、收掉暂存；不齐则留 installing 可重装，不删 $PREFIX
//  · 有 .old → 回滚：备份放回、只删「本次新搬进去」的（files \ prev.files \ 备份里还有的），记录退回旧版；放回失败留 installing 再试
//  · 无 .old 有暂存树 → 备份前被杀或搬移中：撤掉确定搬进去的（prev.files 与备份计划里的路径都不动），压缩包留着重装
// 恢复本身分批 + 写 recover 心跳，别被看门狗在启动时再杀一轮（复核 P1-3）；单飞 + 锁内重读，防并发恢复互删（复核 R2-P0-1）。
let compRecovering = null;
export const recoveryInFlight = () => compRecovering;
export async function compRecover() {
  if (compRecovering) return compRecovering;   // 启动恢复和安装前的预恢复可能同时跑：已经在跑就共用同一个
  compRecovering = sweepRecover().finally(() => { compRecovering = null; });
  return compRecovering;
}

async function sweepRecover() {
  if (!COMP_DIR || !PREFIX) return;
  let entries = []; try { entries = fs.readdirSync(COMP_DIR); } catch { return; }
  const stage = path.join(COMP_DIR, ".staging");
  const safeRel = (r) => typeof r === "string" && r && !r.startsWith("/") && !r.split("/").includes("..");
  const prevOf = (id) => compRecFile(id) + ".prev";
  // 用 readSmall 读：FIFO / 软链 / 超大文件都当读不到，别把网关事件循环卡死（复核 P2-11）；还要确实是我们自己的旧记录（P2-15）
  const readPrev = (id) => {
    const t = readSmall(prevOf(id), 8 << 20);
    if (t == null) return null;
    try { const j = JSON.parse(t); return j && typeof j === "object" && !Array.isArray(j) && j.id === id ? j : null; } catch { return null; }
  };
  // .prev 是旧记录的最后一份：写回成功才删；写不进去两份都留着，下次启动再试（复核 P2-10）
  const writePrevOrDrop = (id, prev) => {
    if (prev && compWriteRecord(id, prev)) { log(`[comp] ${id}：启动恢复把记录退回安装前`); try { fs.rmSync(prevOf(id), { force: true }); } catch {} }
    else if (!prev) { try { fs.rmSync(compRecFile(id), { force: true }); log(`[comp] ${id}：启动恢复删掉了半截安装记录，可以重新安装`); } catch {} }
    else log(`[comp] ${id}：启动恢复想退回安装前，但记录写不进去；记录和 .prev 都留着，下次启动再试`);
  };
  const dk = devkitIdentity();
  for (const f of entries) {
    if (!f.endsWith(".json")) continue;
    const id = f.slice(0, -5);
    // 恢复心跳：看门狗看到新鲜的 recover 心跳就放行探活失败（与应用侧 installingPhase 的 recover 对应）
    const mark = path.join(COMP_RUN_DIR, id + ".installing");
    const beat = (n) => { try { fs.writeFileSync(mark, JSON.stringify({ id, phase: "recover", moved: n, at: uptimeMs(), gw: process.pid, boot: bootId() })); } catch {} };
    const clean = () => { try { fs.rmSync(mark, { force: true }); } catch {} };
    let tookOver = false;   // 只有真接管了这条记录（写过自己的 beat(0)）才清心跳：跳过别的活网关时心跳是人家正在用的（复核第三轮 P2-1）
    try {
      await compFsExclusive(async () => {
        // 全部状态在锁内重读（复核 R2-P0-1）：锁外看到的 installing 可能已被一次失败回滚或另一次恢复改掉了，
        // 拿旧快照算删除集会删掉刚放回的旧版文件
        const rec = compRecord(id), staleBak = path.join(stage, id + ".old");
        // ok + .old 也可能出现：上次已经回滚/提交，只是备份目录没删净。不能永久跳过，否则下次更新必被 compSwitch 拒绝。
        if (!rec || (rec.state !== "installing" && !(rec.state === "ok" && fs.existsSync(staleBak)))) return;
        // 心跳写着另一任还活着的网关（双网关重叠）：人家正在装，别动它的记录
        const hb = readSmall(mark, 4096);
        if (hb) {
          try {
            const j = JSON.parse(hb);
            if (j && Number.isInteger(j.gw) && j.gw !== process.pid) { try { process.kill(j.gw, 0); return; } catch {} }
          } catch {}
        }
        beat(0);
        tookOver = true;
        const files = new Set(Array.isArray(rec.files) ? rec.files.filter(safeRel) : []);   // files 不是数组只当没有，别中断整轮（复核 P2-8）
        const bak = path.join(stage, id + ".old");
        if (rec.state === "ok") {
          // 只有当前记录拥有的文件和共享依赖都还在，备份才确定是冗余的；缺任何一个都留下备份，别删最后一份旧版。
          const tracked = [...new Set([...files, ...(Array.isArray(rec.shared) ? rec.shared.filter(safeRel) : [])])];
          const missing = tracked.filter((r) => !docLinkDangling(r) && !fs.existsSync(path.join(PREFIX, r)));
          if (!tracked.length || missing.length) {
            log(`[comp] ${id}：ok 记录旁有旧备份，但${tracked.length ? `有 ${missing.length} 个当前文件缺失` : "没有可核对的文件"}；备份保留`);
            return;
          }
          await rmTreeBatched(bak, (n) => beat(n));
          if (!fs.existsSync(bak)) log(`[comp] ${id}：当前文件齐全，清掉了上次没删净的旧备份`);
          else log(`[comp] ${id}：旧备份还没删净，保留到下次恢复`);
          return;
        }
        // 这条 installing 是旧工具包上的：$PREFIX 已经整体换过，清单里的路径现在归新底座。只清记录和暂存，不碰 $PREFIX（复核 P1-6）
        if (dk && rec.base && rec.base !== dk.sha256) {
          await compClearStage(id, beat);
          try { fs.rmSync(compRecFile(id), { force: true }); } catch {}
          try { fs.rmSync(prevOf(id), { force: true }); } catch {}
          log(`[comp] ${id}：启动恢复发现记录是旧工具包上的，已清掉（$PREFIX 里的文件没动）`);
          return;
        }
        const prev = readPrev(id);
        const prevFiles = new Set((prev && Array.isArray(prev.files) ? prev.files : []).filter(safeRel));
        const backupPlan = new Set(Array.isArray(rec.backup) ? rec.backup.filter(safeRel) : []);   // 备份计划：分辨「备份前被杀」和「搬完没提交」（复核 R2-P1-2/R2-P2-1）
        const tree = path.join(stage, id);
        // 文件都还在（断链文档软链不算缺，提交点会摘掉）、shared 按安装收尾同一口径复核过 → 补 ok 并收掉暂存；
        // 不齐 / 共享没了 → 不删 $PREFIX（重装会补齐），留 installing 让界面显示可重装（复核 P0-1/R2-P3-5：files 可以空）
        const missing = [...files].filter((r) => !docLinkDangling(r) && !fs.existsSync(path.join(PREFIX, r)));
        const danglingShared = (rec.shared || []).filter((r) => typeof r === "string" && docLinkDangling(r));
        const goneShared = (rec.shared || []).filter((r) => typeof r === "string" && !danglingShared.includes(r) && !fs.existsSync(path.join(PREFIX, r)));
        if ((rec.committed || (!fs.existsSync(bak) && !fs.existsSync(tree))) && !rec.rolledBack) {
          if (!missing.length && !goneShared.length) {
            rec.state = "ok"; rec.at = Date.now();
            if (compWriteRecord(id, rec)) log(`[comp] ${id}：上次安装实际已完成，记录补成 ok`);
            else log(`[comp] ${id}：上次安装的文件都在，但补写 ok 记录失败`);
          } else {
            log(`[comp] ${id}：上次安装没收尾（${missing.length} 个文件不在、${goneShared.length} 个共享文件没了），记录留在 installing，可以重新安装`);
          }
          await compClearStage(id, beat);   // 两条路都清暂存树和压缩包，别留几百 MB
          return;
        }
        if (fs.existsSync(bak)) {
          // 回滚：备份原样放回。备份循环 / 恢复自身都可能被杀在半路，所以要分清「哪些路径本次新搬进去」：
          // 只删 files \ prev.files \ 备份里还有的；prev.files 是旧版文件（可能还没备份、或上一轮已放回），一律不动（复核 P0-2）
          const inBak = new Set();
          const list = [];
          let restored = true;
          (function walk(rel) {
            let ds; try { ds = fs.readdirSync(path.join(bak, rel), { withFileTypes: true }); } catch { restored = false; return; }   // 遍历读失败=没放回，别装成功（复核 R2-P1-1）
            for (const d of ds) {
              const r = rel ? rel + "/" + d.name : d.name;
              inBak.add(r);
              if (d.isDirectory()) walk(r); else list.push(r);
            }
          })("");
          for (let i = 0; i < list.length; i++) {
            const r = list[i];
            try { fs.mkdirSync(path.dirname(path.join(PREFIX, r)), { recursive: true }); fs.renameSync(path.join(bak, r), path.join(PREFIX, r)); }
            catch { restored = false; }
            await breathe();
            if ((i & 255) === 0) beat(i + 1);
          }
          if (restored) {
            await rmTreeBatched(bak, (n) => beat(n));   // 删备份也分批让出（复核 R2-P2-4）
          } else {
            // 有备份没放回去：不删新文件、不写回旧记录（那会显示 ok 其实缺文件）——留 installing + 备份 + .prev，
            // 下次启动 / 下次安装再恢复（复核 §3）
            log(`[comp] ${id}：启动回滚时有备份没放回去，记录留在 installing，下次启动再试`);
            return;
          }
          // prev 丢了（写失败 / 被删）就没法区分新旧：新文件一个都不敢删，记录也留着 installing——
          // 删了记录就新旧混杂且无人认领，重装 / 卸载都还能走（复核 R2-P2-2）。
          // 给记录盖「已回滚」章：下一轮恢复看到章就不能把「内容已是旧版」补成假的新版本 ok（复核第三轮 P2-2）
          if (!prev) {
            rec.rolledBack = true;
            if (compWriteRecord(id, rec)) log(`[comp] ${id}：启动回滚放回了备份，但没有旧记录可对照，新文件没敢删，记录留在 installing（已盖章防第二轮补假 ok）`);
            else log(`[comp] ${id}：启动回滚放回了备份，但没有旧记录可对照，新文件没敢删，记录留在 installing（盖章没写进去，下次启动再试）`);
            return;
          }
          const del = [...files].filter((r) => !inBak.has(r) && !prevFiles.has(r));
          for (let i = 0; i < del.length; i++) {
            try { fs.rmSync(path.join(PREFIX, del[i]), { force: true }); } catch {}
            await breathe();
            if ((i & 255) === 0) beat(i + 1);
          }
          writePrevOrDrop(id, prev);
          return;
        }
        // 无备份、有暂存树。搬完的证据是 moved / committed 落盘，或「没有备份计划且没有旧记录」（全新安装）：
        // 只看「files 全在」会把升级的备份前状态（同路径旧文件还在）误判成搬完补成假 ok（复核 R2-P1-2）。
        // 上一轮已经回滚过的记录（rolledBack 章）更不能补 ok：内容已是旧版，补了就假报新版装好（复核第三轮 P2-2）
        const complete = (rec.committed || rec.moved || (backupPlan.size === 0 && !prev)) && !rec.rolledBack;
        if (complete && !missing.length && !goneShared.length) {
          rec.state = "ok"; rec.at = Date.now();
          if (compWriteRecord(id, rec)) log(`[comp] ${id}：上次安装实际已完成，记录补成 ok`);
          else log(`[comp] ${id}：上次安装的文件都在，但补写 ok 记录失败`);
          await compClearStage(id, beat);
          return;
        }
        // 备份前被杀 / 搬移中：prev.files 里的旧版文件与备份计划里的路径都不动（备份前还没进 .old 的旧版/孤儿文件别删，
        // 复核 R2-P2-1），只撤确定搬进去的。旧格式记录（没有 backup/moved 字段）分不清哪些是这次搬进去的——
        // 宁可不删，重装时 compOrphans 会把没人认领的当孤儿覆盖（复核 R2-P2-1 的旧记录残留）
        const canTell = Array.isArray(rec.backup) || !!rec.moved || !!rec.committed;
        const del = canTell ? [...files].filter((r) => !prevFiles.has(r) && !backupPlan.has(r)) : [];
        if (!canTell && files.size) log(`[comp] ${id}：旧格式记录分不清哪些文件是这次搬进去的，都没敢删`);
        for (let i = 0; i < del.length; i++) {
          try { fs.rmSync(path.join(PREFIX, del[i]), { force: true }); } catch {}
          await breathe();
          if ((i & 255) === 0) beat(i + 1);
        }
        writePrevOrDrop(id, prev);
      });
    } catch (e) { log(`[comp] ${id} 启动恢复失败：${e.message}`); }
    if (tookOver) clean();
  }
}

// 暂存区是所有组件共用的：只清这一个组件自己的东西（<id>-<sha12>.tar.gz[.part]、解包目录 <id> 和 <id>.old 备份）。
// 以前卸载时整个 .staging 一起删，别的组件正在下载的 .part 就被连带删掉 —— curl 写完退出、校验时报 ENOENT。
// <id>.old 以前永远清不掉：安装被杀留下几百 MB 备份，重装开头才清（组件安装报告 §4）
export async function compClearStage(id, beat = () => {}) {
  const stage = path.join(COMP_DIR, ".staging");
  let list = []; try { list = fs.readdirSync(stage); } catch { return; }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return;   // 组件 id 只有小写字母、数字、连字符
  const mine = new RegExp("^" + id + "(-[0-9a-f]{12}\\.tar\\.gz(\\.part(\\.seg)?)?|\\.old)$");
  for (const n of list) {
    if (n !== id && !mine.test(n)) continue;
    const t = path.join(stage, n);
    try {
      if (fs.lstatSync(t).isDirectory()) await rmTreeBatched(t, beat);
      else fs.unlinkSync(t);
    } catch {}
  }
}

/** 安装切换（在 compFsExclusive 里跑）：把暂存树 tree/usr 里的新版放进 $PREFIX。
 *  升级 / 重装时旧版同路径文件先挪进 <tree>.old 备份（别的组件也要用、底座认领的不动），
 *  新版全部就位（提交点）后才删旧版里新版不要的文件；搬运中途失败把备份原样放回、记录退回旧版（197-9.6 F8）。
 *  返回写好的 installing 记录；首启、技能、写 ok 在锁外另一段里做 */
export async function compSwitch(id, b, tree, job) {
  // 记录文件同 uid 可改：只认普通相对路径（和 compRemoveFiles 同口径）
  const safeRel = (r) => typeof r === "string" && r && !r.startsWith("/") && !r.split("/").includes("..");
  // 心跳：应用看门狗探活失败时看到它还新鲜，就把「证明不了自己」的时限放宽到 120 秒，
  // 别再在合法安装中途杀网关（组件安装报告 §1）。COMP_RUN_DIR 的遗留由下一任网关启动时清（runmarks 逻辑）
  const mark = path.join(COMP_RUN_DIR, id + ".installing");
  try { fs.mkdirSync(COMP_RUN_DIR, { recursive: true }); } catch {}
  let beatTotal = 0;
  const beat = (moved, phase = "move") => {
    try { fs.writeFileSync(mark, JSON.stringify({ id, phase, moved, at: uptimeMs(), gw: process.pid, boot: bootId() })); } catch {}
    if (job) job.done = Math.max(job.done || 0, moved);   // 界面进度条在 installing 阶段也动（单位是文件数；只前进不倒退，复核 R2-P3-2）
    log(`[comp] ${id} ${phase} ${moved}${beatTotal ? "/" + beatTotal : ""}`);   // 被杀后日志能看出停在哪批（组件安装报告 §5）
  };
  try { fs.writeFileSync(mark, JSON.stringify({ id, phase: "switch", moved: 0, at: uptimeMs(), gw: process.pid, boot: bootId() })); } catch {}
  try {
    const old = compRecord(id);
    const oldFiles = new Set(((old && old.files) || []).filter(safeRel));
    const bak = path.join(path.dirname(tree), id + ".old");
    // 备份还在 = 上次安装回滚失败没恢复（compRunInstall 开头那次恢复也没放回去）：现在接着装会把残留备份和本次备份
    // 混在一起。要在改 .prev / 记录之前就停手，否则反复重试会丢旧记录身份（复核 R2-P2-3）
    if (fs.existsSync(bak)) throw new Error(tz("上次安装的备份还没恢复，请重试；不行就先卸载再重装"));
    const rec = { id, source: b.source || "", version: b.version, upstream: b.upstream, base: b.base, sha256: b.sha256, bin: b.bin || [],
      requires: b.requires || [], skill: "", state: "installing", at: Date.now(), files: [], shared: [],
      // 依赖的底座包：卸工具包模块时据此判断有没有组件在用。不记的话要靠索引，刚启动 / 离线 / 索引里这个构建没了就判断不了（#104 05-001）
      ...(Array.isArray(b.baseDeps) ? { baseDeps: b.baseDeps.map((d) => (typeof d === "string" ? d : d && d.name)).filter(Boolean) } : {}) };
    // 先按包内文件清单记下"将要放进去的文件"：搬到一半被杀也能按它卸干净。几千文件的清单遍历也让出（复核 P2-13）
    const list = [];
    await (async function walk(rel) {
      for (const d of fs.readdirSync(path.join(tree, "usr", rel), { withFileTypes: true })) {
        const r = rel ? rel + "/" + d.name : d.name;
        if (d.isDirectory()) { await walk(r); continue; }
        list.push(r);
        if ((list.length & 255) === 0) await breathe();
      }
    })("");
    beatTotal = list.length;
    if (job) { job.done = 0; job.total = beatTotal; job.files = true; }   // installing 阶段进度按文件数算，别再复用校验的字节数（复核 P2-12）
    // 已经在的（工具包自带，或别的组件放进去的）不覆盖、不归我们，但记进 shared：那个组件卸载时要知道我们也在用
    const orphans = compOrphans(list, id);
    if (orphans.size) log(`[comp] ${id}：${orphans.size} 个没人认领的旧文件被新包覆盖（${[...orphans].slice(0, 5).join(", ")}）`);
    // 升级时旧版本自己的文件还在：没人跟它抢的换成新版（先备份）；别的组件也要用、底座认领的留在原地当 shared
    const othersNeed = new Set();
    for (const [oid, orec] of compRecords()) if (oid !== id) for (const r of compNeeds(oid, orec)) othersNeed.add(r);
    const baseNow = baseOwnedPaths(new Set(list));
    const replaceable = new Set();
    for (const r of list) {
      let st = null; try { st = fs.lstatSync(path.join(PREFIX, r)); } catch {}
      if (st && (st.isFile() || st.isSymbolicLink()) && (orphans.has(r) || (oldFiles.has(r) && !othersNeed.has(r) && !baseNow.has(r))))
        replaceable.add(r);
      (st && !replaceable.has(r) ? rec.shared : rec.files).push(r);
    }
    // 备份计划写进记录：恢复时据此分辨「备份前被杀」（同路径旧文件还在，看着像搬完了）和真搬完（复核 R2-P1-2/R2-P2-1）
    rec.backup = [...replaceable];
    // 写 installing 之前先把旧记录另存：进程一死，内存里的 old 就丢了，启动恢复要靠这份退回安装前（组件安装报告 §2）
    const prevFile = compRecFile(id) + ".prev";
    if (old) {
      try {
        const rawOld = fs.readFileSync(compRecFile(id));
        writeAtomic(prevFile, rawOld);
      } catch {}
    } else try { fs.rmSync(prevFile, { force: true }); } catch {}   // 上次失败留下的 .prev 别跟着新装走（复核 P2-15）
    // 记录写不进去就不能往下搬：文件搬进 $PREFIX 却没有清单，以后既卸不干净也认领不了（195-Z.10）
    if (!compWriteRecord(id, rec)) throw new Error(tz("安装记录写不进去（存储满了或没有权限），这次安装没有继续"));
    const backed = [], moved = [];
    try {
      for (const r of replaceable) {
        const to = path.join(bak, r);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(path.join(PREFIX, r), to);
        backed.push(r);
        await breathe();                                     // 备份也是同步搬文件：按时间让出，别占死事件循环（复核 P2-13）
        if ((backed.length & 255) === 0) beat(backed.length, "backup");   // 心跳不断档、单独阶段：看门狗分得清「在备份」和「卡在 switch」（复核 P2-13）
      }
      const { skipped } = await compMoveIn(path.join(tree, "usr"), "", moved, [], orphans, beat);
      if (job) job.done = Math.max(job.done || 0, moved.length);   // 搬完把进度走满（beat 每 256 一拍，末尾这一截补上；只前进，复核 R2-P3-2）
      // 搬完立即把 moved 落盘：恢复据此分辨「备份前被杀」（同路径旧文件还在，看着像搬完了）和真搬完（复核 R2-P1-2）
      rec.moved = true;
      if (!compWriteRecord(id, rec)) log(`[comp] ${id}：搬完的 moved 标记没写成，恢复会保守处理`);
      if (skipped.length) log(`[comp] ${id}：${skipped.length} 个文件已经在了（工具包或别的组件放的），保留原样`);
    } catch (e) {
      // 回滚：备份原样放回、撤掉这次新放进去的文件、记录退回旧版。回滚同样分批 + 心跳：被杀在回滚半路是复核 P0-2 的输入
      let restored = true;
      const backAgain = backed.reverse();
      for (let i = 0; i < backAgain.length; i++) {
        const r = backAgain[i];
        try { fs.mkdirSync(path.dirname(path.join(PREFIX, r)), { recursive: true }); fs.renameSync(path.join(bak, r), path.join(PREFIX, r)); } catch { restored = false; }
        await breathe();
        if ((i & 255) === 0) beat(i + 1, "switch");
      }
      for (let i = 0; i < moved.length; i++) {
        if (!replaceable.has(moved[i])) { try { fs.unlinkSync(path.join(PREFIX, moved[i])); } catch {} }
        await breathe();
        if ((i & 255) === 0) beat(i + 1, "switch");
      }
      // 还有没放回去的备份就先留着，别把旧版文件最后一份也删了
      if (restored) {
        await rmTreeBatched(bak, (n) => beat(n, "switch"));   // 备份只剩空目录，删起来便宜；分批让出（复核 R2-P2-4）
        try { fs.rmSync(prevFile, { force: true }); } catch {}
        if (old) {
          if (!compWriteRecord(id, old)) log(`[comp] ${id}：回滚后旧记录没写回去，界面会显示装到一半`);
        } else {
          // 首次安装回滚干净后清掉 installing 记录，避免界面把未装上的组件报成 damaged
          try { fs.rmSync(compRecFile(id), { force: true }); } catch {}
        }
      } else {
        // 回滚失败：别再写回 ok 假装旧版完好——留 installing + 备份 + .prev，让启动恢复（compRecover）或
        // 下次安装接手（复核 §3：界面按 damaged 显示，可重装可卸载，比「显示 ok 其实缺文件」诚实）
        log(`[comp] ${id}：回滚时有备份没放回去，记录留在 installing，下次启动会再恢复`);
      }
      throw e;
    }
    await rmTreeBatched(bak, (n) => beat(n, "switch"));   // 提交点删整份旧版备份：分批让出（复核 R2-P2-4）
    try { fs.rmSync(prevFile, { force: true }); } catch {}
    // 新版全部就位（提交点）：这时才删旧版里新版不要的文件，别的组件也要用的转记到它们名下，旧技能清掉。
    // 删旧文件同样分批 + 心跳：旧版独有文件也能有几千个（复核 P2-13）
    if (old) await compRemoveFiles(id, old, new Set(list), (n) => beat(n, "switch"));
    // 搬完再查（顺序不定，搬的时候目标可能还没就位）：目标仍然断掉的文档软链不留下（196-真机.3）
    compDropDanglingDocs(rec);
    // 提交点把 committed 和最终清单一起落盘：之后被杀，启动恢复按它补 ok，不会再把这批已装好的文件当「没搬完」删掉（复核 P0-1）。
    // 写不进不抛（旧版记录已删，抛了回滚反而是坏状态）：收尾那步还会再写一次 ok，真写不进用户会看到明确报错
    rec.committed = true;
    if (!compWriteRecord(id, rec)) log(`[comp] ${id}：提交点记录没写成（存储满了或没有权限），先继续收尾`);
    return rec;
  } finally { try { fs.rmSync(mark, { force: true }); } catch {} }
}

export function compRemovalRecord(id) {
  let st;
  try { st = fs.lstatSync(compRecFile(id)); }
  catch (e) { if (e.code === "ENOENT") return { exists: false, rec: null }; throw e; }
  // 坏记录只能清自己的元数据；不能凭 id 猜文件，也不能跟着记录软链去信任另一份清单。
  const rec = st.isFile() && !st.isSymbolicLink() ? compRecord(id) : null;
  const safeRel = (r) => typeof r === "string" && r.length > 0 && !r.includes("\0") && !r.includes("\\") &&
    !path.isAbsolute(r) && r.split("/").every((p) => p && p !== "." && p !== "..");
  const valid = rec && typeof rec === "object" && !Array.isArray(rec) && rec.id === id &&
    Array.isArray(rec.files) && rec.files.every(safeRel) && (!rec.skill || !!skillDst(rec.skill));
  return { exists: true, rec: valid ? rec : null };
}
