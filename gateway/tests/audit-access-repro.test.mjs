// Access / AccessAuth 回归：全部使用 runner 临时 HOME 中的合成凭据；原生端只是测试内 Unix socket 假端。
import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { BOOT, COOKIE, EMPTY_SHA, SESSION, TOKEN, UI_HOST, denyReason, sigOk } from "../gw/access.mjs";
import { routeDevside } from "../gw/devside.mjs";

const pathAndQuery = "/api/status";
// 与 access.mjs 的 sig2 输入完全一致；BOOT 从模块读取，避免复制启动号来源。
const sig = (nonce) => {
  const ts = Date.now();
  const body = EMPTY_SHA, local = UI_HOST, method = "GET";
  const h = crypto.createHmac("sha256", TOKEN).update(`sig2:${BOOT}:${local}:${method}:${ts}:${nonce}:${body}:${pathAndQuery}`).digest("hex");
  return `${ts}.${nonce}.${h}`;
};
const port = process.env.CCAPP_PORT || "8799";
const host = `${UI_HOST}:${port}`;
const cookieReq = (method, extra = {}) => ({ method, headers: { host, cookie: `${COOKIE}=${SESSION}`, ...extra }, socket: { localAddress: UI_HOST } });
const apiUrl = new URL(`http://${host}/api/state`);

test("AccessAuth-P3-2 回归：容量满时新签名 fail-closed，未过期 nonce 不被淘汰", () => {
  const first = sig(crypto.randomBytes(16).toString("hex"));
  assert.equal(sigOk(first, pathAndQuery), true);
  for (let i = 0; i < 1999; i++) assert.equal(sigOk(sig(crypto.randomBytes(16).toString("hex")), pathAndQuery), true);
  const overflow = sig(crypto.randomBytes(16).toString("hex"));
  assert.equal(sigOk(overflow, pathAndQuery), false, "第 2001 个新鲜 nonce 不得挤掉旧项");
  assert.equal(sigOk(first, pathAndQuery), false, "已有签名仍按原规则拒绝重放");
  assert.equal(sigOk(overflow, pathAndQuery), false, "被拒绝的新签名也不会被偷偷登记");
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 121e3;
    assert.equal(sigOk(sig(crypto.randomBytes(16).toString("hex")), pathAndQuery), true, "超过 120 秒的旧项清掉后应释放容量");
  } finally { Date.now = realNow; }
});

test("AccessAuth-P3-3 回归：正确 Cookie 位于第 9 个同名项时仍可通过", () => {
  const fake = `${COOKIE}=${"0".repeat(64)}`;
  const cookie = [...Array(8).fill(fake), `${COOKIE}=${SESSION}`].join("; ");
  const req = { method: "GET", headers: { host, cookie }, socket: { localAddress: UI_HOST } };
  assert.equal(denyReason(req, apiUrl), null);
});

test("AccessAuth-P3-1 回归：Cookie 写请求缺 Origin 与 Fetch Metadata 时 403", () => {
  for (const method of ["GET", "HEAD", "OPTIONS"]) assert.equal(denyReason(cookieReq(method), apiUrl), null, `${method} 读不受影响`);
  assert.equal(denyReason(cookieReq("POST"), apiUrl), 403, "两个来源头都缺失");
  assert.equal(denyReason(cookieReq("POST", { "sec-fetch-site": "none" }), apiUrl), 403, "地址栏 none 不是正常 UI 写请求");
  assert.equal(denyReason(cookieReq("POST", { "sec-fetch-site": "cross-site" }), apiUrl), 403);
  assert.equal(denyReason(cookieReq("POST", { "sec-fetch-site": "same-origin" }), apiUrl), null, "正常 UI Fetch Metadata");
  assert.equal(denyReason(cookieReq("POST", { origin: `http://${host}` }), apiUrl), null, "已验证的同源 Origin 也可作为依据");
  const tokenReq = cookieReq("POST", { "x-cc-token": TOKEN });
  delete tokenReq.headers.cookie;
  assert.equal(denyReason(tokenReq, apiUrl), null, "X-CC-Token 写请求不受影响");
});

