// 同源报告 Sched CE1–CE8 修复回归。必须经 scripts/test.mjs 运行；fixture 会断网并使用一次性 HOME。
import { test } from "node:test";
import { fixture, NOW, DB, MARK } from "./queue-sched-fixture.mjs";

const helpers = `
  const makeTask = (id, over = {}) => {
    const t = { id, name: id, prompt: 'audit', freq: { kind: 'daily', time: '09:00' },
      on: true, nextAt: AT, busy: 'run', retry: 0, session: 'new', notify: 'none', ...over };
    S.DB.tasks.push(t); return t;
  };
  const start = (q) => {
    assert.ok(q && Q.QUEUE.includes(q));
    Q.QUEUE.splice(Q.QUEUE.indexOf(q), 1);
    const r = run(q.id, { sched: q.sched, denied: [], sessionId: null });
    RUNS.set(r.id, r); return r;
  };
  const finish = (r, result = { finalText: 'audit ok', costRaw: 0 }) => {
    for (const hook of Q.END_HOOKS) hook(r, result);
    RUNS.delete(r.id);
  };
  const fakeClock = () => {
    let now = NOW;
    const timers = [];
    Date.now = () => now;
    globalThis.setTimeout = (fn, delay, ...args) => {
      const timer = { fn, delay, args, cleared: false }; timers.push(timer); return timer;
    };
    globalThis.clearTimeout = (timer) => { if (timer) timer.cleared = true; };
    return {
      timers,
      set(nowValue) { now = nowValue; },
      async fireLast(at) { now = at; const timer = timers.at(-1); timer.fn(...timer.args); await defer(); },
    };
  };
`;

test("Sched-R1 回归：真实 POST 接受 collect() 的 ever/count 空日期并拒绝坏 date", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(`
    const base = { name: 'audit-r1', prompt: 'p', freq: { kind: 'daily', time: '09:00' } };
    const cases = {
      ever:  { kind: 'ever',  date: '', count: 10 },
      count: { kind: 'count', date: '', count: 10 },
      date:  { kind: 'date',  date: '2027-03-01', count: 10 },
    };
    for (const [kind, until] of Object.entries(cases)) {
      const out = await route(routeSched, 'POST', '/api/sched', { ...base, name: 'audit-r1-' + kind, until });
      assert.equal(out.ok, true);
      assert.equal(out.task.until.kind, kind);
      assert.equal(out.task.until.date, until.date || undefined);
    }
    for (const until of [{ kind: 'date', date: '', count: 10 }, { kind: 'date', count: 10 },
      { kind: 'date', date: '2099-02-31', count: 10 }]) {
      const out = await route(routeSched, 'POST', '/api/sched', { ...base, until }, 400);
      assert.match(out.error, /真实有效/);
    }
    for (const until of ['ever', 7, true]) {
      const out = await route(routeSched, 'POST', '/api/sched', { ...base, name: 'audit-r1-primitive-' + typeof until, until });
      assert.equal(out.ok, true, '原始非对象 until 不得触发 in 的 TypeError');
      assert.equal(out.task.until.kind, 'ever');
    }
  `);
});

