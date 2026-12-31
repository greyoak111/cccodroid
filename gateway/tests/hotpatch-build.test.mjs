// 热更新打包签名脚本（scripts/hotpatch.mjs）、不可热更路径门禁、基座绑定、跨语言 cmpVer 对齐与 Java HotPatch 互操作测试
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  ROOT,
  classifyUnpatchablePaths,
  cmpVer,
  resolveAndVerifyBaseRef,
  buildAndSignHotpatch,
} from "../../scripts/hotpatch.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function genTestEd25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const rawPubB64 = spki.subarray(12, 44).toString("base64");
  return { pem, rawPubB64, publicKey };
}

test("classifyUnpatchablePaths：完整拦截 Java/原生/Manifest/res、根级 devkit-*、gateway/boot.mjs 与 BrowserPane 直读资产", () => {
  const blocked = classifyUnpatchablePaths([
    // 允许通过热更送达的路径
    "gateway/server.mjs",
    "gateway/gw/providers.mjs",
    "gateway/web/app/11-usage.js",
    "android/assets/bin/pkg.mjs",
    "android/assets/scripts/install-claude.sh",
    "android/assets/whatsnew/v0.8.7.1.zh.md",
    "android/native/execpath.cjs",
    "devkit/pgp.mjs",
    "third_party/shizuku/LICENSE",
    "third_party/7zip/License.txt",
    "third_party/glibc/COPYING.LIB",
    // 必须拦截的宿主 / 原生 / APK 只读直取或构建输入路径
    "android/java/cc/codroid/Updater.java",
    "android/native/ptyhost.c",
    "android/AndroidManifest.xml",
    "android/res/values/strings.xml",
    "android/assets/i18n/java-en.json",
    "android/assets/devkit-pin.json",
    "devkit-pin.json",
    "devkit-sources.txt",
    "devkit-modules.json",
    "devkit/devkit.mjs",
    "gwpin-cc.codroid.json",
    "gateway/boot.mjs",
    "gateway/web/vendor/cc-pick.js",
    "gateway/web/vendor/eruda/eruda.js",
    "third_party/shizuku/api.jar",
  ]);
  assert.deepEqual(blocked, [
    "android/java/cc/codroid/Updater.java",
    "android/native/ptyhost.c",
    "android/AndroidManifest.xml",
    "android/res/values/strings.xml",
    "android/assets/i18n/java-en.json",
    "android/assets/devkit-pin.json",
    "devkit-pin.json",
    "devkit-sources.txt",
    "devkit-modules.json",
    "devkit/devkit.mjs",
    "gwpin-cc.codroid.json",
    "gateway/boot.mjs",
    "gateway/web/vendor/cc-pick.js",
    "gateway/web/vendor/eruda/eruda.js",
    "third_party/shizuku/api.jar",
  ]);
});

test("resolveAndVerifyBaseRef & cmpVer：强校验 --since 的 versionCode 与祖先关系，且版本比较与 Java 逐项一致", () => {
  assert.ok(cmpVer("0.8.7.1", "0.8.7") > 0);
  assert.ok(cmpVer("0.8.8-rc.2", "0.8.8-rc2") < 0);
  assert.equal(cmpVer("0.8.8-rc.1+2", "0.8.8-rc.1+1"), 0);
  assert.ok(cmpVer("0.8.8", "0.8.8-rc.1") > 0);
  assert.ok(cmpVer("0.8.10", "0.8.9") > 0);

  // --since 指向 HEAD（versionCode=157）但声明 --min-apk 156 时必须拒绝
  assert.throws(
    () => resolveAndVerifyBaseRef({ root: ROOT, minApkCode: 156, maxApkCode: 156, sinceOpt: "HEAD" }),
    /versionCode.*不一致/,
  );
  // maxApkCode 超过当前 AndroidManifest.xml 的 versionCode 时必须拒绝
  assert.throws(
    () => resolveAndVerifyBaseRef({ root: ROOT, minApkCode: 157, maxApkCode: 99999 }),
    /不能高于当前 AndroidManifest/,
  );
  // 缺省 --since 时自动沿 AndroidManifest.xml 历史精确定位 versionCode=157 的引入提交
  const resolved = resolveAndVerifyBaseRef({ root: ROOT, minApkCode: 157, maxApkCode: 157 });
  assert.equal(resolved.baseInfo.code, 157);
  assert.equal(resolved.baseInfo.name, "0.8.7");
});

