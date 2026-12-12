// Bus / Queue-CE4 回归：FakeRes 不打开网络；权限事件使用 runner 临时状态。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { BOOT, onPublish, publish, routeBus } from "../gw/bus.mjs";
import { flushPend, runEmit, setPermMode } from "../gw/queue.mjs";
import { RUNS } from "../gw/runs.mjs";
import { SETTINGS } from "../gw/settings-store.mjs";

class FakeRes extends EventEmitter {
  constructor({ paused = true } = {}) {
    super(); this.destroyed = false; this.writableEnded = false; this.writableLength = 0;
    this.released = !paused; this.block = false; this.undefinedFrames = 0; this.bigFrames = 0; this.small = [];
  }
  writeHead() { return this; }
  write(chunk) {
    const b = Buffer.from(chunk);
    if (b.length < 300) {
      const s = b.toString("utf8"); this.small.push(s);
      if (s === "data: undefined\n\n") this.undefinedFrames++;
    }
    if (b.length > (17 << 20) && b.toString("utf8", 0, 100).includes('"type":"delta"')) this.bigFrames++;
    if (this.block) { this.writableLength += b.length; return false; }
    if (!this.released) { this.writableLength = Math.max(1, this.writableLength); return false; }
    this.writableLength = 0; return true;
  }
  release() { this.released = true; this.writableLength = 0; this.emit("drain"); }
  destroy() { if (this.destroyed) return; this.destroyed = true; this.emit("close"); }
}

const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
async function connect(path = "/api/events", options) {
  const res = new FakeRes(options), req = new EventEmitter();
  req.method = "GET"; req.headers = {};
  await routeBus(req, res, new URL(`http://fixture.invalid${path}`), "/api/events");
  return res;
}
function dataEvents(res) {
  const out = [];
  for (const s of res.small) {
    const m = /data: (\{[^\n]*\})\n\n/.exec(s);
    if (m) { try { out.push(JSON.parse(m[1])); } catch {} }
  }
  return out;
}
function idEvents(res) {
  const out = [];
  for (const s of res.small) {
    const m = /id: ([0-9a-z]+\.\d+)\ndata: (\{[^\n]*\})\n\n/.exec(s);
    if (m) { try { out.push({ id: m[1], seq: Number(m[1].split(".")[1]), ev: JSON.parse(m[2]) }); } catch {} }
  }
  return out;
}
async function ping(c) {
  const req = new EventEmitter(); req.method = "GET"; req.headers = {};
  let body = null;
  const res = { writeHead() {}, setHeader() {}, end(b) { body = JSON.parse(String(b)); } };
  await routeBus(req, res, new URL(`http://fixture.invalid/api/bus/ping?cid=${encodeURIComponent(c.__cid)}`), "/api/bus/ping");
  return body;
}

test("Queue-CE4 + Bus-CE2 回归：裁剪保留 run_start/init，固定快照不越界、不重复大事件", async () => {
  const id = "audit-bus-ce2";
  const run = { id, text: "audit", startedAt: Date.now(), ended: false, perms: null, pend: null,
    log: [{ type: "run_start", runId: id }, { type: "phase", phase: "boot", runId: id },
      { type: "init", sessionId: "s-audit", runId: id }, { type: "delta", text: "tail", runId: id }] };
  RUNS.set(id, run);
  const res = await connect();
  try {
    assert.equal(res.released, false, "前提：全量重放停在首帧，尚未读完旧 log");
    runEmit(run, { type: "delta", text: "x".repeat(17 << 20) });
    flushPend(run); // 真实 record() 同步越过 32 MiB，触发原地 splice
    const types = run.log.map((e) => e.type);
    assert.ok(types.includes("run_start") && types.includes("init"), "固定元数据不能被裁掉");
    assert.ok(types.includes("delta"));
    res.release();
    await settle();
    assert.equal(res.undefinedFrames, 0, "固定快照不再发生旧下标越界");
    assert.equal(res.bigFrames, 1, "新大事件只从增量队列出现一次");
    assert.equal(res.small.filter((s) => s.includes('"type":"run_start"')).length, 1);
    assert.equal(res.small.filter((s) => s.includes('"type":"init"')).length, 1);
    assert.equal(res.small.filter((s) => s.includes('"text":"tail"')).length, 1, "接收时的 last 仍重放一次");
    assert.ok(dataEvents(res).some((e) => e.type === "sync"));
  } finally { res.destroy(); RUNS.delete(id); }
});

