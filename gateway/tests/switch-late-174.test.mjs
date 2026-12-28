// 在会话 A 发起、回执到时已经切到 B（#174）：跑界面里真正的函数，外部依赖用桩
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const read = (f) => fs.readFileSync(new URL("../web/app/" + f, import.meta.url), "utf8");
const take = (src, start, end) => { const a = src.indexOf(start), b = src.indexOf(end, a); assert.ok(a >= 0 && b > a, start); return src.slice(a, b); };
const later = () => { let ok, bad; const p = new Promise((r, j) => { ok = r; bad = j; }); return { p, ok, bad }; };
const T = (k, o) => k.replace(/\{(\w+)\}/g, (_, n) => o[n]);
const viewSrc = read("02-chat-view.js");
const helpers = take(viewSrc, "  function sessApi(", "  // run / queue");

test("草稿放回：追加正文、按路径去重附件", () => {
  const store = {};
  const box = { localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } }, Date };
  const c = read("05-composer.js");
  vm.runInNewContext('const DRAFTS_KEY = "cc.drafts";\n' + take(c, "  function draftsRead()", "  let draftEpoch") +
    take(c, "  function draftPutAway(", "  /** 输入框有字") + "\nglobalThis.f = { draftPutAway, draftsRead };", box);
  box.f.draftPutAway("A", "第一段", [{ path: "/x" }]);
  box.f.draftPutAway("A", "第二段", [{ path: "/x" }, { path: "/y" }]);
  const d = JSON.parse(store["cc.drafts"]).A;
  assert.equal(d.text, "第一段\n\n第二段");
  assert.deepEqual(d.att.map((a) => a.path), ["/x", "/y"]);
});

test("删消息：回执到时已切走，B 的节点一个不动，提示说在原会话删了", async () => {
  const g = later(), toasts = [];
  const bMsgs = [{ classList: { contains: (c) => c === "bot" }, dataset: {}, remove() { throw new Error("不该动 B 的节点"); } }];
  const msgEl = { dataset: {}, remove() {}, querySelector: () => null };
  const box = {
    view: { sessionId: "A", gen: 1, next: null, cursor: null }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    chatEl: { querySelectorAll: (q) => q === ".msg.user" ? [msgEl] : bMsgs }, userTextOf: new Map([[msgEl, "hi"]]),
    histPages: () => [], isBusy: () => false, confirm: () => true, t: T, toast() {}, toastAct: (m) => toasts.push(m),
    api: () => g.p, JSON, encodeURIComponent, Number, openSession() {},
  };
  vm.runInNewContext(helpers + take(read("03-perm-status.js"), "  // 实时气泡起初没有 uuid。", "  // 分叉：保留到") + "\nglobalThis.f = deleteMsg;", box);
  const p = box.f(msgEl, "user");
  box.view.sessionId = "B"; box.view.gen = 2;
  g.ok({ ok: true, moved: { 0: 0 }, size: 10, undo: "u" });
  await p;
  assert.equal(bMsgs[0].dataset.orphan, undefined);
  assert.deepEqual(toasts, ["已在原来那个会话里删除"]);
});

test("回退：试算回来已切走，不弹确认框；分叉回执到时已切走，不把人拉过去", async () => {
  const src = read("03-perm-status.js");
  const g = later(), opened = [], toasts = [];
  const msgEl = { dataset: {}, compareDocumentPosition: () => 4, querySelector: () => null };
  const box = {
    view: { sessionId: "A", gen: 1 }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, chatEl: { querySelectorAll: () => [msgEl] },
    userTextOf: new Map([[msgEl, "hi"]]), isBusy: () => false, t: T, toast: (m) => toasts.push(m), toastAct: (m) => toasts.push("act:" + m),
    api: () => g.p, JSON, encodeURIComponent, openSession: (id) => opened.push(id), loadSessions() {},
    rewindDialog: () => { throw new Error("不该弹"); },
  };
  vm.runInNewContext(helpers + take(src, "  // 实时气泡起初没有 uuid。", "  function rewindDialog(") + "\nglobalThis.f = { forkFrom, rewindTo };", box);
  let p = box.f.rewindTo(msgEl);
  box.view.sessionId = "B";
  g.ok({ canRewind: true, files: [] });
  await p;
  assert.ok(toasts.includes("已切换会话，这次回退没有执行"));
  const g2 = later(); box.api = () => g2.p; box.view.sessionId = "A";
  p = box.f.forkFrom({ ...msgEl, compareDocumentPosition: () => 0 });
  box.view.sessionId = "B";
  g2.ok({ id: "F", kept: 3 });
  await p;
  assert.deepEqual(opened, []);
  assert.ok(toasts.some((m) => m.startsWith("act:已分叉")));
});

