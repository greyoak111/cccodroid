// PathGuard-CE1 / isProtectedRoot raw：只操作 runner 新建的临时目录，不删除任何既有目录。
import "../gw/config.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CFG } from "../gw/config.mjs";
import { holdsPrivate, isPrivate, isProtectedRoot, zoneOf } from "../gw/pathguard.mjs";
import { pathBlocked, safeFilePath } from "../gw/files.mjs";

const oldWorkspace = CFG.workspace;
const oldDataDir = process.env.CCAPP_DATA_DIR;
const pool = path.dirname(CFG.home), base = path.dirname(pool);
const realParent = fs.mkdtempSync(path.join(base, "audit-pg-real-"));
const realWorkspace = path.join(realParent, "workspace");
const realPublic = path.join(realParent, "public");
const link = path.join(pool, "audit-pg-workspace-link");
const privateLink = path.join(CFG.home, "audit-pg-private-link");
fs.mkdirSync(realWorkspace);
fs.mkdirSync(realPublic);
fs.symlinkSync(realWorkspace, link, "dir");
fs.symlinkSync(realPublic, privateLink, "dir");
process.env.CCAPP_DATA_DIR = path.join(pool, "synthetic-data");
CFG.workspace = link;
after(() => {
  CFG.workspace = oldWorkspace;
  if (oldDataDir == null) delete process.env.CCAPP_DATA_DIR; else process.env.CCAPP_DATA_DIR = oldDataDir;
  fs.rmSync(link, { force: true });
  fs.rmSync(privateLink, { force: true });
  fs.rmSync(realParent, { recursive: true, force: true });
});

test("PathGuard-CE1 回归：软链工作区的词法与真实父目录都受保护", () => {
  assert.equal(fs.realpathSync(CFG.workspace), realWorkspace, "前提：工作区确实是软链");
  assert.equal(holdsPrivate(realWorkspace), true, "工作区自身仍受保护");
  assert.equal(isPrivate(realParent), false, "真实父目录自身仍是公共目录，不把它误报成 private");
  assert.equal(holdsPrivate(realParent), true, "realpath 后的祖先链必须认出真实父目录");
  assert.equal(isProtectedRoot(realParent), true, "整目录删除守卫拒绝真实父目录");
});

test("isProtectedRoot 同时检查 raw：私有目录里的软链指向公共目标也不能失去保护", () => {
  assert.equal(fs.realpathSync(privateLink), realPublic);
  assert.equal(isPrivate(realPublic), false);
  assert.equal(isPrivate(privateLink), true, "zoneOf 同时保留词法私有祖先");
  assert.equal(isProtectedRoot(privateLink), true);
});

test("Z3-P1-4：sym/.. 按 Linux 内核顺序解析，不能采用 JS realpath 的词法折叠结果", () => {
  const ws = fs.mkdtempSync(path.join(realWorkspace, "kernel-order-"));
  const priv = fs.mkdtempSync(path.join(CFG.home, "kernel-private-"));
  try {
    fs.mkdirSync(path.join(ws, "a")); fs.mkdirSync(path.join(priv, "inner"));
    const lexical = path.join(ws, "a", ".gateway-token");
    const secret = path.join(priv, ".gateway-token");
    fs.writeFileSync(lexical, "public"); fs.writeFileSync(secret, "synthetic-secret");
    fs.symlinkSync(path.join(priv, "inner"), path.join(ws, "a", "sym"), "dir");
    const probe = path.join(ws, "a", "sym") + "/../.gateway-token"; // 不用 path.join 拼 ..：它会提前做词法折叠
    const kernel = fs.realpathSync.native(probe);
    assert.equal(kernel, secret, "前提：内核先解 sym，再处理 ..");
    assert.notEqual(fs.realpathSync(probe), kernel, "前提：本机 JS realpath 与内核结果确实分叉");
    const directoryProbe = path.join(ws, "a", "sym") + "/..";
    assert.equal(fs.realpathSync.native(directoryProbe), priv);
    assert.equal(isProtectedRoot(directoryProbe), true, "isProtectedRoot 必须对原始 dir 解析，不能先 path.resolve 折掉 sym/..");
    const checked = safeFilePath(probe);
    assert.equal(checked.status, 403, `不能放行词法安全、实际指向私有文件的 ${JSON.stringify(checked)}`);
    assert.equal(zoneOf(probe), "private");
    const missingProbe = path.join(ws, "a", "sym") + "/../future/secret.txt";
    assert.equal(zoneOf(missingProbe), "private", "native realpath 遇不存在目标时，逐段回退也不能先折叠 sym/..");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(priv, { recursive: true, force: true });
  }
});

test("P2-17：共享存储根与普通一级子目录都按大小写不敏感保护", () => {
  assert.equal(isProtectedRoot("/Storage/EMULATED/0"), true);
  assert.equal(isProtectedRoot("/Storage/EMULATED/0/Custom"), true);
});

test("P2-17：pathBlocked 先归一化 /proc/./self/environ", () => {
  assert.equal(pathBlocked("/proc/./self/environ"), true);
});

test("P3：不存在的根也要经过软链父目录解析后再找真实祖先", () => {
  const old = CFG.workspace;
  CFG.workspace = path.join(link, "future-root");
  try {
    assert.equal(fs.existsSync(CFG.workspace), false);
    assert.equal(holdsPrivate(realParent), true);
  } finally { CFG.workspace = old; }
});

test("P3：工作区里指向不存在私有目录的悬空软链仍判 private", () => {
  const dangling = path.join(realWorkspace, "dangling-private");
  const ghost = path.join(CFG.home, "audit-pg-nonexistent-private-target");
  fs.symlinkSync(ghost, dangling, "dir");
  try {
    assert.equal(fs.existsSync(ghost), false);
    assert.equal(zoneOf(dangling), "private");
  } finally { fs.rmSync(dangling, { force: true }); }
});

test("P3：位于 home 的合法工作区软链仍豁免私有区，工作区根本身仍保护", () => {
  const workspaceLink = path.join(CFG.home, "audit-pg-valid-workspace-link");
  const file = path.join(realWorkspace, "legal-workspace-file.txt");
  fs.symlinkSync(realWorkspace, workspaceLink, "dir");
  fs.writeFileSync(file, "ok");
  const old = CFG.workspace;
  CFG.workspace = workspaceLink;
  try {
    assert.equal(zoneOf(path.join(workspaceLink, path.basename(file))), "workspace");
    assert.equal(safeFilePath(path.join(workspaceLink, path.basename(file))).file, file);
    assert.equal(isProtectedRoot(workspaceLink), true);
  } finally {
    CFG.workspace = old;
    fs.rmSync(workspaceLink, { force: true });
    fs.rmSync(file, { force: true });
  }
});
