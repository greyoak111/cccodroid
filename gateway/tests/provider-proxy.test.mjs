// 自定义接口正向代理（http / https / socks5 / socks5h）：安全边界、脱敏与真实隧道回归测试
import "../gw/config.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { CFG } from "../gw/config.mjs";
import { loadCustomCard, pCustomA, customEls, T } from "./fixtures/card-vm.mjs";
import {
  isLoopbackHost,
  maskProxyOrigin,
  normalizeProxyUrl,
  noteLocalServicePort,
  parseProxyUrl,
  proxyAgentFor,
  proxyFetch,
  proxyHasAuth,
  redactProxySecret,
} from "../gw/proxy-agent.mjs";
import {
  PROVIDERS_CFG,
  discoverProviderModels,
  providerById,
  routeProviders,
  testProvider,
  upsertProvider,
} from "../gw/providers.mjs";
import { fetchModels } from "../gw/models.mjs";
import { claudeEnv } from "../gw/claude.mjs";
import { STREAMFIX, fixedBaseUrl, startStreamFix } from "../gw/streamfix.mjs";

const TARGET = "upstream.example.test";
function localUpstream(host) {
  assert.equal(host, TARGET);
  return "127.0.0.1";
}

// 非回环域名的模型发现必须走同源 HTTPS。临时证书只对该测试域名受信，不关闭 TLS 校验。
function localTls(t) {
  const keyFile = path.join(CFG.home, "proxy-test-key.pem");
  const cert = execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=" + TARGET, "-keyout", keyFile], { stdio: ["ignore", "pipe", "pipe"] });
  const key = fs.readFileSync(keyFile);
  fs.unlinkSync(keyFile);
  const connect = tls.connect;
  t.mock.method(tls, "connect", (options) => {
    assert.equal(options.host, TARGET);
    assert.equal(options.rejectUnauthorized, true);
    return connect({ ...options, ca: cert });
  });
  return { key, cert };
}

function listenServer(srv) {
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve(srv.address().port));
  });
}

function closeServer(srv) {
  return new Promise((resolve) => {
    if (!srv) return resolve();
    srv.close(() => resolve());
  });
}

