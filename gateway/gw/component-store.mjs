import fs from "node:fs";
import path from "node:path";
import { PREFIX } from "./config.mjs";
import { writeAtomic } from "./statefile.mjs";

// 已安装组件的记录和依赖归属。读取清单不能启动安装、恢复、HTTP 路由或后台进程。
export const COMP_DIR = PREFIX ? path.join(path.dirname(PREFIX), "components") : "";
/** 读普通文件（lstat + O_NOFOLLOW|O_NONBLOCK）：FIFO/设备文件直接当读不到，别把网关事件循环卡死 */
export function readSmall(f, max = 1 << 20) {
  try {
    if (!fs.lstatSync(f).isFile()) return null;
    const fd = fs.openSync(f, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > max) return null;
      const b = Buffer.alloc(st.size);
      let off = 0;
      while (off < b.length) { const n = fs.readSync(fd, b, off, b.length - off, off); if (!n) break; off += n; }
      return b.subarray(0, off).toString("utf8");
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

export function devkitIdentity() {
  try { return JSON.parse(fs.readFileSync(path.join(PREFIX, ".devkit-ok"), "utf8")); } catch { return null; }
}
export const compRecFile = (id) => path.join(COMP_DIR, id + ".json");
/** 读组件记录，返回 { rec, missing, bad }：没有记录和记录坏了不是一回事（195-Z.11）。
 *  坏记录不能当成没装——文件还在 $PREFIX 里，界面得还能列出它、还能卸。
 *  这里没有用 statefile 的 loadState：它读坏了会把原文件改名成 .bad-*，
 *  列表按 <id>.json 就再也找不到这个组件，正好落回 Z.11 的老毛病。
 *  rec 只做「是个普通对象」这层形状检查，逐字段校验仍由各调用方按自己的用途做（compRemovalRecord 等）。 */
const COMP_REC_CACHE = new Map();
export function compRecordInfo(id) {
  const f = compRecFile(id);
  let st;
  try { st = fs.lstatSync(f, { bigint: true }); }
  catch (e) { COMP_REC_CACHE.delete(id); return { rec: null, missing: e.code === "ENOENT", bad: e.code !== "ENOENT" }; }
  if (!st.isFile()) { COMP_REC_CACHE.delete(id); return { rec: null, missing: false, bad: true }; }       // 软链 / 目录 / 设备文件
  // 仅对大记录（> 4 KB，通常为含上千文件清单的真实组件记录）做 stat 签名缓存，避免短时间同 tick 原地覆写小记录误命中
  const cacheable = st.size > 4096n;
  const sig = cacheable ? `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}` : "";
  if (cacheable) {
    const hit = COMP_REC_CACHE.get(id);
    if (hit && hit.sig === sig) return hit.info;
  } else {
    COMP_REC_CACHE.delete(id);
  }
  // 记录上限放 8 MB：共享清单大的组件（melt 的 x11 闭包 19k 条共享文件）记录会过 1 MB，
  // 默认上限会把自家刚写好的记录判成坏记录，界面永远「已损坏」（2026-11-16 真机验证发现）
  const t = readSmall(f, 8 << 20);
  if (t == null) { const info = { rec: null, missing: false, bad: true }; if (cacheable) COMP_REC_CACHE.set(id, { sig, info }); return info; }
  try {
    const j = JSON.parse(t);
    if (!j || typeof j !== "object" || Array.isArray(j)) { const info = { rec: null, missing: false, bad: true }; if (cacheable) COMP_REC_CACHE.set(id, { sig, info }); return info; }
    const info = { rec: j, missing: false, bad: false };
    if (cacheable) COMP_REC_CACHE.set(id, { sig, info });
    return info;
  } catch { const info = { rec: null, missing: false, bad: true }; if (cacheable) COMP_REC_CACHE.set(id, { sig, info }); return info; }
}
export function compRecord(id) { return compRecordInfo(id).rec; }
/** 写组件记录：临时文件 + fsync + 换名（statefile.mjs 的 writeAtomic），失败返回 false，
 *  由调用方如实回给界面——以前是直接覆盖写，掉电 / 写满就留下半截 JSON，整条记录报废（195-Z.10） */
export function compWriteRecord(id, rec) {
  COMP_REC_CACHE.delete(id);
  return writeAtomic(compRecFile(id), JSON.stringify(rec, null, 1));
}

/** 这条记录还属于当前工具包吗：base 对不上的记录，文件已随旧工具包没了，
 *  不能再拿它认领文件 / 拦卸载 / 拦安装（0.6.9 审计 195-M.3、05-工具包重装丢组件） */
export function compOnDevkit(rec, dk = devkitIdentity()) {
  return !!(rec && dk && rec.base === dk.sha256);
}
/** 已装的组件里，requires 了 id 的那些（卸载 id 会把它们弄坏）。
 *  装在旧工具包上的记录不算：它的文件已经不在，卸 id 不会再弄坏一个本来就要重装的组件 */
export function compUsers(id, dk = devkitIdentity(), recMap = null) {
  const out = [];
  if (recMap) {
    for (const [oid, r] of recMap) {
      if (oid !== id && compOnDevkit(r, dk) && (r.requires || []).includes(id)) out.push(oid);
    }
    return out;
  }
  try {
    for (const f of fs.readdirSync(COMP_DIR)) {
      if (!f.endsWith(".json") || f === id + ".json") continue;
      const r = compRecord(f.slice(0, -5));
      if (compOnDevkit(r, dk) && (r.requires || []).includes(id)) out.push(f.slice(0, -5));
    }
  } catch {}
  return out;
}

const PKG_LIST = /^var\/lib\/dpkg\/info\/(.+)\.list$/;

/** 磁盘上某个包现在的文件清单（devkit 给每个包写的 var/lib/dpkg/info/<包>.list，绝对路径 → 相对 $PREFIX） */
export function compPkgFiles(pkg) {
  const out = [];
  try {
    for (const l of fs.readFileSync(path.join(PREFIX, "var/lib/dpkg/info", pkg + ".list"), "utf8").split("\n")) {
      const i = l.indexOf("/files/usr/");
      if (i >= 0 && l.length > i + 11) out.push(l.slice(i + 11));
    }
  } catch {}
  return out;
}

/** 已装组件要用的全部文件：
 *  · 自己放进去的（files）+ 装的时候已经在、没放的（shared）；0.1.10 及以前的记录没有 shared，拿包内 MANIFEST 补；
 *  · 再加上它带的每个包「磁盘上现在那一版」的整份文件清单。两个组件带了同一个包、版本却不同时
 *    （浏览器带 mesa 26.2.4、GPU 驱动带 26.2.5），后装的跳过了同名文件、用的是先装那版 —— 而那版还有
 *    文件名带版本号的库（libgallium-26.2.4.so），光按路径比对会把它删掉，留下的同名文件就找不到它了 */
export function compNeeds(id, rec) {
  const s = new Set([...(rec.files || []), ...(rec.shared || [])]);
  if (!rec.shared) {
    try {
      for (const line of fs.readFileSync(path.join(PREFIX, "libexec/devkit/components", id, "MANIFEST"), "utf8").split("\n")) {
        const rel = line.split(" ").slice(2).join(" ");
        if (rel) s.add(rel);
      }
    } catch {}
  }
  for (const r of [...s]) { const m = PKG_LIST.exec(r); if (m) for (const f of compPkgFiles(m[1])) s.add(f); }
  return s;
}

/** 已装、且装在当前工具包上的组件记录（id → rec）：判断「谁还在用这些文件 / 底座包」都用它。
 *  工具包换过之后，旧组件的记录还在（界面显示「需要更新」），文件却已随旧 usr 一起没了 —— 不能再算它认领：
 *  不然 10.22 装的 pdf-tools 认领着 gnupg，卸 libreoffice 时它新装的 1038 个 gnupg 文件全留下（10-22 真机验证查出） */
export function compRecords() {
  const out = new Map(), dk = devkitIdentity();
  try {
    for (const f of fs.readdirSync(COMP_DIR)) if (f.endsWith(".json")) {
      const id = f.slice(0, -5), r = compRecord(id);
      // installing 也算：记录已经写下了它要用的文件，别的组件/模块卸载时不能当它不存在（0.6.9 审计 #185）
      if (r && (r.state === "ok" || r.state === "installing") && dk && r.base === dk.sha256) out.set(id, r);
      else if (!r) {
        // 记录读不出：按包内 MANIFEST 保守认领（0.6.9 审计 195-Z.11），宁可不删
        try { if (fs.existsSync(path.join(PREFIX, "libexec/devkit/components", id, "MANIFEST"))) out.set(id, { files: [], shared: [] }); } catch {}
      }
    }
  } catch {}
  return out;
}
