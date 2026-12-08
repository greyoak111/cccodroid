// 第三方型号没设压缩线时网关给默认线（11-07 群友：deepseek-flash 涨到 1M 也不自动压缩，撞窗口后手动 /compact 也 400）
import "../gw/config.mjs";   // 放最前：没走 scripts/test.mjs（没有临时 home）就在这里拦下
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { defaultCompactLine, cachedModels } from "../gw/models.mjs";
import { agyEnv } from "../gw/agy.mjs";
import { SETTINGS } from "../gw/settings-store.mjs";

const P = (o) => ({ id: "custom-cdef", custom: true, baseUrl: "http://127.0.0.1:1", apiKey: "fixture-only", defaultModel: "m-big", fastModel: "m-big", ...o });
const saved = SETTINGS.autoCompactWindow;
after(() => {
  SETTINGS.autoCompactWindow = saved;
});

test("默认线：窗口八成、给总结留 40k、夹在 100k–1M 里", () => {
  assert.equal(defaultCompactLine(1048576, P()), 838000);
  assert.equal(defaultCompactLine(200000, P()), 160000);
  assert.equal(defaultCompactLine(160000, P()), 120000);
  assert.equal(defaultCompactLine(128000, P()), null);
  assert.equal(defaultCompactLine(2000000, P()), 1000000);
  assert.equal(defaultCompactLine(0, P()), null);
  assert.equal(defaultCompactLine(1048576, { nativeModels: true }), null);
  assert.equal(defaultCompactLine(1048576, P({ local: true })), null);
  assert.equal(cachedModels(P({ contextWindow: 1048576 })).length, 1);
  assert.ok(agyEnv({ provider: P() }).GOOGLE_GEMINI_BASE_URL);
});
