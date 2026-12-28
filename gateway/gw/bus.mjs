import { LIVE, log } from "./config.mjs";
import { RUNS, runList } from "./runs.mjs";
import { NEXT, sendJson, uiTag, writePaced } from "./http.mjs";
import { flushPend, snapshot } from "./queue.mjs";
import { onTamper, tamperAck, tamperPending } from "./tamper.mjs";

// ── 事件总线 ──────────────────────────────────────────────────────────
// Claude Desktop 的做法：一次生成（run）属于网关，不属于哪个 HTTP 请求。
// 前端只是订阅者 —— 断线、切后台、热替换界面、甚至开两个窗口，都不影响生成本身；
// 连回来时按 Last-Event-ID 从环形缓冲续上，续不上就把当前这一轮从头重放。
//
// 旧版的暗病都出在"生成绑在 /api/chat 那条 SSE 上"：
//   - WebView 一 reload（uiTag 变了、切后台被回收）请求一断，req.on('close') 就把 claude 杀了；
//   - 回来看不到正在跑的那一轮，只能等它（已经被杀的）结束；
//   - 排队在前端内存里，一刷新就丢。
export const BOOT = Date.now().toString(36);
const REPLAY_MAX = 64 << 20;      // 补发期间排队的上限
const LIVE_MAX = 8 << 20;        // 直接写时响应缓冲的上限：超过说明对端读得太慢（WebView 被冻住），断掉让它重连续传
const CLIENTS_MAX = 32;
const BUS = { seq: 0, ring: [], bytes: 0, clients: new Set(), byCid: new Map() };
let cidSeq = 0;
const RING_MAX = 4000;
// 条数之外再按字节封顶：一条 Write / Edit 的入参可能几 MB，4000 条全是这种就是几个 GB（审查 10-29 L1）。
// 挤掉的那段续不上时 hello 会改从各轮的 log 重放，不丢东西
const RING_BYTES = 32 * 1024 * 1024;
// 进程内订阅者：可选集成（如工作岛）不用再开一条 HTTP SSE，也不占令牌。
const SUBSCRIBERS = new Set();
// 仅给宿主通知流（/api/events?notify=1）附加的 hello 扩展字段（如当前内置工作岛快照）
const HELLO_NOTIFY_PROVIDERS = new Set();

/** 订阅每个事件；返回取消订阅的函数。订阅者出错不影响主流程。 */
export function onPublish(fn) {
  SUBSCRIBERS.add(fn);
  return () => SUBSCRIBERS.delete(fn);
}

/** 为 /api/events?notify=1 的 hello 快照注册附加字段提供者，不污染浏览器前端。 */
export function registerNotifyHello(fn) {
  HELLO_NOTIFY_PROVIDERS.add(fn);
  return () => HELLO_NOTIFY_PROVIDERS.delete(fn);
}

/** 仅向宿主通知流（?notify=1）推送事件，不入环形缓冲也不占用 WebView 前端带宽。 */
export function publishNotify(ev) {
  if (!BUS.clients.size) return;
  const line = Buffer.from(`data: ${JSON.stringify(ev)}\n\n`);
  for (const c of BUS.clients) if (c.__notify) busWrite(c, line);
}

