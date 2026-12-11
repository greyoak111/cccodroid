// #203：自定义厂商缺省没有请求超时，上游静默挂起时整轮干等。起 claude 的环境里补一档默认，用户自己写的优先
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

test("#203 自定义厂商默认/覆盖不变；预置厂商不继承进程 API_TIMEOUT_MS", async () => {
  const previous = process.env.API_TIMEOUT_MS;
  process.env.API_TIMEOUT_MS = "17001";
  try {
    const { claudeEnv } = await import("../gw/claude.mjs");
    const { providerById } = await import("../gw/providers.mjs");
    const base = { custom: true, group: "custom", authStyle: "bearer", baseUrl: "https://example.invalid/anthropic", apiKey: "k", defaultModel: "m" };
    const e1 = claudeEnv({ provider: base });
    assert.equal(e1.API_TIMEOUT_MS, "90000", "自定义厂商默认值不能受进程继承值影响");
    assert.equal(e1.CLAUDE_CODE_MAX_RETRIES, "3");
    const e2 = claudeEnv({ provider: { ...base, extraEnv: { API_TIMEOUT_MS: "300000" } } });
    assert.equal(e2.API_TIMEOUT_MS, "300000", "用户写的盖掉默认");
    assert.equal(e2.CLAUDE_CODE_MAX_RETRIES, "3");

    const hunyuan = providerById("hunyuan");
    assert.ok(hunyuan && !hunyuan.custom && !hunyuan.extraEnv?.API_TIMEOUT_MS);
    assert.equal(claudeEnv({ provider: hunyuan }).API_TIMEOUT_MS, undefined, "无自带超时的预置厂商必须删掉进程继承值");
    const deepseek = providerById("deepseek");
    assert.equal(claudeEnv({ provider: deepseek }).API_TIMEOUT_MS, deepseek.extraEnv?.API_TIMEOUT_MS, "预置厂商自己的 extraEnv 不变");
  } finally {
    if (previous === undefined) delete process.env.API_TIMEOUT_MS;
    else process.env.API_TIMEOUT_MS = previous;
  }
});
