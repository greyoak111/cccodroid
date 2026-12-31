// 自定义接口的客户端正向代理（http://、https://、socks5://、socks5h://）。
// 仅由网关本机发起上游请求时使用：不注入 claude / Bash 子进程环境变量，也不向前端回传代理口令。
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { Readable } from "node:stream";
import { CFG, tz } from "./config.mjs";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const DEFAULT_PORTS = { "http:": 80, "https:": 443, "socks5:": 1080, "socks5h:": 1080 };
const CONNECT_TIMEOUT_MS = 15000;
const HEADER_MAX_BYTES = 16384;
const PROXY_URL_MAX_LEN = 512;
const AGENTS_MAX = 64;
const AGENTS = new Map();
const EXTRA_LOCAL_PORTS = new Set();

export function noteLocalServicePort(port) {
  const n = Number(port);
  if (Number.isInteger(n) && n > 0 && n <= 65535) EXTRA_LOCAL_PORTS.add(n);
}

const stripBrackets = (h) => (h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h);
export function isLoopbackHost(h) {
  const x = stripBrackets(String(h || "").toLowerCase().replace(/\.$/, ""));
  return x === "localhost" || x.endsWith(".localhost") || x === "0.0.0.0" || /^127\.\d+\.\d+\.\d+$/.test(x) ||
    x === "::" || x === "::1" || x === "0:0:0:0:0:0:0:0" || x === "0:0:0:0:0:0:0:1" ||
    /^::ffff:(?:127\.|7f[0-9a-f]{2}:)/i.test(x);
}
function isSelfServicePort(port) {
  const llamaPort = Number(process.env.CCAPP_LLAMA_PORT) || 8811;
  return port === Number(CFG.port) || port === Number(CFG.bridgePort) || port === llamaPort || EXTRA_LOCAL_PORTS.has(port);
}

function badProxy(msg) {
  const err = new Error(msg);
  err.code = "bad_proxy";
  return err;
}

export function parseProxyUrl(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return null;
  if (s.length > PROXY_URL_MAX_LEN || /[\u0000-\u0020\u007f\\]/.test(s)) {
    throw badProxy(tz("代理地址格式不正确，请填写 http:// 或 socks5:// 加主机与端口"));
  }
  let u;
  try { u = new URL(s); } catch {
    throw badProxy(tz("代理地址格式不正确，请填写 http:// 或 socks5:// 加主机与端口"));
  }
  if (!ALLOWED_PROTOCOLS.has(u.protocol)) {
    throw badProxy(tz("代理协议仅支持 http://、https://、socks5:// 或 socks5h://"));
  }
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash) {
    throw badProxy(tz("代理地址不能包含路径、查询参数或片段"));
  }
  const hostname = stripBrackets(u.hostname || "");
  const hostBytes = Buffer.byteLength(hostname, "utf8");
  if (!hostname || hostBytes > 253 || /[\u0000-\u0020\u007f/@\\]/.test(hostname)) {
    throw badProxy(tz("代理地址格式不正确，请填写 http:// 或 socks5:// 加主机与端口"));
  }
  const port = u.port ? Number(u.port) : DEFAULT_PORTS[u.protocol];
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw badProxy(tz("代理端口须在 1 到 65535 之间"));
  }
  if (isLoopbackHost(hostname) && isSelfServicePort(port)) {
    throw badProxy(tz("代理地址不能指向本应用自己的本地服务端口"));
  }
  let username = "", password = "";
  try {
    username = u.username ? decodeURIComponent(u.username) : "";
    password = u.password ? decodeURIComponent(u.password) : "";
  } catch {
    throw badProxy(tz("代理账号或密码编码无效"));
  }
  if (/[\u0000-\u001f\u007f]/.test(username) || /[\u0000-\u001f\u007f]/.test(password)) {
    throw badProxy(tz("代理账号或密码不能包含控制字符"));
  }
  if (!username && password) {
    throw badProxy(tz("填写代理密码时须同时填写代理用户名"));
  }
  const isSocks = u.protocol === "socks5:" || u.protocol === "socks5h:";
  if (!isSocks && username.includes(":")) {
    throw badProxy(tz("HTTP 代理用户名不能包含冒号"));
  }
  if (isSocks && (username || password)) {
    if (Buffer.byteLength(username, "utf8") > 255 || Buffer.byteLength(password, "utf8") > 255) {
      throw badProxy(tz("SOCKS5 代理账号或密码长度不能超过 255 字节"));
    }
  }
  const hostFmt = net.isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  const authFmt = username
    ? `${encodeURIComponent(username)}${password ? ":" + encodeURIComponent(password) : ""}@`
    : "";
  const href = `${u.protocol}//${authFmt}${hostFmt}:${port}`;
  // URL 会扩展非 ASCII 字符；持久化串还会补默认端口、重编码凭据。两种形式都必须能再次解析。
  if (u.href.length > PROXY_URL_MAX_LEN || href.length > PROXY_URL_MAX_LEN ||
      (s !== href && new URL(href).href.length > PROXY_URL_MAX_LEN)) {
    throw badProxy(tz("代理地址格式不正确，请填写 http:// 或 socks5:// 加主机与端口"));
  }
  return {
    protocol: u.protocol,
    isSocks,
    hostname,
    port,
    username,
    password,
    hasAuth: !!(username || password),
    origin: `${u.protocol}//${hostFmt}:${port}`,
    href,
  };
}

