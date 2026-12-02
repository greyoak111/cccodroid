// 0.6.10 审计车道 f1 的回归测试：Markdown 路径 / 围栏用真渲染器跑，
// 其余是网页端修复的源码锚点（这些逻辑依赖 DOM / WebView，无法在 node 里整段跑）。
// 2026-11-19 锚点瘦身：每个行为只留 1~2 条能识别它的锚点（批 1 明细见 cccodroid-anchor-batch1.md）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const read = (p) => fs.readFileSync(new URL(`../web/${p}`, import.meta.url), "utf8");
const src01 = read("app/01-core.js");
const src02 = read("app/02-chat-view.js");
const src03 = read("app/03-perm-status.js");
const src04 = read("app/04-session-flow.js");
const src05 = read("app/05-composer.js");
const src07 = read("app/07-sessions.js");
const src13 = read("app/13-nav-menus.js");
const src18d = read("app/18d-bookmarks.js");
const src19 = read("app/19-boot.js");
const indexHtml = read("index.html");
const theme = read("theme.js");
const css = read("style.css");

// 从 01-core.js 里取出真正的渲染器（inlineMd / renderMd / renderMdLines），
// 只补 esc 和 t 两个外部依赖，避免把逻辑复制到测试里、改一处漏一处
function loadRenderer() {
  const a = src01.indexOf("  const fileUrl =");
  const b = src01.indexOf("  // ── 本地图片内联", a);
  assert.ok(a > 0 && b > a, "01-core.js 渲染器代码块找不到");
  const code = `
const t = (s) => s;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
${src01.slice(a, b)}
globalThis.__r = { inlineMd, renderMd };
`;
  const ctx = {};
  vm.runInNewContext(code, ctx);
  return ctx.__r;
}
const R = loadRenderer();

test("C.1 裸路径：空格、#、?、emoji 不再截断，整条进 data-path", () => {
  const h = R.inlineMd("打开 /storage/emulated/0/Download/报告 终稿.pdf 看看");
  assert.match(h, /data-path="\/storage\/emulated\/0\/Download\/报告 终稿\.pdf"/);
  assert.match(h, /<\/a> 看看/);
  const q = R.inlineMd("见 /sdcard/a#b?c=1.txt 完");
  assert.match(q, /data-path="\/sdcard\/a#b\?c=1\.txt"/);
  const e = R.inlineMd("emoji /sdcard/📁 文件夹/a😀.png 结束");
  assert.match(e, /data-path="\/sdcard\/📁 文件夹\/a😀\.png"/);
});

test("C.1/C.25 Markdown 链接：括号配平、尖括号路径、%xx 解码", () => {
  const h = R.inlineMd("[文件](/sdcard/My%20Files/a.pdf) 和 [括号](/sdcard/x(1).pdf)");
  assert.match(h, /data-path="\/sdcard\/My Files\/a\.pdf"[^>]*>文件<\/a>/);
  assert.match(h, /data-path="\/sdcard\/x\(1\)\.pdf"[^>]*>括号<\/a>/);
  const ang = R.inlineMd("[尖括号](</sdcard/My Files/a.pdf>)");
  assert.match(ang, /data-path="\/sdcard\/My Files\/a\.pdf"[^>]*>尖括号<\/a>/);
  const web = R.inlineMd("[网页](https://example.com/a_(b))");
  assert.match(web, /href="https:\/\/example\.com\/a_\(b\)"/);
});

test("C.1 代码片段里的带空格路径也能点", () => {
  const h = R.inlineMd("代码段 `/data/a b/c.txt` 结束");
  assert.match(h, /<code><a class="fpath" data-path="\/data\/a b\/c\.txt"/);
});

test("196-聊天.6 围栏带 info string：后面的正文不会被吞进代码块", () => {
  const h = R.renderMd('```js title="x"\nconst a = 1;\n```\n后面的正文');
  assert.match(h, /data-lang="js"/);
  assert.match(h, /<p>后面的正文<\/p>/);
  // 代码块里以 ``` 开头、带语言的行是内容，只有裸围栏才收尾
  const h2 = R.renderMd("```\n```js\nstill code\n```\n出了吗");
  assert.match(h2, /still code/);
  assert.match(h2, /<p>出了吗<\/p>/);
});

