import "../gw/config.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { sealRuntimePorts, bindRuntimePorts, dispatchReserved } from "../gw/runtime-ports.mjs";
test("运行端口未全绑定不可启动，不接受未知、重复或封口后替换", async () => {
  assert.throws(sealRuntimePorts, /unbound/);
  assert.throws(() => dispatchReserved({}));
  assert.throws(() => bindRuntimePorts({extra(){}}));
  await import("../gw/index.mjs");
  sealRuntimePorts();
  assert.throws(() => bindRuntimePorts({dispatchReserved(){}}));
});
