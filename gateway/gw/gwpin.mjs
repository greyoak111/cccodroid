// 网关运行库核验（files/gw 和 files/gw/glibc，安全 4 第 2 层）：每次起 agy 或核心组件前按安装包钉的哈希核对。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { PATHS, log, tz } from "./config.mjs";
import { APP } from "./appfiles.mjs";

let PIN = null, PIN_BAD = false;
{
  const rawPin = process.env.CCAPP_GW_GLIBC_PIN;
  if (rawPin && rawPin !== "null") {
    try {
      const o = JSON.parse(rawPin);
      if (o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).length) PIN = o;
      else PIN_BAD = true;
    } catch {
      PIN_BAD = true;
    }
  }
}
delete process.env.CCAPP_GW_GLIBC_PIN;
const DIR = process.env.CCAPP_GW_GLIBC_LIB || "";
const seen = new Map();

function sha256Regular(f, expectIno) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(f, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (expectIno != null && st.ino !== expectIno)) return null;
    const h = crypto.createHash("sha256"), b = Buffer.alloc(1 << 20);
    let n;
    while ((n = fs.readSync(fd, b, 0, b.length)) > 0) h.update(b.subarray(0, n));
    return h.digest("hex");
  } finally { fs.closeSync(fd); }
}

/** 对不上的文件名列表；没有钉子（开发布局）返回 []；钉子损坏时 Fail-Closed */
export function gwGlibcBad({ pin = PIN, dir = DIR } = {}) {
  if (pin === PIN && PIN_BAD) return ["CCAPP_GW_GLIBC_PIN"];
  if (!pin || !dir || PATHS.glibcLib !== dir) return [];
  const bad = [];
  for (const [name, want] of Object.entries(pin)) {
    const f = path.join(dir, name);
    try {
      const st = fs.lstatSync(f);
      if (!st.isFile()) { bad.push(name); continue; }
      const fp = `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
      const c = seen.get(f);
      const got = c && c[0] === fp && Date.now() - st.ctimeMs > 2000 ? c[1] : sha256Regular(f, st.ino);
      if (got) seen.set(f, [fp, got]);
      if (!got || got !== want) bad.push(name);
    } catch { bad.push(name); }
  }
  try { for (const n of fs.readdirSync(dir)) if (!Object.hasOwn(pin, n)) bad.push(n); } catch { bad.push("."); }
  return bad;
}

/** 启动 AI 进程前调：对不上返回给人看的原因，并要求空闲时重启网关 */
export function gwRuntimeBlocked() {
  const bad = gwGlibcBad();
  if (!bad.length) return "";
  log(`⚠️ [网关运行库] files/gw/glibc 和安装包对不上：${bad.slice(0, 6).join(", ")}`);
  APP?.restart(`gw/glibc/${bad[0]}（网关运行库和安装包对不上）`);
  return tz("网关运行库被改动，这一轮没有启动 Antigravity。网关将在空闲时重启并还原，请稍后再试。");
}
