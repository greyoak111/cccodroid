// 社区反馈：新建项目克隆停滞到超时；失败后的半成品目录也不能逼重试落到 -2/-3。
// 全程使用隔离 PREFIX 里的假 git：不解析、不连接任何仓库，代理地址也只作为参数断言。
import "../gw/config.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { CFG, PREFIX } from "../gw/config.mjs";
import { NEXT } from "../gw/http.mjs";
import { routeProjects } from "../gw/projects.mjs";

const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://fixture.invalid");
  if (await routeProjects(req, res, u, u.pathname) !== NEXT) return;
  res.writeHead(404).end();
});
await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
after(() => srv.close());

const gitBin = path.join(PREFIX, "bin", "git");
const gitBak = gitBin + ".project-clone-original";
const logFile = path.join(CFG.workspace, "fake-git-log.jsonl");
fs.mkdirSync(path.dirname(gitBin), { recursive: true });
try { fs.lstatSync(gitBin); fs.renameSync(gitBin, gitBak); } catch {}
const fakeGit = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const url = args[args.length - 2], dest = args[args.length - 1];
const existed = fs.existsSync(dest);
fs.appendFileSync(process.env.CC_FAKE_GIT_LOG, JSON.stringify({ args, url, dest, existed, prompt: process.env.GIT_TERMINAL_PROMPT }) + "\\n");
if (existed) { console.error("fixture: destination survived previous failure"); process.exit(97); }
fs.mkdirSync(dest, { recursive: true });
fs.writeFileSync(path.join(dest, "partial.txt"), "partial clone");
const mode = process.env.CC_FAKE_GIT_MODE || "fail";
const proxy = url.startsWith("https://gh-proxy.com/");
if (mode === "success" || (mode === "proxy-success" && proxy)) {
  fs.writeFileSync(path.join(dest, "README.md"), "fake clone complete");
  process.exit(0);
}
console.error(proxy ? "fixture: proxy failed" : "fixture: direct failed");
process.exit(128);
`;
fs.writeFileSync(gitBin, fakeGit, { mode: 0o755 });
process.env.CC_FAKE_GIT_LOG = logFile;
after(() => {
  fs.rmSync(gitBin, { force: true });
  try { fs.renameSync(gitBak, gitBin); } catch {}
  fs.rmSync(path.join(CFG.runtime, ".gh-proxy"), { force: true });
  delete process.env.CC_FAKE_GIT_LOG;
  delete process.env.CC_FAKE_GIT_MODE;
});

async function create(body) {
  const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/projects`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}
function calls() {
  try { return fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((s) => JSON.parse(s)); }
  catch { return []; }
}
function reset(mode) {
  fs.rmSync(logFile, { force: true });
  process.env.CC_FAKE_GIT_MODE = mode;
}
const projectDir = (name) => path.join(CFG.workspace, name);

test("默认关闭代理：失败清掉本次半成品，重试仍用原目录；低速与安全参数一起下发", async () => {
  fs.rmSync(path.join(CFG.runtime, ".gh-proxy"), { force: true });
  reset("fail");
  const first = await create({ name: "clone-clean", mode: "git", url: "https://github.com/example/clone-clean.git" });
  assert.equal(first.status, 400);
  assert.match(first.body.error, /克隆失败/);
  assert.equal(fs.existsSync(projectDir("clone-clean")), false, "失败后不能留下半成品目录");
  assert.equal(calls().length, 1, "默认关闭时绝不能追加第三方代理请求");
  assert.ok(calls().every((c) => !c.url.startsWith("https://gh-proxy.com/")));
  const args = calls()[0].args;
  for (const pair of [["-c", "protocol.ext.allow=never"], ["-c", "core.fsmonitor=false"], ["-c", "http.lowSpeedLimit=1024"], ["-c", "http.lowSpeedTime=30"]]) {
    assert.ok(args.some((v, i) => v === pair[0] && args[i + 1] === pair[1]), `缺少参数 ${pair.join(" ")}`);
  }
  assert.ok(args.includes("--depth") && args.includes("50") && args.includes("--"));
  assert.equal(calls()[0].prompt, "0");

  reset("success");
  const retry = await create({ name: "clone-clean", mode: "git", url: "https://github.com/example/clone-clean.git" });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.project.path, projectDir("clone-clean"), "重试不能因为残留目录变成 clone-clean-2");
  assert.equal(fs.readFileSync(path.join(projectDir("clone-clean"), "README.md"), "utf8"), "fake clone complete");
  assert.equal(fs.existsSync(projectDir("clone-clean-2")), false);
});

test("仅显式开启既有 GitHub 加速时，直连失败后才用同一目标目录走一次代理备用线", async () => {
  fs.mkdirSync(CFG.runtime, { recursive: true });
  fs.writeFileSync(path.join(CFG.runtime, ".gh-proxy"), "1");
  reset("proxy-success");
  const r = await create({ name: "clone-proxy", mode: "git", url: "https://github.com/example/clone-proxy.git" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const got = calls();
  assert.equal(got.length, 2);
  assert.equal(got[0].url, "https://github.com/example/clone-proxy.git");
  assert.equal(got[1].url, "https://gh-proxy.com/github.com/example/clone-proxy.git");
  assert.equal(got[0].dest, projectDir("clone-proxy"));
  assert.equal(got[1].dest, got[0].dest, "备用线复用同一目录，不再制造后缀");
  assert.equal(got[1].existed, false, "第二次尝试前必须清掉第一次的半成品");
  assert.equal(r.body.project.path, projectDir("clone-proxy"));
});

test("即使加速已开，非 GitHub 地址也只直连，不改写到第三方", async () => {
  reset("success");
  const r = await create({ name: "clone-other", mode: "git", url: "https://git.example.invalid/team/repo.git" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(calls().length, 1);
  assert.equal(calls()[0].url, "https://git.example.invalid/team/repo.git");
});