test("Sched-CE1 回归：手动轮收尾不替旧到点 occurrence 推进或销账", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true;
    fillSlots();
    const task = makeTask('audit-ce1');
    const oldAt = task.nextAt;
    const r = start(await S.fire(task, { reason: 'manual' }));
    assert.equal(S.DB.pending.some((o) => o.taskId === task.id && o.at === oldAt), false);
    finish(r);
    assert.equal(task.nextAt, oldAt, '手动轮收尾不得刷新尚未交接的旧计划');
    assert.equal(S.runlog().some((x) => x.taskId === task.id && x.scheduledAt === oldAt && x.st === 'skip'), false);
    S.tick(); await defer();
    assert.ok(task.nextAt > NOW, '真正 tick 到旧期时才推进到下一期');
    assert.equal(scheduled(task.id).length, 1);
    assert.equal(scheduled(task.id)[0].sched.scheduledAt, oldAt);
  `);
});

test("Sched-CE2 回归：未来 once 手动轮及后续重试都保留原计划", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true;
    fillSlots();
    const clock = fakeClock();
    const future = Date.UTC(2099, 0, 1, 9, 0, 0);
    const task = makeTask('audit-ce2', {
      freq: { kind: 'once', date: '2099-01-01', time: '09:00' }, nextAt: future, retry: 2,
    });
    const first = await S.fire(task, { reason: 'manual' });
    assert.equal(first.sched.preserveOnce, true);
    finish(start(first), { failed: true, finalText: 'synthetic failure', costRaw: 0 });
    assert.equal(task.on, true); assert.equal(task.nextAt, future);
    for (let attempt = 1; attempt <= 2; attempt++) {
      const saved = S.DB.retries.find((r) => r.taskId === task.id);
      assert.ok(saved, '失败后应保留重试'); assert.equal(saved.attempt, attempt);
      assert.equal(saved.preserveOnce, true, '保留来源必须随每次重试持久化');
      assert.equal(saved.allowAutoOff, false, '保留轮不是自动关闭后的最后一轮');
      await clock.fireLast(saved.at);
      const q = scheduled(task.id)[0]; assert.ok(q, '重试应实际投递');
      assert.equal(q.sched.preserveOnce, true);
      finish(start(q), attempt === 2 ? { finalText: 'ok', costRaw: 0 } : { failed: true, finalText: 'still failing', costRaw: 0 });
      assert.equal(task.on, true); assert.equal(task.nextAt, future);
    }
    assert.equal(S.DB.retries.some((r) => r.taskId === task.id), false);
  `);
});

test("Sched-CE2 回归：到点/补跑 once 仍关闭，运行中改期不被旧轮误关", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true;
    fillSlots();
    const due = makeTask('audit-ce2-due', { freq: { kind: 'once', date: '2026-11-20', time: '09:00' }, nextAt: AT });
    finish(start(await S.fire(due, { reason: 'due' })));
    assert.equal(due.on, false); assert.equal(due.nextAt, null);
    const samePlan = makeTask('audit-ce2-same', { freq: { kind: 'once', date: '2026-11-20', time: '09:00' }, nextAt: AT });
    const sameRun = start(await S.fire(samePlan, { reason: 'due' }));
    await route(routeSched, 'PATCH', '/api/sched/' + samePlan.id, { freq: { kind: 'once', date: '2026-11-20', time: '09:00' } });
    finish(sameRun);
    assert.equal(samePlan.on, false, '保存相同日期/时间不是改期，到点 once 仍当场关闭');
    const catchup = makeTask('audit-ce2-catchup', { freq: { kind: 'once', date: '2026-11-20', time: '09:00' }, nextAt: null });
    finish(start(await S.fire(catchup, { reason: 'manual' })));
    assert.equal(catchup.on, false); assert.equal(catchup.nextAt, null);
    const edited = makeTask('audit-ce2-edit', {
      freq: { kind: 'once', date: '2099-01-01', time: '09:00' }, nextAt: Date.UTC(2099, 0, 1, 9, 0, 0),
    });
    const oldRun = start(await S.fire(edited, { reason: 'manual' }));
    await route(routeSched, 'PATCH', '/api/sched/' + edited.id, { freq: { kind: 'once', date: '2099-02-01', time: '10:00' } });
    assert.equal(edited.nextAt, Date.UTC(2099, 1, 1, 10, 0, 0));
    finish(oldRun);
    assert.equal(edited.on, true, '旧轮不得关闭运行中保存的新日期');
    assert.equal(edited.nextAt, Date.UTC(2099, 1, 1, 10, 0, 0));
  `);
});

test("Sched-R4 回归：once 在重试等待窗口改期，旧轮重试不得关掉新计划", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true;
    fillSlots();
    const clock = fakeClock();
    const oldFreq = { kind: 'once', date: '2026-11-20', time: '09:00' };
    const task = makeTask('audit-r4', { freq: oldFreq, nextAt: AT, retry: 1 });
    finish(start(await S.fire(task, { reason: 'due' })), { failed: true, finalText: 'synthetic failure', costRaw: 0 });
    assert.equal(task.on, false);
    const saved = S.DB.retries.find((r) => r.taskId === task.id);
    assert.ok(saved?.allowAutoOff);
    assert.deepEqual(saved.freq, oldFreq, '来源轮 freq 必须随重试持久化');
    assert.equal(saved.nextAt, AT, '来源轮 nextAt 必须随重试持久化');
    assert.deepEqual(get(DB).retries.find((r) => r.taskId === task.id).freq, oldFreq);
    const future = Date.UTC(2099, 0, 1, 9, 0, 0);
    await route(routeSched, 'PATCH', '/api/sched/' + task.id, { on: true, freq: { kind: 'once', date: '2099-01-01', time: '09:00' } });
    assert.equal(task.on, true); assert.equal(task.nextAt, future);
    assert.deepEqual(S.DB.retries.find((r) => r.taskId === task.id).freq, oldFreq, 'PATCH 不得改写来源轮快照');
    await clock.fireLast(saved.at);
    const q = scheduled(task.id)[0]; assert.ok(q);
    finish(start(q), { finalText: 'ok', costRaw: 0 });
    assert.equal(task.on, true, '旧轮的重试不得关掉刚保存的新 once 计划');
    assert.equal(task.nextAt, future);
  `);
});

