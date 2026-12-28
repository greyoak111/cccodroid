import "../gw/config.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import * as ports from "../gw/runtime-ports.mjs";
import { sealRuntimePorts, bindRuntimePorts } from "../gw/runtime-ports.mjs";
test("运行端口未全绑定不可启动，不接受未知、重复或封口后替换", async () => {
  assert.throws(sealRuntimePorts, /unbound/);
  for (const name of ["isRuntimeBusy", "readPublicFrame", "dispatchReserved", "retireIdle",
    "guardScheduledStart", "recoverScheduledHandoffs", "settleScheduledRun", "onSessionRemoved"]) {
    assert.throws(() => ports[name]({}), { message: "runtime port unbound: " + name });
  }
  assert.throws(() => bindRuntimePorts({extra(){}}));
  await import("../gw/index.mjs");
  sealRuntimePorts();
  assert.throws(() => bindRuntimePorts({dispatchReserved(){}}));
});

test("生产模式仅导入装配图不写盘、不启动进程和巡检，坏状态只读留待监听后处置", async t => {
  const fs = await import("node:fs"), path = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const home = fs.mkdtempSync(path.join(process.env.CCAPP_TMP, "cold-import-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const file of ["ccapp-settings.json", "ccapp-providers.json", "ccapp-sched.json", "ccapp-run-mark.json"])
    fs.writeFileSync(path.join(home, file), "{");
  const code = `
    import fs from "node:fs";
    import child from "node:child_process";
    import net from "node:net";
    import {syncBuiltinESMExports} from "node:module";
    const attempts = [];
    function guard(object, names) {
      for (const name of names) object[name] = () => {
        attempts.push(new Error(name).stack);
        throw new Error("import effect " + name);
      };
    }
    guard(child, ["spawn","spawnSync","exec","execSync","execFile","execFileSync","fork"]);
    guard(globalThis, ["setTimeout","setInterval","setImmediate"]);
    guard(net.Server.prototype, ["listen"]);
    const writes = ["writeFile","appendFile","rename","unlink","mkdir","rm","rmdir","truncate","chmod","copyFile"];
    guard(fs, [...writes, ...writes.map(k => k+"Sync"), "createWriteStream","writeSync"]);
    guard(fs.promises, writes);
    syncBuiltinESMExports();
    await import("${new URL("../gw/index.mjs", import.meta.url)}");
    if (attempts.length) throw new Error(attempts.join("\\n"));
  `;
  const env = { ...process.env, HOME: home, CCAPP_HOME: home, CCAPP_WORKSPACE: path.join(home, "workspace"), CCAPP_PREFIX: "" };
  delete env.CCAPP_TEST;
  delete env.NODE_TEST_CONTEXT;
  const p = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding:"utf8", timeout:15000 });
  assert.equal(p.status, 0, p.stderr);
  assert.equal(fs.readdirSync(home).length, 4);
});
