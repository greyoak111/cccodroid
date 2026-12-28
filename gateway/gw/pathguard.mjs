import fs from "node:fs";
import path from "node:path";
import { CFG, PREFIX } from "./config.mjs";

// ── 应用私有目录的判定：按目录身份（设备号 + inode）比，不按路径字符串比 ──
// 安卓上同一个数据目录有好几个名字：/data/data/<包名> 和 /data/user/0/<包名> 是绑定挂载（不是软链），
// realpath 不会把它们归并，按字符串前缀比，换个写法就绕过去了（0.6.9 审计 P0-1 / P0-2；0.6.9 的网关起不来也是这个根子）。
// 这里逐级往上看「这个路径的每一层上级目录是谁」，碰到工作区就放行，碰到私有根就拒绝 —— 别名、以后再冒出来的别名一并认得。
//
// 私有根：home、运行时（files/）、工具链前缀、整个应用数据目录（shared_prefs、app_webview、databases… 都在里面）。
// 工作区在 home 下面，是唯一的豁免；工作区若就是 home（或它的上级），豁免作废。

const ALIAS_RE = /^\/data\/(?:data|user(?:_de)?\/\d+)\/([^/]+)$/;

/** realpath 要求整条路径存在；私有根/悬空软链又必须在目标不存在时也能归类。
 *  这条回退逐段解析，绝不在解软链之前用 path.resolve 折叠 ..，并保持 Linux 的 sym/.. 顺序。 */
function resolveBySegments(p) {
  let current = p.startsWith("/") ? "/" : process.cwd();
  let parts = p.split("/"), links = 0, missing = false;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg || seg === ".") continue;
    if (seg === "..") { current = path.dirname(current); continue; }
    const next = current === "/" ? "/" + seg : current + "/" + seg;
    if (missing) { current = next; continue; }
    let st;
    try { st = fs.lstatSync(next); }
    catch (e) {
      if (e.code !== "ENOENT") throw e;
      current = next; missing = true; continue;
    }
    if (!st.isSymbolicLink()) { current = next; continue; }
    if (++links > 40) throw Object.assign(new Error("too many symbolic links"), { code: "ELOOP" });
    const target = fs.readlinkSync(next);
    if (target.startsWith("/")) current = "/";
    // 相对软链从已经解析好的父目录继续；目标里的 .. 也必须在目标各段之后处理。
    parts = [...target.split("/"), ...parts.slice(i + 1)];
    i = -1;
  }
  return { path: current, missing };
}

/** 与 Linux 打开路径时的顺序一致：先逐段解软链，再处理后面的 ..。
 *  优先 native realpath；路径不存在或 native 不可用时走同一顺序的逐段回退。
 *  allowMissing 只供路径分类使用；文件读写仍默认要求目标存在，保留原来的错误与 trim 重试语义。 */
export function resolveKernelPath(p, { allowMissing = false } = {}) {
  const raw = String(p), native = fs.realpathSync.native;
  let enoent = null;
  if (typeof native === "function") {
    try { return native(raw); }
    catch (e) {
      if (e.code !== "ENOENT") throw e;
      enoent = e;
    }
  }
  const r = resolveBySegments(raw);
  if (r.missing && !allowMissing) throw enoent || Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
  return r.path;
}

