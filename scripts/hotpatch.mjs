#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────
//  hotpatch.mjs —— 构建、Ed25519 签名并（可选）发布网关与界面层热更新包
//
//  产物（默认输出到 dist/）：
//    · cccodroid-hotpatch.tar.gz       包含完整的 app/（含 TAG、FILES）与近期 whatsnew/v*.{zh,en}.md
//    · cccodroid-hotpatch.json         绑定包名、发布标签、兼容 APK versionCode 区间、递增序号 seq 与哈希
//    · cccodroid-hotpatch.json.sig     用 index-signing-ed25519.pem 签出的 Base64 Ed25519 签名（现场按内置公钥自检）
//
//  用法：
//    node scripts/hotpatch.mjs <版本，如 0.8.7.1> [--min-apk 157] [--max-apk 157] [--seq 1] [--since v0.8.7]
//    node scripts/hotpatch.mjs <版本> --min-apk 157 --publish
//
//  防误发门禁：
//    若相对基座标签（--since，强校验 versionCode == minApk 且为 HEAD 祖先）改动了 Java 宿主、原生 C/.so、
//    AndroidManifest.xml、android/res、宿主从 APK 只读直取的引导/注入资产（gateway/boot.mjs、vendor/cc-pick.js、
//    vendor/eruda/*、java-*.json）或根级工具包绑定清单（devkit-pin.json 等），默认直接中止并提示改走整包 ship.mjs。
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

const ALLOWED_7ZIP_LICENSES = new Set([
  "third_party/7zip/License.txt",
  "third_party/7zip/copying.txt",
  "third_party/7zip/unRarLicense.txt",
  "third_party/7zip/README.md",
]);
const ALLOWED_GLIBC_LICENSES = new Set([
  "third_party/glibc/COPYING.LIB",
  "third_party/glibc/README.md",
]);

/** 判断相对基座是否存在热更无法送达的宿主 / 原生 / APK 构建输入及 AssetManager 直读资源改动 */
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
      // 仓库根级真实追踪的 APK 构建输入（build.sh 打包进只读 APK assets 与 libldlinux.so / gwpin.json）
      p === "devkit-pin.json" ||
      p === "devkit-sources.txt" ||
      p === "devkit-modules.json" ||
      p === "devkit/devkit.mjs" ||
      /^gwpin(?:-[^/]+)?\.json$/.test(p) ||
      // GatewayService.spawnGateway 永远从只读 APK assets/app/boot.mjs 直读经 node -e 注入
      p === "gateway/boot.mjs" ||
      // BrowserPane.readWeb 永远从只读 APK assets/app/web/... 直读注入外部站点，不读可写 files/app
      p === "gateway/web/vendor/cc-pick.js" ||
      p.startsWith("gateway/web/vendor/eruda/") ||
      (p.startsWith("third_party/shizuku/") && p !== "third_party/shizuku/LICENSE") ||
      (p.startsWith("third_party/7zip/") && !ALLOWED_7ZIP_LICENSES.has(p)) ||
      (p.startsWith("third_party/glibc/") && !ALLOWED_GLIBC_LICENSES.has(p))
    ) {
      blocked.push(p);
    }
  }
  return blocked;
}

// ── 与 Updater.java (cmpVer / cmpNums / cmpPre / cmpPrePart) 100% 逐分支对齐的版本比较函数 ──
function cmpDigits(a, b) {
  const p = a.replace(/^0+/, "");
  const q = b.replace(/^0+/, "");
  if (p.length !== q.length) return p.length < q.length ? -1 : 1;
  return p === q ? 0 : p < q ? -1 : 1;
}

function cmpNums(a, b) {
  const x = String(a).split(/[^0-9]+/);
  const y = String(b).split(/[^0-9]+/);
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const c = cmpDigits(i < x.length ? x[i] : "", i < y.length ? y[i] : "");
    if (c !== 0) return c;
  }
  return 0;
}