async function startForwarder() {
  startStreamFix();
  for (let i = 0; i < 100 && !STREAMFIX.port; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(STREAMFIX.port);
}
after(async () => {
  await closeServer(STREAMFIX.server);
  STREAMFIX.server = null;
  STREAMFIX.port = 0;
});

/** 最小 HTTP CONNECT 代理（支持 Basic 认证校验，记录收到的目标与认证头） */
function startMockHttpConnectProxy({ expectBasic = "" } = {}) {
  const hits = [];
  const sockets = new Set();
  const srv = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  srv.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  srv.on("connect", (req, clientSocket, head) => {
    const auth = String(req.headers["proxy-authorization"] || "");
    hits.push({ authority: req.url, auth });
    if (expectBasic && auth !== `Basic ${Buffer.from(expectBasic, "utf8").toString("base64")}`) {
      clientSocket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    const [host, portStr] = String(req.url || "").split(":");
    const upstream = net.connect({ host: localUpstream(host), port: Number(portStr) }, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  return {
    hits,
    srv,
    async stop() {
      for (const s of sockets) s.destroy();
      await closeServer(srv);
    },
  };
}

/** 最小 SOCKS5（RFC 1928 + RFC 1929）代理，故意分片回包以覆盖流式半包边界 */
function startMockSocks5Proxy({ user = "", pass = "" } = {}) {
  const hits = [];
  const sockets = new Set();
  const writeSplit = async (sock, buf) => {
    for (let i = 0; i < buf.length; i++) {
      sock.write(buf.subarray(i, i + 1));
      await new Promise((r) => setImmediate(r));
    }
  };
  const srv = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    let buf = Buffer.alloc(0);
    let waiter = null;
    const wake = () => { if (waiter) { const w = waiter; waiter = null; w(); } };
    client.on("data", (c) => { buf = Buffer.concat([buf, c]); wake(); });
    client.on("error", () => {});
    const readN = async (n) => {
      while (buf.length < n) {
        if (client.destroyed) throw new Error("closed");
        await new Promise((r) => { waiter = r; });
      }
      const out = buf.subarray(0, n);
      buf = buf.subarray(n);
      return out;
    };
    (async () => {
      const gHead = await readN(2);
      assert.equal(gHead[0], 0x05);
      const methods = [...(await readN(gHead[1]))];
      if (user) {
        if (!methods.includes(0x02)) {
          await writeSplit(client, Buffer.from([0x05, 0xff]));
          client.end();
          return;
        }
        await writeSplit(client, Buffer.from([0x05, 0x02]));
        const aVer = (await readN(1))[0];
        assert.equal(aVer, 0x01);
        const uLen = (await readN(1))[0];
        const gotU = (await readN(uLen)).toString("utf8");
        const pLen = (await readN(1))[0];
        const gotP = (await readN(pLen)).toString("utf8");
        if (gotU !== user || gotP !== pass) {
          await writeSplit(client, Buffer.from([0x01, 0x01]));
          client.end();
          return;
        }
        await writeSplit(client, Buffer.from([0x01, 0x00]));
      } else {
        await writeSplit(client, Buffer.from([0x05, 0x00]));
      }
      const req = await readN(4);
      assert.equal(req[0], 0x05);
      assert.equal(req[1], 0x01);
      let targetHost = "";
      if (req[3] === 0x01) {
        targetHost = [...(await readN(4))].join(".");
      } else if (req[3] === 0x03) {
        const len = (await readN(1))[0];
        targetHost = (await readN(len)).toString("utf8");
      } else {
        throw new Error("unexpected atyp " + req[3]);
      }
      const pBytes = await readN(2);
      const targetPort = (pBytes[0] << 8) | pBytes[1];
      hits.push({ atyp: req[3], host: targetHost, port: targetPort });
      const rest = buf;
      const upstream = net.connect({ host: localUpstream(targetHost), port: targetPort }, async () => {
        await writeSplit(client, Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        if (rest.length) upstream.write(rest);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    })().catch(() => client.destroy());
  });
  return {
    hits,
    srv,
    async stop() {
      for (const s of sockets) s.destroy();
      await closeServer(srv);
    },
  };
}

test("proxy-agent：URL 校验、协议白名单、自环阻断与凭据脱敏", () => {
  assert.equal(normalizeProxyUrl(""), "");
  assert.equal(normalizeProxyUrl("  http://127.0.0.1:7890/ "), "http://127.0.0.1:7890");
  assert.equal(normalizeProxyUrl("socks5://192.168.1.2:1080"), "socks5://192.168.1.2:1080");
  assert.equal(normalizeProxyUrl("socks5h://alice:Sec%40ret@198.51.100.9:1080"), "socks5h://alice:Sec%40ret@198.51.100.9:1080");
  assert.equal(normalizeProxyUrl("socks5://[::1]:1080"), "socks5://[::1]:1080");
  assert.equal(proxyHasAuth("http://127.0.0.1:7890"), false);
  assert.equal(proxyHasAuth("socks5://alice:secret@1.2.3.4:1080"), true);
  assert.equal(maskProxyOrigin("socks5://alice:secret@1.2.3.4:1080"), "socks5://1.2.3.4:1080");
  const encoded = normalizeProxyUrl(`http://alice:${"密".repeat(50)}@example.test`);
  assert.equal(normalizeProxyUrl(encoded), encoded);
  assert.throws(() => normalizeProxyUrl(`http://alice:${"密".repeat(60)}@example.test`), { code: "bad_proxy" });
  assert.throws(() => normalizeProxyUrl(`http://alice:${"$".repeat(180)}@example.test`), { code: "bad_proxy" });

  // 协议、路径、查询、片段、冒号用户名、空用户名密码一律拒绝
  for (const bad of [
    "socks4://127.0.0.1:1080",
    "ftp://127.0.0.1:21",
    "127.0.0.1:7890",
    "http://127.0.0.1:7890/v1",
    "http://127.0.0.1:7890?x=1",
    "socks5://127.0.0.1:1080#frag",
    "socks5://:onlypass@127.0.0.1:1080",
  ]) {
    assert.throws(() => parseProxyUrl(bad), { code: "bad_proxy" }, bad);
  }

  // 本机自环阻断：网关端口、桥端口、登记过的 streamfix 端口均拒绝
  noteLocalServicePort(54321);
  for (const selfUrl of [
    `http://127.0.0.1:${CFG.port}`,
    `socks5://localhost:${CFG.bridgePort}`,
    "http://[::1]:54321",
    "http://[::ffff:127.0.0.2]:54321",
    "http://proxy.localhost.:54321",
    "http://0.0.0.0:54321",
    "socks5://[::]:54321",
  ]) {
    assert.throws(() => parseProxyUrl(selfUrl), { code: "bad_proxy" }, selfUrl);
  }

  // 错误脱敏：既擦 URL userinfo，也擦回显的用户名/密码原文
  const raw = "socks5://proxyUser9:SuperSecretPass9@198.51.100.7:1080";
  const dirty = "connect via socks5://proxyUser9:SuperSecretPass9@198.51.100.7:1080 failed: bad SuperSecretPass9 for proxyUser9";
  const clean = redactProxySecret(dirty, raw);
  assert.ok(!clean.includes("SuperSecretPass9"), clean);
  assert.ok(!clean.includes("proxyUser9"), clean);
});

test("proxy-agent：缓存满时按最近使用顺序销毁淘汰的 Agent", (t) => {
  const url = "http://cache.example.test:20000";
  const first = proxyAgentFor(url);
  const second = proxyAgentFor("http://cache.example.test:20001");
  const keep = t.mock.method(first, "destroy"), drop = t.mock.method(second, "destroy");
  assert.equal(proxyAgentFor(url), first);
  for (let i = 2; i <= 64; i++) proxyAgentFor("http://cache.example.test:" + (20000 + i));
  assert.equal(keep.mock.callCount(), 0);
  assert.equal(drop.mock.callCount(), 1);
});

function dialMockProxy(httpsTarget = true, scheme = "http") {
  const agent = proxyAgentFor(`${scheme}://alice:secret@proxy.example.test:8080`, httpsTarget);
  return new Promise((resolve, reject) => {
    agent.createConnection({ host: TARGET, port: httpsTarget ? 443 : 80 },
      (err, socket) => err ? reject(err) : resolve(socket));
  });
}

test("拨号超时立即销毁在途 TCP 连接，迟到的 connect 不得发出 CONNECT 凭据", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const raw = new net.Socket();
  const write = t.mock.method(raw, "write");
  t.mock.method(net, "connect", () => raw);
  const pending = dialMockProxy();
  t.mock.timers.tick(15001);
  await assert.rejects(pending, /timed out/);
  assert.equal(raw.destroyed, true);
  raw.emit("connect");
  await new Promise((r) => setImmediate(r));
  raw.emit("error", new Error("late TCP error"));
  assert.equal(write.mock.callCount(), 0);
});

test("SOCKS5 协商到达超时边界，异步读取到认证要求后不再发送凭据", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const raw = new net.Socket();
  t.mock.method(net, "connect", () => raw);
  const write = t.mock.method(raw, "write", (_data, done) => done());
  const pending = dialMockProxy(true, "socks5");
  raw.emit("connect");
  await new Promise((r) => setImmediate(r));
  raw.emit("data", Buffer.from([0x05, 0x02]));
  t.mock.timers.tick(15001);
  await assert.rejects(pending, /timed out/);
  assert.equal(raw.destroyed, true);
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual([...write.mock.calls[0].arguments[0]], [0x05, 0x02, 0x00, 0x02]);
});

test("TLS 升级期间超时同时销毁两层 socket，迟到的 secureConnect / error 安全收束", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const raw = new net.Socket(), wrapped = new net.Socket();
  t.mock.method(net, "connect", () => raw);
  const upgrade = t.mock.method(tls, "connect", () => wrapped);
  t.mock.method(raw, "write", (_data, done) => {
    raw.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
    done();
  });
  const pending = dialMockProxy();
  raw.emit("connect");
  await new Promise((r) => setImmediate(r));
  assert.equal(upgrade.mock.callCount(), 1);
  t.mock.timers.tick(15001);
  await assert.rejects(pending, /timed out/);
  assert.ok(wrapped.destroyed && raw.destroyed);
  wrapped.emit("secureConnect");
  await new Promise((r) => setImmediate(r));
  for (const sock of [wrapped, raw]) sock.emit("error", new Error("late handshake error"));
});

test("CONNECT 头限长包含结束符，同包与分片均拒绝超限头", async (t) => {
  for (const fragmented of [false, true]) {
    const raw = new net.Socket();
    const connect = t.mock.method(net, "connect", () => raw);
    const head = "HTTP/1.1 200 OK\r\nX: ".padEnd(16381, "x");
    t.mock.method(raw, "write", (_data, done) => {
      if (fragmented) raw.emit("data", Buffer.from(head));
      setImmediate(() => raw.emit("data", Buffer.from((fragmented ? "" : head) + "\r\n\r\n")));
      done();
    });
    const pending = dialMockProxy(false);
    raw.emit("connect");
    await assert.rejects(pending, /headers too large/);
    assert.equal(raw.destroyed, true);
    connect.mock.restore();
  }
});

test("proxyFetch：收到响应头后取消能中断正文读取，正常与无正文响应释放 abort 监听", async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === "/slow") res.write("first");
    else if (req.url === "/empty") { res.writeHead(204); res.end(); }
    else res.end("done");
  });
  const port = await listenServer(upstream);
  const mock = startMockHttpConnectProxy();
  const proxy = `http://127.0.0.1:${await listenServer(mock.srv)}`;
  const base = `http://${TARGET}:${port}`;
  try {
    const ctl = new AbortController();
    const slow = await proxyFetch(base + "/slow", { proxy, signal: ctl.signal });
    const reader = slow.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), "first");
    assert.equal(getEventListeners(ctl.signal, "abort").length, 1);
    const next = reader.read();
    ctl.abort(new Error("cancel response body"));
    await assert.rejects(next, /cancel response body|abort/i);
    assert.equal(getEventListeners(ctl.signal, "abort").length, 0);
    for (const endpoint of ["/empty", "/ok"]) {
      const signal = new AbortController().signal;
      const response = await proxyFetch(base + endpoint, { proxy, signal });
      assert.equal(await response.text(), endpoint === "/empty" ? "" : "done");
      await new Promise((r) => setImmediate(r));
      assert.equal(getEventListeners(signal, "abort").length, 0);
    }
  } finally {
    await mock.stop();
    await closeServer(upstream);
  }
});

