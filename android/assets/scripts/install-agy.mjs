#!/usr/bin/env node
// 从 Google 官方 Antigravity CLI 更新清单下载 / 校验 / 安装 / 重核 agy 二进制。
// 用法：
//   install-agy.mjs [channel_or_version]   (default / stable / latest -> 取清单最新版；具体版本号仅当本地已装或定制清单匹配)
//   install-agy.mjs --recheck              (复核当前版本与官方清单 sha512 / .seal.json)
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const HOME = process.env.HOME || process.env.USERPROFILE || "";
const PREFIX = process.env.PREFIX || "";
const FILES_DIR = process.env.CCAPP_FILES_DIR || (PREFIX ? path.dirname(PREFIX) : "");
const BASE = path.join(HOME, ".local", "share", "cccodroid", "agy");
const VERSIONS = path.join(BASE, "versions");
const CURRENT = path.join(BASE, "current");
const BIN_NAME = process.platform === "win32" ? "agy.exe" : "agy";
const TMP_ROOT = PREFIX ? path.join(PREFIX, "tmp") : path.join(HOME, ".cache", "cccodroid", "tmp");

const MANIFEST_BASE = (process.env.AGY_MANIFEST_BASE || "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests").replace(/\/+$/, "");

function detectPlatform() {
  if (process.env.AGY_PLATFORM) return process.env.AGY_PLATFORM;
  if (process.platform === "android" || fs.existsSync("/system/bin/linker64")) return "android_arm64";
  const archMap = { x64: "amd64", arm64: "arm64" };
  const osMap = { win32: "windows", linux: "linux", darwin: "darwin" };
  const o = osMap[process.platform] || process.platform;
  const a = archMap[process.arch] || process.arch;
  return `${o}_${a}`;
}

function shaFile(algo, file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(algo);
    const rs = fs.createReadStream(file);
    rs.on("data", (c) => h.update(c));
    rs.on("end", () => resolve(h.digest("hex")));
    rs.on("error", reject);
  });
}

function shaFileSync(algo, file) {
  const h = crypto.createHash(algo);
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n));
    return h.digest("hex");
  } finally { fs.closeSync(fd); }
}

function parseOctal(buf, off, len) {
  const s = buf.subarray(off, off + len).toString("utf8").replace(/\0.*$/, "").trim();
  return s ? parseInt(s, 8) : 0;
}

/** 流式解压 .tar.gz 中的 antigravity 主程序（支持 POSIX ustar 与 GNU/PAX 长文件名） */
async function extractAntigravityTarGz(gzPath, destFile) {
  await fs.promises.mkdir(path.dirname(destFile), { recursive: true });
  return new Promise((resolve, reject) => {
    const rs = fs.createReadStream(gzPath);
    const gz = zlib.createGunzip();
    let tail = Buffer.alloc(0);
    let mode = "hdr";
    let need = 512;
    let curSize = 0;
    let curType = "0";
    let paxName = "";
    let outFd = null;
    let remaining = 0;
    let found = false;
    let settled = false;
    const closeOut = () => {
      if (outFd !== null) {
        try { fs.fsyncSync(outFd); } catch {}
        try { fs.closeSync(outFd); } catch {}
        outFd = null;
      }
    };
    const fail = (e) => {
      if (settled) return;
      settled = true;
      closeOut();
      try { gz.destroy(); } catch {}
      try { rs.destroy(); } catch {}
      reject(e);
    };
    const parsePax = (buf) => {
      const s = buf.toString("utf8");
      for (let i = 0; i < s.length; ) {
        const sp = s.indexOf(" ", i);
        if (sp < 0) break;
        const len = parseInt(s.slice(i, sp), 10);
        if (!Number.isFinite(len) || len <= 0) break;
        const rec = s.slice(sp + 1, i + len - 1);
        const eq = rec.indexOf("=");
        if (eq > 0 && rec.slice(0, eq) === "path") paxName = rec.slice(eq + 1);
        i += len;
      }
    };
    const feed = (chunk) => {
      if (settled) return;
      tail = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      for (;;) {
        if (mode === "hdr") {
          if (tail.length < 512) break;
          const h = tail.subarray(0, 512);
          tail = tail.subarray(512);
          if (h.every((b) => b === 0)) continue;
          const name = h.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
          const prefix = h.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
          const fullName = paxName || (prefix ? `${prefix}/${name}` : name);
          curType = String.fromCharCode(h[156] || 48);
          curSize = parseOctal(h, 124, 12);
          if (curType !== "x" && curType !== "g" && curType !== "L") paxName = "";
          if (curType === "x" || curType === "L") {
            mode = "pax";
            need = Math.ceil(curSize / 512) * 512;
            feed._metaType = curType;
            continue;
          }
          const isBin = (curType === "0" || curType === "\0") && /(?:^|\/)(?:antigravity|agy)$/.test(fullName);
          if (curSize === 0) continue;
          mode = isBin ? "write" : "skip";
          need = Math.ceil(curSize / 512) * 512;
          remaining = need;
          if (isBin) {
            found = true;
            outFd = fs.openSync(destFile, "w", 0o755);
          }
        } else if (mode === "pax") {
          if (tail.length < need) break;
          const payload = tail.subarray(0, curSize);
          tail = tail.subarray(need);
          if (feed._metaType === "x") parsePax(payload);
          else paxName = payload.toString("utf8").replace(/\0.*$/, "");
          mode = "hdr";
          need = 512;
        } else {
          if (tail.length === 0) break;
          const take = Math.min(tail.length, remaining);
          const slice = tail.subarray(0, take);
          tail = tail.subarray(take);
          const padOffset = Math.max(0, remaining - curSize);
          const alreadyRead = need - remaining;
          const dataLeft = Math.max(0, curSize - alreadyRead);
          const toWrite = Math.min(take, dataLeft);
          if (mode === "write" && outFd !== null && toWrite > 0) {
            fs.writeSync(outFd, slice, 0, toWrite);
          }
          remaining -= take;
          if (remaining === 0) {
            closeOut();
            mode = "hdr";
            need = 512;
          }
        }
      }
    };
    gz.on("data", feed);
    gz.on("error", fail);
    rs.on("error", fail);
    gz.on("end", () => {
      if (settled) return;
      settled = true;
      closeOut();
      if (!found) return reject(new Error("Archive does not contain antigravity binary"));
      resolve();
    });
    rs.pipe(gz);
  });
}

