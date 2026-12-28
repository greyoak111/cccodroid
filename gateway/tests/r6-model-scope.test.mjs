// R6-03：目录可在同线路共享，回合能力、认证和别名结算仍按自己的作用域。
import { CFG, PATHS } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { onPublish } from "../gw/bus.mjs";
import { setLastInit, routeCaps } from "../gw/caps.mjs";
import { execIntent } from "../gw/execution-plan.mjs";
import { captureExecutionRoute } from "../gw/execution-route.mjs";
import { LOCAL_MODEL_DIRS } from "../gw/local-models.mjs";
import { cacheOf, dropModelCache, loadModelList, modelScope, modelScopeKey } from "../gw/model-cache.mjs";
import { cachedModels, fetchModels, modelsCached, withWindows } from "../gw/models.mjs";
import { applyProvider, providerById } from "../gw/providers.mjs";
import { startRun } from "../gw/run.mjs";
import { RUNS } from "../gw/runs.mjs";
import { SETTINGS } from "../gw/settings-store.mjs";
import { contextWindowOf } from "../gw/stream.mjs";

const directory = { id: "r6-directory", endpoint: "east", baseUrl: "https://r6.invalid", model: "" };
const populate = (p, rows) => loadModelList(p, true, false, async ({ keep }) => keep(rows, true, "remote"));

test("#08 300 型号在一个目录槽，租约反填空型号面板；强刷删掉的型号和其他线路不命中", async t => {
  const other = { ...directory, id: "before", model: "before" };
  await populate(other, [{ id: "before" }]);
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: "m" + i, context_window: 100000 + i }));
  const route = captureExecutionRoute(directory, { model: "m299" });
  t.after(route.release);
  await populate(route.provider, rows);
  const panel = cacheOf(directory);
  assert.equal(panel.list.length, 300);
  assert.equal(panel.ids.size, 300);
  for (const { id } of rows) assert.equal(cacheOf({ ...directory, model: id }), panel);
  assert.equal(modelsCached(other), true);
  assert.equal(cacheOf({ ...route.provider, endpointId: "west" }), undefined);
  assert.equal(cacheOf({ ...route.provider, harnessId: "other" }), undefined);
  assert.equal(cacheOf({ ...route.provider, modelsUrl: "https://r6.invalid/v1/models" }), undefined);

  let finish;
  const stale = loadModelList(route.provider, true, false, ({ keep }) => new Promise(resolve => {
    finish = () => resolve(keep(rows, true, "remote"));
  }));
  await populate(directory, rows.slice(0, -1));
  finish();
  await stale;
  assert.equal(cacheOf(directory).list.length, 299);
  assert.equal(cacheOf(route.provider), undefined);
  assert.equal(modelsCached({ ...directory, model: "m298" }), true);
  assert.equal(modelsCached(other), true);
});

test("#08 非默认租约先拉内嵌目录，面板复用；按目录合并不同型号并发拉取", async t => {
  const rows = ["a", "b"].map(id => ({ id, context_window: 128000 }));
  const p = { ...directory, modelsUrl: "data:application/json," + encodeURIComponent(JSON.stringify({ data: rows })) };
  const route = captureExecutionRoute(p, { model: "b" });
  t.after(route.release);
  await fetchModels(true, p, { route });
  assert.equal(cacheOf(p).source, "inline");
  assert.equal(cacheOf(p), cacheOf(route.provider));
  assert.equal(cacheOf({ ...p, model: "x" }), undefined);
  let requests = 0;
  const request = model => loadModelList({ ...p, model, endpoint: "west" }, false, false, async ({ keep }) => {
    requests++;
    await Promise.resolve();
    return keep([{ id: "a" }, { id: "b" }], true, "remote");
  });
  await Promise.all([request("a"), request("b")]);
  assert.equal(requests, 1);
});

test("#09 登录态静态清单在冷缓存即可用，保留原始合法请求，拒绝非法档位", async () => {
  dropModelCache();
  const p = providerById("anthropic"), model = "claude-opus-4-6";
  const intent = effort => execIntent({ provider: p.id, model, effort });
  assert.equal(modelsCached(p), false);
  assert.equal(intent("medium").effort, "medium");
  assert.equal(intent("xhigh").requestedEffort, "xhigh");
  assert.equal(intent("xhigh").effort, "high");
  assert.equal(intent("bogus").requestedEffort, "");
  assert.deepEqual(cachedModels({ ...p, fallbackModels: [{ id: "mine" }] }).map(x => x.id), ["mine"]);
  await fetchModels(false, p);
  assert.equal(cacheOf({ ...p, model }).source, "login");
  assert.equal(modelsCached({ ...p, model: "invalid-login-model" }), false);
});

