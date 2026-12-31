import { bindRuntimePorts, sealRuntimePorts } from "./runtime-ports.mjs";
// ─────────────────────────────────────────────────────────────────────
//  server.mjs —— Claude CLI 的 HTTP + SSE 网关
//
//  把本机的 Claude Code CLI（走 DeepSeek API）包成完整的图形化入口：
//
//    · 会话管理   读 claude 自己的 transcript（~/.claude/projects/*.jsonl），
//                 可以列表 / 恢复 / 删除 / 重命名 —— 多上下文并存
//    · 斜杠命令   /context /cost /model /status /mcp … 在 -p 模式下能直接执行，
//                 原样转发即可拿到 CLI 的本地命令输出
//    · 能力清单   工具 / 技能 / 代理 / 斜杠命令 / MCP / 插件，全部可见
//    · 设置       模型、权限模式、附加目录、输出风格、思考强度
//
//  用法: node server.mjs [port]
//
//  代码按功能分在 gw/ 下，本文件只管路由分发与启动：
//
//    config      路径、环境、工具函数、提示语多语言     http        回 JSON、静态文件、读请求体
//    providers   厂商目录、密钥、余额与消费             access      令牌、Host/Origin 校验
//    settings    设置                                   bus         事件总线（SSE）
//    models      模型清单                               runs        正在跑的轮次、最近会话
//    claude      shell、DNS 桥、claude 进程环境         queue       排队、车道、被杀接续、空闲压缩
//    sessions    会话列表、重命名、搜索、会话接口       run         跑一轮
//    sessionops  分叉、回退、回收站、导出导入           stream      系统提示补充、流事件翻译、订阅额度
//    transcript  分页读会话记录                         modelcmd    /model /effort
//    goal        /goal 与任务清单                       login       账户登录
//    caps        能力清单、状态                         usage       耗电、使用统计、cc-mem
//    files       文件收发、截屏                         devside     开发端（更新、Shizuku、priv）
//    preview     HTML 预览                              envfacts    本机实况
//    terminal    应用内终端                             feedback    反馈（GitHub Issue 草稿）
//    git         git 可视化                             extensions  插件 / 技能 / MCP / Hooks / 官方目录
//    components  可选组件、gh 登录                      local       端侧小模型与模型下载
//    docs-roots  文件选择器侧边栏的自定义文件夹（Docs.java 多根）
//    custom      自定义组件                             office      Office 文档
//    modules     模块化工具包（加装 / 卸载单个模块）
//
//  每个模块导出一个 routeXxx(req, res, u, p)：认领的请求自己回完；不归它管就返回 NEXT。
//  模块之间互相导入；ES 模块的导入是只读的，跨模块改状态走对方导出的函数（如 dropModelCache）。
// ─────────────────────────────────────────────────────────────────────

