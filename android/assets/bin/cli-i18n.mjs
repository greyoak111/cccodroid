// 独立 CLI 的即时翻译：复用应用已经生成并受完整性保护的 gateway/web/lang-*.js。
// CCAPP_LANG 由应用内终端按当前界面语言设置；在应用外直接运行时按 POSIX locale。
// 包名、版本、路径、JSON 与仓库 Description 是机器/上游数据，不经过这里。
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 打包后：files/app/bin → files/app/web；仓库开发布局：android/assets/bin → gateway/web。
const WEB_DIRS = [path.join(HERE, "..", "web"), path.join(HERE, "..", "..", "..", "gateway", "web")];
const DICTS = new Map();
const SUPPORTED = new Set(["en", "ar", "es", "fr", "id", "ja", "ko", "ru", "zh-Hant"]);

export function cliLang(env = process.env) {
  const explicit = String(env.CCAPP_LANG || "");
  const raw = explicit || String(env.LC_ALL || env.LC_MESSAGES || env.LANG || "");
  const m = /^([a-zA-Z]{2})(?:[-_]([a-zA-Z]{2,4}))?/.exec(raw);
  if (!m) return "zh";
  const base = m[1].toLowerCase(), region = (m[2] || "").toUpperCase();
  if (base === "zh") return ["TW", "HK", "MO", "HANT"].includes(region) ? "zh-Hant" : "zh";
  const full = base + (m[2] ? "-" + m[2] : "");
  if (SUPPORTED.has(full)) return full;
  if (SUPPORTED.has(base)) return base;
  return "en";                 // 和网关一样：目标语言没有词典时先落英文，再落中文
}

function fill(k, v) {
  return v ? k.replace(/\{(\w+)\}/g, (m, n) => (n in v ? String(v[n]) : m)) : k;
}
function dict(code) {
  if (code === "zh") return null;
  if (DICTS.has(code)) return DICTS.get(code);
  let out = null;
  for (const dir of WEB_DIRS) {
    const file = path.join(dir, `lang-${code}.js`);
    try {
      if (!fs.existsSync(file)) continue;
      const box = { window: {} };
      vm.runInNewContext(fs.readFileSync(file, "utf8"), box, { filename: file, timeout: 2000 });
      out = (box.window.I18N_DICT || {})[code] || null;
      break;
    } catch { out = null; }
  }
  DICTS.set(code, out);
  return out;
}

/** 立即按当前 CLI 语言翻译。词典函数与 {name} 占位符的语义同 gateway/gw/config.mjs。 */
export function L(k, v) {
  const lang = cliLang();
  if (lang === "zh") return fill(k, v);
  for (const code of lang === "en" ? ["en"] : [lang, "en"]) {
    const x = dict(code)?.[k];
    if (x === undefined || x === null) continue;
    try { return typeof x === "function" ? String(x(v || {})) : fill(String(x), v); } catch {}
  }
  return fill(k, v);
}
