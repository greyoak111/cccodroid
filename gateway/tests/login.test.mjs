// Antigravity 登录配额解析（parseUsageQuota）与 ACP 辅助映射测试
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUsageQuota } from "../gw/login.mjs";
import { acpAuthMethodOf, resolveAcpModelValue, toAcpPromptBlocks } from "../gw/acp.mjs";

test("parseUsageQuota：正确映射 Gemini / Partner 5h 与周配额、credits 及无效重置时间", () => {
  assert.equal(parseUsageQuota(null), null);
  assert.equal(parseUsageQuota({ data: {} }), null);

  const usageJson = {
    command: {
      data: {
        description: "Google AI Pro",
        groups: [
          {
            name: "Gemini",
            description: "Gemini 4 & 3.8",
            buckets: [
              { id: "gemini-5h", name: "5h", window: "5h", remaining_fraction: 0.725, reset_time: "2026-12-08T18:00:00Z" },
              { id: "gemini-weekly", name: "Weekly", window: "weekly", remaining_fraction: 0.9, reset_time: "1970-01-01T00:00:00Z" },
            ],
          },
          {
            name: "Partner / 3P",
            description: "Partner Models",
            buckets: [
              { id: "partner-5h", window: "5h", remaining_fraction: -0.5, reset_time: "2026-12-08T19:00:00Z" },
              { id: "partner-weekly", window: "weekly", remaining_fraction: 1.4, reset_time: "" },
            ],
          },
        ],
      },
    },
  };
  const creditsJson = { data: { remaining_credits: 42.5, upgrade_uri: "https://one.google.com/ai" } };

  const q = parseUsageQuota(usageJson, creditsJson);
  assert.equal(q.provider, "antigravity");
  assert.equal(q.description, "Google AI Pro");
  assert.deepEqual(q.five_hour, { utilization: 27.5, remaining: 72.5, resets_at: "2026-12-08T18:00:00Z" });
  assert.deepEqual(q.seven_day, { utilization: 10, remaining: 90, resets_at: null });
  assert.deepEqual(q.partner_five_hour, { utilization: 100, remaining: 0, resets_at: "2026-12-08T19:00:00Z" });
  assert.deepEqual(q.partner_seven_day, { utilization: 0, remaining: 100, resets_at: null });
  assert.deepEqual(q.credits, { remaining: 42.5, upgradeUri: "https://one.google.com/ai" });
});

test("resolveAcpModelValue：解析型号与 effort 别名及可用列表裁剪", () => {
  const cfg = [
    { id: "model", options: [{ value: "gemini-3.1-pro" }, { value: "gemini-4-neon" }] },
    { id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
  ];
  assert.deepEqual(resolveAcpModelValue(cfg, "gemini-3.1-pro-high", ""), { modelVal: "gemini-3.1-pro", effortVal: "high" });
  assert.deepEqual(resolveAcpModelValue(cfg, "gemini-4-neon", "max"), { modelVal: "gemini-4-neon", effortVal: "high" });
  assert.deepEqual(resolveAcpModelValue(cfg, "gemini-4-neon", "minimal"), { modelVal: "gemini-4-neon", effortVal: "low" });
  assert.deepEqual(resolveAcpModelValue(cfg, "", "medium"), { modelVal: "", effortVal: "high" });
});

test("acpAuthMethodOf 与 toAcpPromptBlocks：覆盖登录态 / Vertex / Key 与文本图片块", () => {
  assert.equal(acpAuthMethodOf(null), "oauth-personal");
  assert.equal(acpAuthMethodOf({ login: true }), "oauth-personal");
  assert.equal(acpAuthMethodOf({ login: true, enterprise: true }), "oauth-business");
  assert.equal(acpAuthMethodOf({ vertex: true }), "agent-platform");
  assert.equal(acpAuthMethodOf({ login: false }), "gemini-api-key");
  assert.equal(acpAuthMethodOf({ acpAuthMethod: "custom-method" }), "custom-method");

  assert.deepEqual(toAcpPromptBlocks("hello"), [{ type: "text", text: "hello" }]);
  assert.deepEqual(toAcpPromptBlocks([
    null,
    { type: "text", text: "look" },
    { type: "image", source: { media_type: "image/jpeg", data: "QUJD" } },
  ]), [
    { type: "text", text: "look" },
    { type: "image", data: "QUJD", mimeType: "image/jpeg" },
  ]);
  assert.deepEqual(toAcpPromptBlocks([]), [{ type: "text", text: "" }]);
});
