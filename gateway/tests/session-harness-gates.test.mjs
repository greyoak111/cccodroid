import { CFG, PATHS } from "../gw/config.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { createHarnessRegistry, defaultRegistry } from "../gw/harness-registry.mjs";
import { createRunKernel } from "../gw/run-kernel.mjs";
import { createDriverEvents } from "../gw/private-events.mjs";
import { createSessionCatalog, defaultCatalog, canUseClaudeSession } from "../gw/session-catalog.mjs";
import { autoTitle, _autoTitleForTest } from "../gw/autotitle.mjs";
import { ask, backfillTargets, startBackfill } from "../gw/backfill.mjs";
import { archiveHint, archiveView, fileChapter, routeArchive, setMisc } from "../gw/archive.mjs";
import { archiveDb } from "../gw/archive-store.mjs";
import { lineageByShort, lineageCached, lineageFile, lineageForSession, lineageGraph, lineageParent, lineageRecord } from "../gw/lineage.mjs";
import { dropExtra, forgetChild, lineageDb, recordExtra, recordPrimary } from "../gw/lineage-store.mjs";
import {
  clearSessModel, effectiveModel, flushSessModel, forgetSessModel, routeSessModel,
  sessLostProvider, sessModel, sessProvider, setSessModel,
} from "../gw/sessmodel.mjs";

function fixture(id) {
  const active = new Map();
  return {
    id, active, traits: { nativeHistory: true, modelDiscovery: true, resumableSession: true },
    probe() { return { available: true }; },
    prepare(plan) { return plan; },
    acquire(plan) { return { plan, stream: createDriverEvents() }; },
    openSession(lease, binding) { lease.binding = binding; },
    events(lease) { return lease.stream; },
    startTurn(lease, turn) {
      const { nativeSessionRef } = lease.binding;
      active.set(nativeSessionRef, lease);
      lease.stream.push({ type: "delta", text: turn.message, generation: lease.binding.generation });
    },
    answerPermission() { return false; },
    setPermissionMode() { return false; },
    cancelTurn(lease) { lease.stream.close(); },
    drain() { return true; },
    release(lease) { active.delete(lease.binding.nativeSessionRef); },
    dispose() { active.clear(); },
  };
}

test("同进程并跑两个适配器，按会话归属交付原生引用，旧代次的终态不得影响其他租约", async () => {
  const claude = fixture("claude-code"), mock = fixture("fixture");
  const registry = createHarnessRegistry([claude, mock]);
  const catalog = createSessionCatalog({ registry }), kernel = createRunKernel({ registry });
  const legacy = randomUUID(), foreign = randomUUID(), project = "-shared";
  catalog.bind({ publicSessionId: foreign, nativeSessionRef: "opaque/42", harnessId: mock.id, projectKey: project, generation: 4 });
  const seen = new Map();
  function execute(sid) {
    const binding = catalog.resolve(sid, project);
    const events = [];
    seen.set(sid, events);
    return kernel.start({ binding, harnessId: binding.harnessId, runId: "run-" + sid, turn: { message: sid },
      requiredTraits: ["resumableSession"] }, { onEvent: (e) => events.push(e) });
  }
  const left = execute(legacy), right = execute(foreign);
  assert.equal(registry.activeCount, 2);
  assert.deepEqual([...claude.active.keys()], [legacy]);
  assert.deepEqual([...mock.active.keys()], ["opaque/42"]);
  mock.active.get("opaque/42").stream.push({ type: "run_end", generation: 3, result: "stale" });
  assert.equal((await right.done).status, "failed");
  assert.equal(mock.active.size, 0);
  assert.equal(claude.active.size, 1);
  assert.doesNotMatch(JSON.stringify(seen.get(foreign)), /"result":"stale"/);
  claude.active.get(legacy).stream.push({ type: "run_end", result: "old-format" });
  assert.equal((await left.done).result, "old-format");
  for (const [sid, events] of seen) {
    assert.deepEqual(events.map((e) => e.type), ["delta", "run_end"]);
    assert.equal(events[0].text, sid);
    assert.ok(events.every((e) => e.harnessId === catalog.resolve(sid).harnessId && e.runId === "run-" + sid));
  }
  assert.equal(registry.activeCount, 0);
  await registry.dispose();
});

