// ── 每个会话自己的模型与思考强度（0.3.16 起）────────────────────────────
// 全局设置（SETTINGS.model / effort，设置页里改）是默认值；会话里在输入栏面板单独选过，才记一条它自己的，
// 没选过的会话一直跟着全局默认走（全局改了它也跟着变）。各会话按各自的模型并行跑（run.mjs 每轮按自己的模型起 claude）。
// 还没会话号的新会话：前端把选的值随第一条消息带来（/api/chat 的 pin），拿到会话号时记上。
// 接口（provider）也按会话：单独选过模型（含 "" = 接口默认）的会话钉在记下的那家，全局切了接口它也照旧用那家；
// 只选过思考强度的（model 为 null）模型和接口都跟着全局默认。记下的那家被删了，这条就当没有。
// 存储：home/ccapp-session-models.json  { 会话号: { model, effort, provider, at } }，留最近 3000 条。
import { canUseClaudeSession, defaultCatalog } from "./session-catalog.mjs";
import path from "node:path";
import { CFG, log, tz } from "./config.mjs";
import { isObj, loadState, readStateStrict, saveState, stateUnread } from "./statefile.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { PROVIDER, providerById } from "./providers.mjs";
import { SETTINGS, effectiveAutoCompact } from "./settings-store.mjs";
import { cachedModels, compactLineOf, defaultCompactLine, effortLevelsOf, fetchModels, normEffort, providerList, withWindows } from "./models.mjs";
import { projectById, projectDefaults, projectOfDir } from "./project-store.mjs";
import { findSessionCopies, findSessionFile, peekSession, validSessionProject } from "./session-index.mjs";
import { onShutdown } from "./crashguard.mjs";

const canPin = (sid, project = "") => canUseClaudeSession(sid, "modelDiscovery", project);
const FILE = path.join(CFG.home, "ccapp-session-models.json");
// 文件是 [] 或原语时：数组写进去的键会被 JSON.stringify 丢掉（钉选全没）、原语上写属性直接抛 TypeError（195-Z.6 / 197-9.4）
const sessShape = (j) => {
  if (!isObj(j)) return undefined;
  const out = {};
  for (const [sid, r] of Object.entries(j)) {
    if (!isObj(r)) continue;
    out[sid] = {
      model: typeof r.model === "string" || r.model === null ? r.model : null,
      effort: typeof r.effort === "string" || r.effort === null ? r.effort : null,
      provider: typeof r.provider === "string" ? r.provider : null,
      at: Number.isFinite(+r.at) ? +r.at : 0,
    };
  }
  return out;
};
let DB = readStateStrict(FILE, { shape: sessShape, fallback: () => ({}) }).data;
let saveT = 0;
function saveNow() {
  const ids = Object.keys(DB);
  if (ids.length > 3000) for (const id of ids.sort((a, b) => (DB[a].at || 0) - (DB[b].at || 0)).slice(0, ids.length - 3000)) delete DB[id];
  const ok = saveState(FILE, DB, { pretty: false });
  if (!ok) log("会话模型记录没保存上（存储满了或没有权限）");
  return ok;
}
function save() {
  clearTimeout(saveT); saveT = 0;
  saveT = setTimeout(() => { saveT = 0; saveNow(); }, 300);
  return true;
}
/** SIGTERM 收尾：把 300ms 防抖里还没落盘的那一段写下去（server.mjs 的退出流程要调，195-W.2） */
export function flushSessModel() { clearTimeout(saveT); saveT = 0; return saveNow(); }
onShutdown("会话模型", flushSessModel);   // 退出流程 runShutdown() 会调；不再靠 server.mjs 记得（196-状态写.2）
// 移动前把防抖中的钉选落盘，崩溃重入时才能从旧项目继续迁移。
export function flushPendingSessModel() { return !saveT || flushSessModel(); }
/** 会话彻底删掉时清掉它钉的模型/接口（196-真机.1） */
export function forgetSessModel(sid) {
  if (sid && !canPin(sid)) return false;
  if (stateUnread(FILE)) DB = loadState(FILE, { shape: sessShape, fallback: () => ({}) }).data;
  if (stateUnread(FILE)) return false;
  if (!sid) return true;
  const keys = Object.keys(DB).filter((k) => k === sid || k.startsWith(sid + "\0"));
  if (!keys.length) return true;
  const before = Object.fromEntries(keys.map((k) => [k, DB[k]]));
  for (const k of keys) delete DB[k];
  if (saveNow()) return true;
  Object.assign(DB, before);
  return false;
}

