// F5：扩展「停用 / 启用」——技能走 skillOverrides（发行版打包时跳过关掉的）、
// MCP 停用/启用走 agy mcp disable/enable（兼容旧 extoff.json 迁移）；组件 / 模块只记名单
import { PATHS, CFG } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { _setSealed } from "../gw/edition.mjs";

const root = fs.mkdtempSync(path.join(process.env.CCAPP_WORKSPACE, "f5-"));
const cli = path.join(root, "fake-agy.mjs"), argLog = path.join(root, "argv.log"), codeFile = path.join(root, "code");
let exitCode = 0;
const setExit = (c) => { exitCode = c; fs.writeFileSync(codeFile, String(c)); };
fs.writeFileSync(cli, `import fs from "node:fs";
const args = process.argv.slice(2);
const i = args.indexOf("mcp");
fs.writeFileSync(${JSON.stringify(argLog)}, JSON.stringify(i >= 0 ? args.slice(i) : args) + "\\n");
let c = 0; try { c = Number(fs.readFileSync(${JSON.stringify(codeFile)}, "utf8")); } catch {}
process.exit(c || 0);
`);
setExit(0);
const prev = { agy: PATHS.agy };
PATHS.agy = cli;
const { _extForTest, SKILLS_DIR } = await import("../gw/extensions.mjs");
const { sealPrepare, sealCleanup } = await import("../gw/seal.mjs");
const { extOff, saveExtOff, EXT_OFF_FILE } = await import("../gw/extoff.mjs");
const X = _extForTest;
const H = (r) => path.join(CFG.home, r);
const put = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const settings = () => JSON.parse(fs.readFileSync(H(".gemini/settings.json"), "utf8"));
const lastArgv = () => JSON.parse(fs.readFileSync(argLog, "utf8").trim().split("\n").pop());
after(() => {
  Object.assign(PATHS, prev); _setSealed(true);
  for (const r of [".gemini/skills/f5a", ".gemini/skills/f5b", ".gemini/config/mcp_config.json", "sealproj-f5"]) fs.rmSync(H(r), { recursive: true, force: true });
  fs.rmSync(EXT_OFF_FILE, { force: true }); fs.rmSync(root, { recursive: true, force: true });
});

test("技能模式：开发版四档写进 skillOverrides（键是目录名）、列表读回；开 = 删键；乱填拒绝", async () => {
  _setSealed(false);
  put(path.join(SKILLS_DIR, "f5a/SKILL.md"), "---\nname: 显示名\ndescription: d\n---\nx\n");
  put(H(".gemini/settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
  assert.equal((await X.setSkillMode("f5a", "name-only")).ok, true);
  assert.deepEqual(settings().skillOverrides, { f5a: "name-only" });
  assert.deepEqual(settings().permissions, { allow: ["Read"] }, "别的键原样留着");
  assert.equal(X.listSkills().find((s) => s.dir === "f5a").mode, "name-only");
  assert.equal((await X.setSkillMode("f5a", "on")).ok, true);
  assert.equal(settings().skillOverrides, undefined, "全开了就不留空对象");
  assert.equal((await X.setSkillMode("f5a", "weird")).ok, false);
  assert.equal((await X.setSkillMode("../etc", "off")).ok, false);
});

test("发行版：只认开 / 关；关掉的技能不打进 user 插件", async () => {
  _setSealed(true);
  put(path.join(SKILLS_DIR, "f5b/SKILL.md"), "---\nname: f5b\ndescription: d\n---\ny\n");
  assert.equal((await X.setSkillMode("f5a", "name-only")).ok, false);
  assert.equal((await X.setSkillMode("f5a", "off")).ok, true);
  fs.mkdirSync(H("sealproj-f5"), { recursive: true });
  const p = sealPrepare({ cwd: H("sealproj-f5"), runId: 551 });
  assert.equal(p.block, null);
  const i = p.args.indexOf("--plugin-dir"), plug = p.args[i + 1];
  assert.ok(fs.existsSync(path.join(plug, "skills/f5b/SKILL.md")), "开着的在");
  assert.ok(!fs.existsSync(path.join(plug, "skills/f5a")), "关掉的不打进去");
  sealCleanup(551);
  await X.setSkillMode("f5a", "on");
});

test("MCP 停用 / 启用：走 agy mcp disable/enable，并兼容旧 extoff.mcp 迁回；坏名字拒绝", async () => {
  _setSealed(false);
  const def = { command: "node", args: ["srv.mjs"], env: { K: "v" } };
  put(H(".gemini/config/mcp_config.json"), JSON.stringify({ mcpServers: { f5m: def } }));
  setExit(0);
  assert.equal((await X.disableMcp("f5m")).ok, true);
  assert.deepEqual(lastArgv(), ["mcp", "disable", "f5m"]);
  assert.equal((await X.enableMcp("f5m")).ok, true);
  assert.deepEqual(lastArgv(), ["mcp", "enable", "f5m"]);
  saveExtOff({ mcp: { f5legacy: def } });
  const li = (await X.listMcp()).find((m) => m.name === "f5legacy");
  assert.equal(li.disabled, true);
  assert.equal(li.target, "node srv.mjs [env: K]", "环境变量只亮名字，不亮值");
  assert.equal((await X.enableMcp("f5legacy")).ok, true);
  assert.deepEqual(lastArgv(), ["mcp", "add", "--type", "stdio", "-e", "K=v", "f5legacy", "--", "node", "srv.mjs"]);
  assert.equal(extOff().mcp.f5legacy, undefined);
  setExit(1);
  assert.equal((await X.disableMcp("f5m")).ok, false);
  assert.equal((await X.disableMcp("-rf")).ok, false);
  setExit(0);
});

test("组件 / 模块：没装的组件、不认识的模块、乱填的 kind 都拒绝，名单不动", async () => {
  assert.equal((await X.setOff("comp", "not-installed", false)).ok, false);
  assert.equal((await X.setOff("mod", "nope", false)).ok, false);
  assert.equal((await X.setOff("evil", "x", false)).ok, false);
  assert.equal((await X.setOff("comp", "../x", false)).ok, false);
  assert.deepEqual(extOff().comp, []); assert.deepEqual(extOff().mod, []);
});

test("系统提示：停用的组件不列进「已装组件」，停用的模块单独说一句", () => {
  const src = fs.readFileSync(new URL("../gw/envfacts.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("!compOff.has(r.id)"));
  assert.ok(src.includes("用户停用了这些模块"));
});