test("Access-CE3 / 生产 URL 令牌入口：server 只让已鉴权请求改语言，且生产不种 ?t= Cookie", () => {
  const src = fs.readFileSync(new URL("../gw/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(req\.ccAuthed\) reqLang\(req\);/);
  assert.doesNotMatch(src, /\n\s*reqLang\(req\);/, "不得保留无鉴权条件的全局语言更新");
  assert.match(src, /if \(!PREFIX && req\.method === "GET" && \(p === "\/" \|\| p === "\/index\.html"\) && cookieHostOk\(req\) && tokenOk\(u\.searchParams\.get\("t"\) \|\| ""\)\)/);
});

const GET_OPS = ["upd_status", "notify_status", "island_status", "dev_status"];
const POST_OPS = ["upd_check", "upd_apply", "upd_set", "upd_verify", "upd_repair", "share_logs", "factory_reset", "share_file", "apk_install", "shz_install", "shz_activate", "shz_pair", "shz_autostart", "shz_adb_keepalive", "shz_repair", "shz_split_settings", "open_app_settings", "freeze_ack", "notify_set", "notify_settings", "island_set", "island_preview", "island_promo_settings", "island_overlay_settings", "dev_set", "a11y_settings"];

test("Access-CE1 回归：30 个操作按现有 UI 拆 GET/POST，其余方法 405 且不到原生端", async (t) => {
  const commands = [];
  const originalSocket = process.env.CCAPP_PRIV_SOCK;
  const socketPath = path.join(process.env.CCAPP_TMP, "audit-access-priv.sock");
  process.env.CCAPP_PRIV_SOCK = socketPath;
  const native = net.createServer((client) => {
    client.setEncoding("utf8");
    let input = "";
    client.on("data", (chunk) => {
      input += chunk;
      if (!input.includes("\n")) return;
      commands.push(JSON.parse(input));
      client.end(JSON.stringify({ ok: true }) + "\n");
    });
  });
  await new Promise((resolve) => native.listen(socketPath, resolve));
  t.after(() => new Promise((resolve) => native.close(resolve)));
  t.after(() => { if (originalSocket === undefined) delete process.env.CCAPP_PRIV_SOCK; else process.env.CCAPP_PRIV_SOCK = originalSocket; });

  async function call(op, method, body = {}) {
    const req = Readable.from(method === "POST" ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method; req.headers = {}; req.url = `/api/app/${op}`;
    const u = new URL(`http://fixture.invalid${req.url}`);
    let code = 0;
    const res = { writeHead(c) { code = c; }, setHeader() {}, end() {} };
    await routeDevside(req, res, u, u.pathname);
    return code;
  }

  for (const op of GET_OPS) assert.equal(await call(op, "GET"), 200, `${op} 只读 GET`);
  for (const op of POST_OPS) assert.equal(await call(op, "POST", op === "shz_adb_keepalive" ? { enable: false } : {}), 200, `${op} 变更 POST`);
  assert.deepEqual(commands.map((x) => x.op), [...GET_OPS, ...POST_OPS], "只允许的方法才到合成原生端");

  const before = commands.length;
  for (const op of GET_OPS) assert.equal(await call(op, "POST"), 405, `${op} 不接受 POST`);
  for (const op of POST_OPS) assert.equal(await call(op, "GET"), 405, `${op} 不接受 GET`);
  for (const op of [...GET_OPS, ...POST_OPS]) {
    assert.equal(await call(op, "HEAD"), 405, `${op} 不接受 HEAD`);
    assert.equal(await call(op, "OPTIONS"), 405, `${op} 不接受 OPTIONS`);
  }
  assert.equal(await call("not_an_op", "GET"), 404);
  assert.equal(commands.length, before, "所有错误方法与未知操作均不得触发原生转发");
});
