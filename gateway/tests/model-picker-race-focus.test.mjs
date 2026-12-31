// 回归测试：12-model-caps.js 和 04-session-flow.js 的会话 / 项目上下文
// 1. openModelPicker 切接口加载在途时输入搜索词，不得搜出旧接口 ML 或错配提交 { provider: B, model: alpha-A }；
// 2. #model-chip（display:contents）移除容器无效 role/tabIndex，改由内部持久化 <button.chip> 承载焦点与 OV anchor，重绘不断连。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

function sliceSource() {
  const src = fs.readFileSync(new URL("../web/app/12-model-caps.js", import.meta.url), "utf8");
  const a = src.indexOf("  const RECENT_KEY =");
  const b = src.indexOf("  let ctxSeq = 0;", a);
  assert.ok(a >= 0 && b > a, "12-model-caps.js slice markers exist");
  return src.slice(a, b);
}

/** 轻量 DOM 桩：足以驱动 paintModel 与 openModelPicker 的真实选择器、dataset、classList 和事件冒泡 */
function createMiniDom() {
  const parseAttrs = (attrStr) => {
    const attrs = Object.create(null);
    const dataset = Object.create(null);
    const re = /([a-zA-Z_:][\w:.-]*)(?:="([^"]*)")?/g;
    let m;
    while ((m = re.exec(attrStr))) {
      const k = m[1], v = m[2] ?? "";
      attrs[k] = v;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        dataset[camel] = v;
      }
    }
    return { attrs, dataset };
  };

  function makeEl(tag, attrStr = "", parent = null) {
    const { attrs, dataset } = parseAttrs(attrStr);
    const classes = new Set((attrs.class || "").split(/\s+/).filter(Boolean));
    const listeners = new Map();
    let html = "", text = "", children = [];
    const el = {
      tagName: tag.toUpperCase(),
      id: attrs.id || "",
      title: attrs.title || "",
      value: attrs.value || "",
      dataset,
      attrs,
      parentElement: parent,
      isConnected: parent ? parent.isConnected : false,
      style: {},
      tabIndex: attrs.tabindex != null ? Number(attrs.tabindex) : -1,
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, on) => {
          const next = on === undefined ? !classes.has(c) : !!on;
          if (next) classes.add(c); else classes.delete(c);
          return next;
        },
        contains: (c) => classes.has(c),
      },
      setAttribute(k, v) {
        attrs[k] = String(v);
        if (k === "id") el.id = String(v);
      },
      getAttribute(k) { return attrs[k] ?? null; },
      removeAttribute(k) {
        delete attrs[k];
        if (k === "tabindex") el.tabIndex = -1;
      },
      get innerHTML() { return html; },
      set innerHTML(v) {
        for (const c of children) disconnect(c);
        html = String(v ?? "");
        text = html.replace(/<[^>]+>/g, "");
        children = parseHtml(html, el);
      },
      get textContent() { return text; },
      set textContent(v) {
        for (const c of children) disconnect(c);
        children = [];
        text = String(v ?? "");
        html = text;
      },
      get firstElementChild() { return children[0] || null; },
      get children() { return children; },
      appendChild(child) {
        child.parentElement = el;
        connect(child, el.isConnected);
        children.push(child);
        return child;
      },
      remove() {
        if (el.parentElement) {
          const idx = el.parentElement.children.indexOf(el);
          if (idx >= 0) el.parentElement.children.splice(idx, 1);
          el.parentElement = null;
        }
        disconnect(el);
      },
      getBoundingClientRect() {
        return tag.toLowerCase() === "span" && el.id === "model-chip"
          ? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
          : { left: 40, right: 140, top: 600, bottom: 624, width: 100, height: 24 };
      },
      getClientRects() {
        return tag.toLowerCase() === "span" && el.id === "model-chip" ? [] : [el.getBoundingClientRect()];
      },
      scrollIntoView() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async dispatch(type, init = {}) {
        let stopped = false;
        const ev = {
          type,
          target: init.target || el,
          key: init.key || "",
          preventDefault() {},
          stopPropagation() { stopped = true; },
        };
        let cur = el;
        while (cur && !stopped) {
          for (const fn of cur._listeners(type)) await fn(ev);
          cur = cur.parentElement;
        }
      },
      _listeners: (type) => listeners.get(type) || [],
      matches(sel) { return matchSelector(el, sel); },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (matchSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) { return findAll(el, sel)[0] || null; },
      querySelectorAll(sel) { return findAll(el, sel); },
    };
    return el;
  }

  function connect(node, flag) {
    node.isConnected = flag;
    for (const c of node.children) connect(c, flag);
  }
  function disconnect(node) { connect(node, false); }

  function matchSingle(el, part) {
    const attrM = /^([a-z0-9_-]+)?(?:\.([a-z0-9_-]+))?(?:\[([a-z0-9_-]+)(?:="([^"]*)")?\])?$/i.exec(part);
    if (!attrM) return false;
    const [, tag, cls, ak, av] = attrM;
    if (tag && el.tagName !== tag.toUpperCase()) return false;
    if (cls && !el.classList.contains(cls)) return false;
    if (ak) {
      if (!(ak in el.attrs)) return false;
      if (av !== undefined && el.attrs[ak] !== av) return false;
    }
    return true;
  }
  function matchChain(el, chain) {
    let cur = el;
    for (let i = chain.length - 1; i >= 0; i--) {
      if (i === chain.length - 1) {
        if (!matchSingle(cur, chain[i])) return false;
      } else {
        cur = cur.parentElement;
        while (cur && !matchSingle(cur, chain[i])) cur = cur.parentElement;
        if (!cur) return false;
      }
    }
    return true;
  }
  function matchSelector(el, sel) {
    return sel.split(",").some((s) => matchChain(el, s.trim().split(/\s+/).filter(Boolean)));
  }
  function findAll(root, sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (matchSelector(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(root);
    return out;
  }

  // 解析项目中用到的单层/嵌套标签树（div / span / button / label / input / small / b / svg / circle / path）
  function parseHtml(str, parent) {
    const roots = [];
    const stack = [{ children: roots, el: parent }];
    const voidTags = new Set(["input", "img", "br", "hr", "circle", "path"]);
    const tagRe = /<\/?([a-zA-Z0-9-]+)([^>]*)>/g;
    let last = 0, m;
    while ((m = tagRe.exec(str))) {
      const [full, rawTag, rest] = m;
      const tag = rawTag.toLowerCase();
      const closing = full.startsWith("</");
      const selfClose = rest.trim().endsWith("/") || voidTags.has(tag);
      if (m.index > last) {
        const chunk = str.slice(last, m.index);
        const topEl = stack[stack.length - 1].el;
        if (topEl && topEl !== parent) topEl.attrs._text = (topEl.attrs._text || "") + chunk;
      }
      last = tagRe.lastIndex;
      if (closing) {
        if (stack.length > 1) stack.pop();
      } else {
        const p = stack[stack.length - 1];
        const node = makeEl(tag, rest.replace(/\/$/, ""), p.el);
        node.isConnected = p.el ? p.el.isConnected : false;
        p.children.push(node);
        if (!selfClose) stack.push({ children: node.children, el: node });
      }
    }
    return roots;
  }

  const body = makeEl("body");
  body.isConnected = true;
  const modelEl = makeEl("span", 'id="model-chip"', body);
  modelEl.setAttribute("role", "button");
  modelEl.tabIndex = 0;
  modelEl.textContent = "—";
  body.appendChild(modelEl);

  const byId = (node, id) => {
    if (node.id === id) return node;
    for (const c of node.children) {
      const hit = byId(c, id);
      if (hit) return hit;
    }
    return null;
  };

  return {
    body,
    modelEl,
    document: {
      body,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => byId(body, id),
    },
  };
}

function setupVm(apiHandler) {
  const dom = createMiniDom();
  const storage = new Map();
  const opened = [];
  const picked = [];
  const state = {
    serverStatus: { provider: "provA" },
    settings: { model: "alpha-A", effort: "high" },
    sessEff: { provider: "provA", model: "alpha-A", effort: "high", effortRun: "high" },
    provList: [
      { id: "provA", label: "Provider A", usable: true, hidden: false },
      { id: "provB", label: "Provider B", usable: true, hidden: false },
    ],
  };
  const view = { sessionId: "sid-1", sessionProject: "", gen: 1 };
  const box = {
    state,
    view,
    modelEl: dom.modelEl,
    document: dom.document,
    innerWidth: 390,
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    $: (id) => dom.document.getElementById(id),
    esc: (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    t: (s, vars) => (vars ? s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "") : s),
    uiI: () => "×",
    MM_IMG: () => "",
    provEn: () => false,
    colRect: () => ({ left: 0, right: 390, width: 390, top: 0 }),
    fixedH: () => 740,
    syncCapsScope() {},
    loadCaps() {},
    loadCtxModel() {},
    qbLoad: async () => {},
    QB: {},
    toast() {},
    confirm: () => true,
    OV: {
      open(el, opts) {
        dom.body.appendChild(el);
        opened.push({ el, opts });
        return el;
      },
      close(el) { el.remove(); },
    },
    api: apiHandler,
  };
  const code = sliceSource() + "\nglobalThis._exports = { paintModel, openModelPicker, pickLog: [] };";
  vm.runInNewContext(code, box, { filename: "12-model-caps.js" });
  // 拦截实际送到 /api/session-model 的 POST 参数
  return { dom, box, state, view, opened, picked };
}

test("#model-chip：移除无布局盒容器的 role/tabIndex，内部持久化真实 button 且重绘不断连", async () => {
  const { dom, box, opened } = setupVm(async () => ({
    provider: "provA",
    current: "claude-opus-4-6",
    effort: "high",
    effortLevels: ["low", "medium", "high"],
    effortKnown: true,
    models: [{ id: "claude-opus-4-6", context_window: 204800 }],
  }));

  // 容器本身不再挂无效 role="button" 或 tabIndex=0
  assert.equal(dom.modelEl.getAttribute("role"), null);
  assert.equal(dom.modelEl.tabIndex, -1);

  const btn1 = dom.modelEl.querySelector("button.chip");
  assert.ok(btn1, "存在真实 <button class='chip'>");
  assert.equal(btn1.getAttribute("type"), "button");
  assert.equal(btn1.isConnected, true);
  assert.equal(btn1.getClientRects().length, 1, "真实 button 拥有非空布局盒，可接收焦点");

  // 多次重绘（切换型号/档位）必须复用同一个 button 实例，确保 OV 关闭时 it.from.isConnected 仍为 true
  box._exports.paintModel("claude-opus-4-6");
  const btn2 = dom.modelEl.querySelector("button.chip");
  assert.equal(btn2, btn1, "paintModel 原位更新，不销毁原 button 焦点节点");
  assert.ok(btn2.querySelector(".mc-name"));
  assert.ok(btn2.querySelector(".mc-eff"));

  await btn1.dispatch("click", { target: btn1 });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].opts.anchor, btn1, "OV.open 锚定在真实 button 上");
});

