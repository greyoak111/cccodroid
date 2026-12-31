// 组件市场与扩展页工具包模块多源镜像对齐回归测试：
//   1. pget.mjs：256 KB 并发测速择优（302 跳转、206 优先于 200、大小不符剔除、慢源不阻塞快源、测速结果短期缓存）
//   2. pgetMulti：某源给坏 sha256 时自动删残件、拉黑该主机并改从镜像重下；gh-proxy 不参与测速、仅垫底触发
//   3. components.mjs：签名索引对冲并发竞速（主源挂起或签名窗口错位时秒切有效镜像并中止慢请求）+ 组件包镜像测速安装
//   4. modules.mjs：工具包模块在线安装走 pgetMulti（测速择优 + 坏源换源 + MANIFEST 核验写 .ok）
import "../gw/config.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { PREFIX } from "../gw/config.mjs";
import { probeSource, rankSources, pget, pgetMulti, _pgetForTest } from "../gw/pget.mjs";

const CURL_SYS = spawnSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).stdout.trim();
const TAR_SYS = spawnSync("sh", ["-c", "command -v tar"], { encoding: "utf8" }).stdout.trim();
const SH_SYS = spawnSync("sh", ["-c", "command -v sh"], { encoding: "utf8" }).stdout.trim();
const IS_GNU_TAR = TAR_SYS && spawnSync(TAR_SYS, ["--version"], { encoding: "utf8" }).stdout.includes("GNU tar");
fs.mkdirSync(path.join(PREFIX, "bin"), { recursive: true });
for (const [name, bin] of [["curl", CURL_SYS], ["sh", SH_SYS]]) {
  const dst = path.join(PREFIX, "bin", name);
  if (bin && !fs.existsSync(dst)) fs.symlinkSync(bin, dst);
}
let createdTarShim = false;
if (TAR_SYS && !fs.existsSync(path.join(PREFIX, "bin", "tar"))) {
  const dst = path.join(PREFIX, "bin", "tar");
  if (IS_GNU_TAR) {
    fs.symlinkSync(TAR_SYS, dst);
  } else {
    // macOS 开发机默认是 bsdtar（不认 GNU --quoting-style=c）：测试假 $PREFIX 里包一层兼容垫片供 tar -tzv --quoting-style=c 列表校验
    createdTarShim = true;
    const shim = `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const zlib = require("node:zlib");
const fs = require("node:fs");
const args = process.argv.slice(2);
if (!args.includes("--quoting-style=c")) {
  const r = spawnSync(${JSON.stringify(TAR_SYS)}, args, { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
const fi = args.indexOf("-f");
const buf = zlib.gunzipSync(fs.readFileSync(args[fi + 1]));
const cStr = (b, o, n) => { let e = o; while (e < o + n && b[e]) e++; return b.subarray(o, e).toString("utf8"); };
const q = (s) => JSON.stringify(s);
for (let off = 0; off + 512 <= buf.length; ) {
  const hdr = buf.subarray(off, off + 512);
  off += 512;
  if (hdr.every((x) => x === 0)) break;
  const name0 = cStr(hdr, 0, 100), pref = cStr(hdr, 345, 155);
  const name = pref ? pref + "/" + name0 : name0;
  const size = parseInt(cStr(hdr, 124, 12).trim() || "0", 8) || 0;
  const tf = hdr[156] ? String.fromCharCode(hdr[156]) : "0";
  const link = cStr(hdr, 157, 100);
  if (tf === "5") console.log("drwxr-xr-x 0/0 0 2026-01-01 00:00 " + q(name));
  else if (tf === "2") console.log("lrwxr-xr-x 0/0 0 2026-01-01 00:00 " + q(name) + " -> " + q(link));
  else if (tf === "1") console.log("hrwxr-xr-x 0/0 0 2026-01-01 00:00 " + q(name) + " link to " + q(link));
  else if (tf === "0" || tf === "\\0") console.log("-rw-r--r-- 0/0 " + size + " 2026-01-01 00:00 " + q(name));
  off += Math.ceil(size / 512) * 512;
}
`;
    fs.writeFileSync(dst, shim, { mode: 0o755 });
  }
}
const CURL = path.join(PREFIX, "bin", "curl");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "comp-mirror-parity-"));
const FILES = path.dirname(PREFIX);
const COMP_DIR = path.join(FILES, "components");
const DK = path.join(PREFIX, "libexec/devkit");
const STAGE = path.join(FILES, "devkit-stage");
const OK_FILE = path.join(PREFIX, ".devkit-ok");
const savedOk = fs.existsSync(OK_FILE) ? fs.readFileSync(OK_FILE, "utf8") : null;

