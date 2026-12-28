// 建档 · 网关这一侧：交档接口、给 claude 的常驻规则与「该建档了」的提醒、压缩后的钩子。
// 规划见 claude-workspace/session-lineage-plan.md §9。谁来建档：会话里的 AI 自己（它最清楚这一章干了什么）。
//
// 权威与时机分开（2026-10-26 真机实测）：钩子输出里的指令模型不执行（当成可能的注入），所以
//   规则放在网关追加的系统提示里（应用方的话，模型认）；
//   时机：每次起 claude 时网关自己算（刚结束的章没题名 / 没压缩过的会话聊到第 2 轮），写进系统提示；
//   跑到一半自动压缩的，由 SessionStart:compact 钩子补一句「刚压缩过」—— 只陈述事实，不下指令。
// 交档：AI 在 Bash 里跑 archive/cc-archive.mjs → POST /api/archive（带网关令牌、本轮编号）→ 这里按规范校验，
//   不合格把原因退回去，AI 改了再交。
import { canUseClaudeSession, defaultCatalog } from "./session-catalog.mjs";
import path from "node:path";
import { HERE, LAST_LANG, log, tz } from "./config.mjs";
import { NEXT, readBody, sendJson } from "./http.mjs";
import { RUNS } from "./runs.mjs";
import { NAMES } from "./session-index.mjs";
import { publish } from "./bus.mjs";
import { lineageParent, lineageRecord } from "./lineage.mjs";
import { archiveDb, saveArchive, miscOf } from "./archive-store.mjs";
import { SPEC_VERSION, archiveNo, chapterView, normStatus, pickChapter, validateTitle } from "./archive-core.mjs";

const DIR = path.join(HERE, "archive");
export const ARCHIVE_CLI = path.join(DIR, "cc-archive.mjs");
const specFile = (lang) => path.join(DIR, /^zh/i.test(lang) ? "spec.zh.md" : "spec.en.md");
const SID = /^[0-9a-f-]{36}$/i;
const LANG_NAME = { zh: "Chinese", en: "English", ja: "Japanese", ko: "Korean", es: "Spanish", fr: "French", ru: "Russian", ar: "Arabic", id: "Indonesian" };
const langName = (l) => (/^zh-(Hant|TW|HK)/i.test(l) ? "Traditional Chinese" : LANG_NAME[String(l).slice(0, 2)] || "English");

