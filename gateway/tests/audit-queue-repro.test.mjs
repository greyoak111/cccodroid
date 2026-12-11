// Queue 同源项动态回归；每个场景独立子进程、临时 HOME，且禁止真实连接。
import { test } from "node:test";
import { fixture, INTR, MARK } from "./queue-sched-fixture.mjs";

test("Queue-CE1：B 结束后 D 先跑，C 仍受会话占用与停止挂起", async (t) => {
  const f = fixture(t);
  f.boot(`
    const a = 'audit-ce1-a', b = 'audit-ce1-b', sid = 's-audit-ce1';
    openSession(sid);
    Q.RUN_LANE.set(a, 'n:' + a);
    const active = run(b, { lane: 'n:' + a, sessionId: sid, idle: false });
    RUNS.set(b, active); Q.RUN_LANE.set(b, 'n:' + a); Q.RUN_SESSIONS.set(b, sid);
    const direct = Q.enqueue({ message: 'direct', sessionId: sid });
    const third = Q.enqueue({ message: 'third', follow: b });
    assert.ok(Q.QUEUE.includes(third) && Q.QUEUE.includes(direct), 'B 活着时两条都被正确挡住');
    Q.holdLane(active); assert.equal(third.held, true); assert.equal(direct.held, true);
    direct.held = third.held = false;

    // B 自然结束；队列顺序 [D,C] 中 D 先起跑，占的是 s:S2。
    RUNS.delete(b); Q.QUEUE.splice(Q.QUEUE.indexOf(direct), 1);
    const directRun = run(direct.id, { lane: 's:' + sid, sessionId: sid, idle: false });
    RUNS.set(directRun.id, directRun);
    Q.holdLane(directRun);
    assert.equal(third.held, true, '停止 s:S2 也必须挂起 n:A 的跟进项');

    // 单独验证占用，不让 held 把双跑反例盖住。
    third.held = false;
    const starts = [];
    const off = onPublish((ev) => { if (ev.type === 'run_start' && ev.runId === third.id) starts.push(ev); });
    Q.pump(); off();
    assert.ok(RUNS.has(directRun.id), 'D 保持运行');
    assert.equal(starts.length, 0, 'D 仍运行时 C 不得发出第二个 run_start');
    assert.equal(RUNS.has(third.id), false);
    assert.equal(Q.sidForItem(third), sid);
    assert.ok(Q.QUEUE.includes(third));
  `);
});

test("Queue-CE1：撤销未启动的中间 follow 项，后续仍找回 S2", async (t) => {
  const f = fixture(t);
  f.boot(`
    fillSlots();
    const a = 'audit-ce1-root', b = 'audit-ce1-middle-root', sid = 's-audit-ce1-cancel';
    openSession(sid);
    Q.RUN_LANE.set(a, 'n:' + a); Q.RUN_LANE.set(b, 'n:' + a); Q.RUN_SESSIONS.set(b, sid);
    const middle = Q.enqueue({ message: 'middle', follow: b });
    const last = Q.enqueue({ message: 'last', follow: middle.id });
    assert.equal(middle.lane, 'n:' + a); assert.equal(last.lane, 'n:' + a);
    await route(Q.routeQueue, 'POST', '/api/queue/remove', { id: middle.id });
    assert.equal(Q.RUN_SESSIONS.has(middle.id), false, '中间项从未启动');
    assert.equal(Q.sidForItem(last), sid);
    const stored = get(MARK).queue.find((q) => q.id === last.id);
    assert.equal(stored.sessionId, sid); assert.equal(stored.lane, 's:' + sid);
  `);
});

test("Queue-CE2：普通文本不能注入 sched/unattended/auto 的 idle 自动复用", async (t) => {
  const f = fixture(t);
  f.boot(`
    fillSlots();
    const { execIntent } = await import(new URL('run.mjs', gw));
    let n = 0;
    for (const flag of [{ sched: { taskId: 'audit' } }, { unattended: true }, { auto: 'idle' }]) {
      const sid = 's-audit-ce2-' + (++n), id = 'audit-ce2-run-' + n;
      const intent = execIntent({ sessionId: sid }); let injected = 0;
      RUNS.set(id, run(id, { sessionId: sid, lane: 's:' + sid, idle: true, inputOpen: true,
        exec: { provider: intent.P.id, model: intent.model, effort: intent.effort },
        inject: () => { injected++; return true; }, ...flag }));
      const item = Q.enqueue({ message: 'ordinary text', sessionId: sid });
      assert.equal(!!item.injected, false); assert.equal(injected, 0);
      assert.ok(Q.QUEUE.includes(item));
    }
  `);
});

