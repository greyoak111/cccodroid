// #277：用户级侧栏 Web 入口；保存时严格校验，导航另有原生防线。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { patchUi, readUi, routeUi } from "../gw/uistore.mjs";
import { normalizeWebToolUrl, normalizeWebTools, applyWebToolOp } from "../gw/webtools.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const entry = (over = {}) => ({ id: "a1", name: "GrokBot", url: "http://127.0.0.1:8790/", icon: "bot", enabled: true, ...over });
function uiVm(api, initial = {}) {
  const file = path.join(ROOT, "gateway/web/app/01-core.js"), src = fs.readFileSync(file, "utf8");
  const begin = src.indexOf("  const UIS ="), end = src.indexOf("  // ── 外链图片", begin);
  const syncBegin = src.indexOf("  async function uiSync()"), syncEnd = src.indexOf("  const fileUrl", syncBegin);
  assert.ok(begin >= 0 && end > begin && syncBegin > end && syncEnd > syncBegin);
  const store = new Map([["cc.ui", JSON.stringify(initial)]]);
  const context = {
    console, URL, localStorage: { getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, v) },
    document: { dispatchEvent() {} }, CustomEvent: function () {}, api, toast() {}, t: (x) => x,
  };
  vm.createContext(context);
  vm.runInContext(src.slice(begin, end) + "\n" + src.slice(syncBegin, syncEnd) + "\n;globalThis.__ui={uiSet,uiGet,uiSync};", context, { filename: file });
  return { ui: context.__ui, store };
}

test("#277 入口 URL 只放行 HTTPS 与明确的回环 HTTP", () => {
  for (const [raw, want] of [
    ["http://127.0.0.1:8790", "http://127.0.0.1:8790/"],
    ["HTTP://LOCALHOST:8790/console", "http://localhost:8790/console"],
    ["http://[::1]:8790/", "http://[::1]:8790/"],
    ["https://example.com/console?x=1#top", "https://example.com/console?x=1#top"],
  ]) assert.equal(normalizeWebToolUrl(raw), want);
  for (const raw of [
    "javascript:alert(1)", "file:///sdcard/x", "data:text/html,x", "intent://scan", "content://x/y",
    "http://example.com", "http://192.168.1.8:8790", "http://127.0.0.2:8790", "http://127.1:8790",
    "http://127.0.0.1.evil.example", "http://127.0.0.1@evil.example", "https://user:pass@example.com/",
    "http://127.0.0.1:99999", "http://127.0.0.1:not-a-port", "http://127.0.0.1:/", "http://[::1]:/", "https:///missing-host", "//example.com",
  ]) assert.throws(() => normalizeWebToolUrl(raw), /invalid web tool URL/, raw);
});

test("#277 入口结构、数量、顺序与内置图标均受约束", () => {
  const got = normalizeWebTools([entry(), entry({ id: "b2", name: "Status", url: "https://example.com", icon: "chart", enabled: false })]);
  assert.deepEqual(got.map((x) => [x.id, x.name, x.enabled]), [["a1", "GrokBot", true], ["b2", "Status", false]]);
  for (const bad of [
    {}, [entry({ id: "bad id" })], [entry({ id: "" })], [entry({ name: "" })], [entry({ name: "x".repeat(41) })],
    [entry({ icon: "svg-on-demand" })], [entry({ enabled: "yes" })], [entry(), entry()],
    Array.from({ length: 13 }, (_, i) => entry({ id: "id" + i })),
  ]) assert.throws(() => normalizeWebTools(bad), /invalid webTools/);
});

test("#277 保存入口经 /api/ui 同一存储；坏值不会覆盖已有好配置", () => {
  const saved = patchUi({ webTools: [entry()] });
  assert.equal(saved.webTools[0].url, "http://127.0.0.1:8790/");
  assert.equal(readUi().webTools[0].name, "GrokBot");
  assert.throws(() => patchUi({ webTools: [entry({ url: "http://example.com" })] }), /invalid web tool URL/);
  assert.equal(readUi().webTools[0].url, "http://127.0.0.1:8790/");
  assert.equal(Object.hasOwn(patchUi({ webTools: null }), "webTools"), false);
});

test("M-05：旧标签页整表 POST fail-closed，新操作仍可合并", async () => {
  const a = entry(), b = entry({ id: "b2", name: "B" });
  const post = async (body) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]); req.method = "POST";
    const res = {
      req, code: 0, payload: null,
      writeHead(code) { this.code = code; },
      end(data) { this.payload = JSON.parse(Buffer.from(data).toString("utf8")); },
    };
    await routeUi(req, res, new URL("http://127.0.0.1/api/ui"), "/api/ui");
    return res;
  };
  try {
    patchUi({ webTools: [a] });
    const legacy = await post({ webTools: [a, b] });
    assert.equal(legacy.code, 409);
    assert.equal(legacy.payload.error, "webtools_refresh_required");
    assert.deepEqual(readUi().webTools.map((x) => x.id), ["a1"], "旧整表没有抹掉或写入任何入口");
    const merged = await post({ webTools: [a, b], webToolsOp: { op: "add", id: b.id, item: b } });
    assert.equal(merged.code, 200);
    assert.deepEqual(readUi().webTools.map((x) => x.id), ["a1", "b2"]);
  } finally { patchUi({ webTools: null }); }
});