// 同 SID 的手工副本可以属于不同项目，模型/接口选择不能再互相串。普通单副本仍兼容旧的 SID 键。
const modelKey = (sid, project) => project ? sid + "\0" + project : sid;
/** 只搬明确绑定源项目的记录。清单重放时保留目标的新选择，不改旧版共享 SID 键。 */
export function moveSessModel(sid, fromProject, toProject) {
  if (!validSessionProject(fromProject) || !validSessionProject(toProject) || !canPin(sid, fromProject) || !canPin(sid, toProject)) return false;
  if (fromProject === toProject) return true;
  if (stateUnread(FILE)) DB = readStateStrict(FILE, { shape: sessShape, fallback: () => ({}) }).data;
  if (stateUnread(FILE)) return false;
  const from = modelKey(sid, fromProject), to = modelKey(sid, toProject);
  if (!Object.hasOwn(DB, from)) return true;
  const before = DB;
  DB = { ...before, [to]: before[to] ?? before[from] };
  delete DB[from];
  if (saveNow()) return true;
  DB = before;
  return false;
}
function sessRecord(sid, project = "") {
  if (!sid || !canPin(sid, project)) return null;
  if (project && DB[modelKey(sid, project)]) return DB[modelKey(sid, project)];
  if (findSessionCopies(String(sid)).length > 1) return null;
  return DB[sid] || null;
}