export function normalizeProxyUrl(raw) {
  const p = parseProxyUrl(raw);
  return p ? p.href : "";
}

export function tryNormalizeProxyUrl(raw) {
  try { return normalizeProxyUrl(raw); } catch { /* 启动清洗坏配置时回退为空 */ return ""; }
}

export function proxyHasAuth(raw) {
  try { return !!parseProxyUrl(raw)?.hasAuth; } catch { /* 非法代理串按无认证处理 */ return false; }
}

export function maskProxyOrigin(raw) {
  try { return parseProxyUrl(raw)?.origin || ""; } catch { /* 非法代理串不回显原值 */ return ""; }
}

export function redactProxySecret(text, raw) {
  let out = String(text == null ? "" : text).replace(/(\b(?:https?|socks5h?):\/\/)[^/\s@]+@/gi, "$1***@");
  let p = null;
  try { p = parseProxyUrl(raw); } catch { /* 代理本身未通过解析时仅按通用 URL 规则脱敏 */ p = null; }
  if (!p || !p.hasAuth) return out;
  for (const secret of [p.password, p.username, encodeURIComponent(p.password), encodeURIComponent(p.username)]) {
    if (secret && secret.length >= 4) out = out.split(secret).join("…");
  }
  return out;
}

function ipv6ToBytes(ip) {
  let addr = stripBrackets(ip);
  let v4Tail = null;
  if (addr.includes(".")) {
    const idx = addr.lastIndexOf(":");
    if (idx < 0) return null;
    const parts = addr.slice(idx + 1).split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    v4Tail = [(parts[0] << 8) | parts[1], (parts[2] << 8) | parts[3]];
    addr = addr.slice(0, idx) + ":0:0";
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parseSide = (s) => (s ? s.split(":").map((g) => parseInt(g, 16)) : []);
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if ([...left, ...right].some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if ((halves.length === 2 && fill < 1) || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array(fill).fill(0), ...right];
  if (v4Tail) { groups[6] = v4Tail[0]; groups[7] = v4Tail[1]; }
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) out.writeUInt16BE(groups[i], i * 2);
  return out;
}

function createSocketReader(socket) {
  let buf = Buffer.alloc(0), ended = false, sockErr = null, waiter = null;
  const wake = () => { if (waiter) { const w = waiter; waiter = null; w(); } };
  const onData = (chunk) => { buf = buf.length ? Buffer.concat([buf, chunk]) : chunk; wake(); };
  const onEnd = () => { ended = true; wake(); };
  const onClose = () => { ended = true; wake(); };
  const onError = (err) => { sockErr = err; ended = true; wake(); };
  socket.on("data", onData);
  socket.on("end", onEnd);
  socket.on("close", onClose);
  socket.on("error", onError);
  return {
    async readExact(n) {
      while (buf.length < n) {
        if (sockErr) throw sockErr;
        if (ended) throw new Error("proxy closed connection unexpectedly");
        await new Promise((r) => { waiter = r; });
      }
      const out = buf.subarray(0, n);
      buf = buf.subarray(n);
      return out;
    },
    async readUntilDoubleCrlf(maxBytes) {
      for (;;) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx >= 0) {
          if (idx + 4 > maxBytes) throw new Error("proxy response headers too large");
          const head = buf.subarray(0, idx).toString("latin1");
          buf = buf.subarray(idx + 4);
          return head;
        }
        if (buf.length > maxBytes) throw new Error("proxy response headers too large");
        if (sockErr) throw sockErr;
        if (ended) throw new Error("proxy closed connection before completing CONNECT");
        await new Promise((r) => { waiter = r; });
      }
    },
    detach() {
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onClose);
      socket.off("error", onError);
      const rest = buf;
      buf = Buffer.alloc(0);
      return rest;
    },
  };
}

