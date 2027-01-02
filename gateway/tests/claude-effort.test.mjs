import { CFG, PATHS } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { onPublish } from "../gw/bus.mjs";
import { setLastInit } from "../gw/caps.mjs";
import { claudeEnv, currentModelInfo } from "../gw/claude.mjs";
import { execIntent } from "../gw/execution-plan.mjs";
import { captureExecutionRoute } from "../gw/execution-route.mjs";
import { dropModelCache, modelScope } from "../gw/model-cache.mjs";
import { cachedModels, fetchModels, inlineModels, modelsCached } from "../gw/models.mjs";
import { applyProvider, providerById, PROVIDERS_CFG, _providerForTest } from "../gw/providers.mjs";
import { startRun } from "../gw/run.mjs";
import { RUNS } from "../gw/runs.mjs";
import { routeModels, routeSessModel } from "../gw/sessmodel.mjs";
import { SETTINGS } from "../gw/settings-store.mjs";

function useProvider(t, provider, model, effort) {
  const saved = { provider: SETTINGS.provider, model: SETTINGS.model, effort: SETTINGS.effort };
  t.after(() => { Object.assign(SETTINGS, saved); applyProvider(); dropModelCache(); });
  Object.assign(SETTINGS, { provider, model, effort });
  applyProvider();
  dropModelCache();
  return providerById(provider);
}

async function get(route, url) {
  const u = new URL(url, "http://localhost");
  const res = { writeHead(code) { this.code = code; }, end(body) { this.data = JSON.parse(body); } };
  await route({ method: "GET" }, res, u, u.pathname);
  assert.equal(res.code, 200);
  return res.data;
}

test("claudeEnv 只同步本轮生效的思考档位，清除宿主残留并拒绝 extraEnv 覆盖", t => {
  const name = "CLAUDE_CODE_EFFORT_LEVEL", old = process.env[name];
  t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  process.env[name] = "high";
  const provider = { id: "effort-env", custom: true, defaultModel: "m", extraEnv: { [name]: "low" } };
  assert.equal(claudeEnv()[name], undefined);
  assert.equal(claudeEnv({ provider, effort: "" })[name], undefined);
  const env = claudeEnv({ provider, effort: "max" });
  assert.equal(env[name], "max");
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "m");
  assert.equal(process.env[name], "high");
});

test("init 证实的别名只借用同一清单的缺失能力，会话、继承默认和执行档位一致", async t => {
  const p = useProvider(t, "anthropic", "opus", "max");
  const scope = modelScope(p, "opus");
  const list = await fetchModels(true, p);
  const raw = list.find(m => m.id === "opus");
  const actual = list.find(m => m.id === "claude-opus-4-6");
  assert.equal(currentModelInfo("opus", p).effort, undefined);
  setLastInit({ model: actual.id }, scope);
  t.after(() => setLastInit(null, scope));
  const cur = currentModelInfo("opus", p);
  assert.deepEqual([cur.id, cur.context_window, cur.max_output_tokens, cur.effort], ["opus", 1000000, 128000, actual.effort]);
  assert.equal(execIntent({ model: "opus", effort: "max" }).effort, "max");
  const session = await get(routeSessModel, "/api/session-model?provider=anthropic&model=opus&effort=max");
  assert.equal(session.effortRun, "max");
  assert.equal(session.inherited.effortRun, "max");
  const panel = await get(routeModels, "/api/models?model=opus&effort=max");
  assert.equal(panel.effort, "max");
  assert.deepEqual(panel.effortLevels, actual.effort.supported_levels);
  assert.deepEqual([panel.contextWindow, panel.maxOutputTokens], [1000000, 128000]);
  assert.deepEqual([raw.context_window, raw.max_output_tokens, raw.effort], [0, 0, undefined]);
  assert.equal(panel.models.find(m => m.id === "opus").effort, undefined);
  assert.equal(currentModelInfo("opus", { ...p, endpointId: "different" }).effort, undefined);
  assert.equal(currentModelInfo("opus", p, [raw]).effort, undefined);
  assert.deepEqual(currentModelInfo("opus", p, [actual]), {});
  assert.equal(currentModelInfo("opus", p, [{ ...raw, context_window: 200000 }, actual]).context_window, 200000);
  // fetchModels 兜底与 mergeKnown 会把未声明档位归一成 effort:null，动态路由与别名仍须解析；显式对象（含空数组）绝不覆盖。
  assert.deepEqual(currentModelInfo("opus", p, [{ ...raw, effort: null }, actual]).effort, actual.effort);
  for (const effort of [{ supported_levels: [] }, { supported_levels: ["low"] }]) {
    assert.deepEqual(currentModelInfo("opus", p, [{ ...raw, effort }, actual]).effort, effort);
  }
  // anthropic-key 远端 /v1/models 不返回 opus 等 CLI 别名：init 证实前保持未知，证实后按远端清单同名真实型号补齐能力。
  const pk = providerById("anthropic-key");
  const kScope = modelScope(pk, "opus");
  assert.deepEqual(currentModelInfo("opus", pk, [actual]), {});
  setLastInit({ model: actual.id }, kScope);
  t.after(() => setLastInit(null, kScope));
  const kCur = currentModelInfo("opus", pk, [actual]);
  assert.deepEqual([kCur.id, kCur.context_window, kCur.effort], ["opus", 1000000, actual.effort]);
});