test("Sched-R4 回归：恢复重试保留来源快照，恢复后改期仍不受旧收尾影响", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true;
    fillSlots();
    const clock = fakeClock();
    const oldFreq = { kind: 'once', date: '2026-11-20', time: '09:00' };
    const task = makeTask('audit-r4-restore', { freq: oldFreq, on: false, nextAt: null, retry: 1 });
    S.DB.retries = [{ taskId: task.id, at: NOW + 120000, attempt: 1, allowAutoOff: true, preserveOnce: false, freq: oldFreq, nextAt: AT }];
    S.restoreRetries();
    const saved = S.DB.retries.find((r) => r.taskId === task.id);
    assert.ok(saved?.allowAutoOff);
    assert.deepEqual(saved.freq, oldFreq, 'restoreRetries 不得丢掉来源 freq');
    assert.equal(saved.nextAt, AT, 'restoreRetries 不得丢掉来源 nextAt');
    const onDisk = get(DB).retries.find((r) => r.taskId === task.id);
    assert.deepEqual(onDisk.freq, oldFreq); assert.equal(onDisk.nextAt, AT);
    const future = Date.UTC(2099, 0, 1, 9, 0, 0);
    await route(routeSched, 'PATCH', '/api/sched/' + task.id, { on: true, freq: { kind: 'once', date: '2099-01-01', time: '09:00' } });
    await clock.fireLast(saved.at);
    const q = scheduled(task.id)[0]; assert.ok(q, '恢复后的重试应实际投递');
    finish(start(q), { finalText: 'ok', costRaw: 0 });
    assert.equal(task.on, true); assert.equal(task.nextAt, future);
  `);
});

test("Sched-R4 回归：已入队 retry 跨重启恢复后改期，放行收尾仍保留新计划", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true;
    fillSlots();
    const clock = fakeClock();
    const oldFreq = { kind: 'once', date: '2026-11-20', time: '09:00' };
    const task = makeTask('audit-r4-queued', { freq: oldFreq, nextAt: AT, retry: 1 });
    finish(start(await S.fire(task, { reason: 'due' })), { failed: true, finalText: 'synthetic failure', costRaw: 0 });
    const saved = S.DB.retries.find((r) => r.taskId === task.id);
    await clock.fireLast(saved.at);
    const q = scheduled(task.id)[0]; assert.ok(q, '重试已入队但尚未开跑');
    assert.deepEqual(q.sched.origin, { freq: oldFreq, nextAt: AT });
    const stored = get(MARK).queue.find((x) => x.id === q.id);
    assert.deepEqual(stored.sched.origin, { freq: oldFreq, nextAt: AT }, '来源快照必须随队列项落盘');
  `);
  f.boot(helpers + `
    const oldFreq = { kind: 'once', date: '2026-11-20', time: '09:00' };
    const future = Date.UTC(2099, 0, 1, 9, 0, 0);
    S.DB.allowLogin = true;
    Q.recoverRunMark(); fillSlots();
    const task = S.DB.tasks.find((x) => x.id === 'audit-r4-queued');
    const q = scheduled(task.id)[0]; assert.ok(q?.held, '重启后的 retry 应挂起等待放行');
    assert.deepEqual(q.sched.origin, { freq: oldFreq, nextAt: AT });
    await route(routeSched, 'PATCH', '/api/sched/' + task.id, { on: true, freq: { kind: 'once', date: '2099-01-01', time: '09:00' } });
    assert.equal(task.on, true); assert.equal(task.nextAt, future);
    await route(Q.routeQueue, 'POST', '/api/queue/promote', { id: q.id });
    assert.equal(q.held, false);
    assert.ok(Q.START_GUARDS.every((guard) => guard(q) !== false), '用户明确放行恢复项');
    finish(start(q), { finalText: 'ok', costRaw: 0 });
    assert.equal(task.on, true, '恢复 ctx 必须使用 q.sched.origin，而非改期后的 current');
    assert.equal(task.nextAt, future);
  `);
});

