// 流式补尾：给自定义接口（第三方调用）垫一层本地转发，专治「回答明明说完了，流的结尾却没收好」。
//
// 群友截图（cn:deepseek-v4.1-flash，10-25）：每到最后总结那条，正文出完，上游没发 message_delta（stop_reason）
// 就断了线 / 塞了个坏事件。claude 把这当「中途掐断」，半截不进记录，补一句 cut off mid-stream 再请求一遍 ——
// 界面上就是「整段撤回、重新输出」，厂商那边记两次调用，最多还会连着来几轮。
//
// 做法：只看 POST /v1/messages 的 SSE。所有内容块都已闭合、且出过正文或工具调用时，上游断线 / 报错 / 结束都算「说完了」，
// 替它补上 message_delta（有工具调用 = tool_use，否则 end_turn）+ message_stop。块还开着就照样断开，交给 claude 自己恢复。
// 非 JSON 的 data（OpenAI 式的 [DONE]）直接丢掉。其它请求原样转发。
//
// 只用于第三方接口（自定义的和预置的第三方厂商，0.6.9 审计 195-U.6）；官方账户的登录令牌按条款不能经过我们（见 claude.mjs）。
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CFG, log, tz } from "./config.mjs";
import { writePaced } from "./http.mjs";
import { isLoopbackHost, noteLocalServicePort, proxyAgentFor, redactProxySecret, tryNormalizeProxyUrl } from "./proxy-agent.mjs";

// key：每次启动随机。地址里只放「通道号」= HMAC(key, 上游)，上游本身记在网关这张表里，不从地址里解。
// 通道号会跟着 ANTHROPIC_BASE_URL 进 claude 的环境（模型跑一句 env 就看得到，还会进记录和导出包），
// 所以它只能通到用户自己配的那一家，不能当开放代理用（审查 H6、v0513b 中-1）。也不替人加钥匙：认证头全由来请求的一方带。
// 不拦回环目标：本地跑的 LiteLLM / llama-server 就是合法的自定义接口
export const STREAMFIX = { port: 0, key: crypto.randomBytes(16).toString("hex") };
const ROUTES = new Map();                              // 通道号 → { base, proxy }（只会是配置过的自定义接口，量很小）
const ROUTES_MAX = 256;                                // 满了挤掉最久没用过的（取用时挪到队尾），在跑的通道每个请求都会续上

/** claude 的 ANTHROPIC_BASE_URL：换成本地通道，claude 往后补 /v1/messages */
export function fixedBaseUrl(baseUrl, proxyUrl = "") {
  let base;
  try { base = new URL(baseUrl); } catch { /* 非法端点在下方按是否要求代理处理 */ }
  const requireProxy = proxyUrl && !isLoopbackHost(base?.hostname);
  const proxy = requireProxy ? tryNormalizeProxyUrl(proxyUrl) : "";
  // 指定代理后禁止降级为直连。地址里带账号密码的仍不建通道，错误也不回显原始地址。
  if (!STREAMFIX.port || !base || !/^https?:\/\//.test(baseUrl) || base.username || base.password || (requireProxy && !proxy)) {
    if (requireProxy) throw Object.assign(new Error(`streamfix proxy: ${tz("不可用")}`), { code: "bad_proxy" });
    return baseUrl;
  }
  const id = crypto.createHmac("sha256", STREAMFIX.key).update(base.href + (proxy ? "\0" + proxy : "")).digest("hex").slice(0, 32);
  if (ROUTES.has(id)) ROUTES.delete(id);
  else if (ROUTES.size >= ROUTES_MAX) ROUTES.delete(ROUTES.keys().next().value);
  ROUTES.set(id, { base, proxy });
  return `http://127.0.0.1:${STREAMFIX.port}/u/${id}`;
}

/** 人工补尾时通知谁（run.mjs 挂：按会话号找到那一轮，在界面上留一条提示）。
 *  参数 (会话号|"", 文字, kind)：kind = "error" 说完之后才来的 error 被吞掉；"truncated" 流没给消息级收尾就断了，尾巴是我们补的（完整性未知） */
export const SWALLOW_HOOKS = [];

