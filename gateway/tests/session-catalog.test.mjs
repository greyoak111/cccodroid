import test from "node:test";
import assert from "node:assert/strict";
import { HARNESS_PRIMITIVES } from "../gw/harness-contract.mjs";
import { createHarnessRegistry } from "../gw/harness-registry.mjs";
import { createSessionCatalog } from "../gw/session-catalog.mjs";

const driver = (id, traits) => ({ id, traits, ...Object.fromEntries(HARNESS_PRIMITIVES.map((key) => [key, () => {}])) });
const foreign = { publicSessionId: "shared", projectKey: "-a", harnessId: "mock", nativeSessionRef: "ref:/thread/42", generation: 1 };

test("未登记的旧会话原样直通；同号 Claude 副本按项目区分，不假定文件所在项目", () => {
  const registry = createHarnessRegistry(), catalog = createSessionCatalog({ registry });
  const sid = "old.id-1";
  for (const projectKey of ["", "-a", "-b"]) {
    assert.deepEqual(catalog.resolve(sid, projectKey), {
      publicSessionId: sid, harnessId: "claude-code", nativeSessionRef: sid, projectKey, generation: 0,
    });
    assert.equal(catalog.isClaude(sid, projectKey), true);
    assert.equal(catalog.supports(sid, "nativeHistory", projectKey), true);
  }
  assert.equal(catalog.revision, 0);
  assert.equal(catalog.supports(sid, "constructor"), false);
  registry.register(driver("claude-code", { modelDiscovery: true }));
  assert.equal(catalog.supports(sid, "nativeHistory"), false);
  assert.equal(catalog.supports(sid, "modelDiscovery"), true);
  const copy = { publicSessionId: sid, harnessId: "claude-code", nativeSessionRef: sid };
  catalog.bind({ ...copy, projectKey: "-a" });
  assert.equal(catalog.resolve(sid, "-b").generation, 0);
  catalog.bind({ ...copy, projectKey: "-b" });
  assert.throws(() => catalog.resolve(sid), /ambiguous_session/);
  for (const project of ["-a", "-b"]) assert.equal(catalog.resolve(sid, project).projectKey, project);
});

test("显式归属缺少驱动或项目不符时隔离，不得回落；注册后仍按原生引用和能力路由", async () => {
  const registry = createHarnessRegistry(), catalog = createSessionCatalog({ registry });
  const binding = catalog.bind(foreign);
  const sid = foreign.publicSessionId;
  assert.equal(catalog.isClaude(sid), false);
  assert.equal(catalog.supports(sid, "nativeHistory"), false);
  assert.throws(() => catalog.resolve(sid), /unregistered/);
  assert.throws(() => catalog.resolve(sid, "-b"), /project_mismatch/);
  registry.register(driver("mock", { nativeHistory: true }));
  assert.equal(catalog.resolve(sid), binding);
  assert.equal(catalog.supports(sid, "nativeHistory"), true);
  assert.equal(catalog.supports(sid, "modelDiscovery"), false);
  assert.equal(catalog.isClaude(sid), false);
  assert.equal(createSessionCatalog({ registry }).isClaude(sid), true);
  assert.equal(catalog.bind(foreign), binding);
  assert.equal(catalog.revision, 1);
  assert.throws(() => { binding.nativeSessionRef = "changed"; }, TypeError);
  assert.throws(() => catalog.bind({ ...foreign, nativeSessionRef: "another" }), /stale/);
  assert.throws(() => catalog.bind({ ...foreign, generation: 3, harnessId: "other" }), /conflict/);
  catalog.bind({ ...foreign, generation: 2, nativeSessionRef: "new-thread" });
  assert.equal(catalog.resolve(sid).nativeSessionRef, "new-thread");
  assert.throws(() => catalog.bind(foreign), /stale/);
  catalog.bind({ ...foreign, projectKey: "-b" });
  assert.throws(() => catalog.resolve(sid), /ambiguous/);
  assert.equal(catalog.supports(sid, "nativeHistory"), false);
  assert.equal(catalog.resolve(sid, "-a").generation, 2);
  assert.equal(catalog.resolve(sid, "-b").generation, 1);
  await registry.dispose();
  assert.throws(() => catalog.resolve(sid, "-a"), /unregistered/);
});

test("拒绝非法公共地址、代次和 Claude 别名，不把原生引用拿去拼文件名", () => {
  const catalog = createSessionCatalog();
  for (const publicSessionId of ["", ".", "..", "__proto__", "constructor", "a/b", {}, null]) {
    assert.throws(() => catalog.resolve(publicSessionId));
    assert.equal(catalog.isClaude(publicSessionId), false);
    assert.throws(() => catalog.bind({ ...foreign, publicSessionId }));
  }
  for (const projectKey of [".", "..", "a/b", "a\\b", "a\0b", 5]) assert.throws(() => catalog.bind({ ...foreign, projectKey }));
  for (const generation of [0, -1, 1.1, "2", Infinity]) assert.throws(() => catalog.bind({ ...foreign, generation }));
  assert.throws(() => catalog.bind({ ...foreign, harnessId: "claude-code" }), /Claude/);
  assert.throws(() => catalog.bind({ ...foreign, nativeSessionRef: "x\0y" }));
  assert.equal(catalog.revision, 0);
});
