// ── 界面定制的统一存储（0.4.20 起）：home/ccapp-ui.json ─────────────────────
// 用户自己摆的界面选择（顶栏按钮、侧栏常驻项……）放网关这边：换 WebView、清缓存都不丢。
// 前端本地留一份镜像（localStorage cc.ui）好让启动时直接摆好不闪，启动后再和这里对一次，以这里为准。
// 只收白名单里的键，值整个替换（不做深合并）；null 表示删掉这一项、回到默认。
import path from "node:path";
import { CFG, log, tz } from "./config.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { readSmallFile } from "./saferead.mjs";
import { writeAtomic } from "./statefile.mjs";
import { normalizeWebTools, applyWebToolOp } from "./webtools.mjs";

const FILE = path.join(CFG.home, "ccapp-ui.json");
export const UI_KEYS = ["topbar", "navPins", "accent", "msgActs", "extImg", "gcPaper", "webTools"];
const MAX = 16 * 1024;

export function readUi() {
  try { const raw = readSmallFile(FILE, 64 << 10); if (raw != null) { const j = JSON.parse(raw); if (j && typeof j === "object" && !Array.isArray(j)) return j; } } catch {}
  return {};
}
export function patchUi(patch) {
  const cur = readUi();
  for (const [k, v] of Object.entries(patch || {})) {
    if (!UI_KEYS.includes(k)) continue;
    if (k === "webTools" && patch.webToolsOp) {
      const next = applyWebToolOp(cur[k], patch.webToolsOp);
      if (next.length) cur[k] = next; else delete cur[k];
    } else if (v === null) delete cur[k];
    else cur[k] = k === "webTools" ? normalizeWebTools(v) : v;
  }
  const s = JSON.stringify(cur);
  if (s.length > MAX) throw new Error("too large");
  if (!writeAtomic(FILE, s)) throw new Error("write failed");
  return cur;
}

// ── 路由：GET /api/ui 整份；POST /api/ui 改其中几项 ──
export async function routeUi(req, res, u, p) {
  if (p !== "/api/ui") return NEXT;
  if (req.method === "GET") return sendJson(res, 200, readUi());
  if (req.method === "POST") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const keys = Object.keys(b).filter((k) => UI_KEYS.includes(k));
    if (!keys.length) return sendJson(res, 200, readUi());
    // 没有基线版本的旧整表无法与“故意替换”区分。宁可让旧标签页刷新，也不能静默抹掉另一窗口的新增。
    if (Object.hasOwn(b, "webTools") && !b.webToolsOp)
      return sendJson(res, 409, { error: "webtools_refresh_required", message: tz("为避免旧标签页覆盖其他窗口的 Web 入口，请刷新页面后再修改。") });
    try { const d = patchUi(b); log(`[ui] 改了 ${keys.join(", ")}`); return sendJson(res, 200, d); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }
  }
  return NEXT;
}
