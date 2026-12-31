#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────
//  hotpatch.mjs —— 构建、Ed25519 签名并（可选）发布网关与界面层热更新包
//
//  产物（默认输出到 dist/）：
//    · cccodroid-hotpatch.tar.gz       包含完整的 app/（含 TAG、FILES）与可选的 whatsnew/v<版本>.{zh,en}.md
//    · cccodroid-hotpatch.json         绑定包名、发布标签、兼容 APK versionCode 区间、递增序号 seq 与哈希
//    · cccodroid-hotpatch.json.sig     用 index-signing-ed25519.pem 签出的 Base64 Ed25519 签名（现场按内置公钥自检）
//
//  用法：
//    node scripts/hotpatch.mjs <版本，如 0.8.7.1> [--min-apk 158] [--max-apk 158] [--seq 1] [--since v0.8.7]
//    node scripts/hotpatch.mjs <版本> --min-apk 158 --publish
//
//  防误发门禁：
//    若相对基座标签（--since，或自动按 --min-apk 匹配到的最新 v* 标签）改动了 Java 宿主、原生 C/.so、
//    AndroidManifest.xml、android/res 或仅供 Java AssetManager 读取的只读资源（如 java-*.json、devkit-pin.json），
//    热更新无法覆盖这些层，脚本默认直接中止并提示改走整包 ship.mjs（确属与热更无关的宿主提交可显式传 --allow-native-diff）。
// ─────────────────────────────────────────────────────────────────────
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const INDEX_PUBKEY_B64 = "4u1V3UuRVZgXwqXXQaQIBaefPf2PCGqKqvsna9Pgzzs=";
const REPO = "greyoak111/cccodroid";
const SITE = "https://cccodroid.net";
const VER_RE = /^\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.+-]+)?$/;
const EXEC_DIRS = new Set(["scripts", "bin", "pre", "lib"]);

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const sha256File = (f) => sha256(fs.readFileSync(f));

function spkiFromRawEd25519(pubB64) {
  const raw = Buffer.from(pubB64.trim(), "base64");
  if (raw.length !== 32) throw new Error(`无效的 Ed25519 公钥长度：${raw.length}`);
  return crypto.createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]),
    format: "der",
    type: "spki",
  });
}

/** 判断相对基座是否存在热更无法送达的宿主 / 原生 / APK 只读资产改动 */
export function classifyUnpatchablePaths(paths) {
  const blocked = [];
  for (const raw of paths) {
    const p = String(raw || "").trim().replace(/\\/g, "/");
    if (!p) continue;
    if (
      p.startsWith("android/java/") ||
      p.startsWith("android/res/") ||
      p.startsWith("android/prebuilt/") ||
      p === "android/AndroidManifest.xml" ||
      (p.startsWith("android/native/") && p !== "android/native/execpath.cjs") ||
      p.startsWith("android/assets/i18n/") ||
      p === "android/assets/devkit-pin.json" ||
      p === "android/assets/devkit-sources.txt" ||
      p === "android/assets/devkit-modules.json" ||
      p === "android/assets/gwpin.json" ||
      p.startsWith("third_party/shizuku/") && !p.endsWith("LICENSE")
    ) {
      blocked.push(p);
    }
  }
  return blocked;
}

export function cmpVer(a, b) {
  const [ab, ...ap] = String(a).split("-");
  const [bb, ...bp] = String(b).split("-");
  const x = ab.split(".").map(Number);
  const y = bb.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  const pa = ap.join("-");
  const pb = bp.join("-");
  if (!pa || !pb) return pa ? -1 : pb ? 1 : 0;
  const seg = (s) => s.match(/\d+|\D+/g) || [];
  const sa = seg(pa);
  const sb = seg(pb);
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const u = sa[i];
    const v = sb[i];
    if (u === undefined || v === undefined) return u === undefined ? -1 : 1;
    const nu = /^\d/.test(u);
    const nv = /^\d/.test(v);
    const d = nu && nv ? +u - +v : u < v ? -1 : u > v ? 1 : 0;
    if (d) return d;
  }
  return 0;
}

function copyFlatRegular(srcDir, dstDir, filter = () => true) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name.startsWith(".") || !filter(e.name)) continue;
    const sp = path.join(srcDir, e.name);
    const st = fs.lstatSync(sp);
    if (st.isSymbolicLink()) throw new Error(`拒绝打包软链接：${sp}`);
    if (st.isFile()) fs.copyFileSync(sp, path.join(dstDir, e.name));
  }
}