import { initializeAppFiles, startAppChecks } from "./appfiles.mjs";
import { initializeAccess } from "./access.mjs";
import { initializeProviderFiles } from "./providers.mjs";
import { startHeartbeat } from "./bus.mjs";
import { startVerified } from "./ccverified.mjs";
import { reapComponentRuns, runComponentMaintenance } from "./components.mjs";
import { startDevChecks } from "./devside.mjs";
import { startEnvFacts } from "./envfacts.mjs";
import { startGoalPolling } from "./goal.mjs";
import { startLocal } from "./local.mjs";
import { startNotices } from "./notices.mjs";
import { startReconcile } from "./reconcile.mjs";
import { initializeTimeZone, seedDailySpend, refreshSchedule, seedMonthly } from "./sched.mjs";
import { startEnergy, startUsage } from "./usage.mjs";
import { migrateSettings } from "./settings-store.mjs";
import { initializeManagedSessions } from "./sessmanaged.mjs";
import { recoverPendingStates } from "./statefile.mjs";
import { consumeBootNotices } from "./tamper.mjs";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { enableFileLog, CFG, PATHS, PREFIX, log, reqLang } from "./config.mjs";
import { routeSettings } from "./settings.mjs";
import { SETTINGS, updateSettings } from "./settings-store.mjs";
import { API_KEY, PROVIDER, routeProviders } from "./providers.mjs";
import { fetchModels, normEffort } from "./models.mjs";
import { listSessions, routeSessions } from "./sessions.mjs";
import { bridgeProc, ensureLoaderBin, killTree, reapOrphans, routeClaude } from "./claude.mjs";
import { expireTrash, recoverTrash } from "./session-trash.mjs";
import { routeCaps, builtinCommands } from "./caps.mjs";
import { NEXT, sendJson, serveStatic } from "./http.mjs";
import { UPLOAD_DIR, routeFiles } from "./files.mjs";
import { warmManagedBridge } from "./managed-bridge.mjs";
import { routePreview } from "./preview.mjs";
import { startStreamFix } from "./streamfix.mjs";
import { TERMS, routeTerminal } from "./terminal.mjs";
import { routeGit } from "./git.mjs";
import { compRecover, hasActiveComponentJobs, routeComponents } from "./components.mjs";
import { hasActiveModuleJobs, routeModules } from "./modules.mjs";
import { cleanOrphans, routeOrphans } from "./orphans.mjs";
import { customRefresh, routeCustom } from "./custom.mjs";
import { routeBus } from "./bus.mjs";
import { recoverRunMark, routeQueue } from "./queue.mjs";
import { sweepTemps } from "./statefile.mjs";
import { routeLogin } from "./login.mjs";
import { routeRun } from "./run.mjs";
import { defaultRegistry } from "./harness-registry.mjs";
import { routeOffice } from "./office.mjs";
import { routePdfTools } from "./pdf-tools.mjs";
import { routeLocal } from "./local.mjs";
import { routeUsage } from "./usage.mjs";
import { routeDevside } from "./devside.mjs";
import { routeFeedback } from "./feedback.mjs";
import { ensureSessionRetention, migrateHookPause, routeExtensions } from "./extensions.mjs";
import { routeNotices } from "./notices.mjs";
import { routeReconcile } from "./reconcile.mjs";
import { PROJECTS, routeProjects } from "./projects.mjs";
import { routeBookmarks } from "./bookmarks.mjs";
import { routeFonts } from "./fonts.mjs";
import { commandRoutes } from "./commands.mjs";
import { routeUi } from "./uistore.mjs";
import { routeSched, startSched } from "./sched.mjs";
import { routeModels, routeSessModel } from "./sessmodel.mjs";
import { routeLineage } from "./lineage.mjs";
import { routeMerge } from "./merge.mjs";
import { routeProfile } from "./profile.mjs";
import { routeBackfill } from "./backfill.mjs";
import { routeArchive } from "./archive.mjs";
import { guarded, installCrashGuard, runShutdown } from "./crashguard.mjs";
import { RUNS, isGatewayReady, markGatewayReady } from "./runs.mjs";
import { syncGitSafe } from "./gitsafe.mjs";
import { hasActiveArchiveJobs, routeArc } from "./archiver.mjs";
import { routeStorage, startAutoClean } from "./storage.mjs";
import { routeDocsRoots } from "./docs-roots.mjs";
import { COOKIE, SESSION, UI_HOST, cookieHostOk, denyLog, denyReason, localAddr, proofFor, tokenOk } from "./access.mjs";
import { startWorkIsland, stopWorkIslandSync } from "./work-island.mjs";

// 各模块的路由函数，按原来分支的先后排；返回 NEXT 表示不归它管
const ROUTES = [routeClaude, routeFeedback, routeUsage, routeCaps, routeProviders, routeSettings, routeProjects, routeBookmarks, routeFonts, commandRoutes(builtinCommands), routeUi, routeSched, routeSessModel, routeBackfill, routeMerge, routeProfile, routeLineage, routeArchive, routeSessions, routeExtensions, routeModels, routeTerminal, routeComponents, routeModules, routeOrphans, routeStorage, routeDocsRoots, routeCustom, routeGit, routeLocal, routeOffice, routePdfTools, routeArc, routeFiles, routePreview, routeBus, routeQueue, routeDevside, routeLogin, routeRun, routeNotices, routeReconcile];

// ── 路由 ──────────────────────────────────────────────────────────────
bindRuntimePorts({
  isRuntimeBusy: () =>
    defaultRegistry.activeCount > 0 ||
    RUNS.size > 0 ||
    [...TERMS.values()].some((t) => t.alive) ||
    hasActiveModuleJobs() ||
    hasActiveComponentJobs() ||
    hasActiveArchiveJobs(),
});

