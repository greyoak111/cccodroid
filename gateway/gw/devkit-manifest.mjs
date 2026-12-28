import fs from "node:fs";
import path from "node:path";
import { PREFIX, log } from "./config.mjs";

const DK = PREFIX ? path.join(PREFIX, "libexec/devkit") : "";

/** modules.json 同 uid 可改：dir 只认 $PREFIX 内的普通相对路径 —— 卸载时会对 dirOf(m) 整个 rmSync（196-供应链.3） */
const modDirOk = (d) => typeof d === "string" && d.length > 0 && !d.includes("\0") && !d.includes("\\") &&
  !path.isAbsolute(d) && d.split("/").every((p) => p && p !== "." && p !== "..");
/** FILES 里的一行同理，不安全的行不参与删除（196-供应链.3） */
const safeRel = (r) => typeof r === "string" && r.length > 0 && !r.includes("\0") && !r.includes("\\") &&
  !path.isAbsolute(r) && r.split("/").every((p) => p && p !== "." && p !== "..");

export function modulesInfo() {
  if (!DK) return null;
  let j;
  try { j = JSON.parse(fs.readFileSync(path.join(DK, "modules.json"), "utf8")); } catch { return null; }
  // 0.6.9 审计 198 P1-19：modules.json 是合法 JSON 但形状不对（modules 不是数组、里面混了 null
  // 或缺 id / dir 的条目）时，坏条目会一路带到 envFactsKey 的定时器里抛 TypeError，
  // 网关崩了重启、重启再崩。这里只放行能用的条目；连模块表都不是数组就当没有模块表。
  if (!j || typeof j !== "object" || Array.isArray(j) || !Array.isArray(j.modules)) {
    log("[mod] modules.json 形状不对（modules 不是数组），按整包工具包处理");
    return null;
  }
  const n = j.modules.length;
  j.modules = j.modules.filter((m) => m && typeof m === "object" && typeof m.id === "string" && m.id && modDirOk(m.dir));
  if (j.modules.length !== n) log(`[mod] modules.json 里有 ${n - j.modules.length} 个坏条目，已忽略`);
  return j;
}
export const blockOf = (mj, id) => (mj.modules || []).find((m) => m.id === id) || null;
export const dirOf = (m) => path.join(PREFIX, m.dir);
export function modInstalled(mj, id) {
  const m = blockOf(mj, id);
  if (!m) return false;
  if (m.kind === "base") return true;
  return fs.existsSync(path.join(dirOf(m), ".ok")) && fs.existsSync(path.join(dirOf(m), "MANIFEST"));
}
export const readLines = (f) => { try { return fs.readFileSync(f, "utf8").split("\n").filter(Boolean); } catch { return []; } };
/** 一块放进 $PREFIX 的全部路径（文件 + 软链），相对 $PREFIX */
export const filesOf = (m) => readLines(path.join(dirOf(m), "FILES")).filter(safeRel);

/** 组件要用、但所在模块没装的底座包 → 要先装的模块（共享层报给用它的模块）。整包工具包或不知道依赖时返回 [] */
export function modulesMissingFor(baseDeps) {
  const mj = modulesInfo();
  if (!mj || !Array.isArray(baseDeps)) return [];
  const need = new Set(baseDeps.map((d) => (typeof d === "string" ? d : d.name)));
  const out = new Map();
  for (const m of mj.modules || []) {
    if (modInstalled(mj, m.id) || !(m.packages || []).some((p) => need.has(p.name))) continue;
    // 共享层不单独装：提示用它的模块里最小的那个
    for (const id of m.kind === "shared" ? (m.users || []).filter((u) => !modInstalled(mj, u)).sort((x, y) => (blockOf(mj, x) || {}).installed - (blockOf(mj, y) || {}).installed).slice(0, 1) : [m.id]) {
      const b = blockOf(mj, id);
      if (b) out.set(id, { id, name: b.name });
    }
  }
  return [...out.values()];
}

const manPath = (l) => l.split(" ").slice(2).join(" ");

/** 底座认领的路径（相对 $PREFIX）：各包清单 + 工具包 / 模块清单。
 *  skip 里的 .list（相对路径）不算 —— 组件卸载时排除它自己带进来的包清单。
 *  但底座清单自己也列着的 .list 不能跳：工具包换过之后，旧组件记录里的同名 .list 现在是底座的，
 *  跳掉它就等于放弃了这份清单对底座文件的保护，卸旧组件会删到新底座的文件（05-工具包重装丢组件）。 */
export function baseOwnedPaths(skip) {
  const s = new Set();
  // 先收工具包 / 模块清单：判断 skip 里的 .list 是不是底座自己带的，要看这里
  const dk = path.join(PREFIX, "libexec/devkit");
  for (const l of readLines(path.join(dk, "FILES"))) s.add(l);
  for (const f of [path.join(dk, "MANIFEST"), path.join(PREFIX, ".devkit-manifest")]) for (const l of readLines(f)) s.add(manPath(l));
  let mods = [];
  try { mods = fs.readdirSync(path.join(dk, "modules")); } catch {}
  for (const m of mods) {
    const d = path.join(dk, "modules", m);
    for (const l of readLines(path.join(d, "FILES"))) s.add(l);
    for (const f of ["MANIFEST", "MANIFEST.local"]) for (const l of readLines(path.join(d, f))) s.add(manPath(l));
  }
  const info = path.join(PREFIX, "var/lib/dpkg/info");
  try {
    for (const f of fs.readdirSync(info)) {
      if (!f.endsWith(".list")) continue;
      const rel = "var/lib/dpkg/info/" + f;
      if (skip && skip.has(rel) && !s.has(rel)) continue;   // 组件自己带的包清单（底座清单里没有同名项）
      s.add(rel);                                            // 清单文件本身也是底座的，不能按组件文件删掉
      for (const l of readLines(path.join(info, f))) { const i = l.indexOf("/files/usr/"); if (i >= 0) s.add(l.slice(i + 11)); }
    }
  } catch {}
  return s;
}
