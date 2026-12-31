  // ── 底栏这一轮的用量：跑着时实时（用时 · 已输出 token，token 由网关每秒最多推一次），结束定格成
  // 「用时 · ↓token · 金额」；每个会话记住最后一轮，切走再回来还在（以前跑着时挂的是上一轮的数，切会话就没了）
  const STAT_KEY = "cc.turnStat";
  let statLast = {}, statIv = 0, statRun = null;
  let cmpGen = 0;   // 第几次压缩：「正在压缩」和「已压缩」共用一行的键
  try { statLast = JSON.parse(localStorage.getItem(STAT_KEY) || "{}") || {}; } catch {}
  function statPaint() {
    const rv = runViews.get(statRun);
    if (!rv) return statStop();
    statEl.textContent = [fmtDur(Date.now() - (rv.startedAt || Date.now())), rv.out ? "↓" + fmtTok(rv.out) + " tok" : ""].filter(Boolean).join(" · ");
  }
  /** 一轮结束时定格的那串；什么都没有（启动失败、起进程前就停了）返回空，别拿它顶掉上一轮的数 */
  function statBits(ev, out) {
    const bits = [];
    if (ev.durationMs) bits.push(fmtDur(ev.durationMs, true));
    out = ev.usage?.output_tokens || out;
    if (out) bits.push("↓" + fmtTok(out) + " tok");
    if (ev.costUsd) bits.push("$" + ev.costUsd.toFixed(4));
    return bits.join(" · ");
  }
  function statLive(runId) { statStop(); statRun = runId; if (!document.hidden) statIv = setInterval(statPaint, 1000); statPaint(); }
  function statStop() { clearInterval(statIv); statIv = 0; statRun = null; }
  document.addEventListener("visibilitychange", () => {
    if (!statRun) return;
    if (document.hidden) { clearInterval(statIv); statIv = 0; }
    else { if (!statIv) statIv = setInterval(statPaint, 1000); statPaint(); }
  });
  function statSave(sid, text) {
    if (!sid) return;
    delete statLast[sid];
    statLast[sid] = text;
    const ks = Object.keys(statLast);
    for (const k of ks.slice(0, Math.max(0, ks.length - 50))) delete statLast[k];   // 只留最近 50 个会话
    try { localStorage.setItem(STAT_KEY, JSON.stringify(statLast)); } catch {}
  }

  // ── 上下文用量 ────────────────────────────────────────────────────
  function fmtTok(n) {
    n = Number(n) || 0;
    if (n < 1000) return String(n);
    // k 和 M 都按 1000 进：以前 M 按 1048576，999999 显示 1000k、1000000 反倒显示 0.95M（审查 v0.5.3 F5）
    if (n < 999500) return (n / 1000).toFixed(n < 9950 ? 1 : 0) + "k";
    return (n / 1e6).toFixed(2) + "M";
  }
  /** 刻度以【自动压缩窗口】为准；没设才退回模型窗口。设得比窗口还大时 claude 按窗口压，刻度也按窗口（#67） */
  /** 事件流送来的上下文用量（usage / 压缩 / 一轮收尾 / /context）：记下时间，在途的历史请求回来不许盖回旧值（#89）。
   *  记的是「到达时刻」不是产生时刻：重放的是连上那一刻的快照，可能比随后发出的历史请求读到的旧一点，
   *  但那之后新来的 usage 会排在 sync 后面补到，最终收敛到最新值，只差一瞬。
   *  重放期间先攒着，到 sync 只落最后一个，不把旧轮次的数一个个闪一遍（#88） */
  let replayCtx = null, replayEnded = false;
  function liveCtx(used, total) {
    if (busReplay) { replayCtx = [used, total]; return; }
    view.ctxAt = Date.now();
    updateCtx(used, total);
  }
  /** 主动切会话 / 整轮重连前对称清掉未完成的重放态，不触发滚底和权限重绘（避免 .replaying 遮罩或 guard2 残留） */
  function resetReplayState() {
    clearTimeout(endReplay.guard); clearTimeout(endReplay.guard2);
    REPLAY_FLUSH.clear();
    replayCtx = null;
    replayEnded = false;
    busReplay = false;
    if (typeof busCatchup === "boolean") busCatchup = false;
    liveEl.classList.remove("replaying");
  }
  /** 续不上的重连：网关接着整轮重放。重放的是已经说过的过程（旧错误、已处理的确认卡、半截正文）：
   *  实时区先遮着，到 sync 一次揭开（#88）。sync 迟迟不来：2.5 秒先揭开（重放特别长时边放边看，同以前）；
   *  15 秒还没来（连接断在重放中途、再没续上）就按到头收尾，别让用量一直攒着不上屏、新回复不吐字 */
  function beginReplay(opts) {
    const mask = !opts || opts.mask !== false;
    if (typeof busCatchup === "boolean") busCatchup = !mask && !!(opts && opts.smooth);
    if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; } // 不让旧轮次排的工具跟底挡住新一轮重放的跟底
    busReplay = true;
    // 新一轮重放开始：上一代没等到 sync 的用量缓冲作废。留着的话下一次 sync 会把旧值当成
    // 「刚更新的实时用量」写进视图，还把随后正确的历史用量挡在外面（0.6.9 #191-3）
    replayCtx = null;
    replayEnded = false;
    clearTimeout(endReplay.guard); clearTimeout(endReplay.guard2);
    if (mask) {
      liveEl.classList.add("replaying");
      endReplay.guard = setTimeout(() => liveEl.classList.remove("replaying"), 2500);
    } else {
      liveEl.classList.remove("replaying");
    }
    endReplay.guard2 = setTimeout(() => { if (busReplay) endReplay(); }, 15000);
  }
  /** 整轮重放到头（sync）：攒着的正文一次画完、用量落定、遮着的实时区揭开，最后统一定位一次 */
  function endReplay() {
    clearTimeout(endReplay.guard); clearTimeout(endReplay.guard2);
    // 攒着的正文还在重放状态下补画：每块 paint 里的 scrollDown 合成一次 rAF，不是每块一次同步测量（#179：
    // 先关重放再补画，80 块就是 81 次「写 DOM → 读 scrollHeight」）。flushNow 不会再往集合里加
    for (const f of REPLAY_FLUSH) f();
    REPLAY_FLUSH.clear();
    busReplay = false;
    if (typeof busCatchup === "boolean") busCatchup = false;
    if (replayCtx) { const [u, tot] = replayCtx; replayCtx = null; liveCtx(u, tot); }
    liveEl.classList.remove("replaying");
    syncLivePerms();
    if (typeof replayEnded === "boolean" && replayEnded) {
      replayEnded = false;
      if (typeof loadSessions === "function") loadSessions();
    }
    // 补画排下的那次 rAF 不要了：下面这次同步定位就到底
    if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
    scrollDown();
  }
  function updateCtx(used, total) {
    if (used != null) state.ctxUsed = used;
    if (total) state.ctxTotal = total;
    const line = state.compactAt && state.ctxTotal ? Math.min(state.compactAt, state.ctxTotal) : state.compactAt || 0;
    const scale = line > 0 ? line : (state.ctxTotal || 0);
    if (!scale) {
      // 第三方接口不报窗口、也没设压缩线：没刻度就只报已用量，不画进度（以前整条藏掉，用量也看不到）
      // 新对话清零时收起，别残留上个会话的数
      if (!state.ctxUsed) {
        $("ctxctx").textContent = ""; ctxFill.style.width = "0%"; ctxBar.style.setProperty("--p", "0%");
        if (!ctxBar.classList.contains("has-q")) ctxBar.classList.add("hidden");   // 额度速览还挂在这条上就留着
        saveUiState(); return;
      }
      ctxBar.classList.remove("hidden", "warn", "danger");
      ctxFill.style.width = "0%";
      ctxBar.style.setProperty("--p", "0%");
      $("ctxctx").textContent = t("上下文 {used} · 容量未知", { used: fmtTok(state.ctxUsed) });
      saveUiState();
      return;
    }
    const pct = Math.min(100, Math.round((state.ctxUsed / scale) * 100));
    ctxBar.classList.remove("hidden", "warn", "danger");
    if (pct >= 100) ctxBar.classList.add("danger");
    else if (pct >= 85) ctxBar.classList.add("warn");
    ctxFill.style.width = pct + "%";
    ctxBar.style.setProperty("--p", pct + "%");   // 快满时字按这条分界线分两色（style.css #ctxbar.warn #ctxtxt）
    $("ctxctx").textContent = line > 0
      ? t("上下文 {used} / 压缩线 {line} · {pct}%", { used: fmtTok(state.ctxUsed), line: fmtTok(line), pct })
      : t("上下文 {used} / {total} · {pct}%", { used: fmtTok(state.ctxUsed), total: fmtTok(state.ctxTotal), pct });
    saveUiState();
  }
  /** 从 /context 的输出里抠出真实占用（形如 "**Tokens:** 17.9k / 200k (9%)"） */
  function parseContextText(t) {
    const num = (v, u) => {
      let n = parseFloat(v);
      const s = (u || "").toLowerCase();
      if (s === "k") n *= 1000;
      if (s === "m") n *= 1e6;
      return Math.round(n);
    };
    let m = t.match(/\*{0,2}Tokens:?\*{0,2}\s*([\d.]+)\s*([km])?\s*\/\s*([\d.]+)\s*([km])?/i);
    if (m) return liveCtx(num(m[1], m[2]), num(m[3], m[4]));
    m = t.match(/\|\s*(?:Used|已用)\s*\|\s*([\d.]+)\s*([km])?\s*\|/i);
    if (m) {
      const used = num(m[1], m[2]);
      const tot = t.match(/\|\s*(?:Total|总计)\s*\|\s*([\d.]+)\s*([km])?\s*\|/i);
      return liveCtx(used, tot ? num(tot[1], tot[2]) : state.ctxTotal);
    }
  }

  // ── 会话切换 / 历史翻页 ────────────────────────────────────────────
  /** 历史首屏加载占位：大会话慢的时候不再整块空白像「会话空了」（0.6.9 审计 195-Q.9） */
  function histLoading() {
    const el = document.createElement("div");
    el.className = "tiny hist-loading";
    el.textContent = t("正在读取会话…");
    histEl.appendChild(el);
  }
  function histLoadFailed(msg) {
    histEl.querySelector(".hist-loading")?.remove();
    const el = document.createElement("div");
    el.className = "tiny err hist-err";
    el.textContent = t("读取历史失败：{msg} ", { msg });
    const b = document.createElement("button");
    b.className = "btn ghost sm"; b.dataset.histRetry = "1"; b.textContent = t("重试");
    el.appendChild(b);
    histEl.appendChild(el);
  }
  function resetView(sessionId, keepPendingModel = false, sessionProject) {
    const prevSid = view.sessionId;
    view.sessionId = sessionId || null;
    // 换了会话：上一个会话的上下文用量不能挂在这个会话名下，先归零，等历史 / 事件流报这个会话自己的（#89）
    view.ctxAt = 0;
    if (view.sessionId !== prevSid) { view.sessionProject = null; replayCtx = null; view.cwd = null; updateCtx(0, state.ctxTotal); }
    if (arguments.length > 2) view.sessionProject = sessionProject || null;
    // 同一个未发送的新会话重连：hello 不能冲掉刚选的接口；显式打开 / 新建仍清空。
    if (view.sessionId || !keepPendingModel) state.pendingModel = null;
    refreshSessModel();                      // 模型标签换成这个会话自己的（打开、启动、重连都经过这里）
    view.gen++;
    WROTE.clear();                           // 写过的文件只认本会话的
    // 已答完的确认卡随旧视图一起放掉：只有还在文档里的卡才拿来挡重放，留着只会越攒越多（#95 01-007）；没答的留着，那一轮可能还在等
    for (const [id, it] of PERMS) if (it.done) PERMS.delete(id);
    view.cursor = null;
    view.next = null;
    view.loading = false;
    view.runIds = new Set();
    view.cids = new Set();
    view.cidRuns = new Map();
    view.lastRunId = null;
    view.projectId = null;
    view.pendingMerge = null;
    view.title = "";
    paintTitle();
    view.goal = null;
    view.histOk = false;
    view.liveAt = 0;
    const hid = stripHidden()[view.sessionId] || {};
    view.goalHide = hid.g || 0;
    view.tasks = null;
    view.tasksHide = hid.t || "";
    renderRunStrip();
    // 新会话的首屏留着：点「新对话」时已经画过一次，重连回来（hello）又会走到这里——清掉重画就是空一帧再整块冒出来，
    // 关了动效时看着就是一闪。还是新会话、首屏也还在，就把那块原样接回去（showWelcome 认它）
    const wel = !view.sessionId && histEl.childElementCount === 1 ? histEl.querySelector(":scope > .msg.welcome") : null;
    welKeep = wel || null;
    dropCards(histEl); dropCards(liveEl);
    histEl.innerHTML = "";
    // typeof 守卫：bridge-config-ui 的测试单独切 resetView 出来跑，那里没有 histLoading
    if (view.sessionId && typeof histLoading === "function") histLoading();
    liveEl.innerHTML = "";
    if (view.sessionId !== prevSid) view.firstSend = null;   // 换会话了：上一页的「首条已发出」不跟过来（0.6.9 审计 196-聊天.7）
    for (const rv of runViews.values()) { rv.timer?.stop(); rv.av?.remove(); }   // av.remove 连阶段提示的每秒定时器一起停（审查 #49 P3-7）
    runViews.clear();
    TOOL_CARDS.clear();
    clearToolResults();
    agReset();
    olderEl.classList.add("hidden");
    syncWindow();
    statStop();
    statEl.textContent = statLast[view.sessionId] || "";   // 正在跑的话，补发的 run_start 会接着转成实时
    pickViewRun();                     // 换了会话：「本会话在不在跑」要重新算
    renderRunStrip(); renderPermBar(); // 后台任务条、权限条也按新算出来的这一轮重画：网关不可达时 hello 迟迟不来，不能一直挂着上一个会话的（#178-2）
    renderQueue();                     // 排队条也换成这个会话的：不然看着是 A 的，点清除却删 B 的（审查 #51 第2项）
    paintProjChip();
    syncInterject();
    saveUiState();
  }

  /** 按会话号去打开、那个会话却不在了：在回收站的给「恢复」，彻底没了的说清楚——不再悄悄变成空白新对话（#173）。
   *  任务运行记录、完成提示、原生通知、用量榜、档号、书签、项目详情都走 openSession，在这里统一兜住 */
  function goneNotice(id, trashed) {
    if (!trashed) return toast(t("这个会话已经不在了（删掉了或清过数据）"), true);
    toastAct(t("这个会话在回收站里"), t("恢复"), () => restoreAndOpen(id));
  }
  async function restoreAndOpen(id) {
    const r = await post("/api/trash/restore", { ids: [id] }).catch((e) => ({ failed: [{ error: e.message }] }));
    if (r && r.failed && r.failed.length) return toast(t("恢复失败：{msg}", { msg: restoreFailMsg(r.failed[0].error) }), true);
    toast(t("已恢复")); loadSessions(); lineageDirty();
    openSession(id);
  }
  /** 启动时把网关记着的「最近真正跑过的会话」接回来（boot 的 /api/status 与首个 hello 都带 lastSessionId）。
   *  用户在启动窗口里已经自己点过「新对话」/ 打开过会话（view.userNav），或者已经发出消息，就不接：
   *  否则刚点开的空白新对话会被换回上一条，草稿也被搬走（FIND-003）。 */
  function adoptLastSession(sid) {
    if (!sid || view.sessionId || view.projectId || view.userNav || view.runIds.size || view.cids.size || view.lastRunId) return false;
    draftSwap(view.sessionId, sid);
    view.sessionId = sid;
    saveUiState();
    return true;
  }
  /** 打开某个会话（null = 新会话）。重连事件流：网关会把正在跑的那一轮从头重放过来。
   *  anchor：落在某一章开头（脉络里点站 / 章标题；压缩消息的 uuid，第一章是 "start"）
   *  opts.keepPage：不收起整页（网关那边删了正开着的会话，人可能正在项目页里） */
  function openSession(id, jumpQ, anchor, opts = {}) {
    const project = Object.prototype.hasOwnProperty.call(opts, "project") ? opts.project || null
      : id === view.sessionId ? view.sessionProject : null;
    const sameRef = (id || null) === view.sessionId && project === view.sessionProject;
    view.userOpen = id || null;   // 用户点开的（不是启动时按记着的会话号接回的）：打不开要说一声
    view.userNav = true;          // 启动窗口里用户自己开了会话：boot 的「接回上次会话」不再执行（FIND-003）
    if (id !== view.sessionId) saveLastRead();   // 切走前记下读到哪（在底部就作废）
    if (!sameRef) {
      if ((id || null) !== view.sessionId) draftSwap(view.sessionId, id);   // 输入框、附件栏换成这个会话自己的
      OV.closeAll();                   // 型号面板、回退确认这类浮层是上一个会话的：开着就会把选择写进新会话（#174-2）
    }
    if (!opts.keepPage) closePage();
    view.pendNav = null;      // 用户明确打开某一页：上一次在途的锚点 / 续读意图不再适用
    resetView(id, false, project);
    if (!id) showWelcome();   // 新会话当场画首屏，不等重连回来——中间空着那一下就是闪
    view.jumpQ = id && jumpQ ? jumpQ : "";   // 从搜索结果点进来：历史加载完后跳到命中的那条
    view.jumpPages = 0;
    view.anchor = id && anchor ? anchor : "";
    view.resume = null;
    renderSessions();
    connectBus(false);
  }

  // 用户点会话标题（侧栏 / 对话列表 / 项目）：点的就是眼前这个、又不是跳搜索命中，就只收起整页和侧栏，现场原样（#37）。
  // 正看着中间某一段（窗口式）、或者还在读，也一样留着——要回最新有右下角那个按钮；以前这两种会重开（#52 复测 #37）
  function goSession(id, jumpQ, project = "") {
    const nextProject = project || (id === view.sessionId ? view.sessionProject : "") || null;
    const sameRef = id === view.sessionId && nextProject === view.sessionProject;
    // 首屏历史没读成功（断网）、也不在读时再点同一个会话要重读，不能当「现场原样」（审查 #48 S08-01）
    if (id && sameRef && !jumpQ && (view.histOk || view.loading)) { closePage(); closeDrawer(); return; }
    // 切回别的会话：上次离开时不在底部，就落回那时视口顶部那一段
    closeDrawer(); openSession(id, jumpQ, id && !jumpQ && !sameRef ? lastReadOf(id, nextProject) : null, { project: nextProject });
  }

  /** 眼前就是一张空白、还没发过东西的新对话（不在项目里、这页没起过一轮、也没有在途的发送） */
  function blankNew() {
    return !view.sessionId && !view.projectId && !view.runIds.size && !view.cids.size && !view.lastRunId
      && !histEl.querySelector(".msg:not(.welcome)") && !liveEl.querySelector(".msg");
  }
  function newConversation(note) {
    view.userNav = true;   // 空白新对话上点「新对话」也要记：启动窗口里正等着接回上次会话（FIND-003）
    // 已经在空白新对话上又点「新对话」（侧栏 / 顶栏 ＋）：现场不动，只收起整页、聚焦输入框。
    // 以前每点一次都重置视图、重连事件流，顶栏在「新会话」「已连接」之间来回闪（#40）。带 note 的（/clear 等）照旧重开
    if (!note && blankNew()) { closePage(); inputEl.focus(); return false; }
    openSession(null);
    updateCtx(0, state.ctxTotal);
    setStatus(note || t("新会话"), "ok");
    inputEl.focus();
    return true;
  }

  function liveExclude() {
    const r = srv.run;
    return r && view.sessionId && r.sessionId === view.sessionId ? r.startedAt : 0;
  }

  // ── 窗口式历史（跳到某一章时）：#hist 只是会话里连续的一段，view.cursor 是上沿、view.next 是下沿（null = 一直到最新）。
  //    没到最新时 #live 藏起来，往下滚按页续读；每页记着自己的字节范围（data-from / data-to），
  //    超过 MAX_PAGES 页就从另一头整页摘掉，滚回去再按范围原样重读——长会话来回翻，DOM 始终只有这么几页
  const MAX_PAGES = 8;
  function syncWindow() {
    const w = view.next != null;
    liveEl.classList.toggle("hidden", w);
    chatEl.classList.toggle("windowed", w);
  }
  // 往后读时不重复给的部分：正在跑的那一轮，加上本次打开后在 #live 里已经画出来的各轮
  function windowExclude() {
    let ex = liveExclude();
    for (const rv of runViews.values()) if (rv.startedAt && (!ex || rv.startedAt < ex)) ex = rv.startedAt;
    return ex;
  }
  const histPages = () => histEl.querySelectorAll(":scope > .page");
  function trimPages(side) {
    let ps = histPages();
    while (ps.length > MAX_PAGES) {
      if (side === "top") {
        const p = ps[0], h0 = chatEl.scrollHeight;
        dropCards(p); p.remove();
        chatEl.scrollTop -= h0 - chatEl.scrollHeight;
        view.cursor = Number(p.dataset.to);
        olderEl.classList.remove("hidden");
      } else {
        const p = ps[ps.length - 1];
        dropCards(p); p.remove();
        view.next = Number(p.dataset.from);
        syncWindow();
      }
      ps = histPages();
    }
  }

  async function loadNewer() {
    const id = view.sessionId, after = view.next;
    if (!id || view.loading || after == null) return;
    view.loading = true;
    const gen = view.gen;
    const q = new URLSearchParams({ limit: "60", after: String(after) });
    if (view.sessionProject) q.set("project", view.sessionProject);
    const ex = windowExclude();
    if (ex) q.set("exclude", String(ex));
    let r;
    try { r = await api(`/api/session/${encodeURIComponent(id)}?${q}`); }
    catch (e) { if (gen === view.gen) { view.loading = false; toast(t("读取历史失败：{msg}", { msg: e.message }), true); } return; }
    if (gen !== view.gen) return;
    view.loading = false;
    const page = renderItems(r.items || [], { hasAgents: !!r.hasAgents });
    page.dataset.from = after; page.dataset.to = r.next;
    histEl.appendChild(page);
    view.next = r.next < r.size ? r.next : null;
    trimPages("top");
    syncWindow();
  }

  async function loadOlder(initial) {
    const id = view.sessionId;
    if (!id || view.loading) return;
    if (!initial && !view.cursor) return;
    view.loading = true;
    const gen = view.gen;
    olderEl.textContent = t("加载中…");
    const q = new URLSearchParams({ limit: initial ? "40" : "60" });
    if (view.sessionProject) q.set("project", view.sessionProject);
    const anchor = initial ? view.anchor : "", resume = initial ? view.resume : null, before = view.cursor;
    if (initial) { view.anchor = ""; view.resume = null; }
    // 锚点 / 续读的意图记在视图外面：请求在途时整轮重连会 resetView，清掉的这些得能再发一遍，
    // 不然目标章节无声丢、退回最新页（0.6.9 #191-2）
    if (initial && (anchor || resume != null)) view.pendNav = { sid: id, anchor: anchor || "", resume };
    const fwd = !!anchor || resume != null;
    // 锚点：章节是压缩消息 uuid（字符串）；书签 / 上次读到是 { uuid, off, para, quiet }
    const aObj = anchor && typeof anchor === "object" ? anchor : null;
    if (anchor) { q.set("anchor", aObj ? aObj.uuid : anchor); if (aObj && aObj.off > 0) q.set("off", String(aObj.off)); }
    if (initial) loadMarks();
    // 重连续不上（resume=false）时接着原来那一段读：以前 initial 分支吃掉了 after，读回的是最新一页（审查 #48 S08-02 / #49 P2-5）
    // 首屏要目标进度和任务清单：resetView 刚把它们清掉，重连续读那一页不带的话进度条和清单就没了（#178-1）
    if (resume != null) { q.set("after", String(resume)); q.set("meta", "1"); }
    else if (!initial) q.set("before", String(before));
    const sent = Date.now();
    const ex = fwd ? windowExclude() : liveExclude();
    if (ex) q.set("exclude", String(ex));
    let r;
    try {
      r = await api(`/api/session/${encodeURIComponent(id)}?${q}`);
    } catch (e) {
      if (gen !== view.gen) return;
      view.loading = false;
      olderEl.textContent = t("加载更早的消息");
      // 只有「会话在、那个位置没了」才退回最新；会话本身不在了走下面（以前先误报「没找到这一章」再重试一遍，#173-6）
      if (anchor && e.status === 404 && (!e.body || e.body.error === "anchor not found")) {
        view.pendNav = null;     // 位置确实没了：别再在重连时重试
        // 那一章 / 书签的位置找不到了（记录被改写过、回退截掉了）：退回最新；「上次读到」找不到就悄悄打开到最新
        if (!aObj || !aObj.quiet) toast(aObj ? t("没找到书签的位置，已打开到最新") : t("没找到这一章的位置，已打开到最新"), true);
        return loadOlder(true);
      }
      if (e.status === 404 && initial) {
        // 记着的会话已经不在了（删掉了 / 清过数据）：当新会话处理，回到欢迎页，别挂一条让人摸不着头脑的提示
        view.pendNav = null;
        histEl.querySelector(".hist-loading")?.remove();
        if (typeof draftFallbackNew === "function") draftFallbackNew(id);
        else if (typeof draftSwap === "function") draftSwap(id, null);
        view.sessionId = null;
        view.sessionProject = null;
        view.title = ""; paintTitle(); renderSessions();   // 标题、侧栏高亮也别还挂着那个会话（审查 #48 S08-04）
        // 会话已经没了：上下文用量、钉住的型号跟着清零，别带进新对话还跨重启保存（0.6.9 审计 196-本地状态.1）
        updateCtx(0, state.ctxTotal);
        state.pendingModel = null;
        refreshSessModel();
        saveUiState();
        // 中断记录指着的会话没了：那张「继续」卡在这里点下去会在空会话里续，上下文全丢——收掉，回欢迎页（#173-5）
        $("intr-card")?.remove();
        if (!liveEl.childElementCount) showWelcome();
        if (view.userOpen === id) goneNotice(id, !!(e.body && e.body.trashed));
        view.userOpen = null;
      } else if (initial) histLoadFailed(e.message);
      else toast(t("读取历史失败：{msg}", { msg: e.message }), true);
      return;
    }
    if (gen !== view.gen) return;
    view.loading = false;
    if (initial) { view.histOk = true; view.pendNav = null; }
    view.cursor = r.cursor;
    if (initial) view.next = fwd && r.next < r.size ? r.next : null;
    view.title = r.title || "";
    if (r.project && r.project !== view.sessionProject) { view.sessionProject = r.project; saveUiState(); refreshSessModel(); }
    if (r.cwd) view.cwd = r.cwd;   // 旧会话不在最近 150 条里时，项目 chip 靠它认（0.6.9 审计 196-显示.3）
    // 请求在途时事件流已经送来更新的目标 / 清单：历史里的是旧快照，不许盖回去（审查 #50 S2-07）
    const fresh = view.liveAt < sent;
    if (initial && fresh && "goal" in r) { view.goal = r.goal || null; renderRunStrip(); }
    if (initial && fresh && "tasks" in r) { view.tasks = r.tasks || null; renderRunStrip(); }
    const page = renderItems(r.items || [], { hasAgents: !!r.hasAgents });
    page.dataset.from = r.cursor;
    page.dataset.to = fwd ? r.next : initial ? r.size : before;
    olderEl.textContent = t("加载更早的消息");
    olderEl.classList.toggle("hidden", !r.cursor);
    if (initial) {
      histEl.innerHTML = "";
      histEl.appendChild(page);
      syncWindow();
      // 请求在途时事件流已经报过更新的用量（含压缩后变小的）：历史里的是旧快照，不许盖回去（#89）
      if (r.contextTokens != null && (view.ctxAt || 0) < sent) updateCtx(r.contextTokens, state.ctxTotal);
      paintTitle();
      calmStatus(t("就绪"));
      if (anchor) return landOnChapter(page, gen, aObj);
      if (fwd) { stick = false; chatEl.scrollTop = 0; }   // 重连时接着原来那一段
      // 长会话不对整棵 #hist 跑 transform+opacity 动画：超过安卓 WebView 合成层纹理上限易触发白屏瓦片（known-issues #9）
      else { scrollDown(true); if (!seenSessions.has(id) && histEl.scrollHeight <= (window.innerHeight || 900) * 4) MO.play(histEl, "mo-in-rise", 1400); }
      seenSessions.add(id);
    } else {
      const h0 = chatEl.scrollHeight, t0 = chatEl.scrollTop;
      histEl.insertBefore(page, histEl.firstChild);
      chatEl.scrollTop = t0 + (chatEl.scrollHeight - h0);   // 往上补内容，视线别跳
      trimPages("bottom");
    }
    if (view.jumpQ) jumpToHit();
  }
  // 落在某一章：先往上补一页（分隔线上面要有东西可看），再把分隔线放到视口上三分之一处、闪一下
  async function landOnChapter(page, gen, aObj) {
    stick = false;
    if (view.cursor) await loadOlder(false);
    if (gen !== view.gen) return;
    if (aObj) { landOnMark(page, aObj); progTop = chatEl.scrollTop; return; }
    const sep = page.querySelector(".ch-sep");
    const y = sep ? sep.getBoundingClientRect().top - chatEl.getBoundingClientRect().top + chatEl.scrollTop : 0;
    chatEl.scrollTop = Math.max(0, y - chatEl.clientHeight / 3);
    progTop = chatEl.scrollTop;
    if (!sep) return;
    // 动效开着：章名轻轻一顶、蓝线从左扫到右；关着照旧底色闪一下
    if (MO.on()) { if (!sep.querySelector(".mo-sweep")) sep.insertAdjacentHTML("beforeend", '<i class="mo-sweep"></i>'); MO.play(sep, "mo-hit", 2200); }
    else { sep.classList.add("hit-flash"); setTimeout(() => sep.classList.remove("hit-flash"), 2400); }
  }
  /** 回到最新：窗口没到最新时整个重开（#live 本来就在，重开会按正常方式从尾巴取） */
  function backToLatest() {
    if (view.next == null) return false;
    openSession(view.sessionId);
    return true;
  }

  // 在已渲染的消息里从新往旧找搜索词；没找到就继续往前翻，最多翻 30 页
  function jumpToHit() {
    const q = view.jumpQ.toLowerCase(), norm = (x) => x.replace(/\s+/g, " ").toLowerCase();
    const bubbles = [...histEl.querySelectorAll(".msg .bubble")].reverse();
    const hit = bubbles.find((b) => norm(b.textContent).includes(q));
    if (!hit) {
      if (view.cursor && view.jumpPages++ < 30) { setTimeout(() => loadOlder(false)); return; }
      view.jumpQ = "";
      toast(t("没在加载的消息里找到「{q}」", { q }), true);
      return;
    }
    view.jumpQ = "";
    const tw = document.createTreeWalker(hit, NodeFilter.SHOW_TEXT), nodes = [];
    for (let n; (n = tw.nextNode());) if (n.nodeValue.toLowerCase().includes(q)) nodes.push(n);
    for (const n of nodes) {
      const i = n.nodeValue.toLowerCase().indexOf(q);
      const m = document.createElement("mark");
      m.className = "jump-hit";
      const r = n.splitText(i); r.splitText(q.length);
      r.parentNode.replaceChild(m, r); m.appendChild(r);
    }
    const msg = hit.closest(".msg");
    msg.classList.add("hit-flash");
    setTimeout(() => msg.classList.remove("hit-flash"), 2400);
    (hit.querySelector("mark.jump-hit") || msg).scrollIntoView({ block: "center" });
  }
  olderEl.addEventListener("click", () => loadOlder(false));
  histEl.addEventListener("click", (e) => {
    if (!e.target.closest("[data-hist-retry]")) return;
    histEl.querySelector(".hist-err")?.remove();
    histLoading();
    loadOlder(true);
  });
  chatScrollHooks.push(() => {
    if (chatEl.scrollTop < 240 && view.cursor && !view.loading && histEl.childElementCount) loadOlder(false);
    else if (view.next != null && !view.loading && chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 240) loadNewer();
  });

  // ── 新会话首屏（照网页版的布局）：问候语居中，输入框紧跟在下面，示例和使用提示在输入框下方；
  //    输入框下面那行左边是项目、右边是型号与权限。发出第一条（或会话里出现任何别的东西）就退回平常的布局。
  //    html.wel 只看 #hist / #live 的直接子节点，流式输出不会触发
  // 标识：三道套在一起的 c 加圆心一个点 = c-c-c-o，跟原生启动动画同形（Mark.java）。外圈只画 218°、落笔停在正下方，
  // 比里面两道短一截（定稿时示意页就是这个样子，用户要的正是这点不对称）。进场从外往里写一遍，最后点亮圆心
  const WL_MARK = '<svg class="wl-mark" viewBox="0 0 48 48" aria-hidden="true"><path pathLength="1" d="M38.8 9.2A21 21 0 1 0 21.54 44.86"/><path pathLength="1" d="M33.2 14.8A13 13 0 1 0 33.2 33.2"/><path pathLength="1" d="M27.5 20.5A5 5 0 1 0 27.5 27.5"/><circle cx="24" cy="24" r="2.4"/></svg>';
  // 问候语看此刻的处境说话：几点、星期几、电量；同一时段有几句，每次随手挑一句
  let wlBat = null;
  try { navigator.getBattery && navigator.getBattery().then((b) => { wlBat = b; }).catch(() => {}); } catch {}
  function greeting() {
    const d = new Date(), h = d.getHours(), wd = d.getDay(), pool = [];
    if (wlBat && !wlBat.charging && wlBat.level <= 0.2) pool.push(t("电量见底了，挑件快的先做"));
    else if (wlBat && wlBat.charging && (h >= 22 || h < 6)) pool.push(t("插着电呢，大活可以放心跑"));
    if (h >= 0 && h < 5) pool.push(t("夜深了，屏幕还亮着"), t("这个点还在折腾，必有好点子"));
    else if (h < 8) pool.push(t("起得真早，先做点轻松的"));
    else if (h < 11) pool.push(wd === 1 ? t("周一，从一件小事开始") : t("上午好，口袋里的工作台已就绪"), t("趁脑子清楚，啃块硬骨头？"));
    else if (h < 14) pool.push(t("午休也闲不住？"), t("吃过饭了吗？顺手做点什么"));
    else if (h < 18) pool.push(t("下午好，接着上回的思路？"), t("泡杯茶，慢慢来"));
    else if (h < 21) pool.push(wd === 5 ? t("周五傍晚，做点好玩的") : t("傍晚了，收个尾还是开新坑？"));
    else pool.push(t("晚上好，适合慢慢写点东西"), t("夜里安静，想到什么就说"));
    if ((wd === 0 || wd === 6) && h >= 8 && h < 22) pool.push(t("周末，做点自己想做的"));
    return pool[Math.floor(Math.random() * pool.length)];
  }
  var welKeep = null;   // var：resetView 在上面，别撞暂时性死区
  function showWelcome() {
    if (histEl.querySelector(":scope > .msg.welcome")) return;
    if (welKeep) {
      // 接回去的节点：重新插进文档时浏览器会把它的 CSS 动画（淡入、线稿描画）从头再播，挂 wl-kept 压住
      const w = welKeep; welKeep = null;
      w.classList.add("wl-kept");
      histEl.appendChild(w);
      fillSetupGuide(w.querySelector(".setup-guide"));
      paintWelBelow();
      return;
    }
    const b = mkMsg("bot", null, histEl);
    b.parentElement.classList.add("welcome");
    b.innerHTML = `<div class="wl-hero">${WL_MARK}<h1 class="wl-greet">${esc(greeting())}</h1></div><div class="setup-guide hidden"></div>`;
    fillSetupGuide(b.querySelector(".setup-guide"));
    paintWelBelow();
    MO.play(b.parentElement, "mo-in-rise", 1400);
  }
  // 输入框下方：只留「使用提示」（进帮助页）；原先还有三条示例，用户嫌不好看，去掉了
  const wlBelow = document.createElement("div");
  wlBelow.id = "wl-below";
  $("composer").after(wlBelow);
  function paintWelBelow() {
    wlBelow.innerHTML = `<div class="wl-ex"><button class="wl-chip wl-tips" data-help><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.1-2.4 3.6M12 17v.01"/></svg>${esc(t("使用提示"))}</button></div>`;
  }
  wlBelow.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-help]"); if (b) openPage("help");
  });
  function welSync() {
    const w = histEl.childElementCount === 1 && !!histEl.querySelector(":scope > .msg.welcome") && !liveEl.childElementCount;
    // 发出第一条后问候语就退场：留着会变成一条顶着「Claude」名字的假回复（重新打开会话时本来也没有它）。
    // 首条画在 #live 不在 #hist：只看 #hist 的条数永远等不到（审查 11-05 #42）
    if (!w && (histEl.childElementCount > 1 || liveEl.childElementCount)) { const old = histEl.querySelector(":scope > .msg.welcome"); if (old) { old.remove(); return welSync(); } }
    if (document.documentElement.classList.contains("wel") === w) return;
    document.documentElement.classList.toggle("wel", w);
    syncPlaceholder(); paintProjChip(); welNarrow();
    // 首屏输入框两行高，autoGrow 量出来的高度写在行内；离开首屏要重量一次，不然发完第一条输入框还是两行高、发送键被挤偏
    autoGrow();
  }
  // 对话栏窄（开着右侧窗格、分屏）：首屏排得紧一点
  function welNarrow() { document.documentElement.classList.toggle("wel-narrow", colRect().width < 600); }
  addEventListener("resize", () => { welNarrow(); autoGrow(); });   // 转屏后宽度变了，行内高度也要重量
  new MutationObserver(welSync).observe(histEl, { childList: true });
  new MutationObserver(welSync).observe(liveEl, { childList: true });
  // 输入框里的一行提示：首屏问「有什么可以帮你」，会话里提示斜杠命令
  function syncPlaceholder() {
    inputEl.placeholder = document.documentElement.classList.contains("wel") ? t("有什么可以帮你？") : t("输入 / 调用技能和命令");
  }

  /** 接上模型没有（登录了，或填了 Key）；网关连不上返回 null */
  async function setupReady() {
    let s = null;
    try { s = await api("/api/status", { timeout: 10000 }); } catch { return null; }
    let ready = !!(s.keyMode === "key" || s.otherKey);
    if (s.keyMode === "login") {
      // 问不出登录状态（claude auth status 起不来 / 解析不了）时不能当成「未登录」：首屏会收起输入框，
      // 让人以为登录丢了。unknown / stale 都是「还不知道」（0.6.9 审计 195-G.2）
      try {
        const st = await api("/api/login/status");
        if (st && (st.unknown || st.stale)) return null;
        ready = !!(st && st.loggedIn);
      } catch { return null; }
    }
    return ready;
  }
  // 还没接上模型时，首屏不放输入框（什么都没配，打了也发不出去）：问候和两条路的卡片铺开（html.wel-setup）
  function setupMode(on) {
    const r = document.documentElement;
    if (r.classList.contains("wel-setup") === on) return;
    r.classList.toggle("wel-setup", on);
    if (!on && r.classList.contains("wel")) { autoGrow(); MO.play($("composer"), "mo-in-rise", 900); }
  }
  /** 设置里填了 Key、浏览器里登录完回来（refreshStatus / 回到前台时调）：接上了就收起卡片、放出输入框 */
  async function recheckSetup() {
    if (!document.documentElement.classList.contains("wel-setup")) return;
    if (!(await setupReady())) return;
    const box = histEl.querySelector(":scope > .msg.welcome .setup-guide");
    if (box) { box.classList.add("hidden"); box.textContent = ""; }
    setupMode(false);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) recheckSetup(); });

  /** 还没接上模型（没登录、没填 Key）：欢迎页里把两条路并排摆出来，不替用户选 */
  async function fillSetupGuide(box) {
    const ready = await setupReady();
    if (ready === null) return;
    if (ready || !box.isConnected) { setupMode(false); return; }
    if (box.childElementCount) { box.classList.remove("hidden"); setupMode(true); return; }   // 接回去的首屏：卡片已经画过、监听也挂过
    box.innerHTML = `<p><strong>${esc(t("开始之前，先接上模型（两条路选一条）："))}</strong></p>
      <div class="setup-paths">
        <div class="setup-path"><b>${esc(t("用 Claude 账户登录"))}</b>
          <div class="tiny">${esc(t("有 Claude Pro / Max 订阅，或 Anthropic Console 账户：在浏览器里授权一次就好，不用填 Key。"))}</div>
          <button class="btn sm" data-p="login">${esc(t("去登录"))}</button></div>
        <div class="setup-path"><b>${esc(t("填 API Key"))}</b>
          <div class="tiny">${esc(t("用 Anthropic 的 Key，或 DeepSeek、智谱 GLM、通义千问、Kimi 等兼容接口的 Key，按用量付费。"))}</div>
          <button class="btn sm" data-p="key">${esc(t("去选接口、填 Key"))}</button></div>
      </div>
      <div class="tiny">${esc(t("两条路都在 ☰ → 设置 → 接口，以后随时能换。"))}</div>`;
    box.classList.remove("hidden");
    setupMode(true);
    box.addEventListener("click", (e) => {
      const p = e.target.dataset && e.target.dataset.p;
      if (!p) return;
      openDrawer("settings", "provider");
      Promise.resolve(typeof loadProviders === "function" ? loadProviders() : null).then(() => {
        const sel = $("set-provider");
        if (!sel) return;
        if (p === "login" && [...sel.options].some((o) => o.value === "anthropic")) {
          sel.value = "anthropic";
          sel.dispatchEvent(new Event("change"));
        }
        setTimeout(() => sel.scrollIntoView({ block: "center" }), 50);
        if (p === "key") sel.focus();
      });
    });
  }

  // ── 事件总线 ──────────────────────────────────────────────────────
  let es = null, lastEventId = "", helloCount = 0, busWatch = 0, busDropped = false;   // busDropped：上一条连接断过（不是换视图的主动重放）
  let lastBusAt = Date.now(), busOpenAt = 0, lastStateSyncAt = 0;

  let busDownAt = 0, busKick = 0;
  // 自己重拨的等待：1.5 秒起步翻倍，封顶 30 秒——网关长期不在时不再每 1.5 秒敲一次（FIND-037）。
  // 只封等待时间，不放弃重拨：网关回来后要自己接上，不能等用户刷新
  const BUS_RETRY_MIN = 1500, BUS_RETRY_MAX = 30000;
  let busRetryN = 0, busProbeAt = 0, gwDeadAt = 0;
  function busRetryDelay(n) { return Math.min(BUS_RETRY_MAX, BUS_RETRY_MIN * Math.pow(2, Math.max(0, n))); }
  /** 断线时问一句网关还活着没有：问不到就把「生成不受影响」换成「网关离线」（FIND-018）。
   *  隔 8 秒最多问一次，断线重拨期间不至于把 /api/status 敲个不停 */
  function probeGateway() {
    const now = Date.now();
    if (srv.connected || srv.foreign || now - busProbeAt < 8000 || typeof api !== "function") return;
    busProbeAt = now;
    api("/api/status").catch(() => { if (!srv.connected && !srv.foreign) { gwDeadAt = Date.now(); setStatus(t("网关离线"), "err"); } });
  }
  function handleBusDrop(cur, reason) {
    if (!cur || es !== cur || cur.dead) return;
    cur.dead = true;
    busOpenAt = 0;
    busDropped = true;
    if (typeof clearBusLag === "function") clearBusLag();
    if (typeof busReplay === "boolean" && busReplay && typeof endReplay === "function") endReplay();
    setConn(false);
    // 一直连不上：多半是通知栏点了「停止」、网关服务没了，界面还开着就请壳把它拉起来（11-05 报告；服务在跑时壳那边什么也不做）
    const now = Date.now();
    if (!busDownAt) busDownAt = now;
    if (now - busDownAt > 4000 && now - busKick > 10000 && !document.hidden && window.CCApp && window.CCApp.ensureGateway) { busKick = now; try { window.CCApp.ensureGateway(); } catch {} }
    // 不让浏览器按服务端的 retry: 1500 一直原地重拨：关掉这条，自己按退避再拨（FIND-037）；拨上由 onopen 复位
    try { cur.close(); } catch {}
    clearTimeout(busWatch);
    busWatch = setTimeout(() => connectBus(true, reason), busRetryDelay(busRetryN++));
    probeGateway();
  }
  function abortHungBus(reason) { handleBusDrop(es, reason); }
  function connectBus(resume, reason, idleMs) {
    // 新的连接已经由用户在开头：把上一轮排着的重拨定时器取消，否则过一会儿它会把刚建好的连接再断一次（0.6.9 审计 195-P.6）
    clearTimeout(busWatch); busWatch = 0;
    if (typeof clearBusLag === "function") clearBusLag();
    // 主动替换旧连接不会触发 es.onerror：对称收口未完成的重放态，避免 .replaying 或 busReplay 悬空
    if (resume) {
      if (typeof busReplay === "boolean" && busReplay && typeof endReplay === "function") endReplay();
    } else {
      busDropped = false;
      if (typeof clearResumeTail === "function") clearResumeTail();
      if (typeof resetReplayState === "function") resetReplayState();
    }
    if (es) { try { es.close(); } catch {} }
    busOpenAt = 0;
    if (srv.foreign) { es = null; return; }   // 浏览器从别的地址打开：/api 必然 403，别一直重拨（195-G.6）
    // 换视图要整轮重放：旧视图的游标作废，免得重拨时又带着它续传，新视图缺东西（审查 #50 S2-05）
    if (!resume) { lastEventId = ""; busRetryN = 0; }
    // 整轮重放时带上正在看的会话 / 轮次：网关先放它们，别的会话的长轮排后面（#188）
    const focus = !resume || !lastEventId ? [view.sessionId ? "focus=" + encodeURIComponent(view.sessionId) : "", view.runIds.size ? "run=" + encodeURIComponent([...view.runIds].slice(-64).join(",")) : ""].filter(Boolean).join("&") : "";
    if (typeof busPinging === "number") { busPinging = 0; busCid = ""; }
    const whyQ = typeof reason === "string" && reason ? "why=" + encodeURIComponent(reason) + (idleMs > 0 ? "&idle=" + Math.round(idleMs) : "") : "";
    const baseQ = resume && lastEventId ? "since=" + encodeURIComponent(lastEventId) : focus;
    const qs = [baseQ, whyQ].filter(Boolean).join("&");
    const url = "/api/events" + (qs ? "?" + qs : "");
    busOpenAt = Date.now();
    const cur = es = new EventSource(url);
    // 关掉 / 换掉的旧连接上排队的事件还可能派发（OBS-002）：只认当前这条、且没被自己关掉。
    // 这里不把全局 es 置空：19-boot 的 refreshStatus 用 es && !srv.connected 判断「SSE 断、HTTP 通」
    cur.dead = false;
    es.onmessage = (m) => {
      if (es !== cur || cur.dead) return;
      lastBusAt = Date.now();
      busOpenAt = 0;   // 真正收到首帧（hello / 数据）才算握手完全通畅，兜住 onopen 后半开无帧的盲区
      const probeVars = typeof busPinging === "number";
      if (probeVars) busPinging = 0;
      if (m.lastEventId) lastEventId = m.lastEventId;
      let ev; try { ev = JSON.parse(m.data); } catch { return; }
      if (ev && ev.type === "hello" && probeVars) busCid = typeof ev.cid === "string" ? ev.cid : "";
      if (ev && ev.type === "pong") return;
      try { onBus(ev); } catch (e) { console.error(e); }
    };
    es.onopen = () => {
      if (es !== cur || cur.dead) return;
      lastBusAt = Date.now();
      busRetryN = 0;
      gwDeadAt = 0;   // 连上了就是活的：断线文案从「生成不受影响」重新算
      clearTimeout(busWatch); busWatch = 0; busDownAt = 0; setConn(true);
    };
    es.onerror = () => handleBusDrop(cur);
  }
  function setConn(ok) {
    srv.connected = ok;
    // 浏览器从 127.0.0.1 / localhost 打开：网关在线，只是来源不对，别说「断开」盖掉「请在应用里打开」（195-G.6 真机）
    if (!ok) setStatus(srv.foreign ? t("请在 cccodroid 应用里打开") : t("连接中断，重连中…（后台继续生成）"), "warn");
    // 刚问过、网关确实不在：每次重拨失败不要把「网关离线」又盖回「生成不受影响」。
    // 45 秒盖住最长的 30 秒退避；连上（onopen）就清零，重新按原文案说（FIND-018）
    if (!ok && !srv.foreign && Date.now() - gwDeadAt < 45000) setStatus(t("网关离线"), "err");
  }
  /** 回前台把界面状态和网关对一遍（FIND-017）。HTTP 快照可能先于 SSE 尾帧到：
   *  忙闲和队列立即更新，气泡留给 SSE 收尾；如果流仍不派发，才超时退回历史。 */
  const RESUME_TAIL_MS = 2000;
  // BUS_PING_MS：探针等回音的时间；BUS_IDLE_PING_MS：看得见的状态下多久没任何消息才去探（网关 10s 一次 hb，35s = 连丢 3 次）
  const BUS_CONNECT_STALL_MS = 15000, BUS_LAG_GRACE_MS = 1500, STATE_SYNC_MS = 8000, BUS_PING_MS = 3000, BUS_IDLE_PING_MS = 35000;
  let resumeRead = 0, resumeTail = 0, stateRev = 0, stateSyncSeq = 0;
  let busCid = "", busPinging = 0, busPingSeq = 0, visibleSince = Date.now();
  let busLagTimer = 0, busLagBoot = "", busLagSeq = 0, busLagStartSeq = 0;
  function parseBusCursor(id) {
    const m = typeof id === "string" && /^([0-9a-z]+)\.(\d+)$/.exec(id);
    return m ? { boot: m[1], seq: Number(m[2]) } : null;
  }
  function clearBusLag() {
    if (busLagTimer) { clearTimeout(busLagTimer); busLagTimer = 0; }
    busLagBoot = ""; busLagSeq = 0; busLagStartSeq = 0;
  }
  function clearResumeTail() {
    if (resumeTail) { clearTimeout(resumeTail); resumeTail = 0; }
  }
  function checkBusLag(s, gen) {
    if (!s || srv.foreign || document.hidden) return;
    if (typeof s.busBoot !== "string" || !s.busBoot || typeof s.busSeq !== "number") return;
    if (typeof busReplay === "boolean" && busReplay) return;
    if (typeof busOpenAt === "number" && busOpenAt > 0) return;
    if (!es || es.readyState !== 1) return;
    const cur = typeof lastEventId === "string" ? parseBusCursor(lastEventId) : null;
    if (!cur) return;
    if (s.busBoot !== cur.boot) {
      clearBusLag();
      if (typeof lastBusAt === "number") lastBusAt = Date.now();
      if (typeof busDropped === "boolean") busDropped = true;
      connectBus(true, "boot");
      return;
    }
    if (s.busSeq <= cur.seq) {
      if (busLagTimer && busLagBoot === s.busBoot) clearBusLag();
      return;
    }
    if (busLagTimer && busLagBoot === s.busBoot) {
      if (cur.seq <= busLagStartSeq) {
        if (s.busSeq > busLagSeq) busLagSeq = s.busSeq;
        return;
      }
    }
    clearBusLag();
    busLagBoot = s.busBoot;
    busLagSeq = s.busSeq;
    busLagStartSeq = cur.seq;
    busLagTimer = setTimeout(() => {
      const tBoot = busLagBoot, tSeq = busLagSeq, tStart = busLagStartSeq;
      busLagTimer = 0; busLagBoot = ""; busLagSeq = 0; busLagStartSeq = 0;
      if (gen !== view.gen || document.hidden || srv.foreign) return;
      if (typeof busReplay === "boolean" && busReplay) return;
      if (!es || es.readyState !== 1) return;
      const nowCur = typeof lastEventId === "string" ? parseBusCursor(lastEventId) : null;
      if (!nowCur) return;
      if (nowCur.boot === tBoot && nowCur.seq <= tStart && nowCur.seq < tSeq) {
        if (typeof lastBusAt === "number") lastBusAt = Date.now();
        if (typeof busDropped === "boolean") busDropped = true;
        connectBus(true, "lag");
      }
    }, BUS_LAG_GRACE_MS);
  }
  function reconcileRunViews(askedAt, gen, deferN = 0) {
    const live = new Set(srv.runs.map((r) => r.id));
    const missing = [...runViews].filter(([id, rv]) => rv.av && rv.startedAt && rv.startedAt < askedAt && !live.has(id));
    if (!missing.length) return;
    clearTimeout(resumeTail);
    resumeTail = setTimeout(() => {
      resumeTail = 0;
      if (gen !== view.gen || document.hidden) return;
      // 若增量续传或重放正在进行中（如 checkBusLag 刚触发 why=lag），顺延让 run_end 正常落位，不提前掐断降级整轮重放
      const catching = (typeof busReplay === "boolean" && busReplay) || (typeof busOpenAt === "number" && busOpenAt > 0);
      if (catching && deferN < 2) return reconcileRunViews(askedAt, gen, deferN + 1);
      const now = new Set(srv.runs.map((r) => r.id));
      let recover = false;
      for (const [id, rv] of missing) {
        if (runViews.get(id) !== rv || now.has(id)) continue;   // 已收到 run_end，或新的状态里仍有这一轮
        rv.timer?.stop();
        rv.av.finish(!view.sessionId, false);
        if (!view.sessionId && typeof agStopAll === "function") agStopAll(Date.now());
        if (rv.av.empty) rv.av.remove();
        runViews.set(id, { startedAt: rv.startedAt, out: rv.out });
        runSid.delete(id);
        for (const [pid, it] of PERMS) if (it.runId === id && !it.done) permDone(pid, "stopped");
        if (statRun === id) { statStop(); statEl.textContent = statLast[view.sessionId] || ""; }
        recover = true;
      }
      // 用原有整轮重放重新读历史，避免同一回复同时留在实时区和历史区。还没有会话号时保留已显示的内容。
      if (recover && view.sessionId) connectBus(false);
    }, RESUME_TAIL_MS);
  }
  function hasLiveRunView() {
    for (const rv of runViews.values()) if (rv && rv.av) return true;
    return false;
  }
  function syncStateAndReconcile(read) {
    const askedAt = Date.now(), gen = view.gen, rev = stateRev, syncSeq = ++stateSyncSeq;
    if (typeof lastStateSyncAt === "number") lastStateSyncAt = askedAt;
    if (typeof api === "function") {
      api("/api/state").then((s) => {
        if (!s || typeof s !== "object" || syncSeq !== stateSyncSeq || (read != null && read !== resumeRead) || gen !== view.gen || document.hidden) return;
        if (rev !== stateRev) return;   // 期间 SSE 已送达更新状态：丢弃迟到 HTTP 快照，也不拿旧快照做对账与滞后判断
        applyState(s);
        if (typeof reconcileRunViews === "function") reconcileRunViews(askedAt, gen);
        checkBusLag(s, gen);
      }).catch(() => {});
    }
  }
  function probeBus(why) {
    if (busPinging || srv.foreign || document.hidden || !es || es.readyState !== 1) return;
    if (typeof busOpenAt === "number" && busOpenAt > 0) return;
    if (typeof busReplay === "boolean" && busReplay && why !== "idle") return;
    if (!busCid && why !== "idle") return;
    const cur = es, n = busPinging = ++busPingSeq;
    const idle = Date.now() - lastBusAt;
    const fail = (reason) => {
      if (busPinging !== n || es !== cur || cur.dead || document.hidden) return;
      busPinging = 0;
      lastBusAt = Date.now();
      busDropped = true;
      connectBus(true, reason, idle);
      syncStateAndReconcile();
    };
    if (busCid && typeof api === "function") {
      api("/api/bus/ping?cid=" + encodeURIComponent(busCid) + "&n=" + n, { timeout: BUS_PING_MS })
        .then((r) => { if (r && r.attached === false) fail("gone"); })
        .catch(() => {});
    }
    setTimeout(() => fail("stall"), BUS_PING_MS);
  }
  document.addEventListener("visibilitychange", () => {
    const read = ++resumeRead;
    ++stateSyncSeq;
    clearResumeTail();
    clearBusLag();
    if (document.hidden) { busPinging = 0; return; }
    visibleSince = Date.now();
    syncStateAndReconcile(read);
    if (!es || es.readyState !== 1) {
      if (typeof lastBusAt === "number") lastBusAt = Date.now();
      connectBus(true, "vis");
      return;
    }
    probeBus("resume");
  });
  if (typeof setInterval === "function") setInterval(() => {
    if (document.hidden || srv.foreign) return;
    const now = Date.now();
    if (es && (es.readyState === 0 || es.readyState === 1) && typeof busOpenAt === "number" && busOpenAt > 0 && now - busOpenAt > BUS_CONNECT_STALL_MS) {
      if (typeof lastBusAt === "number") lastBusAt = now;
      const why = es.readyState === 0 ? "connecting" : "nohello";
      if (typeof abortHungBus === "function") abortHungBus(why);
      else { busOpenAt = 0; if (typeof busDropped === "boolean") busDropped = true; connectBus(true, why); }
      return;
    }
    if (srv.connected && es && es.readyState === 1 && now - Math.max(lastBusAt, visibleSince) > BUS_IDLE_PING_MS) probeBus("idle");
    if (hasLiveRunView() && typeof lastStateSyncAt === "number" && now - lastStateSyncAt > STATE_SYNC_MS) syncStateAndReconcile();
  }, 5000);

  // ── 维护者通知（经 cccodroid.net，网关验过签；见 gw/notices.mjs）：和更新说明同样的居中卡片 ──
  // 什么时候弹（用户 10-22 定）：正在用的时候不弹；打开应用、或从后台切回来时才看一眼。
  // 这次打开弹了更新说明，通知就顺延到下一次打开 / 切回来，两张卡片不叠在一起。
  // 内容是纯文本；链接只认 https（网关已筛）。点「知道了」= 卡片里这几条都记为看过。
  let noticeHold = false;
  let noticeErrShown = false, noticeFetchShown = false;   // 取不到 / 还在取只提示一次：每次切回前台都弹太吵，正常取到一次就复位（195-R.8）
  async function loadNotices() {
    if (noticeHold || document.getElementById("whatsnew") || document.getElementById("notice-pop")) return;
    let r;
    try { r = await api("/api/notices?lang=" + encodeURIComponent(I18N.lang || "zh")); } catch { return; }
    const list = r.items || [];
    // 「取不到」不能和「没有通知」一样安静：没有可显示的内容时明说一句（0.6.9 审计 195-R.8）
    if (!list.length && r.error) { if (!noticeErrShown) { noticeErrShown = true; toast(t("暂时取不到安全通知"), true); } return; }
    if (!list.length && r.fetching) { if (!noticeFetchShown) { noticeFetchShown = true; toast(t("正在获取安全通知…")); } return; }
    noticeErrShown = noticeFetchShown = false;
    if (!list.length || noticeHold || document.hidden || document.getElementById("whatsnew") || document.getElementById("notice-pop")) return;
    const el = document.createElement("div");
    el.id = "notice-pop";
    el.innerHTML = `<div class="wn-card" role="dialog" aria-modal="true" aria-labelledby="np-title">
      <div class="wn-head" id="np-title">${esc(t("通知"))}</div>
      <div class="wn-body">${list.map((n, i) => `<section class="np-${n.level === "warn" ? "warn" : "info"}">
        <div class="wn-ver">${esc(n.date)}</div><div class="np-title">${esc(n.title)}</div>
        ${n.body ? `<div class="np-body">${esc(n.body)}</div>` : ""}
        ${n.link ? `<button class="btn sm" data-open="${i}">${esc(n.linkText || t("查看详情"))}</button>` : ""}</section>`).join("")}
        ${r.fetching ? `<div class="tiny">${esc(t("正在获取安全通知…"))}</div>` : ""}</div>
      <div class="wn-foot"><button class="btn" data-act="ok">${esc(t("知道了"))}</button></div></div>`;
    el.addEventListener("click", async (e) => {
      const o = e.target.closest("[data-open]");
      if (o) return openExternal(list[+o.dataset.open].link);
      if (!e.target.closest("[data-act=ok]")) return;
      OV.close(el);
      for (const n of list) {
        try { await api("/api/notices/dismiss", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: n.id }) }); } catch {}
      }
    });
    OV.open(el, { kind: "modal", keep: true, cover: true });   // 返回键只是先收起，没点「知道了」下回还在
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { noticeHold = false; loadNotices(); } });

  // 轮次 → { sid, project }：error 事件只带 runId 时也要能找回精确副本（FIND-006）
  const runSid = new Map();
  // SID+project → { text, at }：同 SID 的另一副本既不能吞掉提示，也不能把它消费走。
  const failNotes = new Map();
  function recordFailNote(ev) {
    if (runViews.has(ev.runId)) return;      // 在眼前：正常画进气泡
    const tracked = runSid.get(ev.runId) || {}, run = srv.runs.find((r) => r.id === ev.runId) || {};
    const sid = ev.sessionId || tracked.sid || run.sessionId;
    const project = ev.sessionProject ?? tracked.project ?? run.sessionProject ?? "";
    if (!sid || sessRefInView(sid, project)) return;
    const key = sessRefKey(sid, project);
    failNotes.set(key, { text: [ev.message, ev.detail].filter(Boolean).join("\n\n"), at: Date.now() });
    if (failNotes.size > 30) failNotes.delete(failNotes.keys().next().value);
  }
  /** 回到某个会话：把切走期间它的失败提示补上（FIND-006） */
  function showFailNote(sid, project = view.sessionProject) {
    const key = sid && sessRefKey(sid, project);
    const n = key && failNotes.get(key);
    if (!n) return;
    failNotes.delete(key);
    addNote(t("上一轮在后台失败：{msg}", { msg: n.text }), liveEl);
    scrollDown();
  }

  function belongs(ev) {
    if (view.runIds.has(ev.runId)) return true;
    if (ev.cid && view.cids.has(ev.cid)) return true;
    if (sessRefInView(ev.sessionId, ev.sessionProject)) return true;
    if (ev.follow && view.runIds.has(ev.follow)) return true;
    return false;
  }

  function onBus(ev) {
    // error 事件不带会话号：从带会话号的同类事件里把 runId → sessionId 记下来（FIND-006）
    if (ev.runId && ev.sessionId) {
      runSid.set(ev.runId, { sid: ev.sessionId, project: ev.sessionProject || "" });
      if (runSid.size > 500) runSid.delete(runSid.keys().next().value);
    }
    // 断线全量重放时 init 可能已被补上项目，必须先认领，再做副本比对，不能提前摘掉本轮。
    if ((ev.type === "session_created" || ev.type === "init") && ev.sessionId && view.sessionId === ev.sessionId &&
        !view.sessionProject && view.runIds.has(ev.runId) && (ev.sessionProject || ev.project)) {
      view.sessionProject = ev.sessionProject || ev.project;
      saveUiState();
      refreshSessModel();
    }
    if (ev.type === "error") recordFailNote(ev);
    switch (ev.type) {
      case "hello": return onHello(ev);
      case "tasks":
        if (sessRefInView(ev.sessionId, ev.sessionProject)) { view.tasks = ev.tasks || null; view.liveAt = Date.now(); renderRunStrip(); }
        break;
      case "goal":
        if (sessRefInView(ev.sessionId, ev.sessionProject)) { view.goal = ev.goal || null; view.liveAt = Date.now(); renderRunStrip(); }
        return;
      case "state": return applyState(ev);
      case "tamper": return showTamper(ev.tamper);
      case "archive": return loadSessions();   // 建档 / 归入杂项：标题、档号、分组跟着变
      // 新会话的记录已经落盘（网关核过文件才发）：侧栏 / 会话页立刻出现这个会话，不用等这一轮结束
      case "session_created": return loadSessions();
      // 会话进了回收站（网关那边删的：项目连目录删、定时任务不存对话、别的窗口）：正开着它就退回新对话，
      // 别让下一条消息带着它的会话号去 --resume 失败（#173-4）。整页不收，人可能正在项目页里
      case "session_gone":
        PJ.detail = null;
        loadSessions();
        if (ev.id && ev.id === view.sessionId) {
          openSession(null, null, null, { keepPage: true });
          toastAct(t("这个会话已移进回收站"), t("恢复"), () => restoreAndOpen(ev.id));
        }
        return;
      case "sched": case "sched_note": return onSchedEvent(ev);
      case "sync": return endReplay();
      case "run_start": {
        if (!belongs(ev)) return;
        view.runIds.add(ev.runId);
        if (ev.cid) view.cidRuns.set(ev.cid, ev.runId);
        view.lastRunId = ev.runId;
        if (runViews.has(ev.runId)) return;
        if (ev.auto !== "idle") { renderUser(ev.text, liveEl); tagRun(liveEl.lastElementChild, ev.runId); }
        const av = AssistantView(liveEl, true);
        tagRun(av.msgEl, ev.runId);
        if (ev.text.trim().startsWith("/")) av.msgEl.classList.add("sys");
        if (ev.auto === "idle") av.note(t("闲置将满 1 小时，自动压缩上下文以节省后续消耗（可在设置关闭）。"), true);
        const timer = RunTimer(ev.startedAt);
        timer.attach(av);
        av.phase({ phase: "prep" });     // 网关起进程前的准备；起了进程换「启动中」，claude 就绪换「连接中」（F6）
        runViews.set(ev.runId, { av, startedAt: ev.startedAt, timer, out: 0 });
        statLive(ev.runId);
        // 只有本窗口刚发的消息才强制回到底部；别的会话 / 别的窗口开始的轮次别把正在翻历史的人拽走（0.6.9 审计 196-聊天.4）
        scrollDown(!busReplay && !!ev.cid && view.cids.has(ev.cid));
        return;
      }
      case "inject": {
        // 插话送达：在它被吃进去的位置画出这条消息，之后的回复另起一个气泡，时间顺序才对
        const rv = runViews.get(ev.runId);
        if (!rv || !rv.av) return;   // 收尾后只留了 startedAt 的空壳（FIND-042）
        if (ev.cid) { view.cids.add(ev.cid); view.cidRuns.set(ev.cid, ev.runId); }
        rv.av.finish();
        if (rv.av.empty) rv.av.remove();
        renderUser(ev.text, liveEl); tagRun(liveEl.lastElementChild, ev.runId);
        rv.av = AssistantView(liveEl, true); tagRun(rv.av.msgEl, ev.runId);
        if (ev.text.trim().startsWith("/")) rv.av.msgEl.classList.add("sys");   // 后台任务在跑时插进去的命令，样式同单跑的命令
        rv.avDone = false;
        if (rv.idle) { rv.idle = false; rv.timer = RunTimer(Date.now()); }   // 空闲时发来的消息：算新的一轮
        rv.timer?.attach(rv.av);          // 计时算整轮的，跟着最新的气泡走
        rv.av.phase({ phase: "connect" });
        scrollDown(!busReplay && !!ev.cid && view.cids.has(ev.cid));   // 同上：非本窗口发的插话不强制到底
        return;
      }
      case "run_idle": {
        // 这一轮答完了，只是 Claude 起的后台任务（本地服务之类）还在跑
        const rv = runViews.get(ev.runId);
        if (rv && rv.av && !rv.idle) { rv.idle = true; rv.timer?.stop(ev.at); rv.av.finish(); rv.avDone = true; }
        if (view.runIds.has(ev.runId)) setStatus(idleStatus(ev.bg), "ok");
        return;
      }
      case "run_busy": {
        // 后台任务回报了，Claude 接着干：另起一个气泡、重新计时
        const rv = runViews.get(ev.runId);
        if (!rv || !rv.idle) return;
        rv.idle = false;
        if (rv.avDone) { rv.av = AssistantView(liveEl, true); tagRun(rv.av.msgEl, ev.runId); rv.avDone = false; }
        rv.timer = RunTimer(ev.startedAt);
        rv.timer.attach(rv.av);
        rv.av.phase({ phase: "connect" });
        scrollDown();     // 不强制：用户正往上翻着看就别拽回底部（审查 #48 06-01）
        return;
      }
      case "init": {
        if (!view.runIds.has(ev.runId)) return;
        // 本页已经属于 A，这个 run 却 init 成 B：它是聚合认回来的另一条草稿，从这里摘出去（0.6.9 #191-1）
        if (view.sessionId && ev.sessionId && !sessRefInView(ev.sessionId, ev.sessionProject)) return detachRun(ev.runId);
        if (!view.sessionId && ev.sessionId) { view.sessionId = ev.sessionId; view.sessionProject = ev.sessionProject || null; draftAdopt(ev.sessionId); adoptPendingModel(); saveUiState(); }
        if (ev.model) { state.model = ev.model; paintModel(ev.model); }
        loadCaps();   // 网关已按本轮生效的接口和型号记录 init，重读当前视图对应的能力
        if (ev.permissionMode) setPermChip(ev.permissionMode);
        return;
      }
      case "run_end": refreshQuota(); return onRunEnd(ev);
      case "quota": case "billing": return refreshQuota();
      case "perm_mode":
        if (ev.runId) {
          const hit = srv.runs?.find((r) => r && r.id === ev.runId);
          if (hit) hit.permMode = ev.mode;
          if ((srv.run && srv.run.id === ev.runId) || (typeof view !== "undefined" && view.runIds?.has(ev.runId))) {
            setPermChip(ev.mode);
          }
          refreshPlanActs();
          return;
        }
        state.settings.permissionMode = ev.mode;
        if ($("set-perm")) $("set-perm").value = ev.mode;
        // 全局值不等于每轮实际值：定时 / 无人值守等受限轮次可能拒绝提权。
        // 只有本事件显式携带的逐 id 快照才能覆盖；旧事件没有 runModes 时一律不动各轮。
        const runModes = ev.runModes && typeof ev.runModes === "object" && !Array.isArray(ev.runModes) ? ev.runModes : null;
        if (runModes) for (const r of srv.runs) if (r && Object.hasOwn(runModes, r.id) && typeof runModes[r.id] === "string" && runModes[r.id]) r.permMode = runModes[r.id];
        // 正在看某一轮时芯片照该轮，不得被迟到的全局事件改回去；没有当前轮才显示全局实际值。
        const mapped = srv.run && runModes && Object.hasOwn(runModes, srv.run.id) ? runModes[srv.run.id] : null;
        setPermChip(srv.run ? (typeof mapped === "string" && mapped ? mapped : srv.run.permMode) : ev.mode);
        refreshPlanActs();
        return;
      case "perm_request": {
        const rv = runViews.get(ev.runId);
        // 收尾后的空壳（有 rv 但没有 av）不收新卡（FIND-042）；当前活跃轮次尚未建 rv 时照收（兜底挂到 liveEl）
        if (rv ? rv.av : ((srv.run && srv.run.id === ev.runId) || belongs(ev))) onPermRequest(ev);
        return;
      }
      case "perm_resolved": return permDone(ev.id, ev.behavior, ev);
    }
    // 后台任务/子代理跨轮次或空闲期状态（stop_task / 空闲对账 / 跨轮 sub_done）不强依赖活跃 av，经 belongs 归属核验后直达卡片
    if (ev.type === "ag" || ev.type === "sub_text" || ev.type === "sub_progress" || ev.type === "sub_done") {
      const rv0 = ev.runId ? runViews.get(ev.runId) : null;
      if (!rv0?.av && !belongs(ev)) return;
      if (ev.type === "ag") agApply(ev, rv0?.av || null);
      else if (ev.type === "sub_text") TOOL_CARDS.get(ev.parent)?.subText?.(ev.text);
      else if (ev.type === "sub_progress") TOOL_CARDS.get(ev.parent)?.subProgress?.(ev.desc);
      else TOOL_CARDS.get(ev.parent)?.subDone?.(ev.status);
      return;
    }
    const rv = runViews.get(ev.runId);
    if (!rv) return;
    const av = rv.av;
    if (!av) return;   // 收尾后只留了 startedAt 的空壳（FIND-042）：晚到的增量不再画
    switch (ev.type) {
      case "usage":          if (ev.contextTokens) liveCtx(ev.contextTokens, state.ctxTotal); break;
      case "run_tokens":     rv.out = +ev.out || 0; if (statRun === ev.runId) statPaint(); break;
      case "delta":          av.delta(ev.text); break;
      case "assistant_text": av.text(ev.text); break;
      case "thinking_delta": av.thinkDelta(ev.text); break;
      case "thinking":       av.thinking(ev.text); break;
      case "discard_partial": av.discard(ev.text || 0, ev.think || 0); break;
      case "tool_use": {
        const pc = ev.parent && TOOL_CARDS.get(ev.parent);
        if (ev.parent) agStep(ev.parent, ev.name, ev.input);
        if (pc && pc.isAgent) { pc.sub(ev.id, ev.name, ev.input); break; }
        // 父卡在更早的历史页里没加载：子步骤别落成主流程卡（绕过懒渲染、成百上千张）；翻到父卡时过程按需从代理记录读（#69）
        if (ev.parent) break;
        av.tool(ev.id, ev.name, ev.input); break;
      }
      case "ag":             agApply(ev, av); break;
      case "sub_text":       TOOL_CARDS.get(ev.parent)?.subText?.(ev.text); break;
      case "sub_progress":   TOOL_CARDS.get(ev.parent)?.subProgress?.(ev.desc); break;
      case "sub_done": {
        const tc = TOOL_CARDS.get(ev.parent);
        if (tc?.subDone) tc.subDone(ev.status);
        else if (ev.parent && typeof SUB_DONE_PENDING !== "undefined") SUB_DONE_PENDING.set(ev.parent, ev.status);
        break;
      }
      case "tool_result":
        if (ev.parent && !TOOL_CARDS.get(ev.parent)) break;   // 同上：父卡不在，结果也不攒进待贴表
        toolResult(ev.id, ev.ok, ev.text); av.toolDone(ev.id); queueToolFollow(); break;
      case "auto_safety":    av.autoSafety(); scrollDown(); break;
      case "phase":          av.phase(ev); break;
      // 压缩中的状态会连来好几条：同一次压缩只留一行，压完原地换成结果（#67）
      case "compacting":     av.phase(null); av.noteK("cmp" + cmpGen, t("正在压缩上下文…")); scrollDown(); break;
      case "note":           av.noteK(ev.key, ev.text); scrollDown(); break;
      case "hook_ctx":       av.hookCtx(ev.event, ev.text); scrollDown(); break;
      case "compacted":
        av.noteK("cmp" + cmpGen++, ev.pre != null && ev.post != null
          ? t("上下文已压缩：{pre} → {post} tokens", { pre: ev.pre.toLocaleString(), post: ev.post.toLocaleString() })
          : t("上下文已压缩"), true);
        if (ev.post != null) liveCtx(ev.post, state.ctxTotal);
        scrollDown(); break;
      case "error":          av.error(ev.message + (ev.detail ? "\n\n" + ev.detail : "")); break;
    }
  }

  function onHello(ev) {
    const CATCHUP_SMOOTH_MAX = 400;   // 增量续传积压超过这么多条（长时间断开）就不逐字追了，按批一次落位
    helloCount++;
    if (typeof clearBusLag === "function") clearBusLag();
    // 网关重启而 WebView 没刷新时 helloCount>1：boot 变了，按「刚打开」处理被中断的会话，
    // 否则「继续」卡只在会话列表里，眼前这页什么也没有（0.6.9 审计 195 恢复链）
    const bootRestart = helloCount > 1 && !!ev.boot && !!view.gwBoot && ev.boot !== view.gwBoot;
    if (ev.boot) view.gwBoot = ev.boot;
    if (ev.uiTag && uiTag != null && ev.uiTag !== uiTag) {
      // 新界面已经部署了：生成在网关里不受影响，放心刷新
      setStatus(t("界面已更新，正在刷新…"), "warn");
      location.reload();
      return;
    }
    if (ev.uiTag) uiTag = ev.uiTag;
    const catchup = !!ev.resume && Number(ev.catchup) > 0;
    if (catchup) beginReplay({ mask: false, smooth: !document.hidden && Number(ev.catchup) <= CATCHUP_SMOOTH_MAX });
    // 认领没建会话的草稿（#171/#172）：只在首次连接（重载、重开 App）或点了侧栏「没建会话的新对话」时做；
    // 平常点「新对话」是一张白纸，不把别的草稿拽进来
    const manualDrafts = !!view.adoptDrafts;
    const adoptDrafts = helloCount === 1 || manualDrafts;
    view.adoptDrafts = false;
    applyState(ev);
    // 断线重连、又续不上（网关重启 / 断得太久）：错过的事件补不回来，会话列表按磁盘重读一次，
    // 断线期间新建的会话也能出现在侧栏。换视图的主动重放（busDropped=false）不算，boot 首次连接也不重复拉
    const dropped = typeof busDropped !== "undefined" && !!busDropped;   // typeof：界面测试单独切 onHello 跑时没有这个外层变量
    busDropped = false;
    if (!ev.resume && dropped && typeof loadSessions === "function") loadSessions();
    if (helloCount === 1 && !state.serverStatus) {
      // /api/status 启动时没拿到（超时、网关刚起来那一下的 5xx）：hello 的「已连接」不能把失败盖掉、
      // 上次会话也没接回。hello 里带着同一份 lastSessionId，按 boot 的规则接一次，再把状态补拉回来（FIND-005）
      if (typeof adoptLastSession === "function") adoptLastSession(ev.lastSessionId);
      if (typeof refreshStatus === "function") refreshStatus().catch(() => {});
    }
    if (ev.resume) {
      if (!catchup && typeof busReplay === "boolean" && busReplay && typeof endReplay === "function") endReplay();
      calmStatus(t("已连接"));
      return;
    }
    beginReplay();

    // 续不上（首次连接 / 网关重启过 / 断太久）：本视图从头来 —— 历史重新取，
    // 正在跑的那一轮紧接着会被网关整轮重放过来
    if (helloCount === 1 && ev.run && !ev.run.ended && !view.sessionId && !view.projectId && !view.userNav) {
      // 刚打开界面时网关正忙、本地又不知道看哪条（没有上次的会话号、也没选定待发项目）：直接跟上那一轮。
      // 本地记着会话号或已选好新对话项目时不再改道：以前会覆盖用户最后查看的会话/工作区并交换草稿（0.6.9 审计 195-P.7）；
      // 用户在启动窗口里已经自己点了新对话 / 打开过会话，也一样不跟（FIND-003）
      const sid1 = ev.run.sessionId || null;
      // 自动跟到别的会话也要按每会话草稿的契约交接（#120-3）：A 没发的字和附件留在 A，输入框换成 B 自己的草稿；
      // 不然 A 的草稿会顶着 B 的会话号发出去
      if (sid1 !== (view.sessionId || null)) draftSwap(view.sessionId, sid1);
      view.sessionId = sid1;
      view.sessionProject = ev.run.sessionProject || null;
      if (!sid1) view.runIds.add(ev.run.id);
      saveUiState();
    } else if ((helloCount === 1 || bootRestart) && !ev.run && !view.sessionId && !view.projectId && !view.userNav && intrList(ev.interrupted).pop()?.sessionId) {
      // 刚打开、上一轮是被系统杀掉的：直接回到最近开始的那个会话，「继续」卡就挂在它底下；其余的在会话列表里标着
      // （最近那轮还没建会话就留在新会话页，「重发」卡在这里）
      const lastIntr = intrList(ev.interrupted).pop(), sid1 = lastIntr.sessionId;
      if ((sid1 || null) !== (view.sessionId || null)) draftSwap(view.sessionId, sid1);   // 同上：草稿按会话交接
      view.sessionId = sid1;
      view.sessionProject = lastIntr.sessionProject || null;
      saveUiState();
    }
    const keepRuns = new Set(view.runIds), keepCids = new Set(view.cids), keepCidRuns = new Map(view.cidRuns);
    const sid = view.sessionId, keepProj = view.projectId, keepMerge = view.pendingMerge;   // 重连会重置视图：新会话已挑的项目、汇合来源留着
    // 锚点 / 续读请求还在途（view.anchor 已被 loadOlder 取走）：整轮重连后按原目标再发一次，
    // 不能因为 view.next 还没有值就退回最新页（0.6.9 #191-2）
    const pend = view.pendNav && view.pendNav.sid === sid ? view.pendNav : null;
    // 「上次读到」：启动时（浏览器刚打开、helloCount=1）直接落回上次的位置，不用等到切会话才记；
    // 网关重启但页面没刷新时，正在上翻的位置也先记下来再恢复（0.6.9 审计 195-AA.4 / 196-本地状态.2）
    if (sid && !view.anchor && !pend && (helloCount === 1 ? !view.userOpen : !stick)) {
      if (helloCount > 1 && sid === view.sessionId && typeof saveLastRead === "function") saveLastRead();
      // typeof 守卫：hello-draft-v062 的测试单独切 onHello 出来跑，那里没有 18d 的 lastReadOf
      const lr = typeof lastReadOf === "function" ? lastReadOf(sid) : null;
      if (lr) view.anchor = lr;
    }
    const resume = sid && view.next != null && !view.anchor ? view.cursor : null;   // 正看着中间某一段：重连后接着那段
    resetView(sid, !sid);
    if (pend) { view.anchor = pend.anchor || ""; view.resume = pend.resume ?? null; }
    else if (resume != null) view.resume = resume;
    if (!sid && keepProj) { view.projectId = keepProj; paintProjChip(); saveUiState(); }
    if (!sid) view.pendingMerge = keepMerge || null;
    view.runIds = keepRuns; view.cids = keepCids; view.cidRuns = keepCidRuns;
    // 没建会话的轮次（停在启动前确认卡上、或刚起还没拿到会话号）：发它的草稿页切走后 cid 对不上，哪页都认不出来。
    // 主动恢复时接回全部。冷启动已选待发项目时只接同项目或本页发出的轮次，避免异项目 init 覆盖选择。
    let adopted = false;
    if (!sid && adoptDrafts) for (const r of ev.runs || (ev.run ? [ev.run] : [])) {
      if (r.sessionId) continue;
      if (!manualDrafts && keepProj && r.req?.projectId !== keepProj && !(r.cid && keepCids.has(r.cid))) continue;
      view.runIds.add(r.id);
      adopted = true;
    }
    pickViewRun();
    renderSessions();
    if (sid) loadOlder(true);
    else if (!adopted && !(ev.run && keepRuns.has(ev.run.id))) showWelcome();
    renderInterrupted(ev.interrupted);   // resetView 清掉了 liveEl，重挂一次
    // 后台失败提示（FIND-006）放到 onHello resetView 之后挂载，防止刚挂上就被 onHello 抹空
    if (sid && typeof showFailNote === "function") showFailNote(sid);
    calmStatus(t("已连接"));
  }
  /** 「已连接」「就绪」这类平静的状态：本会话在生成、等确认、有后台任务或别会话在跑时，不许把更具体的状态盖掉（审查 #51 第4项） */
  function calmStatus(text) {
    const hasPerm = srv.runs?.some((r) => r.perms && r.perms.length) || (typeof PERMS !== "undefined" && [...PERMS.values()].some((it) => !it.done));
    if (hasPerm) return;
    if (isBusy()) setStatus(t("生成中…"), "live");
    else if (srv.run?.idle) setStatus(idleStatus(srv.run.bg), "ok");
    else if (srv.runs?.some((r) => !r.idle)) setStatus(t("另有 {n} 个会话在生成", { n: srv.runs.filter((r) => !r.idle).length }), "ok");
    else setStatus(text, "ok");
  }

  // 这一轮画出来的消息记下 run 号；收尾时标上存没存稳（加书签时数「后面同样的话」要用，审查 #52 S2-02）
  function tagRun(el, runId) { if (el && el.classList.contains("msg")) el.dataset.run = runId; }
  // #live 只增不减：连聊几十轮 DOM 一直涨（0.6.9 审计 195-Q.8）。贴底时把已收尾的旧消息裁掉，
  // 更早的内容重开会话时照样从会话记录读回来；用户正在往上翻就不动，免得脚下被抽走
  const LIVE_MAX = 80;
  function trimLive() {
    // 窗口式看历史（view.next != null）时 #live 藏在后面，不能裁掉刚落盘的边界消息导致向下滚动断层
    if (!stick || view.next != null) return;
    const done = [...liveEl.children].filter((el) => el.classList.contains("msg") && el.dataset.done);
    if (done.length <= LIVE_MAX) return;
    const drop = done.slice(0, done.length - LIVE_MAX);
    const removedRuns = new Set();
    for (const m of drop) {
      if (m.dataset.run) removedRuns.add(m.dataset.run);
      dropCards(m); m.remove();
    }
    // 已被完全裁离 #live 且已收尾的旧轮次一并从 runViews/view.runIds 清理，防止长会话 Map 无限涨
    if (removedRuns.size) {
      const aliveRuns = new Set();
      for (const el of liveEl.children) if (el.dataset?.run) aliveRuns.add(el.dataset.run);
      for (const rid of removedRuns) {
        if (aliveRuns.has(rid)) continue;
        const rv = runViews.get(rid);
        if (rv && !rv.av) { runViews.delete(rid); view.runIds.delete(rid); }
      }
    }
  }
  function onRunEnd(ev) {
    // retired：答完了、只剩后台任务，用户点了停止 / 立即发送把它整轮结束——回答是完整的，不算中断
    const cut = ev.aborted && !ev.retired;
    for (const m of chatEl.querySelectorAll(`.msg[data-run="${CSS.escape(ev.runId)}"]`)) m.dataset.done = ev.failed || cut ? "bad" : "ok";
    if (view.goalClearAfter && view.goalClearAfter.runId === ev.runId) {
      const pending = view.goalClearAfter;
      const sid = pending.sid || ev.sessionId, project = pending.project ?? ev.sessionProject ?? "";
      view.goalClearAfter = null;
      // 发给放弃目标的那一份会话：点放弃之后、收尾前后切到别的会话或同 SID 副本，都不能用当时的视图去发。
      setTimeout(() => {
        if (sid && sessRefInView(sid, project)) return send("/goal clear");
        if (sid) api("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "/goal clear", sessionId: sid, sessionProject: project, cid: newCid(), mode: "auto" }) }).catch((e) => toast(e.message, true));
      }, 300);
    }
    // 这一轮可能是在别的会话里跑完的：权限卡不管当前在看哪条会话都要收掉，游离 DOM 和表单值不能留到页面重载（FIND-007）
    for (const [id, it] of PERMS) if (it.runId === ev.runId && !it.done) permDone(id, "stopped");
    const rv = runViews.get(ev.runId);
    // 不在当前视图里画的一轮（别的会话在后台跑完）：数照样按会话记下，切过去就能看到
    if (!rv) { if (!ev.localCommand && ev.sessionId) { const st = statBits(ev); if (st) statSave(ev.sessionId, st); } if (belongs(ev)) loadSessions(); return; }
    const av = rv.av;
    rv.timer?.stop(ev.at);
    // 实时那份先停；本地命令（/context 等）不算一轮，底栏回到上一轮的数，普通一轮下面再定格
    // 记到这一轮自己的会话头上：正在看的可能是刚认领的另一条草稿（FIND-008）
    if (statRun === ev.runId) { statStop(); statEl.textContent = statLast[ev.sessionId || view.sessionId] || ""; }
    if (ev.sessionId && !view.sessionId && view.runIds.has(ev.runId)) { view.sessionId = ev.sessionId; view.sessionProject = ev.sessionProject || null; draftAdopt(ev.sessionId); adoptPendingModel(); saveUiState(); }
    if (ev.usage?.context_tokens) liveCtx(ev.usage.context_tokens, ev.usage.context_window || state.ctxTotal);

    if (ev.localCommand && ev.resultText) {
      av?.finish();
      if (av?.empty) av.remove();
      const b = mkMsg("sys", t("命令"), liveEl);
      setHtml(b, `<div class="cmd-card"><div class="cmd-name">${esc("/" + ev.localCommand)}</div>${renderMd(ev.resultText)}</div>`);
      if (ev.localCommand === "context") parseContextText(ev.resultText);
      if (ev.localCommand === "model" || ev.localCommand === "effort") { loadSettings(); refreshSessModel(); }
      // 压缩线的刻度在 loadModels 里刷（以前只有切模型才会调它，所以设完要切一次模型才看得到）
      if (ev.localCommand === "autocompact") loadModels();
    } else {
      const bad = !!(ev.failed || ev.isError);
      av?.finish(cut, bad);   // 超时对账可能已经收了气泡，仍要处理迟到的统计和轮次结果。
      if (cut) { av?.note(t("已中断")); agStopAll(ev.at); }
      else if (ev.retired || bad) agStopAll(ev.at);   // 后台子代理随进程一起停了 / 这一轮失败
      const st = statBits(ev, rv.out);
      if (st) { statEl.textContent = st; statSave(ev.sessionId || view.sessionId, st); }
    }
    // 普通一轮出错网关给的是 isError（启动失败才是 failed），两个都要认（审查 #51 第3项）
    if (ev.failed || ev.isError) setStatus(t("失败"), "err");
    else if (cut) setStatus(t("已中断"), "warn");
    else setStatus(t("就绪"), "ok");
    if (rv) srSay(ev.failed || ev.isError ? t("回复出错") : cut ? t("已中断") : t("回复完成"));
    trimLive();
    scrollDown();
    if (typeof busReplay === "boolean" && busReplay) replayEnded = true;
    else loadSessions();
    if (!state.caps?.slashCommands?.length) loadCaps();
    // 一轮收尾：气泡已经画完，runViews 里只留开始时间给历史去重回用；计时器、输出计数和 AssistantView
    // 连同它攥着的工具卡闭包一起放掉，长会话不再一轮压一轮（FIND-042）
    runViews.set(ev.runId, { startedAt: rv.startedAt });
    runSid.delete(ev.runId);
  }

  // ── 忙闲与排队（都以网关为准）──────────────────────────────────────
  // 状态恢复带来的是待确认记录，不是刷新刚产生的改动；仍显示并保留手动 ack。
  // 有新的才弹，替换式提示条始终列出全部 pending；同一事件合并新文件也要再提示。
  const tamperShown = new Set();
  function showTamper(list, restored = false) {
    list = list || [];
    // 网关重启会重用 id；时间和文件内容也参与去重，避免漏掉重启后的事件。
    const key = (e) => JSON.stringify([e.id, e.at, e.src, e.files || []]);
    if (!list.some((e) => !tamperShown.has(key(e)))) return;
    const lines = list.map((e) => {
      const status = restored || tamperShown.has(key(e))
        ? t("历史待确认") : t("新增变动");
      const at = new Date(e.at);
      const time = t("首次记录：{time}", { time: Number.isFinite(at.getTime()) ? at.toLocaleString() : t("时间未知") });
      const files = e.files || [];
      const preview = (items) => items.slice(0, 3).join(", ") + (items.length > 3 ? " …" : "");
      let action;
      if (e.src === "claude") action = t("Claude Code 程序被改过，已拒绝启动；") + preview(files);
      else if (e.src === "app") action = t("应用文件被改过，已按安装包还原：") + preview(files);
      else {
        // runtime 也包含程序快照写回、等待空闲重启等；同一事件可能合并两类文件。
        const config = e.src === "runtime" ? files.filter((f) => /^ccapp-(settings|providers)\.json$/.test(f)) : [];
        const program = files.filter((f) => !config.includes(f));
        const parts = [];
        if (config.length) parts.push(t("配置文件被外部修改，已还原为当前设置：") + preview(config));
        if (program.length) parts.push(t("运行文件被外部修改，已触发恢复保护：") + preview(program));
        action = parts.join(" · ");
      }
      return status + " · " + time + " · " + action;
    });
    for (const e of list) tamperShown.add(key(e));
    console.warn("[tamper]", list);
    const ids = list.map((e) => e.id);
    toastAct(lines.join(" | "), t("知道了"), () => { for (const id of ids) api("/api/tamper/ack?id=" + id, { method: "POST" }).catch(() => {}); });
  }
  // 恢复失败的提示（FIND-041）：网关只在日志里说，界面上以前什么都看不到。同一条只弹一次
  const recoverShown = new Set();
  function showRecoverWarn(list) {
    for (const w of Array.isArray(list) ? list : []) {
      if (!w || typeof w.key !== "string") continue;
      const msg = t(w.key, w.vars || {});
      if (recoverShown.has(msg)) continue;
      recoverShown.add(msg);
      toast(msg, true);
    }
  }
  /** 按网关权威快照补齐前端漏收或已脱节的待确认卡片（断线续传 / run_start 竞态 / 视图重建） */
  function syncLivePerms() {
    if (busReplay || !srv.run || !Array.isArray(srv.run.perms) || !srv.run.perms.length) return;
    const rv = runViews.get(srv.run.id);
    if (rv && !rv.av) return;   // 已收尾的空壳不补画（FIND-042）
    for (const p of srv.run.perms) {
      if (!p || !p.id) continue;
      if (typeof PERM_ANSWERED !== "undefined" && PERM_ANSWERED.has(p.id)) continue;
      const cur = PERMS.get(p.id);
      if (!cur || (!cur.done && (!cur.el || !cur.el.isConnected))) onPermRequest(p.runId ? p : { ...p, runId: srv.run.id });
    }
  }
  function applyState(s) {
    stateRev++;
    showTamper(s.tamper, true);
    showRecoverWarn(s.recoverWarns);
    srv.runs = s.runs || (s.run ? [s.run] : []);
    srv.intr = intrList(s.interrupted);
    srv.queueAll = s.queue || [];
    if (s.maxParallel) srv.max = s.maxParallel;
    pickViewRun();
    if (typeof setPermChip === "function") {
      const wantMode = srv.run?.permMode || ((state?.safeMode || state?.settings?.safeMode) ? "default" : state?.settings?.permissionMode);
      if (wantMode) setPermChip(wantMode);   // 这一轮实际在用的模式，以网关为准（安全通告 GHSA-2w6p）；切离覆盖会话时恢复默认（P1-34）
    }
    refreshPlanActs();
    const busy = isBusy();
    syncPlaceholder();
    syncInterject();
    renderQueue();
    lineageRuns();
    // 别的窗口（或网关那边）已经答掉的，以及网关重启或已结束轮次遗留的未决确认卡全部清理（P1-33）
    const liveRunIds = new Set(srv.runs.map((r) => r && r.id).filter(Boolean));
    const allLivePerms = new Set(srv.runs.flatMap((r) => (r && Array.isArray(r.perms) ? r.perms : [])).map((p) => p && p.id).filter(Boolean));
    const permCutoff = Date.now() - 1500;
    const isHelloSnap = s.type === "hello";
    for (const [id, it] of PERMS) {
      if (it.done || allLivePerms.has(id)) continue;
      if ((isHelloSnap && !liveRunIds.has(it.runId)) || !liveRunIds.has(it.runId) || (it.p?.at || 0) < permCutoff) permDone(id, "gone");
    }
    // 网关权威快照里还在等确认、前端却漏收的卡片补画出来；非续传 hello 马上会 resetView + 整轮重放，留到 endReplay 补齐
    if (!(s.type === "hello" && !s.resume)) syncLivePerms();
    if (busy) setStatus(t("生成中…"), "live");
    else if (srv.run?.idle) setStatus(idleStatus(srv.run.bg), "ok");
    else if (srv.runs.some((r) => !r.idle)) setStatus(t("另有 {n} 个会话在生成", { n: srv.runs.filter((r) => !r.idle).length }), "ok");
    // 别的会话在等你确认：当前视图看不到它的卡片，状态栏和会话列表里提醒
    const elsewhere = srv.runs.filter((r) => r !== srv.run && r.perms && r.perms.length);
    // 还没建会话的（启动前的确认卡）不在会话列表里，指到侧栏的草稿入口——点了会把它们认回新对话页（#171/#172）
    if (elsewhere.length) setStatus(elsewhere.every((r) => !r.sessionId) ? t("有新对话待确认 · 见侧栏「未保存的新对话」") : t("另一个会话在等你确认 · 打开会话列表查看"), "warn");
    // 没有任何一轮在等确认时回「就绪」：权限在别的会话解决后，状态栏以前会一直挂着「等你确认」直到下一轮（0.6.9 审计 195-B.10）。
    // 网关断开时不碰，留给 setConn 的重连提示（195-BB.2）
    else if (srv.connected && !srv.runs.some((r) => r.perms && r.perms.length)
      && !isBusy() && !srv.run?.idle && !srv.runs.some((r) => !r.idle)) setStatus(t("就绪"), "ok");
    askNotice(srv.runs.flatMap((r) => (r.perms || []).map((p) => ({ id: p.id, runId: r.id }))));
    const live = srv.runs.map((r) => (r.sessionId || "") + "@" + (r.sessionProject || "") + (r.perms && r.perms.length ? "!" : "") + (r.idle ? "~" : "")).join(",") + "|" + srv.intr.map((e) => (e.sessionId || "") + "@" + (e.sessionProject || "")).join(",")
      + "|" + srv.queueAll.filter((q) => !q.sessionId).map((q) => q.id).join(",") + "|" + (view.sessionId || "") + "@" + (view.sessionProject || "");
    if (live !== srv.liveKey) { srv.liveKey = live; renderSessions(); }
    renderPermBar();                 // 放最后：有待确认项时状态栏要显示「等你确认」
    renderInterrupted(s.interrupted);
    renderRunStrip();
  }

  /** 网关给的中断记录：列表（旧网关是单条对象或 null） */
  // 答完了、只剩后台任务：任务清零后网关还要等一会儿才收尾（claude 可能接着起一轮），这段时间别显示「在跑（0 个）」（195-P.9）
  function idleStatus(n) { return n > 0 ? t("就绪 · {n} 个后台任务运行中", { n }) : t("就绪 · 后台任务收尾中"); }
  function intrList(v) {
    return (Array.isArray(v) ? v : v ? [v] : []).filter(e => e && e.id)
      .map(e => e.sessionProject || !e.req?.sessionProject ? e : { ...e, sessionProject: e.req.sessionProject });
  }
  /** 上一轮被系统结束（App 连同网关被杀）：每个被打断的会话底部各挂一张卡，给「继续」 */
  function renderInterrupted(list) {
    let el = $("intr-card");
    const all = intrList(list);
    const it = srv.run ? null : all.filter((e) => (e.sessionId ? sessRefInView(e.sessionId, e.sessionProject) : !view.sessionId)).pop();
    if (!it) { el?.remove(); return; }
    const itKey = it.sessionId ? sessRefKey(it.sessionId, it.sessionProject) : "";
    const others = new Set(all.filter((e) => e.sessionId && sessRefKey(e.sessionId, e.sessionProject) !== itKey)
      .map((e) => sessRefKey(e.sessionId, e.sessionProject))).size;
    // 没建会话的一次只挂一张（最新的），处理掉再出下一张：说一声后面还有几条（#172-3）
    const drafts = it.sessionId ? 0 : all.filter((e) => !e.sessionId && e !== it).length;
    if (el && el.dataset.id === it.id && el.dataset.n === others + "/" + drafts && el.parentNode === liveEl) return;
    el?.remove();
    const b = mkMsg("sys", t("已中断"), liveEl);
    el = b.closest(".msg"); el.id = "intr-card"; el.dataset.id = it.id; el.dataset.n = others + "/" + drafts;
    const when = new Date(it.startedAt || it.at).toLocaleString();
    // why: card —— 启动前的确认卡没人答、超时停下的（#171）：claude 根本没起，有会话也只能「重发」，不能「继续」
    // why: unstarted —— 还没起 claude 就被结束了（等确认卡、等桥…，195-P.3）：同样只能「重发」
    const card = it.why === "card", unstarted = it.why === "unstarted", cont = !!it.sessionId && !card && !unstarted;
    // 有副作用、没等到结果的工具（网关记的台账，FIND-039/049）：点「继续」之前就摆在眼前，
    // 让用户先核对文件 / 命令结果，别默认它们没执行
    const side = Array.isArray(it.sideTools) ? it.sideTools.filter((x) => typeof x === "string") : [];
    const sideNote = side.length ? t("中断时有 {n} 项操作状态未知（{list}），继续前请先核对结果。", {
      n: side.length, list: side.slice(0, 6).join("、") + (side.length > 6 ? "…" : "") }) : "";
    setHtml(b, `<p>${esc(card ? t("确认超时（{n} 分钟未响应），本轮未启动（{when}）。", { n: 10, when })
        : unstarted ? t("这一轮还没开始就被结束了（{when} 发的）。", { when })
        // cause：网关分得清的中断原因（195-A.11）。没有就是没打招呼就没了：系统回收、强行停止
        : it.cause === "update" ? t("这一轮没跑完：App 更新时网关重启了（{when} 开始的）。", { when })
        : it.cause === "stop" ? t("这一轮没跑完：网关被关闭或重启了（{when} 开始的）。", { when })
        : t("这一轮没跑完：App 在后台被系统结束了（{when} 开始的）。", { when }))}</p>
      <blockquote>${esc(String(it.text || "").slice(0, 300))}</blockquote>
      <p class="perm-sub">${esc(card || unstarted ? t("Claude 没收到这条消息。点「重发」把它放回输入框。")
        : it.sessionId ? t("已完成进度已保留，点「继续」从断点接着执行。")
        : t("会话还没来得及建立，Claude 没收到这条消息。点「重发」把它放回输入框。"))}</p>
      ${sideNote ? `<p class="perm-sub intr-side">${esc(sideNote)}</p>` : ""}
      ${others ? `<p class="perm-sub">${esc(t("另有 {n} 个会话同时被中断，在会话列表里标着「已中断」。", { n: others }))}</p>` : ""}
      ${drafts ? `<p class="perm-sub">${esc(t("还有 {n} 条没建会话的消息也停下了，处理完这条接着显示下一条。", { n: drafts }))}</p>` : ""}
      <div class="perm-acts"><button class="primary" data-a="go">${esc(cont ? t("继续") : t("重发"))}</button>
      <button data-a="no">${esc(t("忽略"))}</button></div>`);
    b.querySelector(".perm-acts").addEventListener("click", async (e) => {
      const a = e.target.closest("button")?.dataset.a;
      if (!a) return;
      el.remove();
      if (a === "go" && cont) return send(t("上一轮被系统中断了，请从断开的地方接着做完。"));
      if (a === "go") {
        // 重发要按原样发：运行标记里记了当时的项目、钉的模型和汇合来源（0.6.9 审计 195-AA.5）。
        // 面板都在别的段里，用它们的公开设置（view.projectId + paintProjChip / state.pendingModel + refreshSessModel），别另写一套
        const req = it.req || {};
        if (!view.sessionId) {
          if (req.projectId) { view.projectId = req.projectId; saveUiState(); paintProjChip(); }
          if (req.pin) { state.pendingModel = req.pin; refreshSessModel(); }
          if (req.mergeFrom) view.pendingMerge = req.mergeFrom;
        }
        inputEl.value = it.text || "";
        autoGrow(); inputEl.focus();
        draftPersist();   // 程序性放回输入框也要立刻落盘：下一行就把网关那条中断记录 dismiss 掉，进程这时被杀就只剩这份草稿（UIFS-008）
        if (it.textCut) toast(t("原消息太长，只恢复了前 6.5 万字"));
      }
      api("/api/interrupted/dismiss", { method: "POST", body: JSON.stringify({ id: it.id }) }).catch(() => {});
    });
    scrollDown(true);
  }
  const isBusy = () => !!srv.run && !srv.run.idle;
  /** 并行上限满了：和网关 pump 同一口径按进程数算，只剩后台任务的空闲轮次也占着槽（#142-3：以前不算它，
   *  满了却说成「这个会话的上一轮还没结束」，新会话哪来的上一轮） */
  const atCap = () => srv.runs.length >= (srv.max || 3);

  /** 并行多会话：从网关的全部轮次和队列里挑出属于当前视图的 */
  function runInView(r) {
    return sessRefInView(r.sessionId, r.sessionProject) || view.runIds.has(r.id) || (!!r.follow && view.runIds.has(r.follow)) || (!!r.cid && view.cids.has(r.cid));
  }
  function queuedInView(q) {
    if (q.sessionId) return sessRefInView(q.sessionId, q.sessionProject);
    // 网关重启恢复的、还没建会话的那条：界面重载后 runIds/cids 都清了，认不出是哪页的，放到新对话页（审查 B28）。
    // 跟着的那一轮已经结束（确认卡超时、被停掉）的也一样：不然它留在队列里，哪页都看不见、撤不回（#172-2）
    if (!view.sessionId && (q.intr || !(q.follow && srv.runs.some((r) => r.id === q.follow)))) return true;
    return view.runIds.has(q.id) || (!!q.follow && view.runIds.has(q.follow)) || (!!q.cid && view.cids.has(q.cid));
  }
  /** 把属于别的会话的一轮从当前视图摘掉（0.6.9 #191-1）：聚合认回的无会话号草稿在 init 后各自有了会话号，
   *  留在本页会让标题/发送指向 A、停止和正文却是 B。DOM、索引、cid 一起摘，摘完重挑当前轮 */
  function detachRun(runId) {
    view.runIds.delete(runId);
    for (const [cid, rid] of view.cidRuns) if (rid === runId) { view.cidRuns.delete(cid); view.cids.delete(cid); }
    const rv = runViews.get(runId);
    if (rv) {
      rv.timer?.stop();
      if (rv.av?.msgEl && typeof dropCards === "function") dropCards(rv.av.msgEl);
      rv.av?.remove();
      runViews.delete(runId);
    }
    for (const m of chatEl.querySelectorAll(`.msg[data-run="${CSS.escape(runId)}"]`)) {
      if (typeof dropCards === "function") dropCards(m);
      m.remove();
    }
    for (const [id, it] of PERMS) if (it.runId === runId) { it.el?.remove(); PERMS.delete(id); }
    if (srv.run?.id === runId) { srv.run = null; pickViewRun(); }
    renderPermBar(); renderRunStrip(); renderQueue(); syncInterject();
    loadSessions();          // B 已经是独立会话了，让它出现在列表里
  }
  function pickViewRun() {
    srv.run = srv.runs.filter(runInView).sort((a, b) => b.startedAt - a.startedAt)[0] || null;
    srv.queue = srv.queueAll.filter(queuedInView);
  }

  /** 插话键只在「正在跑 + 输入框里有字」时露头 */
  function syncInterject() {
    const has = hasDraft(), stop = isBusy() && !has;
    interjectEl.classList.toggle("hidden", !(isBusy() && has));
    sendEl.classList.toggle("busy", stop);
    // 读屏要跟着变：生成中空输入框时这个键是「停止」（审查 #49 P2-14）
    const lab = stop ? t("停止") : t("发送");
    if (sendEl.getAttribute("aria-label") !== lab) { sendEl.setAttribute("aria-label", lab); sendEl.title = lab; }
  }

  function renderQueue() {
    const q = srv.queue, held = q.filter((it) => it.held);
    queueStrip.classList.toggle("hidden", !q.length);
    const busy = isBusy();
    queueStrip.innerHTML = q.length ? `
      <div class="q-head">
        <span>${held.length
          ? held.some((it) => it.storageHold)
            ? `${t("已暂停")} · ${t("读取历史失败：{msg}", { msg: "I/O" })}`
            : held.some((it) => it.intr)
              ? t("上一轮被系统中断，{n} 条排队的消息已挂起，不会自动发出 · 点 ⚡ 发出", { n: held.length })
              : t("点了停止，{n} 条已挂起，不会自动发出 · 点 ⚡ 发出", { n: held.length })
          : busy ? t("待发 {n} 条 · 当前这一轮结束后依次发出", { n: q.length })
          // 真到并行上限才这么说；否则是这个会话上一轮还挂着（等后台任务 / 收尾），别让人以为开了好几个会话
          : atCap() ? t("同时在跑的会话已到上限（{max} 个），有空位就依次发出 · 待发 {n} 条", { max: srv.max, n: q.length })
          // 答完了、只剩后台任务（比如一条一直开着的隧道），输入又已经关了：不点立即发送就要等到它自己结束
          : srv.run?.sealed ? t("待发 {n} 条 · 后台任务还在跑，这一轮收不进新消息了，要等它结束 · 点「立即发送」会停掉后台任务再发", { n: q.length })
          : t("待发 {n} 条 · 这个会话的上一轮还没完全结束（后台任务在跑或正在收尾），结束后依次发出", { n: q.length })}</span>
        <button class="q-clear">${t("全部清除")}</button>
      </div>
      ${q.map((it) => `
        <div class="msg user qitem${it.held ? " held" : ""}" data-id="${esc(it.id)}">
          <div class="who"><span class="dot"></span>${it.sched ? t("定时任务") : t("你")} · <span class="q-tag">${it.held ? t("已暂停") : t("排队中")}</span></div>
          <div class="bubble" dir="auto">${esc(it.text)}</div>
          <div class="q-acts">
            <button class="q-now" title="${!busy ? t("发出这条") : it.sched ? t("定时任务要单独跑一轮：挪到最前，这一轮结束后马上发出") : t("插话：递进正在跑的这一轮，不打断")}">${t("立即发送")}</button>
            <button class="q-x" title="${t("撤销这条")}">${t("撤销")}</button>
          </div>
        </div>`).join("")}` : "";
    if (q.length) scrollDown();
  }
  queueStrip.addEventListener("click", async (e) => {
    const post = (p, body) => api(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) })
      .catch((err) => toast(err.message, true));
    if (e.target.closest(".q-clear")) return post("/api/queue/clear", { ids: srv.queue.map((it) => it.id) });
    const item = e.target.closest(".qitem");
    if (!item) return;
    if (e.target.closest(".q-x")) return post("/api/queue/remove", { id: item.dataset.id });
    if (e.target.closest(".q-now")) {
      if (srv.run?.sealed && srv.run.bg && !confirm(t("立即发送要先停掉还在跑的 {n} 个后台任务。继续？", { n: srv.run.bg }))) return;
      if (!view.sessionId) view.runIds.add(item.dataset.id);   // 新对话页放行的：跑起来的这一轮 id 就是它，视图跟上
      return post("/api/queue/promote", { id: item.dataset.id });
    }
  });