test("#09 假 CLI 实跑 OAuth Opus 4.6 冷启动与次轮，argv 与 run.exec 同步", async t => {
  const root = fs.mkdtempSync(path.join(CFG.workspace, "r6-effort-"));
  const cli = path.join(root, "r6-cli.sh"), argv = path.join(root, "argv");
  const old = { claude: PATHS.claude, loader: PATHS.loader, claudeLoader: PATHS.claudeLoader };
  PATHS.claude = process.execPath;
  PATHS.loader = PATHS.claudeLoader = cli;
  t.after(() => { Object.assign(PATHS, old); fs.rmSync(root, { recursive: true, force: true }); });
  const model = "claude-opus-4-6", sh = fs.existsSync("/system/bin/sh") ? "/system/bin/sh" : "/bin/sh";
  for (const [want, expected] of [["medium", "medium"], ["xhigh", "high"]]) {
    dropModelCache();
    for (const phase of ["cold", "warm"]) {
      const id = "r6-" + want + "-" + phase;
      const init = { type: "system", subtype: "init", session_id: randomUUID(), model, tools: [] };
      const result = { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "ok" };
      fs.writeFileSync(cli, "#!" + sh + "\nprintf '%s\\n' \"$@\" > argv\nprintf '%s\\n' '" +
        JSON.stringify(init) + "' '" + JSON.stringify(result) + "'\n", { mode: 0o700 });
      let actual, done;
      const ended = new Promise(resolve => { done = resolve; });
      const off = onPublish(ev => {
        if (ev.runId !== id) return;
        if (ev.type === "init") actual = RUNS.get(id)?.exec;
        if (ev.type === "run_end") done(ev);
      });
      try {
        await startRun({ id, provider: "anthropic", cwd: root, model, message: "fixture", effort: want });
        const end = await ended;
        assert.ok(!end.aborted && !end.failed && !end.isError, JSON.stringify(end));
        assert.equal(actual?.effort, expected, id);
        const args = fs.readFileSync(argv, "utf8").trim().split("\n");
        assert.equal(args[args.indexOf("--effort") + 1], expected, id);
      } finally { off(); }
    }
  }
});

test("#10 同别名并发反向收尾，本轮 init 决定窗口和别名落盘，不借子代理窗口", t => {
  const previous = fs.existsSync(PATHS.windows) ? fs.readFileSync(PATHS.windows) : null;
  t.after(() => previous ? fs.writeFileSync(PATHS.windows, previous) : fs.rmSync(PATHS.windows, { force: true }));
  const p = { ...directory, model: "opus", nativeModels: true };
  const scope = modelScope(p);
  setLastInit({ model: "full-a" }, scope);
  setLastInit({ model: "full-b" }, scope);
  const result = { modelUsage: { "full-b": { contextWindow: 200000 }, "full-a": { contextWindow: 1000000 } } };
  assert.equal(contextWindowOf(result, p, "opus", "full-b"), 200000);
  assert.equal(contextWindowOf(result, p, "opus", "full-a"), 1000000);
  const disk = JSON.parse(fs.readFileSync(PATHS.windows));
  assert.equal(disk[modelScopeKey(scope)].context_window, 1000000);
  assert.equal(withWindows([{ id: "opus" }], p)[0].context_window, 200000);
  assert.equal(withWindows([{ id: "full-a" }], p)[0].context_window, 1000000);
});

test("#11 端侧未钉型号按当前默认 GGUF 查能力；目录变化重选，显式选择不漂移", async t => {
  const dir = fs.mkdtempSync(path.join(CFG.home, "r6-local-"));
  const previous = LOCAL_MODEL_DIRS.splice(0, LOCAL_MODEL_DIRS.length, dir);
  t.after(() => { LOCAL_MODEL_DIRS.splice(0, LOCAL_MODEL_DIRS.length, ...previous); fs.rmSync(dir, { recursive: true, force: true }); });
  const create = (id, size) => {
    const file = path.join(dir, id + ".gguf");
    fs.writeFileSync(file, "");
    fs.truncateSync(file, size);
  };
  const read = async (model, provider = "local") => {
    const u = new URL("http://localhost/api/capabilities");
    if (provider) u.searchParams.set("provider", provider);
    if (model != null) u.searchParams.set("model", model);
    const res = { writeHead(code) { this.code = code; }, end(b) { this.data = JSON.parse(b); } };
    await routeCaps({ method: "GET" }, res, u, u.pathname);
    assert.equal(res.code, 200);
    return res.data;
  };
  const local = providerById("local");
  create("b", 12e6);
  setLastInit({ tools: ["Read"] }, modelScope(local, "b"));
  assert.equal((await read("")).ready, true);
  assert.equal((await read("")).model, "b");
  const saved = { provider: SETTINGS.provider, model: SETTINGS.model };
  t.after(() => { Object.assign(SETTINGS, saved); applyProvider(); });
  Object.assign(SETTINGS, { provider: "local", model: "" });
  applyProvider();
  assert.equal((await read(null, "")).ready, true);
  create("a", 11e6);
  assert.equal((await read("")).ready, false);
  assert.deepEqual((await read("b")).tools, ["Read"]);
  setLastInit({ tools: ["Grep"] }, modelScope(local, "a"));
  assert.deepEqual((await read("")).tools, ["Grep"]);
  SETTINGS.model = "b";
  assert.equal((await read(null, "")).model, "b");
  assert.equal((await read("", "")).model, "a");
  fs.unlinkSync(path.join(dir, "a.gguf"));
  assert.deepEqual((await read("")).tools, ["Read"]);
});