export function startGateway(server) {
  sealRuntimePorts();
  initializeAppFiles();
  enableFileLog();
  consumeBootNotices();
  recoverPendingStates();
  initializeAccess();
  initializeProviderFiles();
  initializeManagedSessions();
  migrateSettings();
  initializeTimeZone();
  seedDailySpend();
  seedMonthly();
  server.on("request", async (req, res) => {
    // 请求目标畸形（如 "//["）时 new URL 会抛；这一步在鉴权之前，不兜住的话本机任何应用发一个请求就能让网关退出
    let u;
    try {
      const raw = String(req.url || ""), base = new URL(`http://127.0.0.1:${CFG.port}`);
      // 协议相对目标（含被 WHATWG 当作反斜杠分隔的变体）会替换 authority，绝不能当本站路径路由。
      if (!raw.startsWith("/") || raw.startsWith("//")) throw new Error("bad target");
      u = new URL(raw, base);
      if (u.origin !== base.origin) throw new Error("bad target");
    } catch {
      req.resume();
      return sendJson(res, 400, { error: "bad request" });
    }
    const p = u.pathname;

    const deny = denyReason(req, u);
    if (deny) {
      // 限流：别的应用能连上来狂刷，别让它把 gateway.log 撑爆
      const now = Date.now();
      if (now - denyLog.at > 10000) {
        log(`拒绝请求 ${req.method} ${p} → ${deny}（host=${req.headers.host || "-"} origin=${req.headers.origin || "-"}）` +
          (denyLog.n ? `；此前 10 秒内另有 ${denyLog.n} 次被拒` : ""));
        denyLog.at = now; denyLog.n = 0;
      } else denyLog.n++;
      req.resume();
      return sendJson(res, deny, { error: deny === 421 ? "bad host" : "forbidden" });
    }
    if (req.socket && req.ccAuthed) req.socket.__cc = 1;      // 带凭据过了鉴权：连接槽快满时不挤它（见 guardSlots）；/ 这类不要凭据的页面不算
    // App 核身份用（见 access.mjs 的 proof）：不要令牌，回的东西没有令牌算不出来
    if (req.method === "GET" && p === "/__proof") {
      const r = proofFor(u, localAddr(req));
      if (!r) return sendJson(res, 400, { error: "bad nonce" });
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
      return res.end(r);
    }
    // 开发端首次加载首页时可带 ?t=令牌种 Cookie；生产 App 已在核身份后直接写 CookieManager，关闭 URL 令牌入口。
    if (!PREFIX && req.method === "GET" && (p === "/" || p === "/index.html") && cookieHostOk(req) && tokenOk(u.searchParams.get("t") || "")) {
      res.setHeader("Set-Cookie", `${COOKIE}=${SESSION}; Path=/; HttpOnly; SameSite=Strict`);
    }

    // 界面请求都带 X-CC-Lang，但以前只有 /api/reconcile、/api/issue-draft 和带 message 的错误响应会读它：
    // 普通聊天、会话列表从不更新，LAST_LANG 会一直是进程启动时的 "zh"；英文 / 西语界面下自动起名、
    // 建档提示、后台通知也跟着按中文走（#211）。只有带凭据并通过来源校验的请求才能更新；公共静态/未知路径不能改全局语言。
    if (req.ccAuthed) reqLang(req);

    try {
      for (const r of ROUTES) if ((await r(req, res, u, p)) !== NEXT) return;

      // HEAD 和 GET 同一条静态分发：头一样（含 content-length），Node 对 HEAD 自动不发正文（195-C.19 后半 / 196）
      if (req.method === "GET" || req.method === "HEAD") return serveStatic(req, res, p);

      return sendJson(res, 404, { error: "not found" });
    } catch (e) {
      log(`请求处理异常 ${p}: ${e.stack || e.message}`);
      const status = Number.isInteger(e?.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
      if (!res.headersSent) sendJson(res, status, { error: String(e.message || e) });
      else res.end();
    }
  });

  // 最后一道兜底：漏了 catch 的异常 / Promise 拒绝记一笔日志，别让整个网关退出；stdout 断了（孤儿网关）照旧退出（gw/crashguard.mjs）
  installCrashGuard();

  // ── 启动 ──────────────────────────────────────────────────────────────
  fs.mkdirSync(CFG.workspace, { recursive: true });
  // git 的 safe.directory：只信任登记过的项目目录（共享存储上的仓库属主是系统，不列就被 git 拒绝）；
  // 以前一律 * —— 别的应用在共享存储放个恶意仓库就能借 git 执行命令（0.6.9 审计 P1-10，见 gw/gitsafe.mjs）
  syncGitSafe(PROJECTS.map((p) => p.path));

  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  startStreamFix();

  // 界面专用地址：同一个处理函数再听一份。听不上（被别的应用抢先占了）App 核身份时会发现不是真网关、不交凭据；
  // 这里每 2 秒再试，对方一放手就接回来（核身份绑了监听地址，对方转发到 127.0.0.1 也过不了，见 access.mjs 的 proof）
  const uiServer = http.createServer((req, res) => server.emit("request", req, res));
  let uiRetryLogged = false;
  uiServer.on("error", (e) => {
    if (!uiRetryLogged) log(`⚠️ 界面地址 ${UI_HOST}:${CFG.port} 监听失败：${e.code || e.message}，每 2 秒重试`);
    uiRetryLogged = true;
    setTimeout(() => uiServer.listen(CFG.port, UI_HOST), 2000).unref();
  });
  uiServer.on("listening", () => { if (uiRetryLogged) log(`界面地址 ${UI_HOST}:${CFG.port} 已接回`); });
  // 慢速请求占着连接不放（审查 10-30 第九份 中4）：请求头 20 秒、整个请求 10 分钟内收完（上传走本机回环，够用），
  // 同时最多 256 个连接。事件总线是长回应，不受 requestTimeout 管
  for (const s of [server, uiServer]) { s.headersTimeout = 20e3; s.requestTimeout = 600e3; s.maxConnections = 256; }
  // 槽位快满时先挤掉没过鉴权的：本机任何应用都连得上回环地址，开一堆慢连接占着，App 自己的请求就进不来（审查 v0513b 低-8）。
  // 过了鉴权的连接（App、终端里的工具）不动；新来的连接挤掉最早那条还没过鉴权的
  function guardSlots(srv) {
    const socks = new Set();
    srv.on("connection", (s) => {
      socks.add(s); s.on("close", () => socks.delete(s));
      if (socks.size > 200) for (const o of socks) if (!o.__cc && o !== s) { o.destroy(); break; }
    });
  }
  guardSlots(server); guardSlots(uiServer);
  // 只有 HOME 独占且监听成功的实例能进入。同步完成恢复后才开放请求和启动调度。
  // 覆盖安装会更换 nativeLibraryDir，恢复任务、接收首个请求前刷新所有命令。
  ensureLoaderBin();
  recoverTrash({ hooks: false });
  recoverRunMark();
  recoverTrash();
  refreshSchedule();
  markGatewayReady();
  startSched();
  startAppChecks();
  startHeartbeat();
  startUsage();
  startEnergy();
  startLocal();
  startDevChecks();
  startEnvFacts();
  startGoalPolling();
  startVerified();
  startNotices();
  startReconcile();
  if (PREFIX) reapComponentRuns();
  setTimeout(runComponentMaintenance, 8000).unref();
  // 组件安装中途被杀留下的 installing 记录 / .old 备份 / 半搬移文件：启动时回滚或收口（组件安装报告 §2）
  compRecover().catch((e) => log("组件安装中断恢复失败：" + (e.stack || e.message)));
  // 界面地址也放到恢复之后：别让界面在队列恢复前先连进来。
  // App 探测到这台设备上 127.0.0.2 不通、界面改走 127.0.0.1 时（access.mjs 的 UI_HOST），主地址就是界面地址，不再另听一份
  if (UI_HOST !== "127.0.0.1") uiServer.listen(CFG.port, UI_HOST);
  else log("⚠️ 这台设备上 127.0.0.2 连不通，界面改走 127.0.0.1（应用启动时探测，见 Env.checkHost）");
  // 浏览器直接开这个地址只拿得到静态页，/api 按来源校验一律 403；界面要从应用里开（0.6.9 审计 195-G.6）
  log(`claude-apk 网关 v3 已启动  http://127.0.0.1:${CFG.port}（界面请从 cccodroid 应用里打开）`);
  log(`  运行时 ${CFG.runtime}`);
  log(`  工作区 ${CFG.workspace}`);
  log(`  前端   ${PATHS.web}  存在=${fs.existsSync(PATHS.web)}`);
  log(`  密钥   ${API_KEY ? "已配置" : "缺失"}`);
  log(`  模型   ${SETTINGS.model}   权限 ${SETTINGS.permissionMode}`);
  if (!fs.existsSync(PATHS.claude)) log(`  ⚠️ 未找到 claude: ${PATHS.claude}`);
  if (!fs.existsSync(PATHS.loader)) log(`  ⚠️ 未找到 glibc loader: ${PATHS.loader}`);
  if (process.env.CCAPP_EXEC === "loader") {
    // 经加载器（targetSdk 36）：APK 里的 ld.so 必须和工具包里的 libc 同版本，不同就是 APK 先升了、工具包还没跟上
    let same = false;
    try { same = fs.readFileSync(PATHS.loader).equals(fs.readFileSync(path.join(PATHS.glibcLib, "ld-linux-aarch64.so.1"))); } catch { /* 退出或探测时尽力而为 */ }
    log(`  执行方式 经加载器 · ld.so ${same ? "与工具包一致" : "⚠️ 与工具包里的不一致，claude 可能起不来：更新工具包"}`);
  }
  log(`  历史会话 ${listSessions(500).length} 个`);
  try { reapOrphans(); } catch (e) { log("孤儿进程清理失败: " + e.message); }
  // 上次被结束时留下的隐藏临时文件（原子写换名前、导入没导完、上传没传完）：清掉一小时前的（FIND-016）
  try { const n = sweepTemps([CFG.home, UPLOAD_DIR]); if (n) log(`清掉 ${n} 个上次留下的临时文件`); } catch (e) { log("临时文件清理失败: " + e.message); }
  try { expireTrash(); } catch (e) { log("回收站清理失败: " + e.message); }
  // 只在启动时清一次的话，长期不重启的应用里过期回收站永远不清（195-A.9）；每天一次，unref 不拦着退出
  setInterval(guarded("回收站清理", expireTrash), 24 * 3600e3).unref();
  try { customRefresh(); } catch (e) { log("自定义组件入口重写失败: " + e.message); }
  try { cleanOrphans(); } catch (e) { log("旧工具包残留清理失败: " + e.message); }
  try { startWorkIsland(); } catch (e) { log("工作岛启动失败: " + e.message); }
  migrateHookPause().catch((e) => log("转换 hooks 暂停失败: " + e.message));
  ensureSessionRetention().catch((e) => log("补会话保留期失败: " + e.message));
  try { startAutoClean(); } catch (e) { log("存储自动清理启动失败: " + e.message); }
  // 托管桥（OpenAI 兼容端点）是应用的子进程：应用升级/被系统清掉时桥跟着没了，以前要等下一句消息才冷启动。
  // 启动后台预热一次，不阻塞网关；尊重停用状态，只恢复上个进程周期留下的故障锁。
  setTimeout(() => {
    warmManagedBridge().then((ok) => { if (ok) log("托管桥已预热"); }).catch(() => { /* 预热失败时按需重试 */ });
  }, 3000).unref();

  // 启动后校验一次模型名：不在清单里就落到默认。
  // 只对【第三方厂商】做 —— 它们对未知模型名可能静默回落，留着会让人以为切成功了；
  // 原生厂商（claude 自己认识模型）与没有清单的厂商一律跳过，别替它改配置。
  setTimeout(async () => {
    try {
      if (PROVIDER.nativeModels) return;
      // 清单要拉几秒：这期间用户切了厂商或选了别的型号，结果就作废（不能拿 A 家清单改 B 家的型号，审查 B27）
      const P0 = PROVIDER, m0 = SETTINGS.model;
      const r = await fetchModels(true, P0, { withSource: true });
      if (PROVIDER !== P0 || PROVIDER.id !== P0.id || SETTINGS.model !== m0) return;
      // 网络失败 / 静态兜底清单不能当成上游事实，更不能据此改写并保存用户选过的模型。
      if (r.source !== "remote" && r.source !== "inline" && r.source !== "local") {
        log(`模型校验跳过：[${P0.id}] 本次没拿到真实清单（来源 ${r.source}），保持用户设置不变`);
        return;
      }
      const ms = r.list;
      if (!ms.length || !SETTINGS.model) return;
      if (!ms.some((m) => m.id === SETTINGS.model)) {
        const old = SETTINGS.model;
        if (!updateSettings({ model: ms[0].id, effort: normEffort(ms[0], SETTINGS.effort) })) return;
        log(`⚠️ 模型 "${old}" 不在 [${PROVIDER.id}] 清单里，已改回 ${SETTINGS.model}`);
      }
    } catch (e) { log(`模型校验失败: ${e.message}`); }
  }, 2500);

  // 工作岛的收起放最后：它要同步调 am（最多 3 秒），App 等 5 秒就强杀，先把 claude 和终端收了
  // 正在跑的 claude 一并带走（整个进程组）：以前只收终端，claude 成了孤儿继续写文件、继续计费（0.6.9 审计 P1-3）。
  // 中断记录（run mark）是随时落盘的，重启后照常给「继续」卡
  const shutdown = (sig) => {
    // listen 之前的重复实例没有任何自己的运行/终端可清理；共享文件和 WorkIsland 都属于仍活着的实例。
    if (!isGatewayReady()) { process.exit(0); return; }
    for (const r of RUNS.values()) if (r.child && !r.ended) { try { killTree(r.child); } catch { /* 退出或探测时尽力而为 */ } }
    if (sig === "SIGTERM") for (const t of TERMS.values()) if (t.alive) { try { killTree(t.child); } catch { /* 退出或探测时尽力而为 */ } }
    try { bridgeProc?.kill(); } catch { /* 退出或探测时尽力而为 */ }
    runShutdown();
    try { stopWorkIslandSync(); } catch { /* 退出或探测时尽力而为 */ }
    process.exit(0);
  };
  return shutdown;
}
