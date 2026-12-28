// M-02：目标与任务实时事件属于 SID + 存储项目目录，缓存也不能让同号副本互相抑制。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CFG, PATHS } from "../gw/config.mjs";
import { goalCheck, goalCheckAsync, tasksCheck, forgetTasksSeen } from "../gw/goal.mjs";
import { onPublish } from "../gw/bus.mjs";

test("同 SID 双副本：goal/tasks 精确定位并携带 sessionProject，_seen 按复合键隔离", async () => {
  const sid = crypto.randomUUID(), token = crypto.randomBytes(4).toString("hex");
  const projects = ["goal-a-" + token, "goal-b-" + token];
  const taskDir = path.join(CFG.home, ".claude", "tasks", sid);
  const events = [];
  const off = onPublish((ev) => { if (ev.sessionId === sid && (ev.type === "goal" || ev.type === "tasks")) events.push(ev); });
  try {
    for (let i = 0; i < projects.length; i++) {
      const dir = path.join(PATHS.projects, projects[i]);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, sid + ".jsonl"), JSON.stringify({
        type: "attachment", timestamp: "2026-12-13T01:00:00Z",
        attachment: { type: "goal_status", met: false, sentinel: true, condition: "GOAL_FROM_" + projects[i] },
      }) + "\n");
    }
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "1.json"), JSON.stringify({ id: "1", subject: "synthetic shared SID task", status: "pending" }));

    goalCheck(sid, projects[0]);
    await goalCheckAsync(sid, projects[1]);
    await goalCheckAsync(sid, projects[0]); // 同副本同状态不重复推，但不能挡住另一个副本
    const goals = events.filter((ev) => ev.type === "goal");
    assert.equal(goals.length, 2);
    assert.deepEqual(goals.map((ev) => ev.sessionProject), projects);
    assert.deepEqual(goals.map((ev) => ev.goal.condition), projects.map((p) => "GOAL_FROM_" + p));

    tasksCheck(sid, projects[0]);
    tasksCheck(sid, projects[1]); // 清单内容相同也必须分别送达两个视图
    const tasks = events.filter((ev) => ev.type === "tasks");
    assert.equal(tasks.length, 2);
    assert.deepEqual(tasks.map((ev) => ev.sessionProject), projects);
    assert.equal(tasks[0].tasks[0].subject, "synthetic shared SID task");

    forgetTasksSeen(sid);
    tasksCheck(sid, projects[0]);
    assert.equal(events.filter((ev) => ev.type === "tasks").length, 3, "逻辑 SID 的回收清理会失效所有副本缓存");
    assert.ok(events.every((ev) => projects.includes(ev.sessionProject)));
  } finally {
    off();
    forgetTasksSeen(sid);
    for (const project of projects) fs.rmSync(path.join(PATHS.projects, project), { recursive: true, force: true });
    fs.rmSync(taskDir, { recursive: true, force: true });
  }
});