test("providers：回环地址及受管桥映射不可保存代理，修改地址也检查保留的旧代理", () => {
  const proxy = "http://alice:secret@proxy.example.test:8080";
  for (const host of ["127.0.0.1", "127.0.0.2", "127.23.45.67", "localhost", "api.localhost.", "::1", "0.0.0.0",
    "::", "0:0:0:0:0:0:0:0", "::ffff:127.0.0.2", "::ffff:7fff:fffe"]) {
    assert.equal(isLoopbackHost(host), true, host);
    const baseUrl = `http://${host.includes(":") ? "[" + host + "]" : host}:12345`;
    assert.equal(upsertProvider(null, { baseUrl, proxy }).error, "bad_proxy", host);
  }
  for (const host of ["localhost.example.test", "127.0.0.1.example.test", "::ffff:7e00:1"]) assert.equal(isLoopbackHost(host), false);
  const saved = upsertProvider(null, { baseUrl: "https://" + TARGET, proxy });
  assert.equal(saved.ok, true);
  const baseUrl = "http://127.0.0.1:12345";
  assert.equal(upsertProvider(saved.id, { baseUrl, proxy: "" }).error, "bad_proxy");
  assert.equal(upsertProvider(saved.id, { baseUrl, clearProxy: true }).ok, true);
  const file = path.join(CFG.home, ".cccodroid", "services", "openai-bridge-app.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, JSON.stringify({ schema: 1, id: "openai-bridge", providerId: saved.id }), { flag: "wx" });
    assert.equal(upsertProvider(saved.id, { baseUrl: "https://" + TARGET, proxy }).error, "bad_proxy");
    assert.equal(PROVIDERS_CFG.providers[saved.id].baseUrl, baseUrl);
  } finally { fs.rmSync(file, { force: true }); }
});

