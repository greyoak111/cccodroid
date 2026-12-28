// 在同一个 VM 运行实际的模型选择、能力读写、面板渲染和命令补全，人工打乱网络回执顺序。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

function part(file, start, end) {
  const source = fs.readFileSync(new URL("../web/app/" + file, import.meta.url), "utf8");
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, file + " " + start);
  return source.slice(a, b);
}
const model = "12-model-caps.js";
const source = [
  part("01-core.js", "  const LATEST =", "  let toastTimer"),
  part(model, "  const own =", "  function paintModel("),
  part(model, "  function capsQuery()", '  $("caps-q").addEventListener'),
  part("05-composer.js", "  function openCmdPalette(", "  async function openFilePalette("),
].join("\n");
const flush = () => new Promise(resolve => setImmediate(resolve));
const caps = tag => ({ tools: ["tool-" + tag], slashCommands: [{ name: "cmd-" + tag }] });
const unsupported = () => Object.assign(new Error("unsupported_harness"), { status: 409 });

function fixture() {
  const nodes = new Map(), queries = [];
  function $(id) {
    if (!nodes.has(id)) nodes.set(id, {
      value: "", innerHTML: "", set textContent(value) { this.innerHTML = value; },
    });
    return nodes.get(id);
  }
  const state = { popup: { mode: null, items: [] } };
  const view = { sessionId: "id", sessionProject: "-a", gen: 1 };
  const box = {
    $, state, view, URLSearchParams, queries, QB: {}, inputEl: { value: "/" },
    document: { querySelector: () => null, querySelectorAll: () => [] },
    pageVisible: () => true, setPageSub() {}, paintModel() {}, loadCtxModel() {},
    esc: String, modeLabel: String, t: s => s,
    hidePopup() { state.popup = { mode: null, items: [] }; },
    showPopup(mode, items) { state.popup = { mode, items }; },
    async api(url, options) {
      const u = new URL(url, "http://localhost");
      if (u.pathname === "/api/session-model") {
        if (view.sessionId === "foreign") throw unsupported();
        const p = options?.body ? JSON.parse(options.body) : state.pendingModel || { provider: "p", model: "m" };
        return { provider: p.provider, model: p.model, rec: p };
      }
      assert.equal(u.pathname, "/api/capabilities");
      return new Promise((resolve, reject) => queries.push({ q: Object.fromEntries(u.searchParams), resolve, reject }));
    },
  };
  vm.runInNewContext(source, box);
  return box;
}

test("#12 同 SID 切项目、钉选接口与型号立即失效，迟到成功和 409 都不覆盖新视图", async () => {
  const b = fixture();
  await b.refreshSessModel();
  assert.deepEqual(b.queries[0].q, { sid: "id", sessionProject: "-a", provider: "p", model: "m" });
  b.queries[0].resolve(caps("a"));
  await flush();
  b.openCmdPalette("");
  assert.equal(b.state.popup.items.at(-1).raw, "cmd-a");
  const old = b.loadCaps();
  b.view.sessionProject = "-b";
  const next = b.refreshSessModel();
  assert.equal(b.state.caps, null);
  assert.equal(b.state.popup.mode, null);
  assert.doesNotMatch(b.$("caps-tools").innerHTML, /tool-a/);
  await next;
  assert.equal(b.queries.at(-1).q.sessionProject, "-b");
  const late = b.queries.at(-1);
  await b.pickSessModel({ provider: "q", model: "a/b +" });
  assert.deepEqual(b.queries.at(-1).q, { sid: "id", sessionProject: "-b", provider: "q", model: "a/b +" });
  b.queries.at(-1).resolve(caps("new"));
  await flush();
  late.reject(unsupported());
  b.queries[1].resolve(caps("late"));
  await old;
  await flush();
  assert.match(b.$("caps-cmds").innerHTML, /cmd-new/);
  assert.deepEqual(b.state.caps.tools, ["tool-new"]);
  assert.equal(b.state.capsErr, "");
  await b.pickSessModel({ provider: "q", model: "new-model" });
  assert.equal(b.state.caps, null);
  assert.equal(b.queries.at(-1).q.model, "new-model");
  b.queries.at(-1).resolve(caps("new-model"));
  await flush();
  assert.deepEqual(b.state.caps.tools, ["tool-new-model"]);
});

test("#12 本作用域 409 清空已有 DOM、命令补全与缓存；非 Claude 会话也不复用", async () => {
  const b = fixture();
  await b.refreshSessModel();
  b.queries[0].resolve(caps("old"));
  await flush();
  b.openCmdPalette("");
  assert.match(b.$("caps-tools").innerHTML, /tool-old/);
  const pending = b.loadCaps();
  b.queries.at(-1).reject(unsupported());
  await pending;
  assert.equal(b.state.caps, null);
  assert.equal(b.state.popup.mode, null);
  assert.equal(b.$("caps-tools").innerHTML, "");
  assert.equal(b.$("caps-cmds").innerHTML, "");
  assert.match(b.$("cap-tiles").innerHTML, /caps-retry/);
  b.view.sessionId = "foreign";
  await b.refreshSessModel();
  assert.deepEqual(b.queries.at(-1).q, { sid: "foreign", sessionProject: "-a" });
  b.queries.at(-1).reject(unsupported());
  await flush();
  b.openCmdPalette("");
  assert.ok(!b.state.popup.items.some(x => x.raw));
  b.queries.at(-1).reject(unsupported());
  await flush();
  assert.equal(b.state.caps, null);
});

test("#12 命令补全按作用域独立重试，旧请求在途时新草稿可以立即加载新接口", async () => {
  const b = fixture();
  b.view.sessionId = null;
  b.view.projectId = "project";
  b.state.pendingModel = { provider: "one", model: "a" };
  b.openCmdPalette("");
  b.openCmdPalette("c");
  assert.equal(b.queries.length, 1);
  b.state.pendingModel = { provider: "two", model: "b" };
  b.openCmdPalette("");
  assert.equal(b.queries.length, 2);
  assert.deepEqual(b.queries[1].q, { project: "project", provider: "two", model: "b" });
  b.queries[1].resolve(caps("two"));
  await flush();
  b.queries[0].resolve(caps("one"));
  await flush();
  assert.equal(b.state.popup.items.at(-1).raw, "cmd-two");
  assert.equal(b.queries.length, 2);
});