test("openModelPicker：切接口 B 加载在途时搜索，清空旧接口 A 清单且彻底阻断 { provider: B, model: alpha-A } 串台", async () => {
  let resolveB;
  const sessionModelPosts = [];
  const { box } = setupVm(async (url, opts) => {
    if (url.startsWith("/api/session-model")) {
      const body = opts?.body ? JSON.parse(opts.body) : {};
      sessionModelPosts.push(body);
      return { provider: body.provider || "provA", model: body.model || "alpha-A", rec: body };
    }
    if (url.includes("browse=provB")) {
      return new Promise((r) => { resolveB = r; });
    }
    return {
      provider: "provA",
      current: "alpha-A",
      effort: "high",
      effortLevels: ["low", "medium", "high"],
      effortKnown: true,
      models: [{ id: "alpha-A", context_window: 204800 }],
    };
  });

  await box._exports.openModelPicker();
  const modal = box.$("model-pick");
  assert.ok(modal, "弹层已打开");

  // 初始接口 A 的 alpha-A 已渲染（含「最近用过」与「全部」各 1 项，均标记 data-prov="provA"）
  const firstItems = modal.querySelectorAll(".mp-list .mp-item");
  assert.ok(firstItems.length >= 1, "接口 A 初始型号已渲染");
  assert.ok(firstItems.every((it) => it.dataset.id === "alpha-A" && it.dataset.prov === "provA"));
  const staleItemA = firstItems[0];

  // 点击切换到接口 B（此时 B 的 /api/models 请求挂起未返回）
  const btnProvB = modal.querySelector('button[data-prov="provB"]');
  assert.ok(btnProvB, "存在接口 B 切换按钮");
  const switchPromise = btnProvB.dispatch("click", { target: btnProvB });
  await new Promise((r) => setImmediate(r));

  // 在 B 仍在读取中时往搜索框输入 "alpha"
  const q = modal.querySelector(".mp-q");
  q.value = "alpha";
  await q.dispatch("input", { target: q });

  // 列表必须维持「读取中…」，绝不能搜出旧接口 A 的 alpha-A！
  assert.equal(modal.querySelectorAll(".mp-list .mp-item").length, 0, "加载在途搜索不得渲染上一家接口的旧型号");
  assert.match(modal.querySelector(".mp-list").innerHTML, /读取中/);

  // 即使模拟旧 DOM 节点迟到冒泡点击，也因 loading 与 data-prov 校验被拒绝
  const listEl = modal.querySelector(".mp-list");
  await listEl.dispatch("click", { target: staleItemA });
  assert.equal(sessionModelPosts.length, 0, "严禁合成 { provider: provB, model: alpha-A }");

  // 接口 B 返回真实清单后，自动按刚才输入的 "alpha" 过滤出 B 自己的 alpha-B，点击后正确提交 provB + alpha-B
  resolveB({
    provider: "provA",   // 旧服务端省略 listProvider 时，provider 仍指会话，清单按显式 browse 归属
    current: "beta-B",
    effortLevels: [],
    effortKnown: false,
    models: [
      { id: "alpha-B", context_window: 131072 },
      { id: "beta-B", context_window: 131072 },
    ],
  });
  await switchPromise;

  const itemsB = modal.querySelectorAll(".mp-list .mp-item");
  assert.equal(itemsB.length, 1);
  assert.equal(itemsB[0].dataset.id, "alpha-B");
  assert.equal(itemsB[0].dataset.prov, "provB");

  await itemsB[0].dispatch("click", { target: itemsB[0] });
  assert.equal(sessionModelPosts.length, 1);
  assert.equal(sessionModelPosts[0].provider, "provB");
  assert.equal(sessionModelPosts[0].model, "alpha-B");
});

