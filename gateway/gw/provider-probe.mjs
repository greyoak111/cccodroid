import { tz } from "./config.mjs";
import { fetchText } from "./http.mjs";
import { MODEL_ID_RE, normalizeModels } from "./model-codec.mjs";
import { proxyFetch, redactProxySecret } from "./proxy-agent.mjs";

/** 模型清单地址能不能带密钥去问：要 https、和接口地址同一个主机（审查 10-30 第九份 存疑4、v0.5.12 中1、v0.5.13 低1）。
 *  厂商配置能分享导入，别人塞个外站的 modelsUrl，一点「测试」或刷新型号就把密钥交出去了。
 *  以前按「同站点」放行，但共享后缀（动态域名、云存储、托管平台）列不全，总有两家无关租户被判成同站；内置厂商的清单都和接口同主机。
 *  不放行时最坏只是型号清单拉不到、改用试发消息验密钥 */
export function modelsUrlOk(p) {
  try {
    const m = new URL(p.modelsUrl), b = new URL(p.baseUrl);
    const h = m.hostname.toLowerCase().replace(/\.$/, "");
    if (h !== b.hostname.toLowerCase().replace(/\.$/, "")) return false;
    // 端口也要一样：同主机的别的端口可能是另一个服务（本机回环上尤其如此），不能把 Key 带过去（0.6.9 审计 196-凭据.2）
    if (m.port !== b.port) return false;
    // 本机跑的 llama-server / LiteLLM 多半是 http：回环地址出不了本机，https 要求没有意义（10-31 三轮复核）
    return m.protocol === "https:" || (loopHost(h) && m.protocol === "http:");
  } catch { return false; }
}
const loopHost = (h) => h === "localhost" || h === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(h);
/** 接口地址是不是发往别的机器的明文 http（Key 会明文过网）；本机回环不算 */
export function plainRemote(u) {
  try { const x = new URL(u); return x.protocol === "http:" && !loopHost(x.hostname.toLowerCase().replace(/\.$/, "")); } catch { return false; }
}

/** 带密钥的请求：不跟着跳到别的主机（x-api-key 这类自定义头 fetch 跨站跳转时不会替你剥掉）。
 *  同源的跳转最多跟 3 次；非 GET 只跟 307 / 308（方法和请求体原样保留，301/302/303 会被改成 GET）。跳到别处就当失败 */
export async function fetchKeyed(url, opts = {}) {
  const { proxy, ...rest } = opts;
  let u = new URL(url);
  for (let i = 0; ; i++) {
    const r = proxy
      ? await proxyFetch(u, { ...rest, proxy, redirect: "manual" })
      : await fetch(u, { ...rest, redirect: "manual" });
    if (r.status < 300 || r.status >= 400 || r.status === 304) return r;
    const loc = r.headers.get("location");
    let n = null;
    try { n = loc ? new URL(loc, u) : null; } catch { /* 非法 Location 或响应按下方失败分支处理 */ }
    if (!n || n.origin !== u.origin || i >= 3 || (opts.method && opts.method !== "GET" && r.status !== 307 && r.status !== 308)) {
      try { await r.body?.cancel(); } catch { /* 跳转不依赖旧响应体 */ }
      throw new Error(`HTTP ${r.status} redirect refused`);
    }
    try { await r.body?.cancel(); } catch { /* 跳转不依赖旧响应体 */ }
    u = n;
  }
}