const FIX = new URL("./fixtures/components-index/", import.meta.url);
const SIGNED_BODY = fs.readFileSync(new URL("components.json", FIX));
const SIGNED_SIG = fs.readFileSync(new URL("components.json.sig", FIX), "utf8");

const servers = [];
const sockets = new Set();
async function startServer(handler, onConnect) {
  const srv = http.createServer(handler);
  if (onConnect) srv.on("connect", onConnect);
  srv.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });
  await new Promise((ok, fail) => {
    srv.once("error", fail);
    srv.listen(0, "127.0.0.1", () => { srv.removeListener("error", fail); ok(); });
  });
  servers.push(srv);
  return `http://127.0.0.1:${srv.address().port}`;
}

function serveBytes(req, res, buf, { range = true, declaredTotal = buf.length } = {}) {
  const m = range && /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
  if (!m) {
    res.writeHead(200, { "content-length": declaredTotal });
    return res.end(buf);
  }
  const a = Number(m[1]);
  const b = Math.min(buf.length - 1, m[2] ? Number(m[2]) : buf.length - 1);
  if (a >= buf.length || b < a) {
    res.writeHead(416, { "content-range": `bytes */${declaredTotal}` });
    return res.end();
  }
  res.writeHead(206, {
    "content-length": b - a + 1,
    "content-range": `bytes ${a}-${b}/${declaredTotal}`,
  });
  res.end(buf.subarray(a, b + 1));
}

// 小包走单线；测速带固定上界，正式请求不带 Range 或从断点一直读到末尾。
function requestCounts() {
  const hits = { probes: 0, downloads: 0 };
  return {
    hits,
    record(req) {
      if (/^bytes=0-\d+$/.test(req.headers.range || "")) hits.probes++;
      else hits.downloads++;
    },
  };
}
const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");
const fileSha = (f) => sha(fs.readFileSync(f));

