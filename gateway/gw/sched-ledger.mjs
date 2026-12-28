import path from "node:path";
import { dayKey, monthKey } from "./sched-time.mjs";
import { CFG, log } from "./config.mjs";
import { isObj, readStateStrict, saveState, writeAtomic } from "./statefile.mjs";
export const FILE = path.join(CFG.home, "ccapp-sched.json");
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
export const DB = readStateStrict(FILE, { shape: schedShape, fallback: schedDefault }).data;
// 运行记录也按形状过一遍：数组里混进 null 时 tick 里的 byId(RUNLOG[i].taskId) 会抛
export let RUNLOG = readStateStrict(RUNS_FILE, {
  shape: (j) => Array.isArray(j) ? j.filter((r) => isObj(r) && typeof r.taskId === "string") : undefined,
  fallback: () => [],
}).data;
const saveRuns = () => { RUNLOG = RUNLOG.slice(-500); return writeAtomic(RUNS_FILE, JSON.stringify(RUNLOG)); };
export const byId = (id) => DB.tasks.find((t) => t.id === id) || null;
export function scheduledSessions(NAMES) {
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

export function appendRun(rec, durable) {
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
  return saved;
}

/** 返回这次是否写成；调用方要据它回 500，别写失败了还回 ok（195-N.1） */
export const store = () => {
  const ok = saveState(FILE, DB);
  if (!ok) log("定时任务保存失败（存储满了或没有权限）");
  return ok;
};

// 月度统计不再被 RUNLOG 的 500 条上限截断（197-5.11）：第一次启动用现有运行记录补种，之后由 addRun 累加
export function seedMonthlyBuckets() {
  if (!DB.monthlySeeded) {
    const m = {};
    for (const r of RUNLOG) {
      const b = m[monthKey(+r.at || 0)] || (m[monthKey(+r.at || 0)] = { cost: 0, runs: 0, ok: 0, err: 0, skip: 0 });
      if (r.st === "skip") b.skip++; else b.runs++;
      if (r.st === "ok") b.ok++; else if (r.st === "err") b.err++;
      b.cost += +r.cost || 0;
    }
    DB.monthly = m; DB.monthlySeeded = true; return true;
  }
}

// ── 记账 ──
// 每日预算用独立的日桶记，不依赖 RUNLOG：它只留最近 500 条（skip 也占名额），连续跳过后会把当天的
// 费用挤掉、预算重新放行（#119-3）。升级时用 RUNLOG 里今天的费用补个种，之后只由结束钩子累加。
export function seedDailySpend() {
  const k = dayKey(Date.now());
  if (DB.spent[k] == null) {
    const c = RUNLOG.filter((r) => dayKey(r.at) === k).reduce((s, r) => s + (r.cost || 0), 0);
    if (c > 0) DB.spent[k] = c;
  }
}
export const spend = (ms, cost) => {
  if (!(cost > 0)) return;
  const k = dayKey(ms);
  DB.spent[k] = Math.round(((DB.spent[k] || 0) + cost) * 1e6) / 1e6;
  const cut = dayKey(Date.now() - 60 * 86400e3);
  for (const d of Object.keys(DB.spent)) if (d < cut) delete DB.spent[d];
};

// 调度层决定何时保存、通知和更新闹钟。账本内的组合写入必须同步完成，
// 回滚保留收据和任务的对象身份，不能用深拷贝替换定时器、WeakMap 正在引用的对象。
function stage(changes) {
  const before = Object.fromEntries(Object.keys(changes).map(k => [k, DB[k]]));
  Object.assign(DB, changes);
  return () => Object.assign(DB, before);
}
export function rememberRetry(record) {
  DB.retries = (DB.retries || []).filter(r => r.taskId !== record.taskId);
  DB.retries.push(record);
}
export function removeRetry(id, expected) {
  const before = DB.retries || [];
  if (expected && !before.includes(expected)) return { stale: true };
  const retries = before.filter(r => r.taskId !== id || (expected && r !== expected));
  return retries.length === before.length ? {} : { undo: stage({ retries }) };
}
export function dropPending(t) {
  return stage({ pending: DB.pending.filter(o => o.taskId !== t.id) });
}
export function commitPending(o) {
  DB.pending.push(o);
  if (store()) return true;
  DB.pending.pop();
  return false;
}
export function retirePending(o, missed) {
  if (!DB.pending.includes(o)) return false;
  const undo = stage({ pending: DB.pending.filter(x => x !== o),
    ...(missed ? { missed: [...DB.missed, { taskId: o.taskId, at: o.at }] } : {}) });
  if (store()) return true;
  undo();
  return false;
}
export function rememberSession(sid) {
  if (!DB.sids.includes(sid)) DB.sids.push(sid);
  if (DB.sids.length > 2000) DB.sids = DB.sids.slice(-2000);
}
export function recordTick(now) { DB.lastTick = now; }
export function pruneMissed() { DB.missed = DB.missed.filter(m => byId(m.taskId)); }
export function takeMissed(i) {
  const [item] = DB.missed.splice(i, 1);
  return () => DB.missed.splice(i, 0, item);
}
export function stageLogin(on) { return stage({ allowLogin: !!on }); }
export function stageBudget(daily) { return stage({ dailyBudget: Math.max(0, Math.min(1000, +daily || 0)) }); }
export function stageNewTask(t) {
  DB.tasks.push(t);
  return () => DB.tasks.pop();
}
export function stageTaskRemoval(t) {
  return stage({ tasks: DB.tasks.filter(x => x.id !== t.id), missed: DB.missed.filter(x => x.taskId !== t.id),
    pending: DB.pending.filter(x => x.taskId !== t.id) });
}
