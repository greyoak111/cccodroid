// 同 SID 跨项目副本的书签身份：旧记录不猜副本，新操作精确落位。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { CFG, PATHS } from "../gw/config.mjs";
import { NEXT } from "../gw/http.mjs";

test("书签按 SID+project 隔离；B-only UUID 不能写进 A，旧歧义记录保留但不冒领", async () => {
  const sid = crypto.randomUUID(), projects = ["-bookmark-copy-a", "-bookmark-copy-b"];
  const uuids = [crypto.randomUUID(), crypto.randomUUID()];
  fs.writeFileSync(path.join(CFG.home, "ccapp-bookmarks.json"), JSON.stringify([
    { id: "legacy", sid, uuid: uuids[0], off: 0, para: 0, role: "user", excerpt: "legacy", at: 1 },
  ]));
  const { routeBookmarks } = await import("../gw/bookmarks.mjs?duplicate-id-bookmarks");
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://fixture.invalid");
    if ((await routeBookmarks(req, res, u, u.pathname)) === NEXT) res.writeHead(404).end();
  });
  await new Promise((ok, bad) => { srv.once("error", bad); srv.listen(0, "127.0.0.1", ok); });
  const origin = `http://127.0.0.1:${srv.address().port}`;
  const call = async (p, body) => {
    const r = await fetch(origin + p, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try {
    for (let i = 0; i < 2; i++) {
      const dir = path.join(PATHS.projects, projects[i]); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, sid + ".jsonl"), JSON.stringify({
        type: "user", sessionId: sid, uuid: uuids[i], parentUuid: null, cwd: CFG.workspace,
        message: { role: "user", content: "BOOKMARK_COPY_" + i },
      }) + "\n");
    }
    const query = "/api/bookmarks?session=" + sid;
    assert.equal((await call(query)).status, 409, "ID-only 会话内读取遇多副本必须拒绝");
    assert.deepEqual((await call(query + "&project=" + projects[0])).body.items, [], "旧歧义书签不得冒领给 A");

    const base = { session: sid, uuid: uuids[1], role: "user", head: "BOOKMARK_COPY_1" };
    assert.equal((await call("/api/bookmarks", base)).status, 409, "ID-only 新增遇多副本必须拒绝");
    assert.equal((await call("/api/bookmarks", { ...base, project: projects[0] })).status, 404, "B-only UUID 不得在 A 中认领");
    const madeB = await call("/api/bookmarks", { ...base, project: projects[1], excerpt: "explicit B" });
    assert.equal(madeB.status, 200);
    assert.equal(madeB.body.item.project, projects[1]);
    assert.equal(madeB.body.item.uuid, uuids[1]);
    const againB = await call("/api/bookmarks", { ...base, project: projects[1] });
    assert.equal(againB.body.item.id, madeB.body.item.id, "同一副本同一处仍去重");

    const madeA = await call("/api/bookmarks", { ...base, uuid: uuids[0], project: projects[0], excerpt: "explicit A" });
    assert.equal(madeA.status, 200);
    assert.equal(madeA.body.item.project, projects[0]);
    assert.equal((await call(query + "&project=" + projects[0])).body.items[0].id, madeA.body.item.id);
    assert.equal((await call(query + "&project=" + projects[1])).body.items[0].id, madeB.body.item.id);

    const all = await call("/api/bookmarks");
    assert.equal(all.status, 200);
    const legacy = all.body.items.find((b) => b.id === "legacy");
    assert.equal(legacy.ambiguous, true, "旧无 project 书签保留并标记歧义");
    assert.equal(legacy.project, "");
    assert.equal(all.body.items.find((b) => b.id === madeA.body.item.id).ambiguous, undefined);
    assert.equal(all.body.items.find((b) => b.id === madeB.body.item.id).ambiguous, undefined);
    assert.equal((await call("/api/bookmarks/del", { id: "legacy" })).body.removed, 1, "歧义旧书签仍可删除");
    assert.equal((await call("/api/bookmarks")).body.items.some((b) => b.id === "legacy"), false);
  } finally {
    await new Promise((ok) => srv.close(ok));
    for (const p of projects) fs.rmSync(path.join(PATHS.projects, p), { recursive: true, force: true });
  }
});