function buildArchive(relDir, files) {
  const root = fs.mkdtempSync(path.join(TMP, "tar-"));
  const man = [], list = [];
  for (const [rel, content] of files) {
    const abs = path.join(root, "usr", rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
    fs.writeFileSync(abs, buf, { mode: rel.startsWith("bin/") ? 0o755 : 0o644 });
    const h = crypto.createHash("sha256").update(buf).digest("hex");
    man.push(`${h} ${buf.length} ${rel}`);
    list.push(rel);
  }
  const metaDir = path.join(root, "usr", relDir);
  fs.mkdirSync(metaDir, { recursive: true });
  fs.writeFileSync(path.join(metaDir, "MANIFEST"), man.join("\n") + "\n");
  fs.writeFileSync(path.join(metaDir, "FILES"), list.join("\n") + "\n");
  const gzFile = path.join(root, "pkg.tar.gz");
  const r = spawnSync(TAR_SYS, ["-czf", gzFile, "-C", root, "usr"], {
    encoding: "utf8",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  assert.equal(r.status, 0, r.stderr);
  const gz = fs.readFileSync(gzFile);
  const sha = crypto.createHash("sha256").update(gz).digest("hex");
  return { gz, sha };
}

after(() => {
  for (const s of sockets) try { s.destroy(); } catch { /* close test sockets */ }
  for (const srv of servers) srv.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(path.join(COMP_DIR, "index.cache"), { force: true });
  fs.rmSync(path.join(COMP_DIR, "mirror-demo.json"), { force: true });
  fs.rmSync(path.join(PREFIX, "bin", "mirror-demo-bin"), { force: true });
  fs.rmSync(path.join(PREFIX, "libexec/devkit/components/mirror-demo"), { recursive: true, force: true });
  fs.rmSync(path.join(DK, "modules.json"), { force: true });
  for (const id of ["modmirror", "modnext"]) {
    fs.rmSync(path.join(DK, "modules", id), { recursive: true, force: true });
    fs.rmSync(path.join(PREFIX, "bin", id + "-bin"), { force: true });
    fs.rmSync(path.join(STAGE, id), { recursive: true, force: true });
  }
  if (createdTarShim) fs.rmSync(path.join(PREFIX, "bin", "tar"), { force: true });
  if (savedOk == null) fs.rmSync(OK_FILE, { force: true });
  else fs.writeFileSync(OK_FILE, savedOk);
});

test("probeSource 与 rankSources：慢源挂起不阻塞快镜像、302 跳转识别 206、206 排在 200 前、大小不符直接剔除", async () => {
  _pgetForTest.resetState();
  const payload = crypto.randomBytes(512 << 10); // 512 KB > 256 KB 探针窗口

  let stalledHits = 0;
  const stalledHost = await startServer((_req, _res) => { stalledHits++; /* 模拟连上后挂起不回字节 */ });
  const fastMirror = await startServer((req, res) => {
    if (req.url === "/redir.bin") {
      res.writeHead(302, { location: "/real.bin" });
      return res.end();
    }
    serveBytes(req, res, payload, { range: true });
  });
  const noRangeHost = await startServer((req, res) => serveBytes(req, res, payload, { range: false }));
  const wrongSizeHost = await startServer((req, res) => serveBytes(req, res, payload, { range: true, declaredTotal: payload.length + 777 }));

  // 302 → 206 正常返回 < NO_RANGE 的毫秒数；不认 Range 返回 >= NO_RANGE；大小不符返回 -2
  const ms206 = await probeSource(CURL, `${fastMirror}/redir.bin`, payload.length, { maxTime: 5 });
  assert.ok(ms206 > 0 && ms206 < _pgetForTest.NO_RANGE, `302->206 耗时异常: ${ms206}`);
  const ms200 = await probeSource(CURL, `${noRangeHost}/a.bin`, payload.length, { maxTime: 5 });
  assert.ok(ms200 >= _pgetForTest.NO_RANGE, `无 Range 应附加 NO_RANGE 罚分: ${ms200}`);
  const msMismatch = await probeSource(CURL, `${wrongSizeHost}/a.bin`, payload.length, { maxTime: 5 });
  assert.equal(msMismatch, -2, "总大小与清单不符必须返回 -2");

  // 并发测速：stalledHost 永远挂起，但 fastMirror 完成后最多再等 graceMs（150ms）即返回，不死等 10s 超时
  const t0 = Date.now();
  const ranked = await rankSources(CURL, [
    { url: `${stalledHost}/a.bin`, via: "GitHub" },
    { url: `${wrongSizeHost}/a.bin`, via: "wrong-mirror" },
    { url: `${noRangeHost}/a.bin`, via: "no-range" },
    { url: `${fastMirror}/redir.bin`, via: "dl.cccodroid.net" },
  ], payload.length, { forceProbe: true, graceMs: 150, timeoutMs: 4000 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1500, `快源返回后不应被挂起主源拖慢: ${elapsed}ms`);
  assert.equal(stalledHits, 1);
  assert.deepEqual(ranked.map((s) => s.via), ["dl.cccodroid.net", "no-range", "GitHub"], "wrong-mirror 应被剔除，206 排第一、200 排第二、挂起源垫底");

  // 10 分钟缓存期内再次排序：直接按上次主机名次稳定排序，不再重发测速请求
  const beforeStalled = stalledHits;
  const cached = await rankSources(CURL, [
    { url: `${stalledHost}/b.bin`, via: "GitHub" },
    { url: `${fastMirror}/b.bin`, via: "dl.cccodroid.net" },
  ], payload.length, { forceProbe: false });
  assert.equal(stalledHits, beforeStalled, "命中缓存期内不应重复探测");
  assert.deepEqual(cached.map((s) => s.via), ["dl.cccodroid.net", "GitHub"]);
});

test("probeSource：curl 经 CONNECT 测速只解析上游的 206 响应头", async () => {
  const data = Buffer.from("proxy payload");
  const upstream = http.createServer((req, res) => serveBytes(req, res, data));
  let connects = 0;
  const proxy = await startServer((_req, res) => { res.writeHead(400); res.end(); }, (_req, socket, head) => {
    connects++;
    socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    if (head.length) socket.unshift(head);
    upstream.emit("connection", socket);
  });
  const score = await probeSource(CURL, proxy + "/data", data.length, {
    curlArgs: ["--noproxy", "", "--proxy", proxy, "--proxytunnel"], maxTime: 3,
  });
  assert.equal(connects, 1);
  assert.ok(score > 0 && score < _pgetForTest.NO_RANGE, `误判 CONNECT 头为上游 200：${score}`);
});

test("pgetMulti：快源返回坏 sha256 时自动拉黑并切镜像重下成功；gh-proxy 不参与测速、仅在主源与镜像均失败时垫底", async () => {
  _pgetForTest.resetState();
  const good = crypto.randomBytes(64 << 10);
  const corrupt = Buffer.from(good);
  corrupt[0] ^= 0xff;
  const goodSha = sha(good);

  const bad = requestCounts(), mirror = requestCounts(), proxy = requestCounts();
  const badOrigin = await startServer((req, res) => { bad.record(req); serveBytes(req, res, corrupt); });
  const goodMirror = await startServer((req, res) => {
    mirror.record(req);
    // 不支持 Range 的镜像优先级较低，确保坏源先下载，避免依赖进程启动时序。
    serveBytes(req, res, good, { range: false });
  });
  const proxyOrigin = await startServer((req, res) => { proxy.record(req); serveBytes(req, res, good); });

  const switched = [];
  const part1 = path.join(TMP, "corrupt-failover.part");
  const r1 = await pgetMulti({
    curl: CURL,
    sources: [
      { url: `${badOrigin}/pkg.tgz`, via: "GitHub" },
      { url: `${goodMirror}/pkg.tgz`, via: "dl.cccodroid.net" },
    ],
    proxyUrl: `${proxyOrigin}/pkg.tgz`,
    file: part1,
    total: good.length,
    sha256: goodSha,
    verifySha: fileSha,
    onCorruptSwitch: (from, to) => switched.push(`${from}->${to}`),
    probeOpts: { forceProbe: true, graceMs: 300 },
    retryDelayMs: 10,
  });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.via, "dl.cccodroid.net");
  assert.deepEqual(switched, ["GitHub->dl.cccodroid.net"]);
  assert.deepEqual(bad.hits, { probes: 1, downloads: 1 });
  assert.deepEqual(mirror.hits, { probes: 1, downloads: 1 });
  assert.deepEqual(proxy.hits, { probes: 0, downloads: 0 }, "gh-proxy 绝不能参与测速，主源或镜像可用时也不能触碰");
  assert.equal(await fileSha(part1), goodSha);

  // badOrigin 已被记入 badHosts：下一个包直接优先走 goodMirror，不碰 badOrigin
  const part2 = path.join(TMP, "shunned-next.part");
  const r2 = await pgetMulti({
    curl: CURL,
    sources: [
      { url: `${badOrigin}/pkg2.tgz`, via: "GitHub" },
      { url: `${goodMirror}/pkg2.tgz`, via: "dl.cccodroid.net" },
    ],
    file: part2,
    total: good.length,
    sha256: goodSha,
    verifySha: fileSha,
    retryDelayMs: 10,
  });
  assert.equal(r2.ok, true);
  assert.deepEqual(bad.hits, { probes: 1, downloads: 1 }, "已拉黑的坏哈希主机在有效期内不应再被优先请求");
  assert.deepEqual(mirror.hits, { probes: 1, downloads: 2 });

  // 主源与镜像全部 500 不可用时，才启用末尾的 gh-proxy 兜底
  const dead1 = await startServer((_req, res) => { res.writeHead(502); res.end(); });
  const dead2 = await startServer((_req, res) => { res.writeHead(503); res.end(); });
  const part3 = path.join(TMP, "proxy-last-resort.part");
  _pgetForTest.resetState();
  const r3 = await pgetMulti({
    curl: CURL,
    sources: [
      { url: `${dead1}/pkg3.tgz`, via: "GitHub" },
      { url: `${dead2}/pkg3.tgz`, via: "dl.cccodroid.net" },
    ],
    proxyUrl: `${proxyOrigin}/pkg3.tgz`,
    file: part3,
    total: good.length,
    sha256: goodSha,
    verifySha: fileSha,
    probeOpts: { forceProbe: true, graceMs: 150 },
    retryDelayMs: 10,
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.via, "gh-proxy.com");
  assert.deepEqual(proxy.hits, { probes: 0, downloads: 1 }, "主源与镜像均挂掉时应落到 gh-proxy 兜底");
});

test("下载前校验摘要、校验函数与包大小，完整残件也不能跳过", async () => {
  _pgetForTest.resetState();
  const data = Buffer.from("cached"), file = path.join(TMP, "cached.part");
  let hits = 0;
  const url = await startServer((req, res) => { hits++; serveBytes(req, res, data); });
  const options = { curl: CURL, sources: [{ url }], total: data.length, file, verifySha: fileSha, sha256: sha(data) };
  for (const cached of [false, true]) {
    if (cached) fs.writeFileSync(file, data);
    for (const invalid of [{ sha256: "" }, { sha256: "0".repeat(63) }, { sha256: "x".repeat(64) }, { sha256: [sha(data)] }, { verifySha: null }]) {
      const r = await pgetMulti({ ...options, ...invalid });
      assert.deepEqual(r, { ok: false, corrupt: false, error: "missing sha256" });
    }
    assert.equal(fs.existsSync(file), cached);
  }
  assert.equal((await pgetMulti({ ...options, sha256: sha(data).toUpperCase() })).ok, true);
  assert.equal(hits, 0);

  const { compIndexCache, compJobsDeps, _compForTest } = await import("../gw/components.mjs?mirror-invalid");
  const base = "dk-invalid", id = "bad-package";
  fs.writeFileSync(OK_FILE, JSON.stringify({ sha256: base }));
  for (const invalid of [{ sha256: undefined }, { sha256: "" }, { sha256: "x".repeat(64) }, { bytes: 0 }, { bytes: 1.5 }]) {
    const build = { base, url, sha256: sha(data), bytes: data.length, ...invalid };
    compIndexCache.at = Date.now();
    compIndexCache.data = { components: { [id]: { signed: true, builds: [build] } } };
    const r = await _compForTest.compInstall(id);
    assert.equal(r.ok, false);
    assert.notEqual(r.message, "busy");
    assert.deepEqual(compJobsDeps(), [], "索引条目不合法时不能占用安装槽");
  }
  assert.equal(hits, 0);
});

test("pgetMulti：脏短残件与预分配 .seg 校验失败，从零重试唯一健康镜像且不拉黑", async () => {
  const data = Buffer.from("verified payload");
  for (const segmented of [false, true]) {
    _pgetForTest.resetState();
    const file = path.join(TMP, `dirty-${segmented}.part`);
    fs.writeFileSync(file, Buffer.alloc(segmented ? data.length : 4));
    if (segmented) fs.writeFileSync(file + ".seg", JSON.stringify({ total: data.length, segs: [[0, data.length - 1, 4]] }));
    const ranges = [];
    const url = await startServer((req, res) => { ranges.push(req.headers.range); serveBytes(req, res, data); });
    const r = await pgetMulti({ curl: CURL, sources: [{ url }], total: data.length, file, verifySha: fileSha, sha256: sha(data) });
    assert.equal(r.ok, true);
    assert.deepEqual(ranges, segmented ? ["bytes=0-0", `bytes=4-${data.length - 1}`, undefined] : ["bytes=4-", undefined]);
    assert.deepEqual(_pgetForTest.getBadHosts(), []);
    assert.deepEqual(fs.readFileSync(file), data);
    assert.equal(fs.existsSync(file + ".seg"), false);
  }
});

test("pgetMulti：同轮跨源拼接校验失败，接手的镜像可以独立重下", async () => {
  _pgetForTest.resetState();
  const file = path.join(TMP, "mixed.part"), data = Buffer.from("verified payload");
  const first = requestCounts(), ranges = [];
  const origin = await startServer((req, res) => {
    first.record(req);
    if (req.headers.range) return serveBytes(req, res, data);
    res.writeHead(200, { "content-length": data.length, connection: "close" });
    res.end("xxxx"); // 主源写入错误前缀后提前断开
  });
  const mirror = await startServer((req, res) => {
    ranges.push(req.headers.range);
    serveBytes(req, res, data, { range: req.headers.range === "bytes=4-" });
  });
  const r = await pgetMulti({ curl: CURL, sources: [{ url: origin }, { url: mirror }], total: data.length, file, verifySha: fileSha, sha256: sha(data) });
  assert.equal(r.ok, true);
  assert.deepEqual(first.hits, { probes: 1, downloads: 1 });
  assert.deepEqual(ranges, [`bytes=0-${data.length - 1}`, "bytes=4-", undefined]);
  assert.deepEqual(_pgetForTest.getBadHosts(), []);
  assert.deepEqual(fs.readFileSync(file), data);
});

test("pgetMulti：非 206 镜像拒绝短残件续传后只重试一次完整下载", async () => {
  const data = Buffer.from("complete");
  for (const status of [200, 416]) {
    _pgetForTest.resetState();
    const file = path.join(TMP, `no-range-${status}.part`), ranges = [];
    fs.writeFileSync(file, data.subarray(0, 2));
    const url = await startServer((req, res) => {
      ranges.push(req.headers.range);
      if (req.headers.range && status === 416) { res.writeHead(416); return res.end(); }
      serveBytes(req, res, data, { range: false });
    });
    const r = await pgetMulti({ curl: CURL, sources: [{ url }], total: data.length, file, verifySha: fileSha, sha256: sha(data), retryDelayMs: 0 });
    assert.equal(r.ok, true);
    assert.deepEqual(ranges, ["bytes=2-", undefined]);
    assert.deepEqual(fs.readFileSync(file), data);
  }
});

test("pgetMulti：仅参与请求但未写入的失败源不影响单一坏源归责", async () => {
  _pgetForTest.resetState();
  const file = path.join(TMP, "sole-writer.part"), data = Buffer.from("verified");
  const primary = requestCounts(), proxy = requestCounts();
  const url = await startServer((req, res) => { primary.record(req); res.writeHead(503); res.end(); });
  const proxyUrl = await startServer((req, res) => { proxy.record(req); serveBytes(req, res, Buffer.alloc(data.length)); });
  const r = await pgetMulti({ curl: CURL, sources: [{ url }], proxyUrl, total: data.length, file, verifySha: fileSha, sha256: sha(data), retryDelayMs: 0 });
  assert.equal(r.ok, false);
  assert.deepEqual(_pgetForTest.getBadHosts(), [new URL(proxyUrl).host]);
  assert.equal(proxy.hits.downloads, 1);
  assert.ok(primary.hits.downloads > 0);
  assert.equal(fs.existsSync(file), false);
});

test("pget：rangeOk 挂起期间取消，停止探测、不发正式请求、不动断点", async () => {
  const total = 16 << 20;
  for (const segmented of [false, true]) {
    const file = path.join(TMP, `abort-probe-${segmented}.part`), ranges = [];
    if (segmented) {
      fs.writeFileSync(file, "x"); fs.truncateSync(file, total);
      fs.writeFileSync(file + ".seg", JSON.stringify({ total, segs: [[0, total - 1, 1]] }));
    }
    let cancelled = false;
    const url = await startServer((req, res) => {
      ranges.push(req.headers.range); cancelled = true;
      const timer = setTimeout(() => res.end(), 3000);
      res.on("close", () => clearTimeout(timer));
    });
    const started = Date.now();
    assert.equal(await pget({ curl: CURL, url, file, total, cancelled: () => cancelled }), "cancelled");
    assert.ok(Date.now() - started < 1500, "探测期间取消不应等待超时");
    assert.deepEqual(ranges, ["bytes=0-0"]);
    assert.equal(fs.existsSync(file), segmented);
    assert.equal(fs.existsSync(file + ".seg"), segmented);
  }
});

test("pget：分段请求重试退避可以取消", async () => {
  const file = path.join(TMP, "abort-backoff.part"), total = 16 << 20;
  let failures = 0, cancelled = false;
  const url = await startServer((req, res) => {
    if (req.headers.range === "bytes=0-0") return serveBytes(req, res, Buffer.from("x"), { declaredTotal: total });
    failures++;
    res.writeHead(503); res.end();
    if (failures === 2) setTimeout(() => { cancelled = true; }, 150);
  });
  const started = Date.now();
  assert.equal(await pget({ curl: CURL, url, file, total, cancelled: () => cancelled }), "cancelled");
  assert.ok(Date.now() - started < 1500, "不应等待 2 秒的整段退避");
  assert.equal(failures, 2);
});

test("components.mjs：主索引挂起或签名错位时对冲并发秒切有效签名镜像，组件包自动测速从镜像完成安装", { skip: TAR_SYS ? false : "无 tar" }, async () => {
  _pgetForTest.resetState();
  const savedEnv = {};
  const keys = [
    "CCAPP_COMPONENTS_ALLOW_UNSIGNED", "CCAPP_COMPONENTS_INDEX", "CCAPP_COMPONENTS_INDEX_MIRROR",
    "CCAPP_COMPONENTS_COMMUNITY_INDEX", "CCAPP_COMPONENTS_COMMUNITY_INDEX_MIRROR",
    "CCAPP_COMPONENTS_INDEX_HEDGE_MS", "CCAPP_COMPONENTS_PKG_MIRROR", "CCAPP_PGET_PROBE_GRACE_MS",
  ];
  for (const k of keys) savedEnv[k] = process.env[k];

  try {
    delete process.env.CCAPP_COMPONENTS_ALLOW_UNSIGNED;
    process.env.CCAPP_COMPONENTS_INDEX_HEDGE_MS = "120";
    process.env.CCAPP_PGET_PROBE_GRACE_MS = "120";

    const compPkg = buildArchive("libexec/devkit/components/mirror-demo", [
      ["bin/mirror-demo-bin", "#!/bin/sh\necho ok\n"],
    ]);

    let mainMode = "stall"; // stall | badsig
    const pkgMirror = requestCounts(), pkgOrigin = requestCounts();
    const stalledOrigin = await startServer((req, res) => {
      if (req.url.endsWith(".tar.gz")) { pkgOrigin.record(req); return; }
      if (mainMode === "badsig") {
        if (req.url.endsWith(".sig")) return res.end("AAAA");
        return res.end(SIGNED_BODY);
      }
      // stall：模拟国内直连 github.com 黑洞挂起
    });
    const mirrorOrigin = await startServer((req, res) => {
      if (req.url === "/official/components.json") return res.end(SIGNED_BODY);
      if (req.url === "/official/components.json.sig") return res.end(SIGNED_SIG);
      if (req.url === "/pkg/official/mirror-demo-1.0.0.tar.gz") {
        pkgMirror.record(req);
        return serveBytes(req, res, compPkg.gz, { range: true });
      }
      res.writeHead(404);
      res.end();
    });

    Object.assign(process.env, {
      CCAPP_COMPONENTS_INDEX: `${stalledOrigin}/main/components.json`,
      CCAPP_COMPONENTS_INDEX_MIRROR: `${mirrorOrigin}/official/components.json`,
      CCAPP_COMPONENTS_COMMUNITY_INDEX: `${mirrorOrigin}/none/components.json`,
      CCAPP_COMPONENTS_COMMUNITY_INDEX_MIRROR: `${mirrorOrigin}/none-m/components.json`,
      CCAPP_COMPONENTS_PKG_MIRROR: `${mirrorOrigin}/pkg`,
    });
    fs.mkdirSync(COMP_DIR, { recursive: true });
    fs.rmSync(path.join(COMP_DIR, "index.cache"), { force: true });

    const mod1 = await import("../gw/components.mjs?mirror-race=1");
    const t0 = Date.now();
    const ix1 = await mod1.compIndex(true);
    const dt = Date.now() - t0;
    assert.ok(dt < 2000, `主索引挂起时对冲竞速应在短窗口内由镜像完成: ${dt}ms`);
    assert.equal(ix1.data.components.chromium?.signed, true, "镜像索引必须通过真实 ed25519 公钥验签");
    const cachedVia = JSON.parse(fs.readFileSync(path.join(COMP_DIR, "index.cache"), "utf8")).viaMirror;
    assert.ok(cachedVia[`${mirrorOrigin}/official/components.json`], "切到镜像后应记入磁盘缓存");

    // 主地址返回损坏签名、而镜像签名完好（发布同步窗口）：自动回退到有效签名的镜像而非整份报错
    mainMode = "badsig";
    fs.rmSync(path.join(COMP_DIR, "index.cache"), { force: true });
    const mod2 = await import("../gw/components.mjs?mirror-race=2");
    const ix2 = await mod2.compIndex(true);
    assert.equal(ix2.data.components.chromium?.signed, true);

    // 组件包下载安装：主地址挂起，测速自动选中 CCAPP_COMPONENTS_PKG_MIRROR 下载、核对 MANIFEST 并落盘记录
    fs.writeFileSync(OK_FILE, JSON.stringify({ sha256: "dk-mirror-test", base: "https://github.com/greyoak111/cccodroid/releases/download/devkit-test/" }));
    const job = { phase: "downloading", done: 0, total: compPkg.gz.length, via: "", error: "", child: null, cancelled: false, finished: false };
    await mod2._compForTest.compRunInstall("mirror-demo", {
      base: "dk-mirror-test",
      version: "1.0.0",
      source: "preset",
      url: `${stalledOrigin}/releases/download/components/mirror-demo-1.0.0.tar.gz`,
      asset: "mirror-demo-1.0.0.tar.gz",
      bytes: compPkg.gz.length,
      installed: 4096,
      sha256: compPkg.sha,
      bin: ["mirror-demo-bin"],
      requires: [],
    }, job);
    assert.deepEqual(pkgOrigin.hits, { probes: 1, downloads: 0 });
    assert.deepEqual(pkgMirror.hits, { probes: 1, downloads: 1 }, "组件包应从镜像源下载");
    assert.ok(fs.existsSync(path.join(PREFIX, "bin", "mirror-demo-bin")), "组件可执行文件应安装就位");
    assert.equal(mod2.compRecord("mirror-demo")?.state, "ok");
  } finally {
    for (const k of keys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test("modules.mjs：主源给坏哈希切镜像重下并写入 .ok，进入下一模块时重置进度", { skip: TAR_SYS ? false : "无 tar" }, async () => {
  _pgetForTest.resetState();
  const savedMirror = process.env.CCAPP_DEVKIT_MIRROR;
  const savedGrace = process.env.CCAPP_PGET_PROBE_GRACE_MS;
  try {
    const id = "modmirror", dirRel = `libexec/devkit/modules/${id}`;
    const modPkg = buildArchive(dirRel, [
      ["bin/modmirror-bin", "#!/bin/sh\necho mod\n"],
    ]);
    const nextDir = "libexec/devkit/modules/modnext";
    const nextPkg = buildArchive(nextDir, [["bin/modnext-bin", "#!/bin/sh\necho next\n"]]);
    const badBytes = Buffer.from(modPkg.gz);
    badBytes[badBytes.length - 1] ^= 0xff;

    const primary = requestCounts(), mirror = requestCounts(), next = requestCounts();
    const badPrimary = await startServer((req, res) => { primary.record(req); serveBytes(req, res, badBytes); });
    const goodMirror = await startServer((req, res) => {
      if (req.url === `/devkit-2026.12.29/${id}.tar.gz`) {
        mirror.record(req);
        return serveBytes(req, res, modPkg.gz, { range: false });
      }
      if (req.url === "/devkit-2026.12.29/modnext.tar.gz") {
        next.record(req);
        return serveBytes(req, res, nextPkg.gz);
      }
      res.writeHead(404);
      res.end();
    });

    process.env.CCAPP_DEVKIT_MIRROR = goodMirror;
    process.env.CCAPP_PGET_PROBE_GRACE_MS = "150";
    fs.mkdirSync(DK, { recursive: true });
    fs.mkdirSync(STAGE, { recursive: true });
    fs.rmSync(path.join(STAGE, `${id}-${modPkg.sha.slice(0, 12)}.tar.gz`), { force: true });
    fs.writeFileSync(OK_FILE, JSON.stringify({ sha256: "dk-mod-mirror", base: `${badPrimary}/releases/download/devkit-2026.12.29/` }));
    const manifest = {
      snapshot: "s-mirror",
      modules: [
        { id: "base", kind: "base", dir: "libexec/devkit" },
        { id, kind: "module", dir: dirRel, deps: ["base"], installed: 4096,
          gz: { file: `${id}.tar.gz`, bytes: modPkg.gz.length, sha256: modPkg.sha } },
        { id: "modnext", kind: "module", dir: nextDir, deps: [id], installed: 4096,
          gz: { file: "modnext.tar.gz", bytes: nextPkg.gz.length, sha256: "" } },
      ],
    };

    const { _modForTest } = await import("../gw/modules.mjs?mod-mirror=1");
    fs.writeFileSync(path.join(DK, "modules.json"), JSON.stringify(manifest));
    assert.equal((await _modForTest.modInstall("modnext")).ok, false);
    assert.equal(_modForTest.MOD_JOBS.size, 0);
    manifest.modules[2].gz.sha256 = nextPkg.sha;
    fs.writeFileSync(path.join(DK, "modules.json"), JSON.stringify(manifest));
    const r = await _modForTest.modInstall("modnext");
    assert.equal(r.ok, true, JSON.stringify(r));
    const job = _modForTest.MOD_JOBS.get(id);
    assert.deepEqual(r.chain, [id, "modnext"]);
    // 在准备第二个暂存目录时捕获快照，避免后续下载进度回调覆盖初始状态。
    let stageTree = job.stageTree, start;
    Object.defineProperty(job, "stageTree", {
      get: () => stageTree,
      set(value) {
        stageTree = value;
        if (job.current === "modnext") start = [job.phase, job.done, job.total, job.via];
      },
    });
    await job.promise;
    assert.ok(job && job.finished && !job.error, `模块安装失败: ${job && job.error}`);
    assert.deepEqual(start, ["downloading", 0, nextPkg.gz.length, ""]);
    assert.deepEqual(primary.hits, { probes: 1, downloads: 1 });
    assert.deepEqual(mirror.hits, { probes: 1, downloads: 1 }, "主源哈希损坏后应自动换镜像下载");
    assert.deepEqual(next.hits, { probes: 0, downloads: 1 });
    assert.ok(fs.existsSync(path.join(PREFIX, nextDir, ".ok")));
    assert.ok(fs.existsSync(path.join(PREFIX, dirRel, ".ok")), "模块安装完成后应写入 .ok");
    assert.ok(fs.existsSync(path.join(PREFIX, "bin", "modmirror-bin")));
  } finally {
    if (savedMirror === undefined) delete process.env.CCAPP_DEVKIT_MIRROR;
    else process.env.CCAPP_DEVKIT_MIRROR = savedMirror;
    if (savedGrace === undefined) delete process.env.CCAPP_PGET_PROBE_GRACE_MS;
    else process.env.CCAPP_PGET_PROBE_GRACE_MS = savedGrace;
  }
});
