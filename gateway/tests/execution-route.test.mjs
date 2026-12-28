import { PATHS } from "../gw/config.mjs";
import fs from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { captureExecutionRoute } from "../gw/execution-route.mjs";
import { modelAlias, modelScope, modelScopeKey } from "../gw/model-cache.mjs";
import { cachedModels, fetchModels, modelsCached, withWindows } from "../gw/models.mjs";
import { capabilities, setLastInit } from "../gw/caps.mjs";
import { claudeEnv, settingsArgs } from "../gw/claude.mjs";
import { contextWindowOf } from "../gw/stream.mjs";

const p = { id: "test-route", endpoint: "east", harnessId: "claude-code", model: "alias",
  baseUrl: "https://fixture.example.invalid", defaultModel: "alias", nativeModels: true };
const others = [
  { ...p, id: "another" }, { ...p, endpoint: "west" }, { ...p, harnessId: "another" }, { ...p, model: "other" },
];

test("四元组隔离 init、别名和学习窗口；多个 modelUsage 不借子代理的窗口", (t) => {
  const previous = fs.existsSync(PATHS.windows) ? fs.readFileSync(PATHS.windows) : null;
  t.after(() => previous ? fs.writeFileSync(PATHS.windows, previous) : fs.rmSync(PATHS.windows, { force: true }));
  const scope = modelScope(p);
  const init = { model: "full", tools: ["Read"], session_id: "hidden" };
  setLastInit(init, scope);
  init.tools.push("Write");
  assert.deepEqual(capabilities(scope).tools, ["Read"]);
  assert.equal(modelAlias(p), "full");
  const result = { modelUsage: { child: { contextWindow: 2048 }, full: { contextWindow: 4096 } } };
  assert.equal(contextWindowOf(result, p, p.model), 4096);
  const read = (x) => withWindows([{ id: x.model }], x)[0].context_window;
  assert.equal(read(p), 4096);
  assert.equal(JSON.parse(fs.readFileSync(PATHS.windows))[modelScopeKey(p)].context_window, 4096);
  for (const x of others) {
    assert.equal(capabilities(modelScope(x)).ready, false);
    assert.equal(modelAlias(x), undefined);
    assert.equal(read(x), undefined);
  }
});

test("同一接口清单只在对应的执行作用域命中", async () => {
  const fixture = (x) => ({ ...x, fallbackModels: [{ id: "alias", context_window: 1234 }] });
  await fetchModels(true, fixture(p));
  assert.equal(modelsCached(fixture(p)), true);
  for (const x of others) assert.equal(modelsCached(fixture(x)), false);
  assert.equal(cachedModels(fixture(p))[0].context_window, 1234);
});

test("并行租约各自固定上游、认证和独立 0600 文件，结束仅回收自己的文件", (t) => {
  const raw = { ...p, apiKey: "fixture-key-first", extraEnv: { API_TIMEOUT_MS: "111" } };
  const a = captureExecutionRoute(raw);
  t.after(a.release);
  assert.equal(a.matches(raw), true);
  raw.baseUrl = "https://another.example.invalid";
  raw.apiKey = "fixture-key-second";
  raw.extraEnv.API_TIMEOUT_MS = "222";
  const b = captureExecutionRoute(raw);
  t.after(b.release);
  assert.equal(a.matches(raw), false);
  assert.equal(a.keyOf(), "fixture-key-first");
  assert.deepEqual(Object.keys(a), ["scope"]);
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.scope) && Object.isFrozen(a.provider.extraEnv));
  assert.equal(claudeEnv({ route: a }).ANTHROPIC_BASE_URL, p.baseUrl);
  assert.equal(claudeEnv({ route: a }).API_TIMEOUT_MS, "111");
  assert.equal(claudeEnv({ route: b }).ANTHROPIC_BASE_URL, raw.baseUrl);
  assert.doesNotMatch(JSON.stringify([a, b, settingsArgs(raw, a), settingsArgs(raw, b)]), /fixture-key|example.invalid/);
  const x = a.helperFile(), y = b.helperFile();
  assert.notEqual(x, y);
  assert.equal(fs.statSync(x).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(x, "utf8"), a.keyOf());
  assert.equal(fs.readFileSync(y, "utf8"), b.keyOf());
  a.release();
  assert.equal(fs.existsSync(x), false);
  assert.throws(a.keyOf, /closed/);
  assert.equal(fs.existsSync(y), true);
});