test("Sched-CE3 回归：live 同任务到点只记持久 skip，不投第二轮", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true;
    fillSlots();
    const task = makeTask('audit-ce3');
    const first = start(await S.fire(task, { reason: 'manual' }));
    assert.ok(S.running().some((x) => x.taskId === task.id));
    task.nextAt = AT;
    S.tick(); await defer();
    assert.ok(RUNS.has(first.id), '第一轮仍在运行');
    assert.equal(scheduled(task.id).length, 0);
    const skipped = S.runlog().find((x) => x.taskId === task.id && x.scheduledAt === AT);
    assert.equal(skipped?.st, 'skip'); assert.match(skipped?.msg || '', /仍在运行/);
    assert.equal(S.DB.pending.some((o) => o.taskId === task.id && o.at === AT), false);
    assert.ok(task.nextAt > NOW);
    const restoreRename = failingRename((name) => name === LOG);
    task.nextAt = NOW;
    S.tick(); await defer();
    restoreRename();
    const held = S.DB.pending.find((o) => o.taskId === task.id && o.at === NOW);
    assert.equal(held?.duplicate, true, 'skip 写盘失败也要保留重复项身份');
    assert.equal(scheduled(task.id).length, 0);
    finish(first);
    S.tick(); await defer();
    assert.equal(scheduled(task.id).length, 0, '旧轮结束后只能补记 skip，不能补投重复轮');
    assert.equal(S.DB.pending.some((o) => o === held), false);
    assert.equal(S.runlog().find((x) => x.taskId === task.id && x.scheduledAt === NOW)?.st, 'skip');
  `);
});

test("最终复核 C2：一次性任务上一轮未结束时到点，只收尾本次 skip，不补投第二轮", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true; fillSlots();
    const task = makeTask('audit-once-duplicate', { freq: { kind: 'once', date: '2026-11-20', time: '09:00' }, nextAt: AT });
    const first = start(await S.fire(task, { reason: 'manual' }));
    task.nextAt = AT;
    S.tick(); await defer();
    assert.ok(RUNS.has(first.id), '上一轮必须仍在运行');
    assert.equal(scheduled(task.id).length, 0, '本次 occurrence 不得再排队');
    assert.equal(S.DB.pending.some((o) => o.taskId === task.id), false, 'skip 后不得留下待补投收据');
    assert.equal(task.on, false, '一次性任务的唯一到点已跳过，任务应收尾关闭');
    assert.equal(task.nextAt, null);
    const skipped = S.runlog().filter((x) => x.taskId === task.id && x.scheduledAt === AT && x.st === 'skip');
    assert.equal(skipped.length, 1); assert.match(skipped[0].msg, /仍在运行/);
    finish(first);
    assert.equal(scheduled(task.id).length, 0, '旧轮完成后也不能补跑已经跳过的一次性 occurrence');
    assert.equal(S.runlog().filter((x) => x.taskId === task.id && x.st === 'ok').length, 1, '旧轮本身仍正常收尾');
  `);
});

