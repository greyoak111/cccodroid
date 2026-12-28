// 社区反馈：工具包模块在下载轮询时神秘收回。执行真实 08-extensions.js，DOM 只模拟本节需要的状态。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../web/app/08-extensions.js", import.meta.url), "utf8");
const attr = (s, name) => (s.match(new RegExp(`\\b${name}="([^"]*)"`)) || [])[1] || "";

function harness() {
  const nodes = new Map(), timers = [];
  const document = { activeElement: null, querySelectorAll: () => [] };
  const classes = (initial = "") => ({
    s: new Set(initial.split(/\s+/).filter(Boolean)),
    add(x) { this.s.add(x); }, remove(x) { this.s.delete(x); }, contains(x) { return this.s.has(x); },
    toggle(x, force) { if (force == null) this.s.has(x) ? this.s.delete(x) : this.s.add(x); else if (force) this.s.add(x); else this.s.delete(x); },
  });
  const modList = {
    id: "mod-list", listeners: {}, _html: undefined, _innerHTML: "", rows: [],
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    set innerHTML(html) {
      this._innerHTML = html;
      this.rows = html.split('<div class="item xrow').slice(1).map((tail) => {
        const text = '<div class="item xrow' + tail;
        const row = {
          classList: classes(attr(text, "class")), dataset: { mod: attr(text, "data-mod") || attr(text, "data-id") },
          detail: { open: /<details\b[^>]*\bopen\b/.test(text) }, controls: [],
          querySelector(selector) { return selector === "details" ? this.detail : null; },
          querySelectorAll(selector) { return selector === "[data-focus]" ? this.controls.filter((c) => c.dataset.focus) : []; },
        };
        for (const m of text.matchAll(/<button\b([^>]*)>/g)) {
          const control = {
            tagName: "BUTTON", dataset: { c: attr(m[1], "data-c"), id: attr(m[1], "data-id"), focus: attr(m[1], "data-focus") },
            focusCount: 0, focus() { this.focusCount++; document.activeElement = this; },
          };
          row.controls.push(control);
        }
        return row;
      });
    },
    get innerHTML() { return this._innerHTML; },
    querySelectorAll(selector) {
      if (selector === ".xrow") return this.rows;
      if (selector === ".xrow.open") return this.rows.filter((r) => r.classList.contains("open"));
      if (selector === "[data-focus]") return this.rows.flatMap((r) => r.controls.filter((c) => c.dataset.focus));
      return [];
    },
    contains(el) { return this.rows.some((r) => r.controls.includes(el)); },
  };
  const node = (id) => {
    if (id === "mod-list") return modList;
    if (["llm-dl", "ext-storage"].includes(id)) return null;
    if (!nodes.has(id)) nodes.set(id, {
      id, innerHTML: "", textContent: "", dataset: {}, classList: classes(), listeners: {},
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    });
    return nodes.get(id);
  };
  let items = [
    { id: "modern", name: { zh: "现代编译型语言" }, desc: { zh: "旧说明" }, state: "ok", installed: 2000, download: 1000, key: ["zig"], commands: ["zig"], packages: ["zig"] },
    { id: "python", name: { zh: "Python" }, desc: { zh: "另一个模块" }, state: "ok", installed: 2000, download: 1000, key: [], commands: [], packages: [] },
  ];
  const box = {
    window: { I18N: { lang: "zh" } }, I18N: { lang: "zh" }, document,
    pageVisit: 1, pageVisible: () => true, pageOn: () => true,
    $: node, t: (s) => s, tk: (s) => s, esc: (s) => String(s ?? ""), isZh: () => true,
    localStorage: { getItem: () => null }, setPageSub() {}, webUrl: () => false,
    extOffNow: async () => ({ comp: [], mod: [] }), sameGet: (url) => box.api(url),
    api: async (url) => {
      assert.equal(url, "/api/devkit/modules");
      return { supported: true, modular: true, snapshot: "fixture", items: structuredClone(items) };
    },
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; }, clearTimeout() {},
  };
  vm.runInNewContext(source + "\nglobalThis.__loadModules = loadModules;", box, { filename: "08-extensions.js" });
  return { box, document, modList, change() { items = [{ ...items[0], desc: { zh: "轮询后的新说明" } }, items[1]]; } };
}

test("模块轮询重画保留同一模块的展开、嵌套详情和按钮焦点；内容没变不重建", async () => {
  const h = harness();
  await h.box.__loadModules();
  const before = h.modList.rows[0];
  assert.equal(before.dataset.mod, "modern");
  before.classList.add("open");
  before.detail.open = true;
  const oldFocus = before.controls.find((b) => b.dataset.c === "remove");
  assert.ok(oldFocus, "已装模块有卸载按钮");
  h.document.activeElement = oldFocus;

  h.change();
  await h.box.__loadModules();
  const after = h.modList.rows[0];
  assert.notEqual(after, before, "说明变了，列表确实重画");
  assert.ok(h.modList.innerHTML.includes('data-mod="modern"'), "模块行必须有跨重画稳定的身份");
  assert.equal(after.classList.contains("open"), true, "轮询不能收回已展开模块");
  assert.equal(after.detail.open, true, "嵌套的命令/包详情也不能收回");
  const newFocus = after.controls.find((b) => b.dataset.c === "remove");
  assert.equal(h.document.activeElement, newFocus, "焦点要移到新 DOM 的同一个按钮，不能留在已分离节点");
  assert.equal(newFocus.focusCount, 1);

  await h.box.__loadModules();
  assert.equal(h.modList.rows[0], after, "相同内容不重建 DOM");
});