/** 验密钥：有模型清单接口就拉清单（不花钱）；没有就发一条 max_tokens=1 的消息 */
// 上游的报错正文不受本机控制：个别网关会把收到的认证值原样写回 message 里。
// 测试错误要原样给界面看，就得先把本次用到的 Key 抹掉（UIFS-009）。太短的 Key 不替换，
// 免得把正常文案搅乱；真实厂商 Key 都远长于这个长度。
export function redactKey(s, key) {
  const t = String(s == null ? "" : s);
  return key && key.length >= 8 ? t.split(key).join("…") : t;
}
export async function probeProvider(v) {
  if (v.login) return { ok: false, message: tz("账户登录不用测密钥，看登录状态即可") };
  const key = String(v.apiKey || "").trim();
  if (!key) return { ok: false, message: tz("还没填密钥") };
  const auth = v.authStyle === "x-api-key"
    ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
    : { Authorization: `Bearer ${key}`, "anthropic-version": "2023-06-01" };
  // 拉清单用 modelsAuth，和平时拉清单（models.mjs fetchModels）同一套头：导入配置两者不同时以前会误报 401。
  // modelsAuth:"none" 的清单不带密钥，拉到了也说明不了密钥对不对，改成试发（0.6.9 审计 195-U.5）
  const mAuth = v.modelsAuth === "x-api-key" ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
    : v.modelsAuth === "none" ? null : { Authorization: `Bearer ${key}` };
  const proxy = v.custom && !v.login && !v.local && v.proxy ? String(v.proxy) : "";
  try {
    let r, how, viaModels = false;
    if (v.modelsUrl && mAuth && modelsUrlOk(v)) {
      how = "模型清单"; viaModels = true;
      r = await fetchKeyed(v.modelsUrl, { headers: mAuth, proxy, signal: AbortSignal.timeout(15000) });
    } else {
      how = "试发一条消息";
      r = await fetchKeyed(v.baseUrl.replace(/\/+$/, "") + "/v1/messages", {
        method: "POST", headers: { ...auth, "content-type": "application/json" }, proxy, signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ model: v.defaultModel || "x", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
      });
    }
    let text;
    try { text = await fetchText(r); }
    catch (e) {
      // 响应体超过上限不是网络问题（FIND-020）：以前混进 catch 里报成「连不上」，把排查方向带偏
      if (/response too large/.test(String(e && e.message))) {
        return { ok: false, status: r.status, message: tz("地址回了 {s}，但响应体太大（超过 8 MB），没法确认密钥有效", { s: r.status }) };
      }
      throw e;
    }
    if (r.ok) {
      // 2xx 不等于有效：登录页 HTML、空体、200 包着的错误 JSON 以前都报「密钥有效」。要认得出是清单 / 是一条回复
      let j = null; try { j = JSON.parse(text); } catch { /* 非法 Location 或响应按下方失败分支处理 */ }
      const err = j && typeof j === "object" && (j.error || j.type === "error" || j.success === false) ? (j.error?.message || j.message || j.msg || (typeof j.error === "string" ? j.error : "")) : null;
      const shaped = j && typeof j === "object" && !Array.isArray(j) && err === null && (viaModels
        ? Array.isArray(j.data) || Array.isArray(j.models)
        : j.type === "message" || Array.isArray(j.content));
      if (shaped) {
        const n = viaModels ? normalizeModels(j).length : 0;
        return { ok: true, message: n ? tz("密钥有效（{how}，{n} 个模型）", { how, n }) : tz("密钥有效（{how}）", { how }) };
      }
      const what = err ? redactKey(String(err), key).slice(0, 200) : (text.trim() ? redactKey(text.trim(), key).slice(0, 120) : tz("（空）"));
      return { ok: false, status: r.status, message: tz("地址回了 {s}，但不是预期的格式，没法确认密钥有效：{what}", { s: r.status, what }) };
    }
    let msg = text.slice(0, 200);
    try { const j = JSON.parse(text); msg = j.error?.message || j.message || j.msg || msg; } catch { /* 非法 Location 或响应按下方失败分支处理 */ }
    msg = redactKey(String(msg == null ? "" : msg), key).slice(0, 200);   // 上游回显的认证值不外泄（UIFS-009）
    // 401 才是密钥问题；403 多半是地区 / 风控 / 防火墙拦的，不能一概说「密钥无效」（FIND-020）
    const why = r.status === 401 ? tz("密钥无效或与线路不匹配")
      : r.status === 403 ? tz("服务器拒绝访问（403）：可能是地区、网络或防火墙限制，不一定是密钥问题")
      : `HTTP ${r.status}`;
    // 聚合平台（如 opencode Zen）同一个型号可能只走 OpenAI 协议：报 "does not support this protocol"。议题 #23
    const hint = /support(s|ed)? (this|the) protocol|unsupported protocol/i.test(msg) ? tz("（这个型号在这个地址上不支持 Anthropic 协议：换一个支持的型号，或换成平台给 Claude Code 用的那个地址）") : "";
    return { ok: false, status: r.status, message: `${why}：${msg}${hint}` };
  } catch (e) {
    return { ok: false, message: tz("连不上：{err}", { err: redactProxySecret(redactKey(e.message, key), proxy) }) };
  }
}

