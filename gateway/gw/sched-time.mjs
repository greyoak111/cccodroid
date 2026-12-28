// 定时任务使用本地日历。这里不读写账本、不设置系统时区、不触发队列。
import { tz } from "./config.mjs";
import { isObj } from "./statefile.mjs";

export function monthKey(ms) { const d = new Date(ms); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); }
export const dayKey = (ms) => { const d = new Date(ms); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };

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
export function localDate(s) {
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

export function nextScheduledAt(t, from = Date.now()) {
  // 墙钟回拨 / 启动重排也不能把下一次拉回已经发射过的时刻之前；正常时区跟随仍走同一个本地日历算法。
  const floor = Math.max(from, t.lastFiredAt || 0);
  return t.on ? nextAtWithPolicy(t, Math.max(floor, t.pausedUntil || 0), true) : null;
}

// 预览只看频率。与生产一样在回拨的重复分钟取第一次，不受暂停、上次触发时间或开关状态影响。
export function previewNext(t, from = Date.now()) {
  const first = nextAtWithPolicy(t, from, true);
  const second = first && nextAtWithPolicy(t, first, true);
  return [first, second].filter(Boolean);
}

// ── 频率与到期条件校验 ──
const KINDS = ["daily", "weekly", "monthly", "every", "once", "cron"];
export function cleanFrequency(f, previous) {
  if (!f || !KINDS.includes(f.kind)) return undefined;
  const o = { ...(isObj(previous) ? previous : {}), kind: f.kind };   // 部分 PATCH 沿用旧频率中未指定的字段（F-5）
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
  return o;
}

export function cleanUntil(until) {
  // 直接调接口也不收 0 次 / 没日期：不然 clean 后 count 成 undefined，详情显示「跑满 undefined 次」（审查 E10）
  if (until?.kind === "count" && !(Number.isInteger(+until.count) && +until.count >= 1)) throw new Error(tz("次数至少填 1"));
  if (isObj(until) && (until.kind === "date" || until.date) && !dateOk(until.date)) throw new Error(tz("到期日要填一个真实有效的日期"));
  if (until && ["ever", "date", "count"].includes(until.kind)) return { kind: until.kind, date: dateOk(until.date) ? until.date : undefined, count: +until.count || undefined };
}
