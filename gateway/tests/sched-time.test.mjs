// 日历计算可以单独运行，不需要装配网关或加载调度账本。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanFrequency, cleanUntil, dayKey, localDate, monthKey, nextAt, nextScheduledAt, previewNext,
} from "../gw/sched-time.mjs";

test("秋季回拨时预览与生产均跳过第二次 02:30，原 nextAt 仍可搜索重复分钟", (t) => {
  const previous = process.env.TZ;
  t.after(() => { if (previous == null) delete process.env.TZ; else process.env.TZ = previous; });
  process.env.TZ = "Europe/Berlin";
  const task = { on: true, freq: { kind: "cron", cron: "30 2 * * *" } };
  const first = Date.UTC(2027, 9, 31, 0, 30), repeated = Date.UTC(2027, 9, 31, 1, 30);
  const tomorrow = Date.UTC(2027, 10, 1, 1, 30);
  assert.deepEqual(previewNext(task, first - 1), [first, tomorrow]);
  assert.equal(nextAt(task, first), repeated);
  assert.equal(nextScheduledAt(task, first), tomorrow);
});

test("闰日按本地日历补齐月末，局部修改沿用时分并保留旧记录", () => {
  const old = Object.freeze({ kind: "monthly", time: "09:35", day: 2 });
  const freq = cleanFrequency({ kind: "monthly", day: 31 }, old);
  assert.deepEqual(freq, { kind: "monthly", time: "09:35", day: 31 });
  const next = nextScheduledAt({ on: true, freq }, new Date(2028, 1, 1).getTime());
  assert.equal(next, new Date(2028, 1, 29, 9, 35).getTime());
  assert.equal(monthKey(next), "2028-02");
  assert.equal(dayKey(next), "2028-02-29");
  assert.equal(localDate("2027-02-29"), null);
  assert.throws(() => cleanUntil({ kind: "date", date: "2027-02-29" }), /到期日/);
});

test("排程尊重上次触发时刻和暂停期限，关闭时不排程，预览仍显示未来两次", () => {
  const from = new Date(2028, 0, 2).getTime();
  const at = (day) => new Date(2028, 0, day, 9).getTime();
  const task = Object.freeze({ on: true, freq: { kind: "daily", time: "09:00" }, lastFiredAt: at(3), pausedUntil: at(5) });
  assert.equal(nextScheduledAt(task, from), at(6));
  assert.equal(nextScheduledAt({ ...task, pausedUntil: 0 }, from), at(4));
  const off = { ...task, on: false };
  assert.equal(nextScheduledAt(off, from), null);
  assert.deepEqual(previewNext(off, from), [at(2), at(3)]);
});