export function publish(ev) {
  // 先完成序列化再占序号：BigInt / 循环引用抛错时不能留下永久序号空洞。
  const data = JSON.stringify(ev);
  const seq = ++BUS.seq;
  // 环里直接存字节：上限按字节算（以前按 UTF-16 字符数，中文一字三字节，32MB 的线实际放进去近百 MB，0.6.9 审计 200-H-3），推给各连接也不用每次再转
  const line = Buffer.from(`id: ${BOOT}.${seq}\ndata: ${data}\n\n`);
  BUS.ring.push({ seq, type: ev?.type || "", line }); BUS.bytes += line.length;
  let drop = 0;
  while (drop < BUS.ring.length - 1 && (BUS.ring.length - drop > RING_MAX || BUS.bytes > RING_BYTES)) BUS.bytes -= BUS.ring[drop++].line.length;
  if (drop) BUS.ring.splice(0, drop);
  // 先写客户端，再调可同步重入 publish 的订阅者：外层事件不会在客户端上变成 id2 → id1，顺序始终与环一致。
  if (BUS.clients.size) for (const c of BUS.clients) busWrite(c, line);
  for (const fn of SUBSCRIBERS) { try { fn(ev); } catch {} }
}
function dropClient(res) {
  if (!res) return;
  BUS.clients.delete(res);
  if (res.__cid && BUS.byCid.get(res.__cid) === res) BUS.byCid.delete(res.__cid);
  res.__q = null;
  res.__qb = 0;
  res.__inflightBytes = 0;
  res.__draining = false;
  res.__replaying = false;
}
function waitDrain(res) {
  if (res.destroyed || res.writableEnded || res.writableLength === 0) return null;
  return new Promise((r) => {
    const go = () => { clearInterval(t); res.off("drain", go); res.off("close", go); res.off("error", go); r(); };
    const t = setInterval(() => { if (res.destroyed || res.writableEnded || res.writableLength === 0) go(); }, 200);
    t.unref?.();
    res.once("drain", go); res.once("close", go); res.once("error", go);
  });
}
async function drainClientQueue(res, waitFirst = false) {
  if (res.__draining) return;
  res.__draining = true;
  try {
    if (waitFirst) {
      const w = waitDrain(res);
      if (w) await w;
    }
    while (!res.destroyed && !res.writableEnded && Array.isArray(res.__q) && res.__q.length) {
      // 局部批仍在内存里，不能从账上提前抹掉：__qb 只算尚未开写的，__inflightBytes 算这批尚未写完的。
      const q = res.__q, qBytes = res.__qb || 0;
      res.__q = []; res.__qb = 0;
      res.__inflightBytes = (res.__inflightBytes || 0) + qBytes;
      for (let i = 0; i < q.length; i++) {
        const l = q[i];
        if (res.destroyed || res.writableEnded) return;
        const w = writePaced(res, l);
        if (w) await w;
        q[i] = null;             // 写完立即释放本批对 Buffer 的引用
        res.__inflightBytes = Math.max(0, (res.__inflightBytes || 0) - l.length);
      }
    }
    res.__q = null;
    res.__qb = 0;
    res.__inflightBytes = 0;
    res.__replaying = false;
  } finally {
    res.__draining = false;
    if (res.destroyed || res.writableEnded) dropClient(res);
  }
}
function busWrite(res, line) {
  try {
    if (res.destroyed || res.writableEnded) { dropClient(res); return; }
    const buf = typeof line === "string" ? Buffer.from(line) : line;
    if (res.__q) {                    // 还在补发或背压排水：先排队；排太多说明对端根本不收，断掉让它重连
      const cap = res.__replaying ? REPLAY_MAX : LIVE_MAX;
      const total = (res.__qb || 0) + (res.__inflightBytes || 0) + buf.length;
      if (total > cap) { dropClient(res); res.destroy(); return; }
      res.__q.push(buf); res.__qb = (res.__qb || 0) + buf.length;
      return;
    }
    // 订阅者读得太慢（WebView 在后台被冻住）：别让它把网关内存撑爆，断掉让它重连续传
    if ((res.writableLength || 0) + buf.length > LIVE_MAX) { dropClient(res); res.destroy(); return; }
    if (!res.write(buf)) {
      res.__q = [];
      res.__qb = 0;
      drainClientQueue(res, true).catch(() => { dropClient(res); try { res.destroy(); } catch {} });
    }
  } catch { dropClient(res); try { res.destroy(); } catch {} }
}
// 心跳只发给直接写的连接：还在补发 / 背压排水（res.__q）的连接本身就在出数据，心跳排到积压后面也没意义
export function startHeartbeat() {
  if (LIVE) setInterval(() => { for (const c of BUS.clients) if (!c.__q) busWrite(c, 'data: {"type":"hb"}\n\n'); }, 10000).unref();
}
const BUS_WHY_RE = /^(stall|lag|boot|connecting|vis|gone|nohello)$/;
// 诊断日志按 why 做 10s 限频聚合，避免异常重连循环同步写盘冲刷 gateway.log
const sseLogGate = new Map();
function logSseRecover(key, msg) {
  if (!LIVE) return;
  const now = Date.now();
  const st = sseLogGate.get(key) || { at: 0, n: 0 };
  if (now - st.at > 10e3) {
    log(`${msg}${st.n ? `（此前 10 秒内另有 ${st.n} 次同类重连）` : ""}`);
    st.at = now; st.n = 0;
  } else {
    st.n++;
  }
  sseLogGate.set(key, st);
}
// 篡改留痕（tamper.mjs）：有新的就推给界面，界面提示一次，点「知道了」回 /api/tamper/ack
onTamper((list) => publish({ type: "tamper", tamper: list }));

