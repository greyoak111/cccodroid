import fs from "node:fs";
import crypto from "node:crypto";
import { CFG, tz } from "./config.mjs";
import { SETTINGS } from "./settings-store.mjs";
import { PROVIDER, providerById } from "./providers.mjs";
import { currentModelInfo } from "./claude.mjs";
import { normEffort } from "./models.mjs";
import { sidForItem } from "./queue-lanes.mjs";
import { findSessionCopies, findSessionFile, peekSession, sessionFileMatchesCwd, sessionProjectMatchesCwd } from "./session-index.mjs";
import { projectById, projectDefaults, projectOfDir } from "./project-store.mjs";
import { sessLostProvider, sessModel, sessProvider } from "./sessmodel.mjs";
/** 这一轮在哪个目录跑：显式指定 → 接着的会话当初的 cwd（--resume 只在同一 cwd 下找得到）→ 项目目录 → 工作区 */
const isDirSync = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
// 指定了目录（请求带的、会话记着的、项目的）却不在了（被删、改名、存储卡拔了）：返回 lost，这一轮不跑。
// 以前悄悄换到工作区去跑，项目的权限 / 型号照套，读的却是工作区的 CLAUDE.md（0.6.9 审计 195-K.1）
export function cwdOf(item, sessionId) {
  let found = null;
  if (sessionId) {
    const copies = findSessionCopies(String(sessionId));
    if (!item.sessionProject && copies.length > 1) return { ambiguous: true };
    found = item.sessionProject ? findSessionFile(String(sessionId), undefined, item.sessionProject) : copies[0];
    if (!found && item.sessionProject) return { missingSession: true };
    if (found && !sessionFileMatchesCwd(found)) return { sessionMismatch: true };
    // 恢复标记和定时轮次会自带 cwd：它必须仍指向选中副本的存储项目，不能绕过上面的身份检查去 --resume 另一份。
    if (found && item.cwd && !sessionProjectMatchesCwd(found.project, item.cwd)) return { sessionMismatch: true };
  }
  if (item.cwd) return isDirSync(item.cwd) ? item.cwd : { lost: item.cwd };
  if (found) {
    const c = peekSession(found.file).cwd;
    if (c) return isDirSync(c) ? c : { lost: c };
  }
  if (item.projectId) { const p = projectById(item.projectId); if (p) return isDirSync(p.path) ? p.path : { lost: p.path }; }
  return fs.existsSync(CFG.workspace) ? CFG.workspace : CFG.home;
}
export const cwdPath = (c) => (typeof c === "string" ? c : null);
export function sessionRunError(item) {
  const sid = sidForItem(item);
  if (!sid) return "";
  const c = cwdOf(item, sid);
  if (c.ambiguous) return tz("这个会话号有多份记录，请从对话列表重新打开要操作的那一份。");
  if (c.sessionMismatch) return tz("这份会话记录不在它工作目录对应的存储位置，只能查看或导出。先用“移到项目…”把它放回原项目，再续聊或回退。");
  if (c.missingSession) return tz("选中的会话副本已经不在了，请刷新会话列表。");
  return "";
}
// 特权命令「这个会话都允许」：每个会话一个随机口令，经环境变量 CCAPP_PRIV_SESS 跟着这个会话的每一轮 claude 走，
// 应用在确认框里勾了「本会话都允许」就记下它（只在内存里，应用或网关重启即失效）。无人值守（定时任务）的轮次不带，
// 用户点头时没看着的任务不该沾光
const PRIV_TOK = new Map();
export function privSessionKey(run) {
  return run.sessionId ? String(run.sessionId) + "\0" + String(run.cwd || run.sessionProject || "") : "";
}
export function forgetRunSessionState(sid) {
  if (!sid) return;
  for (const k of PRIV_TOK.keys()) if (k === sid || k.startsWith(sid + "\0")) PRIV_TOK.delete(k);
}
export function privToken(run) {
  if (run.unattended) return "";
  const key = privSessionKey(run);
  const tok = (key && PRIV_TOK.get(key)) || crypto.randomBytes(16).toString("hex");
  if (key) PRIV_TOK.set(key, tok);
  if (PRIV_TOK.size > 500) PRIV_TOK.delete(PRIV_TOK.keys().next().value);
  return tok;
}
export function pickProvider(item) {
  // 跟的那条被撤销了也照样接上车道上首条跑出来的会话（#120-1），不然会另起一个会话
  const sid0 = sidForItem(item);
  const pdef0 = projectDefaults(item.projectId ? projectById(item.projectId) : projectOfDir(cwdPath(cwdOf(item, sid0))));
  const rec0 = sessModel(sid0, item.sessionProject || "");
  return { sid0, pdef0, P: (item.provider && providerById(item.provider))
    || (item.pin && item.pin.provider && providerById(item.pin.provider))
    || (rec0 && rec0.model != null ? sessProvider(sid0, item.sessionProject || "") : null)
    || (pdef0.provider && providerById(pdef0.provider))
    || sessProvider(sid0, item.sessionProject || "") };
}

