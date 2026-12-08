// 起 agy 的环境（gw/agy.mjs）：保留安全过滤清单与官方/端侧/自定义环境隔离
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { agyEnv, EXTRA_ENV_DENY } from "../gw/agy.mjs";
import { LLAMA_PORT, providerById } from "../gw/providers.mjs";

test("EXTRA_ENV_DENY 拦截网关/凭证敏感变量，放行超时与用户扩展变量", () => {
  for (const k of ["PATH", "HOME", "TMPDIR", "SHELL", "PREFIX", "LD_PRELOAD", "LD_LIBRARY_PATH",
    "CCAPP_TOKEN", "CCAPP_TOKEN_FILE", "CCAPP_PRIV_SOCK", "CCAPP_PRIV_SESS", "NODE_OPTIONS", "CCAPP_RUN", "AGY_DISABLE_TELEMETRY"]) {
    assert.ok(EXTRA_ENV_DENY.has(k), k);
  }
  for (const k of ["API_TIMEOUT_MS", "AGY_EXTRA_HEADER"]) {
    assert.ok(!EXTRA_ENV_DENY.has(k), k);
  }
});

test("agyEnv：local 路由走内置 Gemini->OpenAI 代理；官方与 Gemini Key 隔离第三方变量", () => {
  const localEnv = agyEnv({ provider: providerById("local") });
  assert.equal(localEnv.GOOGLE_GEMINI_BASE_URL, `http://127.0.0.1:${LLAMA_PORT}/_local_gemini`);
  assert.ok(localEnv.GEMINI_API_KEY);

  const officialEnv = agyEnv({ provider: providerById("antigravity") });
  assert.equal(officialEnv.GEMINI_API_KEY, undefined);
  assert.equal(officialEnv.GOOGLE_GEMINI_BASE_URL, undefined);

  const geminiEnv = agyEnv({ provider: { ...providerById("gemini"), apiKey: "AIza-test", baseUrl: "http://127.0.0.1:9999" } });
  assert.equal(geminiEnv.GEMINI_API_KEY, "AIza-test");
  assert.equal(geminiEnv.GOOGLE_GEMINI_BASE_URL, "http://127.0.0.1:9999");
});
