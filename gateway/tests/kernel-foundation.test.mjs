import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { assertHarnessDriver } from "../gw/harness-contract.mjs";
import { createHarnessRegistry } from "../gw/harness-registry.mjs";
import { createDriverEvents } from "../gw/private-events.mjs";
import { createRunKernel } from "../gw/run-kernel.mjs";

const plan = { runId: "r", harnessId: "fixture", turn: {} };

function fixture() {
  const calls = [];
  const driver = {
    id: plan.harnessId, traits: { toolPermissions: true },
    probe() { return { available: true }; },
    prepare(input) { return input; },
    acquire() { return { stream: createDriverEvents() }; },
    events(lease, forward) {
      lease.forward = forward;
      const it = lease.stream[Symbol.asyncIterator]();
      return {
        [Symbol.asyncIterator]() { return this; },
        next() { calls.push("next"); return it.next(); },
        return() { calls.push("return"); return it.return(); },
      };
    },
    openSession() { calls.push("open"); },
    startTurn() { calls.push("start"); },
    answerPermission() { return false; },
    setPermissionMode() { return true; },
    cancelTurn() { calls.push("cancel"); },
    drain() { calls.push("drain"); return true; },
    release(_lease, disposition) { calls.push(disposition); },
    dispose() {},
  };
  const registry = createHarnessRegistry([driver]);
  return { driver, registry, calls, kernel: createRunKernel({ registry, drainMs: 20 }) };
}

test("openSession 的同步回调与异步首帧均可达，收到首帧后才完成握手", { timeout: 2000 }, async () => {
  const { driver, kernel, calls } = fixture();
  const ack = Promise.withResolvers();
  const seen = [];
  driver.openSession = (lease) => {
    calls.push("open");
    lease.forward({ type: "hello" });
    lease.stream.push({ type: "session" });
    return ack.promise;
  };
  driver.startTurn = ({ stream }) => {
    calls.push("start");
    stream.push({ type: "run_end" });
  };
  const handle = kernel.start(plan, { onEvent(event) {
    seen.push(event.type);
    if (event.type === "session") ack.resolve();
  } });
  assert.deepEqual(calls, ["next", "open"]);
  assert.deepEqual(seen, ["hello"]);
  assert.equal(handle.setPermissionMode("default"), false);
  assert.equal((await handle.ready).ok, true);
  assert.equal((await handle.done).status, "completed");
  assert.deepEqual(seen, ["hello", "session", "run_end"]);
  assert.deepEqual(calls.slice(-3), ["return", "drain", "reuse"]);
});

test("打开失败、取消、握手流提前终止均退订并回收，迟到异常与帧不得外溢", { timeout: 2000 }, async () => {
  for (const kind of ["throw", "reject", "abort", "stream", "end"]) {
    const { driver, registry, kernel, calls } = fixture();
    const pending = Promise.withResolvers();
    const seen = [];
    let forward;
    driver.openSession = (lease) => {
      forward = lease.forward;
      if (kind === "throw") {
        lease.stream.fail(new Error("concurrent failure"));
        throw new Error("open failed");
      }
      if (kind === "reject") return Promise.reject(new Error("open failed"));
      if (kind === "stream") lease.stream.fail(new Error("lost connection"));
      if (kind === "end") lease.stream.push({ type: "run_end" });
      return pending.promise;
    };
    const handle = kernel.start(plan, { onEvent: e => seen.push(e.type) });
    if (kind === "abort") handle.cancel();
    assert.equal((await handle.ready).ok, false, kind);
    assert.equal((await handle.done).status, kind === "abort" ? "cancelled" : "failed", kind);
    if (kind === "abort") pending.reject(new Error("late failure"));
    else pending.resolve();
    forward({ type: "late" });
    await setImmediate();
    assert.deepEqual(calls, ["next", "cancel", "return", "drain", "discard"], kind);
    assert.deepEqual(seen, ["run_end"], kind);
    assert.equal(registry.activeCount, 0);
  }
});

