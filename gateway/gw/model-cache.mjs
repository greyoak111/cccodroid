import { createHash } from "node:crypto";

// 同一模型名不足以说明能力。内置多线路认目录 id，单线路及自定义地址只取摘要，
// 不把可能含账号、查询参数的完整 URL 放入公开 scope 或已学习窗口的磁盘键。
const digest = (v) => createHash("sha256").update(v).digest("hex");
export function modelScope(p, model = p.model ?? p.defaultModel ?? "") {
  return Object.freeze({
    harnessId: String(p.harnessId || "claude-code"),
    providerId: String(p.id || p.providerId || ""),
    endpointId: String(p.endpointId || (!p.custom && p.endpoint) || digest(String(p.baseUrl || ""))),
    model: String(model || ""),
  });
}
export function modelScopeKey(p, model) {
  const s = modelScope(p, model);
  return JSON.stringify([s.harnessId, s.providerId, s.endpointId, s.model]);
}

function remember(map, key, value, max = 256) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value);
}

// init 不留 session_id、cwd、原始事件等本次运行私有字段。别名只解析当前作用域的那个名字。
const inits = new Map(), aliases = new Map();
export function rememberInit(scope, init) {
  const k = modelScopeKey(scope);
  if (!init) { inits.delete(k); aliases.delete(k); return; }
  const fields = ["tools", "slash_commands", "skills", "agents", "plugins", "mcp_servers", "output_style", "claude_code_version"];
  remember(inits, k, structuredClone(Object.fromEntries(fields.map((f) => [f, init[f]]))));
  if (scope.model && typeof init.model === "string" && init.model && init.model !== scope.model) remember(aliases, k, init.model);
  else aliases.delete(k);
}
export function lastInit(scope) { return structuredClone(inits.get(modelScopeKey(scope))); }
export function modelAlias(p, model) { return aliases.get(modelScopeKey(p, model)); }

// 10 分钟清单缓存。配置指纹是桶内的额外条件，不能只看接口 id；旧配置晚到也不能替换新请求。
// 在途合并与猜中的清单地址也按同一作用域和配置隔开。没有第二份指向全局厂商的可变清单。
const lists = new Map(), inflight = new Map(), guessed = new Map();
let generation = 0, requestSeq = 0;
function directoryKey(p) {
  return digest(JSON.stringify([modelScopeKey(p, ""), p.baseUrl, p.modelsUrl, p.modelsAuth,
    p.defaultModel, p.fastModel, p.contextWindow, p.fallbackModels, p.extraModels, p.catalog]));
}
const signature = (p, directory = directoryKey(p), model) => directory + modelScopeKey(p, model);
export function cacheOf(p) { return lists.get(signature(p)); }
export function dropModelCache() {
  generation++;
  lists.clear();
  inflight.clear();
  guessed.clear();
}
export function expireModelCache() {
  generation++;
  for (const c of lists.values()) c.at = 0;
  inflight.clear();
}
export async function loadModelList(p, force, guess, load) {
  const directory = directoryKey(p), sig = signature(p, directory), cached = lists.get(sig), flight = sig + (guess ? ":guess" : ":configured");
  if (!force && cached?.at && Date.now() - cached.at < 600000) return { list: cached.list, source: cached.source };
  if (!force && inflight.has(flight)) return inflight.get(flight);
  const gen = generation, seq = ++requestSeq;
  const current = () => gen === generation && !(lists.get(sig)?.seq > seq);
  const keep = (list, ttl = true, source = "fallback") => {
    if (current()) {
      const entry = { list, at: ttl ? Date.now() : 0, seq, source };
      // 面板发现的清单按实际存在的型号分别填桶。没有声明的模型和其余线路不能命中。
      if (source === "remote" || source === "inline") {
        for (const row of list.slice(0, 255)) {
          if (!row.id) continue;
          const key = signature(p, directory, row.id);
          if (!(lists.get(key)?.seq > seq)) remember(lists, key, { ...entry });
        }
      }
      remember(lists, sig, entry);
    }
    return { list, source };
  };
  const noteGuess = (url) => {
    if (!current() || guessed.get(directory)?.seq > seq) return;
    remember(guessed, directory, { url, seq });
  };
  const run = load({ cached, keep, hit: guessed.get(directory)?.url, noteGuess });
  if (!force) inflight.set(flight, run);
  try { return await run; }
  finally { if (inflight.get(flight) === run) inflight.delete(flight); }
}