test("Web 入口按操作合并：两个旧窗口不丢新增、不复活已删项", () => {
  const a = entry(), b = entry({ id: "b2", name: "B" }), c = entry({ id: "c3", name: "C" });
  try {
    patchUi({ webTools: [a] });
    const windowA = structuredClone(readUi().webTools), windowB = structuredClone(readUi().webTools);
    patchUi({ webTools: [...windowA, b], webToolsOp: { op: "add", id: b.id, item: b } });
    patchUi({ webTools: [...windowB, c], webToolsOp: { op: "add", id: c.id, item: c } });
    assert.deepEqual(readUi().webTools.map((x) => x.id), ["a1", "b2", "c3"], "旧整表不含对方新增，服务端仍须保留");

    const renamed = entry({ name: "Renamed" });
    patchUi({ webTools: [renamed], webToolsOp: { op: "update", id: a.id, item: renamed } });
    assert.deepEqual(readUi().webTools.map((x) => x.id), ["a1", "b2", "c3"]);
    assert.equal(readUi().webTools[0].name, "Renamed");

    patchUi({ webTools: [renamed], webToolsOp: { op: "delete", id: b.id } });
    assert.deepEqual(readUi().webTools.map((x) => x.id), ["a1", "c3"]);
    patchUi({ webTools: [renamed, b, c], webToolsOp: { op: "update", id: b.id, item: b } });
    assert.deepEqual(readUi().webTools.map((x) => x.id), ["a1", "c3"], "另一窗口已删除的项不能被旧编辑框复活");

    patchUi({ webTools: [c, renamed], webToolsOp: { op: "move", id: c.id, dir: -1 } });
    patchUi({ webTools: [renamed, { ...c, enabled: false }], webToolsOp: { op: "setEnabled", id: c.id, enabled: false } });
    assert.deepEqual(readUi().webTools.map((x) => [x.id, x.enabled]), [["c3", false], ["a1", true]]);
    assert.throws(() => applyWebToolOp([a], { op: "add", id: b.id, item: { ...b, id: "other" } }), /invalid webTools/);
  } finally { patchUi({ webTools: null }); }
});

test("uiSet 同键请求按点击顺序发送，旧回执不覆盖新本地状态", async () => {
  const file = path.join(ROOT, "gateway/web/app/01-core.js"), src = fs.readFileSync(file, "utf8");
  const begin = src.indexOf("  const UIS ="), end = src.indexOf("  // ── 外链图片", begin);
  assert.ok(begin >= 0 && end > begin);
  const calls = [], store = new Map();
  const context = {
    console, URL,
    localStorage: { getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, v) },
    document: { dispatchEvent() {} }, CustomEvent: function () {},
    api: (url, opts) => new Promise((resolve, reject) => calls.push({ body: JSON.parse(opts.body), resolve, reject })),
    toast: (...args) => { throw new Error("unexpected toast: " + args.join(" ")); }, t: (x) => x,
  };
  vm.createContext(context);
  vm.runInContext(src.slice(begin, end) + "\n;globalThis.__ui={uiSet,uiGet};", context, { filename: file });
  const a = entry(), b = entry({ id: "b2", name: "B" }), c = entry({ id: "c3", name: "C" });
  const p1 = context.__ui.uiSet("webTools", [a], { webToolsOp: { op: "add", id: a.id, item: a } });
  const p2 = context.__ui.uiSet("webTools", [a, b], { webToolsOp: { op: "add", id: b.id, item: b } });
  assert.equal(calls.length, 1, "第二个同键请求必须等第一个完成");
  calls[0].resolve({ webTools: [a] }); await p1; await new Promise(setImmediate);
  assert.equal(calls.length, 2);
  assert.deepEqual([...context.__ui.uiGet("webTools")].map((x) => x.id), ["a1", "b2"], "旧回执不能倒盖第二次点击");
  calls[1].resolve({ webTools: [a, b, c] }); await p2; await new Promise(setImmediate);
  assert.deepEqual([...context.__ui.uiGet("webTools")].map((x) => x.id), ["a1", "b2", "c3"], "最新操作采用服务端合并结果");
});