// 临时诊断探针：只记请求生命周期和 SSE 状态，不记 URL、上游地址、头值、提示词或响应正文。
// 私有开关文件存在时启用；测试可用 CCAPP_STREAM_PROBE=1。STREAM_PROBE_HOOKS 只给测试回收结构化记录。
export const STREAM_PROBE_HOOKS = [];
const PROBE_FILE = process.env.CCAPP_STREAM_PROBE_FILE || path.join(CFG.home, ".cache", "ccapp-stream-probe");
const probeEnabled = () => process.env.CCAPP_STREAM_PROBE === "1" || fs.existsSync(PROBE_FILE);
let probeSeq = 0;
function probeNote(p, event, extra = {}) {
  if (!p || !probeEnabled()) return;
  const rec = { probe: "stream", id: p.id, event, ms: Date.now() - p.startedAt, ...extra };
  log(`streamprobe ${JSON.stringify(rec)}`);
  for (const h of STREAM_PROBE_HOOKS) { try { h(rec); } catch {} }
}
function probeSse(p) {
  return p?.fix ? p.fix.snapshot() : null;
}
function beginProbe(req, isMsg) {
  if (!isMsg || !probeEnabled()) return null;
  const p = { id: ++probeSeq, startedAt: Date.now(), reqBytes: 0, resBytes: 0, fix: null };
  probeNote(p, "request", {
    contentLength: Number(req.headers["content-length"]) || null,
    headerNames: Object.keys(req.headers).sort(),       // 只留字段名；authorization / x-api-key 的值绝不进日志
  });
  req.on("data", (b) => { p.reqBytes += b.length; });
  req.on("end", () => probeNote(p, "upload_end", { requestBytes: p.reqBytes }));
  req.on("aborted", () => probeNote(p, "upload_aborted", { requestBytes: p.reqBytes }));
  req.on("error", (e) => probeNote(p, "upload_error", { code: e.code || e.name }));
  return p;
}

/** SSE 修补状态机：feed 进上游原文，吐出要发给 claude 的文本；finish 在上游结束时调用，返回补的尾巴或 null（= 该断就断）。
 *  onSwallow(文字, kind)：人工补尾时调用，kind 见 SWALLOW_HOOKS
 *  maxBuf：行缓冲上限（字节）。不是 SSE 的正文一直不出现空行时会越攒越多，超了置 overflow 让转发层断开（OBS-001） */
