import fs from "node:fs";
import path from "node:path";
import { CFG, LIVE, PATHS, PREFIX } from "./config.mjs";
import { SETTINGS } from "./settings-store.mjs";
import { NEXT, sendJson, uiTag } from "./http.mjs";
import { API_KEY, PROVIDER, providerBrief } from "./providers.mjs";
import { AUTH_CACHE } from "./login.mjs";
import { runAgy, agyVersion, bridgeAlive, safeMode } from "./agy.mjs";
import { LAST_SESSION, RUNS } from "./runs.mjs";
import { QUEUE } from "./queue.mjs";
import { cmdDescs } from "./commands.mjs";

export let LAST_INIT = null;
export function setLastInit(v) { LAST_INIT = v; }

export const COMMAND_META = {
  compact:     { cat: "上下文", desc: "压缩当前对话历史，释放上下文窗口", local: false },
  usage:       { cat: "费用",   desc: "查看 Antigravity 模型 5 小时/周配额", local: false },
  credits:     { cat: "费用",   desc: "查看 AI Credits 额度余额", local: false },
  model:       { cat: "配置",   desc: "查看或切换本轮模型", local: true,  arg: "<模型 id | default>" },
  effort:      { cat: "配置",   desc: "调整推理思考强度", local: true,  arg: "<low | medium | high | xhigh>" },
  autocompact: { cat: "配置",   desc: "设置或查看上下文自动压缩线", local: true,  arg: "<如 200k | auto>" },
  clear:       { cat: "会话",   desc: "清空当前显示（新建会话）", local: true },
  goal:        { cat: "工作流", desc: "设定自主执行目标直至完成", local: false },
  plan:        { cat: "工作流", desc: "先制定完整计划再执行", local: false },
  "grill-me":  { cat: "工作流", desc: "通过结构化问答确认设计方案", local: false },
  teamwork:    { cat: "工作流", desc: "调用多智能体并行协同完成大型任务", local: false },
  boost:       { cat: "工作流", desc: "使用 Boost 多角度深思协同编排", local: false },
  learn:       { cat: "工作流", desc: "总结经验沉淀为可复用技能/规则", local: false },
  swarm:       { cat: "工作流", desc: "启动 Swarm 多代理协作看板", local: false },
  "run-workflow": { cat: "工作流", desc: "运行动态 Python 智能体工作流脚本", local: false },
};
const FALLBACK_COMMANDS = Object.keys(COMMAND_META);
export const builtinCommands = () => Object.keys(COMMAND_META);

function permRules() {
  const r = { allow: [], ask: [], deny: [] };
  try {
    const j = JSON.parse(fs.readFileSync(PATHS.agySettings, "utf8")).permissions || {};
    for (const k of ["allow", "ask", "deny"]) if (Array.isArray(j[k])) r[k].push(...j[k].map(String));
  } catch {}
  if (Array.isArray(SETTINGS.allowedTools)) r.allow.push(...SETTINGS.allowedTools);
  if (Array.isArray(SETTINGS.disallowedTools)) r.deny.push(...SETTINGS.disallowedTools);
  return r;
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function installedSkillNames() {
  const out = new Set();
  const ov = readJsonSafe(path.join(PATHS.geminiDir, "settings.json"))?.skillOverrides || {};
  for (const dir of [PATHS.skillsDir, path.join(PATHS.agyCli, "builtin", "skills")]) {
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory() && !e.isSymbolicLink()) continue;
        if (ov[e.name] === "off") continue;
        if (fs.existsSync(path.join(dir, e.name, "SKILL.md"))) out.add(e.name);
      }
    } catch {}
  }
  return [...out];
}

function availableAgentNames() {
  const names = new Set(["research", "browser", "self", "image-generator"]);
  for (const dir of [path.join(PATHS.geminiDir, "agents"), path.join(CFG.workspace, ".gemini", "agents")]) {
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isFile() || !e.name.endsWith(".md")) continue;
        names.add(e.name.slice(0, -3));
      }
    } catch {}
  }
  return [...names];
}

function configuredMcpServers(initMcp = []) {
  const out = [];
  const seen = new Set();
  for (const m of initMcp || []) {
    const name = typeof m === "string" ? m : m?.name;
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(typeof m === "string" ? { name, status: "connected" } : m);
  }
  const j = readJsonSafe(PATHS.mcpConfig);
  for (const [name, cfg] of Object.entries(j?.mcpServers || {})) {
    if (!name || seen.has(name) || !cfg || typeof cfg !== "object") continue;
    seen.add(name);
    out.push({ name, status: cfg.disabled === true ? "disabled" : "connected" });
  }
  if (!seen.has("device") && PREFIX && fs.existsSync(path.join(CFG.runtime, "app", "bin", "device-mcp.mjs"))) {
    out.push({ name: "device", status: "connected" });
  }
  return out;
}