function copyTreeRegular(srcDir, dstDir, filter = () => true) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name.startsWith(".") || !filter(e.name)) continue;
    const sp = path.join(srcDir, e.name);
    const dp = path.join(dstDir, e.name);
    const st = fs.lstatSync(sp);
    if (st.isSymbolicLink()) throw new Error(`拒绝打包软链接：${sp}`);
    if (st.isDirectory()) copyTreeRegular(sp, dp, filter);
    else if (st.isFile()) fs.copyFileSync(sp, dp);
  }
}

/** 按 scripts/build.sh 完全一致的规则组装 app/ 目录并生成 TAG 与 FILES */
export function stageHotpatchTree({ root = ROOT, stageDir, version, target = "cc.codroid", skipAppjsBuild = false }) {
  if (!skipAppjsBuild) {
    const r = spawnSync(process.execPath, [path.join(root, "scripts/appjs.mjs")], { cwd: root, stdio: "inherit" });
    if (r.status !== 0) throw new Error(`appjs.mjs 拼接/语法检查失败（退出码 ${r.status}）`);
  }
  const srcGw = path.join(root, "gateway");
  const srcAnd = path.join(root, "android");
  const appDir = path.join(stageDir, "app");
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(appDir, { recursive: true });

  fs.copyFileSync(path.join(srcGw, "server.mjs"), path.join(appDir, "server.mjs"));
  fs.copyFileSync(path.join(srcGw, "boot.mjs"), path.join(appDir, "boot.mjs"));
  copyFlatRegular(path.join(srcGw, "gw"), path.join(appDir, "gw"), (n) => n.endsWith(".mjs"));
  copyFlatRegular(path.join(srcGw, "archive"), path.join(appDir, "archive"));
  copyFlatRegular(path.join(srcGw, "guard"), path.join(appDir, "guard"));
  copyTreeRegular(path.join(srcGw, "web"), path.join(appDir, "web"), (n) => !n.includes(".bak"));
  copyFlatRegular(path.join(srcAnd, "assets/scripts"), path.join(appDir, "scripts"));
  copyFlatRegular(path.join(srcAnd, "assets/bin"), path.join(appDir, "bin"));
  fs.copyFileSync(path.join(root, "devkit/pgp.mjs"), path.join(appDir, "bin/pgp.mjs"));
  copyFlatRegular(path.join(srcAnd, "assets/pre"), path.join(appDir, "pre"));
  fs.mkdirSync(path.join(appDir, "lib"), { recursive: true });
  fs.copyFileSync(path.join(srcAnd, "native/execpath.cjs"), path.join(appDir, "lib/execpath.cjs"));
  fs.copyFileSync(path.join(srcAnd, "assets/TOOLS.md"), path.join(appDir, "TOOLS.md"));

  const licDir = path.join(appDir, "licenses");
  fs.mkdirSync(licDir, { recursive: true });
  fs.copyFileSync(path.join(root, "NOTICE"), path.join(licDir, "NOTICE"));
  fs.copyFileSync(path.join(root, "LICENSE"), path.join(licDir, "LICENSE"));
  fs.copyFileSync(path.join(root, "third_party/shizuku/LICENSE"), path.join(licDir, "Shizuku-API-LICENSE"));
  fs.copyFileSync(path.join(root, "third_party/glibc/COPYING.LIB"), path.join(licDir, "glibc-COPYING.LIB"));
  fs.copyFileSync(path.join(root, "third_party/glibc/README.md"), path.join(licDir, "glibc-README.md"));
  for (const f of ["License.txt", "copying.txt", "unRarLicense.txt", "README.md"]) {
    fs.copyFileSync(path.join(root, "third_party/7zip", f), path.join(licDir, "7zip-" + f));
  }

  // 发行版封口硬检查：cc.codroid 目标绝不允许把 SEALED=false 打进热更新包
  const edPath = path.join(appDir, "gw/edition.mjs");
  const edSrc = fs.readFileSync(edPath, "utf8");
  if (target === "cc.codroid" && /^let SEALED = false;/m.test(edSrc)) {
    throw new Error("正式版（cc.codroid）热更新包严禁包含未封口的 gw/edition.mjs（SEALED = false）");
  }

  // 收集全部常规文件计算确定性 TAG 与 FILES
  const entries = [];
  const walk = (relDir) => {
    const absDir = relDir ? path.join(appDir, relDir) : appDir;
    for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      const full = path.join(appDir, rel);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) throw new Error(`暂存目录出现非法软链：${rel}`);
      if (st.isDirectory()) walk(rel);
      else if (st.isFile() && rel !== "FILES" && rel !== "TAG") {
        entries.push({ rel, sha: sha256(fs.readFileSync(full)) });
      }
    }
  };
  walk("");
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const tagInput = entries.map((x) => `${x.sha}  ${x.rel}\n`).join("") + `version:${version}\n`;
  const tag = sha256(Buffer.from(tagInput, "utf8")).slice(0, 12);
  fs.writeFileSync(path.join(appDir, "TAG"), tag + "\n");
  entries.push({ rel: "TAG", sha: sha256(Buffer.from(tag + "\n", "utf8")) });
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const filesText = entries.map((x) => `${x.sha} ${x.rel}`).join("\n") + "\n";
  const filesBuf = Buffer.from(filesText, "utf8");
  fs.writeFileSync(path.join(appDir, "FILES"), filesBuf);
  const filesSha256 = sha256(filesBuf);

  // 可选附带本版及近期 whatsnew 说明（供热更后首次打开弹出更新说明）
  const wnSrc = path.join(srcAnd, "assets/whatsnew");
  const wnDst = path.join(stageDir, "whatsnew");
  const wnFiles = [];
  if (fs.existsSync(wnSrc)) {
    for (const lang of ["zh", "en"]) {
      const name = `v${version}.${lang}.md`;
      const fp = path.join(wnSrc, name);
      if (fs.existsSync(fp) && fs.lstatSync(fp).isFile() && fs.statSync(fp).size > 0) {
        fs.mkdirSync(wnDst, { recursive: true });
        fs.copyFileSync(fp, path.join(wnDst, name));
        wnFiles.push(name);
      }
    }
  }

  return { appDir, tag, filesSha256, fileCount: entries.length, wnFiles };
}

