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
