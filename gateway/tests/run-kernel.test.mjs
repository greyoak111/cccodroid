import test from "node:test";
import assert from "node:assert/strict";
import { HARNESS_PRIMITIVES, CAPABILITY_TRAITS, createExecutionPlan } from "../gw/harness-contract.mjs";
import { createHarnessRegistry } from "../gw/harness-registry.mjs";
import { createRunKernel } from "../gw/run-kernel.mjs";
import { createDriverEvents, PrivateEventSink } from "../gw/private-events.mjs";

function driver(id = "mock") {
  const calls = [], turns = [];
  return {
    id, calls, turns, traits: { readOnlyReview: true, toolPermissions: true },
    probe() { return { available: true }; },
    prepare(plan) { calls.push("prepare"); return plan; },
    acquire(plan) { calls.push("acquire"); return { plan, stream: createDriverEvents() }; },
    openSession(lease, binding) { calls.push("open"); lease.binding = binding; },
    events(lease) { calls.push("subscribe"); return lease.stream; },
    startTurn(lease, turn) { calls.push("start"); turns.push(lease); lease.stream.push({ type: "delta", text: turn.message }); },
    answerPermission(lease, a) { calls.push(["answer", lease.plan.runId, a]); return true; },
    setPermissionMode(lease, mode) { calls.push(["mode", lease.plan.runId, mode]); return true; },
    cancelTurn() { calls.push("cancel"); },
    drain() { calls.push("drain"); },
    release(lease, disposition) { calls.push(disposition); },
    dispose() { calls.push("dispose"); },
  };
}
const input = (harnessId = "mock", runId = "a") => ({ runId, harnessId, turn: { message: "hello" } });
const complete = (lease, result) => lease.stream.push({ type: "run_end", result });

test("原语和能力表固定，显式驱动选择、缺原语、未知能力与有条件的私有执行", async () => {
  assert.equal(new Set(HARNESS_PRIMITIVES).size, 12);
  assert.equal(new Set(CAPABILITY_TRAITS).size, 14);
  const registry = createHarnessRegistry();
  for (const name of HARNESS_PRIMITIVES) assert.throws(() => registry.register({ ...driver(), [name]: undefined }), /primitive/);
  assert.throws(() => registry.register({ ...driver(), traits: { imaginary: true } }), /invalid trait/);
  const d = driver();
  registry.register(d);
  assert.throws(() => registry.register(d), /duplicate/);
  assert.equal(registry.get("mock"), d);
  assert.deepEqual(registry.ids(), ["mock"]);
  assert.equal(createHarnessRegistry().get("mock"), undefined);
  const kernel = createRunKernel({ registry });
  assert.throws(() => kernel.start(input("missing")), /unregistered/);
  assert.throws(() => kernel.start({ ...input(), requiredTraits: ["nativeRollback"] }), /unsupported/);
  assert.throws(() => kernel.start({ ...input(), binding: { harnessId: "other" } }), /mismatch/);
  assert.throws(() => kernel.start({ ...input(), visibility: "pirvate" }), /visibility/);
  registry.register({ ...driver("public"), traits: {} });
  assert.throws(() => kernel.startPrivate(input("public")), /readOnlyReview/);
  assert.equal(registry.activeCount, 0);
  assert.deepEqual(d.calls, []);
  await registry.dispose();
  assert.deepEqual(d.calls, ["dispose"]);
  assert.throws(() => registry.register(d), /disposed/);
});

test("执行计划深拷贝冻结，拒绝函数、循环对象和不明需求", () => {
  const a = input();
  a.turn.history = [{ text: "before" }];
  const plan = createExecutionPlan(a);
  a.turn.history[0].text = "after";
  assert.equal(plan.turn.history[0].text, "before");
  assert.throws(() => { plan.turn.history.push({}); }, TypeError);
  assert.throws(() => createExecutionPlan({ ...a, requiredTraits: ["x"] }));
  assert.throws(() => createExecutionPlan({ ...a, doIt() {} }));
  a.self = a;
  assert.throws(() => createExecutionPlan(a));
});