function installedPluginNames(initPlugins = []) {
  const out = new Set((initPlugins || []).map((p) => (typeof p === "string" ? p : p.name || String(p))).filter(Boolean));
  const inst = readJsonSafe(path.join(PATHS.pluginsDir, "installed_plugins.json"))?.plugins || {};
  for (const id of Object.keys(inst)) out.add(id);
  const en = readJsonSafe(path.join(PATHS.geminiDir, "settings.json"))?.enabledPlugins || {};
  for (const [id, v] of Object.entries(en)) if (v) out.add(id);
  try {
    for (const e of fs.readdirSync(path.join(PATHS.agyCli, "builtin", "plugins"), { withFileTypes: true })) {
      if (e.isDirectory() || e.isSymbolicLink()) out.add(e.name);
    }
  } catch {}
  return [...out];
}

function capabilities() {
  const init = LAST_INIT || {};
  const cmds = [...new Set([...(init.slash_commands || []), ...FALLBACK_COMMANDS])].filter((c) => !c.startsWith("__"));
  const mine = cmdDescs();
  for (const n of Object.keys(mine)) if (!cmds.includes(n)) cmds.push(n);
  const skills = [...new Set([...(init.skills || []), ...installedSkillNames()])];
  const agents = [...new Set([...(init.agents || []), ...availableAgentNames()])];
  const plugins = installedPluginNames(init.plugins);
  const mcpServers = configuredMcpServers(init.mcp_servers);
  const acpCmds = init.acp_commands || {};
  return {
    ready: !!LAST_INIT || fs.existsSync(PATHS.agy),
    model: SETTINGS.model || PROVIDER.defaultModel,
    permissionMode: SETTINGS.permissionMode,
    tools: init.tools || ["run_command", "view_file", "write_to_file", "replace_file_content", "grep_search", "find_by_name", "search_web", "invoke_subagent", "mcp__device__*"],
    slashCommands: cmds.map((c) => ({
      name: c,
      ...(COMMAND_META[c] || (mine[c] ? { cat: "常用指令", desc: mine[c].desc, hint: mine[c].hint, custom: mine[c].scope, local: false } : acpCmds[c] ? { cat: "CLI 指令", desc: acpCmds[c].desc, hint: acpCmds[c].hint, local: false } : { cat: "技能", desc: "", local: false })),
    })),
    skills,
    agents,
    plugins,
    mcpServers,
    outputStyle: init.output_style || "default",
    version: init.agy_version || agyVersion() || "",
    rules: permRules(),
    settings: SETTINGS,
  };
}

export async function routeCaps(req, res, u, p) {
  if (req.method === "GET" && p === "/api/status") {
    return sendJson(res, 200, {
      app: "antigravity-cli",
      product: PREFIX ? "Nyavity" : "Antigravity CLI",
      pid: process.pid,
      ready: fs.existsSync(PATHS.agy),
      hasKey: !!API_KEY || !!PROVIDER.login,
      keyMode: API_KEY ? "key" : (PROVIDER.login ? "login" : "none"),
      auth: AUTH_CACHE && AUTH_CACHE.v ? {
        loggedIn: !!AUTH_CACHE.v.loggedIn, unknown: !!AUTH_CACHE.v.unknown, stale: !!AUTH_CACHE.v.stale, at: AUTH_CACHE.at,
      } : null,
      otherKey: providerBrief().some((pr) => !pr.active && pr.keyMode === "key" && !(SETTINGS.hiddenProviders || []).includes(pr.id)),
      model: SETTINGS.model || PROVIDER.defaultModel || null,
      provider: PROVIDER.id,
      providerLabel: PROVIDER.label || PROVIDER.id,
      providerLabelEn: PROVIDER.labelEn || "",
      upstream: CFG.upstream,
      nativeModels: !!PROVIDER.nativeModels,
      workspace: CFG.workspace,
      runtime: CFG.runtime,
      bridge: await bridgeAlive(),
      uptimeMs: Math.round(process.uptime() * 1000),
      version: "3.0.0",
      appVersion: process.env.CCAPP_APP_VERSION || "",
      busy: RUNS.size > 0,
      running: RUNS.size,
      queued: QUEUE.filter((q) => !q.held).length,
      held: QUEUE.filter((q) => q.held).length,
      safeMode: safeMode(),
      hasLedger: !!process.env.CCAPP_LEDGER,
      uiTag: uiTag(),
      lastSessionId: LAST_SESSION ? LAST_SESSION.id : null,
      lastSessionAt: LAST_SESSION ? LAST_SESSION.at : null,
    });
  }
  if (req.method === "GET" && p === "/api/capabilities") {
    return sendJson(res, 200, capabilities());
  }
  if (req.method === "GET" && p === "/api/cli") {
    const sub = (u.searchParams.get("cmd") || "").trim();
    const ALLOW = new Set(["mcp list", "agent list", "agents", "plugin list", "plugins", "models", "conversations list"]);
    if (!ALLOW.has(sub)) return sendJson(res, 400, { error: "command not allowed", cmd: sub });
    const r = await runAgy(sub.split(/\s+/), { timeoutMs: 45000 });
    return sendJson(res, 200, {
      cmd: sub,
      out: (r.out || "").slice(0, 30000),
      err: (r.err || "").slice(0, 4000),
      code: r.code ?? null,
      signal: r.signal || null,
      timeout: !!r.timeout,
    });
  }
  return NEXT;
}
