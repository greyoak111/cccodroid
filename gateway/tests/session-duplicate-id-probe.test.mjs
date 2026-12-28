// 回归：同 SID 跨项目时，正文操作必须按 SID + 存储项目目录精确定位。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CFG, PATHS } from "../gw/config.mjs";
import { findSessionCopies, findSessionFile, listSessions, NAMES, saveNames } from "../gw/sessions.mjs";
import * as ops from "../gw/sessionops.mjs";
import { moveSession, projectSlug } from "../gw/projects.mjs";
import { setSessModel, sessModel, clearSessModel, forgetSessModel, flushSessModel } from "../gw/sessmodel.mjs";

test("同 SID 双副本：ID-only 拒绝，精确删消息、撤销、分叉和导出只碰目标副本", async () => {
  const sid = crypto.randomUUID(), projects = ["-identity-audit-a", "-identity-audit-b"];
  const files = [], texts = ["QUESTION_FROM_PROJECT_A", "QUESTION_FROM_PROJECT_B"];
  const exportFiles = [], forked = [];
  try {
    for (let i = 0; i < 2; i++) {
      const dir = path.join(PATHS.projects, projects[i]);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, sid + ".jsonl"); files.push(file);
      fs.writeFileSync(file, JSON.stringify({ type: "user", sessionId: sid, uuid: crypto.randomUUID(), parentUuid: null,
        cwd: i ? path.join(CFG.workspace, "identity-b") : CFG.workspace, message: { role: "user", content: texts[i] } }) + "\n");
    }
    NAMES[sid] = "same visible title"; saveNames();
    const rows = listSessions(500).filter((s) => s.id === sid);
    assert.equal(rows.length, 2);
    assert.deepEqual(new Set(rows.map((r) => r.project)), new Set(projects));
    assert.equal(findSessionCopies(sid).length, 2);

    setSessModel(sid, { model: "must-not-write-shared" }, null);
    assert.equal(sessModel(sid), null, "多副本无 project 不写也不读共享旧键");
    setSessModel(sid, { model: "model-a", effort: "low" }, null, projects[0]);
    setSessModel(sid, { model: "model-b", effort: "high" }, null, projects[1]);
    assert.equal(sessModel(sid, projects[0]).model, "model-a");
    assert.equal(sessModel(sid, projects[1]).model, "model-b");
    assert.equal(sessModel(sid, projects[0]).effort, "low");
    assert.equal(sessModel(sid, projects[1]).effort, "high");

    const before = files.map((f) => fs.readFileSync(f, "utf8"));
    const ambiguous = ops.deleteMessage(sid, texts[1], 0, "user");
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.status, 409);
    assert.deepEqual(files.map((f) => fs.readFileSync(f, "utf8")), before, "ID-only 操作不得任选一份");

    const deleted = ops.deleteMessage(sid, texts[1], 0, "user", "", "", [], projects[1]);
    assert.equal(deleted.ok, true);
    assert.equal(fs.readFileSync(files[0], "utf8"), before[0], "另一份正文保持不变");
    assert.notEqual(fs.readFileSync(files[1], "utf8"), before[1]);
    const undoAmbiguous = ops.undoDelete(sid, deleted.undo);
    assert.equal(undoAmbiguous.ok, false);
    assert.equal(undoAmbiguous.status, 409);
    const undone = ops.undoDelete(sid, deleted.undo, projects[1]);
    assert.equal(undone.ok, true);
    assert.equal(fs.readFileSync(files[1], "utf8"), before[1], "精确撤销恢复原正文");

    const forkAmbiguous = ops.forkSession(sid, texts[1], 0);
    assert.equal(forkAmbiguous.ok, false);
    assert.equal(forkAmbiguous.status, 409);
    const forkedResult = ops.forkSession(sid, texts[1], 0, { project: projects[1] });
    assert.equal(forkedResult.ok, true);
    assert.equal(forkedResult.project, projects[1]);
    const forkedFile = path.join(PATHS.projects, projects[1], forkedResult.id + ".jsonl");
    forked.push(forkedResult.id);
    assert.equal(fs.readFileSync(forkedFile, "utf8").includes(texts[1]), true);
    assert.equal(fs.readFileSync(forkedFile, "utf8").includes(texts[0]), false);

    await assert.rejects(() => ops.exportSessions([sid]), /多份记录/);
    const out = await ops.exportSessions([{ id: sid, project: projects[0] }]); exportFiles.push(out.file);
    const entries = ops.zipRead(fs.readFileSync(out.file));
    const exported = entries.find((e) => e.name === `sessions/${sid}.jsonl`).data.toString();
    assert.equal(exported.includes(texts[0]), true);
    assert.equal(exported.includes(texts[1]), false);
    const manifest = JSON.parse(entries.find((e) => e.name === "manifest.json").data.toString());
    assert.equal(manifest.sessions.find((s) => s.id === sid).project, projects[0]);
  } finally {
    for (const p of projects) fs.rmSync(path.join(PATHS.projects, p), { recursive: true, force: true });
    for (const f of exportFiles) fs.rmSync(f, { force: true });
    delete NAMES[sid];
    for (const id of forked) delete NAMES[id];
    saveNames();
    forgetSessModel(sid); flushSessModel();
  }
});

