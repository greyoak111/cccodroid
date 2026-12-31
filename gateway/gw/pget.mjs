import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { CFG } from "./config.mjs";
import { SETTINGS } from "./settings-store.mjs";
import { writeAtomic } from "./statefile.mjs";

// ── 分段并行下载 ─────────────────────────────────────────────────────
// 单个连接常被限速（实测 dl.cccodroid.net 单线 2.7 MB/s，4 路并行 14 MB/s）：服务器认 Range、文件又够大时，
// 把还没下的部分切成 N 段，各开一个 curl 同时下，按偏移写进同一个 .part（先占满到总大小）。
// 每段进度记在 <part>.seg（[起, 止, 已下]，每秒落盘一次，只会比实际写入的少）——被打断、换来源后按它续传，
// 换来源也没关系：几个来源是逐字节同一份文件，最后照样核 sha256。
// 文件小、不知道大小、服务器不认 Range 时退回单连接 curl -C -（和以前一样）。
// 返回 "" 表示下完了；否则返回一行错误（调用方据此换来源 / 重试，.part 和 .seg 都留着）
const MIN_SEG = 8 << 20;

export const isSha256 = (value) => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);

// 取消不能等到下一次刷新 UI 进度，尤其是还没有任何数据的 Range 探测。
function watchCancel(cancelled, stop) {
  const timer = setInterval(() => {
    if (cancelled()) { clearInterval(timer); stop(); }
  }, 100);
  timer.unref?.();
  return () => clearInterval(timer);
}

function killChild(c) {
  if (!c) return;
  try { if (c.pid) process.kill(-c.pid, "SIGKILL"); } catch {}
  try { c.kill("SIGKILL"); } catch {}
}

function segsValid(st, total) {
  if (!st || typeof st !== "object" || st.total !== total || !Array.isArray(st.segs) || !st.segs.length || st.segs.length > 64) return false;
  return st.segs.every((x) => Array.isArray(x) && x.length === 3
    && Number.isInteger(x[0]) && Number.isInteger(x[1]) && Number.isInteger(x[2])
    && x[0] >= 0 && x[1] >= x[0] && x[1] < total
    && x[2] >= 0 && x[2] <= x[1] - x[0] + 1);
}