function execAgyVersion(bin) {
  const env = { ...process.env, HOME, TMPDIR: TMP_ROOT };
  if (PREFIX && fs.existsSync(path.join(PREFIX, "etc", "tls", "cert.pem")) && !env.SSL_CERT_FILE) {
    env.SSL_CERT_FILE = path.join(PREFIX, "etc", "tls", "cert.pem");
  }
  if (fs.existsSync("/system/etc/security/cacerts") && !env.SSL_CERT_DIR) {
    env.SSL_CERT_DIR = "/system/etc/security/cacerts";
  }
  const loader = process.env.CCAPP_EXEC === "loader" && fs.existsSync("/system/bin/linker64");
  const enosys = process.env.CCAPP_ENOSYS_RUN || (process.env.CCAPP_NATIVE_LIB ? path.join(process.env.CCAPP_NATIVE_LIB, "libccenosysrun.so") : "");
  let cmd = bin, args = ["--version"];
  if (loader) {
    cmd = "/system/bin/linker64";
    args = [bin, "--version"];
  } else if (enosys && fs.existsSync(enosys) && process.env.CCAPP_TEST_MOCK_AGY !== "1") {
    cmd = enosys;
    args = ["-f", bin, "--version"];
  }
  const r = spawnSync(cmd, args, { env, encoding: "utf8", timeout: 25000 });
  return { ok: r.status === 0, out: (r.stdout || r.stderr || "").trim(), status: r.status, err: r.error };
}

