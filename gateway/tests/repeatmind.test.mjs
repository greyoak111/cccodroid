// 一轮里反复调同一个东西时提醒模型（只提示不拦）。
// 维护者 review 指出的边界都要在这里守住：
//   1. PreToolUse 在执行前，不能断言结果 → 文案只陈述次数
//   2. 影响范围的参数要进键（Read offset/limit、Grep glob/output_mode…）；Bash 不做空白归一
//   3. 「同一轮」= transcript 里最后一条真实用户输入，不是 session_id + 时间窗
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { REPEAT_LIMIT, repeatKey, noteCall, runHook, reminder, turnIdOf } from "../gw/repeatmind.mjs";

const root = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "repeatmind-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const mk = (n) => fs.mkdtempSync(path.join(root, n + "-"));

// ── 1. 键：语义等价的才并，改范围的分开 ────────────────────────────

test("Read：offset / limit 变了就是读另一段，不能算重复", () => {
  assert.equal(repeatKey("Read", { file_path: "/a.txt" }), "read:/a.txt");
  assert.equal(repeatKey("Read", { file_path: "/a.txt", offset: 100 }), "read:/a.txt@100");
  assert.equal(repeatKey("Read", { file_path: "/a.txt", limit: 50 }), "read:/a.txt+50");
  assert.notEqual(
    repeatKey("Read", { file_path: "/a.txt", offset: 0, limit: 100 }),
    repeatKey("Read", { file_path: "/a.txt", offset: 100, limit: 100 }),
    "不同区间是不同读法",
  );
  assert.equal(repeatKey("Read", {}), null, "没有路径不计数");
});

test("Bash：完全相同的命令才并；不把空白归一（引号里的空格有语义）", () => {
  assert.equal(repeatKey("Bash", { command: "ls -la" }), "cmd:ls -la");
  assert.notEqual(
    repeatKey("Bash", { command: 'grep "a  b" f' }),
    repeatKey("Bash", { command: 'grep "a b" f' }),
    "引号内多个空格是不同的命令",
  );
  assert.notEqual(repeatKey("Bash", { command: "a\nb" }), repeatKey("Bash", { command: "a b" }), "换行不归一成空格");
});

test("Grep：glob / output_mode / 大小写 / 上下文行数进键", () => {
  const base = { pattern: "x", path: "/d" };
  assert.equal(repeatKey("Grep", base), repeatKey("Grep", { ...base }), "同参数要一致");
  for (const k of ["glob", "output_mode", "type", "-A", "-B", "-C"]) {
    assert.notEqual(repeatKey("Grep", base), repeatKey("Grep", { ...base, [k]: k === "-A" ? 3 : "v" }), `${k} 会改变结果，必须进键`);
  }
  assert.notEqual(repeatKey("Grep", base), repeatKey("Grep", { ...base, "-i": true }), "-i 改变匹配集");
});

test("Glob：目录 + 模式都要进键", () => {
  assert.notEqual(
    repeatKey("Glob", { pattern: "*.js", path: "/a" }),
    repeatKey("Glob", { pattern: "*.js", path: "/b" }),
    "不同目录不能合并",
  );
});

test("写操作和未知工具不参与计数", () => {
  assert.equal(repeatKey("Write", { file_path: "/a" }), null, "反复写同一文件是正常工作");
  assert.equal(repeatKey("Edit", { file_path: "/a" }), null);
  assert.equal(repeatKey("Agent", { prompt: "x" }), null);
});

// ── 2. 文案：只陈述次数，不断言结果 ────────────────────────────────

test("提醒只说调了几次，不说「结果都一样」（工具还没跑，不知道结果）", () => {
  const m = reminder("cmd:ssh deck-remote 'cat a'", 5);
  assert.match(m, /5 次/);
  assert.match(m, /ssh deck-remote/);
  assert.doesNotMatch(m, /结果都?一样/, "PreToolUse 在执行前，断言不了结果");
  assert.doesNotMatch(m, /每次都/, "同上");
  assert.match(m, /结论|问用户/, "要给出路");
});

// ── 3. 轮次边界 ───────────────────────────────────────────────────

const writeTurn = (file, rows) => fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
const userMsg = (uuid, text) => ({ type: "user", uuid, message: { role: "user", content: text } });
const toolResult = (uuid) => ({ type: "user", uuid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
const assistant = (uuid) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text: "x" }] } });

test("轮次 id 取最后一条真实用户输入，跳过 tool_result 回执", () => {
  const f = path.join(mk("turn"), "t.jsonl");
  writeTurn(f, [
    userMsg("u1", "第一轮的问题"),
    assistant("a1"),
    toolResult("r1"),          // tool_result 也是 type:user，但不是新一轮
    assistant("a2"),
    userMsg("u2", "第二轮的问题"),
    toolResult("r2"),
    assistant("a3"),
  ]);
  assert.equal(turnIdOf(f), "u2", "应取 u2，不能取 tool_result 的 r2");
});

