// 钩子挂进 --settings 之后，命令行真的能跑通吗？按 guard.test.mjs 的做法，
// 把 repeatHooks() 生成的 command 拿出来，走 sh -c 真跑，确认 stdin / stdout 协议对得上。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { guardHooks, repeatHooks, settingsArgs } from "../gw/claude.mjs";
import { REPEAT_LIMIT } from "../gw/repeatmind.mjs";

const SH = fs.existsSync("/system/bin/sh") ? "/system/bin/sh" : "/bin/sh";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "repeat-hook-"));
process.on("exit", () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });

const runHook = (cmd, ev) => {
  try { return execFileSync(SH, ["-c", cmd], { input: JSON.stringify(ev), encoding: "utf8" }); }
  catch (e) { return (e.stdout || "") + (e.stderr || ""); }
};

/** 造一份最小的 transcript：一条真实用户输入代表「这一轮」。
 *  uuid 里带上随机后缀——状态目录是跨测试运行持久的，固定 uuid 会把上一次的计数带进来。 */
let seq = 0;
const freshTurn = (name) => "turn-" + name + "-" + Date.now().toString(36) + "-" + process.pid + "-" + (seq++);
function transcript(name) {
  const f = path.join(root, name + ".jsonl");
  const turn = freshTurn(name);
  fs.writeFileSync(f, [
    JSON.stringify({ type: "user", uuid: turn, message: { role: "user", content: "原问题" } }),
    JSON.stringify({ type: "assistant", uuid: "a", message: { role: "assistant", content: [{ type: "text", text: "x" }] } }),
    JSON.stringify({ type: "user", uuid: "r", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } }),
  ].join("\n") + "\n");
  return f;
}

test("repeatHooks 挂出来的命令能跑，且不读盘上的 repeatmind.mjs", () => {
  const h = repeatHooks();
  assert.ok(Array.isArray(h) && h.length, "要挂上一条");
  const cmd = h[0].hooks[0].command;
  assert.match(cmd, / --input-type=module -e '/, "整段内联");
  assert.doesNotMatch(cmd, /repeatmind\.mjs'?\s*$/, "不是去执行盘上那个文件");
});

test("同一条命令跑满阈值才提醒；之前一声不吭", () => {
  const cmd = repeatHooks()[0].hooks[0].command;
  const tp = transcript("cli1");
  const ev = {
    session_id: "s", transcript_path: tp, hook_event_name: "PreToolUse",
    tool_name: "Bash", tool_input: { command: "ssh deck-remote 'ls /home/deck'" },
  };
  for (let i = 1; i < REPEAT_LIMIT; i++) assert.equal(runHook(cmd, ev).trim(), "", `第 ${i} 次不该说话`);
  const out = runHook(cmd, ev).trim();
  assert.ok(out, "到阈值要输出");
  const j = JSON.parse(out);
  assert.equal(j.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.ok(j.hookSpecificOutput.additionalContext);
  assert.equal(j.hookSpecificOutput.permissionDecision, undefined, "不能拦");
  assert.doesNotMatch(j.hookSpecificOutput.additionalContext, /结果都?一样/, "执行前断言不了结果");
});

test("发了新问题就是新的一轮，计数从头来", () => {
  const cmd = repeatHooks()[0].hooks[0].command;
  const tp = transcript("cli2");
  const ev = {
    session_id: "s", transcript_path: tp, hook_event_name: "PreToolUse",
    tool_name: "Read", tool_input: { file_path: "/x" },
  };
  for (let i = 1; i < REPEAT_LIMIT; i++) runHook(cmd, ev);
  assert.ok(runHook(cmd, ev).trim(), "第一轮该提醒了");
  // 用户提了新问题：transcript 末尾追加一条真实用户输入
  fs.appendFileSync(tp, JSON.stringify({ type: "user", uuid: freshTurn("new"), message: { role: "user", content: "新问题" } }) + "\n");
  assert.equal(runHook(cmd, ev).trim(), "", "新一轮第一次不该被旧账带跑");
});

test("settingsArgs 里 PreToolUse 同时且各只保留 guard / repeat 一条", () => {
  const guards = guardHooks(), repeats = repeatHooks();
  assert.ok(guards?.length === 1 && repeats?.length === 1, "前提：两条钩子都能生成");
  const read = () => {
    const a = settingsArgs(), i = a.indexOf("--settings");
    assert.ok(i >= 0, "要带 --settings");
    return JSON.parse(a[i + 1]);
  };
  for (let run = 0; run < 2; run++) {
    const st = read(), entries = st.hooks?.PreToolUse || [];
    const commands = entries.flatMap((e) => (e.hooks || []).map((h) => h.command));
    assert.equal(commands.filter((c) => c === guards[0].hooks[0].command).length, 1, "guard 必须存在且不能重复追加");
    assert.equal(commands.filter((c) => c === repeats[0].hooks[0].command).length, 1, "repeat 必须存在且不能重复追加");
    assert.equal(entries.length, 2, "生成的 PreToolUse 不应覆盖或多出别的条目");
    assert.equal(st.disableAllHooks, false, "要压过用户的 disableAllHooks");
  }
});

test("状态目录在临时目录，跑完不往仓库里写", () => {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  const cmd = repeatHooks()[0].hooks[0].command;
  runHook(cmd, { transcript_path: transcript("cli3"), hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/x" } });
  assert.equal(fs.existsSync(path.join(repoRoot, "runtime", "repeatmind")), false, "不该在 runtime/ 下建目录");
  assert.equal(fs.existsSync(path.join(repoRoot, "gateway", "runtime", "repeatmind")), false, "也不该在 gateway/runtime 下");
  assert.ok(fs.existsSync(path.join(os.tmpdir(), "ccapp-repeatmind")), "状态该写进临时目录");
});