test("同 SID 切到另一项目副本：旧分叉回执不拉走，手动入口使用新会话实际 project", async () => {
  const src = read("03-perm-status.js"), g = later(), opened = [], actions = [], calls = [];
  const msgEl = { dataset: {}, querySelector: () => ({ dataset: { uuid: "reply-project-a" } }) };
  const box = {
    view: { sessionId: "same", sessionProject: "project-a", gen: 7 },
    chatEl: { querySelectorAll: () => [] }, userTextOf: new Map(), t: T,
    toast() {}, toastAct: (message, label, open) => actions.push({ message, label, open }), loadSessions() {},
    api: (url) => { calls.push(url); return g.p; }, JSON, encodeURIComponent,
    openSession: (...args) => opened.push(args),
  };
  vm.runInNewContext(helpers + take(src, "  // 实时气泡起初没有 uuid。", "  function rewindDialog(") + "\nglobalThis.f = forkFrom;", box);
  const p = box.f(msgEl);
  box.view.sessionProject = "project-b";   // gen 不变也要靠 project 认出不是原副本
  g.ok({ id: "forked", project: "project-c", kept: 2 });
  await p;
  assert.deepEqual(calls, ["/api/session/same/fork?project=project-a"]);
  assert.deepEqual(opened, [], "旧回执不能自动打开分叉、把另一副本的视图拉走");
  assert.equal(actions.length, 1);
  actions[0].open();
  assert.equal(opened.length, 1);
  assert.equal(opened[0][0], "forked");
  assert.equal(opened[0][3].project, "project-c");
});

test("分页历史：页内没有提问时用回复 uuid 分叉；页内正常路径不变", async () => {
  const src = read("03-perm-status.js"), calls = [], opened = [], toasts = [];
  const msgEl = { dataset: {}, querySelector: () => ({ dataset: { uuid: "reply-2" } }) };
  const box = {
    view: { sessionId: "A" }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    chatEl: { querySelectorAll: () => [] }, userTextOf: new Map(),
    t: T, toast: (m) => toasts.push(m), toastAct() {}, loadSessions() {},
    api: async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { id: "F", kept: 2 }; },
    JSON, encodeURIComponent, openSession: (id) => opened.push(id),
  };
  vm.runInNewContext(helpers + take(src, "  // 实时气泡起初没有 uuid。", "  function rewindDialog(") + "\nglobalThis.f = forkFrom;", box);
  await box.f(msgEl);
  assert.equal(calls.length, 1, `上一页提问不在 DOM 时也应当发请求；提示：${toasts.join(" / ")}`);
  assert.equal(calls[0].url, "/api/session/A/fork");
  assert.deepEqual(calls[0].body, { userText: "", after: 0, uuid: "", replyUuid: "reply-2" });
  assert.deepEqual(opened, ["F"]);

  const user = { dataset: { uuid: "user-2" }, compareDocumentPosition: () => 4 };
  box.chatEl.querySelectorAll = () => [user]; box.userTextOf.set(user, "第二问");
  await box.f(msgEl);
  assert.deepEqual(calls[1].body, { userText: "第二问", after: 0, uuid: "user-2" });
});