test("openModelPicker：清单归属优先 listProvider，现有会话切换时连同目标接口一起提交", async () => {
  let body;
  const { box } = setupVm(async (url, opts) => {
    if (url === "/api/session-model") {
      body = JSON.parse(opts.body);
      return { ...body, rec: body };
    }
    return { provider: "provA", listProvider: "provB", models: [{ id: "beta-B" }] };
  });
  await box._exports.openModelPicker();
  const item = box.$("model-pick").querySelector(".mp-list .mp-item");
  assert.equal(item.dataset.prov, "provB");
  await item.dispatch("click");
  assert.equal(body.provider, "provB");
  assert.equal(body.model, "beta-B");
});

test("openModelPicker：全局 A、项目默认 B，首次不猜 browse，按响应标注且新对话钉在 B", async () => {
  const calls = [];
  const { box, view, state } = setupVm(async (url) => {
    calls.push(url);
    return { provider: "provB", listProvider: "provB", current: "beta-B", models: [{ id: "beta-B" }] };
  });
  Object.assign(view, { sessionId: null, projectId: "projB" });
  state.sessEff = null;
  await box._exports.openModelPicker();
  assert.deepEqual(calls, ["/api/models?project=projB"]);
  const modal = box.$("model-pick");
  const current = modal.querySelector('button[data-prov="provB"]');
  assert.ok(current.classList.contains("on") && current.classList.contains("cur"));
  assert.match(modal.querySelector(".mp-follow").innerHTML, /Provider B/);
  const item = modal.querySelector(".mp-list .mp-item");
  assert.equal(item.dataset.prov, "provB");
  await item.dispatch("click");
  assert.equal(state.pendingModel.provider, "provB");
  assert.equal(state.pendingModel.model, "beta-B");
});