test("Queue-CE2：显式 inject 与 promote 也不能进入受限轮次", async (t) => {
  const f = fixture(t);
  f.boot(`
    fillSlots();
    const { execIntent } = await import(new URL('run.mjs', gw));
    let n = 0;
    for (const flag of [{ sched: { taskId: 'audit' } }, { unattended: true }, { auto: 'idle' }]) {
      for (const action of ['inject', 'promote']) {
        const sid = 's-audit-ce2-explicit-' + (++n), id = 'audit-ce2-explicit-run-' + n;
        const intent = execIntent({ sessionId: sid }); let injected = 0;
        RUNS.set(id, run(id, { sessionId: sid, lane: 's:' + sid, idle: false, inputOpen: true,
          exec: { provider: intent.P.id, model: intent.model, effort: intent.effort },
          inject: () => { injected++; return true; }, ...flag }));
        const item = Q.enqueue({ message: 'ordinary text', sessionId: sid, ...(action === 'inject' ? { mode: 'inject' } : {}) });
        if (action === 'promote') await route(Q.routeQueue, 'POST', '/api/queue/promote', { id: item.id });
        assert.equal(!!item.injected, false, action); assert.equal(injected, 0, action);
        assert.ok(Q.QUEUE.includes(item), action + ' 失败后仍应排队');
      }
    }
  `);
});

test("最终复核 S3：/api/chat 不得把客户端限额伪装成内部定时轮次", async (t) => {
  const f = fixture(t);
  f.boot(`
    fillSlots();
    const out = await route(Q.routeQueue, 'POST', '/api/chat', {
      message: '/model', internal: true, sched: { taskId: 'forged' }, unattended: true,
      timeoutMs: 1, limitCost: 0.01, allowedTools: [], cwd: '/forged',
    });
    const item = Q.QUEUE.find((q) => q.id === out.id);
    assert.ok(item, '占满并行槽后请求应留在队列');
    for (const key of ['sched', 'unattended', 'timeoutMs', 'limitCost', 'allowedTools', 'cwd']) {
      assert.equal(Object.hasOwn(item, key), false, '外部请求不得写入 ' + key);
    }
    const internal = Q.enqueue({ message: 'trusted fixture', internal: true, sched: { taskId: 'trusted' }, unattended: true, timeoutMs: 1000, limitCost: 1 });
    assert.equal(internal.timeoutMs, 1000, '网关内部定时投递仍必须能带限额');
    assert.equal(internal.limitCost, 1);
    assert.equal(internal.unattended, true);
  `);
});

test("Queue-CE4：裁剪保留任意位置的 run_start/init，不被 boot 截断", async (t) => {
  const f = fixture(t);
  f.boot(`
    const r = { id: 'audit-ce4', log: [], pend: null, pendTimer: null, ended: false };
    Q.runEmit(r, { type: 'run_start' });
    Q.runEmit(r, { type: 'phase', phase: 'boot' });
    Q.runEmit(r, { type: 'init', sessionId: 's-audit-ce4', model: 'fixture', permissionMode: 'default' });
    Q.runEmit(r, { type: 'delta', text: 'old' });
    Q.runEmit(r, { type: 'init', sessionId: 's-audit-ce4-late', model: 'late', permissionMode: 'plan' });
    Q.runEmit(r, { type: 'delta', text: 'x'.repeat((16 << 20) + 1) });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(r.log.map((e) => e.type), ['run_start', 'init', 'init', 'delta']);
    assert.equal(r.log[1].model, 'fixture'); assert.equal(r.log[2].model, 'late');
    assert.ok(r.log.at(-1).text.length > 16 << 20, '最后一条始终保留');
  `);
});

test("Queue-CE7a：换执行上下文回 409，正常重试不受字段顺序影响", async (t) => {
  const f = fixture(t);
  f.boot(`
    fillSlots();
    const idem = 'audit-idem-project';
    const first = await route(Q.routeQueue, 'POST', '/api/chat', { message: '/model', idem, projectId: null });
    const size = Q.QUEUE.length;
    const second = await route(Q.routeQueue, 'POST', '/api/chat', { message: '/model', idem, projectId: 'another-project' }, 409);
    assert.equal(second.error, 'idem_conflict'); assert.equal(Q.QUEUE.length, size);

    const variants = [
      { sessionId: 's-audit-idem' }, { follow: 'follow-audit' }, { mode: 'inject' },
      { model: 'another-model' }, { permissionMode: 'plan' }, { pin: { model: 'another-model' } },
      { addDirs: ['/tmp/audit-other'] },
    ];
    for (let i = 0; i < variants.length; i++) {
      const key = 'audit-idem-variant-' + i;
      await route(Q.routeQueue, 'POST', '/api/chat', { message: '/model', idem: key });
      const before = Q.QUEUE.length;
      const changed = await route(Q.routeQueue, 'POST', '/api/chat', { message: '/model', idem: key, ...variants[i] }, 409);
      assert.equal(changed.error, 'idem_conflict'); assert.equal(Q.QUEUE.length, before);
    }

    const stable = 'audit-idem-stable-order';
    const a = await route(Q.routeQueue, 'POST', '/api/chat', { message: '/model', idem: stable, pin: { model: 'fixture', effort: 'high' } });
    const b = await route(Q.routeQueue, 'POST', '/api/chat', { pin: { effort: 'high', model: 'fixture' }, mode: 'auto', idem: stable, message: '/model' });
    assert.equal(b.duplicate, true); assert.equal(b.id, a.id);
  `);
});