test("移动同 SID 副本：歧义或目标占用都在任何改写前拒绝，精确移动不覆盖", () => {
  const sid = crypto.randomUUID(), sourceProject = "-a-duplicate-move";
  const targetProject = projectSlug(fs.realpathSync(CFG.workspace));
  const sourceDir = path.join(PATHS.projects, sourceProject), targetDir = path.join(PATHS.projects, targetProject);
  const source = path.join(sourceDir, sid + ".jsonl"), target = path.join(targetDir, sid + ".jsonl");
  try {
    fs.mkdirSync(sourceDir, { recursive: true }); fs.mkdirSync(targetDir, { recursive: true });
    const event = (text) => JSON.stringify({ type: "user", sessionId: sid, uuid: crypto.randomUUID(), parentUuid: null,
      cwd: CFG.workspace, message: { role: "user", content: text } }) + "\n";
    fs.writeFileSync(source, event("SOURCE_COPY")); fs.writeFileSync(target, event("TARGET_ORIGINAL"));
    const sourceBefore = fs.readFileSync(source, "utf8"), targetBefore = fs.readFileSync(target, "utf8");

    assert.throws(() => moveSession(sid, null), /多份记录/);
    assert.throws(() => moveSession(sid, null, sourceProject), /目标项目已有同号会话或附件/);
    assert.equal(fs.readFileSync(source, "utf8"), sourceBefore);
    assert.equal(fs.readFileSync(target, "utf8"), targetBefore);

    fs.rmSync(target);
    const moved = moveSession(sid, null, sourceProject);
    assert.equal(moved.ok, true);
    assert.equal(moved.project, targetProject);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(target, "utf8"), sourceBefore);
    assert.equal(findSessionFile(sid, undefined, targetProject).file, target);
  } finally {
    fs.rmSync(sourceDir, { recursive: true, force: true });
    fs.rmSync(target, { force: true });
    fs.rmSync(path.join(targetDir, sid), { recursive: true, force: true });
  }
});

test("旧式无 project 的模型 reset 清掉单副本复合键，多副本仍绝不互清", () => {
  const sid = crypto.randomUUID(), projects = ["-legacy-reset-a", "-legacy-reset-b"];
  try {
    for (const p of projects) fs.mkdirSync(path.join(PATHS.projects, p), { recursive: true });
    const event = (text) => JSON.stringify({ type: "user", sessionId: sid, uuid: crypto.randomUUID(), parentUuid: null,
      cwd: CFG.workspace, message: { role: "user", content: text } }) + "\n";
    fs.writeFileSync(path.join(PATHS.projects, projects[0], sid + ".jsonl"), event("A"));
    setSessModel(sid, { model: "single-project-model" }, null, projects[0]);
    assert.equal(sessModel(sid, projects[0]).model, "single-project-model");
    clearSessModel(sid, "");
    assert.equal(sessModel(sid, projects[0]), null, "旧客户端 reset 后新客户端不得再读到复合键钉选");

    setSessModel(sid, { model: "model-a" }, null, projects[0]);
    fs.writeFileSync(path.join(PATHS.projects, projects[1], sid + ".jsonl"), event("B"));
    setSessModel(sid, { model: "model-b" }, null, projects[1]);
    clearSessModel(sid, "");
    assert.equal(sessModel(sid, projects[0]).model, "model-a");
    assert.equal(sessModel(sid, projects[1]).model, "model-b");
  } finally {
    for (const p of projects) fs.rmSync(path.join(PATHS.projects, p), { recursive: true, force: true });
    forgetSessModel(sid); flushSessModel();
  }
});
