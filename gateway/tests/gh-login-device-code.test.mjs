import "../gw/config.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CFG, PREFIX, sleep } from "../gw/config.mjs";
import { NEXT } from "../gw/http.mjs";
import { claudeEnv } from "../gw/claude.mjs";
import { termEnv } from "../gw/terminal.mjs";
import { providerById } from "../gw/providers.mjs";
import {
  parseGhDeviceOutput,
  ghEnv,
  ghLoginEnv,
  ghSetupGit,
  ghVerifyGitCred,
  ghHealGitCred,
  hasPoisonedGhGitConfig,
  routeComponents,
} from "../gw/components.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// 假 PREFIX 里挂上宿主 git / sh（scripts/test.mjs 默认不预挂 git / sh）
for (const cmd of ["git", "sh"]) {
  const real = execFileSync("sh", ["-c", "command -v " + cmd], { encoding: "utf8" }).trim();
  const dst = path.join(PREFIX, "bin", cmd);
  if (real && !fs.existsSync(dst)) fs.symlinkSync(real, dst);
}

async function callRoute(route, p, body) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const req = Readable.from(body === undefined ? [] : [Buffer.from(raw, "utf8")]);
  req.method = body === undefined ? "GET" : "POST";
  req.url = p;
  req.headers = body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(raw)) };
  let status = 200;
  const chunks = [];
  let done;
  const ended = new Promise((r) => { done = r; });
  const res = {
    writableEnded: false,
    writeHead(code) { status = code; return this; },
    setHeader() {},
    write(c) { if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); return true; },
    end(c) { if (c) this.write(c); this.writableEnded = true; done(); },
  };
  const u = new URL(p, "http://127.0.0.1");
  const ret = await route(req, res, u, u.pathname);
  if (ret === NEXT) return { status: 404, body: null };
  await ended;
  return { status, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") };
}

/**
 * 构造模拟 targetSdk 36 linker64 启动行为的假 gh（纯 CJS 脚本，兼容所有 Node 版本的无后缀 #! 执行）：
 * - 未收到 GH_PATH 时，模拟 Go os.Executable() 读 /proc/self/exe 得到 /system/bin/linker64；
 * - 收到 GH_PATH 时，按 GitHub CLI 官方语义采用 GH_PATH 写入 .gitconfig；
 * - mode 可切换为 "ignore-gh-path" / "broken-helper" / "empty-cred" / "blank-pass" 做负对照回归。
 */