test("同进程异构并发，先订阅、当场启动、逐轮权限与终态，旧句柄不得影响同名新轮", async () => {
  const left = driver("left"), right = driver("right");
  const registry = createHarnessRegistry([left, right]);
  const kernel = createRunKernel({ registry, maxParallel: 2 });
  const seen = [];
  const h1 = kernel.start(input("left", "one"), { onEvent: (e) => seen.push(e) });
  const h2 = kernel.start(input("right", "two"), { onEvent: (e) => seen.push(e) });
  assert.deepEqual(left.calls, ["prepare", "acquire", "subscribe", "open", "start"]);
  assert.deepEqual(right.calls, left.calls);
  assert.equal(registry.activeCount, 2);
  assert.throws(() => kernel.start(input("left", "three")), /busy/);
  assert.throws(() => createRunKernel({ registry }).start(input("left", "two")), /duplicate/);
  await assert.rejects(registry.dispose(), /active/);
  assert.equal(h1.answerPermission("allow"), true);
  assert.equal(h2.setPermissionMode("default"), true);
  assert.deepEqual(left.calls.at(-1), ["answer", "one", "allow"]);
  assert.deepEqual(right.calls.at(-1), ["mode", "two", "default"]);
  complete(right.turns[0], "ok");
  complete(right.turns[0], "duplicate");
  assert.deepEqual(await h2.done, { status: "completed", runId: "two", harnessId: "right", result: "ok" });
  const fresh = kernel.start(input("left", "two"));
  assert.equal(h2.cancel(), false);
  assert.equal(h2.answerPermission("stale"), false);
  assert.equal(right.turns[0].stream.push({ type: "delta", text: "late" }), false);
  complete(left.turns[1], "new");
  assert.equal((await fresh.done).result, "new");
  assert.equal(h1.cancel(), true);
  assert.equal(h1.cancel(), false);
  assert.equal((await h1.done).status, "cancelled");
  assert.deepEqual(left.calls.slice(-3), ["cancel", "drain", "discard"]);
  assert.deepEqual(right.calls.slice(-2), ["drain", "reuse"]);
  assert.equal(registry.activeCount, 0);
  assert.equal(seen.filter((e) => e.type === "run_end").length, 2);
  assert.ok(seen.every((e) => e.runId === (e.harnessId === "left" ? "one" : "two")));
});

test("拒绝租约重复占用，失败方不释放仍在执行的租约", async () => {
  const d = driver(), kernel = createRunKernel({ registry: createHarnessRegistry([d]) });
  const first = kernel.start(input());
  d.acquire = () => d.turns[0];
  const second = kernel.start(input("mock", "b"));
  assert.match((await second.done).error, /occupied/);
  assert.equal(d.calls.includes("discard"), false);
  complete(d.turns[0], "first");
  assert.equal((await first.done).result, "first");
});

test("错归属、缺末帧、同步启动失败、排空超时均失败收租，公共出口只见一次终态", async () => {
  for (const kind of ["runId", "harnessId", "visibility", "noEnd", "throw", "timeout"]) {
    const d = driver(), registry = createHarnessRegistry([d]);
    const kernel = createRunKernel({ registry, drainMs: 20 });
    d.startTurn = ({ stream }) => {
      if (kind === "noEnd") return stream.close();
      if (kind === "throw") throw new Error("start failed");
      if (kind === "timeout") { d.drain = () => new Promise(() => {}); return stream.push({ type: "run_end" }); }
      stream.push({ type: "delta", [kind]: "wrong", text: "not-mine" });
    };
    const seen = [];
    const outcome = await kernel.start(input(), { onEvent: (e) => seen.push(e) }).done;
    assert.equal(outcome.status, "failed", kind);
    assert.equal(d.calls.at(-1), "discard");
    assert.equal(registry.activeCount, 0);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].type, "run_end");
    assert.equal(seen[0].failed, true);
  }
});

test("外部取消覆盖未开始和已取得租约的窗口；迟到的 acquire 也要释放", async () => {
  const d = driver(), registry = createHarnessRegistry([d]);
  const kernel = createRunKernel({ registry });
  const cancelled = kernel.start(input(), { signal: AbortSignal.abort() });
  assert.equal((await cancelled.done).status, "cancelled");
  assert.deepEqual(d.calls, []);
  const controller = new AbortController();
  let release;
  d.acquire = () => new Promise((resolve) => { release = resolve; });
  const turn = kernel.start(input(), { signal: controller.signal });
  controller.abort();
  release({});
  assert.equal((await turn.done).status, "cancelled");
  assert.deepEqual(d.calls, ["prepare", "cancel", "drain", "discard"]);
  assert.equal(registry.activeCount, 0);
});

