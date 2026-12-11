// 主 WebView 文件选择：只有聊天附件走原生大文件分流，网页自己的导入要拿回 File。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const core = read("../web/app/01-core.js");
const start = core.indexOf("  const webFilePick = (e) => {");
const end = core.indexOf("\n  document.addEventListener(\"click\", webFilePick, true);", start);
assert.ok(start >= 0 && end > start, "webFilePick 源码提取标记存在");
const declaration = core.slice(start, end);
const arrow = declaration.slice(declaration.indexOf("=") + 1).trim().replace(/;$/, "");
const makePicker = (window) => new Function("window", `"use strict"; return (${arrow});`)(window);

const input = (marked) => ({
  tagName: "INPUT", type: "file",
  hasAttribute: (name) => marked && name === "data-web-file",
});

test("会话、组件等标记输入会通知原生壳；普通附件和拍照不通知", () => {
  let calls = 0;
  const pick = makePicker({ CCApp: { webFile: () => { calls++; } } });
  pick({ target: input(true) });
  assert.equal(calls, 1);
  pick({ target: input(false) });
  pick({ target: { tagName: "TEXTAREA", type: "file", hasAttribute: () => true } });
  assert.equal(calls, 1, "只有 data-web-file 的文件输入框触发直传");
});

test("没有原生桥或桥调用失败时，不挡住 Web 版文件选择", () => {
  makePicker({})({ target: input(true) });
  const pick = makePicker({ CCApp: { webFile: () => { throw new Error("old host"); } } });
  assert.doesNotThrow(() => pick({ target: input(true) }));
});

test("所有静态及动态文件输入都明确分类，新增输入不能漏掉", () => {
  const sources = [read("../web/index.html"), read("../web/app/18-pdf-tools.js")];
  const tags = sources.flatMap((s) => [...s.matchAll(/<input\b[^>]*type="file"[^>]*>/g)].map((m) => m[0]));
  const ids = tags.map((tag) => (/\bid="([^"]+)"/.exec(tag) || [])[1]);
  assert.deepEqual(ids.sort(), ["cam-input", "custom-file", "ext-s-file", "file-input", "pdf-pick", "prof-file", "sess-import-file", "uf-file"].sort());
  for (const tag of tags) {
    const id = /\bid="([^"]+)"/.exec(tag)[1];
    const attachment = id === "file-input" || id === "cam-input";
    assert.equal(tag.includes("data-web-file"), !attachment, id + (attachment ? " 保留附件分流" : " 必须直传网页"));
  }
});

test("theme.js 的桥包装给 webFile 自动带口令，不把它暴露成免鉴权方法", () => {
  const theme = read("../web/theme.js");
  const end = theme.indexOf("})();", theme.indexOf("(function () {"));
  const calls = [];
  const raw = { keyed() { return true; }, webFile: (...args) => calls.push(args) };
  const box = {
    window: { CCApp: raw },
    location: { hash: "#k=0123456789abcdef0123456789abcdef" },
    sessionStorage: { setItem() {}, getItem() { return ""; } },
  };
  vm.runInNewContext(theme.slice(0, end + 5), box);
  assert.equal(typeof box.window.CCApp.webFile, "function");
  box.window.CCApp.webFile();
  assert.deepEqual(calls, [["0123456789abcdef0123456789abcdef"]]);
});
