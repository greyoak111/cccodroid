import "../gw/config.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { acquireHomeLease, lockCandidates } from "../gw/home-lease.mjs";

test("两个真实进程争用同一 HOME，强杀持锁进程后内核立即释放，普通子进程不续锁", {timeout:12000}, async t => {
  const home = fs.mkdtempSync(path.join(process.env.CCAPP_TMP,"lease-"));
  const alias = home + "-alias";
  fs.symlinkSync(home,alias);
  t.after(() => { fs.unlinkSync(alias); fs.rmSync(home,{recursive:true,force:true}); });
  const code = `
    import { acquireHomeLease } from "${new URL("../gw/home-lease.mjs",import.meta.url)}";
    import {spawn} from "node:child_process";
    try {
      acquireHomeLease(process.argv[1]);
      const c = spawn(process.execPath,["-e","setTimeout(()=>{},9000)"],{stdio:"ignore"});
      console.log(c.pid);
      setInterval(()=>{},1000);
    } catch(e) { console.log(e.code+":"+e.status); process.exitCode=7; }`;
  const launch = dir => spawn(process.execPath,["--input-type=module","-e",code,dir],{stdio:["ignore","pipe","inherit"]});
  const a = launch(home);
  t.after(() => a.kill("SIGKILL"));
  const child = Number((await once(a.stdout,"data"))[0]);
  assert.ok(child>0);
  t.after(() => { try { process.kill(child,"SIGKILL"); } catch { /* 已结束 */ } });
  const b = launch(alias);
  t.after(() => b.kill("SIGKILL"));
  const exit = once(b,"exit");
  assert.equal(String((await once(b.stdout,"data"))[0]).trim(), "HOME_LOCK_BUSY:"+(process.platform==="darwin"?75:1));
  assert.equal((await exit)[0],7);
  const killed = once(a,"exit");
  a.kill("SIGKILL");
  await killed;
  process.kill(child,0);
  const recovery = acquireHomeLease(home);
  recovery.release(); recovery.release();
  const file = path.join(home,".cccodroid-gateway.lock");
  assert.ok(fs.statSync(file).isFile());
  fs.unlinkSync(file); fs.symlinkSync("target",file);
  assert.throws(() => acquireHomeLease(home));
});

test("锁工具候选回退：首候选缺失时顺延下一固定候选；一旦报忙立即阻断不得借下一候选绕过", t => {
  const home = fs.mkdtempSync(path.join(process.env.CCAPP_TMP, "lease-fallback-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const realCandidate = process.platform === "darwin"
    ? { tool: "/usr/bin/lockf", args: ["-s", "-t", "0", "3"], env: {}, busy: 75 }
    : { tool: fs.existsSync("/system/bin/flock") ? "/system/bin/flock" : fs.existsSync("/usr/bin/flock") ? "/usr/bin/flock" : "/bin/flock", args: ["-n", "3"], env: {}, busy: 1 };
  const missing = { tool: path.join(home, "missing-lock-tool"), args: ["-n", "3"], env: {}, busy: 1 };
  const fakePass = { tool: process.execPath, args: ["-e", "process.exit(0)"], env: {}, busy: 1 };
  const busyFirst = { tool: process.execPath, args: ["-e", "process.exit(75)"], env: {}, busy: 75 };

  const lease = acquireHomeLease(home, { candidates: [missing, realCandidate] });
  try {
    assert.throws(
      () => acquireHomeLease(home, { candidates: [busyFirst, fakePass] }),
      (err) => err?.code === "HOME_LOCK_BUSY" && err?.status === 75,
    );
  } finally {
    lease.release();
  }
});

test("loader 私有 flock 保留 linker 所需环境，系统工具和非加载器变量隔离", () => {
  const loader = {
    CCAPP_EXEC: "loader", CCAPP_PREFIX: "/private/usr", PREFIX: "/private/usr", CCAPP_EXEC_DEBUG: "0",
    LD_LIBRARY_PATH: "/private/lib", LD_PRELOAD: "/private/shim.so", CCAPP_LD: "/private/ld",
    CCAPP_BIONIC_PRELOAD: "/private/preload.so", CCAPP_GLIBC_LIB: "/private/glibc",
    TERMUX_APP__DATA_DIR: "/data/user/0/app", TERMUX_APP__LEGACY_DATA_DIR: "/data/data/app",
    TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE: "always", ANDROID_ROOT: "/system", ANDROID_DATA: "/data",
  };
  const env = { ...loader, NODE_OPTIONS:"--inspect", ANTHROPIC_API_KEY:"secret", PATH:"/tmp" };
  const candidates = lockCandidates("android", env, "/private/gw/node");
  assert.deepEqual(candidates.map(c => c.tool), ["/system/bin/flock", "/usr/bin/flock", "/bin/flock",
    "/private/usr/bin/flock", "/private/gw/flock"]);
  for (const c of candidates) assert.deepEqual(c.env, c.tool.startsWith("/private/") ? loader : {});
  assert.deepEqual(lockCandidates("darwin", env)[0].env, {});
});