function writeOctal(buf, offset, length, val) {
  const s = Math.max(0, Math.floor(val)).toString(8).padStart(length - 1, "0");
  if (s.length > length - 1) throw new Error(`tar 八进制字段溢出：${val}`);
  buf.write(s, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function makeTarHeader(relPath, size, mode, typeflag, mtime = 1700000000) {
  const blocks = [];
  const pathBytes = Buffer.from(relPath, "utf8");
  let shortName = relPath;
  let prefix = "";
  if (pathBytes.length > 100) {
    // 尝试 USTAR prefix/name 切分；仍放不下或含多字节边界则发 GNU 'L' 长文件名记录（Installer.untar 原生支持）
    let splitDone = false;
    if (/^[\x20-\x7e]+$/.test(relPath) && relPath.length <= 255) {
      const slash = relPath.lastIndexOf("/", 155);
      if (slash > 0 && slash <= 155 && relPath.length - slash - 1 <= 100) {
        prefix = relPath.slice(0, slash);
        shortName = relPath.slice(slash + 1);
        splitDone = true;
      }
    }
    if (!splitDone) {
      const longBody = Buffer.concat([pathBytes, Buffer.from([0])]);
      const lh = makeTarHeader("././@LongLink", longBody.length, 0o644, "L", mtime);
      blocks.push(...lh, longBody);
      const rem = longBody.length % 512;
      if (rem) blocks.push(Buffer.alloc(512 - rem));
      shortName = pathBytes.subarray(0, 99).toString("utf8");
      prefix = "";
    }
  }
  const h = Buffer.alloc(512);
  h.write(shortName, 0, Math.min(100, Buffer.byteLength(shortName)), "utf8");
  writeOctal(h, 100, 8, mode);
  writeOctal(h, 108, 8, 0);
  writeOctal(h, 116, 8, 0);
  writeOctal(h, 124, 12, size);
  writeOctal(h, 136, 12, mtime);
  h.fill(0x20, 148, 156); // chksum 占位空格
  h[156] = typeflag.charCodeAt(0);
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  if (prefix) h.write(prefix, 345, Math.min(155, Buffer.byteLength(prefix)), "utf8");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  const chk = sum.toString(8).padStart(6, "0");
  h.write(chk, 148, 6, "ascii");
  h[154] = 0;
  h[155] = 0x20;
  blocks.push(h);
  return blocks;
}

/** 纯 Node 生成确定性 .tar.gz（固定 mtime/uid/gid、无宿主机扩展属性污染） */
export function packDeterministicTarGz(stageDir, outGzFile) {
  const items = [];
  const walk = (relDir) => {
    const absDir = relDir ? path.join(stageDir, relDir) : stageDir;
    const names = fs.readdirSync(absDir).filter((n) => !n.startsWith(".")).sort();
    for (const name of names) {
      const rel = relDir ? `${relDir}/${name}` : name;
      const full = path.join(stageDir, rel);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) throw new Error(`拒绝将软链接打入热更新归档：${rel}`);
      if (st.isDirectory()) {
        items.push({ rel: rel + "/", dir: true, full });
        walk(rel);
      } else if (st.isFile()) {
        const topSub = rel.startsWith("app/") ? rel.slice(4).split("/")[0] : "";
        const exec = EXEC_DIRS.has(topSub);
        items.push({ rel, dir: false, full, mode: exec ? 0o755 : 0o644 });
      }
    }
  };
  walk("");

  const chunks = [];
  for (const it of items) {
    if (it.dir) {
      chunks.push(...makeTarHeader(it.rel, 0, 0o755, "5"));
    } else {
      const body = fs.readFileSync(it.full);
      chunks.push(...makeTarHeader(it.rel, body.length, it.mode, "0"));
      chunks.push(body);
      const rem = body.length % 512;
      if (rem) chunks.push(Buffer.alloc(512 - rem));
    }
  }
  chunks.push(Buffer.alloc(1024)); // 标准双零块结尾
  const tarBuf = Buffer.concat(chunks);
  const gzBuf = zlib.gzipSync(tarBuf, { level: 9 });
  fs.mkdirSync(path.dirname(outGzFile), { recursive: true });
  fs.writeFileSync(outGzFile, gzBuf);
  return { bytes: gzBuf.length, sha256: sha256(gzBuf) };
}

export function buildAndSignHotpatch({
  root = ROOT,
  version,
  minApkCode,
  maxApkCode = minApkCode,
  seq,
  target = "cc.codroid",
  releaseTag = `hotpatch-v${version}`,
  signingPem,
  expectedPubB64 = INDEX_PUBKEY_B64,
  outDir = path.join(root, "dist"),
  skipAppjsBuild = false,
}) {
  if (!VER_RE.test(version || "")) throw new Error(`热更新版本号不合法：${version}`);
  if (!Number.isInteger(minApkCode) || minApkCode <= 0) throw new Error(`minApkCode 无效：${minApkCode}`);
  if (!Number.isInteger(maxApkCode) || maxApkCode < minApkCode) throw new Error(`maxApkCode 无效：${maxApkCode}`);
  if (!Number.isInteger(seq) || seq <= 0) throw new Error(`seq 无效：${seq}`);
  if (releaseTag !== `hotpatch-v${version}` && releaseTag !== `v${version}`) {
    throw new Error(`releaseTag（${releaseTag}）必须为 hotpatch-v${version} 或 v${version}`);
  }
  if (!signingPem) throw new Error("缺少 Ed25519 签名私钥（INDEX_SIGNING_KEY / INDEX_SIGNING_KEY_FILE / $BLDTOOLS/index-signing-ed25519.pem）");

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "cccodroid-hotpatch-"));
  try {
    const stageDir = path.join(tmpBase, "stage");
    const staged = stageHotpatchTree({ root, stageDir, version, target, skipAppjsBuild });
    fs.mkdirSync(outDir, { recursive: true });
    const archivePath = path.join(outDir, "cccodroid-hotpatch.tar.gz");
    const metaPath = path.join(outDir, "cccodroid-hotpatch.json");
    const sigPath = path.join(outDir, "cccodroid-hotpatch.json.sig");

    const arch = packDeterministicTarGz(stageDir, archivePath);
    const meta = {
      kind: "cccodroid-hotpatch",
      schema: 1,
      target,
      release: releaseTag,
      version,
      seq,
      minApkCode,
      maxApkCode,
      tag: staged.tag,
      filesSha256: staged.filesSha256,
      archive: {
        file: "cccodroid-hotpatch.tar.gz",
        bytes: arch.bytes,
        sha256: arch.sha256,
      },
    };
    const metaBytes = Buffer.from(JSON.stringify(meta, null, 2) + "\n", "utf8");
    const privKey = crypto.createPrivateKey(signingPem);
    const sigBuf = crypto.sign(null, metaBytes, privKey);
    const pubKey = spkiFromRawEd25519(expectedPubB64);
    if (!crypto.verify(null, metaBytes, pubKey, sigBuf)) {
      throw new Error("签出的 Ed25519 签名与目标公钥自检不匹配（请检查签名私钥是否正确）");
    }
    const sigB64 = sigBuf.toString("base64");
    fs.writeFileSync(metaPath, metaBytes);
    fs.writeFileSync(sigPath, sigB64 + "\n");
    return { meta, sigB64, archivePath, metaPath, sigPath, fileCount: staged.fileCount, wnFiles: staged.wnFiles };
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

// ── CLI 入口 ──
function readManifestInfo(root, gitRef = null) {
  const xml = gitRef
    ? execFileSync("git", ["-c", "safe.directory=*", "-C", root, "show", `${gitRef}:android/AndroidManifest.xml`], { encoding: "utf8" })
    : fs.readFileSync(path.join(root, "android/AndroidManifest.xml"), "utf8");
  return {
    code: +(xml.match(/android:versionCode="(\d+)"/) || [])[1],
    name: (xml.match(/android:versionName="([^"]*)"/) || [])[1] || "",
  };
}

function gitRefExists(root, ref) {
  try {
    execFileSync("git", ["-c", "safe.directory=*", "-C", root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function findTagByVersionCode(root, code) {
  try {
    const tags = execFileSync("git", ["-c", "safe.directory=*", "-C", root, "tag", "-l", "v*"], { encoding: "utf8" })
      .split("\n").map((s) => s.trim()).filter((t) => /^v\d+\.\d+\.\d+/.test(t));
    let best = null;
    for (const t of tags) {
      try {
        const info = readManifestInfo(root, t);
        if (info.code === code && (!best || cmpVer(t.slice(1), best.slice(1)) > 0)) best = t;
      } catch {}
    }
    if (best) return best;
    // release.sh 通过 GitHub API 建 Release 标签时本机可能尚未 fetch --tags：回退检索对应的发版提交
    const revs = execFileSync("git", ["-c", "safe.directory=*", "-C", root, "log", "-n", "60", "--format=%H"], { encoding: "utf8" })
      .split("\n").map((s) => s.trim()).filter(Boolean);
    let oldestMatch = null;
    for (const sha of revs) {
      try {
        const info = readManifestInfo(root, sha);
        if (info.code === code) oldestMatch = sha;
        else if (oldestMatch) break;
      } catch {
        if (oldestMatch) break;
      }
    }
    return oldestMatch;
  } catch {
    return null;
  }
}

function resolveSigningPem() {
  if (process.env.INDEX_SIGNING_KEY) return process.env.INDEX_SIGNING_KEY;
  if (process.env.INDEX_SIGNING_KEY_FILE) return fs.readFileSync(process.env.INDEX_SIGNING_KEY_FILE, "utf8");
  const oldBld = "/data/user/0/li.dsh.claudecli/files/bldtools";
  const bld = fs.existsSync(oldBld) ? oldBld : (process.env.BLDTOOLS || path.join(process.env.HOME || "", ".bldtools"));
  const p = path.join(bld, "index-signing-ed25519.pem");
  if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
  return null;
}

function resolveGithubToken() {
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) return (process.env.GH_TOKEN || process.env.GITHUB_TOKEN).trim();
  const oldBld = "/data/user/0/li.dsh.claudecli/files/bldtools";
  const bld = fs.existsSync(oldBld) ? oldBld : (process.env.BLDTOOLS || path.join(process.env.HOME || "", ".bldtools"));
  const p = process.env.TOKEN || path.join(bld, "gh-token-cccodroid");
  if (fs.existsSync(p)) return fs.readFileSync(p, "utf8").trim();
  return "";
}

async function publishHotpatchRelease({ root, res, sinceTag, baseVerName }) {
  const git = (...a) => execFileSync("git", ["-c", "safe.directory=*", "-C", root, ...a], { encoding: "utf8" }).trim();
  const run = (cmd, args, o = {}) => {
    const r = spawnSync(cmd, args, { stdio: "inherit", ...o });
    if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(" ")} 退出码 ${r.status}`);
  };
  if (git("status", "--porcelain")) throw new Error("工作区存在未提交改动，发布热更新前请先干净提交");
  const br = git("rev-parse", "--abbrev-ref", "HEAD");
  if (br !== "main") throw new Error(`当前分支为 ${br}，正式发布须在 main 分支`);

  // 全套质量门禁
  run(process.execPath, [path.join(root, "scripts/gw-lint.mjs")], { cwd: root });
  run(process.execPath, [path.join(root, "scripts/contrast.mjs")], { cwd: root });
  run(process.execPath, [path.join(root, "i18n/scan.mjs"), "--all"], { cwd: root });
  run("sh", [path.join(root, "scripts/java-tests.sh")], { cwd: root });

  const token = resolveGithubToken();
  if (!token) throw new Error("缺少 GitHub 发布令牌（GH_TOKEN / TOKEN / $BLDTOOLS/gh-token-cccodroid）");

  run("git", ["-c", "safe.directory=*", "-C", root, "push", "origin", "main"]);
  const commit = git("rev-parse", "HEAD");
  const { meta } = res;
  const tag = meta.release;
  const wnDir = path.join(root, "android/assets/whatsnew");
  const zhNote = fs.existsSync(path.join(wnDir, `v${meta.version}.zh.md`))
    ? fs.readFileSync(path.join(wnDir, `v${meta.version}.zh.md`), "utf8").trim() + "\n\n"
    : "";
  const enNote = fs.existsSync(path.join(wnDir, `v${meta.version}.en.md`))
    ? fs.readFileSync(path.join(wnDir, `v${meta.version}.en.md`), "utf8").trim() + "\n\n"
    : "";

  const body = "**简体中文** · [English](#english)\n\n" + zhNote + [
    "### 应用方式",
    `本版为针对基座 APK \`${sinceTag || "v" + baseVerName}\`（versionCode \`${meta.minApkCode}..${meta.maxApkCode}\`）的 Ed25519 签名热更新包（无需重装 APK，无需 Shizuku，应用在空闲时自动校验并切换生效；也可在「设置 → 更新」中点击应用）。旧版本客户端会按兼容规则先升级至对应基座 APK。`,
    "",
    "### 校验",
    `- \`cccodroid-hotpatch.tar.gz\` sha256：\`${meta.archive.sha256}\`（${(meta.archive.bytes / 1048576).toFixed(2)} MB）`,
    `- \`FILES\` sha256：\`${meta.filesSha256}\`（TAG \`${meta.tag}\`，序号 \`seq=${meta.seq}\`）`,
    `- 源码提交：${commit}`,
  ].join("\n") + "\n\n---\n\n## English\n\n" + enNote + [
    "### How it applies",
    `This is an Ed25519-signed gateway & UI hot update for base APK \`${sinceTag || "v" + baseVerName}\` (versionCode \`${meta.minApkCode}..${meta.maxApkCode}\`). Compatible clients verify and apply it automatically when idle without reinstalling the APK or requiring Shizuku (or tap Update in Settings → Updates).`,
    "",
    "### Verification",
    `- \`cccodroid-hotpatch.tar.gz\` sha256: \`${meta.archive.sha256}\` (${(meta.archive.bytes / 1048576).toFixed(2)} MB)`,
    `- \`FILES\` sha256: \`${meta.filesSha256}\` (TAG \`${meta.tag}\`, \`seq=${meta.seq}\`)`,
    `- Source commit: ${commit}`,
  ].join("\n");

  const auth = {
    authorization: "Bearer " + token,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  const api = async (method, url, reqBody, extra = {}) => {
    const r = await fetch(url, { method, headers: { ...auth, ...extra }, body: reqBody });
    const t = await r.text();
    if (!r.ok) throw new Error(`${method} ${url} → HTTP ${r.status}: ${t.slice(0, 300)}`);
    return t ? JSON.parse(t) : {};
  };

  let rel = null;
  try { rel = await api("GET", `https://api.github.com/repos/${REPO}/releases/tags/${tag}`); } catch {}
  if (rel) {
    const ref = await api("GET", `https://api.github.com/repos/${REPO}/git/ref/tags/${tag}`);
    let tagCommit = ref.object.sha;
    if (ref.object.type === "tag") tagCommit = (await api("GET", ref.object.url)).object.sha;
    if (tagCommit !== commit) {
      throw new Error(`${tag} 已指向 ${tagCommit.slice(0, 12)}，与当前提交 ${commit.slice(0, 12)} 不同，请提升热更版本号`);
    }
    rel.patchBody = true;
  } else {
    rel = await api("POST", `https://api.github.com/repos/${REPO}/releases`, JSON.stringify({
      tag_name: tag,
      target_commitish: commit,
      name: `cccodroid ${tag}`,
      body,
      prerelease: meta.version.includes("-"),
    }));
  }

  const uploads = [
    ["cccodroid-hotpatch.tar.gz", res.archivePath, "application/gzip"],
    ["cccodroid-hotpatch.json", res.metaPath, "application/json"],
    ["cccodroid-hotpatch.json.sig", res.sigPath, "text/plain; charset=utf-8"],
  ];
  for (const [name, filePath, ctype] of uploads) {
    for (const a of rel.assets || []) if (a.name === name) await api("DELETE", a.url);
    const upUrl = rel.upload_url.replace(/\{.*\}$/, "") + "?name=" + encodeURIComponent(name);
    const asset = await api("POST", upUrl, fs.readFileSync(filePath), { "content-type": ctype });
    // 回下对账，确保远端落盘字节与本地签名产物 100% 一致
    const checkResp = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(60000) });
    if (!checkResp.ok) throw new Error(`回下校验失败 ${name} → HTTP ${checkResp.status}`);
    const gotSha = sha256(Buffer.from(await checkResp.arrayBuffer()));
    const wantSha = sha256File(filePath);
    if (gotSha !== wantSha) throw new Error(`远端 ${name} sha256 不匹配：${gotSha} ≠ ${wantSha}`);
    console.log(`  ✓ ${name} (${asset.size} B, sha256 对账通过)`);
  }
  if (rel.patchBody) await api("PATCH", rel.url, JSON.stringify({ body }));

  // 触发官网镜像同步与 Cloudflare 缓存刷新（若当前环境配有 VPS 密钥与 cf 工具）
  const vpsKeyDir = path.join(process.env.HOME || "", ".ssh/vps-keys/167.160.161.115-root");
  if (fs.existsSync(path.join(vpsKeyDir, "id_ed25519"))) {
    run("ssh", [
      "-F", "/dev/null", "-i", path.join(vpsKeyDir, "id_ed25519"), "-o", "IdentitiesOnly=yes",
      "-o", `UserKnownHostsFile=${path.join(vpsKeyDir, "known_hosts")}`,
      "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=15",
      "root@167.160.161.115", "systemctl start cccodroid-site.service",
    ]);
  }
  if (spawnSync("sh", ["-c", "command -v cf >/dev/null 2>&1"]).status === 0) {
    const purgeFiles = [
      "/dl/releases.json",
      `/dl/${tag}/cccodroid-hotpatch.tar.gz`,
      `/dl/${tag}/cccodroid-hotpatch.json`,
      `/dl/${tag}/cccodroid-hotpatch.json.sig`,
    ].map((p) => SITE + p);
    run("cf", ["POST", "/zones/zone:cccodroid.net/purge_cache", JSON.stringify({ files: purgeFiles })], {
      env: { ...process.env, CF_WRITE: "1" },
      stdio: ["ignore", "ignore", "inherit"],
    });
  }
  console.log(`✓ 已发布热更新 ${rel.html_url}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv.splice(i, 2)[1] : undefined; };
  const flag = (k) => { const i = argv.indexOf(k); return i >= 0 ? (argv.splice(i, 1), true) : false; };

  const minOpt = opt("--min-apk");
  const maxOpt = opt("--max-apk");
  const seqOpt = opt("--seq");
  const sinceOpt = opt("--since");
  const target = opt("--target") || "cc.codroid";
  const keyFile = opt("--key-file");
  const pubkey = opt("--pubkey") || INDEX_PUBKEY_B64;
  const outOpt = opt("--out-dir");
  const outDir = outOpt ? path.resolve(outOpt) : path.join(ROOT, "dist");
  const relTagOpt = opt("--release-tag");
  const allowNativeDiff = flag("--allow-native-diff");
  const publish = flag("--publish");
  const version = argv[0];

  if (!version || !VER_RE.test(version)) {
    console.error("用法: node scripts/hotpatch.mjs <版本，如 0.8.7.1> [--min-apk <vc>] [--max-apk <vc>] [--seq <n>] [--since <git-ref>] [--allow-native-diff] [--publish]");
    process.exit(2);
  }

  const curMani = readManifestInfo(ROOT);
  const minApkCode = minOpt ? Number(minOpt) : curMani.code;
  const maxApkCode = maxOpt ? Number(maxOpt) : minApkCode;
  if (sinceOpt && !gitRefExists(ROOT, sinceOpt)) {
    console.error(`✗ 找不到基座引用 ${sinceOpt}（若刚在远端发版，请先运行 git fetch --tags origin）`);
    process.exit(1);
  }
  const sinceTag = sinceOpt || findTagByVersionCode(ROOT, minApkCode);
  const baseInfo = sinceTag ? readManifestInfo(ROOT, sinceTag) : curMani;

  if (cmpVer(version, baseInfo.name) <= 0) {
    console.error(`✗ 热更新版本（${version}）必须高于目标基座 APK 版本（${baseInfo.name}）`);
    process.exit(1);
  }

  if (!allowNativeDiff) {
    if (!sinceTag) {
      console.error(`✗ 找不到 versionCode=${minApkCode} 对应的基座标签或发版提交，无法核验宿主/原生差异（请核对 --min-apk 或显式指定 --since <git-ref>）`);
      process.exit(1);
    }
    const committed = execFileSync("git", ["-c", "safe.directory=*", "-C", ROOT, "diff", "--name-only", `${sinceTag}..HEAD`], { encoding: "utf8" }).split("\n");
    const working = execFileSync("git", ["-c", "safe.directory=*", "-C", ROOT, "diff", "--name-only", "HEAD"], { encoding: "utf8" }).split("\n");
    const untracked = execFileSync("git", ["-c", "safe.directory=*", "-C", ROOT, "ls-files", "--others", "--exclude-standard"], { encoding: "utf8" }).split("\n");
    const blocked = classifyUnpatchablePaths([...new Set([...committed, ...working, ...untracked])]);
    if (blocked.length) {
      console.error(`✗ 相对基座 ${sinceTag} 检测到热更新无法覆盖的宿主/原生/APK 只读资源改动：\n  - ${blocked.join("\n  - ")}\n  请改走整包发版（node scripts/ship.mjs），或确认无契约影响后显式加 --allow-native-diff`);
      process.exit(1);
    }
  }

  const seq = seqOpt ? Number(seqOpt) : Math.floor(Date.now() / 1000);
  const signingPem = keyFile ? fs.readFileSync(keyFile, "utf8") : resolveSigningPem();
  const releaseTag = relTagOpt || `hotpatch-v${version}`;

  const res = buildAndSignHotpatch({
    root: ROOT,
    version,
    minApkCode,
    maxApkCode,
    seq,
    target,
    releaseTag,
    signingPem,
    expectedPubB64: pubkey,
    outDir,
  });

  console.log(`✓ 热更新包已生成并完成 Ed25519 自验签：`);
  console.log(`  版本 / 标签 : ${res.meta.version} (${res.meta.release})  seq=${res.meta.seq}`);
  console.log(`  兼容基座    : ${target}  versionCode ${minApkCode}..${maxApkCode}${sinceTag ? ` (${sinceTag})` : ""}`);
  console.log(`  TAG / 清单  : ${res.meta.tag} · ${res.fileCount} 个文件 · FILES sha256 ${res.meta.filesSha256.slice(0, 16)}…`);
  console.log(`  归档产物    : ${res.archivePath} (${(res.meta.archive.bytes / 1048576).toFixed(2)} MB · sha256 ${res.meta.archive.sha256})`);
  console.log(`  签名清单    : ${res.metaPath} + .sig`);

  if (publish) {
    await publishHotpatchRelease({ root: ROOT, res, sinceTag, baseVerName: baseInfo.name });
  }
}
