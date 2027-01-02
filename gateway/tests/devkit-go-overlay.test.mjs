import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { GO_ROOT, checkGoElf, loadGoOverlay } from "../../devkit/go-overlay.mjs";

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const isElfArchivePath = (p) => p === "usr/lib/go/bin/go" || p === "usr/lib/go/bin/gofmt" || p.startsWith("usr/lib/go/pkg/tool/android_arm64/");
const newOf = (p) => isElfArchivePath(p)
  ? Buffer.from("\x7fELF\0" + (p === "usr/lib/go/bin/go" ? GO_ROOT : "tool") + ":" + p + "\0")
  : Buffer.from("new:" + p);
const required = [
  "bin/go", "bin/gofmt", "src/syscall/exec_unix.go", "src/syscall/exec_linux.go", "src/runtime/runtime1.go",
].map((p) => "usr/lib/go/" + p);
const tool = "usr/lib/go/pkg/tool/android_arm64/compile";

function fixture(t, mutate) {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "go-overlay-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "overlay"), patch = path.join(tmp, "go.patch");
  fs.writeFileSync(patch, "loader patch\n");
  const pkg = { version: "3:1.27.5", sha256: "a".repeat(64) };
  const info = {
    format: 4, package: "golang", version: pkg.version, goVersion: "go1.27.5",
    debSha256: pkg.sha256, patchSha256: sha(fs.readFileSync(patch)),
    goos: "android", goarch: "arm64", internalLink: true,
    runtimeArgvFix: "android-arm64-goargs-system-linker64",
    execveFallback: "android-arm64-eacces-system-linker64", files: [],
  };
  for (const p of [...required, tool]) {
    const before = Buffer.from("old:" + p), after = newOf(p);
    const dest = path.join(root, p);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, after);
    info.files.push({ path: p, originalSha256: sha(before), sha256: sha(after), size: after.length });
  }
  const ctx = { root, patch, pkg, info, tmp };
  if (mutate) mutate(ctx);
  fs.writeFileSync(path.join(root, "rebuild-info.json"), JSON.stringify(info));
  return ctx;
}

const oldOf = (p) => Buffer.from("old:" + p);

test("Go 重建在下载前拒绝与冻结 plan 不同版的 bootstrap", (t) => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "go-bootstrap-version-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bin = path.join(tmp, "bootstrap", "bin"); fs.mkdirSync(bin, { recursive: true });
  const go = path.join(bin, "go");
  fs.writeFileSync(go, "#!/bin/sh\nprintf '%s\\n' 'go version go1.27.4 linux/arm64'\n"); fs.chmodSync(go, 0o755);
  const plan = path.join(tmp, "plan.json"), out = path.join(tmp, "out");
  fs.writeFileSync(plan, JSON.stringify({ records: { golang: {
    version: "3:1.27.5-1", repo: "main", file: "must-not-download.deb", sha256: "a".repeat(64), size: 1,
  } } }));
  const script = new URL("../../devkit/go-rebuild.mjs", import.meta.url).pathname;
  // 即使宿主 PATH 中没有任何全局 go 且未设 GOROOT_BOOTSTRAP，显式 --bootstrap 也必须惰性走传入路径而不触发 ENOENT。
  const env = { ...process.env, PATH: "/usr/bin:/bin" };
  delete env.GOROOT_BOOTSTRAP;
  const r = spawnSync(process.execPath, [script, "--plan", plan, "--cache", path.join(tmp, "cache"), "--out", out,
    "--bootstrap", path.join(tmp, "bootstrap"), "--compile-only"], { encoding: "utf8", timeout: 15000, env });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /bootstrap Go 版本不符：go1\.27\.4 != go1\.27\.5/);
  assert.match(r.stderr, /同步 CI setup-go/);
  assert.equal(fs.existsSync(out), false, "版本不符必须在下载和重建前失败");
});

