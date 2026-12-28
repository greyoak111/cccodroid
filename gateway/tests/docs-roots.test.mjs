// 文件选择器侧边栏文件夹（gw/docs-roots.mjs）：校验只收共享存储目录、重叠/重复/受限目录拒绝、保存与读取
import "../gw/config.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { CFG } from "../gw/config.mjs";

const SHARED = path.join(CFG.home, "docs-shared-test");
process.env.CCAPP_DOCS_SHARED_ROOT = SHARED;
const CFG_FILE = path.join(CFG.home, "ccapp-docs-roots.json");
const QQ = path.join(SHARED, "Download", "QQ");
const WX = path.join(SHARED, "Download", "WeiXin");
const FILE_PATH = path.join(SHARED, "Download", "note.txt");

const { normalizeDocsRoots, readDocsRoots, routeDocsRoots, docsRootFile } = await import("../gw/docs-roots.mjs");

const call = async (method, url, body) => {
  const req = body === undefined ? { method } : Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method });
  const u = new URL(url, "http://x");
  const res = { code: 0, body: null, writeHead(c) { this.code = c; }, end(b) { this.body = b ? JSON.parse(String(b)) : null; } };
  const r = await routeDocsRoots(req, res, u, u.pathname);
  return { r, res };
};

before(() => {
  fs.mkdirSync(QQ, { recursive: true });
  fs.mkdirSync(WX, { recursive: true });
  fs.mkdirSync(path.join(SHARED, "Android", "data", "com.foo"), { recursive: true });
  fs.mkdirSync(path.join(SHARED, "Android", "obb"), { recursive: true });
  fs.writeFileSync(FILE_PATH, "x");
  fs.mkdirSync(path.join(CFG.home, "docs-private"), { recursive: true });
});
after(() => {
  fs.rmSync(SHARED, { recursive: true, force: true });
  fs.rmSync(path.join(CFG.home, "docs-private"), { recursive: true, force: true });
  fs.rmSync(CFG_FILE, { force: true });
  delete process.env.CCAPP_DOCS_SHARED_ROOT;
});

test("normalizeDocsRoots：规范化、默认标题、保留合法 id、分配新 id", () => {
  const canonQQ = fs.realpathSync(QQ), canonWX = fs.realpathSync(WX);
  const { roots } = normalizeDocsRoots([
    { path: path.join(SHARED, "Download", "..", "Download", "QQ") },
    { id: "dkeep", title: "  微信\u0007 ", path: WX },
  ]);
  assert.equal(roots.length, 2);
  assert.equal(roots[0].path, canonQQ);
  assert.equal(roots[0].title, "QQ", "默认标题用目录名");
  assert.match(roots[0].id, /^[A-Za-z0-9_-]{1,32}$/);
  assert.equal(roots[1].path, canonWX);
  assert.equal(roots[1].title, "微信", "标题去空白和控制字符");
  assert.equal(roots[1].id, "dkeep", "合法 id 保留");
  assert.notEqual(roots[0].id, "workspace");
});

test("normalizeDocsRoots：拒绝共享存储之外的路径、不存在的目录、文件、Android data/obb", () => {
  assert.throws(() => normalizeDocsRoots([{ path: path.join(CFG.home, "docs-private") }]), /不能添加应用私有目录或系统目录/);
  assert.throws(() => normalizeDocsRoots([{ path: "relative/dir" }]), /绝对路径/);
  assert.throws(() => normalizeDocsRoots([{ path: path.join(SHARED, "Download", "nope") }]), /这个文件夹不存在/);
  assert.throws(() => normalizeDocsRoots([{ path: FILE_PATH }]), /这个文件夹不存在/);
  assert.throws(() => normalizeDocsRoots([{ path: path.join(SHARED, "Android", "data", "com.foo") }]), /受系统限制/);
  assert.throws(() => normalizeDocsRoots([{ path: path.join(SHARED, "Android", "obb") }]), /受系统限制/);
  assert.equal(normalizeDocsRoots([{ path: SHARED }]).roots[0].title, "共享存储");
});

test("normalizeDocsRoots：重复路径、互相包含的路径、超过上限都拒绝", () => {
  assert.throws(() => normalizeDocsRoots([{ path: QQ }, { path: QQ }]), /已经在列表里/);
  assert.throws(() => normalizeDocsRoots([{ path: SHARED }, { path: QQ }]), /重叠/);
  assert.throws(() => normalizeDocsRoots([{ path: QQ }, { path: SHARED }]), /重叠/);
  const many = Array.from({ length: 21 }, (_, i) => ({ path: path.join(SHARED, "Download", "d" + i) }));
  assert.throws(() => normalizeDocsRoots(many), /最多添加 20 个文件夹/);
});

