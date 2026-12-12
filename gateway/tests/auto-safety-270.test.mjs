// Issue #270：Auto 安全检查不可用的现场诊断。跑真正的前端函数，DOM 只留本用例需要的最小形状。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const src = fs.readFileSync(new URL("../web/app/03-perm-status.js", import.meta.url), "utf8");
const flow = fs.readFileSync(new URL("../web/app/04-session-flow.js", import.meta.url), "utf8");
const pages = fs.readFileSync(new URL("../web/app/15-pages.js", import.meta.url), "utf8");
const take = (s, start, end) => { const a = s.indexOf(start), b = s.indexOf(end, a); assert.ok(a >= 0 && b > a, start); return s.slice(a, b); };
const T = (k) => k;

class El {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.listeners = {}; this.disabled = false; this.textContent = ""; this.className = ""; }
  appendChild(x) { this.children.push(x); return x; }
  addEventListener(k, f) { this.listeners[k] = f; }
  querySelector(sel) {
    const key = sel === "[data-auto-switch]" ? "autoSwitch" : sel === "[data-auto-help]" ? "autoHelp" : null;
    const walk = (x) => {
      if (key && Object.hasOwn(x.dataset, key)) return x;
      for (const c of x.children) { const hit = walk(c); if (hit) return hit; }
      return null;
    };
    return walk(this);
  }
}

function cardContext() {
  const calls = [], pages = [];
  const box = {
    document: { createElement: (tag) => new El(tag) }, t: T,
    changePermMode: async (mode) => { calls.push(mode); return box.modeOk; },
    openPage: (...a) => pages.push(a), modeOk: true,
  };
  vm.runInNewContext(take(src, "  async function autoSafetySwitch(", "  function AssistantView(") + "\nglobalThis.AutoSafetyCard = AutoSafetyCard; globalThis.autoSafetySwitch = autoSafetySwitch;", box);
  return { box, calls, pages };
}

test("#270：诊断卡显示时不改权限；用户点击后才切 default，且不自动重放", async () => {
  const { box, calls, pages } = cardContext();
  const card = box.AutoSafetyCard(), sw = card.querySelector("[data-auto-switch]"), help = card.querySelector("[data-auto-help]");
  assert.ok(card.children.some((x) => x.textContent.includes("不表示 MCP 断开")));
  assert.ok(card.children.some((x) => x.textContent.includes("无法确定是哪一环")));
  assert.ok(sw && help);
  assert.deepEqual(calls, [], "仅显示诊断不能改权限");
  assert.deepEqual(pages, []);
  await sw.listeners.click();
  assert.deepEqual(calls, ["default"], "唯一的权限动作是用户主动切到逐项确认");
  assert.equal(sw.disabled, true);
  assert.equal(sw.textContent, "已切换为逐项确认");
  await sw.listeners.click();
  assert.deepEqual(calls, ["default"], "重复点击不能重复提交");
  help.listeners.click();
  assert.deepEqual(pages, [["help", "auto-safety"]]);
});

test("#270：权限切换失败时恢复按钮，不能显示已成功", async () => {
  const { box, calls } = cardContext();
  box.modeOk = false;
  const card = box.AutoSafetyCard(), sw = card.querySelector("[data-auto-switch]"), before = sw.textContent;
  assert.equal(await box.autoSafetySwitch(sw), false);
  assert.deepEqual(calls, ["default"]);
  assert.equal(sw.disabled, false);
  assert.equal(sw.textContent, before);
});

test("#270：帮助入口定位实际的 Auto 正文段落，而不是不存在的折叠卡", () => {
  const body = take(pages, "  function markHelpTopics(", "  async function loadHelp(");
  const zh = { textContent: "自动模式提示安全检查在本会话不运行？", parentElement: { id: "" } };
  const en = { textContent: "Does Auto mode say its safety check does not run for this session?", parentElement: { id: "" } };
  const other = { textContent: "全部放行到底意味着什么。", parentElement: { id: "" } };
  let scrolled = 0;
  const target = { tagName: "P", scrollIntoView: () => scrolled++ };
  const box = { $: (id) => id === "help-auto-safety" ? target : null };
  vm.runInNewContext(body + "\nglobalThis.mark = markHelpTopics; globalThis.focus = focusHelpTopic;", box);
  box.mark({ querySelectorAll: (q) => q === "p > strong:first-child" ? [zh, en, other] : [] });
  assert.equal(zh.parentElement.id, "help-auto-safety");
  assert.equal(en.parentElement.id, "help-auto-safety");
  assert.equal(other.parentElement.id, "");
  box.focus("auto-safety");
  assert.equal(scrolled, 1);
  box.focus("other");
  assert.equal(scrolled, 1);
});

test("#270：流事件进入当前回复的诊断卡，不改 MCP 或工具状态", () => {
  const body = take(flow, '      case "auto_safety":', '      case "phase":');
  let shown = 0, scrolled = 0;
  const box = { av: { autoSafety: () => shown++ }, scrollDown: () => scrolled++ };
  vm.runInNewContext(`globalThis.f = (ev) => { switch (ev.type) { ${body} } };`, box);
  box.f({ type: "auto_safety" });
  assert.equal(shown, 1);
  assert.equal(scrolled, 1);
});