test("Queue-CE7b：set 后封顶 200，并淘汰最旧项", async (t) => {
  const f = fixture(t);
  f.boot(`
    fillSlots();
    for (let i = 0; i < 200; i++) Q.IDEM.set('audit-cap-' + String(i).padStart(3, '0'), { at: NOW, hash: 'x', res: { ok: true, id: 'old' } });
    assert.equal(Q.IDEM.size, 200);
    await route(Q.routeQueue, 'POST', '/api/chat', { message: '/model', idem: 'audit-cap-new' });
    assert.equal(Q.IDEM.size, 200);
    assert.equal(Q.IDEM.has('audit-cap-000'), false);
    assert.equal(Q.IDEM.has('audit-cap-new'), true);
  `);
});

test("clearInterrupted：MARK 成功而 INTR 失败时恢复同一份权威快照", async (t) => {
  const f = fixture(t);
  const receipts = [
    { id: 'clear-a', sessionId: 'sid-clear-a', text: 'a', startedAt: 1 },
    { id: 'clear-b', sessionId: 'sid-clear-b', text: 'b', startedAt: 2 },
  ];
  f.put(INTR, receipts); f.put(MARK, { stop: true, runs: [], queue: [], interrupted: receipts });
  f.boot(`
    const before = ${JSON.stringify(receipts)};
    const undo = failingRename((file) => file === INTR);
    Q.recoverRunMark();
    assert.equal(Q.clearInterrupted('sid-clear-a'), false);
    assert.deepEqual(Q.INTERRUPTED.map((e) => e.id), before.map((e) => e.id));
    assert.deepEqual(get(INTR).map((e) => e.id), before.map((e) => e.id));
    assert.deepEqual(get(MARK).interrupted.map((e) => e.id), before.map((e) => e.id));
    undo();
  `);
});

test("clearInterrupted：回滚 MARK 也失败时保留欠账标记，后续可重试收口", async (t) => {
  const f = fixture(t);
  const receipts = [
    { id: 'double-a', sessionId: 'sid-double-a', text: 'a', startedAt: 1 },
    { id: 'double-b', sessionId: 'sid-double-b', text: 'b', startedAt: 2 },
  ];
  f.put(INTR, receipts); f.put(MARK, { stop: true, runs: [], queue: [], interrupted: receipts });
  f.boot(`
    const before = ${JSON.stringify(receipts)};
    const rename = fs.renameSync;
    let markCommits = 0;
    fs.renameSync = (a, b) => {
      const dest = path.basename(b);
      if (dest === INTR) throw Object.assign(new Error('synthetic INTR failure'), { code: 'EIO' });
      if (dest === MARK && ++markCommits === 2) throw Object.assign(new Error('synthetic rollback failure'), { code: 'EIO' });
      return rename(a, b);
    };
    Q.recoverRunMark();
    assert.equal(Q.clearInterrupted('sid-double-a'), false);
    assert.equal(markCommits, 2, 'MARK(B) 成功、MARK(A) 回滚失败');
    assert.deepEqual(Q.INTERRUPTED.map((e) => e.id), before.map((e) => e.id));
    assert.deepEqual(get(MARK).interrupted.map((e) => e.id), ['double-b']);

    // 内存必须仍知道 MARK 停在 B；修复故障后，同一状态再持久化要补写 A，不能只修 INTR。
    fs.renameSync = rename;
    assert.equal(Q.setInterrupted(Q.INTERRUPTED), true);
    assert.deepEqual(get(INTR).map((e) => e.id), before.map((e) => e.id));
    assert.deepEqual(get(MARK).interrupted.map((e) => e.id), before.map((e) => e.id));
  `);
});

