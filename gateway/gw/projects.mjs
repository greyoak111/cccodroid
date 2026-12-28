// ── 项目 ──────────────────────────────────────────────────────────────
// 一个项目 = 一个工作目录 + 自己的指令（目录里的 CLAUDE.md）+ 默认型号 / 思考强度 / 权限模式。
// 项目里开的对话 cwd 就是项目目录（claude 按 cwd 把会话记录放进 ~/.claude/projects/<目录名>/），
// 所以「哪些对话属于这个项目」直接看会话的 cwd，不另记一份映射。
// 清单存在 home/ccapp-projects.json；目录本身不归我们管，删项目默认只删清单里这一条。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { CFG, PATHS, log, tz } from "./config.mjs";
import { dec, fileKind, NEXT, readJsonObj, sendJson } from "./http.mjs";
import { PEEK_CACHE, findSessionCopies, findSessionFile, isSessionRewinding, listSessions, peekSession, validSessionProject } from "./sessions.mjs";
import { resumeSessionMove, sessionMoveJournal, startSessionMove } from "./sessionmove.mjs";
import { trashSession } from "./sessionops.mjs";
import { termEnv } from "./terminal.mjs";
import { killTree } from "./claude.mjs";
import { runOfSession } from "./runs.mjs";
import { checkSession, resealAfterEdit } from "./integrity.mjs";
import { rewriteLines } from "./bigfile.mjs";
import { lineageForget } from "./lineage.mjs";
import { pathBlocked, writeNoFollow } from "./files.mjs";
import { holdsPrivate, isPrivate, isProtectedRoot } from "./pathguard.mjs";
import { readStateStrict, saveState } from "./statefile.mjs";
import { syncGitSafe } from "./gitsafe.mjs";
import { ghProxy } from "./pget.mjs";

const FILE = path.join(CFG.home, "ccapp-projects.json");
// 项目颜色：和界面强调色同一套饱和度，按顺序分配（用户可改）
export const PROJ_COLORS = ["#c96442", "#2f6aa8", "#3d7a2a", "#8a5cb8", "#b08a2e", "#2f8a8a", "#b0506e", "#6b7280"];
const SAME = ["", "follow"];   // 「跟随全局」存成空串

// 读坏了（语法错、不是数组）原文件留底成 .bad-*，别让下一次保存把整张表覆盖掉（gw/statefile.mjs）
export let PROJECTS = readStateStrict(FILE, { shape: (j) => (Array.isArray(j) ? j.filter((p) => p && typeof p.id === "string" && typeof p.path === "string") : undefined), fallback: () => [] }).data;
/** 落盘成功 true；失败 false —— 调用方要如实回报，别说「已保存」（0.6.9 审计 195-N.1） */
function save() {
  const ok = saveState(FILE, PROJECTS, { mode: 0o644 });
  if (ok) syncGitSafe(PROJECTS.map((p) => p.path));    // 落盘成功后再同步 git safe.directory（P2-18）
  return ok;
}
const SAVE_FAIL = () => ({ ok: false, error: "save_failed", message: tz("项目清单没保存上（存储满了或不可写），重启后这次改动会丢") });

const real = (d) => { try { return fs.realpathSync(d); } catch { return path.resolve(String(d || "")); } };
const isDir = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
/** claude 给 cwd 起会话目录名的规则：非字母数字一律换成 -，过长截断加 sha256（与 sessions.mjs / seal.mjs 一致） */
export const projectSlug = (cwd) => {
  const p = String(cwd), s = p.replace(/[^A-Za-z0-9]/g, "-");
  return s.length <= 200 ? s : s.slice(0, 200) + "-" + crypto.createHash("sha256").update(p).digest("hex").slice(0, 8);
};

