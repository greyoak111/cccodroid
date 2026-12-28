import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (!process.execArgv.includes("--expose-internals")) {
  const self = fileURLToPath(import.meta.url);
  if (!process.env.NODE_TEST_CONTEXT) {
    const p = spawnSync(process.execPath, ["--expose-internals", "--test", self, ...process.argv.slice(2)], { stdio: "inherit" });
    process.exit(p.status ?? 1);
  }
  test("gw-lint-rules (子进程开启 --expose-internals)", () => {
    const p = spawnSync(process.execPath, ["--expose-internals", "--test", self], { encoding: "utf8" });
    assert.equal(p.status, 0, p.stderr || p.stdout);
  });
} else {
const { inspect, cycles, compare } = await import("./gw-lint-rules.mjs");
const scan = text => inspect("gw/a.mjs", text);
test("重导出与动态导入一起算环，未知目标封闭失败", () => {
  const a = scan('export {b} from "./b.mjs";');
  const b = inspect("gw/b.mjs", 'const b = () => import("./a.mjs")');
  const graph = new Map([["gw/a.mjs", a.edges],["gw/b.mjs",b.edges]]);
  assert.equal(cycles(graph,false).length,0);
  assert.equal(cycles(graph,true).length,2);
  assert.equal(scan('import(name)').errors.length,1);
  assert.equal(scan('import "left-pad"').errors.length,1);
  assert.equal(scan('import "./a.mjs"').edges[0].to,"gw/a.mjs");
});
test("导入期直接调用与立即执行函数穿透，延迟回调、字符串跳过", () => {
  const x = scan('import {spawn as start} from "node:child_process"; function go(){start("x")} go(); (()=>fs.writeFileSync())(); const f=()=>setTimeout(go); "setInterval()"');
  assert.equal(x.effects.length,2);
});
test("逐处空 catch 指纹不受行号影响，不得拿旧额度换新位置或复制", () => {
  const code = 'try { cleanup() } catch {}';
  const [r] = scan(code).catches;
  const budget = {[r.key]:1};
  assert.equal(compare(scan("  "+code+code).catches,budget).length,1);
  assert.equal(compare(scan(code.replace("cleanup","save")).catches,budget).length,1);
  assert.equal(scan('try {} catch { /* 可选缓存 */ } p.catch(()=>{})').catches.length,1);
});
test("状态写者以实际导入名核验，改别名也不能绕过", () => {
  const source = 'import { RUNS as active } from "./runs.mjs";';
  assert.equal(scan(source+'active.get("id")').errors.length,0);
  assert.equal(scan(source+'active.delete("id")').errors.length,1);
  assert.equal(scan('import { SETTINGS } from "./settings-store.mjs"; SETTINGS.model = "a"').errors.length,1);
});

test("异步 exec 与别名必须纳管，正则 exec 不会误报", () => {
  const code = 'import cp, {exec as run} from "node:child_process"; cp.exec("a"); run("b"); /a/.exec("a");';
  assert.equal(scan(code).effects.length, 2);
  assert.equal(scan('import {INTERRUPTED as list} from "./queue-journal.mjs"; list = [];').errors.length, 1);
});

test("逆向口只能由指定层具名绑定，禁止任意导出或透传服务表", () => {
  const src = 'import {bindRuntimePorts as bind} from "./runtime-ports.mjs";';
  assert.equal(scan(src+'bind({dispatchReserved: run})').errors.length, 1);
  assert.equal(inspect("gw/run.mjs", src+'bind({dispatchReserved: run})').errors.length, 0);
  assert.equal(inspect("gw/run.mjs", src+'bind(services)').errors.length, 1);
  assert.ok(inspect("gw/runtime-ports.mjs", 'export const extra = () => {};').errors.some(s => s.includes("非法端口导出")));
});
}
