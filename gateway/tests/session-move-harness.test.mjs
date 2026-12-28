import { CFG, PATHS } from "../gw/config.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { HARNESS_PRIMITIVES } from "../gw/harness-contract.mjs";
import { defaultRegistry } from "../gw/harness-registry.mjs";
import { defaultCatalog } from "../gw/session-catalog.mjs";
import { routeBookmarks } from "../gw/bookmarks.mjs";
import { moveSession, routeProjects } from "../gw/projects.mjs";

const file = path.join(CFG.home, "ccapp-bookmarks.json");
const sid = randomUUID(), legacy = randomUUID(), gone = randomUUID(), uuid = randomUUID();
const project = "-move-gates-" + sid, dir = path.join(PATHS.projects, project);
const foreign = { id: "foreign", sid, project, uuid, para: 0, role: "user", off: 0, at: 1, excerpt: "foreign" };
const fixture = "fixture-bookmarks";
const bind = (publicSessionId) => defaultCatalog.bind({ publicSessionId, projectKey: project, harnessId: fixture, nativeSessionRef: "opaque/" + publicSessionId });
const history = (id) => path.join(dir, id + ".jsonl");
let beforeFile;

before(() => {
  beforeFile = fs.existsSync(file) ? fs.readFileSync(file) : null;
  fs.mkdirSync(dir, { recursive: true });
  for (const id of [sid, legacy]) fs.writeFileSync(history(id), JSON.stringify({ type: "user", sessionId: id, uuid, cwd: CFG.workspace,
    message: { role: "user", content: "synthetic " + id } }) + "\n");
  fs.writeFileSync(file, JSON.stringify([foreign, { ...foreign, id: "legacy", sid: legacy }, { ...foreign, id: "gone", sid: gone }]));
  defaultRegistry.register({ id: fixture, traits: { nativeHistory: true, resumableSession: true },
    ...Object.fromEntries(HARNESS_PRIMITIVES.map((name) => [name, () => assert.fail("不应调用驱动 " + name)])) });
  bind(sid);
});
after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (beforeFile) fs.writeFileSync(file, beforeFile);
  else fs.rmSync(file, { force: true });
});

async function request(route, url, body) {
  const u = new URL(url, "http://fixture.invalid");
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method: body ? "POST" : "GET", headers: {} });
  const out = {};
  await route(req, { writeHead(code) { out.code = code; }, end(data) { out.body = JSON.parse(String(data)); } }, u, u.pathname);
  return out;
}
const unsupported = { code: 409, body: { error: "unsupported_harness" } };

test("异构会话即使支持 nativeHistory 且有同号 JSONL，也不能读写 Claude 书签或搬动记录", async () => {
  const original = fs.readFileSync(history(sid));
  for (const sourceProject of ["", project]) {
    const query = "/api/bookmarks?session=" + sid + "&project=" + sourceProject;
    assert.deepEqual(await request(routeBookmarks, query), unsupported);
    assert.deepEqual(await request(routeBookmarks, "/api/bookmarks", { session: sid, project: sourceProject, uuid }), unsupported);
    assert.throws(() => moveSession(sid, null, sourceProject), { message: "unsupported_harness", status: 409 });
    assert.deepEqual(await request(routeProjects, "/api/sessions/" + sid + "/move", { sourceProject }), unsupported);
  }
  assert.deepEqual(fs.readFileSync(history(sid)), original);
  assert.equal((await request(routeProjects, "/api/sessions/bad%2Fsid/move", { sourceProject: project })).code, 400);
  assert.throws(() => moveSession("../bad", null, project), /bad session/);
});

test("全局列表跳过异构记录，清理消失的 Claude 书签时仍保留被隐藏的行", async () => {
  const { code, body } = await request(routeBookmarks, "/api/bookmarks");
  assert.equal(code, 200);
  assert.equal(body.unreadable, undefined);
  assert.deepEqual(body.items.map((b) => b.id), ["legacy"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).map((b) => b.id), ["foreign", "legacy"]);
});

test("Claude 项目目录暂时不可读，返回的降级列表同样不能含异构书签", async (t) => {
  const access = fs.accessSync;
  t.mock.method(fs, "accessSync", (p, ...args) => {
    if (p === PATHS.projects) throw new Error("EIO");
    return access(p, ...args);
  });
  const { body } = await request(routeBookmarks, "/api/bookmarks");
  assert.equal(body.unreadable, true);
  assert.ok(body.items.some((b) => b.sid === legacy));
  assert.ok(body.items.every((b) => b.sid !== sid));
});

test("异步定位书签期间改绑异构驱动，拒绝写入旧消息", async (t) => {
  const late = randomUUID(), open = fs.promises.open;
  fs.copyFileSync(history(legacy), history(late));
  const original = fs.readFileSync(file);
  t.mock.method(fs.promises, "open", async (p, ...args) => {
    const fh = await open(p, ...args);
    if (p === history(late)) bind(late);
    return fh;
  });
  assert.deepEqual(await request(routeBookmarks, "/api/bookmarks", { session: late, project, uuid }), unsupported);
  assert.deepEqual(fs.readFileSync(file), original);
});
