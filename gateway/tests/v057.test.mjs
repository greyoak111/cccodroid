// #52 复测残留的网关一侧：认消息不猜、定时任务次数、读错不当空
import "../gw/config.mjs";   // 放最前：没走 scripts/test.mjs（没有临时 home）就在这里拦下，下面一行都不跑
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";

const home = process.env.CCAPP_HOME;
const proj = path.join(home, ".claude", "projects", "-v057");
fs.mkdirSync(proj, { recursive: true });

// 会话里 texts 依次是用户说的话，每句后面跟一条回答；可选 lead 造一条没有提问的回复
function session(texts, { lead = "" } = {}) {
  const sid = crypto.randomUUID(), L = [], uu = [], aa = [];
  let prev = null;
  if (lead) L.push({ type: "assistant", uuid: lead, parentUuid: null, sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: "前导回复" }] } });
  for (const t of texts) {
    const u = crypto.randomUUID(), a = crypto.randomUUID(); uu.push(u); aa.push(a);
    L.push({ type: "user", uuid: u, parentUuid: prev, sessionId: sid, message: { role: "user", content: t } });
    L.push({ type: "assistant", uuid: a, parentUuid: u, sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: "答" }] } });
    prev = a;
  }
  fs.writeFileSync(path.join(proj, sid + ".jsonl"), L.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return { sid, uu, aa };
}

// 起一个只挂某个路由的小服务，测完关掉
async function serve(route) {
  const srv = http.createServer(async (req, res) => { const u = new URL(req.url, "http://x"); await route(req, res, u, u.pathname); });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  after(() => srv.close());
  return (p, init) => fetch(`http://127.0.0.1:${srv.address().port}${p}`, init);
}

test("认消息：给了 uuid 只按 uuid；对不上就拒绝，不退回按原文猜（P1-2）", async () => {
  const { locateUserTurn } = await import("../gw/sessionops.mjs");
  const { sid, uu } = session(["同一句", "别的", "同一句", "同一句"]);
  assert.equal(locateUserTurn(sid, "同一句", 0, uu[2]).best, 2);
  const r = locateUserTurn(sid, "同一句", 0, crypto.randomUUID());
  assert.equal(r.ok, false);
  assert.equal(r.status, 409);
});

test("认消息：没 uuid 时同文好几条，条数恰好对上才认，对不上拒绝（P1-2）", async () => {
  const { locateUserTurn } = await import("../gw/sessionops.mjs");
  const { sid } = session(["同一句", "别的", "同一句", "同一句"]);
  assert.equal(locateUserTurn(sid, "同一句", 0).best, 3);
  assert.equal(locateUserTurn(sid, "同一句", 1).best, 2);
  assert.equal(locateUserTurn(sid, "同一句", 3).best, 0);
  const r = locateUserTurn(sid, "同一句", 2);    // 后面 2 条那轮是「别的」：以前会挑最接近的同文去猜
  assert.equal(r.ok, false);
  assert.match(r.message, /好几次|several/);
  assert.equal(locateUserTurn(sid, "别的", 9).best, 1, "只有一条同文：条数不准也是它");
  assert.equal(locateUserTurn(sid, "没说过", 0).ok, false);
});

test("分页历史：回复 uuid 精确认轮；找不到、冲突或没有前驱都拒绝", async () => {
  const { locateUserTurn } = await import("../gw/sessionops.mjs");
  const { sid, uu, aa } = session(["同一句", "同一句", "同一句"]);
  const r = locateUserTurn(sid, "", 0, "", false, aa[1]);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.best, 1, "不能靠三条相同原文猜轮次");
  assert.equal(locateUserTurn(sid, "同一句", 0, "", false, crypto.randomUUID()).status, 409, "回复对不上不能退回原文");
  assert.equal(locateUserTurn(sid, "", 0, crypto.randomUUID(), false, aa[1]).status, 409, "两个 uuid 冲突时 fail closed");
  const lead = crypto.randomUUID(), orphan = session(["后来的问题"], { lead });
  assert.equal(locateUserTurn(orphan.sid, "", 0, "", false, lead).status, 409, "不能选回复之后的提问");
});