for (const immediate of [false, true]) test("握手期流终止不得启动或复用租约，openSession " +
  (immediate ? "立即兑现" : "同步返回"), { timeout: 2000 }, async () => {
  for (const kind of ["end", "fail", "close", "hello-end", "wrapped"]) {
    const { driver, registry, kernel, calls } = fixture();
    const seen = [];
    if (kind === "wrapped") {
      const events = driver.events;
      driver.events = (...args) => {
        const stream = events(...args);
        return { ...stream, next: async () => stream.next() };
      };
    }
    driver.openSession = ({ stream }) => {
      calls.push("open");
      if (kind === "hello-end") stream.push({ type: "session" });
      if (kind === "fail") stream.fail(new Error("handshake failed"));
      else if (kind === "close") stream.close();
      else stream.push({ type: "run_end", result: "premature" });
      if (immediate) return Promise.resolve();
    };
    const handle = kernel.start(plan, { onEvent: event => seen.push(event) });
    assert.equal(handle.setPermissionMode("default"), false, kind);
    assert.equal((await handle.ready).ok, false, kind);
    assert.equal((await handle.done).status, "failed", kind);
    assert.ok(!calls.includes("start"), kind);
    assert.deepEqual(calls.slice(-4), ["cancel", "return", "drain", "discard"], kind);
    assert.equal(seen.filter(event => event.type === "run_end").length, 1);
    assert.equal(seen.at(-1).failed, true);
    assert.equal(seen.at(-1).result, undefined);
    assert.equal(registry.activeCount, 0);
  }
});

test("权限模式同步和异步拒绝、错误原样传递，收尾后禁止下发", async () => {
  const { driver, kernel } = fixture();
  const handle = kernel.start(plan);
  for (const result of [true, false, { ok: false, reason: "declined" }]) {
    driver.setPermissionMode = () => result;
    assert.equal(handle.setPermissionMode("default"), result);
    driver.setPermissionMode = async () => result;
    assert.equal(await handle.setPermissionMode("default"), result);
  }
  driver.setPermissionMode = () => { throw new Error("sync rejection"); };
  assert.throws(() => handle.setPermissionMode("default"), /sync rejection/);
  driver.setPermissionMode = async () => { throw new Error("async rejection"); };
  await assert.rejects(handle.setPermissionMode("default"), /async rejection/);
  handle.cancel();
  await handle.done;
  assert.equal(handle.setPermissionMode("default"), false);
});

test("超时退槽后只清理迟到的独占租约，异常不外溢，不影响同名新轮", { timeout: 2000 }, async () => {
  for (const kind of ["late", "occupied", "reject"]) {
    const { driver, kernel, registry } = fixture();
    const pending = Promise.withResolvers();
    const current = driver.acquire();
    const cleanup = [];
    driver.acquire = () => pending.promise;
    const old = kernel.start(plan);
    old.cancel();
    assert.equal((await old.done).status, "cancelled");
    assert.equal(registry.activeCount, 0);
    driver.acquire = () => current;
    const fresh = kernel.start(plan);
    driver.cancelTurn = lease => { cleanup.push(["cancel", lease]); throw new Error("cancel failed"); };
    driver.drain = async lease => { cleanup.push(["drain", lease]); throw new Error("drain failed"); };
    driver.release = async (lease, mode) => { cleanup.push([mode, lease]); throw new Error("release failed"); };
    const late = { id: "late" };
    if (kind === "reject") pending.reject(new Error("acquire failed"));
    else pending.resolve(kind === "occupied" ? current : late);
    await setImmediate();
    assert.deepEqual(cleanup, kind === "late" ? [["cancel", late], ["drain", late], ["discard", late]] : []);
    assert.equal(registry.activeCount, 1);
    driver.drain = () => true;
    driver.release = () => {};
    current.stream.push({ type: "run_end" });
    assert.equal((await fresh.done).status, "completed");
  }
});

test("能力只接受 true 或自有 supported:true，方法、空对象和拒绝声明不启用", () => {
  const { driver } = fixture();
  const traits = {
    nativeHistory: { supported: true, version: 1, archiveView() {} }, liveInput: true,
    residentPool: false, historyFork: {}, readOnlyReview: { supported: false },
    toolPermissions: { answerPermission() {} }, usageReceipts: Object.create({ supported: true }),
  };
  const registry = createHarnessRegistry([{ ...driver, traits }]);
  traits.readOnlyReview.supported = true;
  for (const name of Object.keys(traits)) {
    assert.equal(registry.supports(driver.id, name), ["liveInput", "nativeHistory"].includes(name), name);
  }
  assert.throws(() => createRunKernel({ registry }).startPrivate(plan), /unsupported trait/);
  for (const invalid of [1, "yes", null, [], { supported: 1 }, { supported: "true" },
    { get supported() { throw new Error("unexpected getter"); } }]) {
    assert.throws(() => assertHarnessDriver({ ...driver, traits: { nativeHistory: invalid } }), /invalid trait/);
  }
});
