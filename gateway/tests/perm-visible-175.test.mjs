// 等确认的可见性与过期按钮（#175）：跑界面里真正的函数，DOM 用最小的桩
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const src = fs.readFileSync(new URL("../web/app/03-perm-status.js", import.meta.url), "utf8");
const flow = fs.readFileSync(new URL("../web/app/04-session-flow.js", import.meta.url), "utf8");
const take = (s, start, end) => { const a = s.indexOf(start), b = s.indexOf(end, a); assert.ok(a >= 0 && b > a, start); return s.slice(a, b); };
const T = (k, o) => k.replace(/\{(\w+)\}/g, (_, n) => (o || {})[n]);

test("整页盖着时来了确认请求：提醒一次，点「查看」打开那个会话；没开整页不打扰", () => {
  const acts = [], opened = [];
  const view = { sessionId: "A", sessionProject: "pa" };
  const box = { Set, srv: { runs: [{ id: "r1", sessionId: "B", sessionProject: "pb" }] }, view, curPage: "settings", t: T,
    sessRefInView: (id, project = "") => id === view.sessionId && (project || "") === (view.sessionProject || ""),
    toastAct: (m, b, fn) => acts.push([m, fn]), openSession: (...args) => opened.push(args), closePage() {} };
  vm.runInNewContext("let curPage = globalThis.curPage;" + take(src, "  const ASK_SEEN = new Set();", "  function pendingPerms()") + "\nglobalThis.f = askNotice;", box);
  box.f([{ id: "p1", runId: "r1" }]);
  box.f([{ id: "p1", runId: "r1" }]);
  assert.equal(acts.length, 1, "同一个请求只提醒一次");
  assert.equal(acts[0][0], "Claude 在等你确认");
  acts[0][1]();
  assert.equal(opened.length, 1);
  assert.equal(opened[0][0], "B");
  assert.equal(opened[0][1], null);
  assert.equal(opened[0][2], null);
  assert.equal(opened[0][3].project, "pb");
});

test("同 SID 不同副本的确认：点「查看」必须打开请求所属 project，不能只看 SID 当作当前会话", () => {
  const acts = [], opened = [];
  const view = { sessionId: "same", sessionProject: "pa" };
  const box = { Set, srv: { runs: [{ id: "rb", sessionId: "same", sessionProject: "pb" }] }, view, curPage: "settings", t: T,
    sessRefInView: (id, project = "") => id === view.sessionId && (project || "") === (view.sessionProject || ""),
    revealChat() {}, toastAct: (m, b, fn) => acts.push(fn), openSession: (...args) => opened.push(args) };
  vm.runInNewContext("let curPage = globalThis.curPage;" + take(src, "  const ASK_SEEN = new Set();", "  function pendingPerms()") + "\nglobalThis.f = askNotice;", box);
  box.f([{ id: "pb1", runId: "rb" }]);
  assert.equal(acts.length, 1, "另一副本等确认时，当前 A 不能把它吞掉");
  acts[0]();
  assert.equal(opened.length, 1);
  assert.equal(opened[0][0], "same");
  assert.equal(opened[0][1], null);
  assert.equal(opened[0][2], null);
  assert.equal(opened[0][3].project, "pb");
});

test("perm_mode 事件：在跑轮次的模式快照跟着改，并重排等着的计划卡", () => {
  const body = take(flow, '      case "perm_mode":', '      case "perm_request":');
  let refreshed = 0;
  const box = { state: { settings: {} }, setPermChip() {}, $: () => null, srv: { runs: [{ id: "r1", permMode: "default" }, { id: "r2", permMode: null }] }, refreshPlanActs: () => refreshed++ };
  vm.runInNewContext(`globalThis.f = (ev) => { switch (ev.type) { ${body} } };`, box);
  box.f({ type: "perm_mode", mode: "auto", runModes: { r1: "auto" } });
  assert.equal(box.srv.runs[0].permMode, "auto");
  assert.equal(box.srv.runs[1].permMode, null);
  assert.equal(refreshed, 1);
  // 计划卡按钮按新模式生成：auto 时有「按当前模式执行」
  const b2 = { srv: box.srv, state: { permissionMode: "auto" }, t: T, esc: (s) => s, modeLabel: (m) => m, permRules: () => [], permSuggestsEdits: () => false };
  vm.runInNewContext(take(src, "  const runMode = ", "  function PermCard(") + "\nglobalThis.f = permActions;", b2);
  b2.srv.runs[0].id = "r";
  assert.match(b2.f({ tool: "ExitPlanMode" }, "r"), /data-mode="auto" data-keep="1"/);
});

test("Bus-CE1：没有 runModes 的旧重放事件不得覆盖轮次实际模式", () => {
  const body = take(flow, '      case "perm_mode":', '      case "perm_request":');
  const box = { state: { settings: {} }, setPermChip() {}, $: () => null,
    srv: { runs: [{ id: "sched", permMode: "default" }] }, refreshPlanActs() {} };
  vm.runInNewContext(`globalThis.f = (ev) => { switch (ev.type) { ${body} } };`, box);
  box.f({ type: "perm_mode", mode: "bypassPermissions" });
  assert.equal(box.srv.runs[0].permMode, "default");
  assert.equal(box.state.settings.permissionMode, "bypassPermissions", "全局值仍更新，只是不冒充每轮实际值");
});