test("同一轮里计数累加，新的一轮从 0 开始", () => {
  const d = mk("turncount"), f = path.join(d, "t.jsonl");
  writeTurn(f, [userMsg("u1", "问题一"), toolResult("r1")]);
  const t1 = turnIdOf(f);
  const hit = (turnId, i) => noteCall({ dir: d, turnId, name: "Read", input: { file_path: "/same" }, now: 1000 + i });
  for (let i = 1; i < REPEAT_LIMIT; i++) assert.equal(hit(t1, i), "", `第 ${i} 次不提醒`);
  assert.ok(hit(t1, REPEAT_LIMIT), "同一轮第 " + REPEAT_LIMIT + " 次要提醒");

  // 用户提了新问题 → 新的一轮，计数归零
  writeTurn(f, [userMsg("u1", "问题一"), toolResult("r1"), userMsg("u2", "问题二")]);
  const t2 = turnIdOf(f);
  assert.notEqual(t1, t2);
  assert.equal(hit(t2, 1), "", "新一轮第一次不该被上一轮的账带跑");
});

test("判不出轮次就不打扰（宁可少提醒，也不在错的边界上烦人）", () => {
  const d = mk("noturn");
  assert.equal(turnIdOf(path.join(d, "missing.jsonl")), null);
  assert.equal(turnIdOf(null), null);
  assert.equal(noteCall({ dir: d, turnId: null, name: "Read", input: { file_path: "/x" } }), "");
});

test("transcript 很大时只扫尾部，也能找到轮次", () => {
  const d = mk("big"), f = path.join(d, "t.jsonl");
  // 每条 assistant 记录撑到约 2KB，600 条就远超 TAIL_WINDOW（512KB）
  const pad = "x".repeat(2000);
  const padded = (uuid) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text: pad }] } });
  const rows = [];
  for (let i = 0; i < 600; i++) rows.push(padded("a" + i), toolResult("r" + i));
  rows.push(userMsg("target-uuid", "最后的问题"));
  writeTurn(f, rows);
  fs.appendFileSync(f, JSON.stringify(padded("tail")) + "\n");
  const st = fs.statSync(f);
  assert.ok(st.size > 512 * 1024, `fixture 要真的超过扫描窗口，实际 ${st.size} 字节`);
  // 轮次在窗口内（离文件尾不远），尾部扫描能找到
  assert.equal(turnIdOf(f), "target-uuid");
});

// ── 4. 钩子协议：只提示不拦 ───────────────────────────────────────

test("钩子回 additionalContext，不带 permissionDecision", () => {
  const d = mk("hook"), f = path.join(d, "t.jsonl");
  writeTurn(f, [userMsg("h1", "问题")]);
  const ev = (i) => JSON.stringify({
    session_id: "s", transcript_path: f, hook_event_name: "PreToolUse",
    tool_name: "Bash", tool_input: { command: "ssh deck-remote 'ls /home/deck'" },
  });
  for (let i = 1; i < REPEAT_LIMIT; i++) assert.equal(runHook({ input: ev(i), dir: d, now: 1000 + i }), "");
  const out = runHook({ input: ev(REPEAT_LIMIT), dir: d, now: 1000 + REPEAT_LIMIT });
  const j = JSON.parse(out);
  assert.equal(j.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.ok(j.hookSpecificOutput.additionalContext);
  assert.equal(j.hookSpecificOutput.permissionDecision, undefined, "带 permissionDecision 就变成拦了");
});

test("钩子坏输入 / 写不了状态都不抛", () => {
  const d = mk("bad");
  assert.equal(runHook({ input: "", dir: d }), "");
  assert.equal(runHook({ input: "not json", dir: d }), "");
  // 父路径是普通文件 → 状态写不进去，但也不能抛
  const blocker = path.join(d, "blocker");
  fs.writeFileSync(blocker, "x");
  const f = path.join(d, "t.jsonl");
  writeTurn(f, [userMsg("b1", "问题")]);
  const ev = JSON.stringify({ transcript_path: f, tool_name: "Read", tool_input: { file_path: "/z" } });
  const out = runHook({ input: ev, dir: path.join(blocker, "sub") });
  assert.equal(typeof out, "string");
});

test("换个参数读同一个文件不算重复（正常排查不该被劝退）", () => {
  const d = mk("diffargs");
  for (let i = 1; i < REPEAT_LIMIT; i++) {
    assert.equal(noteCall({ dir: d, turnId: "t", name: "Read", input: { file_path: "/x", offset: i * 100 } }), "");
  }
});
