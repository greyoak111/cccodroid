// 社区反馈：自定义接口填到一半切去复制，再回来字段被清空；同机制覆盖内置 Key 卡和保存后的继续编辑。
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadKeyCard, loadCustomCard, pKeyA, pCustomA, customEls } from "./fixtures/card-vm.mjs";

const customB = () => ({ ...pCustomA(), id: "B", label: "B", baseUrl: "https://b.example/anthropic", defaultModel: "b-model" });
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

test("自定义接口 A→B→A：所有未保存字段和 Key 草稿只在本页内存中保留", () => {
  const h = loadCustomCard(), a = pCustomA();
  h.render(a);
  h.setCard(customEls({
    "cc-label": { value: "还没保存的名字" }, "cc-base": { value: "https://draft.example/anthropic" },
    "cc-auth": { value: "x-api-key" }, "cc-model": { value: "draft-main" }, "cc-fast": { value: "draft-fast" },
    "cc-models": { value: "https://draft.example/models" }, "cc-ctx": { value: "400k" },
    "cc-more": { value: "deepseek-draft 400k" }, "pc-key": { value: "fixture-draft-key" }, "cc-inline": { checked: true },
  }));
  h.setView("B"); h.render(customB());
  h.setCard(customEls({ "cc-label": { value: "B" }, "cc-base": { value: "https://b.example/anthropic" }, "cc-model": { value: "b-model" } }));
  h.setView("A"); h.render(a);
  for (const text of [
    'value="还没保存的名字"', 'value="https://draft.example/anthropic"', 'value="draft-main"', 'value="draft-fast"',
    'value="https://draft.example/models"', 'value="400k"', 'deepseek-draft 400k', 'value="fixture-draft-key"', 'type="checkbox" style="width:auto;margin:2px 0 0" checked',
  ]) assert.ok(h.box.innerHTML.includes(text), `回来后丢了：${text}`);
  assert.ok(!h.box.innerHTML.includes("localStorage") && !h.box.innerHTML.includes("sessionStorage"), "Key 草稿不得写入持久存储");
});

test("内置接口 Key 与线路草稿切走再回来也保留；未编辑时仍采用服务端新值", () => {
  const h = loadKeyCard(), a = pKeyA();
  a.endpoints = [{ id: "x", label: "X" }, { id: "y", label: "Y" }];
  h.render(a);
  h.setCard({ "pc-key": { value: "fixture-key-draft" }, "pc-endpoint": { value: "y" }, "pc-result": {} });
  h.setView("B"); h.render({ ...pKeyA(), id: "B", label: "B" });
  h.setCard({ "pc-key": { value: "" }, "pc-endpoint": null, "pc-result": {} });
  h.setView("A"); h.render(a);
  assert.ok(h.box.innerHTML.includes('value="fixture-key-draft"'));
  assert.match(h.box.innerHTML, /value="y"\s+selected/);

  const clean = loadKeyCard();
  clean.setCard({ "pc-key": { value: "" }, "pc-endpoint": { value: "x" }, "pc-result": {} });
  clean.render(a);
  clean.render({ ...a, keyTail: "9999", defaultModel: "server-new-model" });
  assert.ok(clean.box.innerHTML.includes("9999") && clean.box.innerHTML.includes("server-new-model"), "没编辑过的卡不能被旧快照盖住");
});

test("自定义卡保存途中继续改任何字段，旧回执都不能用已提交快照盖掉新编辑", async () => {
  const h = loadCustomCard();
  const els = customEls();
  h.setCard(els); h.render(pCustomA());
  const d = deferred(); h.postImpl = () => d.promise;
  const running = h.run("save");
  // 真实 DOM 仍是这张卡；只改 Key 以外的字段也必须被识别为新一代编辑。
  els["cc-base"].value = "https://new-after-submit.example";
  d.resolve({ ok: true, id: "A" }); await running;
  assert.equal(h.reloadLog.length, 0);
  assert.equal(els["cc-base"].value, "https://new-after-submit.example");
});

test("内置卡保存途中又换线路，旧回执也不能重画掉新选择", async () => {
  const h = loadKeyCard(), p = pKeyA();
  p.endpoints = [{ id: "x", label: "X" }, { id: "y", label: "Y" }];
  h.setCard({ "pc-key": { value: "fixture-key" }, "pc-endpoint": { value: "x" }, "pc-result": {} }); h.render(p);
  const d = deferred(); h.postImpl = () => d.promise;
  const running = h.run("save");
  const els = { "pc-key": { value: "fixture-key" }, "pc-endpoint": { value: "y" }, "pc-result": {} };
  h.setCard(els); d.resolve({ ok: true }); await running;
  assert.equal(h.reloadLog.length, 0);
  assert.equal(els["pc-endpoint"].value, "y");
});

test("保存成功后的 reload 不把刚提交内容重新登记成草稿", async () => {
  const h = loadCustomCard(), a = pCustomA();
  const els = customEls({ "cc-base": { value: "https://saved.example/anthropic" }, "pc-key": { value: "fixture-save-key" } });
  h.setCard(els); h.render(a);
  const saved = { ...a, baseUrl: "https://saved.example/anthropic", keyTail: "9999" };
  h.postImpl = async () => ({ ok: true, id: "A" });
  h.onReload = () => {
    h.onReload = null;
    h.setCard(customEls({ "cc-base": { value: saved.baseUrl } }));
    h.render(saved);
  };
  await h.run("save");
  assert.equal(h.reloadLog.length, 1);
  assert.equal(h.box._provDrafts?.has("A") || false, false);
  h.setView("B"); h.render(customB());
  h.setCard(customEls({ "cc-label": { value: "B" }, "cc-base": { value: "https://b.example/anthropic" }, "cc-model": { value: "b-model" } }));
  h.setView("A"); h.render(saved);
  assert.ok(h.box.innerHTML.includes('value="https://saved.example/anthropic"'));
  assert.ok(!h.box.innerHTML.includes("fixture-save-key"), "提交后的 Key 不得在后续渲染复活");
});