/** 这个会话记下的选择；没记过、或记的那家已经不在了，返回 null */
export function sessModel(sid, project = "") {
  const r = sessRecord(sid, project);
  if (!r) return null;
  if (r.model != null && !providerById(r.provider)) return null;
  return r;
}
/** 这个会话钉过一家、那家后来删掉了：返回那家的 id（旧记录没记 provider 的不算），否则 "" */
export function sessLostProvider(sid, project = "") {
  const r = sessRecord(sid, project);
  return r && r.model != null && typeof r.provider === "string" && r.provider && !providerById(r.provider) ? r.provider : "";
}
/** 这个会话用哪家：钉了模型就是记下的那家，否则全局生效的那家 */
export function sessProvider(sid, project = "") {
  if (sid && !canPin(sid, project)) return null;
  const r = sessModel(sid, project);
  return (r && r.model != null && providerById(r.provider)) || PROVIDER;
}
/** 记下（只改给了的字段）。model 为 "" 表示「接口默认」，也是一种选择 */
export function clearSessModel(sid, project = "") {
  if (!sid || !canPin(sid, project)) return;
  const copies = findSessionCopies(String(sid)).length;
  // 旧客户端不知道 project。只有磁盘上确实至多一份时，它说的 reset 才能同时清旧 SID 键和复合键；
  // 多副本仍由路由 409，函数自身也不提供“清全部”的旁路。
  if (!project && copies <= 1) {
    let changed = false;
    for (const key of Object.keys(DB)) if (key === sid || key.startsWith(sid + "\0")) { delete DB[key]; changed = true; }
    if (changed) save();
    return;
  }
  if (!project) return;
  const key = modelKey(sid, project);
  if (DB[key]) { delete DB[key]; save(); }
  // 单副本可能还在读旧键；reset 必须把回退源也清掉。多副本绝不清别份或共享旧记录。
  if (copies <= 1 && DB[sid]) { delete DB[sid]; save(); }
}
export function setSessModel(sid, patch, projectId, sessionProject = "") {
  if (!sid || !canPin(sid, sessionProject) || (!sessionProject && findSessionCopies(String(sid)).length > 1)) return;
  const old = sessModel(sid, sessionProject) || {};
  // 没指明接口：沿用这个会话现在真跑的那家（钉过的那家 → 项目默认 → 全局生效的），别把项目会话钉回全局（#78）。
  // projectId：新会话首条记 pin 时会话文件可能还没落盘，按文件反推不出项目，由调用方给（复核 M2）
  const r = { model: old.model ?? null, effort: old.effort ?? null, provider: effectiveModel(sid, projectId, undefined, sessionProject).provider, at: Date.now() };
  // 指明了接口就钉住它（哪怕和全局是同一家：全局以后再切，这个会话也不跟）
  if (patch.provider && (patch.provider !== r.provider || r.model == null)) {
    r.provider = String(patch.provider);
    r.model = "";                  // 换了家：旧模型名对新家没意义，先用新家的默认，除非同时给了模型
  }
  if (patch.model !== undefined) r.model = patch.model == null ? null : String(patch.model);
  if (patch.effort !== undefined) r.effort = patch.effort == null ? null : String(patch.effort);
  DB[modelKey(sid, sessionProject)] = r;
  save();
}
/** 这个会话所在的项目（按会话当初的目录找）；新会话由前端给项目号 */
function projectFor(sid, projectId, sessionProject = "") {
  if (projectId) return projectById(projectId);
  if (!sid || (!sessionProject && findSessionCopies(String(sid)).length > 1)) return null;
  try { const f = findSessionFile(String(sid), undefined, sessionProject); const c = f && peekSession(f.file).cwd; return c ? projectOfDir(c) : null; } catch { return null; }
}
/** 界面上显示的「这个会话现在用什么」，和 run.mjs 开跑时的取值顺序一致：
 *  会话钉的 → 项目默认（项目指定了接口就用那家，模型名是给那家的）→ 全局默认。
 *  over：新会话还没会话号，前端暂存的选择 { provider, model, effort }。
 *  effortRun：真跑时的思考强度 —— 跟来的档位那家模型不支持时，换成它支持的（标签上显示这个） */
export function effectiveModel(sid, projectId, over, sessionProject = "") {
  if (sid && !canPin(sid, sessionProject)) return { provider: null, rec: null, own: false, error: "unsupported_harness" };
  let r = sessModel(sid, sessionProject), pending = false;
  if (over && (over.provider || over.model != null || over.effort != null)) {
    pending = true;
    const p = over.provider && providerById(over.provider);
    // 没给厂商：和 run.mjs 的 pickProvider 一样往下落（项目默认 → 全局），不能先按全局那家解释（审查 B18）
    r = { model: over.model != null ? over.model : p ? "" : null, effort: over.effort != null ? over.effort : null, provider: p ? p.id : null };
  }
  const pin = r && r.model != null;
  const pdef = projectDefaults(projectFor(sid, projectId, sessionProject));
  // 存下的记录没写厂商按全局（同 sessProvider）；新会话暂存的没写厂商才往下落
  const pp = (pin && (r.provider || !pending) && providerById(r.provider)) || (pdef.provider && providerById(pdef.provider)) || PROVIDER;
  const model = pin ? r.model
    : (pp.id === (pdef.provider || PROVIDER.id) ? pdef.model : "") || (pp.id === PROVIDER.id ? SETTINGS.model || "" : "");
  const effort = (r && r.effort != null ? r.effort : pdef.effort || SETTINGS.effort) || "";
  let effortRun = effort;
  if (effort && !pp.local) {
    // 只认同名（和 /api/models、currentModelInfo 一致，#82）：清单里没有这个型号就不拿第一项的档位表去校验
    const want = model || pp.defaultModel, list = cachedModels(pp), mi = (want ? list.find((m) => m.id === want) : (!pp.nativeModels && list[0])) || {};
    if (!effortLevelsOf(mi, pp).includes(effort)) effortRun = normEffort(mi, effort, pp) || "";
  }
  const inhPp = (pdef.provider && providerById(pdef.provider)) || PROVIDER;
  const inhModel = (inhPp.id === (pdef.provider || PROVIDER.id) ? pdef.model : "") || (inhPp.id === PROVIDER.id ? SETTINGS.model || "" : "");
  const inhEffort = (pdef.effort || SETTINGS.effort) || "";
  let inhEffortRun = inhEffort;
  if (inhEffort && !inhPp.local) {
    const want = inhModel || inhPp.defaultModel, list = cachedModels(inhPp), mi = (want ? list.find((m) => m.id === want) : (!inhPp.nativeModels && list[0])) || {};
    if (!effortLevelsOf(mi, inhPp).includes(inhEffort)) inhEffortRun = normEffort(mi, inhEffort, inhPp) || "";
  }
  return { model, effort, effortRun, provider: pp.id, ownProvider: pp.id !== PROVIDER.id, own: !!r,
    defaultModel: pp.defaultModel || null,
    inherited: { provider: inhPp.id, model: inhModel, defaultModel: inhPp.defaultModel || null, effort: inhEffort, effortRun: inhEffortRun },
    rec: r ? { model: r.model, effort: r.effort, provider: r.provider } : null };   // 原样的记录：null 的字段是「跟随默认」
}