test("默认接口冷启动已知窗口但缺档位时等待清单，首轮 argv、子进程环境与 run.exec 一致", { timeout: 15000 }, async t => {
  const provider = "effort-cold", model = "effort-test", baseUrl = "https://effort.invalid";
  const root = fs.mkdtempSync(path.join(CFG.workspace, "effort-"));
  const cli = path.join(root, "cli.sh");
  const saved = { claude: PATHS.claude, loader: PATHS.loader, claudeLoader: PATHS.claudeLoader };
  t.after(() => {
    Object.assign(PATHS, saved);
    delete PROVIDERS_CFG.providers[provider];
    fs.rmSync(root, { recursive: true, force: true });
  });
  PATHS.claude = process.execPath;
  PATHS.loader = PATHS.claudeLoader = cli;
  const sh = fs.existsSync("/system/bin/sh") ? "/system/bin/sh" : "/bin/sh";
  const init = { type: "system", subtype: "init", session_id: randomUUID(), model, tools: [] };
  const result = { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "ok" };
  fs.writeFileSync(cli, "#!" + sh + "\nprintf '%s\\n' \"$@\" > argv\n" +
    sh + " -c 'printf %s \"$CLAUDE_CODE_EFFORT_LEVEL\"' > child-level\n" +
    "printf '%s\\n' '" + JSON.stringify(init) + "' '" + JSON.stringify(result) + "'\n", { mode: 0o700 });
  const modelsUrl = baseUrl + "/models";
  const row = { id: model, context_window: 128000 };
  PROVIDERS_CFG.providers[provider] = { baseUrl, modelsUrl, apiKey: "fixture", fallbackModels: [row] };
  const p = useProvider(t, provider, model, "max");
  let requests = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url) !== modelsUrl) throw new Error("unexpected URL");
    requests++;
    await new Promise(resolve => setImmediate(resolve));
    return Response.json({ data: [{ id: model, context_window: 128000, effort: { supported_levels: ["high", "max"], default_level: "high" } }] });
  });
  for (const [missing, want, expected] of [[undefined, "max", "max"], [null, "xhigh", "high"]]) {
    row.effort = missing;
    dropModelCache();
    assert.equal(modelsCached(p), false);
    assert.equal(currentModelInfo(model, p).context_window, 128000);
    assert.equal(execIntent({ provider, model, effort: want }).effort, "");
    const id = "effort-" + want;
    let actual, done;
    const ended = new Promise(resolve => { done = resolve; });
    const off = onPublish(ev => {
      if (ev.runId !== id) return;
      if (ev.type === "init") actual = RUNS.get(id)?.exec;
      if (ev.type === "run_end") done(ev);
    });
    try {
      await startRun({ id, provider, cwd: root, model, message: "fixture", effort: want });
      const end = await ended;
      assert.ok(!end.aborted && !end.failed && !end.isError, JSON.stringify(end));
      assert.equal(actual?.effort, expected);
      const argv = fs.readFileSync(path.join(root, "argv"), "utf8").trim().split("\n");
      assert.ok(argv.includes("--effort"));
      assert.equal(argv[argv.indexOf("--effort") + 1], expected);
      assert.equal(fs.readFileSync(path.join(root, "child-level"), "utf8"), expected);
    } finally { off(); }
  }
  assert.equal(requests, 2);
});

test("内嵌清单保留显式空目录，缺失数组的响应仍按无效清单处理", async t => {
  t.after(dropModelCache);
  const url = body => "data:application/json," + encodeURIComponent(JSON.stringify(body));
  assert.equal(inlineModels(url({ data: {}, models: null })), null);
  for (const body of [{ data: [] }, { models: [] }]) {
    const p = { ...providerById("anthropic-key"), modelsUrl: url(body) };
    assert.deepEqual(inlineModels(p.modelsUrl), []);
    assert.deepEqual(cachedModels(p), []);
    assert.deepEqual(await fetchModels(true, p, { withSource: true }), { source: "inline", list: [] });
    assert.deepEqual(cachedModels(p), []);
  }
});

