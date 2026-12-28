// #277 用户级侧栏 Web 入口：网关保存边界。前端给可读的表单错误，原生导航再独立复核。
const ICONS = new Set(["globe", "bot", "terminal", "chart"]);
const MAX_URL = 2048, MAX_ITEMS = 12;

function invalid() { throw new Error("invalid webTools"); }

/** WHATWG URL 会把 127.1、十进制与十六进制 IPv4 都改成 127.0.0.1；HTTP 必须在改写前认原始主机。 */
function rawLoopback(raw, u) {
  const m = /^http:\/\/([^\/?#]*)/i.exec(raw);
  if (!m || m[1].includes("@")) return false;
  const authority = m[1];
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end < 0 || (authority.slice(end + 1) && !/^:\d+$/.test(authority.slice(end + 1)))) return false;
    return u.hostname === "[::1]" || u.hostname === "[::ffff:7f00:1]";
  }
  const at = authority.lastIndexOf(":");
  if (at >= 0 && !/^:\d+$/.test(authority.slice(at))) return false;
  const host = (at >= 0 ? authority.slice(0, at) : authority).toLowerCase();
  if (!["127.0.0.1", "localhost", "localhost."].includes(host)) return false;
  return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "localhost.";
}

export function normalizeWebToolUrl(raw) {
  try {
    if (typeof raw !== "string") throw new Error("type");
    const s = raw.trim();
    if (!s || s.length > MAX_URL || /[\x00-\x20\x7f]/.test(s)) throw new Error("syntax");
    if (!/^https?:\/\/[^\/\\]/i.test(s)) throw new Error("authority");
    const u = new URL(s);
    if (u.username || u.password || !u.hostname) throw new Error("authority");
    if (u.protocol === "http:") { if (!rawLoopback(s, u)) throw new Error("host"); }
    else if (u.protocol !== "https:") throw new Error("scheme");
    return u.href;
  } catch { throw new Error("invalid web tool URL"); }
}

export function normalizeWebTools(value) {
  if (!Array.isArray(value) || value.length > MAX_ITEMS) invalid();
  const ids = new Set();
  return value.map((x) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) invalid();
    const id = typeof x.id === "string" ? x.id : "";
    const name = typeof x.name === "string" ? x.name.trim() : "";
    if (!/^[a-z0-9]{2,40}$/.test(id) || ids.has(id) || !name || [...name].length > 40 || /[\x00-\x1f\x7f]/.test(name)) invalid();
    if (!ICONS.has(x.icon) || typeof x.enabled !== "boolean") invalid();
    ids.add(id);
    return { id, name, url: normalizeWebToolUrl(x.url), icon: x.icon, enabled: x.enabled };
  });
}

/** 多窗口保存按操作合并到网关此刻的列表，不能拿各窗口旧整表互相覆盖。 */
export function applyWebToolOp(value, op) {
  const items = normalizeWebTools(Array.isArray(value) ? value : []);
  if (!op || typeof op !== "object" || Array.isArray(op) || typeof op.id !== "string") invalid();
  const i = items.findIndex((x) => x.id === op.id);
  if (op.op === "add") {
    if (i >= 0 || items.length >= MAX_ITEMS || op.item?.id !== op.id) invalid();
    items.push(normalizeWebTools([op.item])[0]);
  } else if (op.op === "update") {
    if (i < 0) return items;   // 另一窗口已删：旧编辑框不能把它复活
    const next = normalizeWebTools([op.item])[0];
    if (next.id !== op.id) invalid();
    items[i] = next;
  } else if (op.op === "delete") {
    if (i >= 0) items.splice(i, 1);
  } else if (op.op === "move") {
    if (op.dir !== -1 && op.dir !== 1) invalid();
    if (i >= 0) {
      const j = i + op.dir;
      if (j >= 0 && j < items.length) [items[i], items[j]] = [items[j], items[i]];
    }
  } else if (op.op === "setEnabled") {
    if (typeof op.enabled !== "boolean") invalid();
    if (i >= 0) items[i] = { ...items[i], enabled: op.enabled };
  } else invalid();
  return normalizeWebTools(items);
}