// ── 路由：/api/session-model ──
//   GET  ?id=会话号 / ?project=&provider=&model=&effort=（新会话） → { model, effort, effortRun, provider, own, rec }
//   POST { id, model?, effort?, provider? } → 记到这个会话上（不动全局默认）；只给 provider = 换家、用它的默认模型
//   POST { id, reset: true }             → 清掉，回到跟随全局默认
export async function routeSessModel(req, res, u, p) {
  if (p !== "/api/session-model") return NEXT;
  if (req.method === "GET") {
    const q = (k) => (u.searchParams.has(k) ? u.searchParams.get(k) : null);
    const id = q("id") || "", sessionProject = q("sessionProject") || "";
    if (sessionProject && !validSessionProject(sessionProject)) return sendJson(res, 400, { error: "sessionProject" });
    if (id && !canPin(id, sessionProject)) {
      const data = await defaultCatalog.invoke(id, sessionProject, "modelDiscovery", "readModel");
      return data ? sendJson(res, 200, data) : sendJson(res, 409, { error: "unsupported_harness" });
    }
    if (id && !sessionProject && findSessionCopies(id).length > 1) return sendJson(res, 409, { error: "ambiguous_session", message: tz("这个会话号有多份记录，请从对话列表重新打开要操作的那一份。") });
    return sendJson(res, 200, effectiveModel(id, q("project"), { provider: q("provider"), model: q("model"), effort: q("effort") }, sessionProject));
  }
  if (req.method === "POST") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const patch = {};
    if (typeof b.model === "string") patch.model = b.model.trim().slice(0, 200);
    if (typeof b.effort === "string") patch.effort = b.effort.trim().slice(0, 20);
    if (!b.id) return sendJson(res, 400, { error: "id" });
    const sid = String(b.id), sessionProject = typeof b.sessionProject === "string" ? b.sessionProject : "";
    if (sessionProject && !validSessionProject(sessionProject)) return sendJson(res, 400, { error: "sessionProject" });
    if (!canPin(sid, sessionProject)) {
      // 不转交 Claude 提供商或凭据。非 Claude 的接口绑定由相应驱动持有。
      const result = !b.provider && await defaultCatalog.invoke(sid, sessionProject, "modelDiscovery", "setModel",
        b.reset ? { reset:true } : patch);
      return result ? sendJson(res, result.ok ? 200 : 409, result) : sendJson(res, 409, { error: "unsupported_harness" });
    }
    if (!sessionProject && findSessionCopies(sid).length > 1) return sendJson(res, 409, { error: "ambiguous_session", message: tz("这个会话号有多份记录，请从对话列表重新打开要操作的那一份。") });
    if (typeof b.provider === "string" && b.provider) {
      if (!providerById(b.provider)) return sendJson(res, 400, { error: "provider" });
      patch.provider = b.provider;
    }
    const before = { ...DB };
    if (b.reset) clearSessModel(sid, sessionProject); else setSessModel(sid, patch, null, sessionProject);
    if (!flushSessModel()) { DB = before; return sendJson(res, 500, { ok: false, error: "write_failed", message: tz("没保存上：存储满了或没有权限") }); }
    return sendJson(res, 200, { ok: true, ...effectiveModel(sid, null, undefined, sessionProject) });
  }
  return NEXT;
}

