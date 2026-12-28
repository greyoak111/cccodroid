// 多作用域 Key 设置卡：实际执行 09-settings.js 的 renderKeyCard，不复制产品逻辑。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadKeyCard } from "./fixtures/card-vm.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}
const provider = () => ({
  id: "A", label: "A", endpoint: "payg", hasKey: true, keyTail: "payg", baseUrl: "https://payg.example.invalid", defaultModel: "m", keyUrl: "", endpointLost: false,
  endpoints: [{ id: "payg", label: "按量" }, { id: "plan", label: "订阅" }],
  keyScopes: [
    { id: "payg", label: "按量", hasKey: true, keyTail: "payg" },
    { id: "plan", label: "订阅", hasKey: true, keyTail: "plan" },
  ],
});
function card(h, payg = "", plan = "", endpoint = "payg") {
  const els = {
    payg: { keyInput: true, dataset: { scope: "payg" }, value: payg },
    plan: { keyInput: true, dataset: { scope: "plan" }, value: plan },
    "pc-endpoint": { value: endpoint },
    "pc-result": {},
  };
  h.setCard(els);
  h.render(provider());
  return els;
}

test("多 Key 卡一次提交两个作用域和当前线路，不用单 apiKey 覆盖", async () => {
  const h = loadKeyCard();
  const els = card(h, "synthetic-payg", "synthetic-plan", "plan");
  h.postImpl = () => Promise.resolve({ ok: true });
  await h.run("save");
  assert.equal(h.postCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.postCalls[0].body)), {
    id: "A", endpoint: "plan", apiKeys: { payg: "synthetic-payg", plan: "synthetic-plan" },
  });
  assert.equal(els.payg.value, "");
  assert.equal(els.plan.value, "");
  assert.equal(h.reloadLog.length, 1);
});

test("独立清除只发目标 keyScope，不带另一把 Key，也不重写 endpoint", async () => {
  const h = loadKeyCard();
  card(h);
  h.postImpl = () => Promise.resolve({ ok: true });
  await h.run("clear-scope", "plan");
  assert.deepEqual(JSON.parse(JSON.stringify(h.postCalls[0].body)), { id: "A", clearKey: true, keyScope: "plan" });
  assert.equal(h.reloadLog.length, 1);
});

test("多 Key 保存后某个框又有新输入：已提交值可清，新输入保留且不重画", async () => {
  const h = loadKeyCard();
  const els = card(h, "synthetic-payg", "synthetic-plan");
  const d = deferred();
  h.postImpl = () => d.promise;
  const running = h.run("save");
  els.plan.value = "synthetic-plan-new-unsubmitted";
  d.resolve({ ok: true });
  await running;
  assert.equal(els.payg.value, "");
  assert.equal(els.plan.value, "synthetic-plan-new-unsubmitted");
  assert.equal(h.reloadLog.length, 0);
  assert.deepEqual(Array.from(h.toastLog, (x) => x.m), ["已保存"]);
});

test("仅切线路时两个 Key 框留空也照常保存；后端按空值不修改语义保留密钥", async () => {
  const h = loadKeyCard();
  card(h, "", "", "plan");
  h.postImpl = () => Promise.resolve({ ok: true });
  await h.run("save");
  assert.deepEqual(JSON.parse(JSON.stringify(h.postCalls[0].body)), { id: "A", endpoint: "plan", apiKeys: { payg: "", plan: "" } });
  assert.equal(h.testLog.length, 0, "单纯切线不应多发一次真实接口测试");
});