test("Sched-CE4 回归：暂停一周直接切跳过时 skipAt 绑定重排后的 nextAt", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    const task = makeTask('audit-ce4', { nextAt: NOW + 3600000 });
    await route(routeSched, 'POST', '/api/sched/' + task.id + '/pause', { mode: '1w' });
    const oldNext = task.nextAt;
    await route(routeSched, 'POST', '/api/sched/' + task.id + '/pause', { mode: 'skip' });
    assert.equal(task.pausedUntil, 0);
    assert.equal(task.skipAt, task.nextAt);
    assert.ok(task.skipAt < oldNext);
  `);
});

test("Sched-CE5 回归：cron 绝对八年预算可跨到下一闰日", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(`
    const { nextAt } = await import(new URL('sched.mjs', gw));
    const task = { freq: { kind: 'cron', cron: '0 9 29 2 *' } };
    const sameDay = nextAt(task, Date.UTC(2024, 1, 29, 8, 0, 0));
    assert.equal(sameDay, Date.UTC(2024, 1, 29, 9, 0, 0), '前提：表达式本身有效');
    const nextLeap = nextAt(task, Date.UTC(2024, 1, 29, 10, 0, 0));
    assert.equal(nextLeap, Date.UTC(2028, 1, 29, 9, 0, 0));
  `);
});

test("Sched-CE5/DST 回归：纽约重复小时只排第一次，原始 nextAt 仍严格晚于 from", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(`
    process.env.TZ = 'America/New_York';
    const { nextAt } = await import(new URL('sched.mjs', gw));
    const first = Date.UTC(2026, 10, 1, 5, 30, 0);   // 第一次 01:30 EDT
    const second = Date.UTC(2026, 10, 1, 6, 30, 0);  // 第二次 01:30 EST
    assert.equal(new Date(first).getTimezoneOffset(), 240);
    assert.equal(new Date(second).getTimezoneOffset(), 300);
    const raw = { freq: { kind: 'cron', cron: '30 1 * * *' } };
    assert.equal(nextAt(raw, first), second, '#132 原始搜索仍能看到严格晚于 from 的第二次');
    const secondHour = Date.UTC(2026, 10, 1, 6, 0, 0);
    assert.equal(nextAt(raw, secondHour), second);
    const nextDay = Date.UTC(2026, 10, 2, 6, 30, 0);
    const fromFirst = { on: true, freq: raw.freq };
    S.refreshNext(fromFirst, first);
    assert.equal(fromFirst.nextAt, nextDay, '第一期收尾重排不得再把第二次排入生产计划');
    const fromSecond = { on: true, freq: raw.freq };
    S.refreshNext(fromSecond, secondHour);
    assert.equal(fromSecond.nextAt, nextDay, '回拨后的第二个小时内也不补排第二次');
    Date.now = () => first;
    const preview = await route(routeSched, 'POST', '/api/sched/preview', { freq: raw.freq });
    assert.deepEqual(preview.next.slice(0, 1), [nextDay], '预览与实际生产排程使用同一只跑第一次策略');
  `);
});

test("Sched-CE6 回归：once 自动关闭等待收尾重试时系统闹钟仍指向 retry.at", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true;
    fillSlots();
    const task = makeTask('audit-ce6', {
      freq: { kind: 'once', date: '2026-11-20', time: '09:00' }, nextAt: AT, retry: 1,
    });
    finish(start(await S.fire(task, { reason: 'due' })), { failed: true, finalText: 'synthetic failure', costRaw: 0 });
    assert.equal(task.on, false); assert.equal(task.nextAt, null);
    const retry = S.DB.retries.find((r) => r.taskId === task.id);
    assert.ok(retry?.allowAutoOff); assert.equal(retry.at, NOW + 120000);
    assert.equal(fs.readFileSync('ccapp-sched-next', 'utf8'), String(retry.at));
  `);
});

