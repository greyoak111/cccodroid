// #280：pkg CLI 跟随应用语言；未显式传 CCAPP_LANG 时按 POSIX locale，机器数据不翻译。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cliLang, L } from "../../android/assets/bin/cli-i18n.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PKG = path.join(ROOT, "android/assets/bin/pkg.mjs");
const oldLang = process.env.CCAPP_LANG;

function withLang(lang, fn) {
  if (lang == null) delete process.env.CCAPP_LANG; else process.env.CCAPP_LANG = lang;
  try { return fn(); } finally { if (oldLang == null) delete process.env.CCAPP_LANG; else process.env.CCAPP_LANG = oldLang; }
}

test("#280 应用语言优先，独立终端可回退到系统 locale", () => {
  assert.equal(cliLang({ CCAPP_LANG: "en", LANG: "zh_CN.UTF-8" }), "en");
  assert.equal(cliLang({ LANG: "en_US.UTF-8" }), "en");
  assert.equal(cliLang({ LC_ALL: "ja_JP.UTF-8", LANG: "en_US.UTF-8" }), "ja");
  assert.equal(cliLang({ LANG: "zh_TW.UTF-8" }), "zh-Hant");
  assert.equal(cliLang({ LANG: "zh_CN.UTF-8" }), "zh");
  assert.equal(cliLang({ LANG: "de_DE.UTF-8" }), "en");
  assert.equal(cliLang({}), "zh");
});

test("#280 pkg 的英文帮助与状态文案复用应用词典，变量和包名原样保留", () => withLang("en", () => {
  assert.equal(L("仓库索引已更新"), "Repository indexes updated");
  const src = fs.readFileSync(PKG, "utf8");
  const m = src.match(/const HELP = L\("((?:[^"\\]|\\.)*)"\)/);
  assert.ok(m, "pkg HELP 应直接由 L() 生成");
  assert.match(L(JSON.parse('"' + m[1] + '"')), /^Usage: pkg <command> \[arguments\]/);
  assert.equal(L("仓库里没有 {name}", { name: "gradle-1.2" }), "No gradle-1.2 in the repositories");
  assert.match(L(JSON.parse('"' + m[1] + '"')), /<command>/);
}));

test("#280 pkg 自己的启动错误走英文；退出码不变", () => {
  const missing = path.join(process.env.CCAPP_TMP, "missing-prefix-280");
  // build.sh 会把 pkg、lockcheck、cli-i18n 与 devkit/pgp.mjs 放到同一个 app/bin；在临时目录复刻，别往源码树补运行产物。
  const app = path.join(process.env.CCAPP_TMP, "pkg-i18n-280-app"), bin = path.join(app, "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const [name, target] of [["pkg.mjs", PKG], ["cli-i18n.mjs", path.join(ROOT, "android/assets/bin/cli-i18n.mjs")],
    ["lockcheck.mjs", path.join(ROOT, "android/assets/bin/lockcheck.mjs")], ["pgp.mjs", path.join(ROOT, "devkit/pgp.mjs")]])
    fs.copyFileSync(target, path.join(bin, name));
  fs.symlinkSync(path.join(ROOT, "gateway/web"), path.join(app, "web"));
  for (const lang of ["en", "fr", "ja", "zh"]) {
    const r = spawnSync(process.execPath, [path.join(bin, "pkg.mjs"), "help"], {
      env: { ...process.env, PREFIX: missing, CCAPP_PREFIX: "", CCAPP_LANG: lang }, encoding: "utf8",
    });
    assert.equal(r.status, 1, r.stderr);
    if (lang === "en") assert.match(r.stderr, /^pkg: The toolkit is not installed/);
    if (lang === "fr") assert.match(r.stderr, /^pkg : /, "法语冒号后也要分隔正文");
    if (lang === "ja" || lang === "zh") assert.doesNotMatch(r.stderr, /^pkg： /, "东亚全角冒号不额外加空格");
    if (lang === "en" || lang === "fr") assert.doesNotMatch(r.stderr, /\p{Script=Han}/u);
  }
});

test("#280 pkg 的九语文案均从生成词典即时加载", () => {
  for (const lang of ["en", "ar", "es", "fr", "id", "ja", "ko", "ru", "zh-Hant"]) withLang(lang, () => {
    assert.notEqual(L("仓库索引已更新"), "仓库索引已更新", lang);
    const out = L("仓库里没有 {name}", { name: "nano-9.0" });
    assert.ok(out.includes("nano-9.0"), `${lang}: ${out}`);
    assert.doesNotMatch(out, /\{name\}/, lang);
  });
});

test("#280 pkg --json 与纯包名列表仍走机器输出，不经文案翻译", () => {
  const src = fs.readFileSync(PKG, "utf8");
  assert.match(src, /if \(json\) \{ console\.log\(JSON\.stringify\(d,/);
  assert.match(src, /case "list-all": for \(const n of \[\.\.\.index\(\)\.pkgs\.keys\(\)\]\.sort\(\)\) console\.log\(n\);/);
});
