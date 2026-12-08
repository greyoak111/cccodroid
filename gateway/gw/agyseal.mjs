// Antigravity 二进制完整校验：安装时的 .seal.json（tarSha512 + binSha256）、ELF64 AArch64 校验与 TOCTOU /proc 映像核验。
// 起 Antigravity（会话、ACP、MCP、登录、额度查询）之前调用，对不上拒绝启动并留痕。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CFG, HERE, PATHS, PREFIX, log, tz } from "./config.mjs";
import { sealed as editionSealed } from "./edition.mjs";
import { tamperRecord } from "./tamper.mjs";
import { readSmallFile } from "./saferead.mjs";

const BASE = () => PATHS.agyBase || path.join(CFG.home, ".local", "share", "cccodroid", "agy");
const DEPLOYED = fs.existsSync(path.join(HERE, "FILES"));
const APP_LAYOUT = fs.existsSync(path.join(HERE, "..", "home")) && path.basename(HERE) === "app";
const cache = new Map(); // realBinPath -> { fp, sha256, ok, seal }
const SEAL_INFLIGHT = new Map();
const verifiedDirs = new Set();
let unknownHook = null;
export function onSealUnknown(fn) { unknownHook = typeof fn === "function" ? fn : null; }

const fpFor = (file, linkPath = file) => {
  try {
    const s = fs.statSync(file, { bigint: true });
    const d = fs.statSync(path.dirname(file), { bigint: true });
    let l = s;
    try { l = fs.lstatSync(linkPath, { bigint: true }); } catch {}
    return `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.ino}:${d.ino}:${l.ctimeNs}:${l.ino}`;
  } catch { return ""; }
};

function sha256File(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const h = crypto.createHash("sha256");
    const buf = Buffer.alloc(1 << 20);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n));
    const stAfter = fs.fstatSync(fd, { bigint: true });
    if (st.size !== stAfter.size || st.ino !== stAfter.ino || st.ctimeNs !== stAfter.ctimeNs) {
      throw new Error("agy binary changed while hashing");
    }
    return { hex: h.digest("hex"), st: stAfter };
  } finally { fs.closeSync(fd); }
}