test("前端注入：图片地址白名单、同源接口不带 Cookie、项目颜色校验", () => {
  assert.match(src01, /function safeImgSrc/);
  assert.ok(src01.includes("url.origin === location.origin"));
  assert.ok(src13.includes('const c = /^#[0-9a-f]{6}$/i.test(p.color || "") ? p.color : "var(--accent)";'));
});

test("权限卡：缺 input 不再卡死；生效模式以网关回的 mode 为准", () => {
  assert.ok(src03.includes('if (!ev.input || typeof ev.input !== "object" || Array.isArray(ev.input)) ev = Object.assign({}, ev, { input: {} });'));
  assert.ok(src03.includes("const eff = r.mode || r.wanted || mode"));
});

test("底部确认条：单张敏感卡带风险说明给「允许」，配置类与计划/提问不给，「全部允许」不含敏感卡（用户 11-09）", () => {
  const line = (re) => { const m = src03.match(re); assert.ok(m, String(re)); return m[0]; };
  const simpleSrc = line(/simplePerm = \(it\) => [^;]+;/), quickSrc = line(/const quick = \(it\) => [^;]+;/);
  const quick = new Function(`const ${simpleSrc} const simple = simplePerm; ${quickSrc} return quick;`)();
  const P = (tool, guard) => ({ p: { tool, guard, input: {} } });
  assert.equal(quick(P("Bash")), true);
  assert.equal(quick(P("mcp__device__clipboard_read", { cat: "device:clipboard", what: "" })), true);
  assert.equal(quick(P("Read", { cat: "secret", what: "key: ~/.ssh/id_ed25519" })), true);
  assert.equal(quick(P("Bash", { cat: "userconf", what: "~/.claude" })), false);
  assert.equal(quick(P("Bash", { cat: "project", what: "/w" })), false);
  assert.equal(quick(P("ExitPlanMode")), false);
  assert.equal(quick(P("AskUserQuestion")), false);
  // 条上要有卡片同一句风险说明；「全部允许」仍按 simple（不含敏感卡）且带 data-ids 防 TOCTOU
  assert.ok(src03.includes('quick(list[0]) ? `<b>${t("敏感操作")}</b> ${esc(permGuardWhat(f.guard, f.input))}`'));
  assert.ok(src03.includes('${list.every(simple) ? `<button class="pb-all" data-ids='));
});

test("复制失败不再假报成功（两处调用点都看返回值）", () => {
  assert.ok(src02.includes('copyText(body.trim() || text).then((ok) => toast(ok ? t("已复制") : t("复制失败"), !ok))'));
  assert.ok(src03.includes('copyText(text).then((ok) => toast(ok ? t("已复制") : t("复制失败"), !ok))'));
});

test("C.17 查看器里点目录：先关查看器，文件页才不会被压在底下", () => {
  assert.ok(src01.includes("if (vw && !vw.classList.contains(\"hidden\")) {"));
  assert.ok(src01.includes("closeViewer();"));
});

test("N.3 启动时设置接口失败会补拉；R.7 整页盖着时先退回对话再开命令面板", () => {
  assert.ok(src19.includes("const ensureSettings = (left) => setTimeout"));
  assert.ok(src19.includes('$("btn-palette").addEventListener("click", () => { if (curPage) closePage(); openCmdPalette(""); inputEl.focus(); });'));
});

test("批量上传/附件：未完成不发、0 字节照传", () => {
  assert.ok(src05.includes("if (fromInput && uploading.size)"));
  // 0.6.10 第二轮 f3（A10）：网关已收空文件，前端放行 0 字节；第一轮「本地跳过」的断言作废
  assert.ok(!src05.includes("if (!f.size)"));
  assert.ok(src05.includes("0 字节也照传：网关现在收空文件"));
});