test("buildAndSignHotpatch：全量组装真实仓库网关与前端、跨版本 whatsnew 归档、确定性打包并与 Java HotPatch 端到端互验", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hotpatch-node-test-"));
  try {
    const { pem, rawPubB64, publicKey } = genTestEd25519();
    const out1 = path.join(tmp, "out1");
    const out2 = path.join(tmp, "out2");

    const r1 = buildAndSignHotpatch({
      root: ROOT,
      version: "0.8.7.1",
      baseVersion: "0.8.5",
      minApkCode: 158,
      maxApkCode: 158,
      seq: 1,
      target: "cc.codroid",
      signingPem: pem,
      expectedPubB64: rawPubB64,
      outDir: out1,
      skipAppjsBuild: true,
    });
    const r2 = buildAndSignHotpatch({
      root: ROOT,
      version: "0.8.7.1",
      baseVersion: "0.8.5",
      minApkCode: 158,
      maxApkCode: 158,
      seq: 1,
      target: "cc.codroid",
      signingPem: pem,
      expectedPubB64: rawPubB64,
      outDir: out2,
      skipAppjsBuild: true,
    });

    assert.equal(r1.meta.tag, r2.meta.tag, "确定性构建 TAG 必须一致");
    assert.equal(r1.meta.filesSha256, r2.meta.filesSha256, "确定性构建 FILES 哈希必须一致");
    assert.equal(r1.meta.archive.sha256, r2.meta.archive.sha256, "确定性构建 tar.gz 哈希必须逐字节一致");
    assert.ok(r1.fileCount > 150, `应包含完整网关与前端文件（实际 ${r1.fileCount}）`);
    assert.ok(r1.wnFiles.includes("v0.8.6.zh.md") && r1.wnFiles.includes("v0.8.7.zh.md"),
      `baseVersion=0.8.5 时应一并归档中间版本的 whatsnew（实际 ${r1.wnFiles.join(", ")}）`);

    const metaBuf = fs.readFileSync(r1.metaPath);
    const sigBuf = Buffer.from(fs.readFileSync(r1.sigPath, "utf8").trim(), "base64");
    assert.equal(crypto.verify(null, metaBuf, publicKey, sigBuf), true);

    const ajar = process.env.ANDROID_JAR || path.join(process.env.BLDTOOLS || path.join(process.env.HOME || "", ".bldtools"), "android.jar");
    if (fs.existsSync(ajar)) {
      const clsOut = path.join(tmp, "classes");
      fs.mkdirSync(clsOut, { recursive: true });
      const shizukuJars = fs.readdirSync(path.join(ROOT, "third_party/shizuku"))
        .filter((x) => x.endsWith(".jar"))
        .map((x) => path.join(ROOT, "third_party/shizuku", x));
      const javaSrcs = fs.readdirSync(path.join(ROOT, "android/java/cc/codroid"))
        .filter((x) => x.endsWith(".java"))
        .map((x) => path.join(ROOT, "android/java/cc/codroid", x));
      const bridgeJava = path.join(tmp, "CrossVerify.java");
      fs.writeFileSync(bridgeJava, `package cc.codroid;
import java.io.File;
import java.nio.file.Files;
public final class CrossVerify {
  public static void main(String[] a) throws Exception {
    File files = new File(a[0]), app = new File(files, "app"), arch = new File(a[1]);
    byte[] mb = Files.readAllBytes(new File(a[2]).toPath());
    String sig = new String(Files.readAllBytes(new File(a[3]).toPath()), "UTF-8");
    HotPatch.Meta m = HotPatch.installBundle(files, app, arch, mb, sig, a[4],
      "cc.codroid", 158L, "0.8.7", true, new HotPatch.Floor(158L, 0L, ""), true, null);
    if (!"0.8.7.1".equals(m.version)) throw new AssertionError("bad version");
    if (!HotPatch.verifyTree(app, m.filesSha, m.tag, true).isEmpty()) throw new AssertionError("verifyTree failed");
    if (!new File(files, "hotpatch/whatsnew/v0.8.7.zh.md").isFile()) throw new AssertionError("whatsnew missing");
  }
}
`);
      const cp = [ajar, ...shizukuJars].join(path.delimiter);
      execFileSync("javac", ["-encoding", "UTF-8", "-nowarn", "-cp", cp, "-d", clsOut, ...javaSrcs, bridgeJava]);
      execFileSync("java", [
        "-cp", [clsOut, ajar].join(path.delimiter),
        "cc.codroid.CrossVerify",
        path.join(tmp, "device-files"),
        r1.archivePath,
        r1.metaPath,
        r1.sigPath,
        rawPubB64,
      ]);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("caps.mjs & index.mjs：/api/status 暴露 runtimeBusy 且涵盖模块、组件与归档后台作业", () => {
  const capsSrc = fs.readFileSync(path.join(HERE, "../gw/caps.mjs"), "utf8");
  const indexSrc = fs.readFileSync(path.join(HERE, "../gw/index.mjs"), "utf8");
  assert.match(capsSrc, /import \{ isRuntimeBusy, readPublicFrame \} from "\.\/runtime-ports\.mjs";/);
  assert.match(capsSrc, /runtimeBusy:/);
  assert.match(indexSrc, /hasActiveModuleJobs\(\)/);
  assert.match(indexSrc, /hasActiveComponentJobs\(\)/);
  assert.match(indexSrc, /hasActiveArchiveJobs\(\)/);
});
