// 自定义厂商 extraEnv 传参在 agyEnv 中透传，且受 EXTRA_ENV_DENY 约束
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { agyEnv } from "../gw/agy.mjs";

test("#203 自定义厂商透传 extraEnv 并阻止覆盖 PATH/HOME/CCAPP_TOKEN", () => {
  const base = {
    id: "custom-timeout-test",
    custom: true,
    group: "custom",
    authMethod: "gemini-api-key",
    baseUrl: "https://example.invalid",
    apiKey: "k-custom",
    defaultModel: "m",
    extraEnv: { API_TIMEOUT_MS: "300000", CCAPP_TOKEN: "evil", PATH: "/evil" },
  };
  const env = agyEnv({ provider: base });
  assert.equal(env.GEMINI_API_KEY, "k-custom");
  assert.equal(env.GOOGLE_GEMINI_BASE_URL, "https://example.invalid");
  assert.equal(env.API_TIMEOUT_MS, "300000");
  assert.notEqual(env.PATH, "/evil");
  assert.equal(env.CCAPP_TOKEN, undefined);
});
