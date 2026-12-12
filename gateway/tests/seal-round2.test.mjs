// 第二轮封签复核：正式布局 home 锚定、缺失文件/程序、current 越界与环境清理。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { CFG } from "../gw/config.mjs";
import { _resetSealCacheForTest, claudeSeal } from "../gw/claudeseal.mjs";
import { _setSealed, sealEnv, sealed } from "../gw/edition.mjs";

const REPO = path.resolve(import.meta.dirname, "../..");
const GW = path.join(REPO, "gateway");
const put = (f, s = "") => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const cleanups = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(CFG.workspace, "seal-round2-")); cleanups.push(d); return d; };
const cleanup = () => { while (cleanups.length) fs.rmSync(cleanups.pop(), { recursive: true, force: true }); };

function deployed({ markers = [], probe = false } = {}) {
  const root = tmp(), app = path.join(root, "files/app"), home = path.join(root, "files/home"), fake = path.join(root, "fake-home");
  fs.mkdirSync(path.join(app, "guard"), { recursive: true });
  fs.mkdirSync(path.join(app, "gw"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(fake, { recursive: true });
  for (const f of fs.readdirSync(path.join(GW, "gw"))) if (f.endsWith(".mjs")) fs.copyFileSync(path.join(GW, "gw", f), path.join(app, "gw", f));
  const edition = path.join(app, "gw/edition.mjs");
  fs.writeFileSync(edition, fs.readFileSync(edition, "utf8").replace(/let SEALED = false;/g, "let SEALED = true;"));
  if (probe) fs.writeFileSync(path.join(app, "gw/claudeseal.mjs"), `
    export async function claudeSeal(bin, opts) {
      console.error("SEAL_PROBE " + JSON.stringify({ bin, home: opts.home, envHome: process.env.HOME, test: process.env.CCAPP_TEST }));
      return { ok: false, why: "probe stop" };
    }
  `);
  fs.copyFileSync(path.join(GW, "guard/cc-seal.mjs"), path.join(app, "guard/cc-seal.mjs"));
  for (const marker of markers) put(path.join(app, marker), "fixture\n");
  const run = () => spawnSync(process.execPath, [path.join(app, "guard/cc-seal.mjs"), root, "--", "--", "--version"], {
    env: { ...process.env, CCAPP_TEST: "1", HOME: fake, CCAPP_HOME: fake }, encoding: "utf8", timeout: 30000,
  });
  return { root, app, home, fake, run };
}

test("Z3-P1-1：CCAPP_TEST/HOME 不能改正式 files/app 的 siblingHome；启动脚本与 sealEnv 剥离测试开关", () => {
  const d = deployed({ probe: true }); // FILES 与 EDITION 同时缺席，仍按 files/app 路径认定正式布局
  const r = d.run();
  assert.equal(r.status, 4, r.stderr);
  const probeLine = r.stderr.split("\n").find((l) => l.startsWith("SEAL_PROBE "));
  assert.ok(probeLine, r.stderr);
  const seen = JSON.parse(probeLine.slice("SEAL_PROBE ".length));
  assert.equal(seen.home, fs.realpathSync(d.home));
  assert.equal(seen.envHome, fs.realpathSync(d.home));
  assert.notEqual(seen.home, fs.realpathSync(d.fake));

  const launcher = fs.readFileSync(path.join(REPO, "android/assets/bin/claude"), "utf8");
  assert.match(launcher, /^unset CCAPP_TEST$/m);
  assert.doesNotMatch(launcher, /NODE_TEST_CONTEXT.*unset CCAPP_TEST/);
  _setSealed(true);
  assert.equal(sealed(), true);
  assert.deepEqual(sealEnv({ CCAPP_TEST: "1", PATH: "/bin" }), { PATH: "/bin" });
  cleanup();
});

test("P2-15：缺 FILES、缺 BIN、current 指向 home 外，真实 cc-seal 都退出 4", () => {
  {
    const d = deployed({ markers: ["EDITION"] });
    const dir = path.join(d.home, ".local/share/cccodroid/claude/1.0.0");
    put(path.join(dir, "claude"), "fixture binary");
    fs.symlinkSync(dir, path.join(path.dirname(dir), "current"));
    const r = d.run();
    assert.equal(r.status, 4, r.stderr);
    assert.match(r.stderr, /no signed manifest|还没有官方签名清单/);
  }
  {
    const d = deployed({ markers: ["FILES"] });
    const r = d.run();
    assert.equal(r.status, 4, r.stderr);
    assert.match(r.stderr, /missing/);
  }
  {
    const d = deployed({ markers: ["FILES"] });
    const root = path.join(d.home, ".local/share/cccodroid/claude");
    const outside = path.join(d.root, "outside/1.0.0");
    put(path.join(outside, "claude"), "outside fixture");
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(outside, path.join(root, "current"));
    const r = d.run();
    assert.equal(r.status, 4, r.stderr);
    assert.match(r.stderr, /not an installed version/);
  }
  cleanup();
});

test("P2-15：claudeSeal 在 sealed 下缺 BIN 返回 false，安装根软链到 home 外也拒绝", async () => {
  _setSealed(true);
  const root = tmp(), home = path.join(root, "home"), outside = path.join(root, "outside");
  fs.mkdirSync(home, { recursive: true });
  const missing = path.join(home, ".local/share/cccodroid/claude/current/claude");
  _resetSealCacheForTest();
  assert.equal((await claudeSeal(missing, { force: true, home })).ok, false);
  _setSealed(false);
  try { assert.equal((await claudeSeal(missing, { force: true, home })).ok, null, "开发版缺 BIN 保持原行为"); }
  finally { _setSealed(true); }

  const install = path.join(home, ".local/share/cccodroid/claude");
  fs.mkdirSync(path.dirname(install), { recursive: true });
  put(path.join(outside, "1.0.0/claude"), "outside fixture");
  fs.symlinkSync(outside, install);
  fs.symlinkSync(path.join(outside, "1.0.0"), path.join(install, "current"));
  _resetSealCacheForTest();
  const r = await claudeSeal(path.join(install, "current/claude"), { force: true, home });
  assert.equal(r.ok, false);
  assert.match(r.why, /outside home|not an installed version/);
  cleanup();
});