test("App 不全局注入 GOROOT，Go loader 文档明确自定义 argv0 限制", () => {
  const env = fs.readFileSync(new URL("../../android/java/cc/codroid/Env.java", import.meta.url), "utf8");
  assert.doesNotMatch(env, /e\.put\("GOROOT"/, "官方 GOROOT 不得污染用户自备 Go");
  assert.match(env, /GOROOT_FINAL/);
  const doc = fs.readFileSync(new URL("../../devkit/README.md", import.meta.url), "utf8");
  assert.match(doc, /PROGRAM 路径.*作为目标的 `argv\[0\]`/);
  assert.match(doc, /自定义的 `argv\[0\]` 不会透传/);
  assert.match(doc, /App 不对所有子进程全局设置 `GOROOT`/);
});

test("devkit CI 核对重建 provenance 的 bootstrap 与目标 Go 同版", () => {
  const wf = fs.readFileSync(new URL("../../.github/workflows/devkit.yml", import.meta.url), "utf8");
  assert.match(wf, /go-version: '1\.27\.5'/);
  assert.match(wf, /j\.bootstrapVersion !== j\.goVersion/);
  const rebuild = fs.readFileSync(new URL("../../devkit/go-rebuild.mjs", import.meta.url), "utf8");
  assert.match(rebuild, /bootstrapVersion,/);
});

test("Go ELF：逐项检查构建路径，bin/go 还须包含可重定位的默认 GOROOT", () => {
  const root = "/data/data/com.termux/files/usr/lib/go", work = "/tmp/.go-rebuild-test";
  const elf = (s) => Buffer.from("\x7fELF\0" + s + "\0");
  for (const rel of ["bin/go", "bin/gofmt", "pkg/tool/android_arm64/cgo", "pkg/tool/android_arm64/compile"]) {
    checkGoElf(rel, elf(rel === "bin/go" ? root : "tool"), work);
    assert.throws(() => checkGoElf(rel, elf(work + "/unpack" + root), work), /残留构建机路径/);
    assert.throws(() => checkGoElf(rel, elf("/home/runner/work/build" + root), work), /残留构建机路径/);
  }
  assert.throws(() => checkGoElf("bin/go", elf("no root"), work), /缺少可重定位的 GOROOT/);
  assert.throws(() => checkGoElf("bin/go", Buffer.from(root), work), /不是 ELF/);
});

test("Go overlay：缺少重建结果时明确拒绝", () => {
  assert.throws(() => loadGoOverlay("", { version: "", sha256: "" }, ""), /go-rebuild\.mjs/);
});

test("Go overlay：逐项替换、工具覆盖、完成后无漏项", (t) => {
  const { root, patch, pkg, info } = fixture(t);
  const overlay = loadGoOverlay(root, pkg, patch);
  const untouched = Buffer.from("ordinary");
  assert.equal(overlay.replace("usr/lib/go/src/main.go", untouched), untouched);
  for (const r of info.files) assert.deepEqual(overlay.replace(r.path, oldOf(r.path)), newOf(r.path));
  overlay.finish();
  assert.equal(overlay.count, info.files.length);
});

test("Go overlay：pkg/tool 下任何工具缺替换项都失败", (t) => {
  const { root, patch, pkg, info } = fixture(t);
  info.files = info.files.filter((r) => r.path !== tool);
  fs.writeFileSync(path.join(root, "rebuild-info.json"), JSON.stringify(info));
  const overlay = loadGoOverlay(root, pkg, patch);
  assert.throws(() => overlay.replace(tool, oldOf(tool)), /没有重建替换项/);
});

test("Go overlay：原包哈希、加载后篡改、未使用项均失败", (t) => {
  const { root, patch, pkg, info } = fixture(t);
  const overlay = loadGoOverlay(root, pkg, patch);
  assert.throws(() => overlay.replace(required[0], Buffer.from("wrong")), /原包内容/);
  fs.writeFileSync(path.join(root, required[0]), "tampered");
  assert.throws(() => overlay.replace(required[0], oldOf(required[0])), /加载后被修改/);
  for (const r of info.files.slice(1, -1)) overlay.replace(r.path, oldOf(r.path));
  assert.throws(() => overlay.finish(), /未使用的替换项/);
});

test("Go overlay：过期补丁、版本漂移、路径越界均拒绝", (t) => {
  let c = fixture(t, (x) => { x.info.patchSha256 = "0".repeat(64); });
  assert.throws(() => loadGoOverlay(c.root, c.pkg, c.patch), /已过期/);
  c = fixture(t, (x) => { x.info.version = "3:1.27.4"; });
  assert.throws(() => loadGoOverlay(c.root, c.pkg, c.patch), /版本或原包/);
  c = fixture(t, (x) => { x.info.format = 1; });
  assert.throws(() => loadGoOverlay(c.root, c.pkg, c.patch), /格式/);
  c = fixture(t, (x) => { x.info.internalLink = false; });
  assert.throws(() => loadGoOverlay(c.root, c.pkg, c.patch), /目标平台/);
  c = fixture(t, (x) => { x.info.goarch = "amd64"; });
  assert.throws(() => loadGoOverlay(c.root, c.pkg, c.patch), /目标平台/);
  c = fixture(t, (x) => {
    const after = Buffer.from("escape");
    x.info.files.push({ path: "usr/lib/go/../escape", originalSha256: "b".repeat(64), sha256: sha(after), size: after.length });
  });
  assert.throws(() => loadGoOverlay(c.root, c.pkg, c.patch), /非法路径/);
  for (const leak of ["/home/runner/work/go", "/var/folders/abc/T/.go-rebuild-xyz/src",
    "/tmp/.go-rebuild-123/pkg", "/custom/tmp/unpack/data/data/com.termux/files/usr/lib/go"]) {
    c = fixture(t, (x) => {
      const bad = Buffer.from(`\x7fELF\0${leak}\0`);
      fs.writeFileSync(path.join(x.root, "usr/lib/go/bin/go"), bad);
      const rec = x.info.files.find((f) => f.path === "usr/lib/go/bin/go");
      rec.sha256 = sha(bad); rec.size = bad.length;
    });
    assert.throws(() => loadGoOverlay(c.root, c.pkg, c.patch), /残留构建机路径/, leak);
  }
  c = fixture(t, (x) => {
    const bad = Buffer.from("\x7fELF\0no-default-goroot\0");
    fs.writeFileSync(path.join(x.root, "usr/lib/go/bin/go"), bad);
    const rec = x.info.files.find((f) => f.path === "usr/lib/go/bin/go");
    rec.sha256 = sha(bad); rec.size = bad.length;
  });
  assert.throws(() => loadGoOverlay(c.root, c.pkg, c.patch), /缺少可重定位的 GOROOT/);
});