test("Sched-CE7 回归：恢复重试按绝对 at 分段，溢出与回拨都不提前投递", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true;
    fillSlots();
    const clock = fakeClock();
    const MAX = 0x7fffffff, target = NOW + MAX + 120000;
    const task = makeTask('audit-ce7', {
      freq: { kind: 'once', date: '2026-11-20', time: '09:00' }, on: false, nextAt: null,
    });
    S.DB.retries = [{ taskId: task.id, at: target, attempt: 1, allowAutoOff: true, preserveOnce: false }];
    S.restoreRetries();
    assert.equal(clock.timers.at(-1).delay, MAX, '单段不得超过 signed int32');
    await clock.fireLast(NOW + MAX);
    assert.equal(scheduled(task.id).length, 0);
    assert.equal(clock.timers.at(-1).delay, 120000);
    await clock.fireLast(NOW - 86400000);   // 段尾墙钟回拨：按绝对目标重新分段
    assert.equal(scheduled(task.id).length, 0);
    assert.equal(clock.timers.at(-1).delay, MAX);
    await clock.fireLast(target);
    assert.equal(scheduled(task.id).length, 1, '真正到点才投递');
    assert.equal(S.DB.retries.some((r) => r.taskId === task.id), false);
  `);
});

test("Sched-CE7 回归：时钟回拨后的启动重排不早于 lastFiredAt", async (t) => {
  const f = fixture(t, { sched: true });
  const lastFiredAt = NOW + 7 * 86400000;
  f.put('ccapp-sched.json', { tasks: [{ id: 'audit-ce7-start', name: 'rollback', prompt: 'audit', on: true,
    freq: { kind: 'daily', time: '09:00' }, nextAt: NOW + 86400000, lastFiredAt, busy: 'run', session: 'new', notify: 'none' }] });
  f.boot(`
    (await import(new URL('sched.mjs', gw))).refreshSchedule();
    const task = S.DB.tasks.find((t) => t.id === 'audit-ce7-start');
    assert.equal(task.nextAt, Date.UTC(2026, 10, 28, 9, 0, 0));
    assert.ok(task.nextAt > task.lastFiredAt);
  `);
});

test("Sched-CE8 回归：所有日期入口拒绝无效本地日历日，旧盘 until 不失效", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    const { nextAt } = await import(new URL('sched.mjs', gw));
    for (const date of ['2026-99-99', '2099-02-31', '2025-02-29']) {
      assert.throws(() => S.clean({ freq: { kind: 'once', date, time: '09:00' } }, {}), /日期/, date);
      assert.throws(() => S.clean({ freq: { kind: 'daily', date, time: '09:00' } }, {}), /日期/, date);
      assert.throws(() => S.clean({ freq: { kind: 'daily', time: '09:00' }, until: { kind: 'date', date } }, {}), /日期/, date);
      assert.equal(nextAt({ freq: { kind: 'once', date, time: '09:00' } }, NOW), null);
    }
    assert.equal(S.clean({ freq: { kind: 'once', date: '2028-02-29', time: '09:00' } }, {}).freq.date, '2028-02-29');
    const legacy = makeTask('audit-ce8-legacy', { until: { kind: 'date', date: '2026-99-99' } });
    assert.equal(await S.fire(legacy, { reason: 'manual' }), undefined);
    assert.equal(legacy.on, false, '旧盘非法 until 必须失败关闭，不能 NaN 永不过期');
    assert.match(S.runlog().find((r) => r.taskId === legacy.id)?.msg || '', /到期日无效/);
  `);
});

test("FZ-P1-3：损坏的 weekly.days 不让启动重排或 nextAt 抛错", async (t) => {
  const f = fixture(t, { sched: true });
  f.put(DB, { tasks: [{ id: 'audit-weekly-shape', name: 'weekly', prompt: 'p', on: true,
    freq: { kind: 'weekly', time: '09:00', days: 2 }, nextAt: NOW + 86400000 }], monthlySeeded: true });
  f.boot(`
    const { nextAt } = await import(new URL('sched.mjs', gw));
    (await import(new URL('sched.mjs', gw))).refreshSchedule();
    const damaged = S.DB.tasks.find((x) => x.id === 'audit-weekly-shape');
    assert.equal(damaged.nextAt, null, '启动重排应把非数组 days 安全排成 null');
    for (const days of [1, true, {}, '1']) {
      const task = { freq: { kind: 'weekly', time: '09:00', days } };
      assert.doesNotThrow(() => nextAt(task, NOW), typeof days);
      assert.equal(nextAt(task, NOW), null, '非数组 days 不得按字符串 includes 或默认值误跑');
    }
    assert.ok(Number.isFinite(nextAt({ freq: { kind: 'weekly', time: '09:00', days: [1] } }, NOW)));
  `);
});

test("P2 cron：多余斜杠、空逗号项、0 与 Infinity 步长全部拒绝", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(`
    const { parseCron } = await import(new URL('sched.mjs', gw));
    for (const expr of [
      '*/2/garbage * * * *', '*/2/ * * * *', '1/2/3 * * * *',
      ',1 * * * *', '1, * * * *', '1,,2 * * * *',
      '*/0 * * * *', '*/Infinity * * * *',
    ]) assert.throws(() => parseCron(expr), /cron/, expr);
    assert.deepEqual([...parseCron('*/2 * * * *').min].slice(0, 3), [0, 2, 4]);
  `);
});