function looksValidElfOrMock(bin) {
  if (process.env.CCAPP_TEST_MOCK_AGY === "1") return true;
  let fd;
  try {
    fd = fs.openSync(bin, fs.constants.O_RDONLY);
    const hdr = Buffer.alloc(20);
    if (fs.readSync(fd, hdr, 0, 20, 0) < 20) return false;
    if (hdr[0] === 0x7f && hdr[1] === 0x45 && hdr[2] === 0x4c && hdr[3] === 0x46) return hdr[4] === 2;
    if (!PREFIX && process.platform === "win32" && hdr[0] === 0x4d && hdr[1] === 0x5a) return true;
    return false;
  } catch { return false; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

export function resolveAgyBinary() {
  const p = PATHS.agy;
  if (!p) return null;
  try { return fs.realpathSync(p); } catch { return fs.existsSync(p) ? p : null; }
}

export function formatProcMapsDev(dev) {
  const d = typeof dev === "bigint" ? dev : BigInt(dev);
  const major = ((d >> 8n) & 0xfffn) | ((d >> 32n) & ~0xfffn);
  const minor = (d & 0xffn) | ((d >> 12n) & ~0xffn);
  const hex = (v) => v.toString(16).padStart(2, "0");
  return `${hex(major)}:${hex(minor)}`;
}

export function procMapsHasInode(mapsText, dev, ino, { execOnly = false } = {}) {
  if (!mapsText || dev == null || ino == null) return { matched: false, pathEntries: [] };
  const wantDev = formatProcMapsDev(dev);
  const wantIno = String(ino);
  let matched = false;
  const pathEntries = [];
  for (const line of String(mapsText).split("\n")) {
    if (!line) continue;
    const m = /^\S+\s+(\S+)\s+\S+\s+([0-9a-fA-F]+:[0-9a-fA-F]+)\s+(\d+)(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const [, perms, mDevRaw, mIno, rawPath = ""] = m;
    const [maj, min] = mDevRaw.toLowerCase().split(":");
    const mDev = `${maj.padStart(2, "0")}:${min.padStart(2, "0")}`;
    const p = rawPath.trim();
    if (p) pathEntries.push({ perms, dev: mDev, ino: mIno, path: p });
    if (mDev === wantDev && mIno === wantIno && (!execOnly || perms.includes("x"))) matched = true;
  }
  return { matched, pathEntries };
}

const LOADER_EXE_RE = /(?:^|\/)(?:ld-linux-aarch64\.so\.1|libldlinux\.so|linker64|linker|libccrun\.so|libccenosysrun\.so)(?: \(deleted\))?$/;

const isUnderInstalledRoot = (dir, home) => {
  const bases = [
    PATHS.agyBase,
    path.join(home, ".local", "share", "cccodroid", "agy"),
  ].filter(Boolean);
  for (const base of bases) {
    let realBase = base;
    try { realBase = fs.realpathSync(base); } catch {}
    const parent = path.dirname(dir);
    if (parent === realBase || parent === path.join(realBase, "versions")) return true;
  }
  return false;
};

const EXPECTED_BIN_NAMES = new Set(["agy", "agy.exe", "antigravity"]);

export async function agySeal(binOrOpts, maybeOpts = {}) {
  const isPath = typeof binOrOpts === "string";
  const opts = isPath ? (maybeOpts || {}) : (binOrOpts || {});
  const force = !!(opts.force || opts.refresh);
  const refresh = !!opts.refresh;
  const home = opts.home || CFG.home;
  const bin0 = isPath ? binOrOpts : (resolveAgyBinary() || PATHS.agy);

  if (!bin0) return { ok: false, missing: true, why: tz("Antigravity CLI 尚未安装，请在「设置 → 更新」中安装") };
  let bin;
  try { bin = fs.realpathSync(bin0); } catch {
    return !DEPLOYED && !force ? { ok: null, why: "missing" }
      : { ok: false, missing: true, why: tz("找不到 Antigravity CLI 可执行文件") };
  }
  let st;
  try { st = fs.statSync(bin); } catch { return { ok: false, missing: true, why: tz("找不到 Antigravity CLI 可执行文件") }; }
  if (!st.isFile() || st.size === 0) return { ok: false, why: tz("Antigravity CLI 不是有效文件") };

  const dir = path.dirname(bin);
  const sealPath = path.join(dir, ".seal.json");
  if (!DEPLOYED && !force) {
    if (editionSealed() && APP_LAYOUT) return { ok: false, why: "FILES missing" };
    if (!fs.existsSync(sealPath)) return { ok: null, why: "dev" };
  }

  const linkPath = isPath ? binOrOpts : (PATHS.agy || bin0);
  const fp = fpFor(bin, linkPath);
  let fresh = false;
  try { fresh = Date.now() - st.ctimeMs <= 2000; } catch {}
  const prev = !refresh && cache.get(bin);
  if (prev && prev.fp === fp && !fresh && prev.res?.ok === true) return prev.res;

  const flightKey = `${bin}|${home}|${fp}|${force ? 1 : 0}`;
  if (SEAL_INFLIGHT.has(flightKey)) return SEAL_INFLIGHT.get(flightKey);

  const run = (async () => {
    let res;
    const sealRaw = readSmallFile(sealPath, 64 << 10);
    if (force && !isUnderInstalledRoot(dir, home)) {
      res = { ok: false, why: `not an installed version under ${path.join(home, ".local", "share", "cccodroid", "agy")}` };
    } else if (force && !EXPECTED_BIN_NAMES.has(path.basename(bin))) {
      res = { ok: false, why: `unexpected binary name ${path.basename(bin)}` };
    } else if (fs.existsSync(path.join(dir, ".mismatch"))) {
      res = { ok: false, why: "recheck found it doesn't match the official manifest" };
    } else if (!sealRaw) {
      if (process.env.CCAPP_TEST_MOCK_AGY === "1") {
        res = { ok: true, version: path.basename(dir), mocked: true };
      } else if (verifiedDirs.has(dir)) {
        res = { ok: false, why: "signed manifest removed after it was verified" };
      } else if (!DEPLOYED && !force) {
        res = { ok: null, why: "no signed manifest" };
      } else {
        unknownHook?.(bin);
        res = { ok: false, pending: true, why: "no signed manifest" };
      }
    } else {
      let seal;
      try { seal = JSON.parse(sealRaw); } catch { seal = null; }
      if (!seal || !/^[0-9a-f]{64}$/i.test(seal.binSha256 || "")) {
        res = { ok: false, why: tz("Antigravity .seal.json 校验文件损坏或缺少有效的 sha256") };
      } else if (seal.version && path.basename(dir) !== String(seal.version)) {
        res = { ok: false, why: `manifest is for ${seal.version}, directory is ${path.basename(dir)}` };
      } else if (!looksValidElfOrMock(bin)) {
        res = { ok: false, why: tz("Antigravity 可执行文件格式异常（非 ELF64）") };
      } else {
        const { hex, st: stAfter } = sha256File(bin);
        if (hex.toLowerCase() !== seal.binSha256.toLowerCase()) {
          res = { ok: false, why: "binary does not match the signed manifest" };
        } else {
          const dirSt = fs.statSync(dir, { bigint: true });
          let linkSt;
          try { linkSt = fs.lstatSync(linkPath, { bigint: true }); } catch { linkSt = fs.lstatSync(bin0, { bigint: true }); }
          res = {
            ok: true,
            version: seal.version || path.basename(dir),
            sha256: hex,
            dev: stAfter.dev,
            ino: stAfter.ino,
            size: stAfter.size,
            ctimeNs: stAfter.ctimeNs,
            dirDev: dirSt.dev,
            dirIno: dirSt.ino,
            dirCtimeNs: dirSt.ctimeNs,
            linkDev: linkSt.dev,
            linkIno: linkSt.ino,
            linkCtimeNs: linkSt.ctimeNs,
          };
          verifiedDirs.add(dir);
        }
      }
    }

    if (res.ok === false && !res.pending) {
      log(`⚠️ [Antigravity 核验] ${bin}：${res.why}`);
      tamperRecord("agy", [`${path.basename(dir)}/agy: ${res.why}`]);
    }
    if (res.ok === true) cache.set(bin, { fp, res });
    else cache.delete(bin);
    return res;
  })().finally(() => { if (SEAL_INFLIGHT.get(flightKey) === run) SEAL_INFLIGHT.delete(flightKey); });

  SEAL_INFLIGHT.set(flightKey, run);
  return run;
}

let _lastInvalidWhy = "";
export const lastSealInvalidWhy = () => _lastInvalidWhy;

export function sealStillValid(bin0 = PATHS.agy, seal = null, pid = 0, { strictMaps = false } = {}) {
  _lastInvalidWhy = "";
  const fail = (why) => { _lastInvalidWhy = why; return false; };
  const binPath = bin0 || resolveAgyBinary();
  if (!binPath) return fail("missing binPath");
  let ref = (seal && seal.ok === true && seal.ino != null) ? seal : null;
  if (!ref) {
    try {
      const real = fs.realpathSync(binPath);
      const cached = cache.get(real);
      if (cached?.res?.ok === true && cached.res.ino != null) ref = cached.res;
      else if (seal === null && pid === 0) {
        const dir = path.dirname(real);
        const s = JSON.parse(fs.readFileSync(path.join(dir, ".seal.json"), "utf8"));
        if (!/^[0-9a-f]{64}$/i.test(s.binSha256 || "")) return fail("invalid .seal.json");
        return sha256File(real).hex.toLowerCase() === s.binSha256.toLowerCase() || fail("sha256 mismatch");
      }
    } catch (e) { return fail(`ref lookup failed: ${e.message}`); }
  }
  if (!ref) return !DEPLOYED || fail("no seal ref");
  if (ref.ok === false) return fail(`ref ok=false: ${ref.why || ""}`);
  if (ref.ok !== true) return true;

  let realBin = "";
  try {
    const linkSt = fs.lstatSync(binPath, { bigint: true });
    if (ref.linkCtimeNs != null && (linkSt.dev !== BigInt(ref.linkDev) || linkSt.ino !== BigInt(ref.linkIno) || linkSt.ctimeNs !== BigInt(ref.linkCtimeNs))) {
      return fail("link stat changed");
    }
    realBin = fs.realpathSync(binPath);
    const c = cache.get(realBin);
    if (!seal && c?.res?.ok === true && c.fp && fpFor(realBin, binPath) !== c.fp) return fail("cached fp changed");
    const binSt = fs.statSync(realBin, { bigint: true });
    if (ref.dev != null && (binSt.dev !== BigInt(ref.dev) || binSt.ino !== BigInt(ref.ino))) return fail("bin dev/ino changed");
    if (ref.size != null && binSt.size !== BigInt(ref.size)) return fail("bin size changed");
    if (ref.ctimeNs != null && binSt.ctimeNs !== BigInt(ref.ctimeNs)) return fail("bin ctimeNs changed");
    if (ref.dirIno != null && ref.dirDev != null) {
      const dirSt = fs.statSync(path.dirname(realBin), { bigint: true });
      if (dirSt.dev !== BigInt(ref.dirDev) || dirSt.ino !== BigInt(ref.dirIno)) return fail("dir stat changed");
    }
  } catch (e) { return fail(`stat failed: ${e.message}`); }

  const wantDev = ref.dev;
  const wantIno = ref.ino;
  if (!(Number.isInteger(pid) && pid > 0) || wantDev == null || wantIno == null) return true;
  const procDir = `/proc/${pid}`;
  if (!fs.existsSync(procDir)) return true;

  let exeLink = "";
  try { exeLink = fs.readlinkSync(`${procDir}/exe`); } catch (e) {
    if (["EACCES", "EPERM", "ENOENT", "ESRCH"].includes(e.code)) return true;
    return fail(`readlink exe failed: ${e.code || e.message}`);
  }
  if (!LOADER_EXE_RE.test(exeLink)) {
    try {
      const exeSt = fs.statSync(`${procDir}/exe`, { bigint: true });
      if (exeSt.dev === BigInt(wantDev) && exeSt.ino === BigInt(wantIno)) return true;
      return fail(`exe mismatch (${exeLink})`);
    } catch (e) {
      if (["EACCES", "EPERM", "ENOENT", "ESRCH"].includes(e.code)) return true;
      return fail(`stat exe failed: ${e.code || e.message}`);
    }
  }
  try {
    const maps = fs.readFileSync(`${procDir}/maps`, "utf8");
    const m = procMapsHasInode(maps, wantDev, wantIno, { execOnly: true });
    if (m.matched) return true;
    return !strictMaps || fail(`maps missing inode (${exeLink})`);
  } catch (e) {
    if (["EACCES", "EPERM", "ENOENT", "ESRCH"].includes(e.code)) return true;
    return !strictMaps || fail(`read maps failed: ${e.code || e.message}`);
  }
}
