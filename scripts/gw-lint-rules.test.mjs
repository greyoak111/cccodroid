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
  assert.equal(scan('import * as ports from "./runtime-ports.mjs"; ports.bindRuntimePorts({dispatchReserved:run})').errors.length, 1);
  assert.ok(inspect("gw/runtime-ports.mjs", 'export const extra = () => {};').errors.some(s => s.includes("非法端口导出")));
});

test("单写者穿透命名空间、别名、方括号与多层成员；只读访问不误报", () => {
  const source = 'import * as ns from "./runs.mjs"; import {SETTINGS as cfg} from "./settings-store.mjs";';
  for (const code of [
    'ns.RUNS.clear()', 'ns["RUNS"]?.["delete"]("id")', 'ns.SESSIONS[id].field++',
    'delete ns.RUNS[key].nested.key', 'cfg.a.b = 1', 'cfg["a"][key].items.push(1)',
    'Object.assign(cfg.ui.deep, {})', 'Object.defineProperty(cfg.ui, "test", {})',
    '({x: cfg.a.b} = value)', '[cfg.ui] = values', 'for (cfg.key of values) {}',
  ]) {
    const {errors} = scan(source + code);
    assert.equal(errors.length, 1, code);
    assert.match(errors[0], /状态越权写入/);
  }
  assert.equal(scan(source + 'ns.RUNS.get("id"); cfg.a.b; Object.assign({}, cfg.ui)').errors.length, 0);
  assert.equal(scan(source + 'function f(ns) { ns.RUNS.clear(); const cfg = {}; cfg.ui = 0; }').errors.length, 0);
  assert.equal(scan('cfg.a.b = 1; import {SETTINGS as cfg} from "./settings-store.mjs";').errors.length, 1);
});

test("配置、项目和排程账本写者固定；其他模块的同名 DB 不属于排程账本", () => {
  for (const [name, owner, write] of [
    ["PROVIDERS_CFG", "providers", ".providers[id].model = 1"],
    ["PROJECTS", "project-store", "[0].name = name"],
    ["DB", "sched-ledger", ".pending.push(item)"],
    ["RUNLOG", "sched-ledger", ".splice(1, 2)"],
  ]) {
    const spec = JSON.stringify("./" + owner + ".mjs");
    const named = "import {" + name + " as x} from " + spec + "; x" + write;
    const ns = "import * as m from " + spec + "; m." + name + write;
    for (const code of [named, ns]) {
      assert.equal(scan(code).errors.length, 1, code);
      assert.equal(inspect("gw/" + owner + ".mjs", code).errors.length, 0, code);
    }
  }
  assert.equal(scan('import {DB} from "./other.mjs"; DB.rows.push(1)').errors.length, 0);
  assert.equal(scan('import * as other from "./other.mjs"; other.DB.rows.push(1)').errors.length, 0);
  assert.equal(scan('const DB = {}; DB.x = 1').errors.length, 0);
  assert.equal(scan('import {PROJECTS} from "./projects.mjs"; PROJECTS[0].name = "bad"').errors.length, 1);
  assert.equal(inspect("gw/sched.mjs", 'import {DB} from "./sched-ledger.mjs"; DB.tasks.pop()').errors.length, 1);
});

test("Promise 构造时执行 executor，实例化本地类执行构造器，普通方法和延迟回调不穿透", () => {
  const source = 'function init(){ fs.writevSync(fd, buffers) } class Foo { constructor(){ init() } later(){ fetch(url) } }';
  assert.equal(scan(source).effects.length, 0);
  assert.equal(scan(source + "new Foo()").effects.length, 1);
  assert.equal(scan(source + "new Promise(init)").effects.length, 1);
  assert.equal(scan(source + "new Promise(resolve => { new Foo(); resolve() })").effects.length, 1);
  assert.equal(scan(source + "Promise.resolve().then(() => new Foo())").effects.length, 0);
  assert.equal(scan('const C = class { constructor(){ fetch(url) } }; new C()').effects.length, 1);
  assert.equal(scan('function init(){class C { constructor(){fetch(url)} } new C()} init()').effects.length, 1);
});

test("导入期文件写、网络与动态加载器构造均报错，包含别名调用", () => {
  for (const op of ["cpSync", "ftruncateSync", "fchmodSync", "lutimesSync", "writevSync"]) {
    assert.equal(scan("fs." + op + "()").effects.length, 1, op);
    assert.equal(scan('import { ' + op + ' as action } from "node:fs"; action()').effects.length, 1, op);
  }
  assert.equal(scan("fetch(url); globalThis.fetch(url)").effects.length, 2);
  assert.equal(scan('import {createRequire as load} from "node:module"; load(import.meta.url)').effects.length, 1);
  assert.equal(scan('import * as mod from "node:module"; mod.createRequire(import.meta.url)').effects.length, 1);
});

test("外置 PGP 豁免只适用于固定候选循环的当前 return import 节点", () => {
  const loop = 'for (const f of [path.join(HERE, "bin", "pgp.mjs"), path.join(HERE, "..", "devkit", "pgp.mjs")]) if (fs.existsSync(f)) return import(f);';
  const check = body => inspect("gw/config.mjs", "export async function loadPgp() { " + body + " }");
  assert.deepEqual(check(loop).errors, []);
  for (const bad of [
    loop + " return import(f)", "import(f); " + loop, "/* " + loop + " */ return import(f)",
    loop.replace("devkit", "other"), loop.replace("fs.existsSync(f)", "true"),
    loop.replace("return import(f)", "return fn(() => import(f))"),
  ]) assert.equal(check(bad).errors.length, 1, bad);
  assert.equal(scan("async function loadPgp() { " + loop + " }").errors.length, 1);
});

test("then 空拒绝回调按处纳管，处理成功的空回调和有说明的分支除外", () => {
  assert.equal(scan("p.then(fn, () => {})").catches.length, 1);
  assert.equal(scan("p.then(undefined, async function (e) {})").catches.length, 1);
  assert.equal(scan('p["then"](fn, () => {})').catches.length, 1);
  assert.equal(scan("p.then(() => {}, onError); p.then(fn, () => { /* 缓存可重建 */ })").catches.length, 0);
  assert.notEqual(scan("p.catch(() => {})").catches[0].key, scan("p.then(fn, () => {})").catches[0].key);
});

test("相同 try 不能跨函数、声明、类方法或回调挪用额度，插入无关行不改变指纹", () => {
  const code = 'try { cleanup() } catch {}';
  const sources = [
    'function first(){' + code + '}', 'function second(){' + code + '}',
    'const left = () => {' + code + '}', 'const right = () => {' + code + '}',
    'class A { run(){' + code + '} }', 'class B { run(){' + code + '} }',
    'stream.on("end", () => {' + code + '})', 'stream.on("close", () => {' + code + '})',
    'const a = p.catch(() => {})', 'const b = p.catch(() => {})',
  ];
  const keys = sources.map(source => scan(source).catches[0].key);
  assert.equal(new Set(keys).size, sources.length);
  assert.deepEqual(scan(sources.join(";\n\n")).catches.map(c => c.key), keys);
  const first = scan(sources[0]).catches[0];
  assert.equal(compare(scan(sources[1]).catches, { [first.key]:1 }).length, 1);
  assert.equal(scan('function first(){ unrelated();\n' + code + '}').catches[0].key, first.key);
  assert.equal(new Set(scan(code + code).catches.map(c => c.key)).size, 2);
});
}
