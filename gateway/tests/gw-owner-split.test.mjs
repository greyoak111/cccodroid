// 拆分前后的导出必须共享锁与状态。不同入口排队，前一任务失败也不能阻塞下一任务。
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as components from "../gw/components.mjs";
import { compFsExclusive } from "../gw/component-fs.mjs";
import { withExtLock } from "../gw/extension-ops.mjs";
import * as index from "../gw/session-index.mjs";
import * as sessions from "../gw/sessions.mjs";
import * as projects from "../gw/projects.mjs";
import * as store from "../gw/project-store.mjs";

async function assertSerial(first, second) {
  const steps = [];
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  const job = first(async () => {
    steps.push("start");
    await ready;
    steps.push("fail");
    throw new Error("expected failure");
  });
  const queued = second(() => { steps.push("next"); return 17; });
  await new Promise((resolve) => setImmediate(resolve));
  const beforeRelease = [...steps];
  release();
  await assert.rejects(job, /expected failure/);
  assert.equal(await queued, 17);
  assert.deepEqual(beforeRelease, ["start"]);
  assert.deepEqual(steps, ["start", "fail", "next"]);
}

test("组件旧入口与文件操作模块共用串行链，失败后继续排队", async () => {
  await assertSerial(components.compFsExclusive, compFsExclusive);
});

test("扩展修改锁串行执行，前一个命令失败不影响后续写入", async () => {
  await assertSerial(withExtLock, withExtLock);
});

test("会话与项目旧入口保留同一份索引，撤销标题更新不遗留内存记录", () => {
  assert.equal(sessions.NAMES, index.NAMES);
  assert.equal(sessions.PINS, index.PINS);
  assert.equal(sessions.PEEK_CACHE, index.PEEK_CACHE);
  assert.equal(projects.PROJECTS, store.PROJECTS);
  const id = randomUUID();
  const rev = sessions.NAMES_REV;
  assert.ok(index.updateSessionName(id, "标题"));
  try {
    assert.equal(sessions.NAMES[id], "标题");
    assert.equal(sessions.NAMES_REV, rev + 1);
    assert.equal(index.NAMES_REV, rev + 1);
  } finally { assert.ok(index.updateSessionName(id, undefined)); }
  assert.equal(Object.hasOwn(sessions.NAMES, id), false);
  assert.equal(sessions.NAMES_REV, rev + 2);
});
