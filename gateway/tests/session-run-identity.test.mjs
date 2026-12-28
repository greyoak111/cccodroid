// 同 SID 多副本：续聊、回退和特权授权的身份防线。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CFG, PATHS } from "../gw/config.mjs";
import { projectSlug } from "../gw/projects.mjs";
import { privSessionKey, sessionRunError } from "../gw/run.mjs";
import { rewindFiles } from "../gw/sessionops.mjs";

test("特权口令按会话与工作目录隔离", () => {
  const sid = crypto.randomUUID();
  const a = privSessionKey({ sessionId: sid, cwd: "/work/a", sessionProject: "project-a" });
  const b = privSessionKey({ sessionId: sid, cwd: "/work/b", sessionProject: "project-b" });
  assert.notEqual(a, b);
  assert.equal(privSessionKey({ sessionId: sid, cwd: "/work/a" }), a);
  assert.equal(privSessionKey({ cwd: "/work/a" }), "");
});

test("旧式尚未落盘的新会话保留工作区回退，显式副本仍必须存在", () => {
  const sid = crypto.randomUUID();
  assert.equal(sessionRunError({ sessionId: sid }), "");
  assert.equal(sessionRunError({ sessionId: sid, cwd: fs.realpathSync(CFG.workspace) }), "");
  assert.match(sessionRunError({ sessionId: sid, sessionProject: "-run-identity-new-missing" }), /副本已经不在/);
});

test("续聊与回退拒绝歧义、错放和已消失副本，精确正常副本可操作", async () => {
  const sid = crypto.randomUUID(), cwd = fs.realpathSync(CFG.workspace);
  const wrongCwd = fs.mkdtempSync(path.join(CFG.home, "run-identity-wrong-cwd-"));
  const goodProject = projectSlug(cwd), badProject = "-run-identity-misplaced", missingProject = "-run-identity-missing";
  const goodDir = path.join(PATHS.projects, goodProject), badDir = path.join(PATHS.projects, badProject);
  const event = JSON.stringify({ type: "user", sessionId: sid, uuid: crypto.randomUUID(), parentUuid: null, cwd,
    message: { role: "user", content: "synthetic identity fixture" } }) + "\n";
  try {
    fs.mkdirSync(goodDir, { recursive: true }); fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(goodDir, sid + ".jsonl"), event);
    fs.writeFileSync(path.join(badDir, sid + ".jsonl"), event);

    assert.match(sessionRunError({ sessionId: sid }), /多份记录/);
    assert.match(sessionRunError({ sessionId: sid, cwd }), /多份记录/, "自带 cwd 也不能绕过多副本歧义");
    assert.equal(sessionRunError({ sessionId: sid, sessionProject: goodProject }), "");
    assert.equal(sessionRunError({ sessionId: sid, sessionProject: goodProject, cwd }), "");
    assert.match(sessionRunError({ sessionId: sid, sessionProject: goodProject, cwd: wrongCwd }), /不在它工作目录对应的存储位置/, "显式 cwd 不得把选中副本换成另一项目续聊");
    assert.match(sessionRunError({ sessionId: sid, sessionProject: badProject }), /不在它工作目录对应的存储位置/);
    assert.match(sessionRunError({ sessionId: sid, sessionProject: badProject, cwd }), /不在它工作目录对应的存储位置/);
    assert.match(sessionRunError({ sessionId: sid, sessionProject: missingProject }), /副本已经不在/);
    assert.match(sessionRunError({ sessionId: sid, sessionProject: missingProject, cwd }), /副本已经不在/);

    const ambiguous = await rewindFiles(sid, crypto.randomUUID(), true);
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.error, /多份记录/);
    const misplaced = await rewindFiles(sid, crypto.randomUUID(), true, badProject);
    assert.equal(misplaced.ok, false);
    assert.match(misplaced.error, /只能查看或导出/);
  } finally {
    fs.rmSync(path.join(goodDir, sid + ".jsonl"), { force: true });
    fs.rmSync(path.join(goodDir, sid), { recursive: true, force: true });
    fs.rmSync(badDir, { recursive: true, force: true });
    fs.rmSync(wrongCwd, { recursive: true, force: true });
  }
});
