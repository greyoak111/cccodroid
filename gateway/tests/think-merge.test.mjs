// 同一轮里连续的思考不该各起一张卡。
//
// 群友截图（2026-12-11，一轮 5 分 28 秒）：两次工具调用之间，模型连着吐了 9 段思考
// （7.3k / 36 / 1.3k / 980 / 1 / 341 / 270 / 8.3k / 1 字），中间一句正文都没有，
// 界面上就是 9 张孤立的「思考过程」卡片一路排下去，看着像卡死。
//
// 根因：两条入口不一致。逐字增量（thinking_delta）走 thinkB()，上一块是思考就复用；
// 而整段思考（thinking，桥不给增量时走这条）直接 push(ThinkBlock())，每次都新建。
// 修法：两个入口都走 thinkB()。
//
// 这里用源码锚点：AssistantView 依赖 mkMsg / DOTS / TextBlock / ToolGroup / scrollDown 等一大串
// DOM 与运行时，整段抽出来跑成本远高于收益；bug 的本质是「哪个入口走到哪个函数」，
// 锚点能准确钉住它，而且改回去必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const src03 = fs.readFileSync(new URL("../web/app/03-perm-status.js", import.meta.url), "utf8");

/** 取一段花括号平衡的源码。
 *  decl: true 找 `const name = ... => {` 这种声明，否则找 `      name(...) {` 这种方法定义。
 *  别用 indexOf 裸搜：thinkB( 里就有 thinkB() 的调用，会抓错。 */
function body(name, { decl = false } = {}) {
  const re = decl
    ? new RegExp(`const ${name} = \\(\\) => \\{`)
    : new RegExp(`^      ${name}\\(`, "m");
  const m = re.exec(src03);
  assert.ok(m, `找不到 ${decl ? "声明" : "方法定义"} ${name}`);
  const open = src03.indexOf("{", m.index);
  let depth = 0;
  for (let j = open; j < src03.length; j++) {
    if (src03[j] === "{") depth++;
    else if (src03[j] === "}" && --depth === 0) return src03.slice(open, j + 1);
  }
  assert.fail(`${name} 的花括号没闭合`);
}

test("整段思考（thinking）和逐字增量（thinking_delta）走同一个入口", () => {
  const delta = body("thinkDelta");
  const whole = body("thinking");
  assert.match(delta, /thinkB\(\)/, "thinkDelta 应该走 thinkB()（能并进上一块）");
  assert.match(whole, /thinkB\(\)/, "thinking 也应该走 thinkB()，不能每次新建");
  assert.doesNotMatch(
    whole,
    /push\(\s*ThinkBlock/,
    "thinking 不该直接 push 新块——那正是 9 张孤立卡片的原因",
  );
});

test("thinkB() 上一块是思考就复用，工具组里也复用内部那张", () => {
  const s = body("thinkB", { decl: true });
  assert.match(s, /inGroup\(\)/, "在步骤组里要先看组内最后一块");
  assert.match(s, /kind === "think" \? li : groupThink\(\)/, "组内上一块是思考就复用");
  assert.match(s, /last\.kind === "think" \? last : push\(ThinkBlock/, "组外上一块是思考就复用");
});

test("整段思考是真的追加，不是覆盖", () => {
  const whole = body("thinking");
  // 同一条 assistant 消息里可能有多个 thinking 块（stream.mjs 逐个遍历 content 发 thinking），
  // 用 set() 会把前面那段冲掉
  assert.match(whole, /\.append\(/, "should append：多个 thinking 块要接起来，不能只留最后一段");
  assert.match(whole, /\.append\(t, true\)/, "独立整段合并时要保留段间换行");
});

test("ThinkBlock 合并整段时保留边界，逐字增量仍原样拼接", () => {
  const src02 = fs.readFileSync(new URL("../web/app/02-chat-view.js", import.meta.url), "utf8");
  const begin = src02.indexOf("  function ThinkBlock(");
  const end = src02.indexOf("\n  function summarizeTool(", begin);
  assert.ok(begin >= 0 && end > begin, "提取 ThinkBlock 源码");
  const node = () => ({
    children: [], style: {}, open: false, textContent: "", innerHTML: "",
    classList: { add() {}, remove() {} },
    appendChild(c) { this.children.push(c); return c; },
    addEventListener() {}, remove() {},
    querySelector(sel) { return (this.parts ||= {})[sel] ||= node(); },
  });
  const ctx = {
    document: { createElement: node },
    CHAT_BLOCKS: new WeakMap(), trackChatBlock: (b) => b,
    t: (s) => s, fmtChars: String,
    THINK_TAIL: 4000, THINK_CAP: 200000, THINK_TICK: 250,
    setTimeout: () => 1, clearTimeout() {}, scrollDown() {},
  };
  vm.runInNewContext(src02.slice(begin, end) + "\nglobalThis.ThinkBlock = ThinkBlock;", ctx);

  const parent = node(), block = ctx.ThinkBlock(parent);
  block.append("第一段", true);
  block.append("第二段", true);
  block.el.open = true;
  block.finish();
  assert.equal(parent.children.length, 1, "两段整段思考只建一张卡");
  assert.equal(block.el.querySelector(".think-body").textContent, "第一段\n\n第二段");

  const delta = ctx.ThinkBlock(node());
  delta.append("a");
  delta.append("b");
  delta.el.open = true;
  delta.finish();
  assert.equal(delta.el.querySelector(".think-body").textContent, "ab", "逐字增量不能擅自加换行");
});
