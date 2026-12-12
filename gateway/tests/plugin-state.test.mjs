// #281：插件 CLI 失败 / JSON 结构异常不能伪装成「Plugins 0」或搜索 0 结果。
import { PATHS } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "plugin-state-"));
const cli = path.join(root, "fake-cli.sh");
const sh = fs.existsSync("/system/bin/sh") ? "/system/bin/sh" : "/bin/sh";
const prev = { claude: PATHS.claude, loader: PATHS.loader, claudeLoader: PATHS.claudeLoader };
PATHS.claude = process.execPath;
PATHS.loader = PATHS.claudeLoader = cli;
const { _extForTest: X } = await import("../gw/extensions.mjs");

const sq = (s) => "'" + String(s).replace(/'/g, `'"'"'`) + "'";
function respond(payload, { code = 0, err = "", raw = false } = {}) {
  const out = raw ? String(payload) : JSON.stringify(payload);
  fs.writeFileSync(cli, `#!${sh}\nprintf '%s' ${sq(out)}\nprintf '%s' ${sq(err)} >&2\nexit ${code}\n`, { mode: 0o700 });
}
const installed = () => ({ id: "demo@official", version: "1.0.0", scope: "user", enabled: true });
const available = () => ({ pluginId: "other@official", name: "other", description: "fixture", marketplaceName: "official", version: "1.0.0" });
async function call(payload, withAvailable = false, opt = {}) {
  X.resetPlugins();
  respond(payload, opt);
  return X.listPlugins("", 0, withAvailable);
}
after(() => {
  Object.assign(PATHS, prev);
  fs.rmSync(root, { recursive: true, force: true });
});

test("官方两种合法形状：裸数组列表；installed/available 都是空数组时仍是正常 0", async () => {
  const a = await call([installed()]);
  assert.notEqual(a.ok, false, JSON.stringify(a));
  assert.equal(a.installed.length, 1);
  const empty = await call({ installed: [], available: [] }, true);
  assert.notEqual(empty.ok, false, JSON.stringify(empty));
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.available, []);
});

test("CLI 非零退出：即使 stdout 是合法 JSON，也必须 ok:false 并保留错误", async () => {
  const a = await call({ error: "fixture CLI failed" }, false, { code: 1 });
  assert.equal(a.ok, false, JSON.stringify(a));
  assert.match(a.message, /fixture CLI failed/);
  const b = await call([installed()], false, { code: 1 });
  assert.equal(b.ok, false, JSON.stringify(b));
  assert.equal(b.installed, undefined, "失败时不能给前端一份可画成正常列表的数据");
});

for (const [name, payload, withAvailable] of [
  ["错误对象", { error: "backend unavailable" }, false],
  ["installed 不是数组", { installed: {} }, false],
  ["请求目录但对象缺 available", { installed: [] }, true],
  ["请求目录但返回裸数组", [], true],
  ["available 不是数组", { installed: [], available: {} }, true],
  ["未请求目录也不能缓存 null available", { installed: [], available: null }, false],
]) {
  test(`#281 ${name}：不伪装成空列表`, async () => {
    const r = await call(payload, withAvailable);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.ok(r.message, JSON.stringify(r));
    assert.equal(r.installed, undefined);
  });
}

test("stdout 不是 JSON：统一回 ok:false，不让路由抛成无结构 500", async () => {
  const r = await call("not json", false, { raw: true });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.ok(r.message);
});

test("目录缓存新鲜时，后续官方裸数组列表仍复用目录，不误报缺 available", async () => {
  X.resetPlugins();
  respond({ installed: [], available: [available()] });
  const first = await X.listPlugins("", 0, true);
  assert.notEqual(first.ok, false, JSON.stringify(first));
  assert.equal(first.total, 1);
  respond([installed()]);
  const second = await X.listPlugins("", 0, true);
  assert.notEqual(second.ok, false, JSON.stringify(second));
  assert.equal(second.installed.length, 1);
  assert.equal(second.total, 1);
  assert.equal(second.available.length, 1);
});
