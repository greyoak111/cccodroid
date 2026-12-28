import fs from "node:fs";
import path from "node:path";
import { CFG, PREFIX, tz } from "./config.mjs";
import { SETTINGS } from "./settings-store.mjs";
import { readSmallFile } from "./saferead.mjs";

export const LOCAL_MODEL_DIRS = PREFIX ? ["/sdcard/cccodroid/models", path.join(CFG.home, "models")] : [];
const LOCAL_MODE_FILE = path.join(CFG.home, ".cccodroid", "local-mode.json");

/** 自定义模式的配置：{ have, ok, cfg } 或 { have, ok:false, err }。每次现读，改完下一条消息就生效 */
export function localCustom() {
  // FIFO/设备/软链不能裸读：会同步阻塞或无限读（审查 11-05）
  const raw = readSmallFile(LOCAL_MODE_FILE, 64 << 10);
  if (raw == null) {
    try { fs.lstatSync(LOCAL_MODE_FILE); return { have: true, ok: false, err: tz("local-mode.json 不是普通文件"), path: LOCAL_MODE_FILE }; }
    catch { return { have: false, ok: false, path: LOCAL_MODE_FILE }; }
  }
  const bad = (err) => ({ have: true, ok: false, err, path: LOCAL_MODE_FILE });
  let j; try { j = JSON.parse(raw); } catch (e) { return bad("JSON: " + e.message); }
  if (!j || typeof j !== "object" || Array.isArray(j)) return bad(tz("顶层要是一个对象"));
  const str = (v, max) => typeof v === "string" && v.length <= max;
  if (j.label != null && !str(j.label, 40)) return bad(tz("{k} 要是不超过 {n} 字的文本", { k: "label", n: 40 }));
  if (j.tools != null && !str(j.tools, 500)) return bad(tz("{k} 要是不超过 {n} 字的文本", { k: "tools", n: 500 }));
  if (j.systemPrompt != null && !str(j.systemPrompt, 20000)) return bad(tz("{k} 要是不超过 {n} 字的文本", { k: "systemPrompt", n: 20000 }));
  if (j.llamaArgs != null && !(Array.isArray(j.llamaArgs) && j.llamaArgs.length <= 40 && j.llamaArgs.every((x) => str(x, 300))))
    return bad(tz("llamaArgs 要是文本数组（最多 40 项）"));
  if (j.ctx != null && !(Number.isInteger(j.ctx) && j.ctx >= 512 && j.ctx <= 262144)) return bad(tz("ctx 要是 512 到 262144 之间的整数"));
  // 这几个由网关管，用户改了就接不上
  // 按参数名归一化（支持 --opt=value），并且把能改鉴权/监听地址的也挡住
  const OWNED = new Set(["-m", "--model", "--host", "--port", "-np", "--parallel", "--api-key", "--api-key-file"]);
  const owned = (j.llamaArgs || []).find((x) => OWNED.has(String(x).split("=")[0]));
  if (owned) return bad(tz("llamaArgs 里不能改 {k}（由网关管）", { k: owned }));
  return { have: true, ok: true, path: LOCAL_MODE_FILE,
    cfg: { label: j.label || tz("自定义"), tools: j.tools || "", systemPrompt: j.systemPrompt || "", llamaArgs: j.llamaArgs || [], ctx: j.ctx || 0 } };
}
/** 当前生效的自定义配置；没选自定义、文件不在或写坏了都回落聊天（返回 null） */
export function localCustomActive() {
  if (SETTINGS.localMode !== "custom") return null;
  const c = localCustom();
  return c.ok ? c.cfg : null;
}

export function localModels() {
  const out = [], seen = new Set();
  for (const d of LOCAL_MODEL_DIRS) {
    let list = []; try { list = fs.readdirSync(d); } catch { /* 目录可能尚未创建 */ }
    for (const f of list) {
      // mmproj-*.gguf 是多模态的视觉投影，不是能单独对话的模型
      if (!/\.gguf$/i.test(f) || /^mmproj/i.test(f)) continue;
      const id = f.replace(/\.gguf$/i, "");
      if (seen.has(id)) continue;
      let st; try { st = fs.statSync(path.join(d, f)); } catch { continue; }
      if (!st.isFile() || st.size < 10e6) continue;
      seen.add(id);
      out.push({ id, name: id, file: path.join(d, f), size: st.size, context_window: llamaCtx(), max_output_tokens: 0, input_modalities: ["text"], effort: null });
    }
  }
  return out.sort((a, b) => a.size - b.size);
}
export function memTotalKB() { try { return Number((fs.readFileSync("/proc/meminfo", "utf8").match(/MemTotal:\s+(\d+)/) || [])[1]) || 0; } catch { return 0; } }
export function memAvailKB() { try { return Number((fs.readFileSync("/proc/meminfo", "utf8").match(/MemAvailable:\s+(\d+)/) || [])[1]) || 0; } catch { return 0; } }
// 上下文按内存给：KV 缓存随上下文线性涨（3B 模型 32k 上下文约 1.2 GB）
export function llamaCtx() { const c = localCustomActive(); if (c && c.ctx) return c.ctx; const g = memTotalKB() / 1048576; return g >= 11 ? 32768 : g >= 7 ? 16384 : 8192; }
