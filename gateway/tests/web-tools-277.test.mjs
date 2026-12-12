// #277：用户级侧栏 Web 入口；保存时严格校验，导航另有原生防线。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { patchUi, readUi } from "../gw/uistore.mjs";
import { normalizeWebToolUrl, normalizeWebTools } from "../gw/webtools.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const entry = (over = {}) => ({ id: "a1", name: "GrokBot", url: "http://127.0.0.1:8790/", icon: "bot", enabled: true, ...over });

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

function front() {
  const file = path.join(ROOT, "gateway/web/app/08a-web-tools.js");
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