test("M-18：uiSet 被拒后按服务端回滚，旧失败不得覆盖更新的操作", async () => {
  const a = entry(), b = entry({ id: "b2", name: "B" }), c = entry({ id: "c3", name: "C" });
  const posts = [];
  let gets = 0;
  const { ui, store } = uiVm((url, opts) => {
    if (!opts) { gets++; return Promise.resolve({ webTools: [a] }); }
    return new Promise((resolve, reject) => posts.push({ body: JSON.parse(opts.body), resolve, reject }));
  });
  const p1 = ui.uiSet("webTools", [a, b], { webToolsOp: { op: "add", id: b.id, item: b } });
  const err = new Error("full"); err.status = 409; err.body = { message: "full" };
  posts[0].reject(err);
  await p1.catch(() => {}); await new Promise(setImmediate); await new Promise(setImmediate);
  assert.equal(gets, 1);
  assert.deepEqual([...ui.uiGet("webTools")].map((x) => x.id), ["a1"]);
  assert.deepEqual(JSON.parse(store.get("cc.ui")).webTools.map((x) => x.id), ["a1"], "localStorage 镜像也要回滚");

  const p2 = ui.uiSet("webTools", [a, b], { webToolsOp: { op: "add", id: b.id, item: b } });
  const p3 = ui.uiSet("webTools", [a, b, c], { webToolsOp: { op: "add", id: c.id, item: c } });
  posts[1].reject(err); await p2.catch(() => {}); await new Promise(setImmediate);
  assert.equal(gets, 1, "第一次失败时已有第二次点击，不得回滚新操作");
  assert.equal(posts.length, 3);
  posts[2].resolve({ webTools: [a, c] }); await p3; await new Promise(setImmediate);
  assert.deepEqual([...ui.uiGet("webTools")].map((x) => x.id), ["a1", "c3"]);
});

test("M-18：旧本地 Web 入口逐项迁移；409 后不得复活被拒项", async () => {
  const a = entry(), b = entry({ id: "b2", name: "B" });
  let posts = 0;
  const rejected = uiVm((url, opts) => {
    if (!opts) return Promise.resolve({});
    posts++;
    assert.ok(JSON.parse(opts.body).webToolsOp, "迁移不得再发无基线整表");
    const e = new Error("refresh"); e.status = 409; return Promise.reject(e);
  }, { webTools: [a] });
  await rejected.ui.uiSync();
  assert.equal(posts, 1);
  assert.equal(rejected.ui.uiGet("webTools"), undefined);
  assert.equal(Object.hasOwn(JSON.parse(rejected.store.get("cc.ui")), "webTools"), false);

  const migrated = [];
  const success = uiVm((url, opts) => {
    if (!opts) return Promise.resolve({});
    const body = JSON.parse(opts.body); migrated.push(body.webToolsOp.item.id);
    return Promise.resolve({ webTools: body.webTools });
  }, { webTools: [a, b] });
  await success.ui.uiSync();
  assert.deepEqual(migrated, ["a1", "b2"]);
  assert.deepEqual([...success.ui.uiGet("webTools")].map((x) => x.id), ["a1", "b2"]);
});

function front() {  const file = path.join(ROOT, "gateway/web/app/08a-web-tools.js");
  const calls = [];
  const store = [entry(), entry({ id: "b2", name: "<Status>", url: "https://example.com", icon: "chart", enabled: false })];
  const context = {
    URL, console,
    window: { CCApp: { openWebTool: (url) => calls.push(url) }, open: (...a) => calls.push(a) },
    document: { addEventListener() {}, dispatchEvent() {} },
    localStorage: { getItem() { return null; }, setItem() {} },
    $: () => null,
    uiGet: (k) => k === "webTools" ? store : undefined,
    uiSet() {}, t: (x) => x, tk: (x) => x, esc: (x) => String(x).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
    toast() {}, confirm: () => true, CustomEvent: function () {},
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(file, "utf8") + "\n;globalThis.__wt={webToolUrl,webToolItems,webToolNavHtml,openWebToolEntry};", context, { filename: file });
  return { ...context.__wt, calls, context };
}

test("#277 前端保存前也校验，侧栏只画启用项并转义名称", () => {
  const w = front();
  assert.equal(w.webToolUrl("HTTP://LOCALHOST:8790"), "http://localhost:8790/");
  assert.throws(() => w.webToolUrl("javascript:alert(1)"));
  assert.equal(w.webToolItems().length, 1);
  const html = w.webToolNavHtml();
  assert.ok(html.includes("GrokBot"));
  assert.ok(!html.includes("<Status>"));
  assert.ok(html.includes('data-web-tool="a1"'));
  w.openWebToolEntry("a1");
  assert.deepEqual(w.calls, ["http://127.0.0.1:8790/"]);
  w.openWebToolEntry("b2");
  assert.equal(w.calls.length, 1, "停用项不能经导航函数打开");
  delete w.context.window.CCApp;
  w.openWebToolEntry("a1");
  assert.equal(w.calls.length, 1, "没有原生隔离桥时不能退回共享 Cookie 的新标签页");
});