async function writeSegAtomic(segFile, snap) {
  const tmp = `${segFile}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.promises.writeFile(tmp, snap);
    await fs.promises.rename(tmp, segFile);
  } catch {
    try { await fs.promises.unlink(tmp); } catch {}
  }
}

export async function pget({ curl, url, file, total, n = 4, curlArgs = [], onProgress = () => {}, onWrite = () => {}, cancelled = () => false }) {
  if (cancelled()) return "cancelled";
  const segFile = file + ".seg";
  let st = null; try { st = JSON.parse(fs.readFileSync(segFile, "utf8")); } catch {}
  const have = (() => { try { return fs.statSync(file).size; } catch { return 0; } })();
  // .seg 和 .part 对不上（大小变了、.part 被删了或段坐标畸形）：两个都作废重来
  if (st && (!segsValid(st, total) || have !== total)) { st = null; fs.rmSync(segFile, { force: true }); fs.rmSync(file, { force: true }); }
  const have2 = st ? total : (() => { try { return fs.statSync(file).size; } catch { return 0; } })();
  if (!st && total > 0 && have2 === total) return "";                 // 上回已经下全、没来得及改名
  const ranged = (st || total >= 2 * MIN_SEG) && await rangeOk(curl, url, curlArgs, cancelled);
  if (cancelled()) return "cancelled";
  if (!ranged) {
    // 换到的来源不认 Range：分段的半成品没法接，从头单线下
    if (st) { fs.rmSync(segFile, { force: true }); fs.rmSync(file, { force: true }); }
    return single({ curl, url, file, total, curlArgs, onProgress, onWrite, cancelled });
  }
  if (!st) {
    // 以前单线下了一截的 .part 接着用：从它的末尾往后切段
    const from = Math.min(have2, total), left = total - from;
    const k = Math.max(1, Math.min(n, Math.floor(left / MIN_SEG)));
    const segs = [];
    for (let i = 0; i < k; i++) segs.push([from + Math.floor(left * i / k), from + Math.floor(left * (i + 1) / k) - 1, 0]);
    st = { total, segs };
    writeAtomic(segFile, JSON.stringify(st));
  }
  // 异步文件句柄写入（走 libuv 线程池，配合 stdout pause/resume 背压）：
  // 并发下载多个组件时 8–12 路 curl 高速吐块，以前同步 fs.writeSync 会把事件循环堵死 >1.5s，触发宿主 /__proof 超时回 502
  const fh = await fs.promises.open(file, fs.existsSync(file) ? "r+" : "w+");
  let saveChain = Promise.resolve();
  let tick = null;
  try {
    await fh.truncate(total);
    const doneBytes = () => total - st.segs.reduce((a, [s, e, p]) => a + (e - s + 1 - p), 0);
    const save = () => {
      const snap = JSON.stringify(st);
      saveChain = saveChain.then(() => writeSegAtomic(segFile, snap));
      return saveChain;
    };
    const kids = new Set();
    let wrote = false;
    tick = setInterval(() => { save(); onProgress(doneBytes()); }, 1000);
    tick.unref?.();
    const runSeg = async (seg) => {
      let fatal = false;                                              // curl 根本起不来：重试也没用，直接让下一个来源接手
      for (let attempt = 0; seg[2] < seg[1] - seg[0] + 1; attempt++) {
        if (cancelled()) return "cancelled";
        const err = await new Promise((resolve) => {
          const c = spawn(curl, ["-fsSL", "--connect-timeout", "15", "--speed-limit", "20480", "--speed-time", "30", ...curlArgs,
            "-r", `${seg[0] + seg[2]}-${seg[1]}`, url], { stdio: ["ignore", "pipe", "pipe"], detached: true });
          kids.add(c);
          let e = "", settled = false, queued = seg[2], pending = Promise.resolve();
          const done = (msg) => { if (settled) return; settled = true; kids.delete(c); resolve(msg); };
          c.stdout.on("data", (b) => {
            if (fatal || settled) return;
            const room = seg[1] - seg[0] + 1 - queued;
            const len = Math.min(b.length, room);
            const pos = seg[0] + queued;
            queued += len;
            if (b.length > room) killChild(c);                        // 服务器多给了（不该发生）：够了就停
            if (len <= 0) return;
            c.stdout.pause();
            pending = pending.then(async () => {
              if (fatal || settled) return;
              try {
                let off = 0;
                while (off < len) {
                  const { bytesWritten } = await fh.write(b, off, len - off, pos + off);
                  if (!bytesWritten) throw new Error("short write");
                  if (!wrote) { onWrite(); wrote = true; }
                  off += bytesWritten;
                }
                seg[2] += len;
              } catch (er) {
                // 写盘失败（ENOSPC/EIO）不能冒成未捕获异常把网关带走（#121-2）
                fatal = true;
                e = "写盘失败 " + (er.code || er.message);
                killChild(c);
                done(e);
                return;
              }
              if (!c.stdout.destroyed) c.stdout.resume();
            });
          });
          c.stderr.on("data", (d) => { e = (e + d).slice(-8192); });
          // curl 起不来（缺失/不可执行）只发 error：不接就是未处理的 error 事件，整个网关跟着退出（#102 04-006）
          c.on("error", (er) => { fatal = true; pending.finally(() => done("curl " + (er.code || er.message))); });
          c.on("close", (code) => {
            pending.finally(() => {
              if (settled) return;
              if (seg[2] >= seg[1] - seg[0] + 1) return done("");
              done(code === 0 ? "连接提前结束" : (e.trim().split("\n").pop() || "curl " + code).replace(/^curl: \(\d+\) /, ""));
            });
          });
        });
        if (!err) return "";
        if (cancelled() || fatal || attempt >= 2) return err;
        await sleepCancelable(2000 * (attempt + 1), cancelled);
      }
      return "";
    };
    const stopWatching = watchCancel(cancelled, () => { for (const c of kids) killChild(c); });
    const errs = await Promise.all(st.segs.map(runSeg)).finally(stopWatching);
    clearInterval(tick); tick = null;
    await save(); onProgress(doneBytes());
    if (cancelled()) return "cancelled";
    const bad = errs.find(Boolean);
    if (bad) return bad;
    fs.rmSync(segFile, { force: true });
    return "";
  } finally {
    if (tick) { clearInterval(tick); tick = null; }
    await saveChain.catch(() => {});
    await fh.close().catch(() => {});
  }
}

// 认不认 Range：要 1 个字节，回 206 才算。
// 必须异步：以前用 spawnSync，网络差时这一下最多卡住整个网关 20 秒（界面没反应、流式输出停住）——写测试时才发现
function rangeOk(curl, url, curlArgs, cancelled) {
  return new Promise((resolve) => {
    let out = "";
    const c = spawn(curl, ["-sSL", "--connect-timeout", "10", "--max-time", "20", ...curlArgs, "-r", "0-0", "-o", "/dev/null", "-w", "%{http_code}", url], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    const stopWatching = watchCancel(cancelled, () => killChild(c));
    c.stdout.on("data", (d) => { if (out.length < 64) out += d; });
    c.on("error", () => { stopWatching(); resolve(false); });
    c.on("close", (code) => { stopWatching(); resolve(code === 0 && out.trim() === "206"); });
  });
}

async function single({ curl, url, file, total, curlArgs, onProgress, onWrite, cancelled }) {
  const run = (resume) => new Promise((resolve) => {
    const c = spawn(curl, ["-fsSL", "--connect-timeout", "15", "--speed-limit", "20480", "--speed-time", "30",
      ...curlArgs, ...(resume ? ["-C", "-"] : []), "-o", file, "-w", "%{http_code}", url], { stdio: ["ignore", "pipe", "pipe"], detached: true });
    let e = "", status = "";
    c.stderr.on("data", (d) => { e = (e + d).slice(-8192); });
    c.stdout.on("data", (d) => { status = (status + d).slice(-64); });
    const stopWatching = watchCancel(cancelled, () => killChild(c));
    const tick = setInterval(() => onProgress(statSize(file)), 1000);
    tick.unref?.();
    c.on("error", (er) => { stopWatching(); clearInterval(tick); resolve({ error: "curl " + (er.code || er.message) }); });
    c.on("close", (code) => {
      stopWatching(); clearInterval(tick);
      const rejected = code === 33 || code === 36 || /^(400|405|416)$/.test(status.trim());
      const error = (e.trim().split("\n").pop() || "curl " + code).replace(/^curl: \(\d+\) /, "");
      resolve({ rejected, error: code === 0 && !rejected ? "" : error });
    });
  });
  let before = statSize(file);
  let result = await run(true);
  // 只在明确拒绝 Range 时丢弃断点；网络中断或 5xx 仍保留残件给别的镜像。
  if (result.rejected && before > 0 && before < total && !cancelled()) {
    fs.rmSync(file, { force: true });
    before = 0;
    onProgress(0);
    if (cancelled()) return "cancelled";
    result = await run(false);
  }
  const size = statSize(file);
  if (size > before) onWrite();
  onProgress(size);
  if (cancelled()) return "cancelled";
  return total > 0 && size === total ? "" : result.error;
}

export function ghProxyEnabled() {
  if (CFG.runtime) {
    try { return fs.statSync(path.join(CFG.runtime, ".gh-proxy")).isFile(); } catch { return false; }
  }
  return SETTINGS.ghProxy === true;
}

/** GitHub 地址的备用加速线（gh-proxy.com，第三方）：默认关闭；仅用户在设置里开启后才作为最后一条备用；内容照样按 sha256 把关 */
export function ghProxy(url, enabled = ghProxyEnabled()) {
  if (!enabled) return "";
  return /^https:\/\/github\.com\//.test(url || "") ? "https://gh-proxy.com/" + url.slice("https://".length) : "";
}

// ── 多源并发测速 + 坏哈希主机避让 + 断点续传换源（对齐 Installer.java） ──────────
const PROBE_BYTES = 256 << 10;
const NO_RANGE = 1_000_000;
const RANK_TTL_MS = 10 * 60e3;
const BAD_HOST_TTL_MS = 30 * 60e3;
let hostRankState = { at: 0, hosts: [] };
const badHostMap = new Map();

export function hostOfUrl(url) {
  try { return new URL(url).host.toLowerCase(); }
  catch { /* 非标准 URL 原样退回 */ return String(url || ""); }
}

function isBadHost(host, now = Date.now(), ttlMs = BAD_HOST_TTL_MS) {
  const at = badHostMap.get(host);
  if (!at) return false;
  if (now - at >= ttlMs) { badHostMap.delete(host); return false; }
  return true;
}

function markBadHost(host) {
  if (host) badHostMap.set(host, Date.now());
}

function invalidateHostRank(host) {
  if (!host || !hostRankState.hosts.length) return;
  if (hostRankState.hosts[0] === host) hostRankState = { at: 0, hosts: [] };
}

function promoteHost(host) {
  if (!host) return;
  const rest = hostRankState.hosts.filter((h) => h !== host);
  hostRankState = { at: Date.now(), hosts: [host, ...rest] };
}

function statSize(file) {
  try { return fs.statSync(file).size; }
  catch { /* 文件不存在按 0 字节计 */ return 0; }
}

function sleepCancelable(ms, cancelled) {
  if (!(ms > 0) || cancelled()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(tm); clearInterval(iv); resolve(); };
    const tm = setTimeout(done, ms);
    const iv = setInterval(() => { if (cancelled()) done(); }, 100);
    tm.unref?.(); iv.unref?.();
  });
}

/**
 * 探测单个来源：并发拉取头 256 KB（Range: bytes=0-(want-1)），返回耗时毫秒数（>=1；不认 Range 回 200 的另加 NO_RANGE）。
 * 连不上 / 非 200|206 / 超时返回 -1；服务端声明的总大小与清单 total 不符返回 -2（剔除该源，对齐 Installer.probe）。
 */
export function probeSource(curl, url, total, opts = {}) {
  const probeBytes = opts.probeBytes > 0 ? opts.probeBytes : PROBE_BYTES;
  const want = total > 0 ? Math.min(probeBytes, total) : probeBytes;
  if (!(want > 0)) return Promise.resolve(1);
  const connectTimeout = opts.connectTimeout > 0 ? opts.connectTimeout : 8;
  const maxTime = opts.maxTime > 0 ? opts.maxTime : 10;
  const curlArgs = opts.curlArgs || [];
  const signal = opts.signal || null;
  if (signal?.aborted) return Promise.resolve(-1);
  return new Promise((resolve) => {
    const t0 = Date.now();
    const c = spawn(curl, [
      "-sSL", "-i", "--suppress-connect-headers",
      "--connect-timeout", String(connectTimeout),
      "--max-time", String(maxTime),
      ...curlArgs,
      "-r", `0-${want - 1}`,
      url,
    ], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    let headerBuf = Buffer.alloc(0);
    let headerDone = false;
    let status = 0;
    let sizeMismatch = false;
    let bodyBytes = 0;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(val);
    };
    const onAbort = () => { killChild(c); finish(-1); };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    c.stdout.on("data", (b) => {
      if (settled) return;
      if (!headerDone) {
        headerBuf = headerBuf.length ? Buffer.concat([headerBuf, b]) : b;
        while (!headerDone) {
          const i4 = headerBuf.indexOf("\r\n\r\n");
          const i2 = headerBuf.indexOf("\n\n");
          let sepIdx = -1, sepLen = 0;
          if (i4 >= 0 && (i2 < 0 || i4 <= i2)) { sepIdx = i4; sepLen = 4; }
          else if (i2 >= 0) { sepIdx = i2; sepLen = 2; }
          if (sepIdx < 0) {
            if (headerBuf.length > (128 << 10)) { killChild(c); finish(-1); return; }
            break;
          }
          const rawHdr = headerBuf.subarray(0, sepIdx).toString("latin1");
          headerBuf = headerBuf.subarray(sepIdx + sepLen);
          const m = /^HTTP\/\d+(?:\.\d+)?\s+(\d{3})\b/i.exec(rawHdr.trimStart());
          if (!m) { killChild(c); finish(-1); return; }
          const code = Number(m[1]);
          if ((code >= 100 && code < 200) || (code >= 300 && code < 400)) continue;
          headerDone = true;
          status = code;
          if (status === 206) {
            const cr = /^content-range:\s*bytes\s+\d+-\d+\/(\d+|\*)/im.exec(rawHdr);
            if (total > 0 && cr && cr[1] !== "*" && Number(cr[1]) !== total) sizeMismatch = true;
          } else if (status === 200) {
            const cl = /^content-length:\s*(\d+)/im.exec(rawHdr);
            if (total > 0 && cl && Number(cl[1]) !== total) sizeMismatch = true;
          }
          if ((status !== 206 && status !== 200) || sizeMismatch) {
            killChild(c);
            finish(sizeMismatch ? -2 : -1);
            return;
          }
          bodyBytes += headerBuf.length;
          headerBuf = Buffer.alloc(0);
        }
      } else {
        bodyBytes += b.length;
      }
      if (!settled && headerDone && bodyBytes >= want) {
        const ms = Math.max(1, Date.now() - t0) + (status === 200 ? NO_RANGE : 0);
        killChild(c);
        finish(ms);
      }
    });
    c.on("error", () => finish(-1));
    c.on("close", () => {
      if (settled) return;
      if (headerDone && (status === 206 || status === 200) && bodyBytes >= want) {
        finish(Math.max(1, Date.now() - t0) + (status === 200 ? NO_RANGE : 0));
      } else {
        finish(sizeMismatch ? -2 : -1);
      }
    });
  });
}

/**
 * 对多个候选源并发测速排序（对齐 Installer.rank）：
 *  · 第一个来源测通后最多再等 graceMs（默认 1500ms），超时未回的排在测通的后面；
 *  · 返回 -2（大小与清单不符）的直接剔除；全部都大小不符时保留原顺序交给后续 sha256 裁决；
 *  · 短时间内（默认 10 分钟）连续装多个组件/模块复用上次测速名次，避免每个包重复测速。
 */
export async function rankSources(curl, sources, total, opts = {}) {
  if (!Array.isArray(sources) || sources.length <= 1) return sources || [];
  const rankTtlMs = opts.rankTtlMs >= 0 ? opts.rankTtlMs : RANK_TTL_MS;
  const now = Date.now();
  if (!opts.forceProbe && hostRankState.hosts.length && now - hostRankState.at < rankTtlMs) {
    const rankOf = (s) => {
      const i = hostRankState.hosts.indexOf(hostOfUrl(s.url));
      return i < 0 ? hostRankState.hosts.length : i;
    };
    return sources.map((s, idx) => ({ s, idx, r: rankOf(s) }))
      .sort((a, b) => a.r - b.r || a.idx - b.idx)
      .map((x) => x.s);
  }
  if (!(total > 0)) return sources;
  const cancelled = opts.cancelled || (() => false);
  const graceMs = opts.graceMs > 0 ? opts.graceMs : 1500;
  const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 10000;
  const n = sources.length;
  const ms = new Array(n).fill(0);
  const fin = new Array(n).fill(false);
  const ctl = new AbortController();
  let graceTimer = null;
  let totalTimer = null;
  let cancelPoll = null;
  const abortAll = () => { if (!ctl.signal.aborted) ctl.abort(); };
  totalTimer = setTimeout(abortAll, timeoutMs);
  totalTimer.unref?.();
  cancelPoll = setInterval(() => { if (cancelled()) abortAll(); }, 100);
  cancelPoll.unref?.();
  try {
    await Promise.all(sources.map(async (s, i) => {
      const v = await probeSource(curl, s.url, total, {
        probeBytes: opts.probeBytes,
        connectTimeout: opts.connectTimeout,
        maxTime: opts.maxTime || Math.max(1, Math.ceil(timeoutMs / 1000)),
        curlArgs: opts.curlArgs,
        signal: ctl.signal,
      });
      if (!ctl.signal.aborted || v > 0 || v === -2) {
        ms[i] = v;
        fin[i] = true;
      }
      if (v > 0 && !graceTimer && !fin.every(Boolean)) {
        graceTimer = setTimeout(abortAll, graceMs);
        graceTimer.unref?.();
      }
    }));
  } finally {
    if (graceTimer) clearTimeout(graceTimer);
    if (totalTimer) clearTimeout(totalTimer);
    if (cancelPoll) clearInterval(cancelPoll);
    abortAll();
  }
  const ok = [], pending = [], down = [];
  for (let i = 0; i < n; i++) {
    if (!fin[i]) pending.push(i);
    else if (ms[i] > 0) ok.push(i);
    else if (ms[i] === -1) down.push(i);
  }
  ok.sort((a, b) => ms[a] - ms[b]);
  const ranked = [...ok, ...pending, ...down].map((i) => sources[i]);
  if (opts.onProbeLog) {
    const parts = sources.map((s, i) => {
      const h = s.via || hostOfUrl(s.url);
      const tag = !fin[i] ? "?" : ms[i] > 0 ? `${ms[i] % NO_RANGE}${ms[i] >= NO_RANGE ? "ms/no-range" : "ms"}` : ms[i] === -1 ? "down" : "mismatch";
      return `${h}=${tag}`;
    });
    opts.onProbeLog(parts.join(" "));
  }
  if (!ranked.length) return sources;
  if (ok.length > 0) hostRankState = { at: Date.now(), hosts: ranked.map((s) => hostOfUrl(s.url)) };
  return ranked;
}

/**
 * 多源分段续传 + sha256 核验 + 校验不符自动拉黑换源重下（组件市场与工具包模块共用）：
 *  · 主源与镜像先经 rankSources 测速择优；第三方 gh-proxy 仅在显式开启时垫底，不参与测速；
 *  · 同一份 .part / .part.seg 跨来源断点续传；
 *  · sha256 不符时删除 .part/.seg；仅单源从零写入的文件能归责，混合残件允许再干净重下一次。
 */
export async function pgetMulti({
  curl, sources = [], proxyUrl = "", file, total = 0, sha256 = "", verifySha,
  curlArgs = [], onVia = () => {}, onPhase = () => {}, onProgress = () => {},
  onLog = () => {}, onProbeLog = null, onCorruptSwitch = null,
  cancelled = () => false, probeOpts = {}, retryDelayMs = 1500,
}) {
  if (!isSha256(sha256) || typeof verifySha !== "function") return { ok: false, corrupt: false, error: "missing sha256" };
  if (cancelled()) return { ok: false, cancelled: true, error: "cancelled" };
  const expected = sha256.toLowerCase();
  const verifyPart = async () => {
    onPhase("verifying");
    const got = await verifySha(file);
    const ok = typeof got === "string" && got.toLowerCase() === expected;
    if (!ok) {
      fs.rmSync(file, { force: true });
      fs.rmSync(file + ".seg", { force: true });
      onProgress(0);
    }
    return { ok, got };
  };
  const seen = new Set();
  const baseList = [];
  for (const s of sources) {
    if (!s || !s.url || seen.has(s.url)) continue;
    seen.add(s.url);
    baseList.push({ url: s.url, via: s.via || hostOfUrl(s.url), isProxy: false });
  }
  if (!baseList.length && !proxyUrl) return { ok: false, corrupt: false, error: "no download source" };

  // 上回已经下全、没来得及改名就被打断：先直接校验，校验不过只清残件重下，不误拉黑任何线上来源
  const initialSize = statSize(file);
  let hadPartial = (initialSize > 0 && initialSize < total) || fs.existsSync(file + ".seg");
  if (total > 0 && initialSize === total && !hadPartial) {
    const { ok } = await verifyPart();
    if (cancelled()) return { ok: false, cancelled: true, error: "cancelled" };
    if (ok) return { ok: true, via: "", url: "" };
  }

  const badTtlMs = probeOpts.badHostTtlMs >= 0 ? probeOpts.badHostTtlMs : BAD_HOST_TTL_MS;
  const now = Date.now();
  const clean = [], shunned = [];
  for (const s of baseList) (isBadHost(hostOfUrl(s.url), now, badTtlMs) ? shunned : clean).push(s);
  const rankedClean = clean.length > 1 && total > 0
    ? await rankSources(curl, clean, total, { ...probeOpts, curlArgs, cancelled, onProbeLog })
    : clean;
  if (cancelled()) return { ok: false, cancelled: true, error: "cancelled" };

  let candidates = [...rankedClean];
  if (proxyUrl && !seen.has(proxyUrl)) {
    seen.add(proxyUrl);
    candidates.push({ url: proxyUrl, via: "gh-proxy.com", isProxy: true });
  }
  for (const s of shunned) if (!candidates.some((c) => c.url === s.url)) candidates.push(s);

  let lastErr = "";
  let sawCorrupt = false;
  let retriedMixed = false;
  while (candidates.length > 0 && !cancelled()) {
    let downloadedFrom = null;
    const writers = new Set();
    const maxTries = Math.max(4, candidates.length * 2);
    for (let i = 0; i < maxTries && !cancelled(); i++) {
      const cur = candidates[i % candidates.length];
      onPhase("downloading");
      onVia(cur.via);
      const err = await pget({ curl, url: cur.url, file, total, curlArgs, onProgress, cancelled,
        onWrite: () => writers.add(hostOfUrl(cur.url)) });
      if (!err) {
        lastErr = "";
        downloadedFrom = cur;
        break;
      }
      lastErr = err;
      if (cancelled()) break;
      invalidateHostRank(hostOfUrl(cur.url));
      onLog(cur.via, err);
      if (total > 0 && statSize(file) === total && !fs.existsSync(file + ".seg")) {
        lastErr = "";
        downloadedFrom = cur;
        break;
      }
      if ((i + 1) % candidates.length === 0 && i + 1 < maxTries && retryDelayMs > 0) {
        await sleepCancelable(retryDelayMs, cancelled);
      }
    }
    if (cancelled()) return { ok: false, cancelled: true, error: "cancelled" };
    const have = statSize(file);
    if (!downloadedFrom && (total <= 0 || have !== total || fs.existsSync(file + ".seg"))) {
      return { ok: false, corrupt: false, error: lastErr || "download failed" };
    }
    const active = downloadedFrom || candidates[0];
    const { ok, got } = await verifyPart();
    if (cancelled()) return { ok: false, cancelled: true, error: "cancelled" };
    if (ok) {
      if (!active.isProxy) promoteHost(hostOfUrl(active.url));
      return { ok: true, via: active.via, url: active.url };
    }

    sawCorrupt = true;
    const singleSource = !hadPartial && writers.size === 1;
    hadPartial = false;
    if (!singleSource) {
      // 防止两个总在相同位置断线的源反复拼出坏文件；先让接手的镜像独立重下。
      if (retriedMixed) break;
      retriedMixed = true;
      if (!active.isProxy) candidates = [active, ...candidates.filter((c) => c !== active)];
      continue;
    }
    const [badH] = writers;
    markBadHost(badH);
    invalidateHostRank(badH);
    candidates = candidates.filter((c) => hostOfUrl(c.url) !== badH);
    if (candidates.length > 0 && onCorruptSwitch) onCorruptSwitch(active.via, candidates[0].via, got);
  }
  if (cancelled()) return { ok: false, cancelled: true, error: "cancelled" };
  return { ok: false, corrupt: sawCorrupt, error: lastErr || "sha256 mismatch" };
}

export const _pgetForTest = {
  resetState() {
    hostRankState = { at: 0, hosts: [] };
    badHostMap.clear();
  },
  getHostRank: () => [...hostRankState.hosts],
  getBadHosts: () => [...badHostMap.keys()],
  NO_RANGE,
};