test("openModelPicker：显式切回全局 A 也带 browse，拒绝网关回退到 B 的清单", async () => {
  const calls = [];
  const { box, state } = setupVm(async (url) => {
    calls.push(url);
    return { provider: "provB", listProvider: "provB", models: [{ id: "beta-B" }] };
  });
  state.sessEff = null;
  await box._exports.openModelPicker();
  const modal = box.$("model-pick");
  await modal.querySelector('button[data-prov="provA"]').dispatch("click");
  assert.deepEqual(calls, ["/api/models?sid=sid-1", "/api/models?sid=sid-1&browse=provA"]);
  assert.equal(modal.querySelectorAll(".mp-list .mp-item").length, 0);
  assert.equal(modal.isConnected, false);
});

test("openModelPicker：会话、待发项目或同 SID 所属项目切换，迟到响应不能污染接口或清单", async () => {
  for (const key of ["sessionId", "projectId", "sessionProject"]) {
    let release;
    const { box, view, state } = setupVm(() => new Promise((resolve) => { release = resolve; }));
    if (key === "projectId") Object.assign(view, { sessionId: null, projectId: "projB" });
    const before = state.provList;
    const waiting = box._exports.openModelPicker();
    const modal = box.$("model-pick");
    view[key] = "changed";
    release({ provider: "provB", providers: [], models: [{ id: "beta-B" }] });
    await waiting;
    assert.equal(state.provList, before, key);
    assert.equal(modal.querySelectorAll(".mp-list .mp-item").length, 0, key);
    assert.equal(modal.isConnected, false, key);
  }
});

