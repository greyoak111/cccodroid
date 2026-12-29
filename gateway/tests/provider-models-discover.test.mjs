import { test, after } from "node:test";
import assert from "node:assert/strict";
import { upsertProvider, discoverProviderModels } from "../gw/providers.mjs";

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

test("discoverProviderModels：自动探测同源 /v1/models 并过滤向量模型；跨主机改地址不泄露旧密钥", async () => {
  let seenUrl = "", seenAuth = "";
  globalThis.fetch = async (url, opts = {}) => {
    seenUrl = String(url);
    seenAuth = (opts.headers && (opts.headers.Authorization || opts.headers["x-api-key"])) || "";
    if (seenUrl === "https://relay.example.com/v1/models") {
      return new Response(JSON.stringify({
        data: [
          { id: "text-embedding-3-small" },
          { id: "claude-sonnet-5-5" },
          { id: "claude-haiku-5-5" },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  };

  const base = "https://relay.example.com/anthropic";
  const r1 = await discoverProviderModels({ baseUrl: base, authStyle: "bearer", apiKey: "sk-test-secret-123456" });
  assert.equal(r1.ok, true);
  assert.equal(seenUrl, "https://relay.example.com/v1/models");
  assert.equal(seenAuth, "Bearer sk-test-secret-123456");
  assert.deepEqual(r1.models.map((m) => m.id), ["claude-sonnet-5-5", "claude-haiku-5-5"]);

  // 保存后同源未改主机时，留空 apiKey 允许复用已存密钥拉取模型
  const saved = upsertProvider(null, { label: "Relay", baseUrl: base, authStyle: "bearer", defaultModel: "claude-sonnet-5-5", apiKey: "sk-saved-secret-999999" });
  assert.equal(saved.ok, true);
  seenAuth = "";
  const r2 = await discoverProviderModels({ id: saved.id, baseUrl: base, authStyle: "bearer", apiKey: "" });
  assert.equal(r2.ok, true);
  assert.equal(seenAuth, "Bearer sk-saved-secret-999999");

  // 改到另一个主机且未填新密钥：严禁把旧密钥发去新地址
  seenAuth = "";
  const r3 = await discoverProviderModels({ id: saved.id, baseUrl: "https://evil.example.com/anthropic", authStyle: "bearer", apiKey: "" });
  assert.equal(r3.ok, false);
  assert.equal(r3.error, "key_host_changed");
  assert.equal(seenAuth, "");

  // modelsUrl 跨端口/跨主机：同样拒绝发送密钥
  seenAuth = "";
  const r4 = await discoverProviderModels({ baseUrl: base, modelsUrl: "https://other.example.com/v1/models", authStyle: "bearer", apiKey: "sk-test-secret-123456" });
  assert.equal(r4.ok, false);
  assert.equal(r4.error, "bad_modelsUrl");
  assert.equal(seenAuth, "");
});