/** 交一条档。who：ai / user。返回 { ok, n, no, title } 或 { ok: false, errors } */
export async function fileChapter(sid, { title, same, status, chapter, misc, by = "ai", sessionProject = "" } = {}, projectKey = sessionProject) {
  if (defaultCatalog.isForeign(sid)) {
    const input = { title, same, status, chapter, misc, by };
    return await defaultCatalog.invoke(sid, projectKey, "nativeHistory", "fileChapter", input)
      || { ok:false, errors:["unsupported_harness"] };
  }
  if (!canUseClaudeSession(sid)) return { ok: false, errors: ["unsupported_harness"] };
  const rec = await lineageRecord(sid, projectKey);
  if (!canUseClaudeSession(sid)) return { ok: false, errors: ["unsupported_harness"] };
  if (!rec) return { ok: false, errors: ["session not found"] };
  const v = validateTitle(title, LAST_LANG);
  const st = normStatus(status);
  if (st === undefined) v.errors.push(/^zh/i.test(LAST_LANG) ? "状态只能是：进行中 / 已完成 / 搁置" : "status must be one of: ongoing / done / paused");
  if (v.errors.length) return { ok: false, errors: v.errors };
  const db = archiveDb();
  // 改的是共享的内存档案：存不上要整条还原，不然列表/脉络显示没存上的题名，没存上的用户锁还会挡住 AI 重建（#98 03-007）
  const before = db.sessions[sid] ? structuredClone(db.sessions[sid]) : undefined;
  const undo = () => { if (before === undefined) delete db.sessions[sid]; else db.sessions[sid] = before; };
  const entry = db.sessions[sid] || (db.sessions[sid] = { title: null, chapters: {} });
  const pick = pickChapter(rec, entry, chapter);
  if (pick.error) { undo(); return { ok: false, errors: [pick.error] }; }
  const n = pick.n, old = entry.chapters[n];
  if (old?.locked && by === "ai") return undo(), { ok: false, errors: [/^zh/i.test(LAST_LANG) ? `第 ${n} 章的题名用户改过并锁定了，不用再建` : `chapter ${n} was titled by the user and is locked; nothing to do`] };
  // 自动起名（autotitle.mjs）和补档（backfill.mjs）是最弱的来源：已经有题名（AI 建的、用户交的）一律不盖。
  // 补档在 await 前查过「题名还是空的」，但等待脉络刷新期间用户可能先提交了锁定的题名；这道同步提交前的复核
  // 必须也管住 backfill，否则后到的补档会盖掉用户刚起的名字（#124-2）
  if ((by === "auto" || by === "backfill") && old?.title) { undo(); return { ok: false, errors: ["chapter already titled"] }; }
  const hist = old?.hist || [];
  if (old?.title && old.title !== v.title) hist.push({ title: old.title, at: old.at || 0, by: old.by || null });
  entry.chapters[n] = { title: v.title, status: st || old?.status || null, same: !!same && n > 1, by, at: Date.now(), spec: SPEC_VERSION, locked: by === "user" || !!old?.locked, hist: hist.slice(-20) };
  entry.title = chapterView(rec, entry).sessionTitle;
  // AI 判断是测试 / 试模型这类用完即弃的会话：归进杂项。用户定过（归入或移出）的不动
  if (misc && entry.miscBy !== "user") { entry.misc = true; entry.miscBy = by; }
  if (!saveArchive()) return undo(), { ok: false, errors: [/^zh/i.test(LAST_LANG) ? "档案写不进去（存储满了或没权限），这次没存上，稍后再建" : "could not write the archive file (storage full or no permission); nothing was saved, try again later"] };
  log(`建档 ${archiveNo(sid, n)}「${v.title}」${same ? "（同上一章）" : ""}${by === "user" ? "（用户）" : ""}`);
  publish({ type: "archive", sessionId: sid, n, title: v.title, sessionTitle: NAMES[sid] || entry.title });
  return { ok: true, n, no: archiveNo(sid, n), title: v.title, sessionTitle: entry.title };
}

/** 归入 / 移出杂项（用户在菜单里点的）。会话不用建过档 */
export function setMisc(sid, on) {
  if (!canUseClaudeSession(sid)) return { ok: false, error: "unsupported_harness" };
  const db = archiveDb();
  const before = db.sessions[sid] ? structuredClone(db.sessions[sid]) : undefined;
  const entry = db.sessions[sid] || (db.sessions[sid] = { title: null, chapters: {} });
  entry.misc = !!on; entry.miscBy = "user";
  if (!saveArchive()) { if (before === undefined) delete db.sessions[sid]; else db.sessions[sid] = before; return { ok: false, error: tz("档案写不进去（存储满了或没权限），这次没存上") }; }
  publish({ type: "archive", sessionId: sid, misc: !!on });
  return { ok: true, misc: !!on };
}

/** 章节一览 + 来源（菜单里的「脉络」、档号解析用） */
export async function archiveView(sid, projectKey = "") {
  if (defaultCatalog.isForeign(sid)) return defaultCatalog.invoke(sid, projectKey, "nativeHistory", "archiveView");
  const rec = await lineageRecord(sid, projectKey);
  if (!rec || !canUseClaudeSession(sid)) return null;
  const entry = archiveDb().sessions[sid];
  const parent = await lineageParent(sid).catch(() => null);
  if (!canUseClaudeSession(sid)) return null;
  return { id: sid, renamed: NAMES[sid] || null, misc: miscOf(entry, rec.size, rec.compacts.length), parent, ...chapterView(rec, entry) };
}

/**
 * 每次起 claude 时：rule 是常驻规则（进追加的系统提示），note 是「这一轮先建档」的提醒（进本轮用户消息）。
 * 提醒放系统提示末尾，flash 连续几轮都不理（10-26 真机）；作为用户消息里的 <system-reminder> 递进去才照做。
 * 端侧小模型不挂（读不起、也不需要）。sid 为空（新会话第一轮）时只有规则。
 */