test("分页历史：fork 路由只按 replyUuid 保留目标轮", async () => {
  const { routeSessions } = await import("../gw/sessions.mjs");
  const go = await serve(routeSessions);
  const { sid, aa } = session(["同一句", "同一句", "同一句"]);
  const res = await go(`/api/session/${sid}/fork`, { method: "POST", body: JSON.stringify({ replyUuid: aa[1] }) });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const r = JSON.parse(text);
  assert.equal(r.kept, 2);
  assert.equal(r.total, 3);
  const lines = fs.readFileSync(path.join(proj, r.id + ".jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 4, "两轮提问 + 回复");
  assert.ok(lines.every((l) => l.sessionId === r.id));
});

test("分页历史：删除回复也按 replyUuid 定位，不依赖 DOM 里的用户原文", async () => {
  const { deleteMessage } = await import("../gw/sessionops.mjs");
  const { sid, aa } = session(["同一句", "同一句", "同一句"]);
  const r = deleteMessage(sid, "", 0, "bot", "", aa[1]);
  assert.equal(r.ok, true, JSON.stringify(r));
  const lines = fs.readFileSync(path.join(proj, sid + ".jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.filter((l) => l.type === "user").length, 3, "只删回复，不动三轮提问");
  assert.deepEqual(lines.filter((l) => l.type === "assistant").map((l) => l.uuid), [aa[0], aa[2]]);
});

test("定时任务：直接调接口也不收 0 次、没日期的有效期（E10）", async () => {
  const { routeSched } = await import("../gw/sched.mjs");
  const go = await serve(routeSched);
  const post = (until) => go("/api/sched", { method: "POST", body: JSON.stringify({ name: "测", prompt: "测", until }) });
  for (const until of [{ kind: "count", count: 0 }, { kind: "count" }, { kind: "count", count: -2 }, { kind: "count", count: 1.5 }, { kind: "date" }, { kind: "date", date: "明天" }]) {
    const r = await post(until);
    assert.equal(r.status, 400, JSON.stringify(until));
  }
  const ok = await post({ kind: "count", count: 3 });
  assert.equal(ok.status, 200);
  const { task } = await ok.json();
  assert.equal(task.until.count, 3);
  await go("/api/sched/" + task.id, { method: "DELETE" });
});

test("项目指令：读不了（不是「没有」）报 500，不当成空的（E06）", async () => {
  const { routeProjects } = await import("../gw/projects.mjs");
  const go = await serve(routeProjects);
  const dir = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "instr-"));
  const r = await go("/api/projects", { method: "POST", body: JSON.stringify({ name: "指令测", mode: "dir", path: dir }) });
  assert.equal(r.status, 200, await r.clone().text());
  const id = (await r.json()).project.id;
  let g = await (await go(`/api/projects/${id}/instr`)).json();
  assert.deepEqual(g, { text: "", exists: false });
  fs.mkdirSync(path.join(dir, "CLAUDE.md"));     // 不是普通文件：和没权限一样是「读不了」（v0513b 起不跟软链、不读目录，报 409）
  const bad = await go(`/api/projects/${id}/instr`);
  assert.ok(bad.status >= 400 && bad.status !== 404, String(bad.status));
  fs.rmdirSync(path.join(dir, "CLAUDE.md"));
  // 软链：读不出它指向的文件，保存也不会写穿过去（审查 v0513b 低-13）
  const target = path.join(process.env.CCAPP_HOME, "secret-target.json");
  fs.writeFileSync(target, "{\"k\":\"v\"}");
  fs.symlinkSync(target, path.join(dir, "CLAUDE.md"));
  const viaLink = await go(`/api/projects/${id}/instr`);
  assert.equal(viaLink.status, 409);
  assert.ok(!(await viaLink.text()).includes("\"k\""));
  const put = await go(`/api/projects/${id}/instr`, { method: "PUT", body: JSON.stringify({ text: "盖掉" }) });
  assert.equal(put.status, 409);
  assert.equal(fs.readFileSync(target, "utf8"), "{\"k\":\"v\"}");
  fs.rmSync(path.join(dir, "CLAUDE.md"));
  fs.writeFileSync(path.join(dir, "CLAUDE.md"), "规矩\n");
  g = await (await go(`/api/projects/${id}/instr`)).json();
  assert.equal(g.text, "规矩\n");
  await go(`/api/projects/${id}`, { method: "DELETE", body: "{}" });
});

test("新建项目预览：已有同名目录时给出 -2（E13）", async () => {
  const { routeProjects } = await import("../gw/projects.mjs");
  const go = await serve(routeProjects);
  const name = "where-" + Date.now().toString(36);
  const p1 = (await (await go("/api/projects/where?name=" + name)).json()).path;
  assert.equal(path.basename(p1), name);
  fs.mkdirSync(p1, { recursive: true });
  const p2 = (await (await go("/api/projects/where?name=" + name)).json()).path;
  assert.equal(path.basename(p2), name + "-2");
  fs.rmdirSync(p1);
});

test("记账：账本读不了报错，不装成「没有记录」（D-07）", async () => {
  const { readLedger } = await import("../gw/claude.mjs");
  const old = process.env.CCAPP_LEDGER;
  const dir = fs.mkdtempSync(path.join(process.env.CCAPP_TMP || home, "ledger-"));
  try {
    process.env.CCAPP_LEDGER = path.join(dir, "nope.jsonl");
    assert.deepEqual(readLedger(), []);
    process.env.CCAPP_LEDGER = dir;               // 是个目录：EISDIR
    assert.throws(() => readLedger());
  } finally { if (old == null) delete process.env.CCAPP_LEDGER; else process.env.CCAPP_LEDGER = old; }
});

test("点停止：车道记成挂起（run.mjs 收尾退回队首的插话据此也挂起），排着的也挂起（P2-3）", async () => {
  const { holdLane, QUEUE } = await import("../gw/queue.mjs");
  const sid = crypto.randomUUID(), run = { lane: "lane-v057", sessionId: sid };
  QUEUE.push({ id: "q-v057", message: "排着的", sessionId: sid });
  try {
    holdLane(run);
    assert.equal(run.laneHeld, true);
    assert.equal(QUEUE.find((q) => q.id === "q-v057").held, true);
  } finally { QUEUE.splice(QUEUE.findIndex((q) => q.id === "q-v057"), 1); }
});