test("TLA-P0-2：主端口就绪前运行 shutdown 钩子不得删除既有 MARK/INTR", async (t) => {
  const f = fixture(t);
  const activeMark = { runs: [{ id: 'active-other-gateway', text: 'keep', startedAt: 1 }], queue: [] };
  const oldIntr = [{ id: 'filtered-stale', sessionId: '..', text: 'old' }];
  f.put(MARK, activeMark); f.put(INTR, oldIntr);
  f.boot(`
    assert.equal(Q.INTERRUPTED.length, 0, '前提：非法旧会话号在导入时被过滤，退出钩子有待提交变化');
    const { runShutdown } = await import(new URL('crashguard.mjs', gw));
    runShutdown();
    assert.deepEqual(get(MARK), ${JSON.stringify(activeMark)});
    assert.deepEqual(get(INTR), ${JSON.stringify(oldIntr)});
  `);
});


test("PBT-P0-1：runnableQueueCount 只读，不清取消上下文也不写 skip", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(`
    fillSlots(); S.DB.allowLogin = true;
    const task = { id: 'audit-dry-cancel', name: 'dry', prompt: 'p', freq: { kind: 'daily', time: '09:00' },
      on: true, nextAt: NOW + 3600000, busy: 'run', retry: 0, session: 'new', notify: 'none' };
    S.DB.tasks.push(task);
    const q = await S.fire(task, { reason: 'due' });
    assert.ok(Q.QUEUE.includes(q));
    await route(routeSched, 'PATCH', '/api/sched/' + task.id, { on: false });
    const logs = S.runlog().length;
    assert.equal(Q.runnableQueueCount(), 0);
    assert.equal(S.runlog().length, logs, '只读计数不得补写 skip 运行记录');
    assert.ok(S.running().some((x) => x.taskId === task.id), '只读计数不得删除实际 guard 要用的取消上下文');
    assert.ok(Q.QUEUE.includes(q));
  `);
});

test("PBT-P0-1：取消后的队列项经只读计数再由 pump 检查，仍不得复活", async (t) => {
  const f = fixture(t, { sched: true });
  f.boot(`
    fillSlots(); S.DB.allowLogin = true;
    const task = { id: 'audit-cancel-resurrect', name: 'cancel', prompt: 'p', freq: { kind: 'daily', time: '09:00' },
      on: true, nextAt: NOW + 3600000, busy: 'run', retry: 0, session: 'new', notify: 'none' };
    S.DB.tasks.push(task);
    const q = await S.fire(task, { reason: 'due' });
    await route(routeSched, 'PATCH', '/api/sched/' + task.id, { on: false });
    assert.equal(Q.runnableQueueCount(), 0);
    RUNS.delete('block-0'); Q.pump(); await defer();
    assert.equal(RUNS.has(q.id), false, '已取消任务不得借 recovered 上下文重新起跑');
    assert.equal(Q.QUEUE.includes(q), false, '实际 pump 应把已取消项丢弃');
    assert.equal(S.runlog().filter((r) => r.taskId === task.id && r.st === 'skip').length, 1, '只由实际 guard 记一次 skip');
  `);
});

test("startRun pre-set 异常：失败项回到队首并挂起同车道，不静默丢或让 follow 越过", async (t) => {
  const f = fixture(t);
  f.boot(`
    const bad = { id: 'audit-preset-bad', message: 'bad', sessionId: null, follow: null };
    Object.defineProperty(bad, 'pin', { enumerable: false, get() { throw new Error('synthetic pre-set failure'); } });
    const next = { id: 'audit-preset-next', message: 'next', sessionId: null, follow: bad.id };
    Q.QUEUE.push(bad, next);
    const starts = [];
    const off = onPublish((ev) => { if (ev.type === 'run_start') starts.push(ev); });
    Q.pump(); await defer(); off();
    assert.equal(starts.length, 0);
    assert.equal(RUNS.has(bad.id), false);
    assert.deepEqual(Q.QUEUE.map((q) => q.id), [bad.id, next.id]);
    assert.ok(Q.QUEUE.every((q) => q.held), '失败项和后续 follow 都必须等显式重试');
    Q.pump();
    assert.deepEqual(Q.QUEUE.map((q) => q.id), [bad.id, next.id]);
  `);
});

test("requireDurable：运行标记写失败时撤回待发项，不广播、不启动", async (t) => {
  const f = fixture(t);
  f.boot(`
    fillSlots();
    const undo = failingRename((file) => file === MARK);
    const events = []; const off = onPublish((ev) => events.push(ev));
    const item = Q.enqueue({ message: 'must be durable' }, null, { requireDurable: true });
    off(); undo();
    assert.equal(item, null);
    assert.equal(Q.QUEUE.some((q) => q.message === 'must be durable'), false);
    assert.equal(events.some((ev) => ev.type === 'state' && ev.queue?.some((q) => q.text === 'must be durable')), false);
    assert.equal(fs.existsSync(MARK), false);
  `);
});
