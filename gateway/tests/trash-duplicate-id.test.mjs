import "../gw/queue.mjs";
// 同一会话 ID 被复制到多个项目目录时，删除/恢复必须覆盖全部副本，不能互相卡住。
import "../gw/config.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { CFG, PATHS } from "../gw/config.mjs";
import { NAMES, saveNames, routeSessions } from "../gw/sessions.mjs";
import { TRASH_HOOKS } from "../gw/runs.mjs";
import * as ops from "../gw/sessionops.mjs";

const fixtures = [], notified = [];
TRASH_HOOKS.push(notifiedHook);
function notifiedHook(id) { if (fixtures.some((f) => f.sid === id)) notified.push(id); }
after(() => {
  for (const f of fixtures) {
    for (const project of f.projects) fs.rmSync(path.join(PATHS.projects, project), { recursive: true, force: true });
    fs.rmSync(f.slot, { recursive: true, force: true });
    fs.rmSync(f.copyB, { recursive: true, force: true });
    delete NAMES[f.sid];
  }
  saveNames();
  const at = TRASH_HOOKS.indexOf(notifiedHook);
  if (at >= 0) TRASH_HOOKS.splice(at, 1);
});

function makeCopies(tag) {
  const sid = crypto.randomUUID(), projects = [`-duplicate-${tag}-a`, `-duplicate-${tag}-b`];
  const copyB = path.join(CFG.workspace, `copy-${tag}`), files = [], sides = [], originals = [];
  fs.mkdirSync(copyB, { recursive: true });
  const base = [
    { type: "user", sessionId: sid, uuid: crypto.randomUUID(), parentUuid: null, message: { role: "user", content: "same logical session" } },
    { type: "assistant", sessionId: sid, uuid: crypto.randomUUID(), message: { role: "assistant", content: [{ type: "text", text: "same answer" }] } },
  ];
  for (let i = 0; i < projects.length; i++) {
    files[i] = path.join(PATHS.projects, projects[i], sid + ".jsonl");
    sides[i] = path.join(PATHS.projects, projects[i], sid);
    fs.mkdirSync(sides[i], { recursive: true });
    const cwd = i ? copyB : CFG.workspace;
    originals[i] = base.map((e) => JSON.stringify({ ...e, cwd })).join("\n") + "\n";
    fs.writeFileSync(files[i], originals[i]);
    fs.writeFileSync(path.join(sides[i], "attachment.txt"), "attachment-" + i);
  }
  assert.notEqual(originals[0], originals[1], "夹具必须是内容不同的副本，不能只改文件名");
  const f = { sid, projects, copyB, files, sides, originals, slot: path.join(CFG.home, ".ccapp-trash", sid) };
  fixtures.push(f);
  return f;
}
function assertLive(f) {
  for (let i = 0; i < f.files.length; i++) {
    assert.equal(fs.readFileSync(f.files[i], "utf8"), f.originals[i]);
    assert.equal(fs.readFileSync(path.join(f.sides[i], "attachment.txt"), "utf8"), "attachment-" + i);
  }
}
function assertNoLive(f) {
  for (const p of [...f.files, ...f.sides]) assert.equal(fs.existsSync(p), false, p);
}
// 真实换名成功后立即退出，模拟崩溃；子进程只继承 runner 的临时 HOME。
function interrupt(f, action, destination) {
  const code = `import fs from 'node:fs';
    const ops = await import(${JSON.stringify(new URL("../gw/sessionops.mjs", import.meta.url).href)});
    const [sid, action, destination] = JSON.parse(process.argv[1]);
    const rename = fs.renameSync;
    fs.renameSync = (...args) => { const r = rename(...args); if (args[1] === destination) process.exit(97); return r; };
    await ops[action](sid); process.exit(98);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, JSON.stringify([f.sid, action, destination])], { encoding: "utf8", timeout: 8000 });
  assert.equal(r.status, 97, r.stderr || String(r.error ?? "没走到中断点"));
}

test("同号多项目副本：一起回收、一起恢复、彻底删除也覆盖全部副本", async () => {
  const f = makeCopies("normal");
  NAMES[f.sid] = "同号会话"; assert(saveNames());
  const deleted = ops.trashSession(f.sid);
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assertNoLive(f);
  assert.equal(ops.listTrash().filter((m) => m.id === f.sid).length, 1, "同一逻辑会话只占一个回收站条目");
  assert.equal(NAMES[f.sid], undefined);
  assert.deepEqual(notified, [f.sid]);

  assert.equal(ops.restoreSession(f.sid).ok, true);
  assertLive(f);
  assert.equal(NAMES[f.sid], "同号会话");
  assert.equal(fs.existsSync(f.slot), false);
  assert.deepEqual(notified, [f.sid], "恢复不能重放删除通知");

  assert.equal(ops.trashSession(f.sid).ok, true);
  assert.equal(await ops.purgeTrash([f.sid], { allowRebase: true }), 1);
  assert.equal(fs.existsSync(f.slot), false);
  assertNoLive(f);
});

test("多副本 moving 中断：恢复时按 inode 回滚全部副本，之后可重试", () => {
  const f = makeCopies("moving");
  const destination = path.join(f.slot, "copies", "1", f.sid + ".jsonl");
  interrupt(f, "trashSession", destination);
  assert.equal(fs.readFileSync(path.join(f.slot, "meta.json"), "utf8").includes('"phase":"moving"'), true);
  ops.recoverTrash({ hooks: false });
  assertLive(f);
  assert.equal(fs.existsSync(f.slot), false);
  assert.equal(ops.trashSession(f.sid).ok, true);
  assertNoLive(f);
  assert.equal(ops.restoreSession(f.sid).ok, true);
  assertLive(f);
});

test("多副本 restoring 中断：半截恢复先退回槽内，重试仍逐字节还原", () => {
  const f = makeCopies("restoring");
  assert.equal(ops.trashSession(f.sid).ok, true);
  const meta = JSON.parse(fs.readFileSync(path.join(f.slot, "meta.json"), "utf8"));
  const first = f.projects.indexOf(meta.tx.copies[0].project);
  assert.ok(first >= 0);
  interrupt(f, "restoreSession", f.files[first]);
  ops.recoverTrash({ hooks: false });
  assertNoLive(f);
  assert.equal(fs.existsSync(f.slot), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.slot, "meta.json"), "utf8")).tx.phase, "ready");
  assert.equal(ops.restoreSession(f.sid).ok, true);
  assertLive(f);
  assert.equal(fs.existsSync(f.slot), false);
});

test("多副本恢复遇到同号新记录：拒绝覆盖，彻底删除旧槽也保留新记录", async () => {
  const f = makeCopies("occupied");
  assert.equal(ops.trashSession(f.sid).ok, true);
  fs.mkdirSync(path.dirname(f.files[1]), { recursive: true });
  fs.writeFileSync(f.files[1], "new generation\n");
  assert.equal(ops.restoreSession(f.sid).error, "exists");
  assert.equal(fs.readFileSync(f.files[1], "utf8"), "new generation\n");
  assert.equal(await ops.purgeTrash([f.sid], { allowRebase: true }), 1);
  assert.equal(fs.readFileSync(f.files[1], "utf8"), "new generation\n");
  assert.equal(fs.existsSync(f.slot), false);
});

test("界面 DELETE 路由：同号双副本返回 200 并一起进入回收站", async () => {
  const f = makeCopies("route");
  const req = Object.assign(Readable.from([]), { method: "DELETE" });
  const u = new URL(`/api/session/${encodeURIComponent(f.sid)}`, "http://fixture.invalid");
  let code, body;
  await routeSessions(req, { writeHead(c) { code = c; }, end(b) { body = JSON.parse(b); } }, u, u.pathname);
  assert.equal(code, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assertNoLive(f);
  assert.equal(ops.listTrash().filter((m) => m.id === f.sid).length, 1);
});

test("多副本提交：copies 根与每个副本目录都执行 fsync", (t) => {
  const f = makeCopies("fsync");
  const open = fs.openSync, sync = fs.fsyncSync, fdPaths = new Map(), synced = new Set();
  t.mock.method(fs, "openSync", (p, ...args) => {
    const fd = open(p, ...args); fdPaths.set(fd, p); return fd;
  });
  t.mock.method(fs, "fsyncSync", (fd) => {
    synced.add(fdPaths.get(fd)); return sync(fd);
  });
  assert.equal(ops.trashSession(f.sid).ok, true);
  assert.ok(synced.has(path.join(f.slot, "copies")), "copies 根本身要 fsync");
  assert.ok(synced.has(path.join(f.slot, "copies", "1")), "额外副本目录要 fsync");
});

test("超过 64 份：任何正文移动之前拒绝，不能留下不可读回收站条目", () => {
  const sid = crypto.randomUUID(), dirs = [], files = [], slot = path.join(CFG.home, ".ccapp-trash", sid);
  try {
    for (let i = 0; i < 65; i++) {
      const dir = path.join(PATHS.projects, `-duplicate-overflow-${i}`);
      const file = path.join(dir, sid + ".jsonl");
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, "{}\n");
      dirs.push(dir); files.push(file);
    }
    assert.throws(() => ops.trashSession(sid), /Too many session copies/);
    for (const file of files) assert.equal(fs.existsSync(file), true, file);
    assert.equal(fs.existsSync(slot), false);
  } finally {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(slot, { recursive: true, force: true });
  }
});

test("copies 根是软链：彻底删除停下且绝不遍历槽外目录", async () => {
  const f = makeCopies("symlink");
  // 单副本旧布局本不会有 copies；额外出现的软链必须像旧版一样让收口停下。
  fs.rmSync(f.files[1]); fs.rmSync(f.sides[1], { recursive: true, force: true });
  assert.equal(ops.trashSession(f.sid).ok, true);
  const victim = path.join(CFG.home, `victim-${f.sid}`), nested = path.join(victim, "a", "b");
  const link = path.join(f.slot, "copies");
  fs.mkdirSync(nested, { recursive: true });
  fs.symlinkSync(victim, link, "dir");
  try {
    await assert.rejects(ops.purgeTrash([f.sid], { allowRebase: true }), /Trash slot still contains data/);
    assert.equal(fs.lstatSync(nested).isDirectory(), true);
    assert.equal(fs.lstatSync(path.join(victim, "a")).isDirectory(), true);
    fs.unlinkSync(link);
    assert.equal(await ops.purgeTrash([f.sid], { allowRebase: true }), 1);
    assert.equal(fs.lstatSync(nested).isDirectory(), true, "重试也不能删除槽外目录");
  } finally {
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link);
    fs.rmSync(victim, { recursive: true, force: true });
  }
});