async function route(fn, raw, body) {
  const url = new URL(raw, "http://test.invalid");
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  req.method = body ? "POST" : "GET";
  req.headers = {};
  const result = {};
  await fn(req, { writeHead(status) { result.status = status; }, end(b) { result.body = JSON.parse(String(b)); } }, url, url.pathname);
  return result;
}

function writeHistory(dir, sid) {
  const file = path.join(dir, sid + ".jsonl"), lines = [];
  for (let i = 0; i < 3; ++i) {
    for (const type of ["user", "assistant"]) {
      lines.push(JSON.stringify({ type, uuid: randomUUID(), sessionId: sid, timestamp: new Date().toISOString(),
        message: { role: type, content: type === "user" ? "核对本次变动与旧版本兼容性 " + i : [{ type: "text", text: "已核对" }] } }));
    }
  }
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

test("非 Claude 驱动即便声明同名能力，也不得复用同号 JSONL、既有钉选、档案和脉络", async (t) => {
  const sid = randomUUID(), child = randomUUID(), project = "-foreign-" + sid;
  const dir = path.join(PATHS.projects, project);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const file = writeHistory(dir, sid);
  writeHistory(dir, child);
  recordPrimary(child, sid);
  recordExtra(sid, [{ id: child }]);
  const graph = await lineageGraph();
  assert.ok(graph.nodes.some((n) => n.id === sid));
  assert.ok(graph.edges.some((e) => e.parent === sid));
  assert.ok((await backfillTargets()).some((x) => x.id === sid));
  assert.ok(lineageCached(sid));
  assert.equal(lineageFile(sid), file);
  assert.ok((await archiveHint(sid)).rule);
  setSessModel(sid, { model: "old-pin" }, null, project);
  assert.equal(sessModel(sid, project).model, "old-pin");
  flushSessModel();
  const pinFile = path.join(CFG.home, "ccapp-session-models.json");
  const before = fs.readFileSync(pinFile, "utf8");
  const mock = defaultRegistry.register(fixture("fixture-gates"));
  defaultCatalog.bind({ publicSessionId: sid, harnessId: mock.id, nativeSessionRef: "internal-reference", projectKey: project });
  assert.equal(defaultCatalog.supports(sid, "nativeHistory"), true);
  assert.equal(canUseClaudeSession(sid), false);

  const { listSessions, searchSessions, findSessionFile } = await import("../gw/sessions.mjs");
  const { trashSession } = await import("../gw/session-trash.mjs");
  const { tasksOf } = await import("../gw/goal.mjs");
  const taskDir = path.join(CFG.home, ".claude", "tasks", sid);
  fs.mkdirSync(taskDir, { recursive:true });
  t.after(() => fs.rmSync(taskDir, {recursive:true, force:true}));
  fs.writeFileSync(path.join(taskDir, "1.json"), JSON.stringify({subject:"private"}));
  assert.equal(tasksOf(sid), null);
  assert.equal(findSessionFile(sid), null);
  assert.equal(listSessions().some(item => item.id === sid), false);
  assert.equal((await searchSessions("核对本次变动")).results.some(item => item.id === sid), false);
  assert.equal(trashSession(sid).ok, false);
  assert.equal(fs.existsSync(file), true);
  autoTitle(sid, { id: "skip-me" }, "skip-me");
  assert.equal(_autoTitleForTest.tried(sid), false);
  assert.deepEqual(await ask("no CLI", { sid }), { error: "unsupported_harness" });
  assert.deepEqual(await startBackfill(sid), { ok: false, message: "unsupported_harness" });
  assert.equal(lineageCached(sid), null);
  assert.equal(lineageFile(sid), null);
  assert.equal(await lineageForSession(sid, file), null);
  assert.deepEqual(lineageByShort(sid), []);
  assert.equal(await lineageRecord(sid), null);
  assert.equal(await lineageParent(child), null);
  const filtered = await lineageGraph();
  assert.ok(filtered.nodes.some((n) => n.id === child));
  assert.equal(filtered.nodes.some((n) => n.id === sid), false);
  assert.equal(filtered.edges.some((e) => e.child === sid || e.parent === sid), false);
  assert.equal(lineageDb().edges[child].primary.id, sid, "只过滤可见亲缘，不破坏原始记录");
  const oldEdges = structuredClone(lineageDb().edges);
  assert.equal(recordPrimary(sid, child), false);
  assert.equal(recordPrimary(child, sid), false);
  assert.equal(recordExtra(sid, [{ id: child }]), 0);
  assert.equal(recordExtra(child, [{ id: randomUUID() }, { id: sid }]), 0);
  assert.equal(dropExtra(sid, child), false);
  assert.equal(dropExtra(child, sid), false);
  assert.equal(forgetChild(sid), false);
  assert.deepEqual(lineageDb().edges, oldEdges);
  assert.equal((await backfillTargets()).some((x) => x.id === sid), false);
  assert.equal(await archiveHint(sid), null);
  assert.equal(await archiveView(sid), null);
  assert.equal((await fileChapter(sid, { title: "不应建档" })).ok, false);
  assert.equal(setMisc(sid, true).ok, false);
  assert.equal(archiveDb().sessions[sid], undefined);

  setSessModel(sid, { model: "new-pin" }, null, project);
  clearSessModel(sid, project);
  assert.equal(forgetSessModel(sid), false);
  assert.equal(sessModel(sid, project), null);
  assert.equal(sessLostProvider(sid, project), "");
  assert.equal(sessProvider(sid), null);
  assert.equal(effectiveModel(sid).provider, null);
  assert.ok(sessProvider(null), "新会话默认选择不受影响");
  for (const response of [
    await route(routeSessModel, "/api/session-model?id=" + sid),
    await route(routeSessModel, "/api/session-model", { id: sid, sessionProject: project, reset: true }),
    await route(routeArchive, "/api/archive?session=" + sid),
    await route(routeArchive, "/api/archive", { session: sid, title: "不应新建" }),
    await route(routeArchive, "/api/archive/misc", { session: sid, misc: true }),
  ]) {
    assert.equal(response.status, 409);
    assert.match(JSON.stringify(response.body), /unsupported_harness/);
  }
  flushSessModel();
  assert.equal(fs.readFileSync(pinFile, "utf8"), before);
  assert.equal(mock.active.size, 0);
});

test("同号不同项目和未注册驱动都不能回落到用户的默认提供商或历史", async () => {
  const sid = randomUUID();
  defaultCatalog.bind({ publicSessionId: sid, harnessId: "fixture-offline", nativeSessionRef: "a", projectKey: "-a" });
  assert.throws(() => defaultCatalog.resolve(sid), /unregistered/);
  assert.throws(() => defaultCatalog.resolve(sid, "-b"), /project_mismatch/);
  defaultCatalog.bind({ publicSessionId: sid, harnessId: "fixture-offline", nativeSessionRef: "b", projectKey: "-b" });
  assert.throws(() => defaultCatalog.resolve(sid), /ambiguous_session/);
  assert.equal(await lineageRecord(sid), null);
  assert.equal(recordPrimary(randomUUID(), sid), false);
  assert.equal((await ask("must not spawn", { sid })).error, "unsupported_harness");
  for (const project of ["", "-a", "-b", "-other"]) {
    assert.equal(sessProvider(sid, project), null);
    const r = await route(routeSessModel, "/api/session-model?id=" + sid + "&sessionProject=" + project);
    assert.equal(r.status, 409);
  }
  defaultRegistry.register(fixture("fixture-offline"));
  assert.equal(defaultCatalog.resolve(sid, "-a").nativeSessionRef, "a");
  assert.equal(defaultCatalog.resolve(sid, "-b").nativeSessionRef, "b");
  assert.equal(sessProvider(sid, "-a"), null);
  assert.equal(sessProvider(sid, "-b"), null);
  assert.equal(sessProvider(sid, "-other"), null);
});

test("公开 /api/chat 按绑定派发，未配置 Claude 密钥且未创建 JSONL 也能并行开跑", async (t) => {
  await import("../gw/run.mjs");
  const { routeModels } = await import("../gw/sessmodel.mjs");
  const { routeCaps } = await import("../gw/caps.mjs");
  const { routeQueue, abortRun } = await import("../gw/queue.mjs");
  const { RUNS } = await import("../gw/runs.mjs");
  const { onPublish } = await import("../gw/bus.mjs");
  const events = [];
  t.after(onPublish(e => events.push(e)));
  const runs = [];
  t.after(() => { for (const run of runs) abortRun(run); });
  for (const id of ["mock-left", "mock-right"]) {
    const mock = defaultRegistry.register(fixture(id));
    const sid = randomUUID(), nativeSessionRef = "private-ref/" + sid;
    const binding = defaultCatalog.bind({ publicSessionId: sid, projectKey: "-shared", nativeSessionRef, harnessId: id });
    assert.equal((await route(routeModels, "/api/models?sid=" + sid)).status, 409);
    assert.equal((await route(routeCaps, "/api/capabilities?sid=" + sid)).status, 409);
    const r = await route(routeQueue, "/api/chat", { sessionId: sid, message: id, harnessId: "claude-code" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.started, true);
    const run = RUNS.get(r.body.id);
    runs.push(run);
    assert.equal(run.sessionId, sid);
    assert.equal(run.harnessId, id);
    assert.throws(() => defaultCatalog.bind({ ...binding, generation: 2 }), /busy/);
    assert.equal(mock.active.has(nativeSessionRef), true);
    const lease = mock.active.get(nativeSessionRef);
    lease.stream.push({ type: "delta", text: "ok", nativeSessionRef, sessionId: nativeSessionRef });
  }
  assert.equal(RUNS.size, 2);
  const [left, right] = runs;
  const mockLease = defaultRegistry.require(left.harnessId).active.get("private-ref/" + left.sessionId);
  mockLease.stream.push({ type: "run_end", result: "private-ref/result" });
  assert.equal((await left.handle.done).status, "completed");
  assert.equal(RUNS.size, 1);
  abortRun(right);
  assert.equal((await right.handle.done).status, "cancelled");
  assert.equal(RUNS.size, 0);
  assert.doesNotMatch(JSON.stringify(events), /private-ref/);
  for (const run of runs) {
    const frames = events.filter(e => e.runId === run.id);
    assert.deepEqual(frames.map(e => e.type), ["run_start", "delta", "run_end"]);
    assert.ok(frames.every(e => e.sessionId === run.sessionId));
  }
});

test("只有显式方法可以接管旁路，调用只带本驱动身份，过期结果和原生引用不得出站", async () => {
  const sid = randomUUID(), nativeSessionRef = "mock/native-only";
  const mock = fixture("mock-projection"), received = [];
  const observe = (binding, input) => {
    received.push([binding, input]);
    return { ok:true, id:binding.publicSessionId };
  };
  mock.traits.nativeHistory = {
    supported: true,
    autoTitle: observe, backfill: observe, archiveView: observe, fileChapter: observe,
  };
  mock.traits.historyFork = { supported: true, lineageRecord: observe };
  mock.traits.modelDiscovery = { supported: true, readModel: observe, setModel: observe };
  defaultRegistry.register(mock);
  const binding = defaultCatalog.bind({ publicSessionId:sid, nativeSessionRef, harnessId:mock.id });
  const { SETTINGS } = await import("../gw/settings-store.mjs");
  const previous = SETTINGS.titleModel;
  try {
    SETTINGS.titleModel = "";
    await autoTitle(sid, { apiKey:"not-for-driver" }, "not-for-driver");
  } finally { SETTINGS.titleModel = previous; }
  assert.ok((await startBackfill(sid)).ok);
  assert.ok((await fileChapter(sid, {title:"test"})).ok);
  assert.equal((await archiveView(sid)).id, sid);
  assert.equal((await lineageRecord(sid)).id, sid);
  assert.equal((await route(routeSessModel, "/api/session-model?id=" + sid)).status, 200);
  assert.equal((await route(routeSessModel, "/api/session-model", {id:sid, model:"native-model"})).status, 200);
  assert.equal(received.length, 7);
  assert.ok(received.every(([address]) => address === binding));
  assert.doesNotMatch(JSON.stringify(received), /not-for-driver/);
  assert.deepEqual(received.at(-1)[1], { model:"native-model" });
  mock.traits.nativeHistory.archiveView = () => ({ id:nativeSessionRef });
  assert.equal(await archiveView(sid), null);
  mock.traits.nativeHistory.archiveView = async () => {
    defaultCatalog.bind({ ...binding, generation:2 });
    return { id:sid };
  };
  assert.equal(await archiveView(sid), null);
});

test("绑定非 Claude 会话在运行失败与同步拒跑时均推送公开错误帧并清槽解钉", async (t) => {
  const { startRun } = await import("../gw/run.mjs");
  const { RUNS } = await import("../gw/runs.mjs");
  const { onPublish } = await import("../gw/bus.mjs");
  const events = [];
  t.after(onPublish((e) => events.push(e)));

  // 1) 运行中途驱动异常结束：推送公开 error + run_end(failed:true)，不泄漏内部错误细节且正常解钉
  const failDriver = fixture("mock-fail-turn");
  defaultRegistry.register(failDriver);
  const sid1 = randomUUID(), ref1 = "secret-ref/" + sid1;
  const bind1 = defaultCatalog.bind({ publicSessionId: sid1, projectKey: "-p", nativeSessionRef: ref1, harnessId: failDriver.id });
  const p1 = startRun({ id: "bound-fail-1", sessionId: sid1, sessionProject: "-p", message: "boom" });
  const lease1 = failDriver.active.get(ref1);
  lease1.stream.fail(new Error("internal-secret-detail-" + ref1));
  await p1;
  assert.equal(RUNS.has("bound-fail-1"), false);
  assert.ok(defaultCatalog.bind({ ...bind1, generation: 2 }), "结束后必须解除会话 pin");
  const f1 = events.filter((e) => e.runId === "bound-fail-1");
  assert.deepEqual(f1.map((e) => e.type), ["run_start", "delta", "error", "run_end"]);
  assert.equal(f1.at(-1).failed, true);
  assert.equal(f1.at(-1).resultText, undefined);
  assert.doesNotMatch(JSON.stringify(f1), /secret-ref|internal-secret-detail/);

  // 2) 同步启动前能力校验不满足（缺 resumableSession）：直调 startRun 也不得残留僵尸 RUNS 或锁死会话 pin
  const noResume = { ...fixture("mock-no-resume"), traits: {} };
  defaultRegistry.register(noResume);
  const sid2 = randomUUID();
  const bind2 = defaultCatalog.bind({ publicSessionId: sid2, projectKey: "-p", nativeSessionRef: "ref2", harnessId: noResume.id });
  await assert.rejects(startRun({ id: "bound-sync-reject", sessionId: sid2, sessionProject: "-p", message: "hi" }), /unsupported trait resumableSession/);
  assert.equal(RUNS.has("bound-sync-reject"), false);
  assert.ok(defaultCatalog.bind({ ...bind2, generation: 2 }), "同步拒跑后也必须解除会话 pin");
});

test("同号多项目旁路精确分发，异构整段文本可渲染且成功只清本项目本代回执", async t => {
  await import("../gw/run.mjs");
  const { routeBackfill } = await import("../gw/backfill.mjs");
  const { SETTINGS } = await import("../gw/settings-store.mjs");
  const { onPublish } = await import("../gw/bus.mjs");
  const { RUNS } = await import("../gw/runs.mjs");
  const Q = await import("../gw/queue.mjs");
  const mock = fixture("mock-project"), seen = [], events = [], sid = randomUUID();
  const call = op => b => {
    seen.push([op,b.projectKey]);
    return {ok:true, project:b.projectKey};
  };
  mock.traits.nativeHistory = { supported:true, autoTitle:call("title"), backfill:call("backfill"),
    archiveView:call("view"), fileChapter:call("file") };
  mock.traits.historyFork = {supported:true, lineageRecord:call("lineage")};
  defaultRegistry.register(mock);
  for (const projectKey of ["-a","-b"]) {
    defaultCatalog.bind({publicSessionId:sid,projectKey,harnessId:mock.id,generation:3,nativeSessionRef:"native/"+projectKey});
  }
  const previous = SETTINGS.titleModel, before = Q.INTERRUPTED;
  t.after(() => { SETTINGS.titleModel = previous; Q.setInterrupted(before); });
  t.after(onPublish(e => events.push(e)));
  SETTINGS.titleModel = "";
  assert.equal((await route(routeArchive,"/api/archive?session="+sid)).status,409);
  assert.equal((await route(routeArchive,"/api/archive?session="+sid+"&project=-a")).body.project,"-a");
  assert.equal((await route(routeArchive,"/api/archive",{session:sid, sessionProject:"-b",title:"b"})).body.project,"-b");
  assert.equal((await route(routeBackfill,"/api/lineage/backfill",{action:"start",session:sid,project:"-a"})).body.project,"-a");
  assert.equal((await lineageRecord(sid,"-b")).project,"-b");
  const receipt = (id,sessionProject,generation=3) => ({id,sessionId:sid,harnessId:mock.id,sessionProject,generation});
  assert.ok(Q.setInterrupted([receipt("draft","-a"),receipt("old","-b",2),receipt("current","-b")]));
  const open = async () => {
    const r = await route(Q.routeQueue, "/api/chat", {sessionId:sid,sessionProject:"-b",message:"ask"});
    assert.equal(r.status,200);
    return RUNS.get(r.body.id);
  };
  const cancelled = await open();
  Q.abortRun(cancelled);
  assert.equal((await cancelled.handle.done).status,"cancelled");
  assert.equal(Q.INTERRUPTED.length,3);
  const run = await open();
  assert.equal((await route(routeArchive,"/api/archive",{run:run.id,project:"-a",title:"via-run"})).body.project,"-b");
  const stream = mock.active.get("native/-b").stream;
  stream.push({type:"text",text:"complete answer"});
  stream.push({type:"run_end"});
  assert.equal((await run.handle.done).status,"completed");
  const frames = events.filter(e=>e.runId===run.id);
  assert.deepEqual(frames.map(e=>e.type),["run_start","delta","assistant_text","run_end"]);
  assert.equal(frames[2].text,"complete answer");
  assert.ok(frames.every(e=>e.sessionId===sid && e.sessionProject==="-b"));
  assert.deepEqual(Q.INTERRUPTED.map(e=>e.id),["draft","old"]);
  assert.deepEqual(seen,[["view","-a"],["file","-b"],["backfill","-a"],["lineage","-b"],["file","-b"],["title","-b"]]);
});