function writeFakeGh(binPath, mode = "normal") {
  const script = `#!${process.execPath}
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const mode = ${JSON.stringify(mode)};
const args = process.argv.slice(2);
const home = process.env.HOME;
const hostsFile = path.join(home, ".config", "gh", "hosts.yml");
const envLog = path.join(home, ".fake-gh-env.json");

function record(sub) {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(envLog, "utf8")); } catch {}
  list.push({ sub, GH_PATH: process.env.GH_PATH || "", NO_COLOR: process.env.NO_COLOR || "" });
  fs.writeFileSync(envLog, JSON.stringify(list));
}

function readState() {
  try { return JSON.parse(fs.readFileSync(hostsFile, "utf8")); } catch { return null; }
}

if (args[0] === "auth" && args[1] === "login") {
  record("login");
  process.stderr.write("! First copy your one-time code: A1B2-C3D4\\n");
  process.stderr.write("Open this URL to continue in your web browser: https://github.com/login/device\\n");
  setTimeout(() => {
    fs.mkdirSync(path.dirname(hostsFile), { recursive: true });
    fs.writeFileSync(hostsFile, JSON.stringify({ login: "octocat", active: true, state: "success", secret: "fake_gh_cred_val_98765" }), { mode: 0o600 });
    process.exit(0);
  }, 50);
} else if (args[0] === "auth" && args[1] === "status") {
  record("status");
  const st = readState();
  const hosts = st ? { "github.com": [{ login: st.login, active: !!st.active, state: st.state }] } : {};
  process.stdout.write(JSON.stringify({ hosts }) + "\\n");
} else if (args[0] === "auth" && args[1] === "setup-git") {
  record("setup-git");
  const st = readState();
  if (!st && !args.includes("--force")) {
    process.stderr.write("You are not logged into any GitHub hosts.\\n");
    process.exit(1);
  }
  const selfExe = mode === "ignore-gh-path"
    ? "/system/bin/linker64"
    : mode === "broken-helper"
      ? path.join(home, "missing-gh-binary")
      : (process.env.GH_PATH || "/system/bin/linker64");
  const helper = "!" + selfExe + " auth git-credential";
  for (const h of ["https://github.com", "https://gist.github.com"]) {
    execFileSync("git", ["config", "--global", "--replace-all", "credential." + h + ".helper", ""], { env: process.env });
    execFileSync("git", ["config", "--global", "--add", "credential." + h + ".helper", helper], { env: process.env });
  }
  process.exit(0);
} else if (args[0] === "auth" && args[1] === "git-credential") {
  if (mode === "empty-cred") process.exit(0);
  if (mode === "blank-pass") {
    process.stdout.write("protocol=https\\nhost=github.com\\nusername=octocat\\npassword=\\n");
    process.exit(0);
  }
  const st = readState();
  if (!st || !st.active || st.state !== "success") process.exit(1);
  process.stdout.write("protocol=https\\nhost=github.com\\nusername=" + st.login + "\\npassword=" + st.secret + "\\n");
  process.exit(0);
} else if (args[0] === "auth" && args[1] === "switch") {
  record("switch");
  const st = readState() || { login: "octocat", active: true, state: "success", secret: "fake_gh_cred_val_98765" };
  const idx = args.indexOf("-u");
  if (idx >= 0 && args[idx + 1]) st.login = args[idx + 1];
  st.active = true;
  fs.mkdirSync(path.dirname(hostsFile), { recursive: true });
  fs.writeFileSync(hostsFile, JSON.stringify(st), { mode: 0o600 });
  process.exit(0);
}
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
}

test("parseGhDeviceOutput: 兼容剪贴板复制失败与复制成功两种 gh 设备码输出", () => {
  const failOut = [
    "! Failed to copy one-time code to clipboard",
    "! First copy your one-time code: A1B2-C3D4",
    "Open this URL to continue in your web browser: https://github.com/login/device",
  ].join("\n");
  assert.deepEqual(parseGhDeviceOutput(failOut), {
    code: "A1B2-C3D4",
    url: "https://github.com/login/device",
  });

  // 接入 app/pre/termux-clipboard-set 或桌面 pbcopy/xclip 后，gh 复制成功会输出括号格式
  const okOut = [
    "✓ One-time code (9F8E-7D6C) copied to clipboard",
    "Open this URL to continue in your web browser: https://github.com/login/device",
  ].join("\n");
  assert.deepEqual(parseGhDeviceOutput(okOut), {
    code: "9F8E-7D6C",
    url: "https://github.com/login/device",
  });

  // 带 ANSI 颜色转义序列时仍能提取
  const ansiOut = "\x1b[32m✓\x1b[0m One-time code (\x1b[1mDEAD-BEEF\x1b[0m) copied to clipboard\nhttps://github.com/login/device\n";
  assert.deepEqual(parseGhDeviceOutput(ansiOut), {
    code: "DEAD-BEEF",
    url: "https://github.com/login/device",
  });
});

test("ghLoginEnv / ghEnv: 剥离 PATH 中的 app/pre 并注入 GH_PATH 覆盖 linker64 自身路径识别", () => {
  const env = ghLoginEnv({
    CCAPP_RUNTIME: "/data/user/0/cc.codroid/files",
    CCAPP_BIN: "/data/user/0/cc.codroid/files/app/bin",
    PATH: "/data/user/0/cc.codroid/files/app/pre:/data/user/0/cc.codroid/files/usr/bin:/data/user/0/cc.codroid/files/app/bin:/system/bin",
  });
  assert.equal(env.NO_COLOR, "1");
  assert.equal(env.GH_PATH, "/data/user/0/cc.codroid/files/usr/bin/gh");
  assert.equal(
    env.PATH,
    "/data/user/0/cc.codroid/files/usr/bin:/data/user/0/cc.codroid/files/app/bin:/system/bin",
  );
  assert.equal(
    ghEnv({ CCAPP_PREFIX: "/data/user/0/cc.codroid/files/usr" }).GH_PATH,
    "/data/user/0/cc.codroid/files/usr/bin/gh",
  );
});

test("Env.java / claudeEnv / termEnv: 安装 gh 后动态注入 GH_PATH、卸载后清理残留，并禁止 extraEnv 篡改", () => {
  const envJava = fs.readFileSync(path.join(ROOT, "android/java/cc/codroid/Env.java"), "utf8");
  assert.match(envJava, /File gh = bin\("gh"\);\s*if \(gh\.isFile\(\)\) e\.put\("GH_PATH", gh\.getPath\(\)\);/);

  const ghPath = path.join(PREFIX, "bin", "gh");
  fs.rmSync(ghPath, { force: true });
  const prevGhPath = process.env.GH_PATH;
  try {
    // 模拟网关启动时曾继承 GH_PATH=$PREFIX/bin/gh、运行期组件被卸载：不应残留悬空 GH_PATH
    process.env.GH_PATH = ghPath;
    assert.equal(claudeEnv().GH_PATH, undefined);
    assert.equal(termEnv().GH_PATH, undefined);

    delete process.env.GH_PATH;
    writeFakeGh(ghPath, "normal");
    assert.equal(claudeEnv().GH_PATH, ghPath);
    assert.equal(termEnv().GH_PATH, ghPath);

    // 不可信自定义厂商的 extraEnv 不得覆盖 GH_PATH / GH_CONFIG_DIR
    const baseProv = providerById("deepseek");
    const forged = claudeEnv({
      provider: {
        ...baseProv,
        custom: true,
        extraEnv: { GH_PATH: "/tmp/forged-gh", GH_CONFIG_DIR: "/tmp/forged-cfg" },
      },
    });
    assert.equal(forged.GH_PATH, ghPath);
    assert.equal(forged.GH_CONFIG_DIR, undefined);
  } finally {
    if (prevGhPath === undefined) delete process.env.GH_PATH;
    else process.env.GH_PATH = prevGhPath;
    fs.rmSync(ghPath, { force: true });
  }
});

test("targetSdk 36 linker64 场景端到端回归: /api/gh/login 注入 GH_PATH 且通过 git credential fill 实测校验", async () => {
  const ghPath = path.join(PREFIX, "bin", "gh");
  fs.rmSync(path.join(CFG.home, ".gitconfig"), { force: true });
  fs.rmSync(path.join(CFG.home, ".config", "gh"), { recursive: true, force: true });
  fs.rmSync(path.join(CFG.home, ".fake-gh-env.json"), { force: true });
  writeFakeGh(ghPath, "normal");

  const start = await callRoute(routeComponents, "/api/gh/login", {});
  assert.equal(start.status, 200);
  assert.equal(start.body.ok, true);

  let st = null;
  for (let i = 0; i < 80; i++) {
    await sleep(25);
    st = (await callRoute(routeComponents, "/api/gh/auth")).body;
    if (st.job && st.job.state === "done") break;
  }
  assert.ok(st && st.job, "应返回登录任务状态");
  assert.equal(st.job.state, "done");
  assert.equal(st.job.code, "A1B2-C3D4");
  assert.equal(st.job.git, true, "注入 GH_PATH 后 setup-git 与 git credential fill 均应通过");
  assert.deepEqual(st.accounts, [{ login: "octocat", active: true, ok: true }]);
  assert.equal(JSON.stringify(st).includes("fake_gh_cred_val_98765"), false, "接口不得暴露凭据明文");

  const gitcfg = fs.readFileSync(path.join(CFG.home, ".gitconfig"), "utf8");
  assert.ok(gitcfg.includes(`!${ghPath} auth git-credential`), `.gitconfig 应写入真实 gh 路径，实际:\n${gitcfg}`);
  assert.equal(gitcfg.includes("linker64"), false, ".gitconfig 不得写入 /system/bin/linker64");

  const envCalls = JSON.parse(fs.readFileSync(path.join(CFG.home, ".fake-gh-env.json"), "utf8"));
  for (const sub of ["login", "setup-git", "status"]) {
    const hit = envCalls.find((x) => x.sub === sub);
    assert.ok(hit, `应记录 ${sub} 调用`);
    assert.equal(hit.GH_PATH, ghPath, `${sub} 子进程必须收到 GH_PATH=${ghPath}`);
  }
});

test("负对照: setup-git 退出码为 0 但凭据助手指向 linker64 / 二进制缺失 / 无凭据 / 空口令时，绝不误报成功", async () => {
  const ghPath = path.join(PREFIX, "bin", "gh");
  const hostsFile = path.join(CFG.home, ".config", "gh", "hosts.yml");
  fs.mkdirSync(path.dirname(hostsFile), { recursive: true });
  fs.writeFileSync(hostsFile, JSON.stringify({ login: "octocat", active: true, state: "success", secret: "fake_gh_cred_val_98765" }), { mode: 0o600 });

  // 1) setup-git 退出 0 但写进 !/system/bin/linker64 auth git-credential
  writeFakeGh(ghPath, "ignore-gh-path");
  const r1 = await ghSetupGit({ bin: ghPath });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, "poisoned-loader-helper");
  assert.equal(hasPoisonedGhGitConfig(CFG.home), true);

  // 2) setup-git 退出 0 但写进不存在的助手路径（git credential fill 报 128）
  writeFakeGh(ghPath, "broken-helper");
  const r2 = await ghSetupGit({ bin: ghPath });
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /^credential-fill-exit-/);

  // 3) setup-git 退出 0、助手未返回任何凭据（git 在禁终端提示下报 128）
  writeFakeGh(ghPath, "empty-cred");
  const r3 = await ghSetupGit({ bin: ghPath });
  assert.equal(r3.ok, false);
  assert.match(r3.reason, /^credential-fill-exit-/);

  // 4) setup-git 退出 0、助手返回空 password= 字段（git 退出 0，被非空口令校验拦截）
  writeFakeGh(ghPath, "blank-pass");
  const r4 = await ghSetupGit({ bin: ghPath });
  assert.equal(r4.ok, false);
  assert.equal(r4.reason, "credential-fill-empty");
});

test("旧版升级自愈: 已登录用户 .gitconfig 或 XDG git/config 残留 linker64/libldlinux 凭据助手时自动修复并验通", async () => {
  const ghPath = path.join(PREFIX, "bin", "gh");
  writeFakeGh(ghPath, "normal");
  const hostsFile = path.join(CFG.home, ".config", "gh", "hosts.yml");
  fs.mkdirSync(path.dirname(hostsFile), { recursive: true });
  fs.writeFileSync(hostsFile, JSON.stringify({ login: "octocat", active: true, state: "success", secret: "fake_gh_cred_val_98765" }), { mode: 0o600 });

  // 模拟旧版 targetSdk 36 登录遗留的损坏 .gitconfig
  const gitcfgPath = path.join(CFG.home, ".gitconfig");
  fs.writeFileSync(gitcfgPath, [
    '[credential "https://github.com"]',
    "\thelper = ",
    "\thelper = !/system/bin/linker64 auth git-credential",
    '[credential "https://gist.github.com"]',
    "\thelper = ",
    "\thelper = !/system/bin/linker64 auth git-credential",
    "",
  ].join("\n"));
  assert.equal(hasPoisonedGhGitConfig(CFG.home), true);
  assert.equal((await ghVerifyGitCred({ bin: ghPath })).ok, false);

  // 打开扩展页调 GET /api/gh/auth（或启动自愈 / 切账号）应自动重写并验通
  const st = await callRoute(routeComponents, "/api/gh/auth");
  assert.equal(st.status, 200);
  assert.equal(hasPoisonedGhGitConfig(CFG.home), false, "自愈后不应再残留 linker64 助手");
  assert.deepEqual(await ghVerifyGitCred({ bin: ghPath }), { ok: true });

  // XDG ~/.config/git/config 里的 glibc 加载器残留同样能被识别
  const xdgGitCfg = path.join(CFG.home, ".config", "git", "config");
  fs.mkdirSync(path.dirname(xdgGitCfg), { recursive: true });
  fs.writeFileSync(xdgGitCfg, '[credential "https://github.com"]\n\thelper = !/data/app/cc.codroid/lib/arm64/libldlinux.so auth git-credential\n');
  assert.equal(hasPoisonedGhGitConfig(CFG.home), true);
  fs.rmSync(xdgGitCfg, { force: true });
  assert.equal(hasPoisonedGhGitConfig(CFG.home), false);

  // 切账号时若再次遇到旧版损坏 .gitconfig 也会自愈
  fs.writeFileSync(gitcfgPath, '[credential "https://github.com"]\n\thelper = !/system/bin/linker64 auth git-credential\n');
  const sw = await callRoute(routeComponents, "/api/gh/switch", { user: "hubot" });
  assert.equal(sw.status, 200);
  assert.equal(sw.body.ok, true);
  assert.equal(hasPoisonedGhGitConfig(CFG.home), false);
  assert.deepEqual(await ghVerifyGitCred({ bin: ghPath }), { ok: true });

  // 已经健康的配置调 ghHealGitCred 应零子进程直接返回 null
  assert.equal(await ghHealGitCred({ bin: ghPath }), null);
});