async function fetchManifest(plat) {
  const url = process.env.AGY_MANIFEST_URL || `${MANIFEST_BASE}/${plat}.json`;
  const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} fetching ${url}`);
  const j = await r.json();
  if (!j || typeof j.version !== "string" || typeof j.url !== "string" || !/^[0-9a-f]{128}$/i.test(j.sha512 || "")) {
    throw new Error("Invalid Antigravity manifest");
  }
  if (!/^https?:\/\//.test(j.url)) throw new Error("Invalid Antigravity package URL");
  return { version: j.version.trim(), url: j.url, sha512: j.sha512.toLowerCase(), manifestUrl: url };
}

async function downloadWithResume(url, dest, expectSha512) {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const tagFile = dest + ".meta";
  let have = 0;
  try {
    const meta = JSON.parse(fs.readFileSync(tagFile, "utf8"));
    if (meta.sha512 === expectSha512 && meta.url === url && fs.existsSync(dest)) {
      have = fs.statSync(dest).size;
    } else {
      fs.rmSync(dest, { force: true });
    }
  } catch {
    fs.rmSync(dest, { force: true });
  }
  fs.writeFileSync(tagFile, JSON.stringify({ url, sha512: expectSha512 }));
  const headers = have > 0 ? { Range: `bytes=${have}-` } : {};
  // Resettable stall timeout (45s without receiving data) instead of short total timeout on 67MB+ packages
  const ac = new AbortController();
  let stallTimer = setTimeout(() => ac.abort(new Error("download stalled")), 45000);
  const bumpStall = () => { clearTimeout(stallTimer); stallTimer = setTimeout(() => ac.abort(new Error("download stalled")), 45000); };
  let r;
  try {
    r = await fetch(url, { headers, redirect: "follow", signal: ac.signal });
    bumpStall();
    if (r.status === 416) {
      // Already complete or mismatch
    } else if (!r.ok && r.status !== 206) {
      throw new Error(`HTTP ${r.status} downloading ${url}`);
    } else {
      const append = r.status === 206 && have > 0;
      const lenHdr = Number(r.headers.get("content-length") || 0);
      const total = append ? have + lenHdr : lenHdr;
      if (!append) have = 0;
      const flags = append ? "a" : "w";
      const ws = fs.createWriteStream(dest, { flags });
      let done = have;
      let lastEmit = 0;
      for await (const chunk of r.body) {
        bumpStall();
        await new Promise((res, rej) => ws.write(chunk, (e) => (e ? rej(e) : res())));
        done += chunk.length;
        const now = Date.now();
        if (total > 0 && now - lastEmit >= 200) {
          lastEmit = now;
          console.log(`@progress ${done} ${total}`);
        }
      }
      await new Promise((res, rej) => ws.end((e) => (e ? rej(e) : res())));
      if (total > 0) console.log(`@progress ${done} ${total}`);
    }
  } finally {
    clearTimeout(stallTimer);
  }
}

function swapCurrentSymlink(ver) {
  fs.mkdirSync(VERSIONS, { recursive: true });
  const target = process.platform === "win32" ? path.join(VERSIONS, ver) : path.join("versions", ver);
  const tmp = `${CURRENT}.tmp.${process.pid}.${Date.now()}`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(target, tmp, process.platform === "win32" ? "junction" : undefined);
  if (process.platform === "win32") fs.rmSync(CURRENT, { recursive: true, force: true });
  fs.renameSync(tmp, CURRENT);
}

function pruneOldVersions(keepVer) {
  try {
    const entries = fs.readdirSync(VERSIONS, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".tmp-"))
      .map((e) => ({ name: e.name, mtime: fs.statSync(path.join(VERSIONS, e.name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    let kept = 0;
    for (const e of entries) {
      if (e.name === keepVer) { kept++; continue; }
      if (kept < 2) { kept++; continue; } // Keep current + 1 previous
      fs.rmSync(path.join(VERSIONS, e.name), { recursive: true, force: true });
    }
  } catch {}
}

async function recheck() {
  if (!fs.existsSync(path.join(CURRENT, BIN_NAME))) return 0;
  const realDir = fs.realpathSync(CURRENT);
  const bin = path.join(realDir, BIN_NAME);
  const plat = detectPlatform();
  const sealPath = path.join(realDir, ".seal.json");
  let seal = null;
  try { seal = JSON.parse(fs.readFileSync(sealPath, "utf8")); } catch {}
  if (!seal || !seal.binSha256 || !seal.tarSha512) {
    fs.writeFileSync(path.join(realDir, ".mismatch"), "missing .seal.json\n");
    return 1;
  }
  const gotBin = shaFileSync("sha256", bin);
  if (gotBin !== seal.binSha256) {
    fs.writeFileSync(path.join(realDir, ".mismatch"), `bin sha256 mismatch: ${gotBin}\n`);
    return 1;
  }
  try {
    const m = await fetchManifest(plat);
    if (m.version === path.basename(realDir) && m.sha512 !== seal.tarSha512) {
      fs.writeFileSync(path.join(realDir, ".mismatch"), `manifest sha512 mismatch\n`);
      return 1;
    }
  } catch {}
  try { fs.rmSync(path.join(realDir, ".mismatch"), { force: true }); } catch {}
  return 0;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--recheck")) {
    process.exitCode = await recheck();
    return;
  }
  const wantArg = (args[0] || "").trim();
  const plat = detectPlatform();
  console.log(`Fetching Antigravity manifest (${plat})...`);
  const man = await fetchManifest(plat);
  const want = (!wantArg || wantArg === "stable" || wantArg === "latest") ? man.version : wantArg;

  const existingDir = path.join(VERSIONS, want);
  const existingBin = path.join(existingDir, BIN_NAME);
  const existingSeal = path.join(existingDir, ".seal.json");
  if (fs.existsSync(existingBin) && fs.existsSync(existingSeal)) {
    try {
      const s = JSON.parse(fs.readFileSync(existingSeal, "utf8"));
      if (s.binSha256 && shaFileSync("sha256", existingBin) === s.binSha256 &&
          (want !== man.version || s.tarSha512 === man.sha512)) {
        const chk = execAgyVersion(existingBin);
        if (chk.ok) {
          fs.rmSync(path.join(existingDir, ".mismatch"), { force: true });
          swapCurrentSymlink(want);
          console.log(`✓ Antigravity ${want} already installed`);
          return;
        }
      }
    } catch {}
  }

  if (want !== man.version) {
    throw new Error(`Requested version ${want} is not in current Antigravity manifest (${man.version})`);
  }

  fs.mkdirSync(VERSIONS, { recursive: true });
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const part = path.join(TMP_ROOT, `agy-${man.version}-${plat}.tar.gz.part`);
  console.log(`Downloading Antigravity ${man.version}...`);
  await downloadWithResume(man.url, part, man.sha512);

  console.log(`Verifying SHA-512...`);
  const gotSha512 = await shaFile("sha512", part);
  if (gotSha512 !== man.sha512) {
    fs.rmSync(part, { force: true });
    fs.rmSync(part + ".meta", { force: true });
    throw new Error(`SHA-512 mismatch (expected ${man.sha512.slice(0, 16)}…, got ${gotSha512.slice(0, 16)}…)`);
  }

  console.log(`Extracting Antigravity ${man.version}...`);
  const tmpVer = path.join(VERSIONS, `.tmp-${man.version}-${process.pid}-${Date.now()}`);
  fs.rmSync(tmpVer, { recursive: true, force: true });
  const tmpBin = path.join(tmpVer, BIN_NAME);
  try {
    if (/\.exe(?:$|\?)/i.test(man.url)) {
      await fs.promises.mkdir(tmpVer, { recursive: true });
      await fs.promises.copyFile(part, tmpBin);
    } else {
      await extractAntigravityTarGz(part, tmpBin);
    }
    fs.chmodSync(tmpBin, 0o755);
    const vCheck = execAgyVersion(tmpBin);
    if (!vCheck.ok) {
      throw new Error(`agy --version failed (status=${vCheck.status}): ${vCheck.out || vCheck.err?.message || "unknown"}`);
    }
    const binSha256 = await shaFile("sha256", tmpBin);
    const binSize = fs.statSync(tmpBin).size;
    fs.writeFileSync(path.join(tmpVer, ".version"), man.version + "\n");
    fs.writeFileSync(path.join(tmpVer, ".sha512"), man.sha512 + "\n");
    fs.writeFileSync(path.join(tmpVer, ".seal.json"), JSON.stringify({
      version: man.version,
      platform: plat,
      tarSha512: man.sha512,
      binSha256,
      binBytes: binSize,
      url: man.url,
      at: new Date().toISOString(),
    }, null, 2) + "\n");

    const finalDir = path.join(VERSIONS, man.version);
    const bakDir = `${finalDir}.old.${process.pid}`;
    fs.rmSync(bakDir, { recursive: true, force: true });
    if (fs.existsSync(finalDir)) fs.renameSync(finalDir, bakDir);
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmpVer, finalDir); break; }
      catch (re) {
        if ((re.code === "EPERM" || re.code === "EBUSY") && i < 6) {
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        throw re;
      }
    }
    fs.rmSync(bakDir, { recursive: true, force: true });
    swapCurrentSymlink(man.version);
    fs.rmSync(part, { force: true });
    fs.rmSync(part + ".meta", { force: true });
    if (FILES_DIR) fs.rmSync(path.join(FILES_DIR, ".agy-uninstalled"), { force: true });
    pruneOldVersions(man.version);
    console.log(`✓ Antigravity ${man.version} installed`);
  } catch (e) {
    fs.rmSync(tmpVer, { recursive: true, force: true });
    throw e;
  }
}

main().catch((e) => {
  console.error("install-agy:", e?.stack || e?.message || String(e));
  process.exit(1);
});