test("自定义接口探测跳过无清单响应，空 models 数组命中并保留手工型号", async t => {
  t.after(dropModelCache);
  const p = { id: "guess-empty", custom: true, baseUrl: "https://guess.invalid", apiKey: "fixture", defaultModel: "manual" };
  const paths = [];
  t.mock.method(globalThis, "fetch", async url => {
    paths.push(new URL(url).pathname);
    return Response.json(paths.length === 1 ? { data: null } : { models: [] });
  });
  const result = await fetchModels(true, p, { guess: true, withSource: true });
  assert.deepEqual(paths, ["/v1/models", "/models"]);
  assert.equal(result.source, "remote");
  assert.deepEqual(result.list.map(m => m.id), ["manual"]);
});

test("anthropic-key 官方别名与 HTTP 200 空目录（冷、热缓存）：面板、browse、会话与实际进程档位一致", { timeout: 20000 }, async t => {
  const root = fs.mkdtempSync(path.join(CFG.workspace, "effort-alias-"));
  const cli = path.join(root, "cli.sh");
  const saved = { claude: PATHS.claude, loader: PATHS.loader, claudeLoader: PATHS.claudeLoader };
  const oldAk = PROVIDERS_CFG.providers["anthropic-key"];
  t.after(() => {
    Object.assign(PATHS, saved);
    if (oldAk) PROVIDERS_CFG.providers["anthropic-key"] = oldAk;
    else delete PROVIDERS_CFG.providers["anthropic-key"];
    fs.rmSync(root, { recursive: true, force: true });
  });
  PATHS.claude = process.execPath;
  PATHS.loader = PATHS.claudeLoader = cli;
  const sh = fs.existsSync("/system/bin/sh") ? "/system/bin/sh" : "/bin/sh";

  PROVIDERS_CFG.providers["anthropic-key"] = {
    ..._providerForTest.composeProvider("anthropic-key", { apiKey: "sk-ant-fixture", defaultModel: "opus" }),
  };
  const pk = useProvider(t, "anthropic-key", "", "max");

  let remoteData = [];
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).startsWith("https://api.anthropic.com/v1/models")) return Response.json({ data: remoteData });
    if (String(url).startsWith("https://api.deepseek.com/models")) return Response.json({ data: [{ id: "deepseek-flash" }] });
    throw new Error("unexpected URL: " + url);
  });

  const cases = [
    ["unsupported", "claude-opus-4-6", [{ id: "claude-opus-4-6", effort: { supported_levels: [] } }], [], ""],
    ["malformed", "claude-opus-4-6", [{ id: "claude-opus-4-6", effort: "high", capabilities: { effort: { max: { supported: true } } } }], [], ""],
    ["deleted", "claude-opus-4-6", [{ id: "claude-sonnet-4-6" }], [], ""],
    ["empty-cold", "claude-opus-4-6", [], [], ""],
    ["empty-warm", "claude-opus-4-6", [], [], ""],
    ["low-only", "claude-opus-4-6", [{ id: "claude-opus-4-6", effort: { supported_levels: ["low"], default_level: "low" } }], ["low"], "low"],
    ["remote-new", "claude-opus-9-9", [{ id: "claude-opus-9-9", max_input_tokens: 2000000, max_tokens: 256000, effort: { supported_levels: ["low", "high", "max"], default_level: "high" } }], ["low", "high", "max"], "max"],
  ];

  for (const [label, targetModel, rows, wantLevels, wantRun] of cases) {
    dropModelCache();
    const scope = modelScope(pk, "opus");
    setLastInit({ model: targetModel }, scope);
    t.after(() => setLastInit(null, scope));

    if (label === "empty-warm") {
      remoteData = [{ id: targetModel, effort: { supported_levels: ["max"] } }];
      await fetchModels(true, pk);
      assert.deepEqual(currentModelInfo("opus", pk).effort.supported_levels, ["max"]);
    }
    remoteData = rows;
    if (!rows.length) {
      const result = await fetchModels(true, pk, { withSource: true });
      assert.deepEqual(result, { source: "remote", list: [] }, label);
      assert.deepEqual(cachedModels(pk), [], label);
      for (const model of ["opus", targetModel]) assert.deepEqual(currentModelInfo(model, pk), {}, label + ":" + model);
    }

    const panel = await get(routeModels, "/api/models?effort=max");
    const browsed = await get(routeModels, "/api/models?effort=max&browse=deepseek");
    const session = await get(routeSessModel, "/api/session-model?provider=anthropic-key&effort=max");
    const probeRoute = captureExecutionRoute(pk, { model: "opus" });
    t.after(probeRoute.release);
    assert.equal(modelsCached(probeRoute.provider), rows.some(m => m.id === targetModel), label + ":modelsCached");
    assert.deepEqual(panel.effortLevels, wantLevels, label + ":panel.levels");
    assert.equal(panel.effort || "", wantRun, label + ":panel.effort");
    assert.deepEqual(browsed.effortLevels, wantLevels, label + ":browse.levels");
    assert.equal(browsed.effort || "", wantRun, label + ":browse.effort");
    assert.equal(session.effortRun, wantRun, label + ":session.effortRun");
    assert.equal(session.inherited.effortRun, wantRun, label + ":session.inherited");

    const init = { type: "system", subtype: "init", session_id: randomUUID(), model: targetModel, tools: [] };
    const result = { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "ok" };
    fs.writeFileSync(cli, "#!" + sh + "\nprintf '%s\\n' \"$@\" > argv\n" +
      sh + " -c 'printf %s \"${CLAUDE_CODE_EFFORT_LEVEL-unset}\"' > child-level\n" +
      "printf '%s\\n' '" + JSON.stringify(init) + "' '" + JSON.stringify(result) + "'\n", { mode: 0o700 });

    const id = "alias-" + label;
    let actual, done;
    const ended = new Promise(resolve => { done = resolve; });
    const off = onPublish(ev => {
      if (ev.runId !== id) return;
      if (ev.type === "init") actual = RUNS.get(id)?.exec;
      if (ev.type === "run_end") done(ev);
    });
    try {
      await startRun({ id, provider: "anthropic-key", cwd: root, model: "opus", message: "fixture", effort: "max" });
      const end = await ended;
      assert.ok(!end.aborted && !end.failed && !end.isError, JSON.stringify(end));
      assert.equal(actual?.effort, wantRun, label + ":run.exec");
      const argv = fs.readFileSync(path.join(root, "argv"), "utf8").trim().split("\n");
      if (wantRun) {
        assert.ok(argv.includes("--effort"), label + ":argv.--effort");
        assert.equal(argv[argv.indexOf("--effort") + 1], wantRun, label + ":argv.val");
      } else {
        assert.equal(argv.includes("--effort"), false, label + ":argv.none");
      }
      assert.equal(fs.readFileSync(path.join(root, "child-level"), "utf8"), wantRun || "unset", label + ":child.env");
    } finally { off(); }
  }
});

