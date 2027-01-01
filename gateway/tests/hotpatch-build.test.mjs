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
  VER_RE,
  classifyUnpatchablePaths,
  cmpVer,
  readManifestInfo,
  resolveAndVerifyBaseRef,
  buildAndSignHotpatch,
  syncGithubHotpatchRelease,
  prepareReleaseBatch,
  withPublicationLock,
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
    "third_party/node-forge/lib/forge.js",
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
    "third_party/node-forge/lib/forge.js",
  ]);
});

test("resolveAndVerifyBaseRef & VER_RE & cmpVer：独立 Git 历史夹具覆盖升版后 158、同版本码中间提交与浅历史克隆（P0-01 / P1-02 / P2-09）", () => {
  assert.ok(cmpVer("0.8.7.1", "0.8.7") > 0);
  assert.ok(cmpVer("0.8.8-rc.2", "0.8.8-rc2") < 0);
  assert.equal(cmpVer("0.8.8-rc.1+2", "0.8.8-rc.1+1"), 0);
  assert.ok(cmpVer("0.8.8", "0.8.8-rc.1") > 0);
  assert.ok(cmpVer("0.8.8-rc.", "0.8.8-rc") > 0);
  assert.ok(cmpVer("0.8.10", "0.8.9") > 0);

  // P2-09：版本语法与 Java 清单校验、客户端标签发现严格一致
  for (const good of ["0.8.9", "0.8.7.1", "0.8.9-rc.1", "0.8.9-beta1"]) {
    assert.equal(VER_RE.test(good), true, `应接受合法版本号 ${good}`);
  }
  for (const bad of ["0.8.9+build.1", "0.8.9-rc.1+build.1", "0.8.9-rc.", "0.8.9-.1", "0.8.9..1"]) {
    assert.equal(VER_RE.test(bad), false, `应拒绝不规范版本号 ${bad}`);
  }

  // P0-01 & P1-02：使用独立确定性 Git 历史夹具，彻底解耦真实仓库浮动 HEAD 与 CI 默认浅克隆深度
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hotpatch-git-fixture-"));
  try {
    const repo = path.join(tmp, "origin-repo");
    fs.mkdirSync(path.join(repo, "android"), { recursive: true });
    fs.mkdirSync(path.join(repo, "gateway"), { recursive: true });
    const g = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    const writeMani = (dir, code, name) => {
      fs.writeFileSync(
        path.join(dir, "android/AndroidManifest.xml"),
        `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="cc.codroid" android:versionCode="${code}" android:versionName="${name}"/>\n`,
      );
    };
    g(tmp, "init", repo);
    g(repo, "config", "user.name", "Test Runner");
    g(repo, "config", "user.email", "test@example.com");

    // 提交 1：v0.8.6（versionCode=156，带正式标签）
    writeMani(repo, 156, "0.8.6");
    fs.writeFileSync(path.join(repo, "gateway/server.mjs"), "// v0.8.6\n");
    g(repo, "add", ".");
    g(repo, "commit", "-m", "release v0.8.6");
    const c156 = g(repo, "rev-parse", "HEAD");
    g(repo, "tag", "v0.8.6");

    // 提交 2：引入 versionCode=157 的正式发版提交（不打本地标签，测试沿 Manifest 历史与父提交证据定位）
    writeMani(repo, 157, "0.8.7");
    g(repo, "add", ".");
    g(repo, "commit", "-m", "release v0.8.7");
    const c157Base = g(repo, "rev-parse", "HEAD");

    // 提交 3：仍为 versionCode=157 的未发布中间开发提交
    fs.writeFileSync(path.join(repo, "gateway/server.mjs"), "// dev intermediate on 157\n");
    g(repo, "add", ".");
    g(repo, "commit", "-m", "feat: intermediate work on 157");
    const c157Mid = g(repo, "rev-parse", "HEAD");

    // 1) HEAD 处于 157 中间开发提交时：自动定位到 c157Base，显式 --since HEAD / c157Mid 均拒绝
    const rAt157 = resolveAndVerifyBaseRef({ root: repo, minApkCode: 157, maxApkCode: 157, headRef: c157Mid });
    assert.equal(rAt157.sinceRef, c157Base);
    assert.equal(rAt157.baseInfo.code, 157);
    assert.equal(rAt157.baseInfo.name, "0.8.7");
    assert.throws(
      () => resolveAndVerifyBaseRef({ root: repo, minApkCode: 157, maxApkCode: 157, sinceOpt: c157Mid, headRef: c157Mid }),
      /不是引入 versionCode=157 的正式发版基座提交/,
    );
    assert.throws(
      () => resolveAndVerifyBaseRef({ root: repo, minApkCode: 156, maxApkCode: 156, sinceOpt: c157Mid, headRef: c157Mid }),
      /versionCode.*不一致/,
    );

    // 2) P1-02：浅历史克隆（depth=1 及 depth=2 截断在同码中间提交，且无标签）—— 自动推断与显式 --since HEAD 均必须拒绝
    const shallow1 = path.join(tmp, "shallow-d1");
    g(tmp, "clone", "--depth", "1", "--no-tags", `file://${repo}`, shallow1);
    assert.throws(
      () => resolveAndVerifyBaseRef({ root: shallow1, minApkCode: 157, maxApkCode: 157 }),
      /浅历史克隆/,
    );
    assert.throws(
      () => resolveAndVerifyBaseRef({ root: shallow1, minApkCode: 157, maxApkCode: 157, sinceOpt: "HEAD" }),
      /浅历史克隆/,
    );

    // 提交 4：模拟 ship.mjs 升版至 versionCode=158 / 0.8.8（P0-01 回归验证）
    writeMani(repo, 158, "0.8.8");
    g(repo, "add", ".");
    g(repo, "commit", "-m", "v0.8.8");
    const c158Bump = g(repo, "rev-parse", "HEAD");

    // 升版到 158 后：158 基座自动指向 c158Bump，157 基座仍精确指向 c157Base，c157Mid 仍被判非基座，--since HEAD 报版本码 158 != 157
    const rAt158 = resolveAndVerifyBaseRef({ root: repo, minApkCode: 158, maxApkCode: 158, headRef: c158Bump });
    assert.equal(rAt158.sinceRef, c158Bump);
    assert.equal(rAt158.baseInfo.code, 158);
    assert.equal(resolveAndVerifyBaseRef({ root: repo, minApkCode: 157, maxApkCode: 157, headRef: c158Bump }).sinceRef, c157Base);
    assert.throws(
      () => resolveAndVerifyBaseRef({ root: repo, minApkCode: 157, maxApkCode: 157, sinceOpt: c157Mid, headRef: c158Bump }),
      /不是引入 versionCode=157 的正式发版基座提交/,
    );
    assert.throws(
      () => resolveAndVerifyBaseRef({ root: repo, minApkCode: 157, maxApkCode: 157, sinceOpt: "HEAD" }),
      /versionCode 为 158，与 --min-apk 157 不一致/,
    );

    // 升版到 158 后的 CI 默认 depth=1 浅克隆：同样确定性拒绝无证据推断，且 maxApkCode 超上限守卫正常生效
    const shallow158 = path.join(tmp, "shallow-158");
    g(tmp, "clone", "--depth", "1", "--no-tags", `file://${repo}`, shallow158);
    assert.equal(readManifestInfo(shallow158).code, 158);
    assert.throws(
      () => resolveAndVerifyBaseRef({ root: shallow158, minApkCode: 158, maxApkCode: 99999 }),
      /不能高于当前 AndroidManifest/,
    );
    assert.throws(
      () => resolveAndVerifyBaseRef({ root: shallow158, minApkCode: 158, maxApkCode: 158 }),
      /浅历史克隆/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 真实仓库动态边界检查（兼容任意当前 versionCode 与任意 CI 检出深度）
  const curMani = readManifestInfo(ROOT);
  assert.throws(
    () => resolveAndVerifyBaseRef({ root: ROOT, minApkCode: curMani.code, maxApkCode: curMani.code + 100 }),
    /不能高于当前 AndroidManifest/,
  );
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

test("syncGithubHotpatchRelease：零 DELETE 并发草稿保护、独立解析 Git ref 与未建 ref 草稿、空响应防护及普通标签强核双 APK", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hotpatch-pub-test-"));
  try {
    const fArch = path.join(tmp, "cccodroid-hotpatch.tar.gz");
    const fMeta = path.join(tmp, "cccodroid-hotpatch.json");
    const fSig = path.join(tmp, "cccodroid-hotpatch.json.sig");
    const bArch = Buffer.from("archive-payload-v1");
    const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
    const { pem, rawPubB64 } = genTestEd25519();
    const sign = (release, seq) => {
      const meta = Buffer.from(JSON.stringify({
        kind: "cccodroid-hotpatch", schema: 1, release, version: release.replace(/^(hotpatch-)?v/, ""), seq,
        archive: { file: "cccodroid-hotpatch.tar.gz", bytes: bArch.length, sha256: sha(bArch) },
      }));
      fs.writeFileSync(fArch, bArch);
      fs.writeFileSync(fMeta, meta);
      fs.writeFileSync(fSig, crypto.sign(null, meta, pem).toString("base64") + "\n");
    };
    const sync = (options) => syncGithubHotpatchRelease({ ...options, expectedPubB64: rawPubB64 });
    const uploads = [
      ["cccodroid-hotpatch.tar.gz", fArch, "application/gzip"],
      ["cccodroid-hotpatch.json", fMeta, "application/json"],
      ["cccodroid-hotpatch.json.sig", fSig, "text/plain; charset=utf-8"],
    ];
    const commit = "a".repeat(40);
    const otherCommit = "f".repeat(40);
    const tag = "hotpatch-v0.8.8.1";
    sign(tag, 99);
    const bMeta1 = fs.readFileSync(fMeta), bSig1 = fs.readFileSync(fSig);

    // 1) 查询已有标签或 Release 返回 503 时必须中止，绝不误走 POST 新建
    let postCount = 0;
    await assert.rejects(
      sync({
        tag, commit, prerelease: false, body: "notes", uploads, token: "t", log: () => {},
        fetchImpl: async (url, opts) => {
          if (opts?.method === "POST") postCount++;
          if (url.endsWith(`/git/ref/tags/${tag}`)) return new Response("not found", { status: 404 });
          return new Response("service unavailable", { status: 503 });
        },
      }),
      /HTTP 503/,
    );
    assert.equal(postCount, 0);

    // 2) P2-03：尚无 Release（404），但同名 Git 标签已指向其他提交 → 创建前即中止
    await assert.rejects(
      sync({
        tag, commit, prerelease: false, body: "notes", uploads, token: "t", log: () => {},
        fetchImpl: async (url, opts) => {
          if (opts?.method === "POST") postCount++;
          if (url.endsWith(`/git/ref/tags/${tag}`)) return Response.json({ object: { type: "commit", sha: otherCommit } });
          return new Response("not found", { status: 404 });
        },
      }),
      /已指向/,
    );
    assert.equal(postCount, 0);

    // 3) P2-03：查询 Release 返回空对象 HTTP 200 `{}` → 立即拒绝畸形结构
    await assert.rejects(
      sync({
        tag, commit, prerelease: false, body: "notes", uploads, token: "t", log: () => {},
        fetchImpl: async (url) => {
          if (url.endsWith(`/git/ref/tags/${tag}`)) return Response.json({ object: { type: "commit", sha: commit } });
          if (url.endsWith(`/releases/tags/${tag}`)) return Response.json({});
          throw new Error(`unexpected ${url}`);
        },
      }),
      /结构无效/,
    );

    // 4) 已公开 Release 三件字节完全一致 → 幂等跳过上传且零 DELETE
    const mkAsset = (name, buf, id) => ({
      name,
      size: buf.length,
      digest: `sha256:${sha(buf)}`,
      url: `https://api.github.com/repos/greyoak111/cccodroid/releases/assets/${id}`,
      browser_download_url: `https://github.com/greyoak111/cccodroid/releases/download/${tag}/${name}`,
      _buf: buf,
    });
    const pubAssets = [
      mkAsset("cccodroid-hotpatch.tar.gz", bArch, 1),
      mkAsset("cccodroid-hotpatch.json", bMeta1, 2),
      mkAsset("cccodroid-hotpatch.json.sig", bSig1, 3),
    ];
    const pubRelObj = {
      tag_name: tag,
      draft: false,
      body: "notes",
      url: "https://api.github.com/rel/1",
      upload_url: "https://uploads.github.com/rel/1/assets{?name}",
      assets: pubAssets,
    };
    let deleteCount = 0;
    let uploadCount = 0;
    await sync({
      tag, commit, prerelease: false, body: "notes", uploads, token: "t", log: () => {},
      fetchImpl: async (url, opts = {}) => {
        const m = opts.method || "GET";
        if (m === "DELETE") deleteCount++;
        if (m === "POST") uploadCount++;
        if (url.endsWith(`/releases/tags/${tag}`) || url === "https://api.github.com/rel/1") {
          return Response.json(pubRelObj);
        }
        if (url.endsWith(`/git/ref/tags/${tag}`)) {
          return Response.json({ object: { type: "commit", sha: commit } });
        }
        const hit = pubAssets.find((a) => a.browser_download_url === url || a.url === url);
        if (hit) return new Response(hit._buf, { status: 200 });
        throw new Error(`unexpected ${m} ${url}`);
      },
    });
    assert.equal(deleteCount, 0);
    assert.equal(uploadCount, 0);

    // 5) P1-F：已公开 Release 归档相同但 seq 变为 100（清单/签名内容不同）→ 严禁覆盖，零 DELETE
    sign(tag, 100);
    await assert.rejects(
      sync({
        tag, commit, prerelease: false, body: "notes", uploads, token: "t", log: () => {},
        fetchImpl: async (url, opts = {}) => {
          if (opts.method === "DELETE") deleteCount++;
          if (url.endsWith(`/releases/tags/${tag}`) || url === "https://api.github.com/rel/1") return Response.json(pubRelObj);
          if (url.endsWith(`/git/ref/tags/${tag}`)) return Response.json({ object: { type: "commit", sha: commit } });
          const hit = pubAssets.find((a) => a.browser_download_url === url || a.url === url);
          if (hit) return new Response(hit._buf, { status: 200 });
          throw new Error(`unexpected ${url}`);
        },
      }),
      /禁止覆盖/,
    );
    assert.equal(deleteCount, 0);

    // 6) P1-03：初次读取为草稿，期间并发发布者将其公开，且回下第二件已有资产遇 503 → 立即中止且全程零 DELETE
    fs.writeFileSync(fMeta, bMeta1);
    fs.writeFileSync(fSig, bSig1);
    await assert.rejects(
      sync({
        tag, commit, prerelease: false, body: "notes", uploads, token: "t", log: () => {},
        fetchImpl: async (url, opts = {}) => {
          if (opts.method === "DELETE") deleteCount++;
          if (url.endsWith(`/git/ref/tags/${tag}`)) return new Response("not found yet", { status: 404 });
          if (url.endsWith(`/releases/tags/${tag}`)) return new Response("draft not by tag", { status: 404 });
          if (url.includes("/releases?per_page=")) {
            return Response.json([{
              tag_name: tag,
              target_commitish: commit,
              draft: true,
              body: "draft",
              url: "https://api.github.com/rel/race1",
              upload_url: "https://uploads.github.com/rel/race1/assets{?name}",
              assets: pubAssets,
            }]);
          }
          if (url === pubAssets[0].url) return new Response(pubAssets[0]._buf, { status: 200 });
          if (url === pubAssets[1].url) return new Response("upstream 503", { status: 503 });
          throw new Error(`unexpected ${url}`);
        },
      }),
      /无法核实 Release.*HTTP 503/,
    );
    assert.equal(deleteCount, 0, "并发草稿遇 503 绝不得执行任何 DELETE");

    // 7) P2-03：未创建 Git ref 的已有草稿（/releases/tags 404，/releases 列表中存在且 target_commitish 匹配）→ 补齐上传并公开后核验新建标签 SHA
    const uploadedDraft = new Map();
    const draftAssets = () => [...uploadedDraft].map(([url, buf]) => ({
      name: decodeURIComponent(url.split("/").at(-1)), size: buf.length, digest: "sha256:" + sha(buf), url,
    }));
    let patchedPayload = null;
    let draftPublished = false;
    const finalRel = await sync({
      tag, commit, prerelease: false, body: "published-notes", uploads, token: "t", log: () => {},
      fetchImpl: async (url, opts = {}) => {
        const m = opts.method || "GET";
        if (m === "DELETE") deleteCount++;
        if (m === "GET" && url.endsWith(`/git/ref/tags/${tag}`)) {
          return draftPublished
            ? Response.json({ object: { type: "commit", sha: commit } })
            : new Response("tag not created before publish", { status: 404 });
        }
        if (m === "GET" && url.endsWith(`/releases/tags/${tag}`)) {
          return new Response("draft invisible to by-tag endpoint", { status: 404 });
        }
        if (m === "GET" && url.includes("/releases?per_page=")) {
          return Response.json([{
            tag_name: tag,
            target_commitish: commit,
            draft: true,
            body: "old-draft",
            url: "https://api.github.com/rel/draft1",
            upload_url: "https://uploads.github.com/rel/draft1/assets{?name}",
            assets: [],
          }]);
        }
        if (m === "GET" && url === "https://api.github.com/rel/draft1") {
          return Response.json({
            tag_name: tag,
            target_commitish: commit,
            draft: !draftPublished,
            body: "old-draft",
            url: "https://api.github.com/rel/draft1",
            upload_url: "https://uploads.github.com/rel/draft1/assets{?name}",
            assets: draftAssets(),
          });
        }
        if (m === "POST" && url.startsWith("https://uploads.github.com/rel/draft1/assets?name=")) {
          const name = decodeURIComponent(url.split("?name=")[1]);
          const buf = Buffer.from(opts.body);
          const assetUrl = `https://api.github.com/rel/draft1/asset/${encodeURIComponent(name)}`;
          uploadedDraft.set(assetUrl, buf);
          return Response.json({ name, size: buf.length, digest: `sha256:${sha(buf)}`, url: assetUrl, browser_download_url: assetUrl });
        }
        if (m === "GET" && uploadedDraft.has(url)) {
          return new Response(uploadedDraft.get(url), { status: 200 });
        }
        if (m === "PATCH" && url === "https://api.github.com/rel/draft1") {
          patchedPayload = JSON.parse(opts.body);
          draftPublished = patchedPayload.draft === false;
          return Response.json({
            draft: false, tag_name: tag, assets: draftAssets(),
            url: "https://api.github.com/rel/draft1",
            upload_url: "https://uploads.github.com/rel/draft1/assets{?name}",
            html_url: `https://github.com/greyoak111/cccodroid/releases/tag/${tag}`,
            body: patchedPayload.body,
          });
        }
        throw new Error(`unexpected ${m} ${url}`);
      },
    });
    assert.equal(patchedPayload?.draft, false, "未建 ref 的草稿恢复完成后必须显式 PATCH draft:false");
    assert.equal(finalRel.draft, false);
    assert.equal(deleteCount, 0);

    // 8) P2-03：PATCH 返回空对象 `{}` 时必须拒绝误报成功
    await assert.rejects(
      sync({
        tag, commit, prerelease: false, body: "notes", uploads, token: "t", log: () => {},
        fetchImpl: async (url, opts = {}) => {
          const m = opts.method || "GET";
          if (m === "GET" && url.endsWith(`/git/ref/tags/${tag}`)) return new Response("404", { status: 404 });
          if (m === "GET" && url.endsWith(`/releases/tags/${tag}`)) return new Response("404", { status: 404 });
          if (m === "GET" && url.includes("/releases?per_page=")) return Response.json([]);
          if (m === "POST" && url.endsWith("/releases")) {
            return Response.json({ draft: true, tag_name: tag, target_commitish: commit, url: "https://api.github.com/rel/new1", upload_url: "https://uploads.github.com/rel/new1/assets{?name}", assets: pubAssets });
          }
          if (m === "GET" && url === "https://api.github.com/rel/new1") {
            return Response.json({ draft: true, tag_name: tag, target_commitish: commit, url: "https://api.github.com/rel/new1", upload_url: "https://uploads.github.com/rel/new1/assets{?name}", assets: pubAssets });
          }
          const hit = pubAssets.find((a) => a.url === url);
          if (hit) return new Response(hit._buf);
          if (m === "PATCH") return Response.json({});
          throw new Error(`unexpected ${m} ${url}`);
        },
      }),
      /结构无效/,
    );

    // 出错时已有清单必须先核实，不能先向公开 Release 补传归档。
    sign(tag, 100);
    let writes = 0;
    const offline = (fetchImpl) => sync({ tag, commit, prerelease: false,
      body: "notes", uploads, token: "t", log: () => {}, fetchImpl });
    await assert.rejects(offline(async (url, opts = {}) => {
      if ((opts.method || "GET") !== "GET") writes++;
      if (url.endsWith(`/git/ref/tags/${tag}`)) return Response.json({ object: { type: "commit", sha: commit } });
      return Response.json({ ...pubRelObj, assets: pubAssets.slice(1) });
    }), /禁止覆盖/);
    assert.equal(writes, 0);
    sign(tag, 99);

    // 终检遇到 404、缺件、换件、错误标签，均不得公开草稿。
    for (const fault of ["404", "missing", "digest", "tag"]) {
      const draft = { ...pubRelObj, draft: true, target_commitish: commit };
      await assert.rejects(offline(async (url, opts = {}) => {
        if ((opts.method || "GET") !== "GET") writes++;
        if (url.endsWith(`/git/ref/tags/${tag}`)) return Response.json({ object: { type: "commit", sha: commit } });
        if (url.endsWith(`/releases/tags/${tag}`)) return Response.json(draft);
        if (url === draft.url) {
          if (fault === "404") return new Response("gone", { status: 404 });
          if (fault === "missing") return Response.json({ ...draft, assets: pubAssets.slice(0, 2) });
          if (fault === "tag") return Response.json({ ...draft, tag_name: "hotpatch-v0.8.8.2" });
          return Response.json({ ...draft, assets: pubAssets.map((a) => ({ ...a, digest: "sha256:" + otherCommit })) });
        }
        return new Response(pubAssets.find((a) => a.url === url)._buf);
      }), /HTTP 404|缺失|结构无效|禁止覆盖/);
      assert.equal(writes, 0, fault);
    }

    // 旧版在上传第二件后才从共享目录读取签名，可能把下一次构建的签名发给上一份清单。
    let published = false, nextPage = false;
    const remote = new Map();
    const release = () => ({ ...pubRelObj, draft: !published, target_commitish: commit, assets: [...remote.values()] });
    await offline(async (url, opts = {}) => {
      const method = opts.method || "GET";
      if (url.endsWith(`/git/ref/tags/${tag}`)) return published
        ? Response.json({ object: { type: "commit", sha: commit } }) : new Response(null, { status: 404 });
      if (url.endsWith(`/releases/tags/${tag}`)) return new Response(null, { status: 404 });
      if (url.includes("per_page=30&page=2")) { nextPage = true; return Response.json([release()]); }
      if (url.endsWith("per_page=30")) return Response.json([{ tag_name: "v0.8.6" }], { headers: { link: '<https://api.github.com/page2>; rel="next"' } });
      if (url === pubRelObj.url) {
        if (method === "PATCH") published = true;
        return Response.json(release());
      }
      if (method === "POST" && url.includes("assets?name=")) {
        const name = new URL(url).searchParams.get("name");
        remote.set(name, mkAsset(name, Buffer.from(opts.body), remote.size + 1));
        if (remote.size === 2) sign(tag, 100);
        return Response.json(remote.get(name));
      }
      const asset = [...remote.values()].find((a) => a.url === url || a.browser_download_url === url);
      if (method === "GET" && asset) return new Response(asset._buf);
      throw new Error("unexpected " + method + " " + url);
    });
    assert.ok(nextPage && published);
    assert.deepEqual(remote.get("cccodroid-hotpatch.json")._buf, bMeta1);
    assert.deepEqual(remote.get("cccodroid-hotpatch.json.sig")._buf, bSig1);
    fs.writeFileSync(fMeta, bMeta1); // 100 的签名与 99 的清单必须在首个请求前被拦截。
    await assert.rejects(offline(() => assert.fail("mixed signature sent")), /签名不匹配/);
    sign(tag, 99);
    fs.writeFileSync(fArch, "changed");
    await assert.rejects(offline(() => assert.fail("mixed archive sent")), /归档不一致/);

    sign("v0.8.8", 99);
    // 9) 普通 v* Release 只有 28 版 APK（缺 cccodroid-36.apk）→ 拒绝追加热更资产
    await assert.rejects(
      sync({
        tag: "v0.8.8", commit, prerelease: false, body: "notes", uploads, token: "t", log: () => {},
        fetchImpl: async (url) => {
          if (url.endsWith("/releases/tags/v0.8.8")) {
            return Response.json({
              draft: false, tag_name: "v0.8.8",
              url: "https://api.github.com/rel/v088",
              upload_url: "https://uploads.github.com/rel/v088/assets{?name}",
              assets: [{ name: "cccodroid.apk", size: 123456, digest: `sha256:${"b".repeat(64)}` }],
            });
          }
          if (url.endsWith("/git/ref/tags/v0.8.8")) return Response.json({ object: { type: "commit", sha: commit } });
          throw new Error(`unexpected ${url}`);
        },
      }),
      /缺少完整.*cccodroid-36\.apk/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("发布批次独占目录并重用原序号，活锁互斥、异常退出后回收", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hotpatch-batch-"));
  try {
    const { pem, rawPubB64 } = genTestEd25519();
    const releaseTag = "hotpatch-v0.8.8.1";
    const opts = { version: "0.8.8.1", outDir: tmp, releaseTag, minApkCode: 157, commit: "a".repeat(40),
      expectedPubB64: rawPubB64, skipAppjsBuild: true };
    const first = prepareReleaseBatch({ ...opts, seq: 99, signingPem: pem });
    fs.writeFileSync(path.join(tmp, "cccodroid-hotpatch.json.sig"), "other build");
    const retry = prepareReleaseBatch(opts);
    assert.equal(retry.meta.seq, 99);
    assert.equal(first.sigPath, retry.sigPath);
    assert.throws(() => prepareReleaseBatch({ ...opts, seq: 100 }), /已保存批次/);
    await assert.rejects(withPublicationLock(releaseTag, async () => {
      await assert.rejects(withPublicationLock(releaseTag, () => assert.fail("double lock"), tmp), /正在进行/);
      throw new Error("interrupted");
    }, tmp), /interrupted/);
    const src = `import { withPublicationLock } from "./scripts/hotpatch.mjs";
      await withPublicationLock(${JSON.stringify(releaseTag)}, () => process.exit(0), ${JSON.stringify(tmp)});`;
    execFileSync(process.execPath, ["--input-type=module", "-e", src], { cwd: ROOT });
    assert.equal(await withPublicationLock(releaseTag, () => 42, tmp), 42);

    // P2-04：隔离合成 Git 仓库中，工作区变脏时不得将非预期批次换名入库；即使磁盘残留脏摘要批次，恢复干净源码后也必须拒绝复用。
    const repo = path.join(tmp, "mini-repo");
    const out = path.join(tmp, "mini-out");
    for (const d of [
      "android/assets/bin", "android/assets/scripts", "android/assets/pre", "android/assets/whatsnew",
      "gateway/gw", "gateway/archive", "gateway/guard", "gateway/web",
      "devkit", "android/native", "third_party/shizuku", "third_party/glibc", "third_party/7zip",
    ]) fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.writeFileSync(path.join(repo, "android/AndroidManifest.xml"), '<manifest package="cc.codroid" android:versionCode="157" android:versionName="0.8.7"/>\n');
    fs.writeFileSync(path.join(repo, "gateway/server.mjs"), "// clean-v1\n");
    fs.writeFileSync(path.join(repo, "gateway/boot.mjs"), "// boot\n");
    fs.writeFileSync(path.join(repo, "gateway/gw/edition.mjs"), "let SEALED = true;\nexport { SEALED };\n");
    fs.writeFileSync(path.join(repo, "gateway/web/app.js"), "// clean-app\n");
    fs.writeFileSync(path.join(repo, "gateway/web/index.html"), "<!doctype html><title>cc</title>\n");
    fs.writeFileSync(path.join(repo, "android/assets/TOOLS.md"), "# tools\n");
    fs.writeFileSync(path.join(repo, "android/assets/whatsnew/v0.8.8.1.zh.md"), "# 0.8.8.1\n- 修复\n");
    fs.writeFileSync(path.join(repo, "android/assets/whatsnew/v0.8.8.1.en.md"), "# 0.8.8.1\n- Fix\n");
    for (const rel of [
      "NOTICE", "LICENSE", "devkit/pgp.mjs", "android/native/execpath.cjs",
      "third_party/shizuku/LICENSE", "third_party/glibc/COPYING.LIB", "third_party/glibc/README.md",
      "third_party/7zip/License.txt", "third_party/7zip/copying.txt", "third_party/7zip/unRarLicense.txt", "third_party/7zip/README.md",
    ]) fs.copyFileSync(path.join(ROOT, rel), path.join(repo, rel));
    const g = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
    g("init", "-q");
    g("config", "user.name", "t");
    g("config", "user.email", "t@t");
    g("add", "-A");
    g("commit", "-qm", "v0.8.7");
    const cleanHead = g("rev-parse", "HEAD");
    const batchDir = path.join(out, "hotpatch", releaseTag, cleanHead);

    // 1) 工作区存在未提交改动时，enforceCleanGit 立即拒绝且不落盘持久批次目录
    fs.writeFileSync(path.join(repo, "gateway/server.mjs"), "// dirty-during-build\n");
    assert.throws(() => prepareReleaseBatch({
      root: repo, version: "0.8.8.1", baseVersion: "0.8.7", outDir: out, releaseTag, minApkCode: 157,
      commit: cleanHead, seq: 77, signingPem: pem, expectedPubB64: rawPubB64, skipAppjsBuild: true, enforceCleanGit: true,
    }), /工作区不干净|源码变化/);
    assert.equal(fs.existsSync(batchDir), false, "工作区变脏时不得写入持久批次目录");

    // 2) 假设非受检调用曾在脏源码下写入过同 commit 目录，恢复干净源码后重跑必须因 FILES 摘要不符拒绝复用脏批次
    prepareReleaseBatch({
      root: repo, version: "0.8.8.1", baseVersion: "0.8.7", outDir: out, releaseTag, minApkCode: 157,
      commit: cleanHead, seq: 77, signingPem: pem, expectedPubB64: rawPubB64, skipAppjsBuild: true, enforceCleanGit: false,
    });
    assert.equal(fs.existsSync(batchDir), true);
    fs.writeFileSync(path.join(repo, "gateway/server.mjs"), "// clean-v1\n");
    assert.equal(g("status", "--porcelain"), "");
    assert.throws(() => prepareReleaseBatch({
      root: repo, version: "0.8.8.1", baseVersion: "0.8.7", outDir: out, releaseTag, minApkCode: 157,
      commit: cleanHead, signingPem: pem, expectedPubB64: rawPubB64, skipAppjsBuild: true, enforceCleanGit: true,
    }), /内容摘要与当前源码不一致/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ship 在无新增提交和续跑时对同一 HEAD 重新执行失败门禁，拒绝非法版本", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ship-gate-"));
  try {
    fs.mkdirSync(path.join(tmp, "android"));
    fs.writeFileSync(path.join(tmp, "android/AndroidManifest.xml"), '<manifest android:versionCode="158" android:versionName="0.8.8"/>');
    fs.mkdirSync(path.join(tmp, "scripts"));
    for (const script of ["ship.mjs", "hotpatch.mjs"]) fs.copyFileSync(path.join(ROOT, "scripts", script), path.join(tmp, "scripts", script));
    // 仅运行隔离副本，Git 和构建命令均为进程内桩，禁止调用真正的发版端点。
    fs.writeFileSync(path.join(tmp, "mock.mjs"), `
      import cp from "node:child_process";
      import {syncBuiltinESMExports} from "node:module";
      cp.execFileSync = (cmd, args) => {
        if (cmd !== 'git') throw new Error(cmd);
        if (args.includes('rev-parse')) return process.env.HEAD_TEST;
        if (args.includes('diff')) return process.env.PENDING;
        if (args.includes('status') && process.env.FAIL === 'dirty') return ' M file';
        return '';
      };
      cp.spawnSync = (cmd, args) => {
        const step = cmd === 'node' ? 'node' : args[0].endsWith('java-tests.sh') ? 'java' : 'build';
        console.log('mock-' + step);
        return {status: step === process.env.FAIL || step === 'build' ? 1 : 0};
      };
      syncBuiltinESMExports();
    `);
    for (const fail of ["node", "java"]) {
      const run = (failed, pending, head, ...args) => {
        try {
          execFileSync(process.execPath, ["--import", "./mock.mjs", "./scripts/ship.mjs", ...args],
            { cwd: tmp, stdio: "pipe", env: { ...process.env, HOME: path.join(tmp, fail), HEAD_TEST: head, FAIL: failed, PENDING: pending } });
          assert.fail("expected injected failure");
        } catch (e) {
          assert.ok(e.status, e.message);
          return { status: e.status, calls: e.stdout.toString().match(/mock-\w+/g) || [] };
        }
      };
      for (const v of ["0.8.9-rc.", "0.8.9-rc..1", "0.8.9-A_B", "0.8.9+build.1"]) assert.equal(run("", "", "A", v).status, 2);
      const expected = fail === "node" ? ["mock-node"] : ["mock-node", "mock-java"];
      assert.deepEqual(run(fail, fail === "node" ? "diff" : "", "A", "0.8.8", "--title", "fixture", "--from", "commit").calls, expected);
      assert.deepEqual(run(fail, "", "A", "0.8.8").calls, expected);
      assert.deepEqual(run("", "", "A", "0.8.8").calls, ["mock-node", "mock-java", "mock-build"]);
      assert.deepEqual(run("", "", "A", "0.8.8").calls, ["mock-build"]);
      assert.deepEqual(run("dirty", "", "A", "0.8.8").calls, []);
      assert.deepEqual(run(fail, "", "B", "0.8.8", "--from", "build").calls, expected);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
