// Batch 2 前端共性回移植回归测试：流式渲染、步骤组 rAF 合批、DOCX Worker 沙箱、CSP、splitRefs O(N)、权限卡容错与 SSE 探活
import "../gw/config.mjs";
import "../gw/queue.mjs";  // 装配 /api/state 和 /api/status 的公共状态读口
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(HERE, "..", "web");
const readWeb = (rel) => fs.readFileSync(path.join(WEB, rel), "utf8");
const src01 = readWeb("app/01-core.js");
const src02 = readWeb("app/02-chat-view.js");
const src03 = readWeb("app/03-perm-status.js");
const src04 = readWeb("app/04-session-flow.js");
const src16 = readWeb("app/16-viewer-git.js");
const src17 = readWeb("app/17-office.js");
const srcHttp = fs.readFileSync(path.join(HERE, "..", "gw", "http.mjs"), "utf8");

const cut = (src, a, b) => {
  const i = src.indexOf(a), j = src.indexOf(b, i);
  assert.ok(i >= 0 && j > i, `slice missing: ${a} -> ${b}`);
  return src.slice(i, j);
};

const servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
});

test("W1-1 流式尾巴：paint 走 streamTail，fenceOpen 与 safeSplit 围栏一致且不切开数学块/列表", () => {
  const block = cut(src02, "  function TextBlock(", "  function ThinkBlock(");
  const paint = block.slice(block.indexOf("    function paint("), block.indexOf("    function keepX("));
  const live = paint.slice(0, paint.indexOf("} else {"));
  assert.match(live, /streamTail\(tail, vis\.slice\(fz\)\)/);
  assert.doesNotMatch(live, /tail\.innerHTML\s*=/);
  assert.doesNotMatch(block, /hlAt/);
  assert.match(block, /REPLAY_FLUSH\.delete\(flushNow\)/);

  const ctx = {};
  vm.runInNewContext(
    cut(src02, "  function safeSplit(", "  // ── 流式尾巴") + "\n" +
    cut(src02, "  function fenceOpen(", "  function hlText(") + "\n" +
    "globalThis.safeSplit = safeSplit; globalThis.fenceOpen = fenceOpen;",
    ctx
  );
  assert.equal(ctx.fenceOpen("文字\n\n```js\nconst a = 1;"), true);
  assert.equal(ctx.fenceOpen("```js\nconst a = 1;\n```\n后文"), false);
  assert.equal(ctx.fenceOpen("```md\n```js\n里面的围栏是内容"), true);
  assert.equal(ctx.fenceOpen("$$\n```\n$$\n"), false);
  assert.equal(ctx.safeSplit("$$\na + b\n\nc + d", 0), -1, "未闭合公式块内空行不切");
  assert.equal(ctx.safeSplit("- item 1\n\n  - nested\n\n- item 2", 0), -1, "列表内部空行不切");
  assert.ok(ctx.safeSplit("段落一\n\n段落二", 0) > 0, "普通段落空行正常冻结");
});

test("W1-2/W1-3 ToolGroup 按帧合批、原地更新组头与 LAZY_TEXT_CAP 内存封顶", () => {
  const tg = cut(src02, "  const TG_SUM =", "  function toolResult(");
  assert.match(tg, /requestAnimationFrame\(flushPaint\)/);
  assert.match(tg, /cancelAnimationFrame\(raf\)/);
  assert.match(tg, /let hd = null;/);
  assert.match(tg, /toolMoQuiet\+\+/);
  assert.match(src02, /const LAZY_TEXT_CAP = 65536;/);
  assert.match(src02, /skipPendingResult/);
});

test("W2-2 splitRefs O(N) 线性逆向扫描：无 ReDoS 且兼容三类附件引用", () => {
  const slice = cut(src02, "  const BIG_REF =", "  function refsHtml(");
  const ctx = {};
  vm.runInNewContext(slice + "\nglobalThis.splitRefs = splitRefs;", ctx);
  const [b1, r1] = ctx.splitRefs('请看图片 @/tmp/a.png @"/tmp/my file.txt" [附件：/tmp/big.bin · 12 MB，文件较大没有直接读入，需要时按路径读取]');
  assert.equal(b1, "请看图片");
  assert.deepEqual(JSON.parse(JSON.stringify(r1)), [{ p: "/tmp/a.png" }, { p: "/tmp/my file.txt" }, { p: "/tmp/big.bin", big: true }]);
  const evil = "hello " + " ".repeat(40000) + "@notapath";
  const t0 = performance.now();
  const [b2, r2] = ctx.splitRefs(evil);
  assert.equal(r2.length, 0);
  assert.equal(b2, evil);
  assert.ok(performance.now() - t0 < 200, "splitRefs 必须线性耗时");
});

