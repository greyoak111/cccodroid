import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { loadGoOverlay } from "../../devkit/go-overlay.mjs";

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const newOf = (p) => Buffer.from("new:" + p);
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
});