export const projectById = (id) => PROJECTS.find((p) => p.id === id) || null;
/** 目录属于哪个项目：等于项目目录或在它下面（取最深的那个） */
export function projectOfDir(dir) {
  if (!dir) return null;
  const d = real(dir);
  let best = null;
  for (const p of PROJECTS) {
    const r = real(p.path);
    if ((d === r || d.startsWith(r + "/")) && (!best || r.length > real(best.path).length)) best = p;
  }
  return best;
}
/** 项目的默认值（空串 = 跟随全局） */
/** 换了全局接口：没单独指定接口的项目，模型名是给原来那家的，跟全局的 SETTINGS.model 一样清掉（0.6.9 审计 195-E.1）。返回清了几个 */
export function clearFollowingModels() {
  let n = 0;
  for (const p of PROJECTS) if (p.model && !SAME.includes(p.model) && SAME.includes(p.provider || "")) { p.model = ""; n++; }
  if (n && !save()) log("⚠️ 项目清单没保存上（换接口时清旧模型名）");
  return n;
}
export function projectDefaults(p) {
  if (!p) return {};
  const v = (x) => (SAME.includes(x || "") ? undefined : x);
  return { model: v(p.model), effort: v(p.effort), perm: v(p.perm), provider: v(p.provider) };   // provider：项目里的会话默认用哪家（模型名是给这家的）
}

function slugName(name) {
  const s = String(name).trim().toLowerCase().replace(/[^a-z0-9一-龥._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s || "project";
}
function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

/** 列表：带每个项目的对话数、最后活动时间、记忆条数 */
function listProjects() {
  const sess = listSessions(5000);
  return PROJECTS.map((p) => {
    const r = real(p.path);
    const mine = sess.filter((s) => s.cwd && (real(s.cwd) === r || real(s.cwd).startsWith(r + "/")));
    return {
      ...p,
      exists: isDir(p.path),
      sessions: mine.length,
      lastAt: Math.max(p.created || 0, ...mine.map((s) => s.mtime || 0)),
      memory: memoryEntries(p).length,
    };
  });
}
const MEM_MAX_FILES = 200;
const MEM_MAX_BYTES = 1 << 20;   // 单条记忆查看上限 1 MB
const MEM_NAME_RE = /^[^/\\\x00-\x1f\x7f]+\.md$/;

/** 严格定位当前项目的私有记忆目录（~/.claude/projects/<slug>/memory）：
 *  逐级 lstat 拒绝软链，且 realpath 必须精确落回 projects/<slug>/memory，防止软链跳出边界。 */
function safeMemoryDir(p) {
  let projRoot;
  try {
    if (!fs.lstatSync(PATHS.projects).isDirectory()) return null;
    projRoot = fs.realpathSync(PATHS.projects);
  } catch { return null; }
  const slug = projectSlug(real(p.path));
  if (!slug || slug === "." || slug === ".." || slug.includes("/") || slug.includes("\\")) return null;
  const slugDir = path.join(projRoot, slug);
  try { if (!fs.lstatSync(slugDir).isDirectory()) return null; } catch { return null; }
  const memDir = path.join(slugDir, "memory");
  try { if (!fs.lstatSync(memDir).isDirectory()) return null; } catch { return null; }
  try {
    const realMem = fs.realpathSync(memDir);
    return realMem === memDir ? realMem : null;
  } catch { return null; }
}

/** Claude 自己记在这个项目里的记忆：~/.claude/projects/<目录名>/memory/*.md（仅一层普通文件，不暴露私有绝对路径） */
function memoryEntries(p) {
  const dir = safeMemoryDir(p);
  if (!dir) return [];
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const file of names) {
    if (!MEM_NAME_RE.test(file) || file.length > 255 || file === ".md") continue;
    let st;
    try { st = fs.lstatSync(path.join(dir, file)); } catch { continue; }
    if (!st.isFile()) continue;
    out.push({ file, name: file.slice(0, -3), isIndex: file === "MEMORY.md", size: st.size, mtime: st.mtimeMs });
  }
  out.sort((a, b) => (b.isIndex - a.isIndex) || (b.mtime - a.mtime) || a.file.localeCompare(b.file));
  return out.slice(0, MEM_MAX_FILES);
}

/** 纯只读读取单条记忆文件：单层 .md 文件名 + lstat + O_NOFOLLOW|O_NONBLOCK + fstat/fd 路径复核 + 限长读取 */
function readMemoryFile(p, fileParam) {
  const file = String(fileParam || "");
  if (!file || file.length > 255 || file === ".md" || file === "." || file === ".." || path.basename(file) !== file || !MEM_NAME_RE.test(file)) {
    return { status: 400, body: { error: "bad_name", message: tz("记忆文件名不合法") } };
  }
  const dir = safeMemoryDir(p);
  if (!dir) return { status: 404, body: { error: "not_found", message: tz("记忆不存在") } };
  const full = path.join(dir, file);
  if (path.dirname(full) !== dir) return { status: 400, body: { error: "bad_name", message: tz("记忆文件名不合法") } };
  let lst;
  try { lst = fs.lstatSync(full); }
  catch (e) {
    if (e.code === "ENOENT") return { status: 404, body: { error: "not_found", message: tz("记忆不存在") } };
    return { status: 500, body: { error: e.code || "io_error", message: e.code || e.message } };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { status: 403, body: { error: "forbidden", message: tz("只允许查看普通记忆文件") } };
  }
  if (lst.size > MEM_MAX_BYTES) {
    return { status: 413, body: { error: "too_large", message: tz("记忆文件太大了（超过 1 MB）") } };
  }
  const c = fs.constants;
  let fd = null;
  try {
    fd = fs.openSync(full, c.O_RDONLY | (c.O_NOFOLLOW || 0) | (c.O_NONBLOCK || 0));
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
      return { status: 403, body: { error: "forbidden", message: tz("只允许查看普通记忆文件") } };
    }
    if (fst.size > MEM_MAX_BYTES) {
      return { status: 413, body: { error: "too_large", message: tz("记忆文件太大了（超过 1 MB）") } };
    }
    let openedReal = null;
    try { openedReal = fs.readlinkSync("/proc/self/fd/" + fd); } catch {}
    if (openedReal && openedReal !== full) {
      return { status: 403, body: { error: "forbidden", message: tz("只允许查看普通记忆文件") } };
    }
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(fst.size, 4096), 65536));
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > MEM_MAX_BYTES) {
        return { status: 413, body: { error: "too_large", message: tz("记忆文件太大了（超过 1 MB）") } };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return {
      status: 200,
      body: {
        file,
        name: file.slice(0, -3),
        isIndex: file === "MEMORY.md",
        size: total,
        mtime: fst.mtimeMs,
        text: Buffer.concat(chunks, total).toString("utf8"),
      },
    };
  } catch (e) {
    if (e.code === "ENOENT") return { status: 404, body: { error: "not_found", message: tz("记忆不存在") } };
    if (e.code === "ELOOP") return { status: 403, body: { error: "forbidden", message: tz("只允许查看普通记忆文件") } };
    return { status: 500, body: { error: e.code || "io_error", message: e.code || e.message } };
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch {}
  }
}
/** 项目自带的 MCP 服务器（.mcp.json） */
function projectMcp(p) {
  // 只读普通文件、不跟软链：指向 /dev/zero 的软链会把网关同步读卡死（11-03 审查 L-4）
  const f = path.join(p.path, ".mcp.json");
  try { const st = fs.lstatSync(f); if (!st.isFile() || st.size > (1 << 20)) return []; } catch { return []; }
  try { return Object.keys(JSON.parse(fs.readFileSync(f, "utf8")).mcpServers || {}); } catch { return []; }
}
/** 顶层文件（目录在前），给项目页「文件」一栏 */
function topFiles(p, max = 40) {
  let ents = [];
  try { ents = fs.readdirSync(p.path, { withFileTypes: true }); } catch { return []; }
  return ents.filter((e) => e.name !== ".git")
    .sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name))
    // 带上大小和类型：查看器按它们决定怎么打开、过不过 16 MB 的上限（以前不带，上限在项目页失效，11-04 报告 三）
    .slice(0, max).map((e) => {
      const dir = e.isDirectory();
      let size = 0; if (!dir) try { size = fs.statSync(path.join(p.path, e.name)).size; } catch {}
      return { name: e.name, dir, size, kind: fileKind(e.name, dir) };
    });
}