test("配置清洗：手改或历史 fallbackModels 中的畸形 effort 归一为空档位，不删键回退未知或开放五档", t => {
  for (const bad of [
    null, false, "high", [], {}, { supported_levels: "high" }, { supported_levels: {} },
    { supported_levels: ["low", "invented"], default_level: "low" },
    { supported_levels: ["low", 42] },
    { supported_levels: ["low"], default_level: "high" },
    { supported_levels: Array(33).fill("high") },
  ]) {
    const custom = _providerForTest.composeProvider("custom-bad-effort", {
      baseUrl: "https://custom.invalid", apiKey: "k",
      fallbackModels: [{ id: "m-bad", effort: bad }],
    });
    assert.deepEqual(custom.fallbackModels[0].effort, { supported_levels: [], default_level: null });

    const preset = _providerForTest.composeProvider("anthropic-key", {
      fallbackModels: [
        { id: "opus", effort: bad },
        { id: "claude-opus-4-6", effort: { supported_levels: ["low", "high", "max"], default_level: "high" } },
      ],
    });
    const scope = modelScope(preset, "opus");
    setLastInit({ model: "claude-opus-4-6" }, scope);
    t.after(() => setLastInit(null, scope));
    assert.deepEqual(currentModelInfo("opus", preset, preset.fallbackModels).effort, {
      supported_levels: [], default_level: null,
    });
  }
  const levels = Array(32).fill("low");
  const filtered = _providerForTest.composeProvider("custom-filter-effort", {
    baseUrl: "https://custom.invalid", apiKey: "k",
    fallbackModels: [
      { id: "m-limit", effort: { supported_levels: levels, default_level: "low" } },
      { id: "m-absent" },
      { id: "m-no-default", effort: { supported_levels: ["high"] } },
    ],
  });
  assert.deepEqual(filtered.fallbackModels[0].effort, { supported_levels: levels, default_level: "low" });
  assert.notEqual(filtered.fallbackModels[0].effort.supported_levels, levels);
  assert.equal(Object.hasOwn(filtered.fallbackModels[1], "effort"), false);
  assert.deepEqual(filtered.fallbackModels[2].effort, { supported_levels: ["high"], default_level: null });
});