/** 这条消息按现在的设置新起一轮会用哪家、哪个模型、哪个思考强度（startRun 里取值那段的同步副本）。
 *  空闲的后台进程要被自动复用时，队列拿它和那一轮起跑时的取值比对（#120-2）：用户刚在面板里换了接口/模型，
 *  下一条普通消息就不能再悄悄交给旧进程。清单还没拉过时档位可能算得比真跑时保守，不一致只会让它照常排队，不会错塞。 */
export function execIntent(item, ctx) {
  const { sid0, pdef0, P } = ctx || pickProvider(item);
  // 模型 / 思考强度的取值顺序：本次请求指定（定时任务）→ 新会话首条带来的选择（pin）→ 这个会话单独选过的
  // → 项目默认 → 全局默认（设置页）→ 该厂商自己的默认。选过的 "" 表示「接口默认」，也算选过
  // ⚠️ 不能回落到 CFG.model：那是全局兜底（deepseek-flash），只有内置厂商能碰。
  // 首条带来的接口和会话现在的不是同一家时，会话记下的模型名不作数
  const own0 = sessModel(sid0, item.sessionProject || ""), pin = item.pin || {};
  const own = own0 && (own0.model == null || own0.provider === P.id) ? own0 : null;
  const ownM = pin.model != null ? pin.model : own && own.model != null ? own.model : null;
  const ownE = pin.effort != null ? pin.effort : own && own.effort != null ? own.effort : null;
  let effort = item.effort || (ownE != null ? ownE : pdef0.effort || SETTINGS.effort) || "";
  // 项目默认的模型名是给项目那家的（没指定家就是全局那家），全局默认的是给全局那家的；对不上的不作数，走这家自己的默认
  const fallM = (P.id === (pdef0.provider || PROVIDER.id) ? pdef0.model : "") || (P.id === PROVIDER.id ? SETTINGS.model : "");
  let model = (item.model || (ownM != null ? ownM : fallM) || P.defaultModel || (P.explicit ? "" : CFG.model) || "").trim();
  // 原生厂商只认 claude 自家的模型名；别家的名字（切厂商前留下的）宁可不传，交给 claude 自己选
  if (P.nativeModels && model && !/^(claude-|opus|sonnet|haiku|fable|default|best)/i.test(model)) model = "";
  model = model.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200);
  if (!["low", "medium", "high", "xhigh", "max"].includes(effort)) effort = "";
  // 排队复用按当前已知能力比较；真开跑还要用原始合法请求对照刚拉到的清单。
  const requestedEffort = effort;
  if (effort && !P.local) effort = normEffort(currentModelInfo(model, P), requestedEffort, P) || "";
  return { sid0, pdef0, P, model, effort, requestedEffort };
}
/** 这一轮本该用的那家已经不在了：返回说明（不在就不跑），否则 ""。
 *  pickProvider 找不到指定的那家会一路退到全局默认——全局可能是订阅账户，会话内容、交给它的材料就换了一家发出去。
 *  顺序同 pickProvider：定时任务指定的 → 新会话首条带来的 → 会话钉的 → 项目默认 */
export function lostProvider(item, sid0, pdef0) {
  const gone = (id) => typeof id === "string" && id && !providerById(id);
  if (item.provider) return gone(item.provider) ? tz("指定的接口「{id}」不存在，这一轮没有发出去。", { id: item.provider }) : "";
  if (item.pin && item.pin.provider) return gone(item.pin.provider) ? tz("指定的接口「{id}」不存在，这一轮没有发出去。", { id: item.pin.provider }) : "";
  const s = sessLostProvider(sid0, item.sessionProject || "");
  if (s) return tz("这个会话原来用的接口「{id}」已经删掉了，这一轮没有发出去。在模型面板里换一家再发。", { id: s });
  if (sessModel(sid0, item.sessionProject || "")) return "";
  if (pdef0 && gone(pdef0.provider)) return tz("项目默认的接口「{id}」已经删掉了，这一轮没有发出去。到项目设置里重新选个接口。", { id: pdef0.provider });
  return "";
}

export function rememberPrivilege(run) {
  const key = privSessionKey(run);
  if (run.privTok && key && !PRIV_TOK.has(key)) PRIV_TOK.set(key, run.privTok);
}