const CLONE_TIMEOUT = 5 * 60000;
function gitCloneOnce(url, dest, timeoutMs) {
  return new Promise((resolve, reject) => {
    // 和面板别处的 git 同口径：不许 ext:: 传输、不跑 fsmonitor；地址前加 --，别被当成选项（v4pro 复核 0.6.10，一致性）
    // HTTP 低于 1 KiB/s 持续 30 秒就失败，别在完全停滞的连接上白等满总超时；这两个是 Git 自带的 lowSpeed 配置。
    const c = spawn("git", ["-c", "protocol.ext.allow=never", "-c", "core.fsmonitor=false", "-c", "http.lowSpeedLimit=1024", "-c", "http.lowSpeedTime=30", "clone", "--depth", "50", "--", url, dest], { env: { ...termEnv(), GIT_TERMINAL_PROMPT: "0" }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    c.stdout.resume();
    let err = "", settled = false;
    const finish = (e) => { if (settled) return; settled = true; clearTimeout(t); e ? reject(e) : resolve(); };
    const t = setTimeout(() => { killTree(c); finish(new Error(tz("克隆超时（5 分钟）"))); }, Math.max(1, timeoutMs));
    c.on("error", finish);
    c.on("close", (code) => finish(code === 0 ? null : new Error(err.trim().split("\n").pop() || "git clone " + code)));
    c.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
  });
}

async function gitClone(url, dest) {
  // 第三方加速只作为最后备用，且完全沿用用户已有的开关；默认只直连，不把仓库地址发给第三方。
  const sources = [url, ghProxy(url)].filter(Boolean), deadline = Date.now() + CLONE_TIMEOUT;
  let lastErr = null;
  for (const source of sources) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    try { await gitCloneOnce(source, dest, left); return; }
    catch (e) {
      lastErr = e;
      // dest 来自本次 freeDir，失败只清这次新建的半成品；清不掉就如实报错，不拿残留目录继续下一次尝试。
      try { fs.rmSync(dest, { recursive: true, force: true }); }
      catch (clean) { throw new Error(tz("{msg}；半成品目录清理失败：{cleanup}", { msg: e.message, cleanup: clean.code || clean.message })); }
    }
  }
  throw lastErr || new Error(tz("克隆超时（5 分钟）"));
}

/** 把一个会话挪进 / 挪出项目：jsonl 和旁边的同名目录搬到新 cwd 对应的目录，记录里的 cwd 改写，--resume 才找得到 */
export function moveSession(sid, projectId, sourceProject = "") {
  if (!sourceProject && findSessionCopies(sid).length > 1)
    throw new Error(tz("这个会话号有多份记录，请从对话列表重新打开要操作的那一份。"));
  const found = findSessionFile(sid, undefined, sourceProject);
  // 正在生成或回退中的会话不能搬：claude 还开着原文件往里追加，搬完删掉原文件，这一轮的记录就没了（审查 H5；删除那边早有这道检查）
  if (runOfSession(sid) || isSessionRewinding(sid)) throw new Error(tz("这个会话正在生成中。"));
  const p = projectId ? projectById(projectId) : null;
  if (projectId && !p) throw new Error(tz("项目不存在"));
  const cwd = p ? real(p.path) : real(CFG.workspace);
  const src = found?.file || (validSessionProject(sourceProject) ? path.join(PATHS.projects, sourceProject, sid + ".jsonl") : "");
  if (!src) throw new Error(tz("找不到这个会话"));
  const dir = path.join(PATHS.projects, projectSlug(cwd));
  const inPlace = !!found && path.dirname(found.file) === dir;
  const dst = path.join(dir, sid + ".jsonl"), sideDst = path.join(dir, sid);
  const journal = sessionMoveJournal(src, dst), base = { journal, sid, src, dst, cwd, project: path.basename(dir) };
  const occupied = (file) => { try { return !!fs.lstatSync(file); } catch (e) { if (e.code !== "ENOENT") throw e; return false; } };
  // 源文件可能已在崩溃前删掉：有匹配清单时仍可完成封签和清理；没有清单才报找不到。
  if (!inPlace && occupied(journal)) return resumeSessionMove(base);
  if (!found) throw new Error(tz("找不到这个会话"));
  // 目录名只是 cwd 把非字母数字换成 -：slug-a 和 slug_a 落在同一个目录。目录相同不等于已经在目标项目，
  // 记录里的 cwd 不一样就照样改写（原地换），只是附件目录不用搬（#98 03-004）
  if (!inPlace && (occupied(dst) || occupied(sideDst))) throw new Error(tz("目标项目已有同号会话或附件，没有移动或覆盖。"));
  if (inPlace && peekSession(found.file).cwd === cwd) return { ok: true, same: true, project: path.basename(dir), cwd };
  fs.mkdirSync(dir, { recursive: true });
  const dirty = checkSession(sid, found.file);   // 改写 cwd 前先核对，搬完重新封签：网关自己改的不算外部改动，原本不干净的也不洗白
  const st = fs.statSync(found.file);
  if (inPlace) {
    const tmp = found.file + ".mv-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
    // 按行流式改写（gw/bigfile.mjs）：1 GB 以上的会话整份读成字符串会超过 V8 单串上限。
    try {
      rewriteLines(found.file, tmp, (l) => {
        if (!l.includes('"cwd"')) return l;
        try { const ev = JSON.parse(l); if (ev.cwd) ev.cwd = cwd; return JSON.stringify(ev); } catch { return l; }
      });
    } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    try { fs.utimesSync(tmp, st.atime, st.mtime); } catch {}
    fs.renameSync(tmp, found.file);
    resealAfterEdit(sid, found.file, dirty);
    PEEK_CACHE.delete(found.file); lineageForget(sid);   // 脉络按大小认缓存：等长路径改写后大小不变，得明说重读（#98 03-005）
    log(`📁 会话 ${sid.slice(0, 8)} → ${p ? "项目 " + p.name : "工作区"}（同一目录，改写 cwd）`);
    return { ok: true, project: path.basename(dir), cwd };
  }
  return startSessionMove({ ...base, sourceProject, dirty, st, label: p ? "项目 " + p.name : "工作区" });
}

// ── 路由：/api/projects ──
const CLONING_DIRS = new Set();
const DELETING_PROJS = new Set();
function freeDir(name) {
  let base = path.join(CFG.workspace, slugName(name)), n = 2;
  while (fs.existsSync(base) || CLONING_DIRS.has(base)) base = path.join(CFG.workspace, slugName(name) + "-" + n++);
  return base;
}

export async function routeProjects(req, res, u, p) {
  if (!p.startsWith("/api/projects") && !/^\/api\/sessions\/[^/]+\/move$/.test(p)) return NEXT;

  const mv = p.match(/^\/api\/sessions\/([^/]+)\/move$/);
  if (mv && req.method === "POST") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    try { return sendJson(res, 200, moveSession(decodeURIComponent(mv[1]), b.projectId || null, String(b.sourceProject || ""))); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }
  }

  if (p === "/api/projects" && req.method === "GET") {
    return sendJson(res, 200, { projects: listProjects(), colors: PROJ_COLORS, workspace: CFG.workspace });
  }

  // 新建弹窗预览实际会落到哪：重名时和下面建目录一样加 -2、-3（审查 E13）
  if (p === "/api/projects/where" && req.method === "GET") {
    return sendJson(res, 200, { path: freeDir(String(u.searchParams.get("name") || "").trim().slice(0, 60)) });
  }

  if (p === "/api/projects" && req.method === "POST") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const name = String(b.name || "").trim().slice(0, 60);
    if (!name) return sendJson(res, 400, { error: tz("项目名不能为空") });
    let dir;
    if (b.mode === "dir") {
      dir = real(String(b.path || ""));
      if (!isDir(dir)) return sendJson(res, 400, { error: tz("目录不存在：{d}", { d: dir }) });
      // 应用私有目录（home、运行时；工作区除外）不能登记成项目：项目页会读写里面的 CLAUDE.md，会话也会在里面跑（11-03 审查 L-4，同文件面板的政策）
      // 装着私有目录的上级（应用数据目录、/data/data/<包名> 这类别名、home 的上级）也不行：按目录身份判（0.6.9 审计 P0-2）
      if (pathBlocked(dir) || holdsPrivate(dir, { workspace: false })) return sendJson(res, 403, { error: tz("这个目录在应用私有目录里，不能当项目") });
    } else {
      dir = freeDir(name);
      if (b.mode === "git") {
        const url = String(b.url || "").trim();
        if (!/^(https?:\/\/|git@|ssh:\/\/)/.test(url)) return sendJson(res, 400, { error: tz("仓库地址要以 https:// 或 git@ 开头") });
        CLONING_DIRS.add(dir);
        try { await gitClone(url, dir); } catch (e) { return sendJson(res, 400, { error: tz("克隆失败：{msg}", { msg: e.message }) }); }
        finally { CLONING_DIRS.delete(dir); }
      } else fs.mkdirSync(dir, { recursive: true });
    }
    if (PROJECTS.some((x) => real(x.path) === real(dir))) return sendJson(res, 409, { error: tz("这个目录已经是一个项目了") });
    const instr = String(b.instr || "").trim();
    const claudeMd = path.join(dir, "CLAUDE.md");
    let claudeMdMissing = false;
    try { fs.lstatSync(claudeMd); } catch (e) { claudeMdMissing = e.code === "ENOENT"; }
    // 悬空软链 existsSync 也是 false，但写下去会跟链在项目外创建文件：只认 lstat 真不存在
    if (instr && claudeMdMissing) fs.writeFileSync(claudeMd, instr + "\n", { flag: "wx" });
    const proj = { id: newId(), name, path: real(dir), color: PROJ_COLORS[PROJECTS.length % PROJ_COLORS.length], model: "", effort: "", perm: "", created: Date.now() };
    PROJECTS.push(proj);
    if (!save()) { PROJECTS = PROJECTS.filter((x) => x !== proj); return sendJson(res, 500, SAVE_FAIL()); }
    log(`📁 新项目「${name}」 ${proj.path}`);
    // 选了已有目录、里面本来就有 CLAUDE.md：填的指令没写进去，要说一声（0.6.9 审计 195-K.4）
    return sendJson(res, 200, { ok: true, project: proj, ...(instr && !claudeMdMissing ? { instrSkipped: true } : {}) });
  }

  const m = p.match(/^\/api\/projects\/([^/]+)(\/[a-z]+)?$/);
  if (!m) return NEXT;
  const proj = projectById(dec(m[1]));
  if (!proj) return sendJson(res, 404, { error: tz("项目不存在") });
  const sub = m[2] || "";

  if (!sub && req.method === "GET") {
    const one = listProjects().find((x) => x.id === proj.id);
    const r = real(proj.path);
    const sessions = listSessions(5000).filter((s) => s.cwd && (real(s.cwd) === r || real(s.cwd).startsWith(r + "/")))
      .map((s) => ({ id: s.id, title: s.title, mtime: s.mtime, pinned: s.pinned }));
    return sendJson(res, 200, { project: one, sessions, files: topFiles(proj), mcp: projectMcp(proj),
      memory: memoryEntries(proj) });
  }
  if (!sub && req.method === "PATCH") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const before = { name: proj.name, color: proj.color, provider: proj.provider, model: proj.model, effort: proj.effort, perm: proj.perm };
    if (typeof b.name === "string" && b.name.trim()) proj.name = b.name.trim().slice(0, 60);
    if (typeof b.color === "string" && /^#[0-9a-f]{6}$/i.test(b.color)) proj.color = b.color;
    for (const k of ["model", "effort", "perm", "provider"]) if (typeof b[k] === "string") proj[k] = b[k].trim().slice(0, 80);
    if (!save()) { Object.assign(proj, before); return sendJson(res, 500, SAVE_FAIL()); }
    return sendJson(res, 200, { ok: true, project: proj });
  }
  if (!sub && req.method === "DELETE") {
    if (DELETING_PROJS.has(proj.id)) return sendJson(res, 409, { error: "busy" });
    DELETING_PROJS.add(proj.id);
    try {
      const withDir = u.searchParams.get("withDir") === "1";
      if (withDir) {
        const r = real(proj.path);
        // 先判断能不能删，再动会话（原来先把会话收进回收站、后面才拦）。拦这些（审查 10-29 低6）：
        // 工作区 / home 本身及其上级、App 私有目录里工作区以外的地方（令牌、工具包、网关本体）、存储根和它下面一级（Download、DCIM…）、太浅的路径
        // 私有目录按目录身份判（gw/pathguard.mjs）：以前按字符串拼保护表，还拼错了（拼成 /data/data/files），
        // 应用数据根和它的别名都没进表，能递归删掉 shared_prefs 甚至整个 home（0.6.9 审计 P0-2）
        if (isProtectedRoot(r))
          return sendJson(res, 400, { error: tz("这个目录不能删") });
        const inDir = (s) => s.cwd && (real(s.cwd) === r || real(s.cwd).startsWith(r + "/"));
        // 有会话正在这个目录里跑或回退：先别删（目录删了它还在往里写，对话也收不进回收站）
        if (listSessions(5000).some((s) => inDir(s) && (runOfSession(s.id) || isSessionRewinding(s.id)))) return sendJson(res, 409, { error: "busy", message: tz("这个项目里有会话正在生成，等它结束再删。") });
        // 删目录前先把对话收进回收站（可恢复）。有一条没收进去就不删目录：以前吞掉错误照删（0.6.9 审计 195 第二批 R2/R5）。
        // 会话不只看最近 5000 条（更早的也在这个目录里）
        const failed = [];
        for (const s of listSessions(1e6)) if (inDir(s)) {
          try {
            const tr = trashSession(s.id);
            if (!tr.ok) failed.push(`${s.id.slice(0, 8)}: ${tr.message || tr.error}`);
          } catch (e) { failed.push(`${s.id.slice(0, 8)}: ${e.message}`); }
        }
        if (failed.length) return sendJson(res, 500, { error: "trash_failed", message: tz("有 {n} 个对话没能移进回收站，目录没删：{why}", { n: failed.length, why: failed.slice(0, 3).join("；") }) });
        try { await fs.promises.rm(r, { recursive: true, force: true }); } catch (e) { return sendJson(res, 500, { error: e.message }); }
      }
      const beforeList = PROJECTS;
      PROJECTS = PROJECTS.filter((x) => x.id !== proj.id);
      if (!save()) { PROJECTS = beforeList; return sendJson(res, 500, SAVE_FAIL()); }
      log(`📁 删除项目「${proj.name}」${withDir ? "（连目录）" : ""}`);
      return sendJson(res, 200, { ok: true });
    } finally { DELETING_PROJS.delete(proj.id); }
  }
  // 指令 = 项目目录里的 CLAUDE.md。读写都不跟软链：克隆来的仓库可以把它做成指向密钥文件 / 设置文件的软链，
  // 读出来就进了界面，保存就把那个文件盖掉（审查 v0513b 低-13）
  if (sub === "/instr") {
    const f = path.join(proj.path, "CLAUDE.md");
    const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
    let lst = null; try { lst = fs.lstatSync(f); } catch {}
    if (lst && !lst.isFile()) return sendJson(res, 409, { message: tz("这个项目的 CLAUDE.md 不是普通文件（可能是软链接），不在这里读写") });
    if (req.method === "GET") {
      // 只有「文件不存在」才算空：没权限、读错了要报出来，前端据此只读，免得一保存把原文盖掉（审查 #52 E06）
      if (lst && lst.size > 4 << 20) return sendJson(res, 413, { message: tz("CLAUDE.md 太大了（超过 4 MB）") });
      let fd;
      try {
        fd = fs.openSync(f, fs.constants.O_RDONLY | NOFOLLOW | (fs.constants.O_NONBLOCK || 0));
        const fst = fs.fstatSync(fd);
        if (!fst.isFile()) return sendJson(res, 409, { message: tz("这个项目的 CLAUDE.md 不是普通文件（可能是软链接），不在这里读写") });
        if (fst.size > (4 << 20)) return sendJson(res, 413, { message: tz("CLAUDE.md 太大了（超过 4 MB）") });
        return sendJson(res, 200, { text: fs.readFileSync(fd, "utf8"), exists: true });
      }
      catch (e) { return e.code === "ENOENT" ? sendJson(res, 200, { text: "", exists: false }) : sendJson(res, 500, { message: e.code || e.message }); }
      finally { if (fd != null) fs.closeSync(fd); }
    }
    if (req.method === "PUT") {
      const b = await readJsonObj(req, res);
      if (!b) return;
      const text = String(b.text || "");
      if (!text.trim()) {
        try { fs.rmSync(f, { force: true }); } catch (e) { return sendJson(res, 500, { message: e.code || e.message }); }
      } else {
        // 先写同目录临时文件、fsync 再换名（files.mjs 的 writeNoFollow，也不跟软链）：以前 O_TRUNC 先把原文截成 0，
        // 写到一半满盘 / 被杀就只剩空文件或半截（0.6.9 审计 P1-7）
        try { writeNoFollow(f, text.endsWith("\n") ? text : text + "\n"); }
        catch (e) { return sendJson(res, e.code === "ELOOP" ? 409 : 500, { message: e.code || e.message }); }
      }
      return sendJson(res, 200, { ok: true });
    }
  }
  // 项目记忆：严格纯只读查看，不走通用文件浏览器、不放宽 pathBlocked 私有目录防线
  if (sub === "/memory") {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return sendJson(res, 405, { error: "method_not_allowed", message: tz("记忆只读，不能在这里修改") });
    }
    const fileParam = u.searchParams.get("file");
    if (fileParam === null) return sendJson(res, 200, { files: memoryEntries(proj) });
    const r = readMemoryFile(proj, fileParam);
    return sendJson(res, r.status, r.body);
  }
  return NEXT;
}
