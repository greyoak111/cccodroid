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

const input = (marked, id = "") => ({
  tagName: "INPUT", type: "file", id,
  hasAttribute: (name) => marked && name === "data-web-file",
});

test("聊天附件和拍照用带口令的 chatFile；会话、组件等保留旧壳 webFile 通知", () => {
  const calls = [];
  const pick = makePicker({ CCApp: { webFile: () => calls.push("web"), chatFile: () => calls.push("chat") } });
  pick({ target: input(true, "sess-import-file") });
  assert.deepEqual(calls, ["web"]);
  pick({ target: input(false, "file-input") });
  pick({ target: input(false, "cam-input") });
  assert.deepEqual(calls, ["web", "chat", "chat"], "聊天 input 不得再被旧 webFile 标志改道");
  pick({ target: { tagName: "TEXTAREA", type: "file", hasAttribute: () => true } });
  assert.equal(calls.length, 3);
});

test("旧壳没有 chatFile 时聊天附件不置网页标志，新壳没有 webFile 时网页导入照常", () => {
  let legacy = 0;
  const oldHost = makePicker({ CCApp: { webFile: () => { legacy++; } } });
  oldHost({ target: input(false, "file-input") });
  oldHost({ target: input(true, "sess-import-file") });
  assert.equal(legacy, 1, "旧壳仍靠 data-web-file 区分，聊天附件维持原生分流");
  assert.doesNotThrow(() => makePicker({ CCApp: { chatFile() {} } })({ target: input(true, "sess-import-file") }));
});

test("没有原生桥或桥调用失败时，不挡住 Web 版文件选择", () => {
  makePicker({})({ target: input(true) });
  const pick = makePicker({ CCApp: { webFile: () => { throw new Error("old host"); }, chatFile: () => { throw new Error("old host"); } } });
  assert.doesNotThrow(() => pick({ target: input(true) }));
  assert.doesNotThrow(() => pick({ target: input(false, "file-input") }));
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

test("theme.js 给 chatFile/webFile 自动带口令，预览兼容方法不暴露给主框架包装", () => {
  const theme = read("../web/theme.js");
  const end = theme.indexOf("})();", theme.indexOf("(function () {"));
  const calls = [];
  const raw = { keyed() { return true; }, webFile: (...args) => calls.push(["web", args]), chatFile: (...args) => calls.push(["chat", args]), webFilePreview() {} };
  const box = {
    window: { CCApp: raw },
    location: { hash: "#k=0123456789abcdef0123456789abcdef" },
    sessionStorage: { setItem() {}, getItem() { return ""; } },
  };
  vm.runInNewContext(theme.slice(0, end + 5), box);
  box.window.CCApp.webFile();
  box.window.CCApp.chatFile();
  assert.deepEqual(calls, [["web", ["0123456789abcdef0123456789abcdef"]], ["chat", ["0123456789abcdef0123456789abcdef"]]]);
  assert.equal(box.window.CCApp.webFilePreview, undefined, "主框架不需要调用预览兼容入口");
});
