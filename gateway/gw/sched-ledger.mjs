import path from "node:path";
import { CFG } from "./config.mjs";
import { isObj, readStateStrict, writeAtomic } from "./statefile.mjs";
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
  return saved;
}