test("perm_mode：正看轮次的芯片用实际 runModes，旧或畸形事件不污染快照", () => {
  const body = take(flow, '      case "perm_mode":', '      case "perm_request":');
  const chips = [], select = { value: "" }, runs = [{ id: "r1", permMode: "plan" }, { id: "r2", permMode: "plan" }];
  const box = { state: { settings: {} }, setPermChip: (m) => chips.push(m), $: () => select,
    srv: { runs, run: runs[0] }, refreshPlanActs() {} };
  vm.runInNewContext(`globalThis.f = (ev) => { switch (ev.type) { ${body} } };`, box);
  box.f({ type: "perm_mode", mode: "auto", runModes: { r1: "default", r2: "auto" } });
  assert.deepEqual(runs.map((r) => r.permMode), ["default", "auto"]);
  assert.equal(chips.at(-1), "default"); assert.equal(select.value, "auto");
  box.f({ type: "perm_mode", mode: "bypassPermissions" });
  assert.deepEqual(runs.map((r) => r.permMode), ["default", "auto"], "旧事件没有 runModes，不能覆盖");
  assert.equal(chips.at(-1), "default", "当前轮芯片也不能被旧全局值覆盖");
  assert.equal(box.state.settings.permissionMode, "bypassPermissions");
  box.f({ type: "perm_mode", mode: "plan", runModes: [] });
  assert.deepEqual(runs.map((r) => r.permMode), ["default", "auto"], "畸形映射同样不动快照");
  box.f({ type: "perm_mode", runId: "r2", mode: "plan" });
  assert.equal(runs[1].permMode, "plan", "已有 ev.runId 分支保留");
  assert.equal(chips.at(-1), "default", "别的轮次不抢当前芯片");
});

test("权限 POST 回包按 runModes 更新；缺映射的旧回包不改各轮或当前芯片", async () => {
  const body = take(src, "  async function changePermMode(", "  // 回复底下");
  const runs = [{ id: "r1", permMode: "plan" }, { id: "r2", permMode: "plan" }];
  const chips = [], select = { value: "" };
  let response;
  const box = {
    state: { settings: {}, permissionMode: "default" }, srv: { runs, run: runs[0] },
    api: async () => response, confirm: () => true, $: () => select, setPermChip: (m) => chips.push(m),
    refreshPlanActs() {}, toast() {}, t: T, modeLabel: (m) => m,
  };
  vm.runInNewContext(body + "\nglobalThis.f = changePermMode;", box);
  response = { mode: "bypassPermissions", wanted: "bypassPermissions", runModes: { r1: "default", r2: "bypassPermissions" }, saved: true, live: true };
  assert.equal(await box.f("bypassPermissions"), true);
  assert.deepEqual(runs.map((r) => r.permMode), ["default", "bypassPermissions"]);
  assert.equal(chips.at(-1), "default"); assert.equal(select.value, "bypassPermissions");
  response = { mode: "auto", wanted: "auto", saved: true, live: true };
  assert.equal(await box.f("auto"), true);
  assert.deepEqual(runs.map((r) => r.permMode), ["default", "bypassPermissions"], "旧回包不改每轮快照");
  assert.equal(chips.at(-1), "default"); assert.equal(select.value, "auto");
});

test("#270：Auto 诊断依赖的权限 POST 失败会返回 false，界面可恢复按钮", async () => {
  const body = take(src, "  async function changePermMode(", "  // 回复底下");
  const select = { value: "auto" }, errors = [];
  const box = {
    state: { settings: { permissionMode: "auto" }, permissionMode: "auto" }, srv: { runs: [], run: null },
    api: async () => { throw new Error("offline"); }, confirm: () => true, $: () => select,
    setPermChip() {}, refreshPlanActs() {}, toast: (m, bad) => errors.push([m, bad]), t: T, modeLabel: (m) => m,
  };
  vm.runInNewContext(body + "\nglobalThis.f = changePermMode;", box);
  assert.equal(await box.f("default"), false);
  assert.equal(select.value, "auto");
  assert.deepEqual(errors, [["offline", true]]);
});

test("权限卡已填的内容：读出来、重建后填回去", () => {
  const mk = (props) => ({ ...props, classList: { _h: true, contains(c) { return c === "hidden" && this._h; }, toggle(c, v) { this._h = v; } } });
  const make = () => {
    const ins = [{ checked: false }, { checked: false }], others = [{ value: "" }], ta = { value: "" }, deny = mk({ querySelector: () => ta });
    return { ins, others, ta, deny, el: { querySelectorAll: (q) => q.includes("perm-other") ? others : ins, querySelector: (q) => q === ".perm-deny" ? deny : ta } };
  };
  const box = {};
  vm.runInNewContext(take(src, "  function permFormRead(", "  function onPermRequest(") + "\nglobalThis.f = { permFormRead, permFormRestore };", box);
  const a = make();
  a.ins[1].checked = true; a.others[0].value = "我的补充"; a.ta.value = "理由"; a.deny.classList._h = false;
  const form = box.f.permFormRead(a.el);
  const b = make();
  box.f.permFormRestore(b.el, form);
  assert.deepEqual(b.ins.map((x) => x.checked), [false, true]);
  assert.equal(b.others[0].value, "我的补充");
  assert.equal(b.ta.value, "理由");
  assert.equal(b.deny.classList._h, false);
});
