import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { PREFIX, log, tz } from "./config.mjs";
import { killTree } from "./claude.mjs";
import { termEnv } from "./terminal.mjs";
import { COMP_DIR, compRecord } from "./component-store.mjs";

// 给了 size 且是小文件就一次读完再算：逐个开流对成千个小文件很慢（gpu-driver-glibc 末尾 5600 多个小文件，
// 平板上流式 7 秒、整读 0.4 秒，慢机上几分钟，进度看着像卡死）。整读会占住事件循环，循环里配合 breathe() 让一让
const SMALL_FILE = 1 << 20;
export function sha256File(f, job, size) {
  if (size !== undefined && size < SMALL_FILE) {
    try {
      if (job && job.cancelled) return Promise.reject(new Error("cancelled"));
      const b = fs.readFileSync(f); if (job) job.done += b.length; return Promise.resolve(crypto.createHash("sha256").update(b).digest("hex"));
    }
    catch (e) { return Promise.reject(e); }
  }
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256"), s = fs.createReadStream(f, { highWaterMark: 1 << 20 });
    // 校验中途点取消：别让整文件读完才停（0.6.9 审计 195-F.5）
    s.on("data", (c) => { h.update(c); if (job) job.done += c.length; if (job && job.cancelled) s.destroy(new Error("cancelled")); });
    s.on("end", () => resolve(h.digest("hex")));
    s.on("error", reject);
  });
}

// 长时间同步核对时隔几十毫秒让出一次事件循环，别让界面请求、SSE 干等
let lastBreath = 0;
export async function breathe() {
  if (Date.now() - lastBreath < 40) return;
  await new Promise((r) => setImmediate(r));
  lastBreath = Date.now();
}

// 安装心跳的时间戳用开机以来的单调毫秒（/proc/uptime，安卓 SELinux 禁读时回落 os.uptime() → CLOCK_BOOTTIME），
// 和安卓侧 SystemClock.elapsedRealtime 同一基准：用户改系统时间（墙钟跳变）不再让全部心跳提前过期或集体新鲜（复核 P2-9）。
// 字段名 at/phase/boot 与 GatewayService.parseBeatAt 的解析口径一致，改字段要两头一起改（复核 P2-14 契约）
export function uptimeMs() {
  try {
    const ms = Math.round(Number(fs.readFileSync("/proc/uptime", "utf8").split(/\s+/)[0]) * 1000);
    if (ms > 0) return ms;
  } catch {}
  try {
    // 安卓上 untrusted_app 读 /proc/uptime 恒定 EACCES；os.uptime() 走 libuv clock_gettime(CLOCK_BOOTTIME)，
    // 与 Java SystemClock.elapsedRealtime() 同基准，向下取整为整秒毫秒严格 <= now，不会被 parseBeatAt 当成未来时间拒掉
    const sec = Math.floor(os.uptime());
    if (sec > 0) return sec * 1000;
  } catch {}
  if (!uptimeFallbackLogged) { uptimeFallbackLogged = true; log("[comp] /proc/uptime 与 os.uptime() 均读不到，心跳退回墙钟（看门狗会当成未来时间不放行）"); }
  return Date.now();   // 读不到：退墙钟——Java 侧按单调时间读会当成未来时间不放行，安全方向（复核 R2-P3-4）
}
let uptimeFallbackLogged = false;
/** 开机代号：心跳里带上，重启后的旧心跳在 Java 侧直接判无效（复核 R2-P3-4） */
export function bootId() {
  try { const b = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); if (b) return b; } catch {}
  return "";
}

