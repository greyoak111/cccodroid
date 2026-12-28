// 文件选择器侧边栏文件夹：把共享存储里的目录登记成系统「打开文档」选择器（DocumentsUI）侧边栏的根目录。
// Docs.java（SAF 提供方）查根目录时读同一份配置 CFG.home/ccapp-docs-roots.json；这里负责校验、保存。
// 只收共享存储（/storage/emulated/0，即 /sdcard）下的目录：应用私有目录只有 workspace 一个根，
// 不能经这份配置放出去（Docs.java 里还会按真实路径再校验一次，配置被改坏也不外放别的目录）。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CFG, log, tz } from "./config.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { readSmallFile } from "./saferead.mjs";
import { writeAtomic } from "./statefile.mjs";

const MAX_ROOTS = 20;
const FILE = () => path.join(CFG.home, "ccapp-docs-roots.json");
// 真机优先跟应用注入的 CCAPP_SHARED（/sdcard/cccodroid，兼容多用户/工作资料如 /storage/emulated/10）或 /sdcard；测试里用 CCAPP_DOCS_SHARED_ROOT 指到临时目录
const sharedRoot = () => process.env.CCAPP_DOCS_SHARED_ROOT
  || (process.env.CCAPP_SHARED ? path.dirname(process.env.CCAPP_SHARED) : (fs.existsSync("/sdcard") ? "/sdcard" : "/storage/emulated/0"));
const realShared = () => { try { return fs.realpathSync(sharedRoot()); } catch { return sharedRoot(); } };
const display = (p) => {
  const root = realShared();
  if (p === root) return "/sdcard";
  return p.startsWith(root + "/") ? "/sdcard/" + p.slice(root.length + 1) : p;
};
const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);

export const docsRootFile = FILE;

/** 校验并规范化整份列表；任何一条不合法就整份拒掉（返回 { roots } 或抛 Error）。 */
export function normalizeDocsRoots(input) {
  if (!Array.isArray(input)) throw new Error(tz("根目录列表格式不对"));
  if (input.length > MAX_ROOTS) throw new Error(tz("最多添加 {n} 个文件夹", { n: MAX_ROOTS }));
  const shared = realShared();
  const out = [], seen = [], ids = new Set();
  for (const item of input) {
    if (!isObj(item)) throw new Error(tz("根目录列表格式不对"));
    const raw = typeof item.path === "string" ? item.path.trim() : "";
    if (!raw.startsWith("/")) throw new Error(tz("文件夹路径必须是 /sdcard 或 /storage/emulated/0 下的绝对路径"));
    let canon;
    try { canon = fs.realpathSync(raw); } catch { throw new Error(tz("这个文件夹不存在：{path}", { path: raw })); }
    if (canon !== shared && !canon.startsWith(shared + "/")) throw new Error(tz("不能添加应用私有目录或系统目录"));
    let st = null;
    try { st = fs.statSync(canon); } catch {}
    if (!st || !st.isDirectory()) throw new Error(tz("这个文件夹不存在：{path}", { path: raw }));
    const rel = canon === shared ? "" : canon.slice(shared.length + 1);
    // Android/data、Android/obb 在安卓 11+ 连「所有文件访问」也读不了，加了只会列出空目录
    if (rel === "Android/data" || rel.startsWith("Android/data/") || rel === "Android/obb" || rel.startsWith("Android/obb/"))
      throw new Error(tz("这个目录受系统限制，无法通过文件选择器访问"));
    if (seen.includes(canon)) throw new Error(tz("这个文件夹已经在列表里了：{path}", { path: raw }));
    for (const p of seen) if (p.startsWith(canon + "/") || canon.startsWith(p + "/"))
      throw new Error(tz("这个文件夹和已添加的文件夹重叠了：{path}", { path: raw }));
    seen.push(canon);
    let title = typeof item.title === "string" ? item.title.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
    if (!title) title = canon === shared ? tz("共享存储") : path.basename(canon);
    if ([...title].length > 60) title = [...title].slice(0, 60).join("");
    let id = typeof item.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(item.id) && item.id !== "workspace" ? item.id : "";
    if (!id || ids.has(id)) id = "d" + crypto.randomBytes(4).toString("hex");
    while (ids.has(id)) id = "d" + crypto.randomBytes(4).toString("hex");
    ids.add(id);
    out.push({ id, title, path: canon });
  }
  return { roots: out };
}

export function readDocsRoots() {
  try {
    const raw = readSmallFile(FILE(), 256 * 1024);
    if (!raw) return [];
    const j = JSON.parse(raw);
    if (!Array.isArray(j && j.roots)) return [];
    return j.roots.filter(isObj).map((r) => ({
      id: String(r.id || ""), title: String(r.title || ""), path: String(r.path || ""),
    })).filter((r) => /^[A-Za-z0-9_-]{1,32}$/.test(r.id) && r.id !== "workspace" && r.path.startsWith("/"));
  } catch {
    return [];
  }
}

const withDisplay = (roots) => roots.map((r) => ({ ...r, display: display(r.path) }));

export async function routeDocsRoots(req, res, u, p) {
  if (!p.startsWith("/api/docs-roots")) return NEXT;
  if (p === "/api/docs-roots" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, roots: withDisplay(readDocsRoots()), max: MAX_ROOTS });
  }
  if (p === "/api/docs-roots" && req.method === "POST") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    let roots;
    try { roots = normalizeDocsRoots(b.roots).roots; }
    catch (e) { return sendJson(res, 400, { ok: false, message: e.message }); }
    if (!writeAtomic(FILE(), JSON.stringify({ roots }, null, 2) + "\n")) {
      log("[侧边栏文件夹] 写入配置失败");
      return sendJson(res, 500, { ok: false, message: tz("保存失败，请查看网关日志") });
    }
    log(`[侧边栏文件夹] 已保存 ${roots.length} 个：` + roots.map((r) => display(r.path)).join(", "));
    return sendJson(res, 200, { ok: true, roots: withDisplay(roots) });
  }
  return NEXT;
}
