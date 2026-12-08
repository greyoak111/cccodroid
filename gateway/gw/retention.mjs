// 会话保留期：避免历史会话被自动清理
import path from "node:path";
import { CFG } from "./config.mjs";
import { readSmallFile } from "./saferead.mjs";

export const RETENTION_DAYS = 36500;
export const retentionOk = (v) => Number.isInteger(v) && v >= 1;
export const USER_SETTINGS_FILE = () => path.join(CFG.geminiDir || path.join(CFG.home, ".gemini"), "settings.json");

/** 用户级设置里的保留期：{ days, own }。own = 用户自己写了合法的值；没写、写坏了、文件读不了都按 RETENTION_DAYS */
export function sessionRetention() {
  let v;
  try { const j = JSON.parse(readSmallFile(USER_SETTINGS_FILE(), 1 << 20) || "{}"); if (j && typeof j === "object") v = j.cleanupPeriodDays; } catch {}
  return retentionOk(v) ? { days: v, own: v !== RETENTION_DAYS } : { days: RETENTION_DAYS, own: false };
}
