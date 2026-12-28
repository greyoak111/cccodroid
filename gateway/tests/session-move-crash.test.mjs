// M-04：跨项目移动在 abrupt exit 后必须可恢复；身份不符时不得为了重试而删除目标。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CFG } from "../gw/config.mjs";
import { projectSlug } from "../gw/projects.mjs";

const DRIVER = fileURLToPath(new URL("./fixtures/session-move-crash.mjs", import.meta.url));
function fixture(withSide = false) {
  const home = fs.mkdtempSync(path.join(CFG.workspace, "move-crash-")), ws = path.join(home, "workspace");
  fs.mkdirSync(path.join(home, "usr", "bin"), { recursive: true });
  const cwdA = path.join(ws, "a"); fs.mkdirSync(cwdA, { recursive: true });
  const realA = fs.realpathSync(cwdA), realWs = fs.realpathSync(ws), sid = crypto.randomUUID();
  const sourceProject = projectSlug(realA), targetProject = projectSlug(realWs);
  const srcDir = path.join(home, ".claude", "projects", sourceProject), dstDir = path.join(home, ".claude", "projects", targetProject);
  fs.mkdirSync(srcDir, { recursive: true });
  const src = path.join(srcDir, sid + ".jsonl"), dst = path.join(dstDir, sid + ".jsonl");
  const lines = [];
  for (let i = 0; i < 40; i++) lines.push(JSON.stringify({ type: i % 2 ? "assistant" : "user", sessionId: sid,
    uuid: crypto.randomUUID(), parentUuid: null, cwd: realA, message: { role: i % 2 ? "assistant" : "user", content: "SYNTHETIC_MOVE_MARKER " + i + " " + "x".repeat(50) } }));
  fs.writeFileSync(src, lines.join("\n") + "\n");
  if (withSide) { fs.mkdirSync(path.join(srcDir, sid)); fs.writeFileSync(path.join(srcDir, sid, "agent.jsonl"), "synthetic attachment\n"); }
  return { home, ws: realWs, sid, sourceProject, targetProject, srcDir, dstDir, src, dst, before: fs.readFileSync(src, "utf8") };
}
function drive(f, phase) {
  return spawnSync(process.execPath, [DRIVER, f.home, phase, f.sid, f.src, f.dst], { encoding: "utf8", timeout: 30000 });
}
function crash(f, phase) {
  const r = drive(f, phase);
  assert.equal(r.status, 97, `${phase}: ${r.stderr || r.stdout}`);
}
function retry(f) {
  const r = drive(f, "retry");
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}
function assertRecovered(f) {
  assert.equal(fs.existsSync(f.src), false);
  assert.equal(fs.existsSync(f.dst), true);
  const text = fs.readFileSync(f.dst, "utf8");
  assert.ok(text.includes("SYNTHETIC_MOVE_MARKER"));
  assert.ok(text.includes(JSON.stringify(f.ws)));
  assert.deepEqual(fs.readdirSync(f.dstDir).filter((n) => n.includes(".mv-")), []);
}

test("M-04：临时改写、发布、删源前后崩溃均可在新进程重试并收敛为一份", () => {
  for (const phase of ["rewrite", "beforePublish", "afterPublish", "beforeSourceDelete", "afterSourceDelete"]) {
    const f = fixture();
    try {
      crash(f, phase);
      if (phase === "rewrite") assert.equal(fs.existsSync(f.dst), false, "改写临时文件时最终记录尚未出现");
      if (phase === "beforePublish") {
        const st = fs.lstatSync(f.dst);
        assert.equal(st.size, 0); assert.equal(st.mode & 0o777, 0, "发布前只有登记过 inode 的占位文件");
      }
      if (["afterPublish", "beforeSourceDelete", "afterSourceDelete"].includes(phase)) {
        assert.ok(fs.readFileSync(f.dst, "utf8").includes("SYNTHETIC_MOVE_MARKER"), "最终记录只会完整出现");
      }
      const r = retry(f);
      assert.equal(r.ok, true, `${phase}: ${r.error || ""}`);
      assert.deepEqual(r.copies, [f.targetProject]);
      assertRecovered(f);
    } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
  }
});

test("M-04：附件换名后崩溃，重试按目录 inode 识别已搬状态", () => {
  const f = fixture(true);
  try {
    crash(f, "afterSide");
    assert.equal(fs.existsSync(path.join(f.srcDir, f.sid)), false);
    assert.equal(fs.readFileSync(path.join(f.dstDir, f.sid, "agent.jsonl"), "utf8"), "synthetic attachment\n");
    const r = retry(f);
    assert.equal(r.ok, true, r.error || "");
    assertRecovered(f);
    assert.equal(fs.readFileSync(path.join(f.dstDir, f.sid, "agent.jsonl"), "utf8"), "synthetic attachment\n");
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test("M-04：占位或完整目标被外部替换后 fail-closed，源与用户目标都保留", () => {
  for (const phase of ["beforePublish", "afterPublish"]) {
    const f = fixture();
    try {
      crash(f, phase);
      let replacement;
      if (phase === "beforePublish") {
        fs.rmSync(f.dst); replacement = "USER_DESTINATION_NOT_TRANSACTION\n"; fs.writeFileSync(f.dst, replacement);
      } else {
        const n = fs.statSync(f.dst).size; replacement = Buffer.alloc(n, 120); fs.writeFileSync(f.dst, replacement);
      }
      const r = retry(f);
      assert.equal(r.ok, false, `${phase} 不应把替换后的目标当成本事务文件`);
      assert.match(r.error, /为避免误删/);
      assert.equal(fs.readFileSync(f.src, "utf8"), f.before);
      if (Buffer.isBuffer(replacement)) assert.deepEqual(fs.readFileSync(f.dst), replacement);
      else assert.equal(fs.readFileSync(f.dst, "utf8"), replacement);
    } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
  }
});
