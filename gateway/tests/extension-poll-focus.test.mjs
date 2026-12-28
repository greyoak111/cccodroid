// 同源横扫：扩展页其他持续轮询区也不能重建掉操作按钮焦点。
// 切出真实生产函数，DOM / 状态均为夹具；不发起 GitHub 登录或模型下载。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const src = fs.readFileSync(new URL("../web/app/08-extensions.js", import.meta.url), "utf8");
const take = (start, end) => {
  const a = src.indexOf(start), b = src.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return src.slice(a, b);
};
const fill = (s, v = {}) => String(s).replace(/\{(\w+)\}/g, (m, k) => k in v ? String(v[k]) : m);
const attr = (s, name) => (s.match(new RegExp(`\\b${name}="([^"]*)"`)) || [])[1] || "";

function interactiveNode(document) {
  return {
    _inner: "", writes: 0, buttons: [],
    set innerHTML(html) {
      this._inner = html; this.writes++;
      this.buttons = [...html.matchAll(/<button\b([^>]*)>/g)].map((m) => ({
        dataset: { focus: attr(m[1], "data-focus"), lm: attr(m[1], "data-lm"), g: attr(m[1], "data-g") },
        focusCount: 0, focus() { this.focusCount++; document.activeElement = this; },
      }));
    },
    get innerHTML() { return this._inner; },
    querySelectorAll(selector) { return selector === "[data-focus]" ? this.buttons.filter((b) => b.dataset.focus) : []; },
    querySelector() { return null; },
    contains(el) { return this.buttons.includes(el); },
  };
}
const button = (node, key, value) => node.buttons.find((b) => b.dataset[key] === value);

test("模型目录轮询：进度变化保住取消按钮焦点，内容不变时不重建", () => {
  const document = { activeElement: null }, body = interactiveNode(document);
  const llmDl = { big: 6, fam: new Set(), items: new Map(), url: "", wasBusy: false, timer: 0 };
  const ctx = {
    document, llmDl, $: (id) => id === "llm-dl-body" ? body : null,
    t: fill, esc: (x) => String(x ?? ""), setTimeout: () => 1,
  };
  vm.runInNewContext(take("  function paintCatalog(r, live) {", "  $(\"tab-ext\").addEventListener(\"click\", async (e) => {") + "\nthis.paint = paintCatalog;", ctx);
  const model = { id: "fixture-model", fam: "fixture", params: 1, bytes: 4096, have: false, job: { phase: "downloading", done: 1, total: 4 } };
  const r = { items: [model], ram: 16 };
  ctx.paint(r, () => true);
  const before = button(body, "lm", "cancel"); assert.ok(before);
  document.activeElement = before;
  model.job = { ...model.job, done: 2 };
  ctx.paint(r, () => true);
  const after = button(body, "lm", "cancel");
  assert.notEqual(after, before);
  assert.equal(document.activeElement, after, "进度重画后焦点要在新 DOM 的同一按钮");
  assert.equal(after.dataset.focus, "lm:fixture-model:cancel");
  const writes = body.writes;
  ctx.paint(r, () => true);
  assert.equal(body.writes, writes, "相同轮询内容不再重建");
  assert.equal(button(body, "lm", "cancel"), after);
});

test("GitHub 设备码轮询：内容变化保住取消按钮焦点，相同状态不重建", async () => {
  const document = { activeElement: null }, box = interactiveNode(document);
  const ghAuth = { html: "", at: 0, timer: 0, polling: false, seq: 0 };
  const ctx = {
    document, ghAuth, pageVisit: 1, pageVisible: () => true, $: (id) => id === "gh-auth" ? box : null,
    t: fill, esc: (x) => String(x ?? ""), setTimeout: () => 1, clearTimeout() {}, toast() {},
  };
  vm.runInNewContext(take("  async function loadGhAuth(force, data) {", "  async function loadExtPlugins() {") + "\nthis.load = loadGhAuth;", ctx);
  const data = { installed: true, accounts: [], job: { state: "waiting", code: "FIXTURE-ONE", url: "https://github.com/login/device" } };
  await ctx.load(false, data);
  const before = button(box, "g", "cancel"); assert.ok(before);
  document.activeElement = before;
  data.job = { ...data.job, code: "FIXTURE-TWO" };
  await ctx.load(false, data);
  const after = button(box, "g", "cancel");
  assert.notEqual(after, before);
  assert.equal(document.activeElement, after, "一次性码更新不能把焦点留在旧按钮上");
  assert.equal(after.dataset.focus, "gh:cancel");
  const writes = box.writes;
  await ctx.load(false, data);
  assert.equal(box.writes, writes, "相同状态不再重建");
  assert.equal(button(box, "g", "cancel"), after);
});