test("准备与会话打开期间取消，无需等待驱动返回，已授予的租约必须回收", async () => {
  for (const stage of ["prepare", "openSession"]) {
    const d = driver(), registry = createHarnessRegistry([d]);
    d[stage] = () => new Promise(() => {});
    const turn = createRunKernel({ registry }).startPrivate(input());
    assert.equal(turn.cancel(), true);
    assert.equal((await turn.done).status, "cancelled");
    assert.deepEqual(d.calls, stage === "prepare" ? [] : ["prepare", "acquire", "subscribe", "cancel", "drain", "discard"]);
    assert.equal(registry.activeCount, 0);
  }
});

test("私有单向结算不重复、更换属主失败；积压事件队列显式失败", async () => {
  const sink = new PrivateEventSink(input());
  assert.equal(sink.accept({ ...input("mock", "other"), type: "delta", text: "foreign" }), false);
  assert.equal(sink.accept({ ...input(), type: "delta", text: "mine" }), true);
  assert.equal(sink.settle({ ...input(), status: "completed" }), true);
  assert.equal(sink.settle({ ...input(), status: "failed" }), false);
  assert.equal((await sink.done).result.finalText, "mine");
  const stream = createDriverEvents({ maxPending: 1 });
  stream.push({ type: "delta" });
  assert.equal(stream.push({ type: "run_end" }), false);
  await assert.rejects(stream[Symbol.asyncIterator]().next(), /queue full/);
});

test("不响应取消的异步 acquire 限时退槽，迟到的租约只能丢弃", async () => {
  const d = driver(), registry = createHarnessRegistry([d]);
  let arrive;
  d.acquire = () => new Promise(resolve => { arrive = resolve; });
  const turn = createRunKernel({ registry, drainMs: 10 }).startPrivate(input());
  turn.cancel();
  assert.equal((await turn.done).status, "cancelled");
  assert.equal(registry.activeCount, 0);
  arrive({});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(d.calls, ["prepare", "cancel", "drain", "discard"]);
});

test("完整末帧后迭代器退订失败仍排空并丢弃，后续异常不覆盖首错", async () => {
  const d = driver();
  d.events = lease => ({
    [Symbol.asyncIterator]() {
      const it = lease.stream[Symbol.asyncIterator]();
      return { next: () => it.next(), return() { d.calls.push("return"); throw new Error("first: return"); } };
    },
  });
  d.drain = async () => { d.calls.push("drain"); throw new Error("second: drain"); };
  d.release = (_lease, mode) => { d.calls.push(mode); throw new Error("third: release"); };
  const registry = createHarnessRegistry([d]);
  const h = createRunKernel({registry}).start(input());
  complete(d.turns[0], "done");
  const result = await h.done;
  assert.equal(result.status, "failed");
  assert.equal(result.error, "first: return");
  assert.deepEqual(d.calls.slice(-3), ["return", "drain", "discard"]);
  assert.equal(registry.activeCount, 0);
});

for (const late of [false, true]) test("取消抛错仍排空并丢弃租约，迟到 acquire=" + late, async () => {
  const d = driver(), registry = createHarnessRegistry([d]);
  let arrive, observedDeadline;
  if (late) d.acquire = () => new Promise(resolve => { arrive = resolve; });
  d.cancelTurn = async () => { d.calls.push("cancel"); throw new Error("cancel failed"); };
  d.drain = (_lease, deadline) => {
    d.calls.push("drain");
    observedDeadline = deadline;
    return false;
  };
  const h = createRunKernel({registry,drainMs:15}).startPrivate(input());
  h.cancel();
  assert.equal((await h.done).status, "cancelled");
  if (late) {
    arrive({});
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(Number.isFinite(observedDeadline));
  assert.deepEqual(d.calls.slice(-3), ["cancel", "drain", "discard"]);
  assert.equal(registry.activeCount, 0);
});