export async function archiveHint(sid, projectKey = "") {
  if (sid && !canUseClaudeSession(sid)) return null;
  const lang = LAST_LANG;
  const rule = `Session archiving (cccodroid): this app keeps an archive of every session; each context compaction ends one chapter, and the session list shows the latest chapter's title. Whenever the context has just been compacted (you see a compaction summary, or a note saying so), first file the chapter that just ended, then continue your task: read ${specFile(lang)} once for the rules, then run \`node ${ARCHIVE_CLI} --title "<title>"\` (add --same if it continues the previous chapter's work; add --misc only if the whole session is a throwaway with no real work, such as checking a connection, trying out a model or a greeting; coding, debugging, running tests and investigating are real work, and when unsure leave it out). Write titles in ${langName(lang)}. If the command rejects the title, fix it as told and run it again. Don't mention archiving to the user unless asked.`;
  if (!sid) return { rule, note: "" };
  const rec = await lineageRecord(sid, projectKey).catch(() => null);
  if (!canUseClaudeSession(sid)) return null;
  if (!rec) return { rule, note: "" };
  const entry = archiveDb().sessions[sid];
  const C = rec.compacts.length, has = (k) => !!entry?.chapters?.[k]?.title;
  let todo = "";
  if (C >= 1 && !has(C)) todo = `Archive note: chapter ${C} of this session has ended (at the last compaction) and is not filed yet. File it first, before anything else.`;
  else if (!entry?.title && !NAMES[sid] && rec.turns >= 1) todo = `Archive note: this session has no title yet. File the current chapter (chapter ${C + 1}) first, before anything else — even if the user's message is just small talk.`;
  return { rule, note: todo };
}

export async function routeArchive(req, res, u, p) {
  if (p === "/api/archive/misc" && req.method === "POST") {
    let b; try { b = JSON.parse((await readBody(req)) || "{}"); } catch { return sendJson(res, 400, { error: "bad json" }); }
    if (!SID.test(String(b.session || ""))) return sendJson(res, 400, { error: "bad session" });
    if (!canUseClaudeSession(String(b.session))) return sendJson(res, 409, { ok: false, error: "unsupported_harness" });
    const r = setMisc(String(b.session), !!b.misc);
    return sendJson(res, r.ok ? 200 : 500, r);
  }
  if (p !== "/api/archive") return NEXT;
  if (req.method === "GET") {
    const sid = u.searchParams.get("session") || "";
    const v = sid ? await archiveView(sid, u.searchParams.get("project") || "") : null;
    if (!v && sid && !canUseClaudeSession(sid)) return sendJson(res, 409, { error: "unsupported_harness" });
    return v ? sendJson(res, 200, v) : sendJson(res, 404, { error: "not found" });
  }
  if (req.method !== "POST") return sendJson(res, 405, { error: "method" });
  let b; try { b = JSON.parse((await readBody(req)) || "{}"); } catch { return sendJson(res, 400, { error: "bad json" }); }
  // AI 交档带的是本轮编号（环境变量 CCAPP_RUN_ID），网关换成会话号；界面上手改直接给会话号
  let sid = b.session ? String(b.session) : "", by = b.session ? "user" : "ai";
  const run = !sid && b.run ? RUNS.get(String(b.run)) : null;
  if (run) sid = run.sessionId || "";
  const projectKey = run ? run.sessionProject || "" : b.sessionProject || b.project || u.searchParams.get("project") || "";
  if (!sid) return sendJson(res, 400, { ok: false, errors: ["cannot tell which session this is (run not found)"] });
  if (!SID.test(sid)) return sendJson(res, 400, { ok: false, errors: ["bad session id"] });
  const r = await fileChapter(sid, { title: b.title, same: !!b.same, status: b.status, chapter: b.chapter, misc: !!b.misc, by }, projectKey);
  return sendJson(res, r.ok ? 200 : r.errors?.includes("unsupported_harness") ? 409 : 422, r);
}
