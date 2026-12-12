import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const page = read("../web/app/15-pages.js");

function loadCommunity() {
  const copied = [], toasts = [], opened = [];
  const CCApp = { openUrl: (url) => opened.push(url) };
  const ctx = {
    isZh: () => true,
    esc: (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    t: (s, v = {}) => s.replace(/\{(\w+)\}/g, (m, k) => String(v[k] ?? m)),
    copyText: async (s) => { copied.push(s); return true; }, toast: (s) => toasts.push(s),
    window: { CCApp, open: () => { throw new Error("应优先走原生外链"); } }, CCApp,
  };
  const start = page.indexOf("  const COMMUNITY ="), end = page.indexOf("\n  // ── 帮助", start);
  assert.ok(start >= 0 && end > start, "找不到社区卡片实现");
  vm.runInNewContext(page.slice(start, end) + "\nglobalThis.community = { html: communityHtml, bind: communityBind };", ctx);
  return { ...ctx.community, copied, toasts, opened };
}

test("帮助页与更新说明恢复 QQ、二维码和 Discord，compact 也不丢入口", () => {
  const { html } = loadCommunity();
  for (const compact of [false, true]) {
    const out = html(compact);
    assert.ok(out.includes("1062538743") && out.includes('data-cm="copy"'));
    assert.ok(out.includes('data-cm="qr"') && out.includes('src="/qq-group.jpg"'));
    assert.ok(out.includes("https://discord.gg/jE6KW8kwpe"));
    assert.ok(out.includes("/discussions") && out.includes("/issues") && out.includes("CONTRIBUTING.zh-CN.md"));
  }
  assert.ok(!html(true).includes("日常交流欢迎进群"), "compact 仍省略长说明");
  const nav = read("../web/app/13-nav-menus.js"), boot = read("../web/app/19-boot.js");
  assert.ok(nav.includes('t("交流群 · 讨论区")') && nav.includes('querySelector(".cm-box")'));
  assert.ok(boot.includes("communityHtml(true)"));
  assert.ok(page.includes('t("交流群与参与")'));
  assert.ok(page.includes('const md = await r.text();\n      if (!ok()) return;\n      setHtml(body, renderMd(md));'),
    "恢复入口不得回滚帮助页过期请求保护");
  const image = new URL("../web/qq-group.jpg", import.meta.url);
  assert.ok(fs.statSync(image).size > 1000, "二维码图片必须真实存在");
});

test("群号复制、二维码开合和 Discord 外链都有实际交互", async () => {
  const c = loadCommunity();
  const root = { addEventListener: (type, fn) => { assert.equal(type, "click"); c.click = fn; } };
  c.bind(root);
  const target = (button, link = null) => ({ closest: (sel) => sel === "[data-cm]" ? button : sel === ".cm-links a" ? link : null });
  c.click({ target: target({ dataset: { cm: "copy" } }) });
  await new Promise(setImmediate);
  assert.deepEqual(c.copied, ["1062538743"]);
  assert.ok(c.toasts[0].includes("1062538743"));

  const hidden = new Set(["hidden"]), img = { classList: { toggle: (x) => hidden.has(x) ? hidden.delete(x) : hidden.add(x), contains: (x) => hidden.has(x) } };
  const qr = { dataset: { cm: "qr" }, closest: () => ({ querySelector: () => img }), textContent: "" };
  c.click({ target: target(qr) }); assert.equal(hidden.has("hidden"), false); assert.equal(qr.textContent, "收起二维码");
  c.click({ target: target(qr) }); assert.equal(hidden.has("hidden"), true); assert.equal(qr.textContent, "二维码");

  let prevented = false;
  c.click({ target: target(null, { href: "https://discord.gg/jE6KW8kwpe" }), preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true); assert.deepEqual(c.opened, ["https://discord.gg/jE6KW8kwpe"]);
});