/** 应用数据目录（/data/user/0/<包名>）及它的别名。外壳交 CCAPP_DATA_DIR；老外壳没交时按运行时目录（files/）的上一级推 */
export function dataRoots() {
  const out = new Set();
  let d = process.env.CCAPP_DATA_DIR || (PREFIX && process.env.CCAPP_RUNTIME ? path.dirname(process.env.CCAPP_RUNTIME) : "");
  if (!d) return [];
  try { d = resolveKernelPath(d); } catch {}
  out.add(d);
  const m = ALIAS_RE.exec(d);
  if (m) {
    const user = (/^\/data\/user(?:_de)?\/(\d+)\//.exec(d + "/") || [])[1] || "0";
    out.add(`/data/user/${user}/${m[1]}`); out.add(`/data/user_de/${user}/${m[1]}`);
    if (user === "0") out.add(`/data/data/${m[1]}`);
  }
  return [...out];
}

/** 所有私有根（字符串形式；判定按身份，这里只是候选） */
export function privateRoots() {
  return [CFG.home, CFG.runtime, PREFIX, ...dataRoots()].filter(Boolean);
}

const idOf = (p) => { try { const s = fs.statSync(p); return s.dev + ":" + s.ino; } catch { return null; } };
const idSet = (list) => new Set(list.map(idOf).filter(Boolean));

/** 一个路径和它所有上级目录（从深到浅），到 / 为止 */
function* ancestors(p) {
  let cur = path.resolve(p);
  for (;;) { yield cur; const up = path.dirname(cur); if (up === cur) return; cur = up; }
}

/** 工作区豁免还算不算数：工作区本身是私有根、或者装着某个私有根（比如工作区设成了 home 的上级）就不算 */
function workspaceIds(priv) {
  const ws = idOf(CFG.workspace);
  if (!ws || priv.has(ws)) return new Set();
  if (holdsPrivate(CFG.workspace, { workspace: false })) return new Set();
  return new Set([ws]);
}

/** 这个路径（包括不存在的目标与悬空软链）按内核顺序解析后落在哪；词法祖先另查一遍以覆盖绑定挂载和原路径保护：
 *  "workspace" 工作区里；"private" 应用私有目录里（工作区除外）；"public" 都不是 */
export function zoneOf(p) {
  const priv = idSet(privateRoots());
  const ws = workspaceIds(priv);
  const check = (start) => {
    for (const a of ancestors(start)) {
      const id = idOf(a);
      if (!id) continue;
      if (ws.has(id)) return "workspace";
      if (priv.has(id)) return "private";
    }
    return "public";
  };
  let real;
  try { real = resolveKernelPath(p, { allowMissing: true }); } catch { real = path.resolve(p); }
  const z = check(real);
  if (z === "private") return "private";
  const raw = path.resolve(p);
  if (raw !== real) {
    // 私有目录里的软链即使指向公共目标，原始写法仍是 private；合法工作区软链则由 ws 身份优先豁免。
    if (check(raw) === "private") return "private";
  }
  return z;
}

/** 共享存储根及标准一级系统目录（/sdcard、/storage/emulated/0、/sdcard/DCIM 等）：禁止整目录删除 */
const SHARED_ROOT_RE = /^\/(?:sdcard|storage(?:\/(?:emulated(?:\/\d+)?|self(?:\/primary)?|[0-9a-f]{4}-[0-9a-f]{4}))?)$/i;
const SHARED_TOP_SYS_RE = /^\/(?:sdcard|storage\/(?:emulated\/\d+|self\/primary|[0-9a-f]{4}-[0-9a-f]{4}))\/(?:android|dcim|pictures|download|downloads|documents|movies|music|podcasts|alarms|notifications|ringtones|audiobooks)$/i;
const SYS_TOP_RE = /^\/(?:|bin|boot|data|dev|etc|lib|lib64|mnt|odm|oem|proc|product|root|sbin|sys|system|system_ext|vendor)$/;

/** 绝不允许整目录删除的受保护根目录（files.mjs 与 projects.mjs 共用单一真相，P1-22） */
export function isProtectedRoot(dir, { allowCustomSharedSubdir = false } = {}) {
  if (!dir || typeof dir !== "string") return true;
  let r = path.resolve(dir);
  try { r = resolveKernelPath(dir); } catch {}
  const raw = path.resolve(dir);
  const candidates = r === raw ? [r] : [r, raw];
  for (const cand of candidates) {
    if (SYS_TOP_RE.test(cand)) return true;
    if (SHARED_ROOT_RE.test(cand)) return true;
    if (SHARED_TOP_SYS_RE.test(cand)) return true;
    if (!allowCustomSharedSubdir) {
      if (cand.split("/").length < 4) return true;
      if (/^\/storage\/(emulated\/\d+|[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}|self\/primary)(\/[^/]+)?$/i.test(cand)) return true;
      if (/^\/sdcard(\/[^/]+)?$/i.test(cand)) return true;
    }
  }
  // realpath 后的目标与原始写法都要查：私有目录里的软链即使指向公共目标，也不能因此丢掉原路径的保护。
  for (const cand of candidates) if (holdsPrivate(cand) || isPrivate(cand)) return true;
  return false;
}

/** 在应用私有目录里（工作区除外） */
export const isPrivate = (p) => zoneOf(p) === "private";

/** dir 是某个私有根（或工作区）本身或它的上级：这种目录不能整个删、不能当项目、不能整个压缩或当附加目录。
 *  按身份比，别名也认得；每个根同时走词法祖先与 realpath 后的真实祖先，软链根的真实父目录也不能漏。 */
export function holdsPrivate(dir, { workspace = true } = {}) {
  const want = idOf(dir);
  if (!want) return false;
  const roots = [...privateRoots(), ...(workspace ? [CFG.workspace] : [])];
  for (const r of roots) {
    const raw = path.resolve(r), starts = [raw];
    try {
      const real = resolveKernelPath(r, { allowMissing: true });
      if (real !== raw) starts.push(real);
    } catch {}
    for (const start of starts) for (const a of ancestors(start)) if (idOf(a) === want) return true;
  }
  return false;
}

/** 两个路径是不是同一个目录 / 文件（别名也认） */
export const sameFile = (a, b) => { const x = idOf(a); return !!x && x === idOf(b); };

/** 技能目录名（0.6.9 审计 195-J.5）：技能目录可以是中文或带空格的目录名，列得出来却删不掉。
 *  SID_RE 是为会话 id / 会话文件定的 ASCII 形状，不能拿来卡技能名；这里另起一条：
 *  只收 skills/ 下这次真列出来的那个名字（精确匹配），且必须是单个目录名——
 *  路径分隔符、NUL、「.」「..」一律不收（拼进路径会跳出 skills 目录）。 */
export function skillDirOk(dir, listed) {
  const s = typeof dir === "string" ? dir : "";
  if (!s || s.length > 200 || s === "." || s === ".." || /[/\\\0]/.test(s)) return false;
  return Array.isArray(listed) && listed.includes(s);
}