test("openModelPicker：已渲染的模型不得被点选提交到另一会话", async () => {
  const calls = [];
  const { box, view } = setupVm(async (url) => {
    calls.push(url);
    return { provider: "provA", listProvider: "provA", models: [{ id: "alpha-A" }] };
  });
  await box._exports.openModelPicker();
  const item = box.$("model-pick").querySelector(".mp-list .mp-item");
  view.sessionId = "sid-2";
  await item.dispatch("click");
  assert.deepEqual(calls, ["/api/models?sid=sid-1"]);
});

function helloForProject(manual) {
  const src = fs.readFileSync(new URL("../web/app/04-session-flow.js", import.meta.url), "utf8");
  const a = src.indexOf("  function belongs(ev)"), b = src.indexOf("  function calmStatus(", a);
  assert.ok(a >= 0 && b > a);
  const view = {
    sessionId: null, projectId: "p1", adoptDrafts: manual,
    cids: new Set(["mine"]), runIds: new Set(), cidRuns: new Map(),
  };
  const saved = [];
  const box = {
    state: { serverStatus: {} }, view, helloCount: 0, runSid: new Map(), t: (s) => s,
    applyState() {}, beginReplay() {}, paintProjChip() {}, pickViewRun() {}, renderSessions() {},
    showWelcome() {}, renderInterrupted() {}, calmStatus() {}, draftAdopt() {}, adoptPendingModel() {}, loadCaps() {},
    saveUiState() { saved.push([view.sessionId, view.projectId]); },
    resetView() { view.projectId = null; view.cids = new Set(); view.runIds = new Set(); },
  };
  vm.runInNewContext(src.slice(a, b), box, { filename: "04-session-flow.js" });
  const runs = [
    { id: "other", req: { projectId: "p2" } }, { id: "unknown" },
    { id: "same", req: { projectId: "p1" } }, { id: "owned", cid: "mine", req: { projectId: "p2" } },
    { id: "established", sessionId: "sid-3", req: { projectId: "p1" } },
  ];
  box.onBus({ type: "hello", run: runs[0], runs });
  return { box, view, saved };
}

test("onHello：已选待发项目只接同项目和匹配 CID 的无 SID 轮次，其他 init 不改变持久化选择", () => {
  const { box, view, saved } = helloForProject(false);
  assert.deepEqual([...view.runIds], ["same", "owned"]);
  for (const runId of ["other", "unknown"]) box.onBus({ type: "init", runId, sessionId: "sid-2" });
  assert.equal(view.sessionId, null);
  assert.equal(view.projectId, "p1");
  assert.deepEqual(saved, [[null, "p1"]]);
});

test("onHello：用户主动恢复仍能接回全部无 SID 草稿", () => {
  const { view } = helloForProject(true);
  assert.deepEqual([...view.runIds], ["other", "unknown", "same", "owned"]);
  assert.equal(view.adoptDrafts, false);
});