test("Sched ENOSPC：重试销账失败不投递，恢复后完成一次持久交接且不重复重放", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true; fillSlots();
    const clock = fakeClock();
    const task = makeTask('audit-retry-enospc', { nextAt: null });
    S.DB.retries = [{ taskId: task.id, at: NOW, attempt: 1, allowAutoOff: false, preserveOnce: false }];
    S.restoreRetries();
    const armed = S.DB.retries.find((r) => r.taskId === task.id), timerCount = clock.timers.length;
    S.restoreRetries();
    assert.equal(clock.timers.length, timerCount, '已有 timer 时恢复必须幂等');
    assert.ok(S.DB.retries.includes(armed), '幂等恢复不得删除已 arm 的收据');
    const undo = failingRename((file) => file === DB);
    await clock.fireLast(NOW); await defer();
    assert.equal(scheduled(task.id).length, 0, '重试账本无法原子销账时不得先跑');
    assert.ok(S.DB.retries.some((r) => r.taskId === task.id), '内存中的重试收据也要回滚保留');
    assert.equal(S.hasRetry(task.id), true, '存储恢复后仍应有定时器重试，不能静默搁置到重启');
    assert.equal(get(DB).retries.some((r) => r.taskId === task.id), true, '盘上的唯一收据不能丢');
    undo();
    const retry = S.DB.retries.find((r) => r.taskId === task.id);
    await clock.fireLast(retry.at); await defer();
    assert.equal(scheduled(task.id).length, 1);
    assert.equal(S.DB.retries.some((r) => r.taskId === task.id), false);
    assert.equal(get(DB).retries.some((r) => r.taskId === task.id), false);
    assert.equal(get(MARK).queue.filter((q) => q.sched?.taskId === task.id).length, 1);
  `);
  f.boot(`
    S.restoreRetries(); Q.recoverRunMark();
    assert.equal(Q.QUEUE.filter((q) => q.sched?.taskId === 'audit-retry-enospc').length, 1, '重启只恢复已交接的那一条');
    assert.equal(S.hasRetry('audit-retry-enospc'), false, '已销账的 retry 不得再排一次');
  `);
});

test("最终复核 S2：交接持续写盘失败按指数退避到一分钟，恢复后仍只交接一次", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true; fillSlots();
    const clock = fakeClock();
    const task = makeTask('audit-retry-backoff', { nextAt: null });
    S.DB.retries = [{ taskId: task.id, at: NOW, attempt: 1, allowAutoOff: false, preserveOnce: false }];
    S.restoreRetries();
    const undo = failingRename((file) => file === DB);
    for (const expected of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      const before = S.DB.retries.find((r) => r.taskId === task.id);
      assert.ok(before, '每次失败都必须保留唯一收据');
      await clock.fireLast(before.at); await defer();
      assert.equal(scheduled(task.id).length, 0, '写盘失败不能先投递');
      const next = S.DB.retries.find((r) => r.taskId === task.id);
      assert.ok(next && next !== before, '失败后应重新武装同一任务');
      assert.equal(next.at - before.at, expected, '交接失败退避间隔');
      assert.equal(S.DB.retries.filter((r) => r.taskId === task.id).length, 1);
    }
    assert.equal(clock.timers.at(-1).delay, 60000, '持续失败最多每分钟试一次');
    undo();
    const retry = S.DB.retries.find((r) => r.taskId === task.id);
    await clock.fireLast(retry.at); await defer();
    assert.equal(scheduled(task.id).length, 1, '存储恢复后仍要交接');
    assert.equal(S.DB.retries.some((r) => r.taskId === task.id), false);
    assert.equal(get(MARK).queue.filter((q) => q.sched?.taskId === task.id).length, 1);
  `);
});

