// `.run-active` 的写入与清理（0.6.9 审计 13-03）：写失败要重试；另一个还活着的网关写的标记不许删
import "../gw/config.mjs";   // 放最前：没走 scripts/test.mjs 就在这里拦下
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { CFG } from "../gw/config.mjs";

const FLAG = path.join(CFG.home, ".run-active");
const waitFor = async (fn, ms = 6000) => {
  const t0 = Date.now();
  for (;;) {
    if (fn()) return true;
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
};
const flagPid = () => { try { return fs.readFileSync(FLAG, "utf8").trim(); } catch { return null; } };
const sleeper = () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
let n = 0;
// 每次拿一个新的模块实例；只有主端口监听成功后才允许做启动清理。
const fresh = () => import(`../gw/runs.mjs?t=${Date.now()}-${n++}`);

test("监听成功前不清标记；就绪后清死残留，另一个活网关的仍留着", async () => {
  const child = sleeper();
  try {
    await once(child, "spawn");
    fs.writeFileSync(FLAG, String(child.pid));
    const m = await fresh();
    assert.equal(flagPid(), String(child.pid), "导入不等于监听成功，不能先碰标记");
    m.markGatewayReady();
    assert.equal(flagPid(), String(child.pid), "主人还活着，就绪后也不能删");
  } finally {
    child.kill();
    await once(child, "exit");
  }
  fs.writeFileSync(FLAG, String(child.pid));   // 同一个 pid，进程已经不在了
  const m = await fresh();
  assert.equal(flagPid(), String(child.pid), "未就绪的重复网关不得清残留");
  m.markGatewayReady();
  assert.equal(fs.existsSync(FLAG), false, "主端口拿到后清掉残留");
});

test("标记写不上会重试，障碍去掉后自己写上", async () => {
  const m = await fresh();
  fs.rmSync(FLAG, { force: true });
  fs.mkdirSync(FLAG);          // 同名目录挡着，writeAtomic 的 rename 必然失败
  m.runFlag(true);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.statSync(FLAG).isDirectory(), true, "这会儿确实还没写上");
  fs.rmdirSync(FLAG);
  assert.equal(await waitFor(() => flagPid() === String(process.pid)), true, "退避重试后要写上");
  m.runFlag(false);
  assert.equal(await waitFor(() => !fs.existsSync(FLAG)), true);
});

test("写盘失败期间反复翻转状态也只保留一条重试链", async (t) => {
  const m = await fresh();
  fs.writeFileSync(FLAG, String(process.pid));
  let fail = true, reads = 0;
  const read = fs.readFileSync, rename = fs.renameSync, rm = fs.rmSync;
  t.mock.method(fs, "readFileSync", (f, ...a) => { if (f === FLAG) reads++; return read(f, ...a); });
  t.mock.method(fs, "renameSync", (a, b) => {
    if (fail && b === FLAG) throw Object.assign(new Error("synthetic write failure"), { code: "EIO" });
    return rename(a, b);
  });
  t.mock.method(fs, "rmSync", (p, ...a) => {
    if (fail && p === FLAG) throw Object.assign(new Error("synthetic remove failure"), { code: "EIO" });
    return rm(p, ...a);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  m.runFlag(true); m.runFlag(false); m.runFlag(true); m.runFlag(false);
  const before = reads;
  fail = false;
  t.mock.timers.tick(5000);
  assert.equal(reads - before, 1, "恢复后只能有最后一条重试链访问标记");
  assert.equal(fs.existsSync(FLAG), false);
});

test("关掉时只删自己的：另一个活网关的标记不碰", async () => {
  const m = await fresh();
  const child = sleeper();
  try {
    await once(child, "spawn");
    m.runFlag(true);
    assert.equal(await waitFor(() => flagPid() === String(process.pid)), true);
    fs.writeFileSync(FLAG, String(child.pid));   // 交接间隙：另一个还活着的网关写的
    m.runFlag(false);
    assert.equal(flagPid(), String(child.pid), "别人的标记不能删");
  } finally {
    child.kill();
    await once(child, "exit");
    fs.rmSync(FLAG, { force: true });
  }
});

test("run-active TOCTOU：删除者读完旧 PID 后，另一网关的新写入不会被顺手删掉", async () => {
  const home = fs.mkdtempSync(path.join(process.env.CCAPP_TMP, "runflag-race-"));
  const flag = path.join(home, ".run-active"), ready = path.join(home, "ready"), attempted = path.join(home, "attempted"), release = path.join(home, "release");
  const moduleUrl = new URL("../gw/runs.mjs", import.meta.url).href;
  const env = { ...process.env, CCAPP_HOME: home, HOME: home, CCAPP_LOG: path.join(home, "gateway.log") };
  const common = `import fs from 'node:fs'; const m = await import(${JSON.stringify(moduleUrl)});`;
  const dropper = spawn(process.execPath, ["--input-type=module", "-e", common + `
    m.runFlag(true);
    fs.writeFileSync(${JSON.stringify(flag)}, '0');
    const rm = fs.rmSync;
    fs.rmSync = (p, ...args) => {
      if (p === ${JSON.stringify(flag)}) {
        fs.writeFileSync(${JSON.stringify(ready)}, '');
        const until = Date.now() + 10000;
        while (!fs.existsSync(${JSON.stringify(release)})) {
          if (Date.now() > until) throw new Error('timed out waiting to delete');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      return rm(p, ...args);
    };
    m.runFlag(false);
  `], { env, stdio: ["ignore", "ignore", "pipe"] });
  let aErr = "", bErr = "", writer;
  dropper.stderr.on("data", (d) => { aErr += d; });
  const aExit = new Promise((r) => dropper.once("exit", r));
  try {
    assert.equal(await waitFor(() => fs.existsSync(ready)), true, "删除者没到读完后准备 unlink 的窗口：" + aErr);
    writer = spawn(process.execPath, ["--input-type=module", "-e", common + `
      m.runFlag(true);
      fs.writeFileSync(${JSON.stringify(attempted)}, '');
      const until = Date.now() + 5000;
      while (true) {
        let owner = ''; try { owner = fs.readFileSync(${JSON.stringify(flag)}, 'utf8').trim(); } catch {}
        if (owner === String(process.pid)) break;
        if (Date.now() > until) throw new Error('writer did not commit');
        await new Promise((r) => setTimeout(r, 25));
      }
    `], { env, stdio: ["ignore", "ignore", "pipe"] });
    writer.stderr.on("data", (d) => { bErr += d; });
    const bExit = new Promise((r) => writer.once("exit", r));
    assert.equal(await waitFor(() => fs.existsSync(attempted)), true, "写者未完成首次尝试：" + bErr);
    fs.writeFileSync(release, "");
    assert.equal(await aExit, 0, aErr);
    assert.equal(await bExit, 0, bErr);
    assert.equal(fs.readFileSync(flag, "utf8").trim(), String(writer.pid), "旧删除者把后来写入的活跃标记删掉了");
  } finally {
    try { fs.writeFileSync(release, ""); } catch {}
    try { dropper.kill("SIGKILL"); } catch {} try { writer?.kill("SIGKILL"); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
  }
});