test("Bus-CE3 回归：排水局部批计入 queued 与 8 MiB 总上限", async () => {
  const res = await connect("/api/events", { paused: false });
  try {
    await settle();
    res.block = true;
    publish({ type: "audit-bp-start", pad: "a".repeat(1024) }); // 直接写遇背压，进入 waitFirst
    publish({ type: "audit-bp-inflight", pad: "b".repeat(3 << 20) });
    res.writableLength = 0; res.emit("drain"); // 首帧排完，3 MiB 局部批开始写并再次背压
    await settle();
    publish({ type: "audit-bp-queued", pad: "c".repeat(3 << 20) });
    assert.equal(res.destroyed, false, "in-flight 3 MiB + queued 3 MiB 仍未越界");
    const pong = await ping(res);
    assert.equal(pong.attached, true);
    assert.ok(pong.queued > (6 << 20), `ping 必须计入局部批，实际 ${pong.queued}`);
    publish({ type: "audit-bp-overflow", pad: "d".repeat(3 << 20) });
    assert.equal(res.destroyed, true, "第三批使总量超过 8 MiB，必须断开");
  } finally { res.destroy(); }
});

test("Bus-CE3 回归：直接写按 writableLength + 新帧长度预判", async () => {
  const res = await connect("/api/events", { paused: false });
  try {
    await settle();
    res.writableLength = 8 << 20;
    publish({ type: "audit-direct-overflow" });
    assert.equal(res.destroyed, true, "已有 8 MiB 时连一个小帧也不能再塞入");
  } finally { res.destroy(); }
});

test("BusReplay P3 回归：序列化失败不占序号，同步重入的客户端与 ring 顺序一致", async () => {
  const res = await connect("/api/events", { paused: false });
  let replay = null;
  try {
    await settle();
    const base = idEvents(res).at(-1)?.seq;
    assert.ok(Number.isInteger(base));
    const bad = { type: "audit-circular" }; bad.self = bad;
    assert.throws(() => publish(bad), TypeError);
    const off = onPublish((ev) => { if (ev.type === "audit-outer") publish({ type: "audit-inner" }); });
    publish({ type: "audit-outer" });
    off();
    const live = idEvents(res).filter((x) => x.ev.type === "audit-outer" || x.ev.type === "audit-inner");
    assert.deepEqual(live.map((x) => x.ev.type), ["audit-outer", "audit-inner"]);
    assert.deepEqual(live.map((x) => x.seq), [base + 1, base + 2], "序列化异常没有留下序号空洞");

    replay = await connect(`/api/events?since=${BOOT}.${base}`, { paused: false });
    await settle();
    const restored = idEvents(replay).filter((x) => x.ev.type === "audit-outer" || x.ev.type === "audit-inner");
    assert.deepEqual(restored.map((x) => [x.seq, x.ev.type]), live.map((x) => [x.seq, x.ev.type]), "续传与实时客户端顺序相同");
  } finally { res.destroy(); if (replay) replay.destroy(); }
});

test("Bus-CE1 重放契约：perm_mode 携带各轮实际 runModes，受限定时轮次不提权", async () => {
  const previous = SETTINGS.permissionMode;
  const res = await connect("/api/events", { paused: false });
  let replay = null, permEvent = null;
  const ids = ["audit-bus-sched", "audit-bus-live"];
  const sched = { id: ids[0], sessionId: "s-audit-sched", text: "", startedAt: 1, perms: new Map(), log: [], permMode: "default", sched: { taskId: "t" }, setMode(m) { this.permMode = m; } };
  const live = { id: ids[1], sessionId: "s-audit-live", text: "", startedAt: 2, perms: new Map(), log: [], permMode: "default", setMode(m) { this.permMode = m; } };
  RUNS.set(ids[0], sched); RUNS.set(ids[1], live);
  try {
    await settle();
    const base = idEvents(res).at(-1)?.seq;
    const off = onPublish((ev) => { if (ev.type === "perm_mode") permEvent = ev; });
    const result = setPermMode("bypassPermissions");
    off();
    const expected = { [ids[0]]: "default", [ids[1]]: "bypassPermissions" };
    assert.deepEqual(result.runModes, expected);
    assert.deepEqual(permEvent?.runModes, expected);

    replay = await connect(`/api/events?since=${BOOT}.${base}`, { paused: false });
    await settle();
    const restored = dataEvents(replay).find((e) => e.type === "perm_mode" && e.runModes);
    assert.deepEqual(restored?.runModes, expected, "resume 不得丢掉每轮权威模式");
  } finally {
    SETTINGS.permissionMode = previous;
    for (const id of ids) RUNS.delete(id);
    res.destroy(); if (replay) replay.destroy();
  }
});