test("Sched retry：WAITING 去重不是 ENOSPC，不重新武装也不延后投出", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(helpers + `
    S.DB.allowLogin = true; fillSlots();
    const clock = fakeClock();
    const task = makeTask('audit-retry-waiting', { nextAt: null, busy: 'queue' });
    const waiting = S.fire(task, { reason: 'manual' });
    await defer();
    assert.ok(S.running().some((x) => x.taskId === task.id && x.waiting), '前提：手动投递正在真实 WAITING 窗口等待槽位');
    S.DB.retries = [{ taskId: task.id, at: NOW, attempt: 1, allowAutoOff: false, preserveOnce: false }];
    S.restoreRetries();
    const timerCount = clock.timers.length;
    await clock.fireLast(NOW); await defer();
    assert.equal(S.hasRetry(task.id), false, '正常的 WAITING 去重不得被当成落盘失败重新武装');
    assert.equal(S.DB.retries.some((r) => r.taskId === task.id), false, '去重跳过后应收掉本次 retry 收据');
    assert.equal(clock.timers.length, timerCount, '不得新增每秒重试 timer');
    assert.equal(scheduled(task.id).length, 0);
    assert.ok(S.runlog().some((r) => r.taskId === task.id && r.st === 'skip' && /已在排队/.test(r.msg || '')));
    // waiting 是真实未决 Promise；fixture 退出即模拟进程结束，不靠扩大 WAITING 暴露测试后门。
  `);
});

test("最终复核：MARK 已交接而 retry 收据未销账时，重启仍只有同一轮", async (t) => {
  for (const order of ["production", "queue-first"]) {
    const f = fixture(t, { sched: true });
    const taskId = "audit-retry-crash-" + order;
    f.boot(helpers + `
      S.DB.allowLogin = true; fillSlots();
      const clock = fakeClock();
      const task = makeTask('${taskId}', { freq: { kind: 'once', date: '2026-11-20', time: '09:00' }, nextAt: AT, retry: 1 });
      finish(start(await S.fire(task, { reason: 'due' })), { failed: true, finalText: 'synthetic failure', costRaw: 0 });
      const saved = S.DB.retries.find((r) => r.taskId === '${taskId}');
      assert.ok(saved, '前提：失败重试收据已经落盘');
      const previous = fs.renameSync;
      fs.renameSync = (a, b) => {
        const next = path.basename(b) === DB ? JSON.parse(fs.readFileSync(a, 'utf8')) : null;
        if (next && !next.retries.some((r) => r.taskId === '${taskId}')) {
          assert.equal(get(MARK).queue.filter((q) => q.sched?.taskId === '${taskId}').length, 1, '崩溃点：MARK 已有待发项');
          assert.equal(get(DB).retries.some((r) => r.taskId === '${taskId}'), true, '崩溃点：盘上 retry 尚未销账');
          process.exit(0); // 精确停在 MARK 原子写成功、DB 原子换名之前
        }
        return previous(a, b);
      };
      await clock.fireLast(saved.at);
      assert.fail('应当在两次原子写之间结束进程');
    `);
    f.boot(helpers + `
      S.DB.allowLogin = true;
      const clock = fakeClock();
      ${order === "production" ? "S.restoreRetries(); Q.recoverRunMark();" : "Q.recoverRunMark(); S.restoreRetries();"}
      fillSlots();
      assert.equal(scheduled('${taskId}').length, 1, '前提：恢复出崩溃前已经交接的一条');
      assert.equal(scheduled('${taskId}')[0].held, true, '恢复项必须挂起等待用户放行');
      const receipt = S.DB.retries.find((r) => r.taskId === '${taskId}');
      assert.ok(receipt, '前提：崩溃窗口留下了同一轮收据');
      const undo = failingRename((name) => name === DB);
      await clock.fireLast(receipt.at); await defer();
      assert.equal(scheduled('${taskId}').length, 1, '恢复销账失败也不能再投出第二条');
      assert.equal(S.hasRetry('${taskId}'), true, '恢复销账失败仍要重排销账，不能搁置到下一次重启');
      assert.equal(get(DB).retries.some((r) => r.taskId === '${taskId}'), true, '失败时盘上唯一收据必须保留');
      undo();
      const retry = S.DB.retries.find((r) => r.taskId === '${taskId}');
      await clock.fireLast(retry.at); await defer();
      assert.equal(scheduled('${taskId}').length, 1, '恢复收据不得再投出第二条');
      assert.equal(S.DB.retries.some((r) => r.taskId === '${taskId}'), false, '已由队列交接的收据应销账');
      assert.equal(get(DB).retries.some((r) => r.taskId === '${taskId}'), false);
    `);
  }
});
