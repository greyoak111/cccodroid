// ── 定时任务 ──────────────────────────────────────────────────────────
// 到点在指定目录里跑一次 Claude（和用户发消息走同一条队列），没人看着：要确认的一律拒绝。
// 跑完按设置通知、记运行记录，结果存成一个对话（列表里带时钟标记）。
// 计时在网关里：应用活着（前台或后台常驻）就准点。另外把最近一次的时刻报给外壳（事件 sched_next + 文件
// ccapp-sched-next），外壳定一个系统闹钟：到点叫醒应用、没在跑就拉起服务，再调 /api/sched/tick 立刻查一遍。
// 闹钟也没叫醒（被强行停止、厂商拦截）而错过的，下次启动按每个任务的「错过了」处理，不偷偷补跑。存储：home/ccapp-sched.json（任务 + 设置）、home/ccapp-sched-runs.json（运行记录，留最近 500 条）。
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { CFG, LIVE, log, tz } from "./config.mjs";
import { isObj, readStateStrict, saveState, writeAtomic } from "./statefile.mjs";
import { guarded } from "./crashguard.mjs";
import { dec, NEXT, readJsonObj, sendJson } from "./http.mjs";
import { END_HOOKS, INTERRUPTED, QUEUE, RECOVER_HOOKS, START_GUARDS, enqueue, forgetRecoveryHandoff, runnableQueueCount, wasResumed } from "./queue.mjs";
import { capList } from "./settings-store.mjs";
import { RUNS, TRASH_HOOKS, maxParallel } from "./runs.mjs";
import { publish } from "./bus.mjs";
import { NAMES, sessionPresence, saveNames } from "./sessions.mjs";
import { trashSession } from "./sessionops.mjs";
import { projectById, projectDefaults } from "./projects.mjs";
import { isLoginMode } from "./models.mjs";
import { lostProvider, pickProvider } from "./run.mjs";
import { privCall } from "./usage.mjs";
import { providerById, usdCny } from "./providers.mjs";

// node 在安卓上可能没拿到时区（TZ 没设就是 UTC）：「每天 09:00」必须按本地时间算
// 按系统设置取的就要跟着系统变：出差、手动改时区后，每天 09:00 要按新时区的 09:00（#107 06-012）。tick 里隔几分钟再问一次
const sysTz = () => { try { return execFileSync("getprop", ["persist.sys.timezone"], { encoding: "utf8", timeout: 2000 }).trim(); } catch { return ""; } };
let TZ_FROM_PROP = false, TZ_CHECKED = 0, TZ_CHECKING = false;
// 以前只在「node 解析成 UTC」时才记下系统时区并开启跟随：本机解析对了 Asia/Shanghai，followSysTz 就永远不执行，
// 出差 / 手动改时区后「每天 09:00」还按旧时区跑（197-5.2）。拿到 getprop 的值就跟随，启动时 TZ 没设的顺手设上
export function initializeTimeZone() {
  {
    const z = sysTz();
    if (z) { if (!process.env.TZ) process.env.TZ = z; TZ_FROM_PROP = true; }
  }
}
function followSysTz(now) {
  if (!TZ_FROM_PROP || TZ_CHECKING || now - TZ_CHECKED < 5 * 60000) return;
  TZ_CHECKED = now;
  TZ_CHECKING = true;
  execFile("getprop", ["persist.sys.timezone"], { encoding: "utf8", timeout: 2000 }, (err, out) => {
    TZ_CHECKING = false;
    const z = !err ? String(out || "").trim() : "";
    if (!z || z === process.env.TZ) return;
    log(`⏰ 系统时区 ${process.env.TZ} → ${z}，重排定时任务`);
    process.env.TZ = z;                    // node 见到 TZ 被改会重读时区
    const tNow = Date.now();
    for (const t of DB.tasks) if (t.on && t.nextAt != null && t.nextAt > tNow) refreshNext(t, tNow);   // 已到点的照常跑，跑完自然按新时区排
  });
}

const FILE = path.join(CFG.home, "ccapp-sched.json");
const RUNS_FILE = path.join(CFG.home, "ccapp-sched-runs.json");
const schedDefault = () => ({ tasks: [], dailyBudget: 0, missed: [], pending: [], sids: [], lastTick: 0, allowLogin: false, spent: {}, monthly: {}, monthlySeeded: false, retries: [] });   // dailyBudget：美元，0 = 不限；retries：待执行失败重试（F-7，落盘，重启后恢复）
// allowLogin：用订阅账户（官方登录态）跑定时任务。默认关——无人值守使用以 Anthropic 条款为准，要用户自己确认后打开
// tasks 必须是数组：是 {} / 字符串时 tick 每 30 秒抛一次，5 秒后启动的那次就把网关带走，重启再崩（P1-11）
const schedShape = (j) => {
  if (!isObj(j)) return undefined;
  if (j.tasks !== undefined && !Array.isArray(j.tasks)) return undefined;
  const d = { ...schedDefault(), ...j };
  d.tasks = (Array.isArray(j.tasks) ? j.tasks : []).filter((t) => isObj(t) && typeof t.id === "string" && (t.freq === undefined || isObj(t.freq)));
  d.missed = Array.isArray(j.missed) ? j.missed.filter((m) => isObj(m) && typeof m.taskId === "string") : [];
  const pendingIds = new Set();
  d.pending = (Array.isArray(j.pending) ? j.pending : []).filter((o) => {
    if (!isObj(o) || typeof o.taskId !== "string" || !Number.isFinite(o.at) || o.at <= 0 || pendingIds.has(o.taskId)) return false;
    pendingIds.add(o.taskId); return true;
  });
  d.sids = Array.isArray(j.sids) ? j.sids.filter((x) => typeof x === "string") : [];
  d.spent = isObj(j.spent) ? j.spent : {};
  d.monthly = isObj(j.monthly) ? j.monthly : {};
  d.dailyBudget = Number.isFinite(+j.dailyBudget) ? Math.max(0, +j.dailyBudget) : 0;
  d.retries = Array.isArray(j.retries) ? j.retries.filter((r) => isObj(r) && typeof r.taskId === "string" && Number.isFinite(+r.at) && +r.at > 0) : [];
  d.lastTick = Number.isFinite(+j.lastTick) ? +j.lastTick : 0;
  d.allowLogin = !!j.allowLogin;
  d.monthlySeeded = !!j.monthlySeeded;
  return d;
};
const DB = readStateStrict(FILE, { shape: schedShape, fallback: schedDefault }).data;
// 运行记录也按形状过一遍：数组里混进 null 时 tick 里的 byId(RUNLOG[i].taskId) 会抛
let RUNLOG = readStateStrict(RUNS_FILE, {
  shape: (j) => Array.isArray(j) ? j.filter((r) => isObj(r) && typeof r.taskId === "string") : undefined,
  fallback: () => [],
}).data;
/** 返回这次是否写成；调用方要据它回 500，别写失败了还回 ok（195-N.1） */
const store = () => {
  const ok = saveState(FILE, DB);
  if (!ok) log("定时任务保存失败（存储满了或没有权限）");
  return ok;
};
const save = () => { const ok = store(); pushNext(); return ok; };
/** 换了全局接口：没单独指定接口的定时任务，模型名是给原来那家的，清掉（195-E.1）。返回清了几个 */
export function clearFollowingTaskModels() {
  let n = 0;
  for (const t of DB.tasks) if (t.model && !t.provider) { t.model = ""; n++; }
  if (n) save();
  return n;
}
// 最近一次要跑的时刻（毫秒，0 = 没有）→ 外壳的系统闹钟。只在变了的时候报
const NEXT_FILE = path.join(CFG.home, "ccapp-sched-next");
let lastNext = -1;   // 上一次真正写进文件的值
let lastPub = -1;    // 上一次报给外壳的值（写失败也照报：在线的外壳先定上，落盘下次 save 再试）
function pushNext() {
  // 自动关停的 once / count 最后一轮仍可能等一次收尾重试：这条重试也是有效闹钟，不能因 t.on=false 报 0。
  // 已经取消的 retry 会同步从 DB.retries 删除；这里再按任务存在及 allowAutoOff 过滤重启后恢复时同样允许的条目。
  const retryAt = (DB.retries || []).reduce((m, r) => {
    const task = byId(r.taskId), at = Number(r.at);
    const valid = task && Number.isFinite(at) && at > 0 && (task.on || r.allowAutoOff);
    return valid && (!m || at < m) ? at : m;
  }, 0);
  const at = DB.tasks.reduce((m, t) => (t.on && t.nextAt && (!m || t.nextAt < m) ? t.nextAt : m), retryAt);
  if (at !== lastNext) {
    // 写失败不记账：tick 每 30 秒 save 一次，下次接着试。以前先记账后写，一次失败以后这个值就再也不写了，
    // 下次启动读到的还是旧时刻（0.6.9 审计 13-11）
    if (writeAtomic(NEXT_FILE, String(at))) lastNext = at;
  }
  if (at !== lastPub) { lastPub = at; publish({ type: "sched_next", at }); }
}
const saveRuns = () => { RUNLOG = RUNLOG.slice(-500); return writeAtomic(RUNS_FILE, JSON.stringify(RUNLOG)); };
const byId = (id) => DB.tasks.find((t) => t.id === id) || null;
// 失败后的重试定时器（按任务 id）。只撤 timer 不够：有的轮次还在忙等 / 队列里，有的还没走到结束钩子。
// F-7：待执行重试同时落盘到 DB.retries（ccapp-sched.json），网关重启后启动恢复重新排上，
// 不再只活在内存 RETRY Map 里。
const RETRY = new Map();
const persistRetry = (id, at, attempt, allowAutoOff = false, preserveOnce = false, origin = {}) => {
  DB.retries = (DB.retries || []).filter((r) => r.taskId !== id);
  const record = { taskId: id, at, attempt, allowAutoOff: !!allowAutoOff, preserveOnce: !!preserveOnce, freq: origin.freq, nextAt: origin.nextAt };
  DB.retries.push(record);
  save();
  return record;
};
const dropPersistedRetry = (id, expected = null) => {
  const before = DB.retries || [];
  if (expected && !before.includes(expected)) return false;
  const next = before.filter((r) => r.taskId !== id || (expected && r !== expected));
  if (next.length === before.length) return true;
  DB.retries = next;
  if (save()) return true;
  // 交接销账失败必须恢复收据；用户取消（无 expected）仍在内存里保持取消，不能因写盘失败当场复活。
  if (expected) { DB.retries = before; pushNext(); }
  return false;
};
const cancelRetry = (id) => { clearTimeout(RETRY.get(id)); RETRY.delete(id); dropPersistedRetry(id); };
// 只在用户成功关掉或暂停时换代，重新启用不会复活旧投递。重启后队列仍挂起，未交接的计划随关停一起从盘上撤掉。
// once / count 在收尾自动关任务不换代，否则最后一轮的普通故障也不能重试。
const cancelEpochs = new WeakMap();
const cancelEpoch = (t) => cancelEpochs.get(t) ?? 0;
function cancelPending(t) { cancelEpochs.set(t, cancelEpoch(t) + 1); cancelRetry(t.id); }
function dropPending(t) { DB.pending = DB.pending.filter((o) => o.taskId !== t.id); }
const paused = (t) => t.pausedUntil > Date.now();
// due、自动补跑、自动重试受开关约束；手动试跑 / 立刻跑 / 人工补跑 / 恢复挂起项是独立的一次投递。
function skipBeforeStart(t, ctx) {
  if (!t) return tz("排队时任务被关掉或删了");
  if (ctx.trial || !["due", "missed", "retry"].includes(ctx.reason)) return null;
  if (ctx.reason !== "retry" && !t.on) return tz("排队时任务被关掉或删了");
  if (paused(t)) return tz("暂停中");
  if (ctx.epoch !== cancelEpoch(t)) return tz("按设置跳过这一次");
  return null;
}
const TIMER_MAX = 0x7fffffff;
// 只有 retry timer 内部可见：与 fire() 既有的 null（WAITING 去重）/ undefined（起跑前 skip）严格区分。
const RETRY_HANDOFF_FAILED = Symbol("retry-handoff-failed");
// RETRY 与 DB.retries 都按 taskId 保持单例；旧格式队列项没有 attempt，不能只凭任务号销账。
// 用来源轮快照和 preserveOnce 识别已经写进 MARK 的同一次 retry；普通轮、试跑和改出来源的另一轮不匹配。
const sameRetryHandoff = (q, taskId, source, preserveOnce) => {
  const s = q.sched;
  if (!s || s.taskId !== taskId || s.trial || !isObj(s.origin) || !!s.preserveOnce !== !!preserveOnce) return false;
  return isDeepStrictEqual(s.origin.freq ?? null, source.freq ?? null) && (s.origin.nextAt ?? null) === (source.nextAt ?? null);
};
// 交接写盘失败仍保留同一张收据，但持续 ENOSPC / 权限错误不能每秒刷盘；进程内按 1、2、4…秒退避，最多一分钟。
const handoffRetryDelay = (failures) => Math.min(60000, 1000 * 2 ** Math.min(6, Math.max(0, +failures || 0)));
const scheduleRetry = (id, attempt, delayMs, { allowAutoOff = false, preserveOnce = false, origin, handoffAttempt = 0 } = {}) => {
  const cur = byId(id);
  if (!cur || (!cur.on && !allowAutoOff)) return;
  clearTimeout(RETRY.get(id));
  // 来源轮的 freq/nextAt 一并落盘：等待期间保存的新计划，不能被旧轮恢复后的重试收尾关掉。
  const source = origin || { freq: cur.freq, nextAt: cur.nextAt };
  const snapshot = { freq: isObj(source.freq) ? { ...source.freq } : source.freq, nextAt: source.nextAt };
  // 盘上只认绝对目标；超长恢复定时器每段封顶 signed int32，段尾按当前墙钟重算剩余量，溢出或回拨都不会立刻误投。
  // 普通两分钟重试本来就是单个 monotonic timeout，不另加墙钟二次确认（也保持测试定时器与既有收尾语义）。
  const delay = Math.max(0, Number(delayMs) || 0), segmented = delay > TIMER_MAX;
  const at = Date.now() + delay;
  const receipt = persistRetry(id, at, attempt, !!allowAutoOff, !!preserveOnce, snapshot);
  const arm = () => {
    const remaining = Math.max(0, at - Date.now());
    const wait = Math.min(remaining, TIMER_MAX);
    let timer = null;
    timer = setTimeout(guarded("sched 重试", () => {
      if (RETRY.get(id) !== timer) return;   // 已被更新/取消的旧回调不能销掉新收据
      if (segmented && Date.now() < at) return arm();
      RETRY.delete(id);
      const t = byId(id);
      if (!DB.retries.includes(receipt)) return;
      if (!t) { dropPersistedRetry(id, receipt); return; }
      const again = () => {
        if (DB.retries.includes(receipt) && byId(id) === t)
          scheduleRetry(id, attempt, handoffRetryDelay(handoffAttempt), { allowAutoOff, preserveOnce, origin: snapshot, handoffAttempt: handoffAttempt + 1 });
      };
      // 队列 checkpoint 成功后才销重试收据；任一步 ENOSPC 都保留收据并稍后重试，不能先跑再让重启重放。
      fire(t, { reason: "retry", attempt, preserveOnce, origin: snapshot, retryReceipt: receipt }).then((item) => {
        if (item === RETRY_HANDOFF_FAILED) return again();
        // WAITING 去重（null）与起跑前条件变化（undefined）都不是写盘失败：没有队列项，按原语义销掉本次收据。
        if (item == null && DB.retries.includes(receipt) && !dropPersistedRetry(id, receipt)) again();
      }).catch((e) => { log("定时任务重试出错：" + e.message); again(); });
    }), wait);
    RETRY.set(id, timer);
  };
  arm();
};