// ── 路由：/api/events /api/state ──
export async function routeBus(req, res, u, p) {
  // ── 事件流：所有生成进度都从这里推，前端只订阅 ──
  if (req.method === "GET" && p === "/api/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.socket?.setNoDelay?.(true);
    const lastId = String(req.headers["last-event-id"] || u.searchParams.get("since") || "");
    const m = lastId.match(/^([0-9a-z]+)\.(\d+)$/);
    const since = m && m[1] === BOOT ? Number(m[2]) : -1;
    // 先把攒着的增量发出去再判断续不续得上：反过来的话 flush 可能正好把 since 的下一条挤出环，hello 却说续得上（审查 #50 S2-06）
    for (const r of RUNS.values()) flushPend(r);
    const first = BUS.ring[0];
    const resume = since >= 0 && since <= BUS.seq && (since === BUS.seq || (first && first.seq <= since + 1));
    const notifyClient = u.searchParams.get("notify") === "1";
    const helloExtra = {};
    if (notifyClient) {
      for (const fn of HELLO_NOTIFY_PROVIDERS) {
        try { Object.assign(helloExtra, fn() || {}); } catch {}
      }
    }
    const catchupLines = [];
    // hello 已携带 BUS.seq 处的最新权威 snapshot()，补播环里跳过历史 state 快照避免将前端状态倒流回旧快照（P0-12）
    if (resume) {
      for (const r of BUS.ring) {
        if (r.seq > since && r.type !== "state") catchupLines.push(r.line);
      }
    }
    const catchup = catchupLines.length;
    const rawWhy = String(u.searchParams.get("why") || "");
    const why = BUS_WHY_RE.test(rawWhy) ? rawWhy : "";
    if ((why && why !== "vis") || (resume && catchup >= 5)) {
      const k = why || "resume";
      const idle = Math.max(0, Math.round(Number(u.searchParams.get("idle")) || 0));
      logSseRecover(k, `[sse] 恢复重连 why=${k} resume=${resume} catchup=${catchup} seq=${since}->${BUS.seq}${idle ? ` idle=${Math.round(idle / 1000)}s` : ""}`);
    }
    const cid = `${BOOT}-${(++cidSeq).toString(36)}`;
    // 要补发的先按条取成快照（这一刻的样子；之后的增量走下面的队列），再按对端的接收速度逐条写：
    // 以前拼成一整个字符串一次写出，整轮重放几十 MB 时就是双份内存，对端不收还全堆在缓冲里（审查 v0513b 低-4）
    const head = "retry: 1500\n\n" + `data: ${JSON.stringify({ type: "hello", boot: BOOT, cid, busSeq: BUS.seq, resume, ...(resume ? { catchup } : {}), uiTag: uiTag(), ...snapshot(), ...helloExtra })}\n\n`;
    const tail = `id: ${BOOT}.${BUS.seq}\ndata: {"type":"sync"}\n\n`;
    let lines;
    if (resume) {
      lines = [head];
      for (const l of catchupLines) lines.push(l);
      lines.push(tail);
    } else {
      // 续不上（网关重启过 / 断得太久）：把正在跑的每一轮从头重放（前端按会话自己认领）。
      // 边写边序列化，不先整轮 JSON.stringify 成一个数组（那等于把 run.log 再复制一份，0.6.9 审计 195-T.3）。
      // 这一刻的条数先记下，之后新来的走下面的队列；最后一条会被后到的增量就地续写，先按此刻的样子定下来，免得和队列里的重复
      // 正在看的会话（focus=会话号，run=轮次号，前端换视图时带上）的轮次排最前：别的会话的长轮再大，也不挡着目标首屏（#188）。
      // 只调顺序不删：前端按会话自己认领，别的视图要的东西照样都在
      const focus = String(u.searchParams.get("focus") || ""), fRuns = new Set(String(u.searchParams.get("run") || "").split(",").filter(Boolean).slice(0, 64));
      const mine = (r) => (focus && r.sessionId === focus) || fRuns.has(r.id) ? 0 : 1;
      const logs = runList().sort((a, b) => mine(a) - mine(b) || a.startedAt - b.startedAt).map((r) => {
        const n = r.log.length;
        // 固定接收时的事件数组；之后 trimRunLogIfNeeded 对 run.log 原地 splice，也不能移动本次重放的下标。
        // 只浅拷数组引用，不提前序列化；最后一条仍按此刻快照序列化，后续增量只走下方队列。
        return { items: r.log.slice(0, Math.max(0, n - 1)), last: n ? `data: ${JSON.stringify(r.log[n - 1])}\n\n` : null };
      });
      lines = (function* () {
        yield head;
        for (const { items, last } of logs) {
          for (const ev of items) yield `data: ${JSON.stringify(ev)}\n\n`;
          if (last) yield last;
        }
        yield tail;
      })();
    }
    // 同时连着的事件流有上限：一直开新连接不关的，最早那条让位
    if (BUS.clients.size >= CLIENTS_MAX) { const old = BUS.clients.values().next().value; dropClient(old); try { old.destroy(); } catch {} }
    res.__notify = notifyClient;
    res.__replaying = true;
    res.__q = [];                     // 补发期间新来的事件先排在这里，补完接着发，顺序不乱
    res.__qb = 0;
    BUS.clients.add(res);
    res.__cid = cid;
    BUS.byCid.set(cid, res);
    const onGone = () => dropClient(res);
    const onOnce = (t, ev, fn) => (typeof t?.once === "function" ? t.once(ev, fn) : typeof t?.on === "function" ? t.on(ev, fn) : null);
    onOnce(req, "close", onGone);
    onOnce(res, "close", onGone);
    onOnce(res, "error", onGone);
    (async () => {
      try {
        for (const l of lines) {
          if (res.destroyed || res.writableEnded) return;
          const w = writePaced(res, l);
          if (w) await w;
        }
        // 补发期间排着的也按对端速度一批批写，写的时候新来的接着排；排空了才转成直接写。
        // 以前一口气同步写完：排了十几 MB 时响应缓冲一下子超过上面「读得太慢」的 8MB 线，下一条事件就把正常在读的连接断了（#192）
        await drainClientQueue(res, false);
      } catch {
        dropClient(res);
        try { res.destroy(); } catch {}
      } finally {
        if (res.destroyed || res.writableEnded) dropClient(res);
      }
    })();
    return;
  }
  // 探活：attached=false 说明网关这头已经没有这条连接（被背压上限断掉 / 让位），前端应立刻续传重连；
  // 还在的话往这条流上写一个 pong，前端几秒内收不到就说明流本身卡了。writable/queued 只作诊断
  if (req.method === "GET" && p === "/api/bus/ping") {
    const c = BUS.byCid.get(String(u.searchParams.get("cid") || ""));
    const wasAttached = !!c && BUS.clients.has(c) && !c.destroyed && !c.writableEnded;
    const n = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Number(u.searchParams.get("n")) || 0)));
    if (wasAttached) busWrite(c, `data: {"type":"pong","n":${n}}\n\n`);
    const attached = !!c && BUS.clients.has(c) && !c.destroyed && !c.writableEnded;
    return sendJson(res, 200, { attached, writable: attached ? c.writableLength : 0, queued: attached ? (c.__qb || 0) + (c.__inflightBytes || 0) : 0 });
  }
  if (req.method === "GET" && p === "/api/state") return sendJson(res, 200, { ...snapshot(), busBoot: BOOT, busSeq: BUS.seq });
  if (req.method === "POST" && p === "/api/tamper/ack") {
    tamperAck(u.searchParams.get("id"));
    return sendJson(res, 200, { ok: true, tamper: tamperPending() });
  }
  return NEXT;
}