test("W1-5/W1-6 CSP 移除 unsafe-eval，boot-guard 外置，DOCX 迁入 Worker 且防 ZIP 炸弹/畸形头", async () => {
  const cspLine = srcHttp.match(/"content-security-policy":\s*"([^"]+)"/i)?.[1] || "";
  assert.ok(cspLine.includes("script-src"), "STATIC_SAFE 含 content-security-policy");
  assert.ok(!/'unsafe-eval'/.test(cspLine), "主源 CSP 不得包含 'unsafe-eval'");
  const html = readWeb("index.html");
  assert.match(html, /<script src="\/boot-guard\.js"><\/script>/);
  assert.ok(fs.existsSync(path.join(WEB, "boot-guard.js")));
  assert.ok(fs.existsSync(path.join(WEB, "office", "docx-worker.js")));
  assert.match(src17, /\/office\/docx-worker\.js/);
  assert.match(src17, /PDF_CONCURRENCY = 2/);
  assert.match(src17, /page\?\.cleanup\?\.\(\)/);
  assert.match(src17, /h\._page\.cleanup\?\.\(\)/);

  const workerSrc = readWeb("office/docx-worker.js");
  assert.match(workerSrc, /0x50|PK\\x03\\x04|0x04034b50/, "校验 PK 魔数头");
  assert.match(workerSrc, /DOCX_ZIP_TOTAL/, "包含解压上限防护");
  assert.match(workerSrc, /DOCX_HTML_MAX/, "包含 HTML 输出上限防护");
});

test("W2-1/W2-3 holdMath 防属性注入、renderMd 嵌套列表与引用块、大 Diff 分页与不换行行号快路径", () => {
  assert.match(src01, /function holdMath\(/);
  assert.match(src01, /keep\.push\(\{ tex, raw \}\)/);
  assert.match(src16, /const DIFF_PAGE_LINES = 1500/);
  assert.match(src16, /function mountPagedDiff\(/);
  assert.match(src16, /if \(nowrap\)/);
  assert.match(src16, /function vwGoLine\(/);
});

test("W2-4/W2-7 权限卡畸形输入容错、pb-all data-ids 防 TOCTOU、fmtDur 59.95s 进位与 trimLive 守卫", () => {
  const ctx = {};
  vm.runInNewContext(cut(src03, "  function fmtDur(", "  function RunTimer(") + "\nglobalThis.fmtDur = fmtDur;", ctx);
  assert.equal(ctx.fmtDur(59960, true), "1m 00s");
  assert.equal(ctx.fmtDur(59900, true), "59.9s");
  assert.equal(ctx.fmtDur(NaN, true), "0s");

  assert.match(src03, /try \{ el = PermCard\(ev, ev\.runId\); \}/);
  assert.match(src03, /data-ids="\$\{esc\(JSON\.stringify\(list\.map/);
  assert.match(src03, /allowIds\.has\(String\(it\.p\.id\)\) && simplePerm\(it\)/);
  assert.match(src03, /if \(deleteMsg\._busy\) return;/);

  assert.match(src04, /if \(!stick \|\| view\.next != null\) return;/);
  assert.match(src04, /function probeBus\(/);
  assert.match(src04, /function checkBusLag\(/);
  assert.match(src04, /\/api\/bus\/ping\?cid=/);
});

test("W1-7 bus.mjs 提供 /api/bus/ping 与 /api/state busBoot/busSeq", async () => {
  const { BOOT, routeBus } = await import("../gw/bus.mjs");
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (!routeBus(req, res, u, u.pathname)) { res.writeHead(404); res.end(); }
  });
  servers.push(srv);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  const st = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  assert.equal(st.busBoot, BOOT);
  assert.equal(typeof st.busSeq, "number");

  const pg = await (await fetch(`http://127.0.0.1:${port}/api/bus/ping?cid=missing&n=1`)).json();
  assert.equal(pg.attached, false);
});