// 组件安装 / 模块下载 / 自检这些 detached 子进程，网关被 SIGKILL 后会继续写 $PREFIX（0.6.9 审计 195-T.4）。
// 起的时候落一份运行标记，正常退出删掉；新网关启动时按标记清掉上一任留下的。
export const COMP_RUN_DIR = PREFIX ? path.join(COMP_DIR, ".runs") : "";
/** 落一份运行标记；office 的转换子进程也走这里（0.6.9 审计 195-T.4），别另起一套 */
export function markChild(child, cmd, args) {
  if (!COMP_RUN_DIR || !child.pid) return "";
  try {
    fs.mkdirSync(COMP_RUN_DIR, { recursive: true });
    const f = path.join(COMP_RUN_DIR, `${child.pid}-${crypto.randomBytes(4).toString("hex")}.json`);
    fs.writeFileSync(f, JSON.stringify({ pid: child.pid, gw: process.pid, cmd, args: args.map(String).join(" ").slice(0, 4000), at: Date.now() }), { mode: 0o600 });
    return f;
  } catch { return ""; }
}
export const unmarkChild = (f) => { if (f) try { fs.rmSync(f, { force: true }); } catch {} };
/** 清掉上一任网关留下的组件子进程；只在启动时调用（正常运行时标记随子进程退出删除） */
export function reapComponentRuns() {
  if (!COMP_RUN_DIR) return 0;
  let files = []; try { files = fs.readdirSync(COMP_RUN_DIR); } catch { return 0; }
  let n = 0;
  for (const f of files) {
    const p = path.join(COMP_RUN_DIR, f);
    if (f.endsWith(".installing")) {
      // 安装心跳（复核 P2-7/R2-P3-3）：别的活网关在装 → 别动；记录已不是 installing（装完/卸载/删了）→ 清掉。
      // 记录仍是 installing 的留给 compRecover 收，它需要心跳文件作「另一任网关还活着」的判断
      let j = null; try { j = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
      if (j && Number.isInteger(j.gw) && j.gw !== process.pid) { try { process.kill(j.gw, 0); continue; } catch {} }
      const rec = compRecord(f.slice(0, -".installing".length));
      if (!rec || rec.state !== "installing") { try { fs.rmSync(p, { force: true }); } catch {} }
      continue;
    }
    if (!f.endsWith(".json")) continue;
    let j = null; try { j = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
    // 标记的网关还活着（双网关重叠启动）：那是人家的子进程，别抢着杀
    if (j && Number.isInteger(j.gw) && j.gw !== process.pid) { try { process.kill(j.gw, 0); continue; } catch {} }
    let alive = false;
    if (j && Number.isInteger(j.pid) && j.pid > 0) { try { process.kill(j.pid, 0); alive = true; } catch {} }
    let mine = false;
    if (alive) { try { mine = fs.readFileSync(`/proc/${j.pid}/cmdline`, "utf8").includes(String(j.cmd || "").split("/").pop()); } catch {} }
    if (alive && mine) { try { killTree({ pid: j.pid }); n++; } catch {} }
    try { fs.rmSync(p, { force: true }); } catch {}
  }
  if (n) log(`[comp] 清掉上一任网关留下的 ${n} 个组件子进程`);
  return n;
}

export function compRun(job, cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: termEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true, ...opts });
    job.child = child;
    const mark = markChild(child, cmd, args);
    let err = "";
    child.stdout.on("data", () => {});
    child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
    child.on("error", (e) => { job.child = null; unmarkChild(mark); reject(e); });
    child.on("exit", (code) => { job.child = null; unmarkChild(mark); job.cancelled ? reject(new Error("cancelled")) : code === 0 ? resolve() : reject(new Error(tz("{cmd} 退出码 {code}：{err}", { cmd: path.basename(cmd), code, err: `${err.trim().split("\n").filter((l) => l.trim() && !/Exiting with failure status|Error is not recoverable/.test(l)).slice(-3).join(" · ") || err.trim().split("\n").pop() || ""}` }))); });
  });
}

// 分批递归删一棵树：大组件的暂存 / 备份有几百 MB 几千文件，同步 rm 会占死事件循环被看门狗杀（复核 R2-P2-4）。
// 删不掉的就留着（下次再清），别为清垃圾卡死。
export async function rmTreeBatched(p, beat = () => {}) {
  const ents = [];
  (function walk(rel) {
    let ds; try { ds = fs.readdirSync(path.join(p, rel), { withFileTypes: true }); } catch { return; }
    for (const d of ds) {
      const r = rel ? rel + "/" + d.name : d.name;
      if (d.isDirectory()) walk(r); else ents.push(r);
    }
  })("");
  for (let i = 0; i < ents.length; i++) {
    try { fs.unlinkSync(path.join(p, ents[i])); } catch {}
    await breathe();
    if ((i & 255) === 0) beat(i + 1);
  }
  const dirs = [];
  (function walkDirs(rel) {
    let ds; try { ds = fs.readdirSync(path.join(p, rel), { withFileTypes: true }); } catch { return; }
    for (const d of ds) {
      const r = rel ? rel + "/" + d.name : d.name;
      if (d.isDirectory()) { walkDirs(r); dirs.push(r); }
    }
  })("");
  for (let i = 0; i < dirs.length; i++) {
    try { fs.rmdirSync(path.join(p, dirs[i])); } catch {}
    if ((i & 255) === 0) { await breathe(); beat(i + 1); }
  }
  try { fs.rmdirSync(p); } catch {}
}
