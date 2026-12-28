import { CFG, PATHS } from "../gw/config.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { SETTINGS, publicSettings, updateSettings } from "../gw/settings-store.mjs";

function isolate(t) {
  const file = PATHS.settings, runtime = CFG.runtime;
  const root = fs.mkdtempSync(path.join(CFG.home, "settings-store-"));
  PATHS.settings = path.join(root, "settings.json");
  CFG.runtime = root;
  t.after(() => {
    PATHS.settings = file;
    CFG.runtime = runtime;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return path.join(root, ".gh-proxy");
}

test("批量提交在换名成功后才发布，保存失败还原代理标记及所有公开设置", (t) => {
  const flag = isolate(t);
  assert.equal(updateSettings({ model: "before", permissionMode: "default", ghProxy: false }), true);
  const before = publicSettings(), bytes = fs.readFileSync(PATHS.settings);
  const rename = fs.renameSync;
  let observed;
  t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst !== PATHS.settings) return rename(src, dst);
    observed = { settings: publicSettings(), flag: fs.existsSync(flag) };
    throw Object.assign(new Error("fixture EIO"), { code: "EIO" });
  });
  assert.equal(updateSettings({ model: "after", permissionMode: "plan", ghProxy: true }), false);
  assert.deepEqual(observed, { settings: before, flag: true });
  assert.deepEqual(publicSettings(), before);
  assert.deepEqual(fs.readFileSync(PATHS.settings), bytes);
  assert.equal(fs.existsSync(flag), false);
});

test("公开设置只接收已知补丁，调用者和读取快照不能改写嵌套设置", (t) => {
  isolate(t);
  assert.equal(updateSettings({ apiKey: "fixture-key" }), false);
  assert.equal(updateSettings({ guard: false }), false);
  assert.equal(fs.existsSync(PATHS.settings), false);
  const memGuard = { enabled: true, whitelist: ["org.example"] };
  assert.equal(updateSettings({ memGuard }), true);
  memGuard.whitelist.push("org.late");
  publicSettings().memGuard.whitelist.push("org.reader");
  assert.deepEqual(SETTINGS.memGuard.whitelist, ["org.example"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(PATHS.settings)).memGuard, SETTINGS.memGuard);
});

test("显式允许本次运行生效的命令在写盘失败时仍返回 false", (t) => {
  isolate(t);
  fs.mkdirSync(PATHS.settings);
  assert.equal(updateSettings({ autoCompactWindow: 321000 }, { keepOnFailure: true }), false);
  assert.equal(SETTINGS.autoCompactWindow, 321000);
  assert.equal(updateSettings({ autoCompactWindow: 456000 }), false);
  assert.equal(SETTINGS.autoCompactWindow, 321000);
});