function isAsciiDigit(ch) {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function cmpPrePart(a, b) {
  let ia = 0;
  let ib = 0;
  const la = a.length;
  const lb = b.length;
  while (ia < la && ib < lb) {
    const da = isAsciiDigit(a[ia]);
    const db = isAsciiDigit(b[ib]);
    if (da && db) {
      let ja = ia;
      let jb = ib;
      while (ja < la && isAsciiDigit(a[ja])) ja++;
      while (jb < lb && isAsciiDigit(b[jb])) jb++;
      const c = cmpDigits(a.slice(ia, ja), b.slice(ib, jb));
      if (c !== 0) return c;
      ia = ja;
      ib = jb;
    } else if (da !== db) {
      return da ? -1 : 1;
    } else {
      let ja = ia;
      let jb = ib;
      while (ja < la && !isAsciiDigit(a[ja])) ja++;
      while (jb < lb && !isAsciiDigit(b[jb])) jb++;
      const sa = a.slice(ia, ja).toLowerCase();
      const sb = b.slice(ib, jb).toLowerCase();
      if (sa !== sb) return sa < sb ? -1 : 1;
      ia = ja;
      ib = jb;
    }
  }
  const ra = la - ia;
  const rb = lb - ib;
  return ra === rb ? 0 : ra < rb ? -1 : 1;
}

function cmpPre(a, b) {
  const sa = a.split("+", 1)[0];
  const sb = b.split("+", 1)[0];
  const x = sa.split(".");
  const y = sb.split(".");
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const c = cmpPrePart(x[i], y[i]);
    if (c !== 0) return c;
  }
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}

