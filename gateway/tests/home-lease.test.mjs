import "../gw/config.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { acquireHomeLease } from "../gw/home-lease.mjs";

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
