// 切全局权限模式（gw/queue.mjs setPermMode）：安全模式下回实际生效的模式、写盘失败如实回（0.6.9 审计 195-A.6）
import { CFG, PATHS } from "../gw/config.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const { setPermMode } = await import("../gw/queue.mjs");
const { SETTINGS } = await import("../gw/settings-store.mjs");
const SAFE = path.join(CFG.home, ".ccapp-safe-mode");
const prev = SETTINGS.permissionMode, prevPath = PATHS.settings;
after(() => { fs.rmSync(SAFE, { force: true }); PATHS.settings = prevPath; SETTINGS.permissionMode = prev; });

test("模式不认识 → false", () => assert.equal(setPermMode("nope"), false));

test("安全模式下切「全部放行」→ 回的是实际生效的 default，用户选的照存", () => {
  fs.writeFileSync(SAFE, "1");
  const r = setPermMode("bypassPermissions");
  assert.deepEqual(r, { mode: "default", saved: true, runModes: {} });
  assert.equal(SETTINGS.permissionMode, "bypassPermissions");
  fs.rmSync(SAFE, { force: true });
  assert.equal(setPermMode("bypassPermissions").mode, "bypassPermissions");
});

test("返回与 perm_mode 事件都带逐轮真实 runModes，受限轮次不被全局提权", async () => {
  const { RUNS } = await import("../gw/runs.mjs");
  const { onPublish } = await import("../gw/bus.mjs");
  const normal = { id: "perm-normal", permMode: "default", log: [], setMode(m) { this.permMode = m; return true; } };
  const restricted = { id: "perm-restricted", permMode: "default", sched: { taskId: "fixture" }, log: [], setMode(m) { this.permMode = m; return true; } };
  RUNS.set(normal.id, normal); RUNS.set(restricted.id, restricted);
  const events = [], off = onPublish((ev) => { if (ev.type === "perm_mode") events.push(ev); });
  try {
    const r = setPermMode("bypassPermissions");
    assert.deepEqual(r.runModes, { "perm-normal": "bypassPermissions", "perm-restricted": "default" });
    assert.equal(normal.permMode, "bypassPermissions");
    assert.equal(restricted.permMode, "default");
    assert.deepEqual(events.at(-1).runModes, r.runModes);
  } finally {
    off(); RUNS.delete(normal.id); RUNS.delete(restricted.id);
    setPermMode(prev);
  }
});

test("设置写不进去 → saved:false", () => {
  const dir = fs.mkdtempSync(path.join(CFG.home, "a0610-pm-"));
  fs.mkdirSync(path.join(dir, "s.json"));            // 目标是个目录：换名必失败
  PATHS.settings = path.join(dir, "s.json");
  assert.equal(setPermMode("default").saved, false);
  PATHS.settings = prevPath;
  fs.rmSync(dir, { recursive: true, force: true });
});