test("路由：GET 空列表；POST 保存并返回 /sdcard 显示路径；GET 读回；非法 POST 400 且不覆盖旧配置", async () => {
  assert.equal(docsRootFile(), CFG_FILE);
  let { res } = await call("GET", "/api/docs-roots");
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.roots, []);

  ({ res } = await call("POST", "/api/docs-roots", { roots: [{ title: "QQ 目录", path: QQ }, { path: WX }] }));
  assert.equal(res.code, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.roots.length, 2);
  assert.equal(res.body.roots[0].title, "QQ 目录");
  assert.equal(res.body.roots[0].display, "/sdcard/Download/QQ");
  assert.equal(res.body.roots[1].display, "/sdcard/Download/WeiXin");
  const saved = JSON.parse(fs.readFileSync(CFG_FILE, "utf8"));
  assert.equal(saved.roots[0].path, fs.realpathSync(QQ), "存盘的是真实路径");

  ({ res } = await call("GET", "/api/docs-roots"));
  assert.equal(res.body.roots.length, 2);
  assert.equal(readDocsRoots().length, 2);

  const before = fs.readFileSync(CFG_FILE, "utf8");
  ({ res } = await call("POST", "/api/docs-roots", { roots: [{ path: path.join(CFG.home, "docs-private") }] }));
  assert.equal(res.code, 400);
  assert.equal(res.body.ok, false);
  assert.match(res.body.message, /不能添加应用私有目录或系统目录/);
  assert.equal(fs.readFileSync(CFG_FILE, "utf8"), before, "非法请求不能动旧配置");

  ({ res } = await call("POST", "/api/docs-roots", { roots: "不是数组" }));
  assert.equal(res.code, 400);

  const other = await call("GET", "/api/other");
  assert.equal(typeof other.r, "symbol", "不归它管的路径返回 NEXT");
});

test("多用户共享目录推导、非普通文件防护与 cc-guard 敏感写入保护", async () => {
  const { judge } = await import("../guard/cc-guard.mjs");
  assert.match(judge("Write", { file_path: path.join(CFG.home, "ccapp-docs-roots.json"), content: "{}" })?.cat || "", /^prompt:/);
  assert.match(judge("Bash", { command: "echo '{}' > ~/ccapp-docs-roots.json" })?.cat || "", /^prompt:/);
  assert.match(judge("Bash", { command: "curl -s http://127.0.0.1:8790/api/docs-roots -d '{\"roots\":[]}'" })?.cat || "", /^prompt:/);
  assert.equal(judge("Read", { file_path: path.join(CFG.home, "ccapp-docs-roots.json") }), null, "只读配置不打扰");

  // 模拟 Android 多用户（如 user 10：CCAPP_SHARED=/storage/emulated/10/cccodroid）且无 CCAPP_DOCS_SHARED_ROOT
  const user10 = path.join(CFG.home, "emulated-10");
  const user10Cc = path.join(user10, "cccodroid");
  const user10Dl = path.join(user10, "Download");
  fs.mkdirSync(user10Cc, { recursive: true });
  fs.mkdirSync(user10Dl, { recursive: true });
  const prevOverride = process.env.CCAPP_DOCS_SHARED_ROOT;
  const prevShared = process.env.CCAPP_SHARED;
  try {
    delete process.env.CCAPP_DOCS_SHARED_ROOT;
    process.env.CCAPP_SHARED = user10Cc;
    const { roots } = normalizeDocsRoots([{ path: user10Dl }]);
    assert.equal(roots.length, 1);
    assert.equal(roots[0].path, fs.realpathSync(user10Dl));
  } finally {
    process.env.CCAPP_DOCS_SHARED_ROOT = prevOverride;
    if (prevShared === undefined) delete process.env.CCAPP_SHARED;
    else process.env.CCAPP_SHARED = prevShared;
    fs.rmSync(user10, { recursive: true, force: true });
  }

  // 配置文件若是目录或软链，readDocsRoots 安全返回空列表而不抛错或挂死
  fs.rmSync(CFG_FILE, { force: true });
  fs.mkdirSync(CFG_FILE, { recursive: true });
  assert.deepEqual(readDocsRoots(), []);
  fs.rmSync(CFG_FILE, { recursive: true, force: true });
});
