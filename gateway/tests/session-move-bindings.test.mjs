// 每次 boot 重新加载同一临时 HOME，既检查进程内绑定，也验证重启后读取的是已提交的两份表。
import { CFG } from "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { projectSlug } from "../gw/project-store.mjs";
import { sessionMoveJournal } from "../gw/sessionmove.mjs";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(CFG.workspace, "move-bindings-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ws = path.join(home, "workspace"), projects = path.join(home, ".claude", "projects");
  fs.mkdirSync(ws);
  const from = "-old-project", to = projectSlug(fs.realpathSync(ws)), sid = randomUUID(), uuid = randomUUID();
  const src = path.join(projects, from, sid + ".jsonl"), dst = path.join(projects, to, sid + ".jsonl");
  fs.mkdirSync(path.dirname(src), { recursive: true });
  const row = (id) => JSON.stringify({ type: "user", sessionId: sid, uuid: id, cwd: "/old/project",
    message: { role: "user", content: "synthetic " + id } }) + "\n";
  const head = row(randomUUID());
  fs.writeFileSync(src, head + row(uuid));
  const models = path.join(home, "ccapp-session-models.json"), bookmarks = path.join(home, "ccapp-bookmarks.json");
  const pin = { model: "source-model", effort: "high", provider: null, at: 100 };
  const item = { id: "source-bookmark", sid, project: from, uuid, off: Buffer.byteLength(head), para: 0, role: "user", excerpt: "source", at: 100 };
  fs.writeFileSync(models, JSON.stringify({ [sid + "\0" + from]: pin }));
  fs.writeFileSync(bookmarks, JSON.stringify([item]));
  return { home, ws, from, to, sid, uuid, src, dst, models, bookmarks, item, pin, journal: sessionMoveJournal(src, dst) };
}

function boot(f, code, status = 0) {
  const { home, ws } = f;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { moveSession } from "./gateway/gw/projects.mjs";
    import { setSessModel, sessModel } from "./gateway/gw/sessmodel.mjs";
    import { routeBookmarks } from "./gateway/gw/bookmarks.mjs";
    import { findLineOffset } from "./gateway/gw/transcript.mjs";
    const { from, to, sid, uuid, src, dst, models, bookmarks, journal, item } = ${JSON.stringify(f)};
    async function list(project) {
      const u = new URL("http://fixture.invalid/api/bookmarks");
      if (project) { u.searchParams.set("session", sid); u.searchParams.set("project", project); }
      const res = { writeHead(code) { assert.equal(code, 200); }, end(data) { this.value = JSON.parse(data); } };
      await routeBookmarks({ method: "GET" }, res, u, u.pathname);
      return res.value.items;
    }
    ${code}
  `], { encoding: "utf8", timeout: 15000,
    env: { ...process.env, HOME: home, CCAPP_HOME: home, CCAPP_WORKSPACE: ws, CCAPP_TMP: home, CCAPP_TEST: "1" } });
  assert.equal(result.status, status, result.error?.message || result.stderr || result.stdout);
}

const verify = (model = "source-model") => `
  assert.equal(fs.existsSync(src), false);
  assert.ok(fs.existsSync(dst));
  assert.equal(fs.existsSync(journal), false);
  assert.equal(sessModel(sid, from), null);
  assert.equal(sessModel(sid, to).model, ${JSON.stringify(model)});
  assert.equal(sessModel(sid, to).effort, "high");
  assert.deepEqual(await list(from), []);
  const moved = { ...item, project: to, off: -1 };
  assert.deepEqual(await list(to), [moved]);
  const all = await list();
  assert.equal(all.length, 1);
  assert.equal(all[0].id, item.id);
  assert.equal(all[0].project, to);
  const off = await findLineOffset(dst, moved.uuid);
  assert.ok(off > 0 && off !== item.off, "改写 cwd 后 UUID 应能重定位");
`;

test("省略源项目时取真实源目录，模型与书签在本轮和重启后都跟到目标", (t) => {
  const f = fixture(t);
  boot(f, `
    assert.deepEqual(await list(from), [item]);
    assert.equal(sessModel(sid, from).model, "source-model");
    setSessModel(sid, { effort: "high" }, null, from);
    assert.equal(moveSession(sid, null).project, to);
    ${verify()}
  `);
  boot(f, verify());
});

test("删源、提交模型、提交书签三个断点重启，重复恢复只迁移一次", (t) => {
  for (const phase of ["source", "model", "bookmark"]) {
    const f = fixture(t);
    boot(f, `
      const phase = ${JSON.stringify(phase)};
      if (phase === "source") setSessModel(sid, { model: "pending-model" }, null, from);
      const rm = fs.rmSync, rename = fs.renameSync;
      fs.rmSync = (file, ...args) => {
        rm(file, ...args);
        if (phase === "source" && file === src) process.exit(97);
      };
      fs.renameSync = (file, dest) => {
        rename(file, dest);
        if ((phase === "model" && dest === models) || (phase === "bookmark" && dest === bookmarks)) process.exit(97);
      };
      moveSession(sid, null, from);
    `, 97);
    assert.ok(fs.existsSync(f.journal));
    const expected = verify(phase === "source" ? "pending-model" : "source-model");
    boot(f, `
      assert.ok(moveSession(sid, null, ${phase === "source" ? '""' : "from"}).ok);
      assert.ok(moveSession(sid, null).same);
      ${expected}
    `);
    boot(f, expected);
  }
});

test("任一表提交失败不清事务，重试保留目标已有同段书签与新钉选", (t) => {
  for (const file of ["models", "bookmarks"]) {
    const f = fixture(t);
    boot(f, `
      const rename = fs.renameSync;
      fs.renameSync = (src, dst) => {
        if (dst === ${file}) throw Object.assign(new Error("full"), { code: "ENOSPC" });
        rename(src, dst);
      };
      assert.throws(() => moveSession(sid, null, from), /没保存上/);
      assert.ok(fs.existsSync(journal));
      assert.deepEqual(await list(from), [item]);
      if (${file} === models) assert.equal(sessModel(sid, from).model, "source-model");
    `);
    const rows = JSON.parse(fs.readFileSync(f.models));
    rows[f.sid + "\0" + f.to] = { ...f.pin, model: "new-model", at: 200 };
    rows[f.sid + "\0-other"] = { ...f.pin, model: "other" };
    fs.writeFileSync(f.models, JSON.stringify(rows));
    const newer = { ...f.item, id: "new", project: f.to, excerpt: "newer", at: 200 };
    const other = { ...f.item, id: "other", project: "-other" };
    fs.writeFileSync(f.bookmarks, JSON.stringify([f.item, newer, other]));
    boot(f, `
      assert.ok(moveSession(sid, null, from).ok);
      assert.equal(sessModel(sid, to).model, "new-model");
      assert.equal(sessModel(sid, "-other").model, "other");
      assert.equal(sessModel(sid, from), null);
      assert.equal(fs.existsSync(journal), false);
    `);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.bookmarks)), [newer, other]);
  }
});