test("清 Key 回执到达前已切卡：清掉该卡 Key 草稿，其他未保存字段仍保留", async () => {
  const h = loadCustomCard(), a = pCustomA();
  h.setCard(customEls({ "cc-base": { value: "https://still-draft.example" }, "pc-key": { value: "fixture-clear-key" } }));
  h.render(a);
  const d = deferred(); h.postImpl = () => d.promise;
  const running = h.run("clear");
  h.setView("B"); h.render(customB());
  h.setCard(customEls({ "cc-label": { value: "B" }, "cc-base": { value: "https://b.example/anthropic" }, "cc-model": { value: "b-model" } }));
  d.resolve({ ok: true }); await running;
  h.setView("A"); h.render(a);
  assert.ok(h.box.innerHTML.includes('value="https://still-draft.example"'));
  assert.ok(!h.box.innerHTML.includes("fixture-clear-key"), "已清除的 Key 不能随草稿复活");
});

test("删除接口后草稿彻底失效；旧回执不抢回视图，也不丢当前卡的新编辑", async () => {
  const h = loadCustomCard(), a = pCustomA(), b = customB();
  h.setCard(customEls({ "cc-base": { value: "https://delete-draft.example" }, "pc-key": { value: "fixture-delete-key" } }));
  h.render(a);
  const d = deferred(); h.postImpl = () => d.promise;
  const running = h.run("del");
  h.setView("B"); h.render(b);
  h.setCard(customEls({ "cc-label": { value: "B" }, "cc-base": { value: "https://b-still-draft.example" }, "cc-model": { value: "b-model" } }));
  h.onReload = () => { h.onReload = null; h.render(b); };
  d.resolve({ ok: true }); await running;
  assert.equal(h.state.provView, "B");
  assert.equal(h.box._provDrafts?.has("A") || false, false);
  assert.ok(h.box.innerHTML.includes("https://b-still-draft.example"), "删除 A 的回执不能把 B 的新编辑作废");
  h.setView("A"); h.render(a);
  assert.ok(!h.box.innerHTML.includes("https://delete-draft.example"));
  assert.ok(!h.box.innerHTML.includes("fixture-delete-key"));
});

test("自定义卡「获取模型」：自动填入空的默认模型并渲染点选胶囊；点击胶囊可切换型号", async () => {
  const h = loadCustomCard();
  h.setView("__new__");
  const picks = { innerHTML: "", classList: { remove() { picks.shown = true; } } };
  const els = customEls({
    "cc-base": { value: "https://api.example/anthropic" }, "cc-model": { value: "" },
    "pc-key": { value: "sk-new-secret-key" }, "cc-model-picks": picks,
  });
  h.setCard(els); h.render(null);
  h.postImpl = async (c) => {
    assert.equal(c.p, "/api/providers/models");
    assert.equal(c.body.baseUrl, "https://api.example/anthropic");
    assert.equal(c.body.apiKey, "sk-new-secret-key");
    return { ok: true, models: [{ id: "claude-sonnet-5-5" }, { id: "claude-haiku-5-5" }] };
  };
  await h.run("models");
  assert.equal(els["cc-model"].value, "claude-sonnet-5-5");
  assert.equal(picks.shown, true);
  assert.match(picks.innerHTML, /data-model="claude-haiku-5-5"/);

  await h.box.onclick({ target: { dataset: { act: "pick-model", model: "claude-haiku-5-5" } } });
  assert.equal(els["cc-model"].value, "claude-haiku-5-5");
});

test("自定义卡未填默认模型直接保存：有地址与密钥时自动拉取首个模型再保存；拉取失败才报错", async () => {
  const h = loadCustomCard();
  h.setView("__new__");
  const els = customEls({
    "cc-base": { value: "https://auto.example/anthropic" }, "cc-model": { value: "" },
    "pc-key": { value: "sk-auto-secret-key" },
  });
  h.setCard(els); h.render(null);
  h.postImpl = async (c) => {
    if (c.p === "/api/providers/models") return { ok: true, models: [{ id: "auto-picked-model" }] };
    if (c.p === "/api/providers/save") return { ok: true, id: "custom-auto" };
    throw new Error("unexpected " + c.p);
  };
  await h.run("save");
  assert.equal(h.postCalls.length, 2);
  assert.equal(h.postCalls[0].p, "/api/providers/models");
  assert.equal(h.postCalls[1].p, "/api/providers/save");
  assert.equal(h.postCalls[1].body.defaultModel, "auto-picked-model");
  assert.equal(els["cc-model"].value, "auto-picked-model");
  assert.equal(h.reloadLog.length, 1);

  // 地址和密钥都没给时，仍同步拦截「默认模型名必填」
  const empty = loadCustomCard();
  empty.setView("__new__");
  empty.setCard(customEls({ "cc-base": { value: "" }, "cc-model": { value: "" }, "pc-key": { value: "" } }));
  empty.render(null);
  await empty.run("save");
  assert.equal(empty.postCalls.length, 0);
  assert.equal(empty.toastLog.at(-1)?.m, "默认模型名必填");
});