/** 由接口地址猜清单地址：去掉末尾的 /anthropic、/v1 之类，拼 /v1/models、/models；再试主机根上的 /v1/models */
export function guessModelsUrls(baseUrl) {
  let u; try { u = new URL(String(baseUrl || "")); } catch { return []; }
  const root = u.origin;
  let p = u.pathname.replace(/\/+$/, "");
  const out = [];
  const add = (x) => { if (!out.includes(x)) out.push(x); };
  for (let i = 0; i < 3; i++) {
    const m = /\/(anthropic|claude|v1|messages)$/i.exec(p);
    if (!m) break;
    p = p.slice(0, -m[0].length);
  }
  add(root + p + "/v1/models");
  add(root + p + "/models");
  add(root + "/v1/models");
  return out;
}

/** data: 形式的内嵌清单 → 归一后的列表；不是 data: 或解不开就 null。只认 JSON，限 256 KB */
export function inlineModels(url) {
  if (typeof url !== "string" || !/^data:/i.test(url) || url.length > 512 << 10) return null;
  const m = /^data:application\/json(;charset=[\w-]+)?(;base64)?,(.*)$/is.exec(url);
  if (!m) return null;
  try {
    const text = m[2] ? Buffer.from(m[3], "base64").toString("utf8") : decodeURIComponent(m[3]);
    if (text.length > 256 << 10) return null;
    const j = JSON.parse(text);
    return Array.isArray(j?.data) || Array.isArray(j?.models) ? normalizeModels(j) : null;
  } catch { return null; }
}

const NON_CHAT_MODEL_RE = /embed|rerank|tts|asr|whisper|speech|audio|wanx|cogview|cogvideo|image-|moderation/i;

