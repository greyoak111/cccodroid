import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CFG, log } from "./config.mjs";
import { readStateStrict, saveState } from "./statefile.mjs";
import { syncGitSafe } from "./gitsafe.mjs";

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

export const realProjectPath = (d) => { try { return fs.realpathSync(d); } catch { return path.resolve(String(d || "")); } };
/** claude 给 cwd 起会话目录名的规则：非字母数字一律换成 -，过长截断加 sha256（与 seal.mjs 一致） */
export const projectSlug = (cwd) => {
  const p = String(cwd), s = p.replace(/[^A-Za-z0-9]/g, "-");
  return s.length <= 200 ? s : s.slice(0, 200) + "-" + crypto.createHash("sha256").update(p).digest("hex").slice(0, 8);
};

export const projectById = (id) => PROJECTS.find((p) => p.id === id) || null;
/** 目录属于哪个项目：等于项目目录或在它下面（取最深的那个） */
export function projectOfDir(dir) {
  if (!dir) return null;
  const d = realProjectPath(dir);
  let best = null;
  for (const p of PROJECTS) {
    const r = realProjectPath(p.path);
    if ((d === r || d.startsWith(r + "/")) && (!best || r.length > realProjectPath(best.path).length)) best = p;
  }
  return best;
}
/** 换了全局接口：没单独指定接口的项目，模型名是给原来那家的，跟全局的 SETTINGS.model 一样清掉（0.6.9 审计 195-E.1）。返回清了几个 */
export function clearFollowingModels() {
  let n = 0;
  for (const p of PROJECTS) if (p.model && !SAME.includes(p.model) && SAME.includes(p.provider || "")) { p.model = ""; n++; }
  if (n && !save()) log("⚠️ 项目清单没保存上（换接口时清旧模型名）");
  return n;
}
/** 项目的默认值（空串 = 跟随全局） */
export function projectDefaults(p) {
  if (!p) return {};
  const v = (x) => (SAME.includes(x || "") ? undefined : x);
  return { model: v(p.model), effort: v(p.effort), perm: v(p.perm), provider: v(p.provider) };   // provider：项目里的会话默认用哪家（模型名是给这家的）
}

/** claude 先解析符号链接（/sdcard → /storage/emulated/0），工作区也要用真实路径求目录名。 */
export function realWorkspace() { try { return fs.realpathSync(CFG.workspace); } catch { return CFG.workspace; } }

// 清单的添加、修改、删除和失败回滚都在这里完成。对外保留同一份 PROJECTS 活绑定。
export function addProject(proj) {
  PROJECTS.push(proj);
  if (save()) return true;
  PROJECTS = PROJECTS.filter((x) => x !== proj);
  return false;
}

export function updateProject(proj, patch) {
  const before = { name: proj.name, color: proj.color, provider: proj.provider, model: proj.model, effort: proj.effort, perm: proj.perm };
  Object.assign(proj, patch);
  if (save()) return true;
  Object.assign(proj, before);
  return false;
}

export function removeProject(id) {
  const before = PROJECTS;
  PROJECTS = PROJECTS.filter((x) => x.id !== id);
  if (save()) return true;
  PROJECTS = before;
  return false;
}