function writeChunk(socket, data) {
  return new Promise((resolve, reject) => {
    socket.write(data, (err) => (err ? reject(err) : resolve()));
  });
}

function waitForConnect(sock, readyEvent) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      sock.off(readyEvent, onReady);
      sock.off("error", onErr);
      sock.off("close", onClose);
    };
    const onErr = (err) => { cleanup(); reject(err); };
    const onClose = () => onErr(new Error("proxy closed connection during handshake"));
    const onReady = () => { cleanup(); resolve(); };
    sock.once("error", onErr);
    sock.once("close", onClose);
    sock.once(readyEvent, onReady);
  });
}

function connectProxySocket(proxy, register) {
  const useTls = proxy.protocol === "https:";
  const servername = useTls && !net.isIP(proxy.hostname) ? proxy.hostname : undefined;
  const sock = useTls
    ? tls.connect({ host: proxy.hostname, port: proxy.port, ...(servername ? { servername } : {}) })
    : net.connect({ host: proxy.hostname, port: proxy.port });
  register(sock);
  sock.setNoDelay(true);
  return waitForConnect(sock, useTls ? "secureConnect" : "connect");
}

async function handshakeSocks5(reader, socket, proxy, targetHost, targetPort, checkOpen) {
  const offer = proxy.hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
  await writeChunk(socket, offer);
  checkOpen();
  const pick = await reader.readExact(2);
  checkOpen();
  if (pick[0] !== 0x05) throw new Error("invalid SOCKS5 greeting version");
  if (pick[1] === 0xff) throw new Error("SOCKS5 proxy rejected authentication methods");
  if (pick[1] === 0x02) {
    if (!proxy.hasAuth) throw new Error("SOCKS5 proxy requires authentication");
    const uBuf = Buffer.from(proxy.username, "utf8");
    const pBuf = Buffer.from(proxy.password, "utf8");
    await writeChunk(socket, Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
    checkOpen();
    const authRes = await reader.readExact(2);
    checkOpen();
    if (authRes[0] !== 0x01 || authRes[1] !== 0x00) throw new Error("SOCKS5 proxy authentication failed");
  } else if (pick[1] !== 0x00) {
    throw new Error(`SOCKS5 proxy unsupported auth method (${pick[1]})`);
  }
  const ipKind = net.isIP(targetHost);
  let addrPart;
  if (ipKind === 4) {
    addrPart = Buffer.from([0x01, ...targetHost.split(".").map(Number)]);
  } else if (ipKind === 6) {
    const v6 = ipv6ToBytes(targetHost);
    if (!v6) throw new Error("invalid IPv6 target host");
    addrPart = Buffer.concat([Buffer.from([0x04]), v6]);
  } else {
    const hBuf = Buffer.from(targetHost, "utf8");
    if (!hBuf.length || hBuf.length > 255) throw new Error("invalid target hostname length");
    addrPart = Buffer.concat([Buffer.from([0x03, hBuf.length]), hBuf]);
  }
  const portBuf = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]);
  await writeChunk(socket, Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));
  checkOpen();
  const head = await reader.readExact(4);
  checkOpen();
  if (head[0] !== 0x05) throw new Error("invalid SOCKS5 reply version");
  if (head[1] !== 0x00) throw new Error(`SOCKS5 connect failed (code ${head[1]})`);
  if (head[3] === 0x01) await reader.readExact(6);
  else if (head[3] === 0x04) await reader.readExact(18);
  else if (head[3] === 0x03) {
    const len = (await reader.readExact(1))[0];
    checkOpen();
    await reader.readExact(len + 2);
  } else {
    throw new Error(`SOCKS5 invalid bound address type (${head[3]})`);
  }
  checkOpen();
}