// ── 路由：/api/models ──
export async function routeModels(req, res, u, p) {
  // ── DeepSeek 模型清单 ──
  if (req.method === "GET" && p === "/api/models") {
    // ?sid=：按这个会话记下的接口 / 模型 / 档位回（0.3.16 起每个会话各用各的）；不给就是全局默认
    // ?model= / ?effort= / ?provider=：还没会话号的新会话在面板里先选了（前端暂存，随第一条消息带走），按选的回
    // ?browse=接口：面板里点开别的接口看它的模型（只换清单，current 仍是这个会话的）
    const sid = u.searchParams.get("sid") || "", q = (k) => (u.searchParams.has(k) ? u.searchParams.get(k) : null);
    const now = effectiveModel(sid, q("project"), { provider: q("provider"), model: q("model"), effort: q("effort") }, q("sessionProject") || "");
    if (now.error) return sendJson(res, 409, { error: now.error });
    const pp = providerById(now.provider) || PROVIDER;
    const bp = (u.searchParams.get("browse") && providerById(u.searchParams.get("browse"))) || pp;
    const ms = withWindows(await fetchModels(u.searchParams.get("refresh") === "1", bp, { guess: true }), bp);
    const own = bp === pp ? ms : cachedModels(pp);
    // 只认同名：指定了（或那家有默认型号）却不在清单里，能力和窗口就是不知道，别借第一项的（#82，和 currentModelInfo 一致）
    const want = now.model || pp.defaultModel;
    const cur = (want ? own.find((m) => m.id === want) : (!pp.nativeModels && own[0])) || {};
    return sendJson(res, 200, {
      models: ms,
      current: now.model || null,
      // 给前端判"这家用不用得着挑模型"：官方账户不挑就是用它的默认
      provider: pp.id,                       // 这个会话用的那家
      listProvider: bp.id,                   // models 是哪家的
      globalProvider: PROVIDER.id,
      providers: providerList(),
      nativeModels: !!bp.nativeModels,
      defaultModel: bp.defaultModel || null,
      effort: now.effortRun || null,          // 真跑时的档位（跟来的档位那家不支持时已换过）
      effortLevels: effortLevelsOf(cur, pp),
      effortKnown: !!(cur.effort && Array.isArray(cur.effort.supported_levels)),
      // 官方没给默认档就回 null；Claude Code／服务端自己决定，不猜 high。
      effortDefault: (cur.effort && cur.effort.default_level) || null,
      // 真实窗口 —— 前端用量条和门限都按它算，不写死
      contextWindow: Number(cur.context_window) || 0,
      maxOutputTokens: Number(cur.max_output_tokens) || 0,
      autoCompactWindow: effectiveAutoCompact(),
      // 真正生效的压缩线：已知窗口时不超过窗口；未知窗口保留用户设置，界面另显“窗口未知”。
      // 界面别把 528k 当成压缩线报（#67）。设置页的输入框仍显示 autoCompactWindow
      compactLine: compactLineOf(effectiveAutoCompact(), Number(cur.context_window) || 0, pp) ?? defaultCompactLine(Number(cur.context_window) || 0, pp),
      // 没设、由网关给了默认线（第三方型号）：设置页的滑块按它画，别再说「交给 claude」
      compactDefault: effectiveAutoCompact() ? null : defaultCompactLine(Number(cur.context_window) || 0, pp),
    });
  }
  return NEXT;
}
