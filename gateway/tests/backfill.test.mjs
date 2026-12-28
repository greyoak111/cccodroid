// 补档（gw/backfill.mjs）的纯逻辑：摘要截取、模型回话解析、预估
import "../gw/config.mjs";   // 放最前：没走 scripts/test.mjs（没有临时 home）就在这里拦下，下面一行都不跑
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { digestSummary, estimate, parseTitles, systemPrompt, backfillTargets } from "../gw/backfill.mjs";
import { reqLang, CFG, PATHS } from "../gw/config.mjs";

test("摘要截取：去掉套话，留「主要诉求」开头和「当前工作」", () => {
  const body = "1. Primary Request and Intent:\n" + "要做的事。".repeat(400) + "\n\n7. Pending Tasks:\n" + "待办。".repeat(300) + "\n\n8. Current Work:\n正在写脉络页的地图。\n\n9. Optional Next Step:\n下一步。";
  const d = digestSummary("This session is being continued from a previous conversation.\n\nSummary:\n" + body);
  assert.ok(d.startsWith("1. Primary Request"));
  assert.ok(d.includes("Current Work:\n正在写脉络页的地图"));
  assert.ok(!d.includes("This session is being continued"));
  assert.ok(d.length < 2600);
  assert.equal(digestSummary("Summary:\n短摘要"), "短摘要");
});

test("解析模型回话：容忍代码围栏和多余文字，只认数字键的字符串", () => {
  assert.deepEqual(parseTitles('好的：\n```json\n{"1":"补齐接口","2":"修复 401","x":"不要"}\n```'), { 1: "补齐接口", 2: "修复 401" });
  assert.deepEqual(parseTitles("没有 JSON"), {});
  assert.deepEqual(parseTitles('{"3": 5}'), {});
});

test("起名提示词：界面语言是西语时明确写 Spanish，不是只给语言代码", () => {
  reqLang({ headers: { "x-cc-lang": "es" } });
  assert.match(systemPrompt(), /write in Spanish/);
  reqLang({ headers: { "x-cc-lang": "zh" } });   // 还原，别影响后面的用例
  assert.match(systemPrompt(), /用中文/);
});

test("预估：摘要章与进行中的章分开算，大会话分批", () => {
  const e = estimate([{ id: "a", chapters: [1, 2, 3], total: 3 }, { id: "b", chapters: Array.from({ length: 50 }, (_, i) => i + 1), total: 60 }]);
  assert.equal(e.sessions, 2);
  assert.equal(e.chapters, 53);
  assert.ok(e.calls >= 1 + 3, "50 章至少分 3 批");
  assert.ok(e.tokensIn > 53 * 1000);
});

test("补档候选遇同 SID 第二副本立即撤下；单副本对照确实可补", async () => {
  const sid = crypto.randomUUID(), projects = ["-backfill-copy-a", "-backfill-copy-b"];
  const lines = [];
  for (let i = 0; i < 3; i++) {
    lines.push({ type: "user", sessionId: sid, uuid: crypto.randomUUID(), timestamp: new Date(Date.now() - 5000 + i * 2000).toISOString(),
      message: { role: "user", content: `第 ${i + 1} 轮：检查项目构建与测试结果` } });
    lines.push({ type: "assistant", sessionId: sid, uuid: crypto.randomUUID(), timestamp: new Date(Date.now() - 4000 + i * 2000).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: `第 ${i + 1} 轮回答：已经核对实现。` }] } });
  }
  try {
    const a = path.join(PATHS.projects, projects[0]); fs.mkdirSync(a, { recursive: true });
    fs.writeFileSync(path.join(a, sid + ".jsonl"), lines.map((x) => JSON.stringify(x)).join("\n") + "\n");
    const single = await backfillTargets();
    assert.ok(single.some((t) => t.id === sid), "对照组必须先证明这条会话本来会被补档");
    const b = path.join(PATHS.projects, projects[1]); fs.mkdirSync(b, { recursive: true });
    fs.writeFileSync(path.join(b, sid + ".jsonl"), lines.map((x) => JSON.stringify(x)).join("\n") + "\n");
    const duplicate = await backfillTargets();
    assert.equal(duplicate.some((t) => t.id === sid), false, "多副本不得读材料或进入模型任务");
  } finally {
    for (const p of projects) fs.rmSync(path.join(PATHS.projects, p), { recursive: true, force: true });
  }
});