test("claudeEnv：先合并环境代理，双写直连名单，显式远端代理没有可用通道时拒绝启动", async () => {
  const original = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
  const provider = { id: "custom-proxy", custom: true, baseUrl: "https://" + TARGET,
    extraEnv: { HTTPS_PROXY: "http://env.example.test:8080", NO_PROXY: "extra.test, shared.test" } };
  const explicit = { ...provider, proxy: "http://proxy.example.test:8080" };
  try {
    process.env.NO_PROXY = "upper.test,shared.test";
    process.env.no_proxy = "lower.test, shared.test, localhost";
    const prev = STREAMFIX.port;
    STREAMFIX.port = 0;
    try {
      assert.throws(() => claudeEnv({ provider: explicit }), { code: "bad_proxy" });
      assert.throws(() => claudeEnv({ provider: { ...explicit, nativeModels: true } }), { code: "bad_proxy" });
      const prevActive = PROVIDERS_CFG.active;
      PROVIDERS_CFG.providers[explicit.id] = explicit;
      PROVIDERS_CFG.active = explicit.id;
      const { applyProvider } = await import("../gw/providers.mjs");
      applyProvider();
      try {
        const ambient = claudeEnv();
        assert.equal(ambient.ANTHROPIC_BASE_URL, "http://127.0.0.1:0/ccapp-proxy-unavailable");
      } finally {
        delete PROVIDERS_CFG.providers[explicit.id];
        PROVIDERS_CFG.active = prevActive;
        applyProvider();
      }
    }
    finally { STREAMFIX.port = prev; }
    await startForwarder();
    assert.throws(() => fixedBaseUrl("https://user@" + TARGET, explicit.proxy), { code: "bad_proxy" });
    assert.throws(() => fixedBaseUrl(provider.baseUrl, "bad proxy"), { code: "bad_proxy" });
    const env = claudeEnv({ provider });
    assert.equal(env.ANTHROPIC_BASE_URL, provider.baseUrl);
    assert.equal(env.NO_PROXY, env.no_proxy);
    assert.deepEqual(env.NO_PROXY.split(",").sort(),
      ["upper.test", "lower.test", "extra.test", "shared.test", "127.0.0.1", "127.0.0.2", "localhost", "::1"].sort());
    const via = claudeEnv({ provider: explicit });
    assert.ok(via.ANTHROPIC_BASE_URL.startsWith(`http://127.0.0.1:${STREAMFIX.port}/u/`));
    assert.equal(via.NO_PROXY, env.NO_PROXY);
    const only = claudeEnv({ provider: { ...explicit, extraEnv: {} } });
    assert.equal(only.NO_PROXY, only.no_proxy);
    assert.ok(only.NO_PROXY.split(",").includes("127.0.0.2"));
  } finally {
    for (const [k, v] of Object.entries(original)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("streamfix：代理端口在建通道后被本机服务占用，拒绝转发且不暴露凭据", async () => {
  await startForwarder();
  const route = fixedBaseUrl("https://" + TARGET, "http://user:secret@127.0.0.1:20881");
  noteLocalServicePort(20881);
  const response = await fetch(route + "/v1/messages");
  assert.equal(response.status, 502);
  assert.equal(await response.text(), "bad_proxy");
});

test("回环目标：proxyFetch 与 streamfix 都走本地连接，代理收到零次请求", async (t) => {
  await startForwarder();
  const upstream = http.createServer((req, res) => res.end(req.headers.host));
  const port = await listenServer(upstream);
  const mock = startMockHttpConnectProxy();
  const proxy = `http://127.0.0.1:${await listenServer(mock.srv)}`;
  // macOS 不一定配置了 lo0 的第二个别名。只在直连 Agent 拨号时将 127.0.0.2 发往同一测试端口。
  const connect = http.globalAgent.createConnection;
  t.mock.method(http.globalAgent, "createConnection", function(options, cb) {
    if (options.host === "127.0.0.2" && Number(options.port) === port) options = { ...options, host: "127.0.0.1" };
    return connect.call(this, options, cb);
  });
  try {
    for (const host of ["127.0.0.1", "127.0.0.2", "localhost"]) {
      const authority = `${host}:${port}`, base = "http://" + authority;
      assert.equal(await (await proxyFetch(base, { proxy })).text(), authority);
      assert.equal(await (await fetch(fixedBaseUrl(base, proxy) + "/v1/messages")).text(), authority);
    }
    assert.equal(mock.hits.length, 0);
  } finally {
    await mock.stop();
    await closeServer(upstream);
  }
});

test("providers：无认证代理可直显与清空，带认证代理掩码保存、留空保留、clearProxy 清除，且子进程环境零泄漏", async () => {
  await startForwarder();

  // 1. 无认证代理：返回明文地址，留空保存即可删除
  const r1 = upsertProvider(null, {
    label: "无认证代理测试",
    baseUrl: "https://api.example.com/anthropic",
    defaultModel: "claude-sonnet-4-6",
    apiKey: "sk-test-1234567890",
    proxy: "http://127.0.0.1:17890",
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.provider.proxy, "http://127.0.0.1:17890");
  assert.equal(r1.provider.proxyAuth, false);

  const r1Clear = upsertProvider(r1.id, {
    label: "无认证代理测试",
    baseUrl: "https://api.example.com/anthropic",
    defaultModel: "claude-sonnet-4-6",
    proxy: "",
  });
  assert.equal(r1Clear.ok, true);
  assert.equal(r1Clear.provider.proxy, "");
  assert.equal(PROVIDERS_CFG.providers[r1.id].proxy, undefined);

  // 2. 带认证代理：视图绝不回显账号密码；编辑其他字段留空时保留原认证代理；clearProxy 显式清除
  const authProxy = "socks5://acctUser88:KeepOutSecret88@198.51.100.22:1080";
  const r2 = upsertProvider(r1.id, {
    label: "带认证代理测试",
    baseUrl: "https://api.example.com/anthropic",
    defaultModel: "claude-sonnet-4-6",
    proxy: authProxy,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.provider.proxy, "");
  assert.equal(r2.provider.proxyAuth, true);
  assert.equal(r2.provider.proxyHint, "socks5://198.51.100.22:1080");
  assert.ok(!JSON.stringify(r2).includes("KeepOutSecret88"));
  assert.ok(!JSON.stringify(r2).includes("acctUser88"));

  // GET /api/providers 同样不得含任何代理凭据
  let listJson = "";
  const fakeReq = { method: "GET", headers: {} };
  const fakeRes = {
    req: fakeReq,
    writeHead() {},
    end(b) { listJson = Buffer.from(b).toString("utf8"); },
  };
  await routeProviders(fakeReq, fakeRes, new URL("http://127.0.0.1/api/providers"), "/api/providers");
  assert.ok(!listJson.includes("KeepOutSecret88"));
  assert.ok(!listJson.includes("acctUser88"));

  // 改默认型号但 proxy 传空串：保留已存认证代理
  const r2Keep = upsertProvider(r1.id, {
    label: "带认证代理测试",
    baseUrl: "https://api.example.com/anthropic",
    defaultModel: "claude-opus-4-6",
    proxy: "",
  });
  assert.equal(r2Keep.ok, true);
  assert.equal(PROVIDERS_CFG.providers[r1.id].proxy, authProxy);

  // claudeEnv：走本地 streamfix 通道，绝不向子进程环境注入 HTTP(S)_PROXY / ALL_PROXY 或代理凭据
  const env = claudeEnv({ provider: providerById(r1.id) });
  assert.ok(String(env.ANTHROPIC_BASE_URL || "").startsWith(`http://127.0.0.1:${STREAMFIX.port}/u/`));
  for (const [k, val] of Object.entries(env)) {
    assert.ok(!String(val).includes("KeepOutSecret88"), `env ${k} leaked secret`);
    assert.ok(!String(val).includes("198.51.100.22"), `env ${k} leaked proxy host`);
  }

  // clearProxy 显式删除认证代理
  const r2Drop = upsertProvider(r1.id, { clearProxy: true });
  assert.equal(r2Drop.ok, true);
  assert.equal(r2Drop.provider.proxyAuth, false);
  assert.equal(PROVIDERS_CFG.providers[r1.id].proxy, undefined);

  // 预置接口忽略传入的 proxy
  upsertProvider("deepseek", { apiKey: "sk-deepseek-dummy-key", proxy: "http://127.0.0.1:17890" });
  assert.equal(PROVIDERS_CFG.providers.deepseek.proxy, undefined);
});

test("端到端隧道：HTTP CONNECT 与带认证 SOCKS5 覆盖模型发现、连通性测试、清单缓存与 streamfix 流式补尾", async (t) => {
  await startForwarder();

  const upstreamHits = [];
  const upstream = https.createServer(localTls(t), (req, res) => {
    upstreamHits.push({
      method: req.method,
      url: req.url,
      proxyAuthHeader: req.headers["proxy-authorization"] || null,
      auth: req.headers.authorization || null,
    });
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "proxied-claude-4", context_window: 262144 }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/messages") {
      // 返回缺少 message_stop 的半截 SSE，顺带验证 streamfix 在代理链路上照常补尾
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"output_tokens":1}}}\n\n');
      res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PONG_VIA_PROXY"}}\n\n');
      res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const upPort = await listenServer(upstream);
  const baseUrl = `https://${TARGET}:${upPort}`, modelsUrl = baseUrl + "/v1/models";
  const httpProxy = startMockHttpConnectProxy({ expectBasic: "huser:hpass99" });
  const httpProxyPort = await listenServer(httpProxy.srv);
  const socksProxy = startMockSocks5Proxy({
    user: "suser",
    pass: "spass99",
  });
  const socksProxyPort = await listenServer(socksProxy.srv);

  try {
    // A. 通过带认证 HTTP CONNECT 代理拉取模型清单 + 测试接口 + streamfix 对话转发
    const httpProxyUrl = `http://huser:hpass99@127.0.0.1:${httpProxyPort}`;
    const disc1 = await discoverProviderModels({
      baseUrl, modelsUrl,
      authStyle: "bearer",
      apiKey: "sk-upstream-key-11112222",
      proxy: httpProxyUrl,
    });
    assert.equal(disc1.ok, true);
    assert.equal(disc1.models[0].id, "proxied-claude-4");
    assert.equal(httpProxy.hits.length, 1);
    assert.equal(httpProxy.hits[0].authority, `${TARGET}:${upPort}`);

    const saved = upsertProvider(null, {
      label: "HTTP 代理端到端",
      baseUrl, modelsUrl,
      defaultModel: "proxied-claude-4",
      apiKey: "sk-upstream-key-11112222",
      proxy: httpProxyUrl,
    });
    assert.equal(saved.ok, true);

    const probe1 = await testProvider(saved.id);
    assert.equal(probe1.ok, true);

    const list1 = await fetchModels(true, providerById(saved.id));
    assert.equal(list1[0].id, "proxied-claude-4");

    // 验证上游服务器从未收到任何 Proxy-Authorization 头
    assert.ok(upstreamHits.every((h) => h.proxyAuthHeader === null));

    // B. 通过带认证 SOCKS5 代理（含远端域名 ATYP=0x03 解析）走 streamfix 补尾
    const socksProxyUrl = `socks5://suser:spass99@127.0.0.1:${socksProxyPort}`;
    const localRoute = fixedBaseUrl(baseUrl, socksProxyUrl);
    assert.ok(localRoute.startsWith(`http://127.0.0.1:${STREAMFIX.port}/u/`));
    const sseRes = await fetch(localRoute + "/v1/messages", {
      method: "POST",
      headers: {
        authorization: "Bearer sk-upstream-key-11112222",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "proxied-claude-4", stream: true, messages: [{ role: "user", content: "ping" }] }),
    });
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    assert.ok(sseText.includes("PONG_VIA_PROXY"), sseText);
    assert.ok(sseText.includes('"type":"message_stop"'), "streamfix 仍在 SOCKS5 链路上完成补尾");
    assert.equal(socksProxy.hits.length, 1);
    assert.equal(socksProxy.hits[0].atyp, 0x03, "域名按 ATYP=0x03 交由 SOCKS5 远端解析，避免本机 DNS 污染");
    assert.equal(socksProxy.hits[0].host, TARGET);

    // C. SOCKS5 密码错误时报错信息必须脱敏，不得泄漏密码原文
    const badDisc = await discoverProviderModels({
      baseUrl, modelsUrl,
      authStyle: "bearer",
      apiKey: "sk-upstream-key-11112222",
      proxy: `socks5://suser:WrongSecret99@127.0.0.1:${socksProxyPort}`,
    });
    assert.equal(badDisc.ok, false);
    assert.ok(!String(badDisc.message || "").includes("WrongSecret99"), badDisc.message);
  } finally {
    await socksProxy.stop();
    await httpProxy.stop();
    await closeServer(upstream);
  }
});

test("代理提示翻译与主机名共同转义一次，认证代理不回填原值", () => {
  const h = loadCustomCard({
    translate: (s, v) => s.includes("代理") ? '"tip" ' + T(s, v) : T(s, v),
    escapeHtml: s => String(s).replaceAll("&", "&amp;").replaceAll('"', "&quot;"),
  });
  for (const proxyAuth of [true, false]) {
    h.render({ ...pCustomA(), proxyAuth, proxyHint: 'http://p"&q' });
    const input = h.box.innerHTML.match(/<input id="cc-proxy"[^>]+>/)[0];
    assert.match(input, /value=""\s+placeholder="&quot;tip&quot; /);
    if (proxyAuth) assert.ok(input.includes("http://p&quot;&amp;q"));
  }
});

test("代理保存切卡后仅清理目标卡已提交的凭据草稿，保留其他字段和新输入", async () => {
  for (const scenario of ["away", "back", "edited", "edited-away", "other-field", "failed"]) {
    const h = loadCustomCard(), p = pCustomA(), b = { ...p, id: "B" };
    const original = " http://a:old-secret@proxy.example ", next = "http://a:new-secret@proxy.example";
    const fields = proxy => customEls({ "cc-proxy": { value: proxy }, "cc-label": { value: "draft" } });
    let a = fields(original);
    h.setCard(a); h.render(p);
    const response = Promise.withResolvers();
    h.postImpl = () => response.promise;
    const save = h.run("save");
    assert.equal(h.postCalls[0].body.id, "A");
    assert.equal(h.postCalls[0].body.proxy, original.trim());
    if (scenario.startsWith("edited")) a["cc-proxy"].value = next;
    if (scenario === "other-field") a["cc-label"].value = "newer";
    const other = fields(original);
    if (["away", "edited-away", "back", "failed"].includes(scenario)) {
      h.setView("B"); h.render(b); h.setCard(other);
      if (scenario === "back") {
        h.setView("A"); h.render(p);
        a = fields(original); h.setCard(a);
      }
    }
    response.resolve({ id: "A", ok: scenario !== "failed" });
    await save;
    assert.equal(h.reloadLog.length, 0);
    if (h.state.provView === "B") {
      assert.equal(other["cc-proxy"].value, original);
      assert.equal(h.box._provDrafts.get("A").value.label, "draft");
      h.setView("A"); h.render(p);
    }
    const expected = scenario === "failed" ? original : scenario.startsWith("edited") ? next : "";
    if (["edited", "other-field", "back"].includes(scenario)) {
      assert.equal(a["cc-proxy"].value, expected, scenario);
      if (scenario === "other-field") assert.equal(a["cc-label"].value, "newer");
    } else {
      assert.equal(h.box._provDrafts.get("A").value.proxy, expected, scenario);
      assert.equal(h.box.innerHTML.includes("old-secret"), scenario === "failed");
    }
  }
});