test("分页历史：页内没有提问时按回复 uuid 删除", async () => {
  const src = read("03-perm-status.js"), calls = [], toasts = [];
  const msgEl = { dataset: {}, querySelector: () => ({ dataset: { uuid: "reply-2" } }), remove() {} };
  const box = {
    view: { sessionId: "A", gen: 1, next: null, cursor: null }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    chatEl: { querySelectorAll: (q) => q === ".msg" ? [msgEl] : [] }, userTextOf: new Map(), histPages: () => [],
    isBusy: () => false, confirm: () => true, t: T, toast: (m) => toasts.push(m), toastAct() {}, openSession() {},
    api: async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true, moved: {}, size: 10, undo: "u" }; },
    JSON, encodeURIComponent, Number,
  };
  vm.runInNewContext(helpers + take(src, "  // 实时气泡起初没有 uuid。", "  // 分叉：保留到") + "\nglobalThis.f = deleteMsg;", box);
  await box.f(msgEl, "bot");
  assert.equal(calls.length, 1, toasts.join(" / "));
  assert.deepEqual(calls[0].body, { userText: "", after: 0, which: "bot", uuid: "", replyUuid: "reply-2", offs: [] });
});

test("实时无 uuid：还有未落盘或失败轮时，删除、分叉、回退都不能按 after 猜轮", async () => {
  const src = read("03-perm-status.js"), calls = [], toasts = [];
  const users = ["A", "B", "C"].map((id) => ({ id, dataset: {}, querySelector: () => null, remove() {} }));
  const bots = ["a", "b", "c"].map((id, i) => ({ id, dataset: { run: "run-" + id, done: i === 2 ? "bad" : "ok" }, querySelector: () => null, remove() {} }));
  const all = [users[0], bots[0], users[1], bots[1], users[2], bots[2]];
  for (const u of users) u.compareDocumentPosition = (target) => all.indexOf(target) > all.indexOf(u) ? 4 : 0;
  const box = {
    view: { sessionId: "A", gen: 1, next: null, cursor: null }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    chatEl: {
      querySelectorAll: (q) => q === ".msg.user" ? users : q === ".msg.bot" ? bots : all,
      querySelector: () => bots[2],
    },
    userTextOf: new Map(users.map((u) => [u, "同一句"])), histPages: () => [], isBusy: () => false,
    confirm: () => true, t: T, toast: (m) => toasts.push(m), toastAct() {}, openSession() {}, loadSessions() {},
    rewindDialog: () => null, JSON, encodeURIComponent, Number,
    api: async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      if (url.endsWith("/fork")) return { id: "F", kept: 2 };
      if (url.endsWith("/rewind")) return { canRewind: true, files: [] };
      return { ok: true, undo: "u", size: 10 };
    },
  };
  vm.runInNewContext(helpers + take(src, "  // 实时气泡起初没有 uuid。", "  function rewindDialog(") + "\nglobalThis.f = { deleteMsg, forkFrom, rewindTo };", box);
  await box.f.deleteMsg(users[1], "user");  // 后面的 C 启动前失败，after=1 会把 B 错认成 A
  await box.f.forkFrom(bots[1]);
  await box.f.rewindTo(users[1]);
  await box.f.deleteMsg(users[2], "user");  // C 自己没落盘，after=0 会错认成 B
  assert.deepEqual(calls, [], `不确定轮次时仍发了修改请求：${JSON.stringify(calls)}`);
  assert.ok(toasts.length >= 4);
});

test("失败且未落盘的实时消息不能加书签认领成前一条同文消息", async () => {
  const calls = [], toasts = [];
  const body = { children: [], classList: { contains: () => false } };
  const msg = { dataset: { run: "failed-live", done: "bad" }, classList: { contains: (c) => c === "user" },
    querySelector: (q) => q === ".bubble" ? body : null, querySelectorAll: () => [] };
  const box = {
    view: { sessionId: "A" }, t: T, toast: (m) => toasts.push(m), userTextOf: new Map([[msg, "同一句"]]),
    chatEl: { querySelectorAll: () => [msg], getBoundingClientRect: () => ({ top: 0 }) },
    post: async (...a) => { calls.push(a); return {}; }, api: async () => ({}), latest: () => () => true,
    MO: { play() {} }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, encodeURIComponent,
  };
  const guard = take(read("03-perm-status.js"), "  // 实时气泡起初没有 uuid。", "  // 删一条消息");
  const marks = take(read("18d-bookmarks.js"), "  const BMK =", "  function landOnMark");
  vm.runInNewContext(guard + "\n" + marks + "\nglobalThis.f = toggleMark;", box);
  await box.f(msg);
  assert.deepEqual(calls, []);
  assert.deepEqual(toasts, ["有消息还没存进会话记录，请重新打开会话后再操作"]);
});