async function handshakeHttpConnect(reader, socket, proxy, targetHost, targetPort, checkOpen) {
  const authority = net.isIP(targetHost) === 6 ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
  let req = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n`;
  if (proxy.hasAuth) {
    const token = Buffer.from(`${proxy.username}:${proxy.password}`, "utf8").toString("base64");
    req += `Proxy-Authorization: Basic ${token}\r\n`;
  }
  req += "\r\n";
  await writeChunk(socket, req);
  checkOpen();
  const head = await reader.readUntilDoubleCrlf(HEADER_MAX_BYTES);
  checkOpen();
  const line = head.split("\r\n", 1)[0] || "";
  const m = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(line);
  if (!m) throw new Error("invalid HTTP proxy CONNECT response");
  const code = Number(m[1]);
  if (code === 407) throw new Error("HTTP proxy authentication required (407)");
  if (code !== 200) throw new Error(`HTTP proxy CONNECT failed (HTTP ${code})`);
}

function upgradeToTls(socket, targetHost, targetPort, options, register) {
  const servername = options.servername || (net.isIP(targetHost) ? undefined : targetHost);
  const tlsSock = tls.connect({
    socket,
    host: targetHost,
    port: targetPort,
    ...(servername ? { servername } : {}),
    rejectUnauthorized: options.rejectUnauthorized !== false,
  });
  register(tlsSock);
  return waitForConnect(tlsSock, "secureConnect");
}

async function dialProxyTunnel(proxy, options, isHttps) {
  if (isLoopbackHost(proxy.hostname) && isSelfServicePort(proxy.port)) {
    throw badProxy(tz("代理地址不能指向本应用自己的本地服务端口"));
  }
  const targetHost = stripBrackets(String(options.host || options.hostname || ""));
  const targetPort = Number(options.port) || (isHttps ? 443 : 80);
  if (!targetHost || /[\u0000-\u0020\u007f/@\\]/.test(targetHost) || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error("invalid proxy tunnel target");
  }
  let rawSock = null, finalSock = null, timer = null, closed = false, dialError = null;
  // 建连完成到下一阶段接管之间也可能收到 error，在整个拨号周期保留监听。
  const onDialError = (err) => { dialError ||= err; };
  const discard = (sock) => {
    if (!sock) return;
    sock.on("error", () => { /* 超时后仍可能收到迟到的连接错误 */ });
    try { sock.destroy(); } catch { /* 底层连接可能已经关闭 */ }
  };
  const checkOpen = () => {
    if (closed) throw new Error("proxy tunnel closed");
    if (dialError) throw dialError;
  };
  const register = (sock, final = false) => {
    if (closed) { discard(sock); checkOpen(); }
    if (final) finalSock = sock;
    else rawSock = sock;
    sock.on("error", onDialError);
  };
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      closed = true;
      reject(new Error("proxy tunnel connection timed out"));
    }, CONNECT_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    const socket = await Promise.race([timeoutPromise, (async () => {
      await connectProxySocket(proxy, register);
      checkOpen();
      const reader = createSocketReader(rawSock);
      let rest;
      try {
        if (proxy.isSocks) await handshakeSocks5(reader, rawSock, proxy, targetHost, targetPort, checkOpen);
        else await handshakeHttpConnect(reader, rawSock, proxy, targetHost, targetPort, checkOpen);
        checkOpen();
      } finally {
        rest = reader.detach();
      }
      if (isHttps) {
        if (rest.length > 0) throw new Error("unexpected pre-TLS bytes from proxy");
        await upgradeToTls(rawSock, targetHost, targetPort, options, (sock) => register(sock, true));
        checkOpen();
        return finalSock;
      }
      if (rest.length > 0) rawSock.unshift(rest);
      return rawSock;
    })()]);
    checkOpen();
    return socket;
  } catch (err) {
    closed = true;
    discard(finalSock);
    discard(rawSock);
    const clean = new Error(redactProxySecret(err?.message || "proxy tunnel failed", proxy.href));
    if (err?.code) clean.code = err.code;
    throw clean;
  } finally {
    if (timer) clearTimeout(timer);
    rawSock?.off("error", onDialError);
    finalSock?.off("error", onDialError);
  }
}

export function proxyAgentFor(proxyRaw, isHttps = true) {
  const proxy = parseProxyUrl(proxyRaw);
  if (!proxy) return undefined;
  const key = `${isHttps ? "https" : "http"}\0${proxy.href}`;
  const hit = AGENTS.get(key);
  if (hit) {
    AGENTS.delete(key);
    AGENTS.set(key, hit);
    return hit;
  }
  const Base = isHttps ? https.Agent : http.Agent;
  const agent = new Base({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });
  agent.createConnection = (options, oncreate) => {
    dialProxyTunnel(proxy, options, isHttps).then((sock) => oncreate(null, sock), (err) => oncreate(err));
    return null;
  };
  if (AGENTS.size >= AGENTS_MAX) {
    const [oldKey, oldAgent] = AGENTS.entries().next().value;
    AGENTS.delete(oldKey);
    oldAgent.destroy();
  }
  AGENTS.set(key, agent);
  return agent;
}

export function proxyFetch(input, opts = {}) {
  const u = input instanceof URL ? input : new URL(String(input));
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return Promise.reject(new Error(`unsupported protocol ${u.protocol}`));
  }
  const isHttps = u.protocol === "https:";
  const agent = isLoopbackHost(u.hostname) ? undefined : proxyAgentFor(opts.proxy, isHttps);
  const mod = isHttps ? https : http;
  const method = opts.method ? String(opts.method).toUpperCase() : "GET";
  const headers = { ...(opts.headers || {}) };
  const body = opts.body == null ? null : (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body), "utf8"));
  if (body && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["content-length"] = String(body.length);
  }
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(opts.signal.reason || new Error("The operation was aborted"));
      return;
    }
    let settled = false, response;
    const cleanup = () => opts.signal?.removeEventListener("abort", onAbort);
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    const req = mod.request(u, { method, headers, agent }, (res) => {
      if (settled) { res.destroy(); return; }
      response = res;
      const status = res.statusCode || 502;
      const resHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) for (const item of v) resHeaders.append(k, item);
        else if (v !== undefined) resHeaders.set(k, String(v));
      }
      const noBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
      if (noBody) {
        res.resume();
        cleanup();
        finish(resolve, new Response(null, { status, statusText: res.statusMessage || "", headers: resHeaders }));
        return;
      }
      res.once("close", cleanup);
      const webBody = Readable.toWeb(res);
      finish(resolve, new Response(webBody, { status, statusText: res.statusMessage || "", headers: resHeaders }));
    });
    const onAbort = () => {
      const reason = opts.signal?.reason || new Error("The operation was aborted");
      const err = reason instanceof Error ? reason : new Error(String(reason));
      response?.destroy(err);
      req.destroy(err);
      finish(reject, reason);
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => {
      cleanup();
      const clean = new Error(redactProxySecret(err?.message || "request failed", opts.proxy));
      if (err?.code) clean.code = err.code;
      finish(reject, clean);
    });
    if (body) req.end(body);
    else req.end();
  });
}
