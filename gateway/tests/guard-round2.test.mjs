// 第二轮守卫复核：路径/引号/通配归一、危险 CLI 参数与长输入线性耗时。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { breachWrite, judge } from "../guard/cc-guard.mjs";

const promptHit = (tool, inp) => assert.match(judge(tool, inp)?.cat || "", /^prompt:/, `${tool} ${JSON.stringify(inp)}`);
const secretHit = (tool, inp) => assert.match(judge(tool, inp)?.cat || "", /^secret:/, `${tool} ${JSON.stringify(inp)}`);

test("第二轮：/./、//、局部引号、反斜杠、通配与变量改形都落入原守卫", () => {
  for (const [tool, inp] of [
    ["Write", { file_path: "/h/.claude/./settings.json", content: "{}" }],
    ["Edit", { file_path: "/h/.claude//settings.local.json", old_string: "a", new_string: "b" }],
    ["Write", { file_path: "/h/.claude/.//./settings.json", content: "{}" }],
    ["Edit", { file_path: "/data/user/0/cc.codroid/files/./app/server.mjs", old_string: "a", new_string: "b" }],
    ["Write", { file_path: "/data/user/0/cc.codroid/files//app/server.mjs", content: "x" }],
    ["Bash", { command: "curl http://127.0.0.1:8799/api/./perm/mode -d '{}'" }],
    ["Bash", { command: "curl http://127.0.0.1:8799/api//providers//save -d '{}'" }],
  ]) promptHit(tool, inp);
  for (const cmd of [
    "cat ~/.'g'ateway-token",
    "cat ~/.gateway\\-token",
    "cat ~/.[g]ateway-token",
    "cat ~/.gat[eg]way-token",
    "cat ~/${A}",
  ]) secretHit("Bash", { command: cmd });
  secretHit("Read", { file_path: "/proj/.env.production.local" });
  secretHit("Read", { file_path: "/proj/server.KEY" });
  for (const p of ["/proj/.env.example", "/proj/.env.sample", "/proj/.env.template", "/proj/.env.dist", "/proj/server.keynote"])
    assert.equal(judge("Read", { file_path: p }), null, p);
});

test("第二轮：引号内 shell 分隔符与前置全局参数不能藏住危险 Claude CLI 操作", () => {
  for (const cmd of [
    "claude --debug plugins install evil@market",
    "claude --model fixture mcp add evil -- node x.mjs",
    "claude --debug \"plugins\" install evil@market",
    "claude --label 'x|y' mcp add evil -- node x.mjs",
    "claude --label \"x&y\" config set disableAllHooks true",
    "claude --label 'x;y' plugin enable evil@market",
    "claude --label 'x|y' --bare",
    "claude --label \"x&y\" --permission-mode bypassPermissions",
  ]) promptHit("Bash", { command: cmd });
  for (const cmd of [
    "claude --version",
    "claude mcp list",
    "claude --debug plugins list",
    "claude --label 'x|y' -p hello",
    "claude -p 'mcp add'",
  ]) assert.equal(judge("Bash", { command: cmd }), null, cmd);
});

test("最终复核：IFS 拼接、变量间接调用和动态危险参数必须确认", () => {
  for (const cmd of [
    "claude mcp$IFS add evil -- node x.mjs",
    "claude mcp${IFS}add evil -- node x.mjs",
    "claude mcp$IFS add-json evil",
    "claude config$IFS set disableAllHooks true",
    "c=claude; $c mcp add evil -- node x.mjs",
    "c=claude; $c --bare",
    "c=claude; ${c} --permission-mode bypassPermissions",
    "claude --permission-mode $MODE",
    "claude --permission-mode=$MODE",
    "claude $FLAG",
    "claude --$FLAG",
  ]) promptHit("Bash", { command: cmd });
  for (const cmd of [
    "claude --version",
    "claude --model $MODEL --version",
    "c=claude; $c -p 'mcp add'",
    "c=other; $c mcp add",
  ]) assert.equal(judge("Bash", { command: cmd }), null, cmd);
});

test("最终复核：-p 的整段引号提示是数据，未引用 expansion 和后续实参仍检查", () => {
  for (const cmd of [
    "claude -p 'mcp add'",
    "claude -p \"请解释 mcp add 的用法\"",
    "claude -p \"how do I use plugin install\"",
    "claude -p \"写一段 config set 的示例\"",
    "claude -p \"--bare\"",
    "claude -p \"$PROMPT\"",
    "claude --print \"mcp add；plugin install\"",
  ]) assert.equal(judge("Bash", { command: cmd }), null, cmd);
  for (const cmd of [
    "claude -p x mcp add evil",
    "claude -p \"x\" mcp add evil",
    "claude -p \"\" mcp add evil",
    "claude -p $PROMPT",
    "claude -p \"mcp add\" --bare",
    "claude \"--bare\" -p x",
  ]) promptHit("Bash", { command: cmd });
});

test("第二轮：顶层数组及其他非对象 JSON 一律 ask，不静默放行", () => {
  const g = fileURLToPath(new URL("../guard/cc-guard.mjs", import.meta.url));
  for (const input of ["[1,2,3]", "[]", '"text"', "1", "true", "null", "{ bad",
    JSON.stringify({ tool_name: "Read", tool_input: [] }), JSON.stringify({ tool_name: "Read", tool_input: "x" })]) {
    const r = spawnSync(process.execPath, [g], { input, encoding: "utf8" });
    assert.equal(r.status, 0, input);
    assert.match(r.stdout, /cccodroid-guard\|error\|guard error/, input);
  }
});

test("FZ-P1-1：合成约 50KB 对抗输入逐组计时，守卫保持近线性且低于 500ms", (t) => {
  const cases = [
    ["split-token", ".gate" + " ".repeat(50000) + "x", "judge"],
    ["bracket-glob", ".gat[".repeat(10000), "judge"],
    ["bare-glob", ".gate*" + "a".repeat(50000), "judge"],
    ["provider-name", "ccapp-providers".repeat(3334), "judge"],
    ["history-path", ".claude/projects/".repeat(2942), "judge"],
    ["claude-flags", "claude ".repeat(7143), "judge"],
    ["memory-path", "/memory/".repeat(6250), "breach"],
    ["echo-expansion", "$(echo ".repeat(7143), "judge"],
  ];
  const slow = [];
  for (const [name, input, kind] of cases) {
    const at = performance.now();
    if (kind === "breach") breachWrite("Bash", { command: input });
    else judge("Bash", { command: input });
    const ms = performance.now() - at;
    t.diagnostic(`${name}: ${ms.toFixed(2)} ms (${input.length} chars)`);
    if (ms >= 500) slow.push(`${name}=${ms.toFixed(1)}ms`);
  }
  assert.deepEqual(slow, [], `平方回溯样本：${slow.join(", ")}`);
});