// ── 下次什么时候跑 ──
// 时/分要在范围内：以前 99:99 能过正则，setHours 会自己进位成错误时间（200-16-04）。解析数据时按默认值兜底，保存时另用 hmOk 拒绝
const hmParse = (s) => {
  const m = String(s || "").match(/^(\d{1,2}):(\d{2})$/); if (!m) return null;
  const h = +m[1], mi = +m[2];
  return h >= 0 && h <= 23 && mi >= 0 && mi <= 59 ? [h, mi] : null;
};
const hm = (s, d = "09:00") => hmParse(s) || hmParse(d) || [9, 0];
const hmOk = (s) => hmParse(s) !== null;
const at = (base, h, mi) => { const d = new Date(base); d.setHours(h, mi, 0, 0); return d; };
// 只认真实存在的本地 YYYY-MM-DD：Date 的自动进位不能把 2 月 31 日变成 3 月，非法日期也不能留成 NaN 永不过期。
function localDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
  if (!m) return null;
  const y = +m[1], mon = +m[2], day = +m[3], d = new Date(0);
  d.setFullYear(y, mon - 1, day); d.setHours(0, 0, 0, 0);
  return d.getFullYear() === y && d.getMonth() === mon - 1 && d.getDate() === day ? d : null;
}
const dateOk = (s) => localDate(s) !== null;
// 秋季回拨时同一本地分钟可能有两个绝对时刻。生产排程只认第一次；导出的 nextAt 保留 #132 的原始搜索语义。
function repeatedLocalMinute(d) {
  for (let back = 1; back <= 120; back++) {
    const p = new Date(d.getTime() - back * 60000);
    if (p.getFullYear() === d.getFullYear() && p.getMonth() === d.getMonth() && p.getDate() === d.getDate()
      && p.getHours() === d.getHours() && p.getMinutes() === d.getMinutes()) return true;
  }
  return false;
}
function cronField(spec, lo, hi) {
  const set = new Set();
  for (const part of String(spec).split(",")) {
    const pieces = part.split("/");
    if (pieces.length > 2) throw new Error(tz("cron 的字段值不对：{f}", { f: String(part) }));
    const [rng, stepS] = pieces;
    // 步长非法时以前 Math.max(1, +stepS || 1) 静默改成 1：*/0 保存后变成每分钟跑一次（199-16-01）
    if (stepS !== undefined && (!/^\d+$/.test(stepS) || +stepS < 1)) throw new Error(tz("cron 的步长不对：{f}", { f: String(part) }));
    if (!/^(\*|\d+)(-\d+)?$/.test(rng)) throw new Error(tz("cron 的字段值不对：{f}", { f: String(part) }));
    const step = stepS !== undefined ? +stepS : 1;
    let a = lo, b = hi;
    if (rng !== "*") { const m = rng.split("-"); a = +m[0]; b = m.length > 1 ? +m[1] : (stepS ? hi : a); }
    if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error(tz("cron 的字段值不对：{f}", { f: String(part) }));
    // 先夹到 [lo, hi] 再循环：「1-999999999999」这种范围原样循环会同步空转几十分钟，把网关整个卡死（审查 M1）
    a = Math.max(lo, a); b = Math.min(hi, b);
    for (let v = a; v <= b; v += step) if (v >= lo && v <= hi) set.add(v);
  }
  // 「5-3」这种反向范围或越界值展开是空的：保存时就报错，别存下一个永远不跑的任务（审查 v0.5.3 B6）
  if (!set.size) throw new Error(tz("cron 的字段值超出了范围：{f}", { f: String(spec) }));
  return set;
}
export function parseCron(expr) {
  const f = String(expr || "").trim().split(/\s+/);
  if (f.length !== 5) throw new Error(tz("cron 要五段：分 时 日 月 周"));
  // 星期按 0..7 展开，再把 7（星期日的别名）并进 0。先替换字符串再展开会把 1-7 变成 1-0，范围就空了（issue #16）
  const dow = new Set([...cronField(f[4], 0, 7)].map((d) => (d === 7 ? 0 : d)));
  return { min: cronField(f[0], 0, 59), hour: cronField(f[1], 0, 23), dom: cronField(f[2], 1, 31), mon: cronField(f[3], 1, 12), dow, domAny: f[2] === "*", dowAny: f[4] === "*" };
}
function nextAtWithPolicy(task, from, firstRepeatedOnly) {
  const fq = task.freq || {}, now = new Date(from);
  const after = (d) => d.getTime() > from;
  if (fq.kind === "once") {
    const [h, mi] = hm(fq.time, "09:00"), d = localDate(fq.date);   // 缺省与界面 freqText 的 09:00 对齐（200-16-07）
    if (!d) return null;
    d.setHours(h, mi, 0, 0); return after(d) ? d.getTime() : null;
  }
  if (fq.kind === "cron") {
    let c; try { c = parseCron(fq.cron); } catch { return null; }
    // 分、时按绝对毫秒往前走：本地时间的 setter 在秋季回拨的重复那一小时里会选到第一次的 02:00，
    // 算出来的「下次」反而比 from 早，下一次 tick 就当成错过了（#132）。跨天才用本地 setter，结果再核一遍晚于 from。
    // 搜索以真实时间的 8 年绝对截止为预算；日/小时跳转不按虚构的 1440/60 分钟记账，否则闰日跨四年会被提前耗尽。
    const endDay = new Date(from); endDay.setFullYear(endDay.getFullYear() + 8);
    const deadline = endDay.getTime();
    let d = new Date(Math.floor(from / 60000) * 60000 + 60000);
    while (d.getTime() <= deadline) {
      const domOk = c.dom.has(d.getDate()), dowOk = c.dow.has(d.getDay());
      const dayOk = c.mon.has(d.getMonth() + 1) && (c.domAny && c.dowAny ? true : c.domAny ? dowOk : c.dowAny ? domOk : domOk || dowOk);
      if (!dayOk) { const n = new Date(d); n.setDate(n.getDate() + 1); n.setHours(0, 0, 0, 0); d = n > d ? n : new Date(d.getTime() + 3600e3); continue; }
      if (!c.hour.has(d.getHours())) { d = new Date(d.getTime() + (60 - d.getMinutes()) * 60000); continue; }
      if (c.min.has(d.getMinutes()) && after(d)) {
        if (!firstRepeatedOnly || !repeatedLocalMinute(d)) return d.getTime();
      }
      d = new Date(d.getTime() + 60000);
    }
    return null;
  }
  for (let k = 0; k < 400; k++) {
    const day = new Date(now); day.setDate(now.getDate() + k);
    if (fq.kind === "every") {
      const [h0, m0] = hm(fq.from, "00:00"), [h1, m1] = hm(fq.to, "23:59"), step = Math.max(1, +fq.hours || 2) * 60;   // 缺省与 freqText 对齐（200-16-07）
      for (let t = h0 * 60 + m0; t <= h1 * 60 + m1; t += step) { const d = at(day, Math.floor(t / 60), t % 60); if (after(d)) return d.getTime(); }
      continue;
    }
    const [h, mi] = hm(fq.time);
    const d = at(day, h, mi);
    if (!after(d)) continue;
    if (fq.kind === "weekly") {
      const wd = ((d.getDay() + 6) % 7) + 1;
      // 缺省沿用旧版周一；磁盘损坏成数字/对象/字符串时失败关闭，不能 TypeError 或靠字符串 includes 误跑。
      const days = fq.days === undefined ? [1] : fq.days;
      if (!Array.isArray(days)) return null;
      if (!days.includes(wd)) continue;
    }
    if (fq.kind === "monthly") {
      const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      const want = fq.day === "last" ? last : Math.min(+fq.day || 1, last);
      if (d.getDate() !== want) continue;
    }
    return d.getTime();
  }
  return null;
}
export function nextAt(task, from = Date.now()) { return nextAtWithPolicy(task, from, false); }
function refreshNext(t, from = Date.now()) {
  // 墙钟回拨 / 启动重排也不能把下一次拉回已经发射过的时刻之前；正常时区跟随仍走同一个本地日历算法。
  const floor = Math.max(from, t.lastFiredAt || 0);
  t.nextAt = t.on ? nextAtWithPolicy(t, Math.max(floor, t.pausedUntil || 0), true) : null;
}
// 盘上的 nextAt 可能是旧时区算的：启动时按当前时区把未来的时刻重新排一遍（197-5.3）。
// 已经到点的不动，交给 tick 按「错过了」处理
export function refreshSchedule() {
  {
    const now = Date.now();
    let changed = false;
    for (const t of DB.tasks) if (t.on && t.nextAt != null && t.nextAt > now) { refreshNext(t, now); changed = true; }
    if (changed) save();
  }
}
// 月度统计不再被 RUNLOG 的 500 条上限截断（197-5.11）：第一次启动用现有运行记录补种，之后由 addRun 累加
function monthKey(ms) { const d = new Date(ms); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); }
export function seedMonthly() {
  if (!DB.monthlySeeded) {
    const m = {};
    for (const r of RUNLOG) {
      const b = m[monthKey(+r.at || 0)] || (m[monthKey(+r.at || 0)] = { cost: 0, runs: 0, ok: 0, err: 0, skip: 0 });
      if (r.st === "skip") b.skip++; else b.runs++;
      if (r.st === "ok") b.ok++; else if (r.st === "err") b.err++;
      b.cost += +r.cost || 0;
    }
    DB.monthly = m; DB.monthlySeeded = true; save();
  }
}