export function sseRepairer({ onSwallow, maxBuf = 8 << 20 } = {}) {
  let buf = "", cr = "", started = false, gotStop = false, gotMsgStop = false, outTokens = 0, outBytes = 0, overflow = false;
  const open = new Set(), kinds = new Map();
  let hasOutput = false, hasTool = false, lastEvent = "";
  const done = () => started && !gotMsgStop && open.size === 0 && hasOutput;
  const stopReason = () => (hasTool ? "tool_use" : "end_turn");
  const ev = (type, obj) => `event: ${type}\ndata: ${JSON.stringify(obj)}\n\n`;
  const tail = () => {
    let s = "";
    // 上游没给 message_delta 的用量就断了：message_start 里那个通常是 1 之类的占位，按已经吐出的内容估一个（UTF-8 约 3.5 字节一个 token，
    // 中文偏多、英文偏少），取两者大的，账本 / 用量别记成几乎为零（0.6.9 审计 200-9-07）
    if (!gotStop) s += ev("message_delta", { type: "message_delta", delta: { stop_reason: stopReason(), stop_sequence: null }, usage: { output_tokens: Math.max(outTokens, Math.ceil(outBytes / 3.5)) } });
    gotStop = true; gotMsgStop = true;
    return s + ev("message_stop", { type: "message_stop" });
  };
  function block(raw) {
    let event = "", data = [];
    for (const line of raw.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (!data.length) return raw + "\n\n";            // 注释 / 心跳
    let j;
    try { j = JSON.parse(data.join("\n")); } catch { return ""; }   // [DONE] 之类
    // data 是 null / 数字 / 数组：不是 Anthropic 的事件，原样交给 claude，别在这里按对象去读字段把网关带走（0.6.9 审计 199-9-01）
    if (!j || typeof j !== "object" || Array.isArray(j)) return raw + "\n\n";
    const t = j?.type || event;
    lastEvent = t || lastEvent;
    if (gotMsgStop) {                                 // message_stop 之后的东西一律不要
      // 回答已经说完再追一个 error：透给 claude 会整条作废、重答一遍（FIND-001），这里丢掉
      if (t === "error") log(`streamfix: 丢掉 message_stop 之后的 error 事件 ${JSON.stringify(j).slice(0, 200)}`);
      return "";
    }
    if (t === "error") {
      // 说完之后才来的报错：不让它把整条回答作废
      // 两头兼顾（0.6.9 审计 195-U.4）：照旧补成说完了——第三方端口常在说完后多塞一个假报错，交给 claude 会整段撤回重答、厂商记两次；
      // 但不再悄悄吞：报给发起的那一轮，界面上留一句「结尾报了错，回答可能不完整，可以让它继续」，真截断了用户看得见
      if (done()) {
        log(`streamfix: 吞掉结尾的 error 事件 ${JSON.stringify(j).slice(0, 200)}`);
        try { onSwallow?.(String(j.error?.message || j.message || j.error?.type || "error").slice(0, 300), "error"); } catch {}
        return tail();
      }
      return raw + "\n\n";
    }
    if (t === "message_start") { started = true; outTokens = j.message?.usage?.output_tokens || 0; }
    else if (t === "content_block_start") {
      open.add(j.index); kinds.set(j.index, j.content_block?.type);
    } else if (t === "content_block_stop") {
      open.delete(j.index);
      const k = kinds.get(j.index);
      if (k === "tool_use" || k === "server_tool_use") { hasTool = true; hasOutput = true; }
      else if (k === "text") hasOutput = true;
    } else if (t === "content_block_delta") {
      const d = j.delta || {};
      for (const k of ["text", "partial_json", "thinking"]) if (typeof d[k] === "string") outBytes += Buffer.byteLength(d[k]);
    } else if (t === "message_delta") {
      if (j.usage?.output_tokens) outTokens = j.usage.output_tokens;
      if (j.delta?.stop_reason) gotStop = true;
      else if (done()) {                              // stop_reason 给了 null：按已有内容补上
        j.delta = { ...(j.delta || {}), stop_reason: stopReason() }; gotStop = true;
        return ev("message_delta", j);
      }
    } else if (t === "message_stop") gotMsgStop = true;
    return raw + "\n\n";
  }
  return {
    feed(chunk) {
      if (overflow) return "";
      // 块尾的 \r 先留着：CRLF 正好切在两块之间时，单独把 \r 换成 \n 会多出一个空行，把事件名和 data 拆开（审查 B10）
      let c = cr + chunk; cr = "";
      if (c.endsWith("\r")) { cr = "\r"; c = c.slice(0, -1); }
      c = c.replace(/\r\n?/g, "\n");
      if (buf.length + c.length > maxBuf) { overflow = true; buf = ""; return ""; }   // OBS-001
      buf += c;
      let out = "", i;
      while ((i = buf.indexOf("\n\n")) >= 0) { const raw = buf.slice(0, i); buf = buf.slice(i + 2); if (raw.trim()) out += block(raw); }
      return out;
    },
    finish({ complete = false } = {}) {
      if (cr) { buf += "\n"; cr = ""; }
      let out = buf.trim() ? block(buf) : ""; buf = "";
      if (gotMsgStop) return out;
      if (done()) {
        log("streamfix: 上游没收尾，补 message_delta/message_stop");
        // 补尾保留（第三方端口常不发消息级收尾），但完整性未知要报给发起的那一轮：
        // 块闭合只说明内容写完了，不代表上游说完了（BUG-R01）；正常完整的流走不到这里，不会重复提示
        try { onSwallow?.("", "truncated"); } catch {}
        return out + tail();
      }
      // 上游正常收完、却连 message_start 都没出：正文不是 SSE（有的端口挂着 event-stream 回 JSON 报错）。
      // 以前返回 null，攒下的正文跟着 res.end() 一起被吞，claude 只看到空响应；正常收完就原样转下去（FIND-021）
      if (complete && !started) return out;
      return null;
    },
    snapshot() {
      return { started, gotStop, gotMsgStop, openBlocks: open.size, hasOutput, hasTool, outTokens, outBytes, overflow, lastEvent };
    },
    get complete() { return gotMsgStop; },
    get started() { return started; },
    get overflow() { return overflow; },
  };
}

function handle(req, res) {
  const m = /^\/u\/([0-9a-f]{32})(\/.*)?$/.exec(req.url || "");
  const route = m && ROUTES.get(m[1]);
  if (route) { ROUTES.delete(m[1]); ROUTES.set(m[1], route); }
  const base = route && route.base;
  if (!base) { res.writeHead(404); res.end(); return; }
  let target;
  // 路径接在 baseUrl 的路径后面，查询串两边合起来：以前整串 href 拼接，baseUrl 带 ?key=… 时 /v1/messages 落进了查询串（0.6.9 审计 200-9-08）
  try {
    const rest = new URL(m[2] || "/", "http://x");
    target = new URL(base.href);
    target.pathname = base.pathname.replace(/\/+$/, "") + rest.pathname;
    for (const [k, v] of rest.searchParams) target.searchParams.append(k, v);
    target.hash = "";
  } catch { target = null; }
  // 拼出来的地址必须还在那一家（防 // 开头、反斜杠之类把主机换掉）
  if (!target || target.origin !== base.origin || target.username || target.password) { res.writeHead(404); res.end(); return; }
  const isMsg = req.method === "POST" && /\/v1\/messages$/.test(target.pathname);
  const p = beginProbe(req, isMsg);
  const headers = { ...req.headers, host: target.host };
  delete headers.connection; delete headers.cookie;   // 只有 claude 会来，用不着 Cookie；别把浏览器的带出去
  if (isMsg) headers["accept-encoding"] = "identity";   // 要读 SSE，别让上游压缩
  const mod = target.protocol === "https:" ? https : http;
  let agent;
  if (route.proxy && !isLoopbackHost(target.hostname)) {
    // 创建通道后本地服务还可能占用代理端口。重新校验失败时只结束本次请求。
    try { agent = proxyAgentFor(route.proxy, target.protocol === "https:"); }
    catch { res.writeHead(502); res.end("bad_proxy"); return; }
  }
  let sseRes = false;      // 上游回的是不是 SSE：error 分支据此决定能不能直接销毁下游
  const up = mod.request(target, { method: req.method, headers, ...(agent ? { agent } : {}) }, (ur) => {
    // 只修 2xx、没压缩的 SSE：4xx/5xx 的错误流、上游不顾 identity 硬压缩的，原样转给 claude 自己认（0.6.9 审计 200-9-06）
    const enc = String(ur.headers["content-encoding"] || "identity").toLowerCase();
    const sse = isMsg && (ur.statusCode || 0) >= 200 && ur.statusCode < 300 && (enc === "identity" || enc === "") && /text\/event-stream/i.test(String(ur.headers["content-type"] || ""));
    sseRes = sse;
    if (p) ur.on("data", (d) => { p.resBytes += typeof d === "string" ? Buffer.byteLength(d) : d.length; });
    probeNote(p, "response", { status: ur.statusCode || 0, sse, encoding: enc, requestBytes: p?.reqBytes || 0 });
    if (!sse) {
      res.writeHead(ur.statusCode || 502, ur.headers); ur.pipe(res);
      // pipe 不管来源半路断：上游没收完就断了，下游也立刻断，claude 马上重试，不用干等自己的超时（#102 04-007）
      const cut = (event) => (e) => {
        probeNote(p, event, { code: e?.code || e?.name, complete: ur.complete, responseBytes: p?.resBytes || 0 });
        if (!ur.complete) res.destroy();
      };
      ur.on("end", () => probeNote(p, "upstream_end", { complete: ur.complete, responseBytes: p?.resBytes || 0 }));
      ur.on("aborted", cut("upstream_aborted")); ur.on("error", cut("upstream_error")); ur.on("close", cut("upstream_close"));
      return;
    }
    const h = { ...ur.headers };
    delete h["content-length"]; delete h["content-encoding"]; delete h["transfer-encoding"];
    res.writeHead(ur.statusCode || 200, h);
    const sid = String(req.headers["x-claude-code-session-id"] || "").slice(0, 64);
    const fix = sseRepairer({ onSwallow: (msg, kind) => { for (const h of SWALLOW_HOOKS) { try { h(sid, msg, kind); } catch {} } } });
    if (p) p.fix = fix;
    let ended = false;
    const end = () => {
      if (ended) return; ended = true;
      if (res.destroyed) { probeNote(p, "finish_skipped", { reason: "downstream_destroyed", sse: probeSse(p) }); return; } // 行缓冲超限已经主动断开（OBS-001），别再往坏掉的响应里写
      const t = fix.finish({ complete: ur.complete });
      probeNote(p, "finish", { result: t === null ? "disconnect" : "end", complete: ur.complete, responseBytes: p?.resBytes || 0, sse: probeSse(p) });
      // 块还开着：真断了，原样交给 claude。连 message_start 都没有、上游又是正常收完的：不是我们认得的流，正文照常转完（FIND-021、200-9-06）
      if (t === null) { res.destroy(); return; }
      res.end(t);
    };
    ur.setEncoding("utf8");
    // 下游（claude）读得慢就停读上游，收走了再续：以前不管 write 的返回值，上游有多少吸多少，全堆在响应缓冲里（0.6.9 审计 #193）
    ur.on("data", (d) => {
      const o = fix.feed(d);
      // 不是 SSE 的正文一直不出现空行、攒过了上限：断开两头，claude 会按断流重试（OBS-001）
      if (fix.overflow) {
        log("streamfix: 行缓冲超过上限，断开这一条流让 claude 重试");
        try { ur.destroy(); } catch {}
        try { res.destroy(); } catch {}
        return;
      }
      const w = o && writePaced(res, o);
      if (w) { ur.pause(); w.then(() => { if (!res.destroyed) ur.resume(); }); }
    });
    ur.on("end", () => { probeNote(p, "upstream_end", { complete: ur.complete, responseBytes: p?.resBytes || 0 }); end(); });
    ur.on("error", (e) => { probeNote(p, "upstream_error", { code: e?.code || e?.name, complete: ur.complete, responseBytes: p?.resBytes || 0 }); end(); });
    ur.on("aborted", () => { probeNote(p, "upstream_aborted", { complete: ur.complete, responseBytes: p?.resBytes || 0 }); end(); });
    ur.on("close", () => { probeNote(p, "upstream_close", { complete: ur.complete, responseBytes: p?.resBytes || 0, sse: probeSse(p) }); end(); });
  });
  up.on("error", (e) => {
    probeNote(p, "request_error", { code: e?.code || e?.name, headersSent: res.headersSent });
    const msg = redactProxySecret(e.message, route.proxy);
    if (!res.headersSent) { res.writeHead(502, { "content-type": "application/json" }); res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: `upstream: ${msg}` } })); }
    // SSE 的补尾要靠 ur 的 aborted/error/close：这里先 destroy 会把补出来的 message_delta/message_stop 丢掉
    else if (!sseRes) res.destroy();
  });
  res.on("close", () => {
    probeNote(p, "downstream_close", { finished: res.writableFinished, requestBytes: p?.reqBytes || 0, responseBytes: p?.resBytes || 0, sse: probeSse(p) });
    if (!res.writableFinished) up.destroy();
  });
  req.pipe(up);
}

export function startStreamFix() {
  if (STREAMFIX.server) return;
  const srv = http.createServer(handle);
  const bind = () => {
    const addr = srv.address();
    if (!addr || typeof addr !== "object" || !addr.port) return;
    STREAMFIX.server = srv;
    STREAMFIX.port = addr.port;
    noteLocalServicePort(addr.port);
  };
  srv.on("error", (e) => log(`streamfix: ${e.message}`));
  srv.listen(0, "127.0.0.1", bind);
  bind();
}