/** 自定义接口保存前或保存时按所填端点拉取可选模型清单（同源 https / 本机回环限制与运行时一致） */
export async function discoverModels({ baseUrl, modelsUrl, authStyle, apiKey, proxy = "" } = {}) {
  const rawBase = String(baseUrl || "").trim();
  if (!/^https?:\/\//.test(rawBase)) return { ok: false, error: "bad_baseUrl", message: tz("端点地址要以 http:// 或 https:// 开头") };
  const cleanBase = rawBase.replace(/\/+$/, "").replace(/\/v1$/, "");
  const rawModels = String(modelsUrl || "").trim();
  if (/^data:/i.test(rawModels)) {
    const inl = (inlineModels(rawModels) || []).filter((m) => m && MODEL_ID_RE.test(m.id));
    if (!inl.length) return { ok: false, error: "bad_modelsUrl", message: tz("服务不支持读取模型清单，请手填模型名称。") };
    return { ok: true, models: inl.slice(0, 200).map((m) => ({ id: m.id, name: m.name || m.id, contextWindow: m.context_window || 0 })) };
  }
  const key = String(apiKey || "").trim();
  if (!key) return { ok: false, error: "no_key", message: tz("还没填密钥") };
  let urls;
  if (rawModels) {
    if (!modelsUrlOk({ baseUrl: cleanBase, modelsUrl: rawModels })) {
      return { ok: false, error: "bad_modelsUrl", message: tz("模型清单地址须与端点同主机同端口，且非本机须使用 https") };
    }
    urls = [rawModels];
  } else {
    urls = [...new Set([...guessModelsUrls(cleanBase), ...guessModelsUrls(rawBase)])]
      .filter((u) => modelsUrlOk({ baseUrl: cleanBase, modelsUrl: u }));
    if (!urls.length) {
      return { ok: false, error: "bad_modelsUrl", message: tz("模型清单地址须与端点同主机同端口，且非本机须使用 https") };
    }
  }
  const headers = authStyle === "x-api-key"
    ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
    : { Authorization: `Bearer ${key}` };
  let lastMsg = "";
  for (const url of urls) {
    try {
      const r = await fetchKeyed(url, { headers, proxy, signal: AbortSignal.timeout(15000) });
      let text;
      try { text = await fetchText(r); }
      catch (e) {
        if (/response too large/.test(String(e && e.message))) {
          lastMsg = tz("地址回了 {s}，但响应体太大（超过 8 MB），没法确认密钥有效", { s: r.status });
          continue;
        }
        throw e;
      }
      if (r.ok) {
        let j = null; try { j = JSON.parse(text); } catch { /* 非 JSON 按下方失败分支记录 */ }
        const err = j && typeof j === "object" && (j.error || j.type === "error" || j.success === false)
          ? (j.error?.message || j.message || j.msg || (typeof j.error === "string" ? j.error : "")) : null;
        if (j && typeof j === "object" && !Array.isArray(j) && err === null && (Array.isArray(j.data) || Array.isArray(j.models))) {
          let merged = j;
          if (Array.isArray(j.data) && j.has_more === true && typeof j.last_id === "string" && j.last_id) {
            const data = [...j.data];
            let cur = j;
            for (let i = 0; i < 9 && cur && cur.has_more === true && typeof cur.last_id === "string" && cur.last_id; i++) {
              try {
                const pu = new URL(url);
                pu.searchParams.set("after_id", cur.last_id);
                if (!pu.searchParams.has("limit")) pu.searchParams.set("limit", "1000");
                const pr = await fetchKeyed(pu.href, { headers, proxy, signal: AbortSignal.timeout(15000) });
                if (!pr.ok) { try { await pr.body?.cancel(); } catch { /* 分页后续失败即止，保留已拉到的前页 */ } break; }
                const pj = JSON.parse(await fetchText(pr));
                if (!pj || !Array.isArray(pj.data) || !pj.data.length) break;
                data.push(...pj.data);
                cur = pj;
              } catch { /* 后续页断流或非 JSON 时保留已拿到的分页条目 */ break; }
            }
            merged = { ...j, data };
          }
          const all = normalizeModels(merged).filter((m) => m && MODEL_ID_RE.test(m.id));
          const chat = all.filter((m) => !NON_CHAT_MODEL_RE.test(m.id));
          const picked = chat.length ? chat : all;
          if (picked.length) {
            return {
              ok: true, modelsUrl: url,
              models: picked.slice(0, 200).map((m) => ({ id: m.id, name: m.name || m.id, contextWindow: m.context_window || 0 })),
            };
          }
        }
        if (err) lastMsg = redactKey(String(err), key).slice(0, 200);
        continue;
      }
      let msg = text.slice(0, 200);
      try { const j = JSON.parse(text); msg = j.error?.message || j.message || j.msg || msg; } catch { /* 非 JSON 错误正文直接展示截断后的纯文本 */ }
      msg = redactKey(String(msg == null ? "" : msg), key).slice(0, 200);
      if (r.status === 401) return { ok: false, status: 401, message: `${tz("密钥无效或与线路不匹配")}${msg ? "：" + msg : ""}` };
      if (r.status === 403) lastMsg = `${tz("服务器拒绝访问（403）：可能是地区、网络或防火墙限制，不一定是密钥问题")}${msg ? "：" + msg : ""}`;
      else if (r.status !== 404 && !lastMsg) lastMsg = `HTTP ${r.status}${msg ? "：" + msg : ""}`;
    } catch (e) {
      if (!lastMsg) lastMsg = tz("连不上：{err}", { err: redactProxySecret(redactKey(e.message, key), proxy) });
    }
  }
  return { ok: false, message: lastMsg || tz("服务不支持读取模型清单，请手填模型名称。") };
}
