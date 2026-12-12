// #179：重放收尾批量补画正文时仍走重放的滚动合并——N 块不再是 N 次同步测量。
// 计数替身沿用报告里的复现脚本（DOM / Markdown / 定时器都是计数器，不是性能测试）
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const read = (f) => fs.readFileSync(new URL("../web/app/" + f, import.meta.url), "utf8");
const take = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
const scroll = take(read("01-core.js"), "  function scrollDown(force)", "  function relTime(");
const block = take(read("02-chat-view.js"), "  function TextBlock(", "  function ThinkBlock(");
const streamConsts = take(read("02-chat-view.js"), "  const STREAM_TICK =", "\n  function TextBlock(");
const streamSteps = Number(/\bSTREAM_STEPS = (\d+)/.exec(streamConsts)?.[1]);
assert.ok(streamSteps > 0, "use the production streaming budget instead of a test-only constant");
const ending = take(read("04-session-flow.js"), "  function endReplay()", "  function updateCtx(");

function run(n, { touch = false } = {}) {
  return vm.runInNewContext(`(() => {
    let reads = 0, writes = 0, top = 0, timerId = 0, rafId = 0;
    const timers = new Map(), rafs = new Map(), els = [];
    const node = () => ({ children: [], innerHTML: "", isConnected: true,
      append(...c) { this.children.push(...c); }, appendChild(c) { this.children.push(c); }, querySelectorAll() { return []; }, remove() {} });
    const document = { hidden: false, createElement: node };
    // TextBlock 的释放改造（dispose/trackChatBlock）在 vm 里也要有这两个自由变量
    const CHAT_BLOCKS = new WeakMap();
    const trackChatBlock = (b) => { CHAT_BLOCKS.set(b.el, b); return b; };
    const setTimeout = (fn) => { const id = ++timerId; timers.set(id, fn); return id; };
    const clearTimeout = (id) => timers.delete(id);
    const requestAnimationFrame = (fn) => { const id = ++rafId; rafs.set(id, fn); return id; };
    const cancelAnimationFrame = (id) => rafs.delete(id);
    const chatEl = { get scrollHeight() { reads++; return 1000; }, get scrollTop() { return top; }, set scrollTop(v) { writes++; top = v; } };
    const liveEl = { classList: { remove() {} } };
    const REPLAY_FLUSH = new Set();
    let busReplay = true, stick = true, touching = ${touch}, scrollRaf = 0, progTop = -1, replayCtx = null;
    const liveCtx = () => {}, safeSplit = () => -1, renderMd = (s) => s, enhanceMd = () => {}, setHtml = (el, h) => { el.innerHTML = h; };
    const streamTail = (el, s) => { el.innerHTML = renderMd(s); };
    const syncLivePerms = () => {};   // #249 起 endReplay 会补画漏收的权限卡；本测试只关心滚动，stub 掉
    ${streamConsts}
    ${scroll}
    ${block}
    ${ending}
    for (let i = 0; i < ${n}; i++) { const b = TextBlock(node(), true); b.set("块 " + i); els.push(b.el); }
    endReplay();
    const now = reads;
    for (const [id, fn] of [...rafs]) { rafs.delete(id); fn(); }
    return { now, total: reads, writes, top, replay: busReplay, timers: timers.size, texts: els.map((e) => e.children[1].innerHTML).join("|") };
  })()`);
}

// 单段实时正文：逐 tick 主动走真实 TextBlock，检查生产 STREAM_STEPS 下的排空速度和收尾加速。
function pace(n, finish = false) {
  return vm.runInNewContext(`(() => {
    let timerId = 0; const timers = new Map();
    const node = () => ({ children: [], innerHTML: "", isConnected: false,
      append(...c) { this.children.push(...c); }, appendChild(c) { this.children.push(c); }, querySelectorAll() { return []; }, remove() {} });
    const document = { hidden: false, createElement: node };
    const CHAT_BLOCKS = new WeakMap();
    const trackChatBlock = (b) => { CHAT_BLOCKS.set(b.el, b); return b; };
    const setTimeout = (fn) => { const id = ++timerId; timers.set(id, fn); return id; };
    const clearTimeout = (id) => timers.delete(id);
    const REPLAY_FLUSH = new Set();
    let busReplay = false;
    const liveCtx = () => {}, safeSplit = () => -1, renderMd = (s) => s, enhanceMd = () => {}, setHtml = (el, h) => { el.innerHTML = h; };
    const streamTail = (el, s) => { el.innerHTML = renderMd(s); };
    ${streamConsts}
    ${block}
    const b = TextBlock(node(), true);
    b.append("x".repeat(${n}));
    if (${finish}) b.finish();
    let ticks = 0;
    while (timers.size && ticks < 200) {
      const pending = [...timers.values()]; timers.clear();
      for (const fn of pending) { ticks++; fn(); }
    }
    return { ticks, text: b.el.children[1].innerHTML, timers: timers.size };
  })()`);
}