test("聊天流式：cid 认轮次、live 有上限、重连守卫", () => {
  assert.ok(src02.includes("cidRuns: new Map()"));
  assert.ok(src04.includes("view.cidRuns = new Map()"));
  assert.ok(src04.includes("const LIVE_MAX = 80"));
  assert.ok(src04.includes("(helloCount === 1 || bootRestart)"));
});

test("会话/书签：删除失败合并提示、恢复防连点、多段正文按摊平序号落点", () => {
  assert.ok(src07.includes("没有删成"));
  assert.ok(src07.includes("if (b.disabled) return;"));
  assert.ok(src18d.includes("para: paraIndex(msg, tg.box, tg.para)"));
});

test("L.5/L.7 无障碍与繁体：aria-pressed、聊天区不再是 live region", () => {
  assert.ok(theme.includes("b.setAttribute(\"aria-pressed\", String(on))"));
  assert.ok(!indexHtml.includes('<main id="chat" aria-live'));
});

test("L.2/L.3/L.4/L.6/L.9/L.11/12-10：样式修补都在 0.6.10 f1 追加块里", () => {
  assert.ok(css.includes("/* ── 0.6.10 f1 ──"));
  for (const s of [
    "#lightbox-cap{color:#e9e4d8}",
    'html[dir="rtl"] #set-back svg',
    'html[dir="rtl"] #perm-menu button{text-align:right}',
    "#chat pre code{font-size:calc(var(--fs-chat)*.862)}",
    ":root{--fg3:#8a857a}",
    "#ctxbar::after",
    'html[dir="rtl"] #ctxbar:is(.warn,.danger) #ctxtxt',
    ".sr-only",
  ]) assert.ok(css.includes(s), "缺少样式：" + s);
});

test("L.11 命中区伸出视口不能让整页滚：根元素 overflow:hidden（不然用量条会被挤到顶栏底下）", () => {
  assert.match(css, /^html\{overflow:hidden\}$/m);
});

test("长按拖动 / 聚焦 / scrollIntoView 也不能把整页滚走：body 用 clip 裁住，根和 body 一有滚动位置就拉回 0（0.6.11 真机漂移）", () => {
  assert.match(css, /^body\{overflow:clip\}$/m);
  const at = src19.indexOf('addEventListener("scroll", (e) => {');
  assert.ok(at > 0, "缺整页滚动守卫");
  const body = src19.slice(at, at + 400);
  assert.ok(body.includes("document.scrollingElement") && body.includes("document.body") && body.includes("el.scrollTop = el.scrollLeft = 0"));
  assert.ok(body.includes("capture: true"), "body 的 scroll 不冒泡，要在捕获阶段接");
});

test("移动端：从输入区按钮起手不算抽屉手势", () => {
  assert.ok(src19.includes('#composer button,#composer .att,#composer .chip,#composer [role=button]'));
});

test("app.js 加载失败时静态壳给重试提示（#182 S-02 网页端半）", () => {
  const bootGuard = read("boot-guard.js");
  assert.ok(indexHtml.includes('<script src="/boot-guard.js"></script>'));
  assert.ok(bootGuard.includes("界面加载失败，点此重试"));
  assert.ok(bootGuard.includes("location.reload()"));
});

test("f1 新增文案：九种语言的词典里都有（暂存的 i18n-f1.json 已灌进词典、移出仓库）", () => {
  const need = ["回复完成", "回复出错", "界面加载失败，点此重试"];
  for (const lang of ["en", "ja", "ko", "zh-Hant", "es", "fr", "ru", "id", "ar"]) {
    const src = fs.readFileSync(new URL(`../web/lang-${lang}.js`, import.meta.url), "utf8");
    for (const k of need) {
      const m = src.match(new RegExp("\\n  " + JSON.stringify(k).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ': "([^"]+)"'));
      assert.ok(m && m[1], `${k} 缺 ${lang}`);
    }
  }
});