// ── 条件：充电 / 电量 / Wi-Fi ──
function readSys(f) { try { return fs.readFileSync(f, "utf8").trim(); } catch { return null; } }
async function deviceState() {
  const st = { charging: null, battery: null, wifi: null };
  try {
    const r = await privCall({ op: "device_status" }, 3000);
    if (r && r.ok !== false) {
      if (typeof r.charging === "boolean") st.charging = r.charging;
      if (Number.isFinite(+r.battery)) st.battery = +r.battery;
      if (typeof r.wifi === "boolean") st.wifi = r.wifi;
      else if (typeof r.network === "string") st.wifi = /wifi/i.test(r.network);
    }
  } catch {}
  if (st.battery == null) { const c = readSys("/sys/class/power_supply/battery/capacity"); if (c != null && /^\d+$/.test(c)) st.battery = +c; }
  if (st.charging == null) { const s = readSys("/sys/class/power_supply/battery/status"); if (s) st.charging = /^(Charging|Full)$/i.test(s); }
  return st;
}

// ── 记账 ──
const dayKey = (ms) => { const d = new Date(ms); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
// 每日预算用独立的日桶记，不依赖 RUNLOG：它只留最近 500 条（skip 也占名额），连续跳过后会把当天的
// 费用挤掉、预算重新放行（#119-3）。升级时用 RUNLOG 里今天的费用补个种，之后只由结束钩子累加。
{
  const k = dayKey(Date.now());
  if (DB.spent[k] == null) {
    const c = RUNLOG.filter((r) => dayKey(r.at) === k).reduce((s, r) => s + (r.cost || 0), 0);
    if (c > 0) DB.spent[k] = c;
  }
}
const spend = (ms, cost) => {
  if (!(cost > 0)) return;
  const k = dayKey(ms);
  DB.spent[k] = Math.round(((DB.spent[k] || 0) + cost) * 1e6) / 1e6;
  const cut = dayKey(Date.now() - 60 * 86400e3);
  for (const d of Object.keys(DB.spent)) if (d < cut) delete DB.spent[d];
};
const costToday = () => DB.spent[dayKey(Date.now())] || 0;
/** 脉络用：会话 → 所属定时任务 { id, name }。运行记录（留最近 500 条）+「同一个会话」任务的 lastSid，
 *  再往前的旧会话按名字「任务名 · 时间」认领；任务已删的只留名字（id 为 null） */
export function schedSessions() {
  const out = new Map(), put = (sid, t) => { if (sid && !out.has(sid)) out.set(sid, { id: t.id, name: t.name }); };
  for (const t of DB.tasks) put(t.lastSid, t);
  for (let i = RUNLOG.length - 1; i >= 0; i--) { const t = byId(RUNLOG[i].taskId); if (t) put(RUNLOG[i].sid, t); }
  for (const sid of DB.sids) {
    if (out.has(sid)) continue;
    const n = NAMES[sid] || "", t = DB.tasks.find((x) => n === x.name || n.startsWith(x.name + " · "));
    put(sid, t || { id: null, name: n.replace(/ · [\d-]+ [\d:]+$/, "") || "?" });
  }
  return out;
}
function addRun(rec, durable = false) {
  const before = RUNLOG;
  if (durable) RUNLOG = [...RUNLOG, rec]; else RUNLOG.push(rec);
  const saved = saveRuns();
  if (durable && !saved) { RUNLOG = before; return false; }
  // 月度聚合单独存：RUNLOG 只留最近 500 条，跳过也会占名额，月度统计会被截断（197-5.11）
  const k = monthKey(rec.at);
  const b = DB.monthly[k] || (DB.monthly[k] = { cost: 0, runs: 0, ok: 0, err: 0, skip: 0 });
  if (rec.st === "skip") b.skip++; else b.runs++;
  if (rec.st === "ok") b.ok++; else if (rec.st === "err") b.err++;
  b.cost = Math.round(((b.cost || 0) + (+rec.cost || 0)) * 1e6) / 1e6;
  save();
  publish({ type: "sched", op: "run", taskId: rec.taskId });
  return saved;
}

// pending 是计时器与队列的交接账本：每个任务最多等一个计划，身份是 (taskId, at)，不是本次启动的时间。
const HANDED_OFF = new WeakMap();   // occurrence → 是否已有开跑证据（false 只是已入队）
const OBSERVED = new WeakMap();   // 本进程内写失败重试仍按原派发理由；从盘上恢复的一律按错过处理
const matchesOccurrence = (o, sched) => sched?.taskId === o.taskId && sched.scheduledAt === o.at;
function retireOccurrence(o) {
  if (!DB.pending.includes(o)) return false;
  const before = DB.pending;
  DB.pending = before.filter((x) => x !== o);
  if (store()) { forgetRecoveryHandoff(o.taskId, o.at); return true; }
  DB.pending = before;
  return false;
}
function settleOccurrence(t, o, { ask = false, consumeSkip = false } = {}) {
  const { on, skipNext, skipAt } = t, missed = DB.missed;
  if (consumeSkip) { t.skipNext = false; t.skipAt = 0; }
  if (t.freq?.kind === "once" && t.nextAt == null) t.on = false;
  const added = ask && !missed.some((m) => m.taskId === o.taskId && m.at === o.at);
  if (added) DB.missed = [...missed, { taskId: o.taskId, at: o.at }];
  if (!retireOccurrence(o)) { Object.assign(t, { on, skipNext, skipAt }); DB.missed = missed; return false; }
  if (added) publish({ type: "sched", op: "missed" });
  return true;
}
function settleHandoff(o, t, started) {
  // 已开跑的一次性计划交接完即收口；只是排进队列的仍等用户放行或删除。
  return started && t ? settleOccurrence(t, o) : retireOccurrence(o);
}
function skipOccurrence(t, o, msg, consumeSkip = false) {
  if (!DB.pending.includes(o)) return;
  // 日志先写；若进程在销账前退出，以计划时刻去重，不把已经跳过的计划再补跑。
  const already = RUNLOG.some((r) => r.taskId === o.taskId && r.scheduledAt === o.at);
  if (already || addRun({ taskId: o.taskId, at: o.at, scheduledAt: o.at, st: "skip", msg }, true)) settleOccurrence(t, o, { consumeSkip });
}
function note(t, title, text, sessionId, ok) { publish({ type: "sched_note", taskId: t.id, title, text: String(text || "").slice(0, 200), sessionId: sessionId || null, ok: !!ok }); }

// 这个任务跑起来会用哪家：直接用 run.mjs 的 pickProvider，入参和下面 enqueue 的一致——
// 以前这里抄了一份优先级，少了「会话钉的」那层：项目默认 API、接着的会话钉了官方账户时，门禁放行了、实际用订阅跑（审查 v0.5.20 03-013）
const taskItem = (t) => ({ projectId: t.projectId && projectById(t.projectId) ? t.projectId : null, sessionId: t.session === "same" && t.lastSid ? t.lastSid : null, provider: t.provider || null });
const usesLogin = (t) => { try { return isLoginMode(pickProvider(taskItem(t)).P); } catch { return false; } };

// ── 跑一次 ──
const NULL_AT = new Map();  // 排不出下次时间的任务上次重算的时刻
const MANUAL = new Set();   // 手动「立刻跑一次」还没落到队列里的任务
const RUNNING = new Map();   // key → { taskId, startedAt, attempt, trial }
let keyN = 0;
/** 在跑 / 排着的任务。排队中的条目被用户在队列里 ✕ 掉（或清空）时没有结束钩子来删它：
 *  队列和运行里都已找不到的就清掉，不然任务一直显示「在跑」、到点不关、手动跑一直 409（DeepSeek 复核 中-1） */
function runningNow() {
  const alive = new Set();
  for (const x of [...QUEUE, ...RUNS.values()]) if (x.sched && x.sched.key) alive.add(x.sched.key);
  for (const k of [...RUNNING.keys()]) if (!alive.has(k)) RUNNING.delete(k);
  const out = [...RUNNING.values()];
  // 正在 30 分钟排队窗口里的也要算「在跑」：否则界面看不到、手动「立刻跑一次」也不会 409（审查 11-05）
  for (const id of WAITING) if (!out.some((x) => x.taskId === id)) out.push({ taskId: id, startedAt: Date.now(), waiting: true });
  return out;
}
const WAITING = new Set();   // 到点了、正排队等别的对话跑完的任务 id：计时别把它当成「没排上 / 时间已过」（审查 B17）
async function fire(t, { reason = "due", attempt = 0, trial = false, occurrence, origin, retryReceipt,
  preserveOnce = reason === "manual" && !trial && t.freq?.kind === "once" && Number.isFinite(t.nextAt) && t.nextAt > Date.now() } = {}) {
  if (trial) return fireNow(t, { reason, attempt, trial, preserveOnce, origin, retryReceipt });
  // 同一个任务已经有一个到点等待者时不再叠一个：排期间隔 ≤30 分钟时，每个新计划时刻都会进 fireNow 的忙等，
  // 阻塞结束后同一任务会被连续执行多次（审查 11-05）
  // F-6：去重本身是对的，但这次计划不能静默丢掉：记一条 skip 运行记录，用户才能查到为什么没跑。
  if (WAITING.has(t.id)) { log(`⏭ 定时任务「${t.name}」已在排队，跳过这次重复入队`); addRun({ taskId: t.id, at: Date.now(), st: "skip", msg: tz("已在排队，跳过这次重复执行") }); return null; }
  WAITING.add(t.id);
  try { return await fireNow(t, { reason, attempt, trial, occurrence, preserveOnce, origin, retryReceipt }); } finally { WAITING.delete(t.id); }
}
async function fireNow(t, { reason, attempt, trial, occurrence, preserveOnce, origin, retryReceipt }) {
  // preserveOnce 随 RUNNING、队列项和 DB.retries 传递：未来 once 的手动轮及其每次重试都只是额外投递，不消费原计划。
  // freq/nextAt 快照另用于识别运行中或重试等待中改期；旧轮不能关掉刚保存的新 once 计划。
  const source = origin || { freq: t.freq, nextAt: t.nextAt };
  const ctx = { taskId: t.id, reason, attempt, trial, preserveOnce: !!preserveOnce,
    freq: isObj(source.freq) ? { ...source.freq } : source.freq, nextAt: source.nextAt, epoch: cancelEpoch(t) };   // 在第一次 await 之前拍下
  // MARK 已写入、retry 销账前崩溃时，恢复收据和恢复队列可能同时存在。无论二者恢复顺序如何，
  // 已在队列里的同一来源轮就是持久交接证据；返回正常去重 null，由调用方销收据，失败仍会重排而不是再投一条。
  if (retryReceipt && QUEUE.some((q) => sameRetryHandoff(q, t.id, source, preserveOnce))) return null;
  const skip = (msg, consumeSkip = false) => {
    log(`⏭ 定时任务「${t.name}」跳过：${msg}`);
    if (occurrence) skipOccurrence(t, occurrence, msg, consumeSkip);
    else if (!trial) addRun({ taskId: t.id, at: Date.now(), st: "skip", msg });
  };
  const skipIfCancelled = () => {
    if (occurrence && !DB.pending.includes(occurrence)) return true;
    const why = skipBeforeStart(byId(t.id) === t ? t : null, ctx);
    if (why) skip(why);
    return !!why;
  };
  // 指定的接口删了：不悄悄换成全局默认那家跑（全局可能是订阅账户，任务内容不该换家发出去）。
  // 放在最前：回落到订阅后下面「订阅账户默认关闭」会先挡住，可报的原因不对，打开了订阅也就挡不住了
  if (t.provider && !providerById(t.provider)) {
    skip(tz("任务指定的接口已经删掉了：编辑任务重新选个接口"));
    if (!trial) note(t, tz("定时任务已跳过"), tz("「{n}」指定的接口已经删掉了：编辑任务重新选个接口", { n: t.name }), null, false);
    return;
  }
  const projDef = t.projectId && projectById(t.projectId) ? projectDefaults(projectById(t.projectId)) : null;
  const lost = lostProvider(taskItem(t), t.session === "same" && t.lastSid ? t.lastSid : null, projDef);
  if (lost) {
    skip(lost);
    if (!trial) note(t, tz("定时任务已跳过"), lost, null, false);
    return;
  }
  // 每日预算也管试跑：以前试跑跳过这道检查、花掉的钱也不进 DB.spent（197-5.10）
  if (DB.dailyBudget > 0 && costToday() >= DB.dailyBudget) {
    skip(tz("今天的花费已到上限"));
    if (!trial) note(t, tz("定时任务已跳过"), tz("「{n}」：今天的花费已到上限", { n: t.name }), null, false);
    return;
  }
  if (!trial) {
    if (t.until?.kind === "date") {
      const end = localDate(t.until.date);
      // 兼容旧盘上已经存在的非法日期：失败关闭，不允许 Invalid Date 的比较结果让任务永不过期。
      if (!end) { t.on = false; refreshNext(t); save(); return skip(tz("到期日无效，任务已关")); }
      end.setHours(23, 59, 59, 999);
      if (Date.now() > end.getTime()) { t.on = false; refreshNext(t); save(); return skip(tz("已过有效期，任务已关")); }
    }
    if (t.skipNext && reason === "due" && (!t.skipAt || t.skipAt <= (occurrence?.at ?? t.nextAt))) {
      if (!occurrence) { t.skipNext = false; t.skipAt = 0; save(); }
      return skip(tz("按设置跳过这一次"), true);
    }
    if (usesLogin(t) && !DB.allowLogin) {
      skip(tz("用订阅账户跑定时任务默认关闭"));
      note(t, tz("定时任务已跳过"), tz("「{n}」要用订阅账户跑：到定时任务页底部「订阅账户」里打开（无人值守使用以 Anthropic 条款为准），或给任务换一个用 API Key 的接口", { n: t.name }), null, false);
      return;
    }
    const c = t.cond || {};
    if (c.wifi || c.charging || c.battery) {
      const st = await deviceState();
      // 判断不了（老版本 App、Priv 不通）也不跑：Wi-Fi、充电、电量保护条件一律宁可错过一次，不误触发（#108 09-001）
      if (c.wifi && st.wifi !== true) return skip(st.wifi === false ? tz("没连 Wi-Fi") : tz("判断不了是不是连着 Wi-Fi"));
      if (c.charging && st.charging !== true) return skip(st.charging === false ? tz("没在充电") : tz("判断不了是不是在充电"));
      if (c.battery && (st.battery == null || st.battery < c.battery)) return skip(st.battery == null ? tz("判断不了当前电量") : tz("电量 {b}%，低于 {m}%", { b: st.battery, m: c.battery }));
    }
  }
  // 并行槽和 queue.pump 用同一口径：idle 轮与队列中可立即起跑的未阻塞车道一并算占槽（A-07 + S-5 / P2-8a）
  const busySlots = () => RUNS.size + runnableQueueCount();
  const busy = busySlots() >= maxParallel();
  if (busy && !trial) {
    if (t.busy === "skip") return skip(tz("有对话在跑"));
    if (t.busy !== "run") {
      // 排队：每 30 秒看一次，最多等 30 分钟
      const deadline = Date.now() + 30 * 60000;
      while (busySlots() >= maxParallel()) {
        if (Date.now() > deadline) return skip(tz("有对话在跑，排队 30 分钟仍没轮到"));
        if (skipIfCancelled()) return;
        await new Promise((r) => setTimeout(r, 30000));
      }
    }
  }
  // 忙等醒来时槽可能刚空，或前面异步查过设备状态；真正入队前再核一次（B16）。
  if (skipIfCancelled()) return;
  const p = t.projectId ? projectById(t.projectId) : null;
  // 项目删了：不悄悄退回工作区跑（「可以改项目目录里的文件」到了工作区就是能改工作区，#178-7）
  if (t.projectId && !p) {
    skip(tz("任务所在的项目已经删掉了：编辑任务重新选个项目"));
    if (!trial) note(t, tz("定时任务已跳过"), tz("「{n}」所在的项目已经删掉了：编辑任务重新选个项目", { n: t.name }), null, false);
    return;
  }
  // 项目记录还在、目录没了（改名/拔卡/被删）：run.cwdOf 会静默回落到工作区，权限和型号却还按项目套（195-K.1）。
  // 这里挡下来，别让任务在用户没选过的目录里跑
  if (p) {
    let isDir = false; try { isDir = fs.statSync(p.path).isDirectory(); } catch {}
    if (!isDir) {
      skip(tz("任务所在的项目目录已经不在了：编辑任务重新选个项目或目录"));
      if (!trial) note(t, tz("定时任务已跳过"), tz("「{n}」所在的项目目录已经不在了：编辑任务重新选个项目或目录", { n: t.name }), null, false);
      return;
    }
  }
  // 接着同一个对话、可那个对话已经删了：--resume 必失败（每次到点都失败、重试也一样，#173-3）。
  // 放下它，这次新开一个；任务详情里标出来
  if (!trial && t.session === "same" && t.lastSid) {
    const at = sessionPresence(t.lastSid);
    if (at === "unreadable") return skip(tz("读取历史失败：{msg}", { msg: "I/O" }));
    if (at === "missing") {
      log(`⏰ 定时任务「${t.name}」接着的对话 ${t.lastSid} 已不在，这次新开一个`);
      t.lostSid = t.lastSid; t.lastSid = null; save();
    }
  }
  const perm = t.perm === "proj" ? { permissionMode: "acceptEdits" }
    : t.perm === "custom" ? { permissionMode: "default", allowedTools: capList(String(t.tools || "").split(/[,，\n]/).map((x) => x.trim()).filter(Boolean), 200, 512, 8192) }
    : { permissionMode: "default", disallowedTools: ["Edit", "Write", "MultiEdit", "NotebookEdit"] };
  let message = String(t.prompt || "").trim();
  if (t.carryLast && t.session !== "same") {
    const last = [...RUNLOG].reverse().find((r) => r.taskId === t.id && r.st === "ok" && r.full);
    if (last) message = `${tz("（上一次的结果，供参考）")}\n${last.full}\n\n---\n\n${message}`;
  }
  const key = "s" + Date.now().toString(36) + (++keyN);
  RUNNING.set(key, { ...ctx, startedAt: Date.now() });
  const item = enqueue({
    internal: true, message, projectId: p ? p.id : null,
    sessionId: !trial && t.session === "same" && t.lastSid ? t.lastSid : null,
    model: t.model || null, effort: t.effort || null, provider: t.provider || null, ...perm,
    unattended: true, timeoutMs: Math.max(1, +t.limitMin || 15) * 60000, limitCost: +t.limitCost || 0,
    sched: { taskId: t.id, key, ...(trial ? { trial: true } : {}), ...(preserveOnce ? { preserveOnce: true } : {}),
      ...(reason === "retry" ? { origin: { freq: isObj(ctx.freq) ? { ...ctx.freq } : ctx.freq, nextAt: ctx.nextAt } } : {}),
      ...(occurrence ? { scheduledAt: occurrence.at } : {}) },
  }, occurrence ? (() => retireOccurrence(occurrence)) : retryReceipt ? (() => dropPersistedRetry(retryReceipt.taskId, retryReceipt)) : null,
  { requireDurable: !trial });
  if (!item) { RUNNING.delete(key); return retryReceipt ? RETRY_HANDOFF_FAILED : null; }   // 持久交接失败：保留计划/重试收据，由 timer 或下一次 tick 重试
  log(`⏰ 定时任务「${t.name}」开跑（${reason}${trial ? "，试跑" : ""}）`);
  if (!trial) { t.lastFiredAt = Date.now(); save(); }
  return item;
}

// 入队之后、真开跑之前任务被删 / 被关：不跑了，记一笔跳过（DeepSeek 复核 中-2；入队前那道见 fireNow）
START_GUARDS.push((q, { dryRun = false } = {}) => {
  if (!q.sched) return true;
  const t = byId(q.sched.taskId);
  let ctx = RUNNING.get(q.sched.key);
  // 重启恢复的队列全挂起，不会自动到达这里。用户点放行时按独立投递重建上下文（#132），不当成旧 due。
  if (!ctx && t) {
    // retry 已入队后重启也能从 q.sched.origin 还原来源轮；不能拿恢复时的 current 计划冒充旧轮快照。
    const origin = isObj(q.sched.origin) ? q.sched.origin : { freq: t.freq, nextAt: t.nextAt };
    ctx = { taskId: t.id, startedAt: Date.now(), attempt: 0, trial: !!q.sched.trial, preserveOnce: !!q.sched.preserveOnce, reason: "recovered",
      freq: isObj(origin.freq) ? { ...origin.freq } : origin.freq, nextAt: origin.nextAt, epoch: cancelEpoch(t) };
    if (!dryRun) RUNNING.set(q.sched.key, ctx);
  } else if (ctx && wasResumed(q)) {
    // 用户明确放行了一个挂起项；普通提到队首不算新的手动投递。只读计数用副本得到同一判定，不改实际上下文。
    if (dryRun) ctx = { ...ctx, reason: "manual" }; else ctx.reason = "manual";
  }
  const reject = (why, notification = null) => {
    if (dryRun) return false;
    RUNNING.delete(q.sched.key);
    log(`⏭ 定时任务${t ? "「" + t.name + "」" : ""}跳过：${why}`);
    if (t) addRun({ taskId: t.id, at: Date.now(), st: "skip", msg: why });
    if (notification) note(t, tz("定时任务已跳过"), notification, null, false);
    return false;
  };
  const why = skipBeforeStart(t, ctx);
  if (why) return reject(why);
  if (ctx.trial) return true;
  // 排队期间会话可能被改钉到官方账户：真开跑前按这一条实际会用的那家再核一次订阅许可
  if (!DB.allowLogin && (() => { try { return isLoginMode(pickProvider(q).P); } catch { return false; } })()) {
    const msg = tz("用订阅账户跑定时任务默认关闭");
    return reject(msg, tz("「{n}」要用订阅账户跑：到定时任务页底部「订阅账户」里打开（无人值守使用以 Anthropic 条款为准），或给任务换一个用 API Key 的接口", { n: t.name }));
  }
  // 排队期间别的任务可能把当天预算花完了：真开跑前再核一次（#119-2）
  if (DB.dailyBudget > 0 && costToday() >= DB.dailyBudget) {
    const msg = tz("今天的花费已到上限");
    return reject(msg, tz("「{n}」：今天的花费已到上限", { n: t.name }));
  }
  return true;
});

// 网关连同那一轮被系统结束：END_HOOKS 没机会跑，运行记录里就像这次没发生过，「接着同一个对话」的下一次也接不上（195-AA.3）。
// 启动恢复时补记一次失败运行，接着的对话写回 lastSid。按 run id 去重：标记没删掉、下次启动又给一遍时不重复记
RECOVER_HOOKS.push((runs, evidence) => {
  // 队列先落盘、pending 还未销账时退出：以交接证据为准，不能再补跑。原队列依然按旧规则挂起。
  const started = [...(evidence?.runs || runs), ...INTERRUPTED].map((r) => r.sched);
  const queued = (evidence?.queue || []).map((q) => q.sched);
  for (const s of evidence?.handoffs || []) (s.started ? started : queued).push(s);
  const keep = [];
  for (const o of DB.pending) {
    const didStart = started.some((s) => matchesOccurrence(o, s));
    if (!didStart && !queued.some((s) => matchesOccurrence(o, s))) continue;
    HANDED_OFF.set(o, didStart);
    // 销账写失败时请队列保留交接证据，即使相应的中断卡/队列项随后被清掉也不能自动补跑。
    if (!settleHandoff(o, byId(o.taskId), didStart)) keep.push({ taskId: o.taskId, scheduledAt: o.at, started: didStart });
  }
  for (const r of [...runs, ...INTERRUPTED]) {
    if (!r.sched || !r.sched.taskId || r.sched.trial) continue;
    const t = byId(r.sched.taskId);
    if (!t) continue;
    // 已经交给队列并开始的一次性计划，保留中断结果，不再另记成「时间已过」。
    const when = r.sched.scheduledAt;
    const once = Number.isFinite(when) && t.on && t.freq?.kind === "once" && t.nextAt == null && !DB.pending.some((o) => o.taskId === t.id && o.at !== when);
    if (once) t.on = false;
    if (RUNLOG.some((x) => x.runId === r.id)) { if (once) save(); continue; }
    log(`⏰ 定时任务「${t.name}」上一轮被系统结束，记一次失败`);
    // 时间记这一轮开始的时候；时长不知道（停机那段不能算进去），不写
    addRun({ taskId: t.id, at: r.startedAt || Date.now(), st: "err", msg: tz("网关被系统结束，这一轮没跑完"), runId: r.id, sid: r.sessionId || null, attempt: 0 });
    if (r.sessionId && t.session === "same") { t.lastSid = r.sessionId; delete t.lostSid; save(); }
  }
  return keep;
});

// 会话进了回收站：接着它的任务放下 lastSid，详情里标「原来的对话已删除」，下一次新开（#173-3）
TRASH_HOOKS.push((id) => {
  const before = [];
  for (const t of DB.tasks) if (t.lastSid === id) { before.push([t, t.lostSid]); t.lostSid = id; t.lastSid = null; }
  if (!before.length) return;
  // 回收站依据钩子的结果决定是否完成。写失败后保留重试依据，别把内存里的修改当成已落盘。
  if (!store()) {
    for (const [t, lostSid] of before) { t.lastSid = id; if (lostSid === undefined) delete t.lostSid; else t.lostSid = lostSid; }
    throw new Error(tz("没保存上：存储满了或没有权限"));
  }
  publish({ type: "sched", op: "edit" });
});

// 一轮结束：记运行记录、改会话名、通知、重试
END_HOOKS.push((run, f) => {
  if (!run.sched) return;
  const ctx = RUNNING.get(run.sched.key); RUNNING.delete(run.sched.key);
  if (!ctx) return;
  const t = byId(run.sched.taskId), cost = Number(f.costRaw || f.costUsd || 0);
  // 跑着的时候任务被删了：已经花掉的钱照样记进当天的预算日桶，不然后面的任务会在超额以后继续跑（#149-1）。
  // 试跑也记（197-5.10）
  if (!t) { if (cost > 0) { spend(ctx.startedAt, cost); save(); } return; }
  const userStopped = run.userStopped === true;
  const dur = Date.now() - ctx.startedAt;
  const text = String(f.finalText || "").trim();
  let st = "ok", msg = text.split("\n").find((l) => l.trim()) || tz("（没有回复）");
  const over = run.overBudget || (t.limitCost > 0 && cost > t.limitCost);
  if (run.timedOut) { st = "err"; msg = tz("超过时长上限 {m} 分钟，已停", { m: t.limitMin || 15 }); }
  else if (run.overBudget) { st = "err"; msg = tz("花费 ${c}，超过单次上限 ${m}", { c: cost.toFixed(2), m: t.limitCost }); }
  else if (run.aborted || userStopped) { st = "err"; msg = tz("被停止"); }
  else if (f.failed || f.isError) { st = "err"; msg = text || tz("出错了"); }
  else if (t.limitCost > 0 && cost > t.limitCost) { st = "err"; msg = tz("花费 ${c}，超过单次上限 ${m}", { c: cost.toFixed(2), m: t.limitCost }); }
  if (run.denied?.length && st === "ok") msg += "  " + tz("（拒绝了 {n} 次要确认的操作）", { n: run.denied.length });
  const sid = run.sessionId || null;
  if (sid) {
    const d = new Date(ctx.startedAt), stamp = `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    // 试跑是新对话：用带时间的名字，也不写回任务的 lastSid（#119-4）。
    // 用户手动改过名的不覆盖：只改「还是任务名 / 任务名 · 时间」的（195-A.4）
    const want = t.session === "same" && !ctx.trial ? t.name : `${t.name} · ${stamp}`;
    const cur = NAMES[sid];
    if (!cur || cur === t.name || cur.startsWith(t.name + " · ")) { NAMES[sid] = want; saveNames(); }
    if (!DB.sids.includes(sid)) DB.sids.push(sid);
    if (DB.sids.length > 2000) DB.sids = DB.sids.slice(-2000);   // 只增不减（200-6-05）
    if (t.session === "same" && !ctx.trial) { t.lastSid = sid; delete t.lostSid; }
  }
  // 试跑花的钱也进日桶（197-5.10），再走原来的通知/提前返回
  spend(ctx.startedAt, cost); save();
  if (ctx.trial) { note(t, tz("试跑完成"), msg, sid, st === "ok"); return; }
  // 主动停止也取消已经离开 timer、还在等待槽位的旧自动投递；不影响下一个正常计划时刻。
  if (userStopped) { cancelPending(t); dropPending(t); }
  else if (st === "ok") cancelRetry(t.id);
  // 在 once / count 的自动关停前区分「本就关着的任务」和「因 once/count 自动关停、仍允许收尾重试的最后一轮」（C-06）。
  const autoOffRetry = ctx.reason === "retry" && !ctx.preserveOnce && ((t.freq?.kind === "once") || (t.until?.kind === "count" && (t.runsDone || 0) >= (+t.until.count || 1)));
  const wasOn = !!t.on;
  const mayRetry = !userStopped && ctx.epoch === cancelEpoch(t) && !paused(t) && (wasOn || autoOffRetry);
  // 不存成对话：这次的会话随后进回收站。运行记录和通知就别再指向它了（点了只会 404，#173-1）；完整结果看 full（#173-2）。
  // 接着同一个对话的不回收：下一次还要接着它，回收了就 --resume 失败（#173-3）。
  // 失败轮次也算：saveSession=false 说好的「只留运行记录」，以前失败时仍把会话留在主列表（197-2.5）
  const drop = !!sid && t.saveSession === false && t.session !== "same";
  addRun({ taskId: t.id, at: ctx.startedAt, st, msg: msg.slice(0, 300), full: text.slice(0, 2000), cost, dur, sid: drop ? null : sid, attempt: ctx.attempt });
  t.runsDone = (t.runsDone || 0) + 1;
  if (t.until?.kind === "count" && t.runsDone >= (+t.until.count || 1)) t.on = false;
  // 未来 once 的手动轮及其重试不消费原计划。非保留轮若运行中换了 freq / 排出新的未来时刻，也只收尾旧轮，不关新计划。
  const onceRescheduled = t.freq?.kind === "once" && (ctx.freq?.kind !== "once" || ctx.freq.date !== t.freq.date || ctx.freq.time !== t.freq.time
    || (t.nextAt != null && t.nextAt !== ctx.nextAt && t.nextAt > ctx.startedAt));
  if (t.freq?.kind === "once" && !ctx.preserveOnce && !onceRescheduled) t.on = false;
  const turnedOffNow = wasOn && !t.on;
  // 正常 due 已在 tick 中推进 nextAt；手动轮收尾绝不能替尚未交接的旧 occurrence 再推进一次。
  // 只有自动关停或确实没有下次时刻时才需要重算（once/count 的收尾重试语义保持不变）。
  if (!t.on || t.nextAt == null) refreshNext(t);
  save();
  if (drop) { try { trashSession(sid); } catch {} }
  // 通知：每次 / 只在失败时 / 只在有发现时（回复不是那句固定的话）/ 不通知
  const found = !t.quiet || text.replace(/[\s。.!！]/g, "") !== String(t.quiet).replace(/[\s。.!！]/g, "");
  const want = t.notify === "none" ? false : t.notify === "fail" ? st !== "ok" : t.notify === "found" ? (st !== "ok" || found) : true;
  if (want) note(t, st === "ok" ? tz("定时任务完成：{n}", { n: t.name }) : tz("定时任务没成：{n}", { n: t.name }), msg, drop ? null : sid, st === "ok");
  // 超了花费上限不重试：重试就是再花一遍（#98 03-010）；已停用任务（非本轮 once/count 自动关停）绝不排重试（C-06）
  if (st === "err" && mayRetry && !over && ctx.attempt < (+t.retry || 0) && (t.on || turnedOffNow || autoOffRetry)) {
    scheduleRetry(t.id, ctx.attempt + 1, 2 * 60000, { allowAutoOff: turnedOffNow || autoOffRetry, preserveOnce: !!ctx.preserveOnce,
      origin: { freq: ctx.freq, nextAt: ctx.nextAt } });
  }
});

// ── 计时 ──
const skipsOccurrence = (t, o) => t.skipNext && (!t.skipAt || t.skipAt <= o.at);
function dispatchOccurrence(t, o, missed) {
  if (missed) {
    log(`⏰ 定时任务「${t.name}」错过 ${new Date(o.at).toLocaleString()}（${t.missed || "ask"}）`);
    const consumeSkip = skipsOccurrence(t, o);
    if (t.missed === "skip") return skipOccurrence(t, o, tz("错过了（当时应用没在跑），按设置跳过"), consumeSkip);
    if (t.missed !== "run") return settleOccurrence(t, o, { ask: true });
    if (consumeSkip) return skipOccurrence(t, o, tz("按设置跳过这一次"), true);
  }
  fire(t, { reason: missed ? "missed" : "due", occurrence: o }).catch((e) => log("定时任务投递出错：" + e.message));
}
/** alarmAt：外壳的系统闹钟响时带的计划时刻（没有 = 0）。Doze 把它推迟了几分钟时，这次计划照常执行（0.6.9 审计 13-04） */
function tick(alarmAt = 0) {
  const now = Date.now();
  followSysTz(now);
  const gap = DB.lastTick ? now - DB.lastTick : 0;
  let occurrenceWriteFailed = false;
  // 启动恢复的挂起队列没有 RUNNING 上下文，仍算已交接，别把一次性任务误报成过期。
  const live = new Set([...runningNow().map((x) => x.taskId), ...QUEUE.map((q) => q.sched?.taskId), ...[...RUNS.values()].map((r) => r.sched?.taskId)]);
  const carried = new Set(DB.pending.map((o) => o.taskId));
  for (const o of DB.pending) {
    if (WAITING.has(o.taskId)) continue;
    const t = byId(o.taskId);
    if (!t) { retireOccurrence(o); continue; }
    const didStart = HANDED_OFF.get(o) || [...RUNS.values(), ...INTERRUPTED].some((x) => matchesOccurrence(o, x.sched));
    if (didStart || HANDED_OFF.has(o) || QUEUE.some((q) => matchesOccurrence(o, q.sched))) settleHandoff(o, t, didStart);
    else if (RUNLOG.some((r) => r.taskId === o.taskId && r.scheduledAt === o.at)) settleOccurrence(t, o, { consumeSkip: skipsOccurrence(t, o) });
    else if (o.duplicate) skipOccurrence(t, o, tz("上一轮仍在运行，跳过这次重复执行"));
    else if (!t.on || paused(t)) retireOccurrence(o);
    else dispatchOccurrence(t, o, OBSERVED.get(o) ?? true);
  }
  for (const t of DB.tasks) {
    if (!t.on) continue;
    if (carried.has(t.id)) {
      // 与原来的等待窗口一样：阻塞期间不累积第二次计划；但这次到点也不能静默丢掉——
      // 走 fire()，它在 WAITING 时只记一条 skip 运行记录（F-6），不叠加新计划、不入队。
      // refreshNext 已把 nextAt 推到未来，所以每到点只记一条，不会每拍重复记。
      if (WAITING.has(t.id) && t.nextAt != null && t.nextAt <= now) {
        fire(t, { reason: "due" }).catch((e) => log("定时任务投递出错：" + e.message));
        refreshNext(t, now);
      }
      continue;
    }
    if (t.nextAt == null) {
      // 正排队或正在跑：只跑一次的任务这时 nextAt 已是空的，别当成「时间已过」把它关掉记一笔跳过（审查 B17）
      if (WAITING.has(t.id) || live.has(t.id)) continue;
      // 只跑一次、时间已过还没跑过：关掉并记一笔，免得界面一直显示启用却永远不跑（审查 v0.5.3 B7）。
      // 暂停过（pausedUntil 留着旧值）也要能关，以前它永远不等于 0，任务就永远关不掉（200-16-05）
      if (t.freq?.kind === "once" && (!t.pausedUntil || t.pausedUntil <= now)) { t.on = false; t.pausedUntil = 0; addRun({ taskId: t.id, at: now, st: "skip", msg: tz("只跑一次的时间已过，任务已关") }); continue; }
      // 排不出下次的（如 2 月 31 日）每 30 秒重算一遍要扫满一年：一小时看一次就够
      if (now - (NULL_AT.get(t.id) || 0) < 3600e3) continue;
      NULL_AT.set(t.id, now); refreshNext(t, now); continue;
    }
    if (t.nextAt > now) continue;
    const late = now - t.nextAt;
    // 这次闹钟正是按这个计划时刻叫醒的：Doze 推迟几分钟（精确闹钟在深睡里也会被系统押后）不等于应用没在跑，
    // 按到点执行（0.6.9 审计 13-04）。推迟超过 30 分钟多半是关机 / 强制停止前留下的旧闹钟，仍按错过处理
    const byAlarm = alarmAt > 0 && t.nextAt === alarmAt && late <= 30 * 60000;
    if (byAlarm && late > 3 * 60000) log(`⏰ 定时任务「${t.name}」的闹钟被系统推迟了 ${Math.round(late / 60000)} 分钟，仍按到点执行`);
    // 晚了 3 分钟以上：应用没在跑 / 机器睡死了 —— 按「错过了」的设置来，不默默补跑
    const missed = !byAlarm && (late > 3 * 60000 && gap > 3 * 60000 || late > 15 * 60000);
    const o = { taskId: t.id, at: t.nextAt, ...(live.has(t.id) ? { duplicate: true } : {}) };
    refreshNext(t, now);
    // 已在排队等上一轮（手动跑起的火、还没建收据）：这次到点同样不叠加新计划，
    // 但要留一条 skip 记录（F-6），不能静默丢掉；nextAt 已推到未来，每到点只记一条。
    if (WAITING.has(t.id)) { fire(t, { reason: "due" }).catch((e) => log("定时任务投递出错：" + e.message)); continue; }
    // 新计划收据和 nextAt 在同一次原子写中提交，失败不推进、不投递，也不报新的闹钟时刻。
    DB.pending.push(o);
    if (!store()) { DB.pending.pop(); t.nextAt = o.at; occurrenceWriteFailed = true; continue; }
    // RUNNING/RUNS 中同任务的上一轮也算 live，不能只看 WAITING。duplicate 随 occurrence 一并持久化：
    // 即使 skip 日志暂时写不进去，下一拍/重启后也只能补记 skip，不能把这次重复计划再投出去。
    if (o.duplicate) { skipOccurrence(t, o, tz("上一轮仍在运行，跳过这次重复执行")); continue; }
    OBSERVED.set(o, missed);
    dispatchOccurrence(t, o, missed);
  }
  // 收据没写上，本拍还没处理完。保留上次 tick，否则短暂写错会把「错过/询问」变成新的到点执行。
  if (!occurrenceWriteFailed) DB.lastTick = now;
  save();
}
// F-7 启动恢复：把盘上待执行的失败重试重新排上（任务已删的丢弃；已过期的立即排）。
// 主端口就绪后由 startSched 调一次；内存里已有同任务定时器时保留其收据，不重复排也不误销账。
function restoreRetries() {
  if (!DB.retries?.length) return;
  const list = [...DB.retries];
  for (const r of list) {
    if (RETRY.has(r.taskId) || !DB.retries.includes(r)) continue;
    const t = byId(r.taskId);
    if (!t) { DB.retries = DB.retries.filter((x) => x !== r); continue; }
    const origin = Object.hasOwn(r, "freq") || Object.hasOwn(r, "nextAt") ? { freq: r.freq, nextAt: r.nextAt } : undefined;
    scheduleRetry(r.taskId, +r.attempt || 1, Math.max(0, +r.at - Date.now()), { allowAutoOff: !!r.allowAutoOff, preserveOnce: !!r.preserveOnce, origin });
  }
  save();
}
let schedStarted = false;
/** 只在主端口 listening 后启动：重复网关的 import/退出不能恢复重试、投递队列或改写另一实例的闹钟。 */
export function startSched() {
  if (schedStarted) return;
  schedStarted = true;
  restoreRetries();
  if (LIVE) setTimeout(guarded("sched 首次 tick", () => { tick(); setInterval(guarded("sched tick", tick), 30000); }), 5000);
}

// ── 校验 / 整理前端交来的任务 ──
const KINDS = ["daily", "weekly", "monthly", "every", "once", "cron"];
function clean(b, old = {}) {
  const t = { ...old };
  const s = (k, n = 200) => { if (typeof b[k] === "string") t[k] = b[k].trim().slice(0, n); };
  s("name", 60); s("prompt", 8000); s("tools", 500); s("model", 80); s("effort", 20); s("provider", 40); s("quiet", 60);
  if ("projectId" in b) t.projectId = b.projectId && projectById(b.projectId) ? b.projectId : null;
  if (b.freq && KINDS.includes(b.freq.kind)) {
    const f = b.freq, o = { ...(isObj(old.freq) ? old.freq : {}), kind: f.kind };   // F-5：部分 PATCH 未给的字段沿用 old.freq，别整体丢掉
    // 以前非法字段逐项静默丢掉：monthly 29–31 变成 1 号、weekly 空/小数永不跑、daily 99:99 归一成错时间（200-16-04）。
    // 只校验给了的字段，没给的那项仍沿用 old / 默认
    if ("time" in f) { if (!hmOk(f.time)) throw new Error(tz("时间要填 0–23 时、0–59 分")); o.time = f.time; }
    if ("days" in f) {
      if (!Array.isArray(f.days) || !f.days.length || !f.days.every((x) => Number.isInteger(+x) && +x >= 1 && +x <= 7))
        throw new Error(tz("星期要选 1–7 之间的整数值，至少一天"));
      o.days = [...new Set(f.days.map(Number))].sort((a, b2) => a - b2);
    }
    if ("day" in f) {
      if (f.day !== "last" && !(Number.isInteger(+f.day) && +f.day >= 1 && +f.day <= 31)) throw new Error(tz("每月几号要填 1–31 或「最后一天」"));
      o.day = f.day === "last" ? "last" : +f.day;
    }
    if ("hours" in f) { if (!(Number.isInteger(+f.hours) && +f.hours >= 1 && +f.hours <= 24)) throw new Error(tz("每隔几小时要填 1–24 的整数")); o.hours = +f.hours; }
    if ("from" in f) { if (!hmOk(f.from)) throw new Error(tz("开始时间要填 0–23 时、0–59 分")); o.from = f.from; }
    if ("to" in f) { if (!hmOk(f.to)) throw new Error(tz("结束时间要填 0–23 时、0–59 分")); o.to = f.to; }
    if (f.kind === "every" && o.from && o.to) {
      const [a, b] = hm(o.from), [c, d] = hm(o.to);
      // 22:00–02:00 这种跨午夜窗口在 nextAt 的每日循环里永远不命中：保存时就拒绝，别存下一个永不跑的任务
      if (a * 60 + b > c * 60 + d) throw new Error(tz("「每隔几小时」的开始时间要早于结束时间；跨午夜请拆成两个任务"));
    }
    if (f.kind === "once") {
      if (!dateOk(f.date)) throw new Error(tz("只跑一次要填一个真实有效的日期"));
      o.date = f.date;
    } else if ("date" in f) { if (!dateOk(f.date)) throw new Error(tz("日期格式是真实有效的 YYYY-MM-DD")); o.date = f.date; }
    if (f.kind === "cron") {
      if (typeof f.cron !== "string" || !f.cron.trim()) throw new Error(tz("cron 表达式要填五段：分 时 日 月 周"));
      parseCron(f.cron); o.cron = f.cron.trim();
    } else if ("cron" in f && typeof f.cron === "string") { parseCron(f.cron); o.cron = f.cron.trim(); }
    t.freq = o;
  }
  const pick = (k, opts) => { if (opts.includes(b[k])) t[k] = b[k]; };
  pick("session", ["new", "same"]); pick("perm", ["ro", "proj", "custom"]); pick("busy", ["queue", "skip", "run"]);
  pick("missed", ["ask", "run", "skip"]); pick("notify", ["all", "fail", "found", "none"]);
  for (const k of ["on", "saveSession", "carryLast"]) if (typeof b[k] === "boolean") t[k] = b[k];
  if (b.cond && typeof b.cond === "object") t.cond = { wifi: !!b.cond.wifi, charging: !!b.cond.charging, battery: [0, 15, 30, 50].includes(+b.cond.battery) ? +b.cond.battery : 0 };
  if ("limitCost" in b) t.limitCost = Math.max(0, Math.min(100, +b.limitCost || 0));
  if ("limitMin" in b) t.limitMin = Math.max(1, Math.min(600, +b.limitMin || 15));
  if ("retry" in b) t.retry = Math.max(0, Math.min(3, +b.retry || 0));
  // 直接调接口也不收 0 次 / 没日期：不然 clean 后 count 成 undefined，详情显示「跑满 undefined 次」（审查 E10）
  if (b.until?.kind === "count" && !(Number.isInteger(+b.until.count) && +b.until.count >= 1)) throw new Error(tz("次数至少填 1"));
  if (isObj(b.until) && (b.until.kind === "date" || b.until.date) && !dateOk(b.until.date)) throw new Error(tz("到期日要填一个真实有效的日期"));
  if (b.until && ["ever", "date", "count"].includes(b.until.kind)) t.until = { kind: b.until.kind, date: dateOk(b.until.date) ? b.until.date : undefined, count: +b.until.count || undefined };
  return t;
}
const DEFAULTS = { on: true, session: "new", perm: "ro", busy: "queue", missed: "ask", notify: "all", saveSession: true, carryLast: false,
  cond: { wifi: false, charging: false, battery: 0 }, limitCost: 0, limitMin: 15, retry: 0, until: { kind: "ever" }, freq: { kind: "daily", time: "09:00" } };

function summary(t) {
  const runs = RUNLOG.filter((r) => r.taskId === t.id);
  const last = runs[runs.length - 1] || null;
  return { ...t, last: last && { st: last.st, at: last.at, msg: last.msg, sid: last.sid }, runs: runs.length };
}
function monthStats() {
  const b = DB.monthly[monthKey(Date.now())] || { cost: 0, runs: 0, ok: 0, err: 0, skip: 0 };
  return { cost: b.cost || 0, runs: b.runs || 0, ok: b.ok || 0, err: b.err || 0, skip: b.skip || 0 };
}

// ── 路由：/api/sched ──
export async function routeSched(req, res, u, p) {
  if (!p.startsWith("/api/sched")) return NEXT;
  if (p === "/api/sched" && req.method === "GET") {
    DB.missed = DB.missed.filter((m) => byId(m.taskId));
    return sendJson(res, 200, { tasks: DB.tasks.map(summary), missed: DB.missed, sids: DB.sids.slice(-2000),
      budget: { daily: DB.dailyBudget, today: costToday(), month: monthStats() },
      allowLogin: !!DB.allowLogin, loginTasks: DB.tasks.filter(usesLogin).map((t) => t.id), fx: await Promise.race([usdCny().catch(() => null), new Promise((r) => setTimeout(() => r(null), 1500))]),   // 汇率：中文界面把美元花费换成人民币；取不到就照美元
      running: runningNow().map((x) => x.taskId) });
  }
  if (p === "/api/sched" && req.method === "POST") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    // 每 30 秒整份写盘：任务数设个顶（11-03 审查 I-7）
    if (DB.tasks.length >= 500) return sendJson(res, 400, { error: tz("定时任务太多了（上限 500 个），先删掉一些") });
    let t;
    try { t = clean(b, { ...DEFAULTS, id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), created: Date.now(), runsDone: 0 }); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }
    if (!t.name || !t.prompt) return sendJson(res, 400, { error: tz("名称和要做的事都要填") });
    refreshNext(t); DB.tasks.push(t);
    if (!save()) { DB.tasks.pop(); pushNext(); return sendJson(res, 500, { ok: false, error: "write_failed", message: tz("没保存上：存储满了或没有权限") }); }
    log(`⏰ 新定时任务「${t.name}」 下次 ${t.nextAt ? new Date(t.nextAt).toLocaleString() : "—"}`);
    return sendJson(res, 200, { ok: true, task: summary(t) });
  }
  // 外壳的闹钟响了：立刻查一遍（不用等下一个 30 秒）。新外壳带上闹钟的计划时刻，Doze 推迟时据此照常执行（0.6.9 审计 13-04）
  if (p === "/api/sched/tick" && req.method === "POST") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    tick(Number(b.at) || 0);
    return sendJson(res, 200, { ok: true, next: lastNext });
  }
  if (p === "/api/sched/allow-login" && req.method === "PUT") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const before = DB.allowLogin; DB.allowLogin = !!b.on;
    if (!save()) { DB.allowLogin = before; return sendJson(res, 500, { ok: false, error: "write_failed", message: tz("没保存上：存储满了或没有权限") }); }
    log(`⏰ 用订阅账户跑定时任务：${DB.allowLogin ? "已打开（用户确认了条款提示）" : "已关闭"}`);
    return sendJson(res, 200, { ok: true, allowLogin: DB.allowLogin });
  }
  if (p === "/api/sched/budget" && req.method === "PUT") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const before = DB.dailyBudget; DB.dailyBudget = Math.max(0, Math.min(1000, +b.daily || 0));
    if (!save()) { DB.dailyBudget = before; return sendJson(res, 500, { ok: false, error: "write_failed", message: tz("没保存上：存储满了或没有权限") }); }
    return sendJson(res, 200, { ok: true });
  }
  if (p === "/api/sched/missed" && req.method === "POST") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const i = DB.missed.findIndex((m) => m.taskId === b.taskId && (!b.at || m.at === b.at));
    if (i < 0) return sendJson(res, 404, { error: "not missed" });
    const m = DB.missed[i];
    const t = byId(m.taskId);
    // 只有「跳过」标记早于这次错过时才消费；用户是在错过卡出现之后才设的跳过，要留给下一次计划
    const hadSkip = !!(t && t.skipNext && (!t.skipAt || t.skipAt <= m.at));
    const prevSkipAt = t ? t.skipAt : 0;
    DB.missed.splice(i, 1);
    if (hadSkip) { t.skipNext = false; t.skipAt = 0; }
    if (!save()) {
      DB.missed.splice(i, 0, m);
      if (hadSkip) { t.skipNext = true; t.skipAt = prevSkipAt; }
      return sendJson(res, 500, { ok: false, error: "write_failed", message: tz("没保存上：存储满了或没有权限") });
    }
    if (t && b.act === "run") fire(t, { reason: "manual" });   // 人点的补跑，不是 tick 自动补跑
    else if (t) addRun({ taskId: t.id, at: m.at, st: "skip", msg: tz("错过了，没补跑") });
    return sendJson(res, 200, { ok: true });
  }
  if (p === "/api/sched/preview" && req.method === "POST") {
    // 表单里实时显示「下次 …」：不保存，只算
    const b = await readJsonObj(req, res);
    if (!b) return;
    try { const t = clean(b, { ...DEFAULTS }); const from = Date.now(), n1 = nextAtWithPolicy(t, from, true), n2 = n1 && nextAtWithPolicy(t, n1, true); return sendJson(res, 200, { next: [n1, n2].filter(Boolean) }); }
    catch (e) { return sendJson(res, 200, { next: [], error: e.message }); }
  }
  const m = p.match(/^\/api\/sched\/([^/]+)(\/[a-z]+)?$/);
  if (!m) return NEXT;
  const t = byId(dec(m[1]));
  if (!t) return sendJson(res, 404, { error: tz("任务不存在") });
  const sub = m[2] || "";
  if (!sub && req.method === "GET") {
    const mine = RUNLOG.filter((r) => r.taskId === t.id);
    // runsTotal：界面只拿到最近 100 次，据此说「只列出最近 100 次」（#178-3）
    return sendJson(res, 200, { task: summary(t), runs: mine.slice(-100).reverse().map(({ full, ...r }) => (r.sid ? r : { ...r, full })), runsTotal: mine.length, running: runningNow().some((x) => x.taskId === t.id) });
  }
  if (!sub && req.method === "PATCH") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    let patch;
    try { patch = clean(b, t); } catch (e) { return sendJson(res, 400, { error: e.message }); }
    const before = { ...t }, pending = DB.pending;
    Object.assign(t, patch);
    if (b.on === true) { t.pausedUntil = 0; t.skipNext = false; t.skipAt = 0; }
    if (b.on === false) dropPending(t);
    refreshNext(t);
    if (!save()) { DB.pending = pending; for (const k of Object.keys(t)) delete t[k]; Object.assign(t, before); pushNext(); return sendJson(res, 500, { ok: false, error: "write_failed", message: tz("没保存上：存储满了或没有权限") }); }
    if (b.on === false) cancelPending(t);
    return sendJson(res, 200, { ok: true, task: summary(t) });
  }
  if (!sub && req.method === "DELETE") {
    // 正在跑：删了的话这一次的记录、命名、通知、不存对话的回收都没人做了（#178-8）
    if (runningNow().some((x) => x.taskId === t.id)) return sendJson(res, 409, { error: tz("任务正在跑：等它跑完，或先在对话里停掉，再删") });
    cancelRetry(t.id);
    const tasks0 = DB.tasks, missed0 = DB.missed, pending = DB.pending;
    DB.tasks = DB.tasks.filter((x) => x.id !== t.id); DB.missed = DB.missed.filter((x) => x.taskId !== t.id); dropPending(t);
    if (!save()) { DB.tasks = tasks0; DB.missed = missed0; DB.pending = pending; pushNext(); return sendJson(res, 500, { ok: false, error: "write_failed", message: tz("没保存上：存储满了或没有权限") }); }
    log(`⏰ 删除定时任务「${t.name}」`);
    return sendJson(res, 200, { ok: true });
  }
  if (sub === "/run" && req.method === "POST") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    // 同一任务手动跑还没结束（在排队或在跑）就别再起一次：连点会重复执行、重复花钱（审查 E05 / v0.5.3 B5）
    if (MANUAL.has(t.id) || runningNow().some((r) => r.taskId === t.id)) return sendJson(res, 409, { error: tz("这个任务已经在跑了") });
    MANUAL.add(t.id);
    const go = fire(t, { reason: "manual", trial: !!b.trial }).finally(() => MANUAL.delete(t.id));
    // 有对话在跑时 fire 会排队等最多 30 分钟：别让请求一直挂着，先回「已排队」
    const item = await Promise.race([go, new Promise((r) => setTimeout(() => r("queued"), 3000))]);
    if (item === "queued") return sendJson(res, 200, { ok: true, queued: true });
    return sendJson(res, 200, { ok: !!item, id: item && item.id });
  }
  if (sub === "/pause" && req.method === "POST") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const before = { ...t }, pending = DB.pending;
    t.skipNext = b.mode === "skip";
    t.pausedUntil = b.mode === "1d" ? Date.now() + 864e5 : b.mode === "1w" ? 7 * 864e5 + Date.now() : 0;
    if (t.pausedUntil) dropPending(t);
    // 从暂停直接切「跳过下一次」时先清暂停并重排，再把 skipAt 绑到新的下一次；不能绑到暂停前的旧 nextAt。
    refreshNext(t);
    t.skipAt = t.skipNext ? (t.nextAt || Date.now()) : 0;
    if (!save()) { DB.pending = pending; for (const k of Object.keys(t)) delete t[k]; Object.assign(t, before); pushNext(); return sendJson(res, 500, { ok: false, error: "write_failed", message: tz("没保存上：存储满了或没有权限") }); }
    if (t.pausedUntil) cancelPending(t);
    return sendJson(res, 200, { ok: true, task: summary(t) });
  }
  return NEXT;
}
export const _schedForTest = { fire, tick, clean, refreshNext, restoreRetries, DB, runlog: () => RUNLOG, running: () => runningNow(), costToday, hasRetry: (id) => RETRY.has(id) };   // 只给测试用