test("收尾补画 1 / 40 / 80 块正文：只同步测量一次，没有多余 rAF；正文一字不差", () => {
  for (const n of [1, 40, 80]) {
    const r = run(n);
    assert.equal(r.now, 1, n + " 块：收尾时只读一次 scrollHeight（原来是 n+1）");
    assert.equal(r.total, 1, n + " 块：补画排下的 rAF 已撤掉");
    assert.equal(r.top, 1000, "到底");
    assert.equal(r.replay, false);
    assert.equal(r.timers, 0, "正文定时器都清了");
    assert.equal(r.texts, Array.from({ length: n }, (_, i) => "块 " + i).join("|"));
  }
});

test("400 / 1000 字实时正文都在生产预算内追平；收尾仍约三倍速", () => {
  for (const n of [400, 1000]) {
    const r = pace(n);
    assert.ok(r.ticks <= streamSteps, n + " 字不能在尾部退化成几十个两字 tick");
    assert.equal(r.text, "x".repeat(n));
    assert.equal(r.timers, 0);
  }
  const normal = pace(400), ending = pace(400, true);
  assert.ok(ending.ticks <= Math.ceil(streamSteps / 3) + 1, "ending 只多一次最终 paint");
  assert.ok(ending.ticks < normal.ticks / 2);
  assert.equal(ending.text, "x".repeat(400));
});

// 多段实时正文：第一段完全追平后，第二段按自己的突发长度分配步长，不受历史前缀影响。
function paceAfterCatchup(prefix, next) {
  return vm.runInNewContext(`(() => {
    let timerId = 0; const timers = new Map();
    const node = () => ({ children: [], innerHTML: "", isConnected: false,
      append(...c) { this.children.push(...c); }, appendChild(c) { this.children.push(c); }, querySelectorAll() { return []; }, remove() {} });
    const document = { hidden: false, createElement: node };
    const CHAT_BLOCKS = new WeakMap();
    const trackChatBlock = (b) => { CHAT_BLOCKS.set(b.el, b); return b; };
    const setTimeout = (fn) => { const id = ++timerId; timers.set(id, fn); return id; };
    const clearTimeout = (id) => timers.delete(id);
    const REPLAY_FLUSH = new Set();
    let busReplay = false;
    const liveCtx = () => {}, safeSplit = () => -1, renderMd = (s) => s, enhanceMd = () => {}, setHtml = (el, h) => { el.innerHTML = h; };
    const streamTail = (el, s) => { el.innerHTML = renderMd(s); };
    ${streamConsts}
    ${block}
    const b = TextBlock(node(), true);
    b.append("x".repeat(${prefix}));
    let guard = 0;
    while (timers.size && guard++ < 200) {
      const pending = [...timers.values()]; timers.clear();
      for (const fn of pending) fn();
    }
    b.append("y".repeat(${next}));
    const first = [...timers.values()]; timers.clear();
    for (const fn of first) fn();
    return { rendered: b.el.children[1].innerHTML.length, prefix: ${prefix}, next: ${next} };
  })()`);
}

test("a small delta after a long caught-up prefix is still paced", () => {
  const r = paceAfterCatchup(2400, 24);
  assert.equal(r.rendered - r.prefix, 2, "first tick shows two characters from the new burst, not the whole delta");
});

test("手指按着：收尾不把人拉到底", () => {
  const r = run(40, { touch: true });
  assert.equal(r.writes, 0);
  assert.equal(r.total, 0);
});