export function cmpVer(a, b) {
  const sa = String(a);
  const sb = String(b);
  const da = sa.indexOf("-");
  const db = sb.indexOf("-");
  const mainA = da < 0 ? sa : sa.slice(0, da);
  const mainB = db < 0 ? sb : sb.slice(0, db);
  const c = cmpNums(mainA, mainB);
  if (c !== 0) return c;
  const hasPreA = da >= 0;
  const hasPreB = db >= 0;
  if (hasPreA !== hasPreB) return hasPreA ? -1 : 1;
  return hasPreA ? cmpPre(sa.slice(da + 1), sb.slice(db + 1)) : 0;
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

/** 按 scripts/build.sh 对齐的规则组装 app/ 目录并生成 TAG、FILES 与近期 whatsnew */
export function stageHotpatchTree({
  root = ROOT,
  stageDir,
  version,
  baseVersion = "",
  target = "cc.codroid",
  skipAppjsBuild = false,
}) {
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

  // 正式版版本配置开关硬检查：cc.codroid 目标禁止将 SEALED=false 打进热更新包
  const edPath = path.join(appDir, "gw/edition.mjs");
  const edSrc = fs.readFileSync(edPath, "utf8");
  if (target === "cc.codroid" && /^let SEALED = false;/m.test(edSrc)) {
    throw new Error("正式版（cc.codroid）热更新包不允许包含 SEALED = false 的 gw/edition.mjs");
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
      if (st.isSymbolicLink()) throw new Error(`暂存目录出现软链接：${rel}`);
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

  // 附带基座之后到当前热更版本之间的近期 whatsnew（最多最近 5 个版本），跨多版热更升级也能完整弹出中间说明
  const wnSrc = path.join(srcAnd, "assets/whatsnew");
  const wnDst = path.join(stageDir, "whatsnew");
  const wnFiles = [];
  if (fs.existsSync(wnSrc)) {
    const wnByVer = new Map();
    for (const f of fs.readdirSync(wnSrc)) {
      const m = /^v(\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.+-]+)?)\.(zh|en)\.md$/.exec(f);
      if (!m) continue;
      const v = m[1];
      if (cmpVer(v, version) > 0) continue;
      if (baseVersion ? cmpVer(v, baseVersion) <= 0 : v !== version) continue;
      const fp = path.join(wnSrc, f);
      if (!fs.lstatSync(fp).isFile() || fs.statSync(fp).size <= 0) continue;
      if (!wnByVer.has(v)) wnByVer.set(v, []);
      wnByVer.get(v).push(f);
    }
    const pickedVers = [...wnByVer.keys()].sort((a, b) => cmpVer(b, a)).slice(0, 5);
    for (const v of pickedVers) {
      for (const f of wnByVer.get(v).sort()) {
        fs.mkdirSync(wnDst, { recursive: true });
        fs.copyFileSync(path.join(wnSrc, f), path.join(wnDst, f));
        wnFiles.push(f);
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
  h.fill(0x20, 148, 156);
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
  chunks.push(Buffer.alloc(1024));
  const tarBuf = Buffer.concat(chunks);
  const gzBuf = zlib.gzipSync(tarBuf, { level: 9 });
  fs.mkdirSync(path.dirname(outGzFile), { recursive: true });
  fs.writeFileSync(outGzFile, gzBuf);
  return { bytes: gzBuf.length, sha256: sha256(gzBuf) };
}

export function buildAndSignHotpatch({
  root = ROOT,
  version,
  baseVersion = "",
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
    const staged = stageHotpatchTree({ root, stageDir, version, baseVersion, target, skipAppjsBuild });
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

// ── 基座定位与严格兼容校验 ──
export function readManifestInfo(root, gitRef = null) {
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

function isGitAncestor(root, ancestorRef, headRef = "HEAD") {
  try {
    execFileSync("git", ["-c", "safe.directory=*", "-C", root, "merge-base", "--is-ancestor", ancestorRef, headRef], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function findBaseRefByVersionCode(root, code, headRef = "HEAD") {
  const tags = execFileSync("git", ["-c", "safe.directory=*", "-C", root, "tag", "-l", "v*"], { encoding: "utf8" })
    .split("\n").map((s) => s.trim()).filter((t) => /^v\d+\.\d+\.\d+/.test(t));
  const matchingTags = [];
  for (const t of tags) {
    try {
      const info = readManifestInfo(root, t);
      if (info.code === code && isGitAncestor(root, t, headRef)) matchingTags.push(t);
    } catch {}
  }
  if (matchingTags.length === 1) return matchingTags[0];
  if (matchingTags.length > 1) {
    // 排除预发布标签后若唯一则选正式标签，否则要求显式 --since 消除歧义
    const stable = matchingTags.filter((t) => !t.includes("-"));
    if (stable.length === 1) return stable[0];
    throw new Error(`发现多个 versionCode=${code} 的标签（${matchingTags.join(", ")}），请显式指定 --since <tag>`);
  }
  // 本机尚未 fetch 远端 GitHub Release 标签时，沿 AndroidManifest.xml 全量变更历史定位首次引入该 versionCode 的发版提交
  const revs = execFileSync("git", ["-c", "safe.directory=*", "-C", root, "log", headRef, "--format=%H", "--", "android/AndroidManifest.xml"], { encoding: "utf8" })
    .split("\n").map((s) => s.trim()).filter(Boolean);
  const introCommits = [];
  for (let i = 0; i < revs.length; i++) {
    const sha = revs[i];
    try {
      const info = readManifestInfo(root, sha);
      if (info.code !== code) continue;
      const nextOlder = revs[i + 1];
      const olderCode = nextOlder ? readManifestInfo(root, nextOlder).code : -1;
      if (olderCode !== code) introCommits.push(sha);
    } catch {}
  }
  if (introCommits.length === 1) return introCommits[0];
  if (introCommits.length > 1) {
    throw new Error(`历史中存在多处引入 versionCode=${code} 的提交，请显式指定 --since <ref>`);
  }
  return null;
}

/** 校验并解析基座引用：强制 since 属于 HEAD 祖先且 Manifest versionCode === minApkCode，maxApkCode 不超过当前工作区 */
export function resolveAndVerifyBaseRef({ root = ROOT, minApkCode, maxApkCode = minApkCode, sinceOpt = null, headRef = "HEAD" }) {
  if (!Number.isInteger(minApkCode) || minApkCode <= 0) throw new Error(`minApkCode 无效：${minApkCode}`);
  if (!Number.isInteger(maxApkCode) || maxApkCode < minApkCode) throw new Error(`maxApkCode 无效：${maxApkCode}`);
  const curMani = readManifestInfo(root, headRef === "HEAD" ? null : headRef);
  if (maxApkCode > curMani.code) {
    throw new Error(`maxApkCode（${maxApkCode}）不能高于当前 AndroidManifest.xml 的 versionCode（${curMani.code}）`);
  }
  let sinceRef = sinceOpt;
  if (sinceRef) {
    if (!gitRefExists(root, sinceRef)) {
      throw new Error(`找不到基座引用 ${sinceRef}（若刚在远端发版，请先运行 git fetch --tags origin）`);
    }
    if (!isGitAncestor(root, sinceRef, headRef)) {
      throw new Error(`基座引用 ${sinceRef} 不是当前 ${headRef} 的祖先提交`);
    }
    const sinceInfo = readManifestInfo(root, sinceRef);
    if (sinceInfo.code !== minApkCode) {
      throw new Error(`--since ${sinceRef} 的 AndroidManifest versionCode 为 ${sinceInfo.code}，与 --min-apk ${minApkCode} 不一致`);
    }
    return { sinceRef, baseInfo: sinceInfo, curMani };
  }
  sinceRef = findBaseRefByVersionCode(root, minApkCode, headRef);
  if (!sinceRef) {
    throw new Error(`找不到 versionCode=${minApkCode} 对应的基座标签或发版提交（请核对 --min-apk 或显式指定 --since <git-ref>）`);
  }
  const baseInfo = readManifestInfo(root, sinceRef);
  return { sinceRef, baseInfo, curMani };
}

export function collectDiffPathsSince(root, sinceRef) {
  const splitZ = (buf) => buf.toString("utf8").split("\0").filter(Boolean);
  const committed = splitZ(execFileSync("git", ["-c", "safe.directory=*", "-C", root, "diff", "--name-only", "--no-renames", "-z", `${sinceRef}..HEAD`]));
  const working = splitZ(execFileSync("git", ["-c", "safe.directory=*", "-C", root, "diff", "--name-only", "--no-renames", "-z", "HEAD"]));
  const untracked = splitZ(execFileSync("git", ["-c", "safe.directory=*", "-C", root, "ls-files", "--others", "--exclude-standard", "-z"]));
  return [...new Set([...committed, ...working, ...untracked])];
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

  const { meta } = res;
  const wnDir = path.join(root, "android/assets/whatsnew");
  const hasZhNote = fs.existsSync(path.join(wnDir, `v${meta.version}.zh.md`));
  const hasEnNote = fs.existsSync(path.join(wnDir, `v${meta.version}.en.md`));
  if (!meta.version.includes("-") && (hasZhNote || hasEnNote)) {
    for (const lang of ["zh", "en"]) {
      const clFile = path.join(root, `gateway/web/changelog/${lang}.json`);
      const list = JSON.parse(fs.readFileSync(clFile, "utf8"));
      if (!Array.isArray(list) || !list.some((x) => x && x.v === meta.version)) {
        throw new Error(`gateway/web/changelog/${lang}.json 尚未收录 v${meta.version}：请先运行 node scripts/changelog.mjs 提交并重新打包`);
      }
    }
  }

  // 全套质量门禁
  run(process.execPath, [path.join(root, "scripts/gw-lint.mjs")], { cwd: root });
  run(process.execPath, [path.join(root, "scripts/contrast.mjs")], { cwd: root });
  run(process.execPath, [path.join(root, "i18n/scan.mjs"), "--all"], { cwd: root });
  run("sh", [path.join(root, "scripts/java-tests.sh")], { cwd: root });

  const token = resolveGithubToken();
  if (!token) throw new Error("缺少 GitHub 发布令牌（GH_TOKEN / TOKEN / $BLDTOOLS/gh-token-cccodroid）");

  run("git", ["-c", "safe.directory=*", "-C", root, "push", "origin", "main"]);
  const commit = git("rev-parse", "HEAD");
  const tag = meta.release;
  const isNormalVerTag = tag.startsWith("v");
  const zhNote = hasZhNote ? fs.readFileSync(path.join(wnDir, `v${meta.version}.zh.md`), "utf8").trim() + "\n\n" : "";
  const enNote = hasEnNote ? fs.readFileSync(path.join(wnDir, `v${meta.version}.en.md`), "utf8").trim() + "\n\n" : "";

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
  let createdDraft = false;
  if (rel) {
    const ref = await api("GET", `https://api.github.com/repos/${REPO}/git/ref/tags/${tag}`);
    let tagCommit = ref.object.sha;
    if (ref.object.type === "tag") tagCommit = (await api("GET", ref.object.url)).object.sha;
    if (tagCommit !== commit) {
      throw new Error(`${tag} 已指向 ${tagCommit.slice(0, 12)}，与当前提交 ${commit.slice(0, 12)} 不同，请提升热更版本号`);
    }
    if (isNormalVerTag) {
      const apkAsset = (rel.assets || []).find((a) => a && a.name === "cccodroid.apk" && a.size > 0);
      if (!apkAsset) {
        throw new Error(`普通版本标签 ${tag} 上缺少完整 cccodroid.apk，拒绝追加热更资产（纯热更请使用默认 hotpatch-v${meta.version} 标签）`);
      }
    }
    // 若该 Release 已公开且已挂有热更清单，仅允许内容哈希一致的幂等补传，禁止原地覆写不同 seq/归档
    const existingMetaAsset = (rel.assets || []).find((a) => a && a.name === "cccodroid-hotpatch.json");
    if (!rel.draft && existingMetaAsset) {
      const prevResp = await fetch(existingMetaAsset.browser_download_url, { headers: auth, signal: AbortSignal.timeout(30000) });
      if (prevResp.ok) {
        const prevMeta = JSON.parse(await prevResp.text());
        if (prevMeta?.archive?.sha256 && prevMeta.archive.sha256 !== meta.archive.sha256) {
          throw new Error(`${tag} 已公开发布且归档 sha256 不同（线上 ${prevMeta.archive.sha256.slice(0, 12)} ≠ 本地 ${meta.archive.sha256.slice(0, 12)}），请提升新版本号发布`);
        }
      }
    }
  } else {
    if (isNormalVerTag) {
      throw new Error(`禁止使用普通版本标签 ${tag} 直接创建不含 APK 的纯热更 Release（旧客户端与换方案路径会报缺包）；纯热更请使用默认 hotpatch-v${meta.version}`);
    }
    // 新建纯热更 Release：先以 draft=true 草稿态上传并逐件回下对账，全部无误后再一次性公开
    rel = await api("POST", `https://api.github.com/repos/${REPO}/releases`, JSON.stringify({
      tag_name: tag,
      target_commitish: commit,
      name: `cccodroid ${tag}`,
      body,
      draft: true,
      prerelease: meta.version.includes("-"),
    }));
    createdDraft = true;
  }

  const uploads = [
    ["cccodroid-hotpatch.tar.gz", res.archivePath, "application/gzip"],
    ["cccodroid-hotpatch.json", res.metaPath, "application/json"],
    ["cccodroid-hotpatch.json.sig", res.sigPath, "text/plain; charset=utf-8"],
  ];
  for (const [name, filePath, ctype] of uploads) {
    const wantSha = sha256File(filePath);
    const existing = (rel.assets || []).find((a) => a && a.name === name);
    if (existing && existing.digest === `sha256:${wantSha}` && existing.size === fs.statSync(filePath).size) {
      console.log(`  · ${name} 已存在且摘要一致，跳过重传`);
      continue;
    }
    if (existing) await api("DELETE", existing.url);
    const upUrl = rel.upload_url.replace(/\{.*\}$/, "") + "?name=" + encodeURIComponent(name);
    const asset = await api("POST", upUrl, fs.readFileSync(filePath), { "content-type": ctype });
    const dlHeaders = rel.draft || createdDraft ? { ...auth, accept: "application/octet-stream" } : {};
    const dlUrl = rel.draft || createdDraft ? asset.url : asset.browser_download_url;
    const checkResp = await fetch(dlUrl, { headers: dlHeaders, signal: AbortSignal.timeout(60000) });
    if (!checkResp.ok) throw new Error(`回下校验失败 ${name} → HTTP ${checkResp.status}`);
    const gotSha = sha256(Buffer.from(await checkResp.arrayBuffer()));
    if (gotSha !== wantSha) throw new Error(`远端 ${name} sha256 不匹配：${gotSha} ≠ ${wantSha}`);
    console.log(`  ✓ ${name} (${asset.size} B, sha256 对账通过)`);
  }

  if (createdDraft) {
    rel = await api("PATCH", rel.url, JSON.stringify({ draft: false, body }));
  } else if (!isNormalVerTag) {
    rel = await api("PATCH", rel.url, JSON.stringify({ body }));
  }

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

  let sinceTag = null;
  let baseInfo = curMani;
  try {
    const resolved = resolveAndVerifyBaseRef({ root: ROOT, minApkCode, maxApkCode, sinceOpt });
    sinceTag = resolved.sinceRef;
    baseInfo = resolved.baseInfo;
  } catch (e) {
    console.error("✗ " + e.message);
    process.exit(1);
  }

  if (cmpVer(version, baseInfo.name) <= 0) {
    console.error(`✗ 热更新版本（${version}）必须高于目标基座 APK 版本（${baseInfo.name}）`);
    process.exit(1);
  }

  if (!allowNativeDiff) {
    const blocked = classifyUnpatchablePaths(collectDiffPathsSince(ROOT, sinceTag));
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
    baseVersion: baseInfo.name,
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
  console.log(`  兼容基座    : ${target}  versionCode ${minApkCode}..${maxApkCode} (${sinceTag})`);
  console.log(`  TAG / 清单  : ${res.meta.tag} · ${res.fileCount} 个文件 · FILES sha256 ${res.meta.filesSha256.slice(0, 16)}…`);
  console.log(`  归档产物    : ${res.archivePath} (${(res.meta.archive.bytes / 1048576).toFixed(2)} MB · sha256 ${res.meta.archive.sha256})`);
  console.log(`  签名清单    : ${res.metaPath} + .sig`);

  if (publish) {
    await publishHotpatchRelease({ root: ROOT, res, sinceTag, baseVerName: baseInfo.name });
  }
}
