  // 0.3.16：项目 / 定时任务也能指定接口；别家的模型清单按需拉一次，缓存在 PJ.pm
  PJ.pm = {};
  PJ.pmGen = 0;
  /** 接口配置变了（设置页保存、受管桥改清单、全局清单重拉）：别家清单缓存作废，下次用到再取；在途的旧响应也不许写回（#143-3） */
  function dropProvModels() { PJ.pm = {}; PJ.pmGen++; }
  // 项目颜色只认 #rrggbb：网关存的时候已经卡过，这里再卡一道，别让旧数据或手改的文件把别的东西塞进 style（审查 v0513b 低-34）
  const pjCol = (c) => (/^#[0-9a-f]{6}$/i.test(c) ? c : "currentColor");
  function provModelsOf(id) {
    if (!id || id === globalProv()) return Promise.resolve(MODELS);
    if (PJ.pm[id]) return Promise.resolve(PJ.pm[id]);
    const g = PJ.pmGen;
    const url = "/api/models?browse=" + encodeURIComponent(id);
    return viewRead(url + ":project", g, () => g === PJ.pmGen, async () => {
      const r = await api(url);
      const ms = r.models || [];
      if (g === PJ.pmGen) { if (r.providers) state.provList = r.providers; PJ.pm[id] = ms; }
      return ms;
    })
      .catch(() => { if (g === PJ.pmGen) PJ.pm[id] = []; return []; });   // 失败也记终态，别让「没缓存 → 再拉 → 回执重画」无限循环
  }
  const usableProvs = () => (state.provList || []).filter((p) => p.usable && !p.hidden);
  const provChoices = (follow, cur) => [["", follow], ...usableProvs().map((p) => [p.id, provLabel(p.id)]),
    ...(cur && !usableProvs().some((p) => p.id === cur) ? [[cur, provLabel(cur)]] : [])];

  // ── 项目页 ──
  // 列表 ↔ 详情的动效：上次画的是哪个详情，变了才放（数据刷新重画不放）；整页刚滑进来时不叠加
  const pgNav = {};
  function navMo(name, cur) {
    const k = cur || "", was = pgNav[name];
    pgNav[name] = k;
    if (was === undefined || was === k || curPage !== name) return;
    const pg = $("pages"); if (pg.classList.contains("mo-in-push") || pg.classList.contains("mo-in-rise")) return;
    const narrow = innerWidth < 680, into = !!k;
    // 回程：内容马上要被重画，先给旧的留个替身 —— 进详情时列表往左退暗（垫在下面），返回时详情往右滑走（盖在上面）
    MO.ghost($("tab-" + name), narrow ? (into ? "back" : "push") : "fade", !(narrow && into));
    MO.play($("tab-" + name), narrow ? (into ? "mo-in-push" : "mo-in-back") : (into ? "mo-in-pane" : "mo-in-pane-back"), 1400);
  }
  async function renderProjects() {
    if (!pageVisible("projects")) return;
    navMo("projects", PJ.cur);
    const box = $("tab-projects");
    if (PJ.cur) return renderProject(box);
    setOv("");
    setPageSub("projects", t("{n} 个", { n: PJ.list.length }));
    const card = (p) => `<button class="pj-card" data-pj="${esc(p.id)}">
        <span class="pj-ct"><span class="pj-fold" style="color:${pjCol(p.color)}">${pi("folder")}</span><b>${esc(p.name)}</b></span>
        <span class="mono muted pj-path">\u200e${esc(p.path)}\u200e</span>
        <span class="muted pj-meta">${esc(t("{n} 个对话", { n: p.sessions || 0 }))} · ${esc(relTime(p.lastAt || p.created))}${p.exists === false ? ` · <span class="pj-gone">${esc(t("目录不在了"))}</span>` : ""}</span></button>`;
    box.innerHTML = pageHead(esc(t("项目")), `<button class="btn sm pj-primary" data-a="new">${pi("plus")}${esc(t("新建项目"))}</button>`) +
      `<p class="pj-lead muted">${esc(t("一个项目 = 一个工作目录，带自己的指令（CLAUDE.md）、默认型号与权限。项目里开的对话都在这个目录里跑。"))}</p>` +
      // 没读成功过：说读取失败、给重试，别显示「还没有项目」让人以为全丢了（审查 E07 / #49 P2-9）
      (!PJ.loaded && PJ.err ? `<div class="panel">${emptyRow(t("项目列表读取失败：{msg}", { msg: PJ.err }))}<div class="row"><button class="btn sm" data-a="pj-retry">${esc(t("重试"))}</button></div></div>` :
      !PJ.loaded ? `<div class="muted">${esc(t("加载中…"))}</div>` :
      // 读成过、这次刷新失败：旧列表照摆，顶上标明并给重试（#49 P2-9 复测）
      (PJ.err ? staleRow(PJ.err, "pj-retry") : "") +
      (PJ.list.length ? `<div class="pj-grid">${PJ.list.map(card).join("")}</div>`
        : `<div class="panel">${emptyRow(t("还没有项目。新建一个，或者把已有的目录收进来。"))}</div>`));
  }
  const staleRow = (msg, act) => `<div class="panel">${emptyRow(t("刷新失败，显示的是上次读到的：{msg}", { msg }))}<div class="row"><button class="btn sm" data-a="${act}">${esc(t("重试"))}</button></div></div>`;
  async function renderProject(box) {
    const id = PJ.cur, visit = pageVisit, seq = PJ.openSeq;
    const live = () => pageVisible("projects", visit) && PJ.cur === id && PJ.openSeq === seq;
    if (!live()) return;
    const d = PJ.detail?.project?.id === id ? PJ.detail : null;
    if (!d) {
      const url = "/api/projects/" + encodeURIComponent(id);
      return viewRead(url, visit + ":" + seq, live, async () => {
        box.innerHTML = pageHead("", "", true) + `<div class="muted">${esc(t("加载中…"))}</div>`;
        let data;
        try { data = await api(url); } catch (e) { if (live()) box.innerHTML = pageHead("", "", true) + `<div class="muted">${esc(e.message)}</div>`; return; }
        if (!live()) return;
        // 指令读不出来时依然禁止覆盖原文（审查 E06）。
        try { const r = await api(url + "/instr"); data.instr = r.text || ""; }
        catch (e) { data.instr = ""; data.instrErr = e.message || "?"; }
        if (live()) { PJ.detail = data; renderProject(box); }
      });
    }
    // 定时任务、模型清单刷新会重画整页：正在改、还没保存的指令草稿接着留着（审查 E03）
    const oldTa = box.querySelector(".pj-instr");
    const keepDraft = oldTa && oldTa.dataset.pid === id && oldTa.value !== (d.instr || "") ? oldTa.value : null;
    const p = d.project;
    setOv(p.name); setPageSub("projects", p.path);
    // 拉回来是空清单（端侧模型删光了）也算拉过：以前按「空 = 没拉过」判断，回执重画又拉，一直循环（#143-2）
    if (!MODELS.length && !PJ.mLoaded) api("/api/models").then((r) => { MODELS = r.models || []; PJ.mLoaded = true; PJ.effLevels = r.effortLevels || []; if (live()) renderProject(box); }).catch(() => {});
    const opt = (v, l, cur) => `<option value="${esc(v)}"${v === (cur || "") ? " selected" : ""}>${esc(l)}</option>`;
    const follow = t("跟随全局");
    // 项目指定了别家：型号清单换成那家的（没拉过先拉，拉回来重画）
    const pms = p.provider && p.provider !== globalProv() ? PJ.pm[p.provider] : MODELS;
    if (!pms) provModelsOf(p.provider).then(() => { if (live()) renderProject(box); });
    const PMS = pms || [];
    const provSel = `<select data-def="provider">${provChoices(follow, p.provider).map(([v, l]) => opt(v, l, p.provider)).join("")}</select>`;
    const modelSel = `<select data-def="model">${opt("", follow, p.model)}${PMS.map((m) => opt(m.id, prettyModel(m.id), p.model)).join("")}${p.model && !PMS.some((m) => m.id === p.model) ? opt(p.model, prettyModel(p.model), p.model) : ""}</select>`;
    const effs = PJ.effLevels && PJ.effLevels.length ? PJ.effLevels : ["low", "medium", "high", "xhigh", "max"];
    const effSel = `<select data-def="effort">${opt("", follow, p.effort)}${effs.map((e) => opt(e, e, p.effort)).join("")}</select>`;
    const permSel = `<select data-def="perm">${opt("", follow, p.perm)}${["default", "acceptEdits", "plan", "auto", "dontAsk"].map((k) => opt(k, t(PERM_SHORT[k]), p.perm)).join("")}</select>`;
    const tasks = ((SC.data && SC.data.tasks) || []).filter((x) => x.projectId === id);
    const files = d.files || [];
    box.innerHTML = pageHead(`<span class="pj-fold" style="color:${pjCol(p.color)}">${pi("folder")}</span>${esc(p.name)}`,
        `<button class="btn sm pj-primary" data-a="chat">${pi("plus")}${esc(t("新对话"))}</button>${kebabBtn("pmenu")}`, true) +
      `<div class="mono muted pj-dpath">${esc(p.path)}${p.exists === false ? ` · <span class="pj-gone">${esc(t("目录不在了"))}</span>` : ""}</div>` +
      `<div class="pj-sec"><span class="grow">${esc(t("对话"))}（${d.sessions.length}）</span></div>
      <div class="panel">${d.sessions.length ? d.sessions.slice(0, 30).map((s) => `<div class="row pj-row" data-sid="${esc(s.id)}"><div class="grow"><div class="t1">${schedSids().has(s.id) ? pi("clock", "pj-ic") : ""}${esc(s.title)}</div><div class="muted pj-sub">${esc(relTime(s.mtime))}</div></div></div>`).join("") : emptyRow(t("还没有对话"))}${d.sessions.length > 30 ? `<div class="row muted pj-sub">${esc(t("还有 {n} 个", { n: d.sessions.length - 30 }))}</div>` : ""}</div>
      <div class="pj-sec"><span class="grow">${esc(t("指令 · CLAUDE.md"))}</span><span class="muted pj-note">${esc(t("每次对话自动带上"))}</span></div>
      ${d.instrErr ? `<div class="muted pj-gone">${esc(t("指令读取失败：{msg}。为免盖掉原文，这里先不让改。", { msg: d.instrErr }))}</div>` : ""}
      <textarea class="pj-field pj-instr" data-pid="${esc(id)}"${d.instrErr ? " readonly" : ""} placeholder="${esc(t("这个项目是什么、怎么构建、有什么规矩…"))}">${esc(d.instr || "")}</textarea>
      <div class="pj-save hidden"><button class="btn sm ghost" data-a="instr-undo">${esc(t("还原"))}</button><button class="btn sm" data-a="instr-save">${esc(t("保存"))}</button></div>
      <div class="pj-sec"><span class="grow">${esc(t("默认设置"))} <span class="muted pj-note">${esc(t("（只管这个项目里新开的对话）"))}</span></span></div>
      <div class="panel">
        ${usableProvs().length > 1 || p.provider ? `<div class="row"><div class="grow"><b>${esc(t("接口"))}</b></div>${provSel}</div>` : ""}
        <div class="row"><div class="grow"><b>${esc(t("型号"))}</b></div>${modelSel}</div>
        <div class="row"><div class="grow"><b>${esc(t("思考强度"))}</b></div>${effSel}</div>
        <div class="row"><div class="grow"><b>${esc(t("权限模式"))}</b></div>${permSel}</div>
        <div class="row"><div class="grow"><b>${esc(t("MCP 服务器"))}</b><div class="muted pj-sub">${d.mcp && d.mcp.length ? esc(t("项目自己的 .mcp.json：{list}", { list: d.mcp.join("、") })) : esc(t("没有 .mcp.json；用的是全局的"))}</div></div></div>
      </div>
      <div class="pj-sec"><span class="grow">${esc(t("文件"))}</span><button class="btn sm ghost" data-a="files">${esc(t("在文件浏览器打开"))}</button></div>
      <div class="panel pj-files">${files.length ? files.slice(0, 12).map((f) => `<div class="row pj-row" data-file="${esc(f.name)}" data-dir="${f.dir ? 1 : ""}"><span class="mono grow">${esc(f.name)}${f.dir ? "/" : ""}</span></div>`).join("") + (files.length > 12 ? `<div class="row"><span class="muted">${esc(t("还有 {n} 项", { n: files.length - 12 }))}</span></div>` : "") : emptyRow(t("（空目录）"))}</div>
      <div class="pj-sec"><span class="grow">${esc(t("记忆"))}</span></div>
      <div class="panel"><div class="row"><div class="grow"><b>${esc(t("{n} 条", { n: (d.memory || []).length }))}</b><div class="muted pj-sub">${esc(t("Claude 在这个项目里记下的事"))}</div></div>${(d.memory || []).length ? `<button class="btn sm ghost" data-a="memory">${esc(t("查看"))}</button>` : ""}</div></div>
      <div class="pj-sec"><span class="grow">${esc(t("定时任务"))}</span><button class="btn sm ghost" data-a="newtask">${pi("plus")}${esc(t("新建"))}</button></div>
      <div class="panel">${tasks.length ? tasks.map((x) => `<div class="row pj-row" data-task="${esc(x.id)}"><div class="grow"><div class="t1">${pi("clock", "pj-ic")}${esc(x.name)}</div><div class="muted pj-sub">${esc(freqText(x.freq))}</div></div><span class="pill ${x.on ? "acc" : ""}">${esc(x.on ? t("开") : t("关"))}</span></div>`).join("") : emptyRow(t("没有"))}</div>`;
    const ta = box.querySelector(".pj-instr");
    const syncSave = () => box.querySelector(".pj-save").classList.toggle("hidden", !!d.instrErr || ta.value === (d.instr || ""));
    ta.addEventListener("input", syncSave);
    if (keepDraft != null) { ta.value = keepDraft; syncSave(); }
    // 新建时选的目录里本来就有 CLAUDE.md，填的指令没写进去：把用户填的内容并进指令框当草稿，
    // 「保存」按钮亮着由他决定要不要合并，别跟着弹窗一起丢掉（0.6.9 审计 195-K.4）
    if (PJ.instrDraft && PJ.instrDraft.id === id) {
      const draft = PJ.instrDraft.text;
      PJ.instrDraft = null;
      if (!d.instrErr && draft) { ta.value = (d.instr ? d.instr.replace(/\n+$/, "") + "\n\n" : "") + draft; syncSave(); }
    }
  }
  function leaveProjectDetail() {
    const box = $("tab-projects");
    // 指令改过还没保存：先问一句，别点返回或按系统返回键就静默丢掉（195-K.7）
    const ta0 = box && box.querySelector(".pj-instr");
    if (ta0 && !ta0.readOnly && ta0.value !== ((PJ.detail && PJ.detail.instr) || "") &&
        !confirm(t("项目指令还没保存，返回会丢掉这次修改。确定返回？"))) return false;
    PJ.cur = null; PJ.detail = null; renderProjects();
    return true;
  }
  $("tab-projects").addEventListener("click", async (e) => {
    const box = $("tab-projects");
    const a = e.target.closest("[data-a]")?.dataset.a;
    if (a === "back") return leaveProjectDetail();
    if (a === "new") return newProjectDlg();
    if (a === "pj-retry") { PJ.err = ""; renderProjects(); return loadProjects(); }
    const card = e.target.closest("[data-pj]"); if (card) return openProject(card.dataset.pj);
    const sid = e.target.closest("[data-sid]"); if (sid) return goSession(sid.dataset.sid);
    const tk = e.target.closest("[data-task]"); if (tk) { SC.openSeq = (SC.openSeq || 0) + 1; SC.cur = tk.dataset.task; SC.detail = null; return openPage("sched"); }
    const p = PJ.detail && PJ.detail.project; if (!p) return;
    if (a === "chat") return newChatIn(p.id);
    if (a === "pmenu") return projMenu(p, e.target.closest("[data-a]"));
    if (a === "files") return openFiles(p.path);
    if (a === "memory") return projectMemoryDlg(p);
    if (a === "newtask") return taskDlg(null, { projectId: p.id });
    const f = e.target.closest("[data-file]");
    if (f) {
      const full = p.path.replace(/\/$/, "") + "/" + f.dataset.file;
      if (f.dataset.dir) return openFiles(full);
      // 项目摘要里只有名字和是不是目录，没有类型：走 openPath 先问一次 stat（APK 直接安装，其余进查看器；#145-1）
      return openPath(full);
    }
    if (a === "instr-undo") { box.querySelector(".pj-instr").value = PJ.detail.instr || ""; box.querySelector(".pj-save").classList.add("hidden"); return; }
    if (a === "instr-save") {
      const btn = e.target.closest("[data-a]");
      const ta = box.querySelector(".pj-instr");
      if (!ta || ta.dataset.pid !== p.id || PJ.detail.instrErr || (btn && btn.disabled)) return;    // 眼前的编辑框必须是这个项目的
      const text = ta.value;
      if (btn) btn.disabled = true;
      try {
        await jsend(`/api/projects/${encodeURIComponent(p.id)}/instr`, { text }, "PUT");
        if (PJ.detail?.project?.id === p.id) {
          PJ.detail.instr = text;
          if (ta.isConnected && ta.value === text) box.querySelector(".pj-save")?.classList.add("hidden");
        }
        toast(t("已保存"));
      }
      catch (err) { toast(err.message, true); }
      finally { if (btn && btn.isConnected) btn.disabled = false; }
    }
  });
  // 长按项目卡片（安卓长按 = contextmenu）：重命名、换颜色、打开目录、删除，和详情页的 ⋯ 是同一份菜单
  $("tab-projects").addEventListener("contextmenu", (e) => {
    const c = e.target.closest(".pj-card[data-pj]"); if (!c) return;
    const p = PJ.list.find((x) => x.id === c.dataset.pj); if (!p) return;
    e.preventDefault(); projMenu(p, c);
  });
  const projectDefWrites = new Map();
  $("tab-projects").addEventListener("change", async (e) => {
    const target = e.target, k = target.dataset.def; const p = PJ.detail && PJ.detail.project; if (!k || !p) return;
    // 换接口时型号一起清掉：旧型号名是给原来那家的
    const patch = k === "provider" ? { provider: target.value, model: "" } : { [k]: target.value };
    // 同一项目按操作顺序写；不同项目互不阻塞。旧回执也不能整对象盖回较新的详情。
    const w = projectDefWrites.get(p.id) || { seq: 0, tail: Promise.resolve() };
    projectDefWrites.set(p.id, w);
    const seq = ++w.seq;
    const post = () => jsend("/api/projects/" + encodeURIComponent(p.id), patch, "PATCH");
    const pending = w.tail.catch(() => {}).then(post);
    w.tail = pending;
    try {
      const r = await pending;
      if (seq !== w.seq) return;
      Object.assign(p, r.project); toast(t("已保存")); loadProjects(); if (k === "provider") renderProject($("tab-projects"));
    }
    catch (err) { if (seq === w.seq) { target.value = p[k] || ""; toast(err.message, true); } }   // 没存上：下拉框回到真正存着的值（审查 E11）
    finally { if (w.tail === pending) projectDefWrites.delete(p.id); }
  });
  function openProject(id) { PJ.openSeq = (PJ.openSeq || 0) + 1; PJ.cur = id; PJ.detail = null; if (curPage !== "projects") openPage("projects"); else { renderProjects(); $("page-body").scrollTop = 0; } }
  /** 在项目里开新对话：换到空白会话，记下项目，发第一条时网关在项目目录里跑 */
  function newChatIn(id) {
    closePage(); closeDrawer();
    newConversation();
    view.projectId = id || null;
    saveUiState();
    paintProjChip();
  }
  function projMenu(p, anchor) {
    popMenu(anchor, [
      { label: t("重命名"), icon: PI.edit, fn: async () => { const n = prompt(t("项目名称"), p.name); if (!n || !n.trim()) return; try { await jsend("/api/projects/" + encodeURIComponent(p.id), { name: n.trim() }, "PATCH"); PJ.detail = null; await loadProjects(); renderProjects(); } catch (e) { toast(e.message, true); } } },
      { label: t("换颜色"), icon: PI.palette, fn: () => popMenu(anchor, PJ.colors.map((c) => ({ label: c, icon: `<circle cx="12" cy="12" r="7" fill="${pjCol(c)}" stroke="none"/>`, fn: async () => { try { await jsend("/api/projects/" + encodeURIComponent(p.id), { color: c }, "PATCH"); PJ.detail = null; await loadProjects(); renderProjects(); } catch (e) { toast(e.message, true); } } }))) },
      { label: t("在文件浏览器打开目录"), icon: PI.folder, fn: () => openFiles(p.path) },
      { label: t("在终端打开这个目录"), icon: PI.term, fn: () => openTermAt(p.path) },
      "hr",
      { label: t("删除项目…"), icon: PI.trash, danger: true, fn: () => deleteProjectDlg(p) },
    ]);
  }
  async function openTermAt(dir) {
    // 显式目录入口：同步之后必须有一个目标目录的终端。列表要等 /api/term/list 回来才知道，
    // 不能拿同步前的本地列表推断（页面重建后本地是空的、网关却还留着别的目录的终端，BUG-G01）
    await openTerm({ cwd: dir });
  }

  // ── 弹层：宽屏居中（宽 560、高不过宽×φ），窄屏整页推入；返回键先关它 ──
  function dlg(title, body, foot) {
    const narrow = innerWidth < 680;
    const o = document.createElement("div");
    o.className = "pj-ov" + (narrow ? " narrow" : "");
    const xb = `<button class="icon-btn" data-close aria-label="${esc(narrow ? t("返回") : t("关闭"))}"><svg viewBox="0 0 24 24">${narrow ? PI.back : PI.x}</svg></button>`;
    o.innerHTML = `<div class="pj-sheet" role="dialog" aria-modal="true" aria-labelledby="pj-title"><div class="pj-shead">${narrow ? xb : ""}<h3 id="pj-title">${esc(title)}</h3>${narrow ? "" : xb}</div>
      <div class="pj-smain">${body}</div><div class="pj-sfoot">${foot}</div></div>`;
    OV.open(o, { kind: "modal", keep: true, cover: true });   // 填了一半的表单，转屏也别丢
    o.addEventListener("click", (e) => {
      if ((e.target === o && !narrow) || e.target.closest("[data-close]")) return OV.close(o);
      const rc = e.target.closest(".pj-rc");
      if (rc && !rc.classList.contains("on")) { rc.parentNode.querySelectorAll(":scope > .pj-rc").forEach((x) => { x.classList.toggle("on", x === rc); x.setAttribute("aria-checked", String(x === rc)); }); rc.parentNode.dispatchEvent(new Event("pick", { bubbles: true })); }
      const sb = e.target.closest(".pj-seg button");
      if (sb) { [...sb.parentNode.children].forEach((b) => b.classList.toggle("on", b === sb)); sb.parentNode.dispatchEvent(new Event("pick", { bubbles: true })); }
    });
    // 单选卡片：Enter / 空格选中，方向键在同组里挪（审查 #52 P2-11）
    o.addEventListener("keydown", (e) => {
      const rc = e.target.closest && e.target.closest(".pj-rc"); if (!rc) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); rc.click(); return; }
      const d = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key]; if (!d) return;
      const all = [...rc.parentNode.querySelectorAll(":scope > .pj-rc")], nx = all[(all.indexOf(rc) + d + all.length) % all.length];
      e.preventDefault(); nx.focus(); nx.click();
    });
    return o;
  }
  const rcards = (name, opts, on) => `<div class="pj-rcs" data-name="${name}" role="radiogroup">${opts.map(([k, l, d]) => `<div class="pj-rc${k === on ? " on" : ""}" data-v="${k}" role="radio" aria-checked="${k === on}" tabindex="0"><span class="pj-dot"></span><div>${esc(l)}${d ? `<small>${d}</small>` : ""}</div></div>`).join("")}</div>`;
  const segOf = (name, opts, on) => `<span class="seg pj-seg" data-name="${name}">${opts.map(([k, l]) => `<button type="button" data-v="${k}" class="${k === on ? "on" : ""}">${esc(l)}</button>`).join("")}</span>`;
  const picked = (o, name) => { const el = o.querySelector(`[data-name="${name}"] > .on`); return el ? el.dataset.v : ""; };
  const frow = (label, inner, hint) => `<div class="pj-frow"><label>${esc(label)}</label>${inner}${hint ? `<div class="pj-hint">${hint}</div>` : ""}</div>`;

  // 同 gw/projects.mjs 的 slugName；重名时网关会再加 -2、-3
  const slugName = (n) => String(n).trim().toLowerCase().replace(/[^a-z0-9一-龥._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
  function newProjectDlg() {
    const ws = PJ.ws || "";
    const o = dlg(t("新建项目"), frow(t("名称"), `<input class="pj-field" id="np-name" value="${esc(t("新项目"))}" autocomplete="off">`) +
      frow(t("目录"), rcards("mode", [
        ["new", t("在工作区新建"), `<span class="mono" id="np-where">${esc(ws + "/" + slugName(t("新项目")))}</span>`],
        ["dir", t("用已有的目录"), esc(t("以前在这个目录里开的对话自动归进来"))],
        ["git", t("从 git 克隆"), esc(t("填仓库地址，克隆到工作区"))],
      ], "new") + `<input class="pj-field mono hidden" id="np-dir" placeholder="${esc(ws + "/…")}" value="${esc(ws + "/")}" autocomplete="off" spellcheck="false">
        <input class="pj-field mono hidden" id="np-url" placeholder="https://github.com/…" autocomplete="off" spellcheck="false">`) +
      frow(t("指令（写进 CLAUDE.md，可留空）"), `<textarea class="pj-field" id="np-instr" placeholder="${esc(t("这个项目是什么、怎么构建、有什么规矩…"))}"></textarea>`),
      `<button class="btn sm ghost" data-close>${esc(t("取消"))}</button><button class="btn sm" id="np-ok">${esc(t("创建"))}</button>`);
    const name = o.querySelector("#np-name");
    const sync = () => {
      const m = picked(o, "mode");
      o.querySelector("#np-dir").classList.toggle("hidden", m !== "dir");
      o.querySelector("#np-url").classList.toggle("hidden", m !== "git");
      o.querySelector("#np-where").textContent = ws + "/" + slugName(name.value);   // 和网关建目录用同一套规则（审查 E13）
      // 已有同名目录时网关会加 -2、-3：停手一会儿问网关实际落在哪，迟到的回执不认
      clearTimeout(whereT); const q = ++whereSeq, v = name.value;
      whereT = setTimeout(async () => {
        try { const r = await api("/api/projects/where?name=" + encodeURIComponent(v)); if (q === whereSeq && o.isConnected) o.querySelector("#np-where").textContent = r.path; } catch {}
      }, 250);
    };
    let whereT = 0, whereSeq = 0;
    o.addEventListener("pick", sync); name.addEventListener("input", sync); sync();
    name.select();
    o.querySelector("#np-ok").addEventListener("click", async (e) => {
      const b = e.currentTarget, mode = picked(o, "mode");
      const body = { name: name.value.trim(), mode, path: o.querySelector("#np-dir").value.trim(), url: o.querySelector("#np-url").value.trim(), instr: o.querySelector("#np-instr").value };
      if (!body.name) return toast(t("项目名不能为空"), true);
      b.disabled = true; b.textContent = mode === "git" ? t("正在克隆…") : t("创建中…");
      try {
        const r = await jsend("/api/projects", body);
        OV.close(o);
        await loadProjects();
        // 选了已有目录、里面本来就有 CLAUDE.md：填的指令没写进去，要说一声，并且别让填的内容跟着弹窗一起丢（0.6.9 审计 195-K.4）
        if (r.instrSkipped && body.instr.trim()) PJ.instrDraft = { id: r.project.id, text: body.instr.trim() };
        toast(r.instrSkipped ? t("项目已创建；目录里已有 CLAUDE.md，填的指令没写进去") : t("已创建项目"));
        openProject(r.project.id);
      }
      catch (err) { b.disabled = false; b.textContent = t("创建"); toast(err.message, true); }
    });
  }
  function deleteProjectDlg(p) {
    const o = dlg(t("删除项目「{n}」", { n: p.name }), rcards("how", [
      ["keep", t("只删项目，目录和对话都留着"), esc(t("对话回到「不在项目里」，目录还在 {p}", { p: p.path }))],
      ["dir", t("连目录一起删"), esc(t("对话进回收站（可恢复），目录直接删掉，不可恢复"))],
    ], "keep"), `<button class="btn sm ghost" data-close>${esc(t("取消"))}</button><button class="btn sm danger-fill" id="dp-ok">${esc(t("删除"))}</button>`);
    o.querySelector("#dp-ok").addEventListener("click", async (e) => {
      const b = e.currentTarget;
      if (b.disabled) return;
      const withDir = picked(o, "how") === "dir";
      if (withDir && !confirm(t("目录 {p} 会被直接删掉，不能恢复。确定？", { p: p.path }))) return;
      b.disabled = true;
      // 删之前记下：聊天区开着的是不是这个项目的对话 / 新对话是不是挂在这个项目上（删完映射就没了）
      const mine = curProject()?.id === p.id;
      try { await api(`/api/projects/${encodeURIComponent(p.id)}${withDir ? "?withDir=1" : ""}`, { method: "DELETE" }); }
      catch (err) { b.disabled = false; return toast(err.message, true); }
      OV.close(o); PJ.cur = null; PJ.detail = null;
      // 连目录删时对话进了回收站：聊天区别再停在这个已删的对话上，换成新对话（群反馈 11-06）；新对话挂着这个项目的也摘掉
      if (mine && (withDir || !view.sessionId)) newConversation();
      await loadProjects(); loadSessions(); renderProjects(); toast(t("已删除项目"));
    });
  }
  function projectMemoryDlg(p) {
    const o = dlg(t("记忆"), `<div class="muted">${esc(t("加载中…"))}</div>`,
      `<button class="btn sm ghost" data-close>${esc(t("关闭"))}</button>`);
    const titleEl = o.querySelector("#pj-title");
    const main = o.querySelector(".pj-smain");
    const foot = o.querySelector(".pj-sfoot");
    const baseUrl = `/api/projects/${encodeURIComponent(p.id)}/memory`;
    let seq = 0, list = null, curText = "";

    const setFoot = (html) => { foot.innerHTML = html; };
    const paintList = () => {
      titleEl.textContent = t("记忆");
      setFoot(`<button class="btn sm ghost" data-close>${esc(t("关闭"))}</button>`);
      const note = `<div class="muted pj-sub pj-mem-note">${esc(t("只读"))} · ${esc(t("Claude 在这个项目里记下的事"))}</div>`;
      if (!list || !list.length) {
        main.innerHTML = note + `<div class="panel">${emptyRow(t("没有"))}</div>`;
        return;
      }
      main.innerHTML = note + `<div class="panel">${list.map((m) =>
        `<div class="row pj-row" data-mem-file="${esc(m.file)}"><div class="grow">` +
        `<div class="t1"><b>${esc(m.isIndex ? m.file : m.name)}</b>${m.isIndex ? ` <span class="pill">${esc(t("索引"))}</span>` : ""}</div>` +
        `<div class="muted pj-sub">${esc([m.isIndex ? "" : m.file, fmtSize(m.size), relTime(m.mtime)].filter(Boolean).join(" · "))}</div>` +
        `</div>${pi("chev", "pj-go")}</div>`).join("")}</div>`;
      main.scrollTop = 0;
    };

    const loadList = async () => {
      const q = ++seq;
      titleEl.textContent = t("记忆");
      main.innerHTML = `<div class="muted">${esc(t("加载中…"))}</div>`;
      setFoot(`<button class="btn sm ghost" data-close>${esc(t("关闭"))}</button>`);
      try {
        const r = await api(baseUrl);
        if (q !== seq || !o.isConnected) return;
        list = r.files || [];
        paintList();
      } catch (err) {
        if (q !== seq || !o.isConnected) return;
        main.innerHTML = `<div class="panel">${emptyRow(err.message)}</div>`;
      }
    };

    const openFile = async (file) => {
      const q = ++seq;
      curText = "";
      titleEl.textContent = file;
      main.innerHTML = `<div class="muted">${esc(t("加载中…"))}</div>`;
      setFoot(`<button class="btn sm ghost pj-try" data-mem-back>${esc(t("返回"))}</button><button class="btn sm ghost" data-close>${esc(t("关闭"))}</button>`);
      try {
        const r = await api(`${baseUrl}?file=${encodeURIComponent(file)}`);
        if (q !== seq || !o.isConnected) return;
        curText = r.text || "";
        titleEl.textContent = r.isIndex ? r.file : r.name;
        const meta = `<div class="muted pj-sub pj-mem-note">${esc([t("只读"), r.file, fmtSize(r.size), relTime(r.mtime)].filter(Boolean).join(" · "))}</div>`;
        // 不传 img 回调：纯只读查看，不加载任何本地或外部图片
        main.innerHTML = meta + (curText.trim() ? `<div class="bubble wn-md pj-mem-md">${renderMd(curText)}</div>` : `<div class="panel">${emptyRow(t("（空）"))}</div>`);
        enhanceMd(main);
        main.scrollTop = 0;
        setFoot(`<button class="btn sm ghost pj-try" data-mem-back>${esc(t("返回"))}</button><button class="btn sm ghost" data-mem-copy>${esc(t("复制"))}</button><button class="btn sm" data-close>${esc(t("关闭"))}</button>`);
      } catch (err) {
        if (q !== seq || !o.isConnected) return;
        main.innerHTML = `<div class="panel">${emptyRow(err.message)}</div>`;
      }
    };

    o.addEventListener("click", async (e) => {
      const row = e.target.closest("[data-mem-file]");
      if (row) return openFile(row.dataset.memFile);
      if (e.target.closest("[data-mem-back]")) { seq++; return list ? paintList() : loadList(); }
      if (e.target.closest("[data-mem-copy]")) {
        try { await copyText(curText); toast(t("已复制")); } catch (err) { toast(err.message, true); }
      }
    });

    loadList();
  }

  // ── 输入栏下的项目标签 + 新会话的项目选择 ──
  function curProject() { return view.sessionId ? pjOfSession(view.sessionId) : pjById(view.projectId); }
  let projForModel;
  function paintProjChip() {
    // 新会话换了项目：项目可能指定了自己的接口 / 型号，模型标签跟着换
    if (!view.sessionId && projForModel !== (view.projectId || null)) { projForModel = view.projectId || null; refreshSessModel(); }
    const el = $("proj-chip"); if (!el) return;
    const p = curProject(), wel = document.documentElement.classList.contains("wel") && !view.sessionId && PJ.list.length > 0;
    el.classList.toggle("hidden", !p && !wel);
    el.classList.toggle("empty", !p);
    const CHEV = '<svg class="pj-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>';
    el.title = p ? p.name : "";
    if (p) el.innerHTML = `<span class="pj-fold" style="color:${pjCol(p.color)}">${pi("folder")}</span><span class="pj-name">${esc(p.name)}</span>${wel ? CHEV : ""}`;
    else if (wel) el.innerHTML = `<span class="pj-fold">${pi("folder")}</span><span class="pj-name">${esc(t("项目"))}</span>${CHEV}`;
  }
  $("proj-chip")?.addEventListener("click", (e) => {
    const p = curProject();
    if (view.sessionId) return p && openProject(p.id);
    popMenu(e.currentTarget, [{ label: t("不放进项目"), icon: view.projectId ? "" : PI.check, fn: () => { view.projectId = null; saveUiState(); paintProjChip(); } },
      ...PJ.list.map((x) => ({ label: x.name, icon: x.id === view.projectId ? PI.check : PI.folder, fn: () => { view.projectId = x.id; saveUiState(); paintProjChip(); } }))], "up");
  });
  // ── 会话：移到项目 ──
  function moveToProject(id, anchor, sourceProject = "") {
    const cur = pjOfSession(id);
    const run = (srv.runs || []).some((r) => r.sessionId === id);
    if (run) return toast(t("这个会话还在跑，等它停下再挪"), true);
    popMenu(anchor, [{ head: t("移到项目（会话记录跟着挪到项目目录）") }, { label: t("不放进项目"), icon: cur ? "" : PI.check, fn: () => mv(null) },
      ...PJ.list.map((p) => ({ label: p.name, icon: cur && cur.id === p.id ? PI.check : PI.folder, fn: () => mv(p.id) }))]);
    async function mv(pid) {
      try {
        const r = await jsend(`/api/sessions/${encodeURIComponent(id)}/move`, { projectId: pid, sourceProject });
        toast(pid ? t("已移到「{n}」", { n: pjById(pid).name }) : t("已移出项目"));
        if (view.sessionId === id && (!view.sessionProject || view.sessionProject === sourceProject)) {
          view.sessionProject = r.project || null;
          view.cwd = r.cwd || (pid ? (pjById(pid)?.path || view.cwd) : (state.settings?.workspace || ""));
          saveUiState();
          paintProjChip();
          refreshSessModel();
        }
        PJ.detail = null;
        if (curPage === "projects" && PJ.cur) renderProjects();
        loadSessions(); loadProjects();
      } catch (err) { toast(err.message, true); }
    }
  }

  // ── 定时任务页 ──
  async function renderSched() {
    navMo("sched", SC.cur);
    const box = $("tab-sched");
    if (SC.cur) return renderTask(box);
    box._taskId = null; box._taskHtml = null;
    setOv("");
    if (!SC.data && SC.err) { box.innerHTML = pageHead(esc(t("定时任务"))) + `<div class="panel">${emptyRow(t("定时任务读取失败：{msg}", { msg: SC.err }))}<div class="row"><button class="btn sm" data-a="sc-retry">${esc(t("重试"))}</button></div></div>`; return; }
    if (!SC.data) { box.innerHTML = pageHead(esc(t("定时任务"))) + `<div class="muted">${esc(t("加载中…"))}</div>`; return; }
    const D = SC.data, tasks = D.tasks || [];
    const on = tasks.filter((x) => x.on), nx = on.map((x) => x.nextAt).filter(Boolean).sort((a, b) => a - b)[0];
    setPageSub("sched", t("{n} 个开着", { n: on.length }) + (nx ? " · " + t("下次 {w}", { w: whenText(nx) }) : ""));
    const byId = (id) => tasks.find((x) => x.id === id);
    const missed = (D.missed || []).map((m) => { const x = byId(m.taskId); return x ? `<div class="sc-missed">${pi("clock")}<div class="grow"><b>${esc(t("错过 1 次："))}</b>${esc(t("「{n}」{w}", { n: x.name, w: whenText(m.at) }))}</div>
        <button class="btn sm" data-missed="run" data-id="${esc(m.taskId)}" data-at="${m.at}">${esc(t("立即补跑"))}</button><button class="btn sm ghost" data-missed="skip" data-id="${esc(m.taskId)}" data-at="${m.at}">${esc(t("忽略"))}</button></div>` : ""; }).join("");
    const list = tasks.filter((x) => SC.flt === "all" || (SC.flt === "on" ? x.on : !x.on));
    const running = new Set(D.running || []);
    const blocked = new Set(D.allowLogin ? [] : D.loginTasks || []);    // 要用订阅账户、开关又没开：到点会跳过
    const row = (x) => {
      const p = x.projectId && pjById(x.projectId);
      const last = running.has(x.id) ? `<span class="pill acc">${esc(t("在跑"))}</span>` : x.last ? `<span class="pill ${x.last.st === "ok" ? "ok" : x.last.st === "err" ? "err" : ""}">${x.last.st === "ok" ? pi("check") : x.last.st === "err" ? pi("x") : ""}${esc(whenText(x.last.at))}</span>` : `<span class="pill">${esc(t("没跑过"))}</span>`;
      const lk = blocked.has(x.id) ? `<span class="pill err">${esc(t("订阅账户 · 不会跑"))}</span>` : x.projectId && !p && PJ.list.length ? `<span class="pill err">${esc(t("项目已删除 · 不会跑"))}</span>` : "";
      return `<div class="row pj-row" data-task="${esc(x.id)}"><div class="grow"><div class="t1">${esc(x.name)}</div>
        <div class="muted pj-sub">${esc(freqText(x.freq))}${p ? " · " + pjMark(p) : ""} · ${esc(x.on ? (x.nextAt ? t("下次 {w}", { w: whenText(x.nextAt) }) : t("不会再跑")) : t("已关"))}</div></div>${lk}${last}${swHtml(x.on, `data-sw="${esc(x.id)}" aria-label="${esc(t("开关"))}"`)}</div>`;
    };
    const b = D.budget || {}, daily = b.daily || 0, today = b.today || 0, m = b.month || {};
    const pct = daily ? Math.min(100, today / daily * 100) : 0;
    box.innerHTML = pageHead(esc(t("定时任务")), `<button class="btn sm pj-primary" data-a="new">${pi("plus")}${esc(t("新建"))}</button>`) + missed + (SC.err ? staleRow(SC.err, "sc-retry") : "") +
      `<div class="sc-note">${esc(t("到点在指定目录自动运行，结果存为会话；无人值守期间需确认的操作自动拒绝，错过任务按各任务策略处理。"))}</div>` +
      (tasks.length ? `<div class="seg-scroll">${segOf("flt", [["all", t("全部")], ["on", t("开着的")], ["off", t("关着的")]], SC.flt)}</div>` : "") +
      `<div class="panel">${list.length ? list.map(row).join("") : emptyRow(tasks.length ? t("没有") : t("还没有定时任务。比如每天早上让它看一眼 CI。"))}</div>
      <div class="pj-sec"><span class="grow">${esc(t("花费与额度"))}</span></div>
      <div class="panel"><div class="row"><div class="grow"><b>${esc(daily ? t("今天 {a} / 每日上限 {b}", { a: costText(today), b: costText(daily) }) : t("今天 {a} · 不设每日上限", { a: costText(today) }))}</b>
          ${daily ? `<div class="bar-mini"><i style="width:${pct.toFixed(1)}%"></i></div>` : ""}<div class="muted pj-sub">${esc(t("达上限后跳过当日剩余任务（仅统计官方接口费用，第三方调用不计入）。"))}</div></div><button class="btn sm ghost" data-a="budget">${esc(t("改上限"))}</button></div>
        <div class="row"><div class="grow"><b>${esc(t("本月 {c} · 跑了 {n} 次", { c: costText(m.cost || 0), n: m.runs || 0 }))}</b><div class="muted pj-sub">${esc(t("成功 {a} · 失败 {b} · 跳过 {c}", { a: m.ok || 0, b: m.err || 0, c: m.skip || 0 }))}</div></div></div></div>
      <div class="pj-sec"><span class="grow">${esc(t("订阅账户"))}</span></div>
      <div class="panel"><div class="row"><div class="grow"><b>${esc(t("允许用订阅账户跑"))}</b><div class="muted pj-sub">${esc(t("个人订阅默认禁用定时任务；开启前请确认符合上游服务条款（API Key 不受限）。"))}</div>
          ${blocked.size ? `<div class="muted pj-sub warn">${esc(t("{n} 个任务会用订阅账户，现在不会跑", { n: blocked.size }))}</div>` : ""}</div>${swHtml(!!D.allowLogin, `data-swlogin="1" aria-label="${esc(t("允许用订阅账户跑"))}"`)}</div></div>
      <div class="pj-sec"><span class="grow">${esc(t("叫醒"))}</span></div>
      <div class="panel"><div class="row"><div class="grow"><b>${esc(t("App 活着就准点跑"))}</b><div class="muted pj-sub">${esc(t("计时在网关里：App 开着或在后台运行时到点就跑；被系统清掉、关机时会错过，下次打开按任务的「错过了」设置处理。"))}</div></div></div>
        <div class="row"><div class="grow"><b>${esc(t("后台运行"))}</b><div class="muted pj-sub">${esc(t("锁屏后要能接着跑完，得允许后台运行、不被省电策略冻结"))}</div></div><button class="btn sm ghost" data-a="bgset">${esc(t("去设置"))}</button></div></div>`;
  }
  async function renderTask(box) {
    const id = SC.cur;
    const d = SC.detail?.task.id === id ? SC.detail : null;
    if (!d) {
      const visit = pageVisit, seq = SC.openSeq, url = "/api/sched/" + encodeURIComponent(id);
      const live = () => pageVisible("sched", visit) && SC.cur === id && SC.openSeq === seq;
      return viewRead(url, visit + ":" + seq, live, async () => {
        if (box._taskId !== id) { box.innerHTML = pageHead("", "", true) + `<div class="muted">${esc(t("加载中…"))}</div>`; box._taskId = null; }
        box._taskHtml = null;   // 详情刚失效，按钮要在新快照回来后重绑
        let data;
        try { data = await api(url); }
        catch (e) {
          if (live()) {
            toast(t("任务详情读取失败：{msg}", { msg: e.message }), true);
            if (box._taskId !== id || e.status === 404) { SC.cur = null; renderSched(); }
          }
          return;
        }
        if (live()) { SC.detail = data; renderTask(box); }
      });
    }
    const x = d.task, p = x.projectId && pjById(x.projectId);
    setOv(x.name); setPageSub("sched", freqText(x.freq));
    const pauseNow = x.skipNext ? "skip" : x.pausedUntil > Date.now() ? "until" : "none";
    const yes = (b) => b ? t("是") : t("否");
    const kv = [
      // 项目删了不能显示成「工作区」：任务到点会跳过，要重新选项目（#178-7）
      [t("在哪"), p ? pjMark(p) : x.projectId ? `<span class="pj-gone">${esc(t("项目已删除：到点会跳过，编辑任务重新选个项目"))}</span>` : esc(t("工作区"))],
      [t("会话"), esc(x.session === "same" ? t("接着同一个对话（带着上次的上下文）") : t("每次新开一个对话"))
        + (x.session === "same" && x.lostSid ? ` <span class="pj-gone">${esc(t("原来接着的对话已经删了，下次新开一个"))}</span>` : "")],
      [t("型号"), esc([x.model ? prettyModel(x.model) : t("跟随项目 / 全局"), x.effort].filter(Boolean).join(" · "))],
      [t("权限"), esc((x.perm === "proj" ? t("可以改项目目录里的文件") : x.perm === "custom" ? t("只允许：{l}", { l: x.tools || "—" }) : t("只读")) + t("；要问你的操作一律当作拒绝"))],
      [t("条件"), esc([x.cond && x.cond.wifi ? t("只在 Wi-Fi 下") : "", x.cond && x.cond.charging ? t("只在充电时") : "", x.cond && x.cond.battery ? t("电量低于 {p}% 跳过", { p: x.cond.battery }) : ""].filter(Boolean).join(" · ") || t("连着网就跑"))],
      [t("撞上别的对话"), esc({ queue: t("排队等它跑完"), skip: t("跳过这次"), run: t("照跑（占一个并行名额）") }[x.busy] || "")],
      [t("上限"), esc([x.limitCost ? costText(x.limitCost) : t("花费不限"), t("{n} 分钟", { n: x.limitMin || 15 })].join(" · "))],
      [t("失败"), esc(x.retry ? t("重试 {n} 次", { n: x.retry }) : t("不重试"))],
      [t("错过"), esc({ ask: t("下次打开问我"), run: t("开机后立刻补跑一次"), skip: t("跳过") }[x.missed] || "")],
      [t("通知"), esc({ all: t("每次都通知"), fail: t("只在失败时"), found: t("只在有发现时（回复不是「{q}」）", { q: x.quiet || "—" }), none: t("不通知") }[x.notify] || "")],
      [t("结果存成对话"), esc(yes(x.saveSession !== false))],
      [t("有效期"), esc(x.freq && x.freq.kind === "once" ? t("跑完自动关") : x.until && x.until.kind === "date" && x.until.date ? t("到 {d} 为止", { d: x.until.date }) : x.until && x.until.kind === "count" ? t("跑满 {n} 次就关（已跑 {m} 次）", { n: +x.until.count || 1, m: x.runsDone || 0 }) : t("一直有效"))],
    ];
    const runs = (d.runs || []).filter((r) => SC.rflt === "all" || r.st !== "ok");
    const html = pageHead(esc(x.name), `<button class="btn sm ghost" data-a="edit">${pi("edit")}${esc(t("编辑"))}</button>${kebabBtn("tmenu")}`, true) +
      `<div class="panel"><div class="row"><div class="grow"><b>${esc(x.on ? t("开着") : t("关着"))}</b><div class="muted pj-sub">${esc(freqText(x.freq))} · ${esc(x.on ? (x.nextAt ? t("下次 {w}", { w: whenText(x.nextAt) }) : t("不会再跑")) : t("不会自己跑"))}</div></div>${swHtml(x.on, `data-sw="${esc(x.id)}"`)}</div>
        <div class="row"><div class="grow"><b>${esc(t("暂停一阵"))}</b><div class="muted pj-sub">${esc(pauseNow === "until" ? t("暂停到 {w}，到时间自动恢复", { w: whenText(x.pausedUntil) }) : t("到时间自动恢复"))}</div></div>
          <select data-pause>${[["none", t("不暂停")], ["skip", t("跳过下一次")], ["1d", t("暂停 1 天")], ["1w", t("暂停 1 周")], ...(pauseNow === "until" ? [["until", t("暂停中")]] : [])].map(([k, l]) => `<option value="${k}"${k === pauseNow ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></div></div>
      <div class="pj-sec"><span class="grow">${esc(t("要做的事"))}</span></div><div class="panel sc-prompt">${esc(x.prompt)}</div>
      <div class="pj-sec"><span class="grow">${esc(t("怎么跑"))}</span></div>
      <div class="panel sc-kvp"><dl class="sc-kv">${kv.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl></div>
      <div class="pj-sec"><span class="grow">${esc(t("运行记录"))}</span>${segOf("rflt", [["all", t("全部")], ["bad", t("没成的")]], SC.rflt)}<button class="btn sm" data-a="run"${d.running ? " disabled" : ""}>${pi("play")}${esc(d.running ? t("在跑…") : t("立刻跑一次"))}</button></div>
      <div class="panel">${runs.length ? runs.map((r, i) => `<div class="row pj-row"${r.sid && !r.trial ? ` data-sid="${esc(r.sid)}"` : r.full ? ` data-full="${i}"` : ""}>${stIcon(r.st)}<div class="grow"><div class="t1">${esc(r.msg || "—")}</div><div class="muted pj-sub">${esc([whenText(r.at), r.dur ? durText(r.dur) : "", r.st !== "skip" ? costText(r.cost || 0) : "", r.trial ? t("试跑") : "", r.attempt ? t("第 {n} 次重试", { n: r.attempt }) : ""].filter(Boolean).join(" · "))}</div></div>${r.sid ? pi("chev", "pj-go") : ""}</div>`).join("") : emptyRow(t("还没跑过"))}${d.runsTotal > (d.runs || []).length ? `<div class="row muted pj-sub">${esc(t("只列出最近 {n} 次，一共跑过 {m} 次", { n: (d.runs || []).length, m: d.runsTotal }))}</div>` : ""}</div>`;
    // 轮询没改内容就保留原节点；有变化时也只把同一次运行的全文展开态带过去。
    const key = JSON.stringify([id, html, runs.map((r) => [r.at, r.attempt, r.full])]);
    if (box._taskId === id && box._taskHtml === key) return;
    const opened = box._taskId === id ? [...box.querySelectorAll("[data-full]")]
      .filter((r) => r.querySelector(".sc-full")).map((r) => r._run) : [];
    const scroll = $("page-body").scrollTop;
    box.innerHTML = html; box._taskId = id; box._taskHtml = key;
    for (const row of box.querySelectorAll("[data-full]")) {
      const run = runs[+row.dataset.full]; row._run = run;
      if (opened.some((r) => r && r.at === run.at && r.attempt === run.attempt && r.full === run.full)) appendRunFull(row, run);
    }
    $("page-body").scrollTop = scroll;
  }
  function appendRunFull(row, run) {
    const full = document.createElement("div"); full.className = "sc-full"; full.innerHTML = renderMd(run.full);
    row.querySelector(".grow").appendChild(full);
  }
  $("tab-sched").addEventListener("click", async (e) => {
    if (e.target.closest("input.sw")) return;       // 开关走 change
    const a = e.target.closest("[data-a]")?.dataset.a;
    if (a === "back") { SC.cur = null; SC.detail = null; renderSched(); $("page-body").scrollTop = 0; return; }
    if (a === "new") return taskDlg(null);
    if (a === "sc-retry") { SC.err = ""; renderSched(); return loadSched(); }
    if (a === "bgset") return openPage("settings", "run");
    if (a === "budget") {
      const D = SC.data || {}, cur = (D.budget && D.budget.daily) || 0;
      const v = prompt(t("每日上限（美元，0 = 不设）。定时任务当天累计花费到这里就跳过其余任务。"), String(cur));
      if (v == null) return;
      try { await jsend("/api/sched/budget", { daily: +v || 0 }, "PUT"); loadSched(true); } catch (err) { toast(err.message, true); }
      return;
    }
    const ms = e.target.closest("[data-missed]");
    if (ms) {
      if (ms.disabled) return;
      ms.disabled = true;
      try {
        await jsend("/api/sched/missed", { taskId: ms.dataset.id, at: +ms.dataset.at, act: ms.dataset.missed });
        toast(ms.dataset.missed === "run" ? t("已开始补跑") : t("已忽略本次"));
      } catch (err) { toast(err.message, true); }
      finally { if (ms.isConnected) ms.disabled = false; }
      return loadSched(true);
    }
    const sid = e.target.closest("[data-sid]"); if (sid) return goSession(sid.dataset.sid);
    // 没存成对话的那几次：结果只在运行记录里，点开看全文（#173-2）
    const fr = e.target.closest("[data-full]");
    if (fr && !e.target.closest(".sc-full")) {
      const old = fr.querySelector(".sc-full");
      if (old) return old.remove();
      const r = ((SC.detail && SC.detail.runs) || []).filter((x) => SC.rflt === "all" || x.st !== "ok")[+fr.dataset.full];
      if (!r || !r.full) return;
      appendRunFull(fr, r);
      return;
    }
    const tk = e.target.closest("[data-task]"); if (tk && !SC.cur) { SC.openSeq = (SC.openSeq || 0) + 1; SC.cur = tk.dataset.task; SC.detail = null; renderSched(); $("page-body").scrollTop = 0; return; }
    const d = SC.detail; if (!d || d.task.id !== SC.cur) return;
    if (a === "edit") return taskDlg(d.task);
    if (a === "run") return runTaskNow(d.task, false, e.target.closest("[data-a]"));
    if (a === "tmenu") return taskMenu(d.task, e.target.closest("[data-a]"));
  });
  // 页面上的分段（筛选）不在弹层里：自己处理
  $("tab-sched").addEventListener("click", (e) => {
    const sb = e.target.closest(".pj-seg button"); if (!sb) return;
    const name = sb.parentNode.dataset.name;
    if (name === "flt") { SC.flt = sb.dataset.v; renderSched(); }
    if (name === "rflt") { SC.rflt = sb.dataset.v; renderSched(); }
  });
  $("tab-sched").addEventListener("change", async (e) => {
    const sl = e.target.closest("[data-swlogin]");
    if (sl) {
      if (sl.checked && !confirm(t("用订阅账户跑定时任务？\n\n定时任务会在没人看着的时候自动跑。无人值守使用以 Anthropic 条款为准，请自己确认你的用法符合条款；条款以后收紧，这一项可能要关掉。"))) { sl.checked = false; return; }
      try { await jsend("/api/sched/allow-login", { on: sl.checked }, "PUT"); toast(sl.checked ? t("已允许用订阅账户跑定时任务") : t("已关闭：订阅账户不跑定时任务")); }
      catch (err) { sl.checked = !sl.checked; toast(err.message, true); }
      return loadSched(true);
    }
    const sw = e.target.closest("[data-sw]");
    if (sw) {
      const id = sw.dataset.sw, on = sw.checked;
      try {
        const r = await jsend("/api/sched/" + encodeURIComponent(id), { on }, "PATCH");
        toast(on ? t("已打开：{f}", { f: freqText(r.task.freq) }) : t("已关掉"));
        if (SC.detail?.task?.id === id) SC.detail.task = { ...SC.detail.task, ...r.task };
      } catch (err) {
        if (sw.isConnected) sw.checked = !on;
        toast(err.message, true);
      }
      return loadSched(true);
    }
    const ps = e.target.closest("[data-pause]");
    if (ps && SC.detail?.task && ps.value !== "until") {
      const id = SC.detail.task.id, mode = ps.value;
      try {
        const r = await jsend(`/api/sched/${encodeURIComponent(id)}/pause`, { mode });
        if (SC.detail?.task?.id === id) { SC.detail.task = { ...SC.detail.task, ...r.task }; renderSched(); }
        loadSched(true);
      } catch (err) {
        toast(err.message, true);
        if (SC.detail?.task?.id === id) { $("tab-sched")._taskHtml = null; renderSched(); }
      }
    }
  });
  async function runTaskNow(x, trial, btn) {
    // 请求在途时按钮先禁掉：连点会跑两次、花两份钱（审查 E05；网关也会拒绝重复的）
    if (btn) { if (btn.disabled) return; btn.disabled = true; }
    try {
      const r = await jsend(`/api/sched/${encodeURIComponent(x.id)}/run`, { trial: !!trial });
      if (!r.ok) throw new Error(t("没能开始（条件不满足或今天的额度用完了，看运行记录）"));
      toast(r.queued ? t("有别的对话在跑：已排队，轮到了就跑") : trial ? t("试跑开始：不计入记录，结果在新对话里") : t("已开始：会话出现在「最近」里，跑完按设置通知"));
    }
    catch (err) { toast(err.message, true); }
    if (btn) btn.disabled = false;
    SC.detail = null; setTimeout(loadSched, 800); if (SC.cur) setTimeout(renderSched, 900);
  }
  function taskMenu(x, anchor) {
    popMenu(anchor, [
      { label: t("立刻跑一次"), icon: PI.play, fn: () => runTaskNow(x) },
      { label: t("编辑"), icon: PI.edit, fn: () => taskDlg(x) },
      { label: t("复制一份"), icon: PI.copy, fn: () => taskDlg({ ...x, id: null, name: x.name + " " + t("（副本）") }) },
      { label: t("导出 JSON（复制到剪贴板）"), icon: SM.export, fn: () => { const { id, last, runs, nextAt, lastFiredAt, runsDone, created, lastSid, lostSid, ...rest } = x; copyText(JSON.stringify(rest, null, 2)); toast(t("已复制")); } },
      "hr",
      { label: t("删除"), icon: PI.trash, danger: true, fn: async () => {
        if (!confirm(t("删除定时任务「{n}」？它的运行记录在界面上就看不到了，存下的对话不受影响。", { n: x.name }))) return;
        try { await api("/api/sched/" + encodeURIComponent(x.id), { method: "DELETE" }); SC.cur = null; SC.detail = null; await loadSched(true); renderSched(); toast(t("已删除")); } catch (err) { toast(err.message, true); }
      } },
    ]);
  }

  // ── 新建 / 编辑定时任务 ──
  function taskDlg(x, preset) {
    const edit = !!(x && x.id);
    const v = Object.assign({ name: "", prompt: "", projectId: null, freq: { kind: "daily", time: "09:00" }, session: "new", perm: "ro", tools: "", model: "", effort: "",
      cond: { wifi: false, charging: false, battery: 0 }, busy: "queue", limitCost: 0, limitMin: 15, retry: 0, missed: "ask", notify: "all", quiet: "", saveSession: true, carryLast: false, until: { kind: "ever" } }, x || {}, preset || {});
    // 「仅一次」的默认日期是本地日历的明天：toISOString() 是 UTC，东八区凌晨会算成今天（0.6.10 审计 197-5.12）
    const dtm = new Date(); dtm.setDate(dtm.getDate() + 1);
    const dstr = dtm.getFullYear() + "-" + String(dtm.getMonth() + 1).padStart(2, "0") + "-" + String(dtm.getDate()).padStart(2, "0");
    const f = Object.assign({ time: "09:00", days: [1], day: 1, hours: 2, from: "08:00", to: "23:00", date: dstr, cron: "30 8 * * 1-5" }, v.freq);
    const opt = (val, l, cur) => `<option value="${esc(val)}"${String(val) === String(cur) ? " selected" : ""}>${esc(l)}</option>`;
    // 已存的值不在预设选项里（接口或旧版本存下的，比如每隔 24 小时、重试 3 次）：补成一项，别一打开编辑就悄悄改掉（审查 E12）
    const sel = (id, opts, cur) => `<select id="${id}">${opts.concat(cur !== "" && cur != null && !opts.some(([a]) => String(a) === String(cur)) ? [[cur, String(cur)]] : []).map(([a, b]) => opt(a, b, cur)).join("")}</select>`;
    const line = (label, ctl, sub) => `<div class="row"><div class="grow"><b>${esc(label)}</b>${sub ? `<div class="muted pj-sub">${esc(sub)}</div>` : ""}</div>${ctl}</div>`;
    const tm = (id, val) => `<input class="pj-field pj-time" type="time" id="${id}" value="${esc(val)}">`;
    // 整句交给翻译，控件按占位符嵌进去（各语言语序不同）
    const tpl = (str, ctl) => str.split(/(\{\w+\})/).map((x) => /^\{\w+\}$/.test(x) && ctl[x.slice(1, -1)] != null ? ctl[x.slice(1, -1)] : esc(x)).join("");
    const FREQ = {
      daily: () => `<div class="pj-inline">${tpl(t("每天 {time}"), { time: tm("f-time", f.time) })}</div>`,
      weekly: () => `<div class="pj-days">${[1, 2, 3, 4, 5, 6, 7].map((d) => `<button type="button" data-day="${d}" class="${(f.days || []).includes(d) ? "on" : ""}">${esc(dayShort(d))}</button>`).join("")}</div><div class="pj-inline">${tpl(t("这几天的 {time}"), { time: tm("f-time", f.time) })}</div>`,
      monthly: () => `<div class="pj-inline">${tpl(t("每月 {day} 的 {time}"), { day: sel("f-day", [...Array.from({ length: 28 }, (_, i) => [i + 1, t("{n} 号", { n: i + 1 })]), ["last", t("最后一天")]], f.day), time: tm("f-time", f.time) })}</div>`,
      every: () => `<div class="pj-inline">${tpl(t("每隔 {h} 小时，只在 {a} 到 {b} 之间"), { h: sel("f-hours", [1, 2, 3, 4, 6, 8, 12].map((h) => [h, String(h)]), f.hours), a: tm("f-from", f.from), b: tm("f-to", f.to) })}</div>`,
      once: () => `<div class="pj-inline"><input class="pj-field pj-date" type="date" id="f-date" value="${esc(f.date)}"> ${tm("f-time", f.time)}</div><div class="pj-hint">${esc(t("跑完自动关掉。"))}</div>`,
      cron: () => `<div class="pj-inline"><input class="pj-field mono" id="f-cron" value="${esc(f.cron)}" spellcheck="false" style="width:13em"></div><div class="pj-hint">${esc(t("标准五段式 cron：分 时 日 月 周。"))}</div>`,
    };
    const models = MODELS.length ? MODELS : [];
    const effs = PJ.effLevels && PJ.effLevels.length ? PJ.effLevels : ["low", "medium", "high", "xhigh", "max"];
    const cost = [0, 0.1, 0.3, 0.5, 1, 2, 5];
    // 任务所属项目被删了：下拉里补一条，保存时别把 projectId 悄悄清成 null 改成工作区跑（195-K.2）
    const projOpts = [["", t("工作区")], ...PJ.list.map((p) => [p.id, t("项目：{n}", { n: p.name })])];
    if (v.projectId && !PJ.list.some((p) => p.id === v.projectId)) projOpts.push([v.projectId, t("已删除的项目（{id}）", { id: v.projectId })]);
    const body = frow(t("名称"), `<input class="pj-field" id="t-name" value="${esc(v.name)}" placeholder="${esc(t("比如：每天早上看 CI"))}" autocomplete="off">`) +
      frow(t("要 Claude 做什么"), `<textarea class="pj-field" id="t-prompt" placeholder="${esc(t("写清楚做什么、做完怎么交代。没人在旁边：它不能问你问题。"))}">${esc(v.prompt)}</textarea>`,
        esc(t("想「没事就别吵我」：让它没发现时只回一句固定的话（比如「全绿」），下面的通知选「只在有发现时」。"))) +
      frow(t("在哪跑"), sel("t-proj", projOpts, v.projectId || "")) +
      frow(t("什么时候"), `<div class="seg-scroll">${segOf("kind", [["daily", t("每天")], ["weekly", t("每周")], ["monthly", t("每月")], ["every", t("每隔几小时")], ["once", t("仅一次")], ["cron", t("自定义")]], f.kind)}</div><div class="pj-sub-form" id="t-freq">${FREQ[f.kind]()}</div><div class="pj-hint" id="t-next"></div>`) +
      frow(t("会话"), rcards("session", [["new", t("每次新开一个对话"), esc(t("互不干扰；结果一次一个，好翻"))], ["same", t("接着同一个对话"), esc(t("带着上次的上下文（适合「和上次比有什么变化」）；越跑越长，会自动压缩"))]], v.session)) +
      frow(t("权限"), rcards("perm", [["ro", t("只读"), esc(t("能看文件、跑查询类命令，不改任何东西（先这样试几天）"))], ["proj", t("可以改项目目录里的文件"), esc(t("目录外的写入、安装软件、删除等一律当作拒绝"))], ["custom", t("自己挑允许的工具"), esc(t("比如只允许 Bash(git *) 和 WebFetch；其余一律拒绝"))]], v.perm) +
        `<input class="pj-field mono${v.perm === "custom" ? "" : " hidden"}" id="t-tools" value="${esc(v.tools || "")}" placeholder="Bash(git *),WebFetch,Read" spellcheck="false">`) +
      `<button type="button" class="pj-col" data-col aria-expanded="false">${pi("chev")}${esc(t("更多设置"))}</button><div class="pj-colbody hidden">` +
      frow(t("型号"), `<div class="panel">${usableProvs().length > 1 || v.provider ? line(t("接口"), sel("t-prov", provChoices(t("跟随项目 / 全局"), v.provider), v.provider || "")) : ""}${line(t("型号"), sel("t-model", [["", t("跟随项目 / 全局")], ...models.map((m) => [m.id, prettyModel(m.id)]), ...(v.model && !models.some((m) => m.id === v.model) ? [[v.model, prettyModel(v.model)]] : [])], v.model || ""))}${line(t("思考强度"), sel("t-effort", [["", t("跟随项目 / 全局")], ...effs.map((e) => [e, e])], v.effort || ""))}</div>`) +
      frow(t("条件（不满足就跳过这次，记一笔）"), `<div class="panel">${line(t("只在 Wi-Fi 下"), swHtml(v.cond.wifi, 'id="t-wifi"'))}${line(t("只在充电时"), swHtml(v.cond.charging, 'id="t-chg"'))}${line(t("电量低于多少就跳过"), sel("t-bat", [[0, t("不管")], [15, "15%"], [30, "30%"], [50, "50%"]], v.cond.battery || 0))}</div>`) +
      frow(t("到点时有别的对话在跑"), `<div class="seg-scroll">${segOf("busy", [["queue", t("排队等它跑完")], ["skip", t("跳过这次")], ["run", t("照跑")]], v.busy)}</div>`, esc(t("「照跑」占一个并行名额（设置 → 后台与并行）；排队最多等 30 分钟，等不到算跳过。"))) +
      frow(t("限制"), `<div class="panel">${line(t("单次花费上限"), sel("t-cost", cost.map((c) => [c, c ? costText(c) : t("不限")]).concat(cost.includes(+v.limitCost) ? [] : [[v.limitCost, costText(v.limitCost)]]), v.limitCost || 0), t("超了就停，记成失败；只对官方接口生效"))}<div class="muted pj-sub hidden" id="t-costnote">${esc(t("当前使用第三方调用：不计入费用上限，仅受单次时长上限约束。"))}</div><div class="muted pj-sub hidden" id="t-subnote">${esc(t("当前为个人订阅登录：高频定时运行易触发上游风控，建议改用 API Key。"))}</div>${line(t("单次时长上限"), sel("t-min", [5, 15, 30, 60, 90, 180].map((n) => [n, n < 60 ? t("{n} 分钟", { n }) : t("{n} 小时", { n: n / 60 })]), v.limitMin || 15))}${line(t("失败了"), sel("t-retry", [[0, t("不重试")], [1, t("重试 1 次")], [2, t("重试 2 次")]], v.retry || 0), t("网络断、接口报错、超上限"))}${line(t("错过了"), sel("t-missed", [["ask", t("下次打开问我")], ["run", t("开机后立刻补跑一次")], ["skip", t("跳过")]], v.missed), t("关机、被系统冻结、没网"))}</div>`) +
      frow(t("跑完"), `<div class="panel">${line(t("通知"), sel("t-notify", [["all", t("每次都通知")], ["fail", t("只在失败时")], ["found", t("只在有发现时")], ["none", t("不通知")]], v.notify))}
        <div class="row${v.notify === "found" ? "" : " hidden"}" id="t-quiet-row"><div class="grow"><b>${esc(t("没发现时它回的那句话"))}</b><div class="muted pj-sub">${esc(t("回复正好是这句就不通知"))}</div></div><input class="pj-field pj-quiet" id="t-quiet" value="${esc(v.quiet || "")}" placeholder="${esc(t("全绿"))}"></div>
        ${line(t("结果存成对话"), swHtml(v.saveSession !== false, 'id="t-save"'), t("列表里带时钟标记；关掉就只记在运行记录里"))}${line(t("把上一次的结果带上"), swHtml(v.carryLast, 'id="t-carry"'), t("让它知道上次说了什么（只对「每次新开」有用）"))}</div>`) +
      frow(t("有效期"), `<div class="seg-scroll">${segOf("until", [["ever", t("一直有效")], ["date", t("到某天为止")], ["count", t("跑满几次就关")]], v.until.kind)}</div>` +
        `<div class="pj-inline" id="t-until"><input class="pj-field pj-date${v.until.kind === "date" ? "" : " hidden"}" type="date" id="t-udate" value="${esc(v.until.date || "")}"><input class="pj-field pj-num${v.until.kind === "count" ? "" : " hidden"}" type="number" min="1" id="t-ucount" value="${esc(v.until.count || 10)}"></div>`) +
      `</div>`;
    const o = dlg(edit ? t("编辑定时任务") : t("新建定时任务"), body,
      `${edit ? `<button class="btn sm ghost pj-try" id="t-try">${esc(t("试跑一次"))}</button>` : ""}<button class="btn sm ghost" data-close>${esc(t("取消"))}</button><button class="btn sm" id="t-ok">${esc(t("保存"))}</button>`);
    const q = (s) => o.querySelector(s);
    const readFreq = () => {
      const kind = picked(o, "kind"), r = { kind };
      if (q("#f-time")) r.time = q("#f-time").value;
      if (kind === "weekly") r.days = [...o.querySelectorAll(".pj-days .on")].map((b) => +b.dataset.day);
      if (kind === "monthly") r.day = q("#f-day").value === "last" ? "last" : +q("#f-day").value;
      if (kind === "every") { r.hours = +q("#f-hours").value; r.from = q("#f-from").value; r.to = q("#f-to").value; }
      if (kind === "once") r.date = q("#f-date").value;
      if (kind === "cron") r.cron = q("#f-cron").value.trim();
      return r;
    };
    const keepFreq = () => { const r = readFreq(); Object.assign(f, r); };
    let pvT = 0, pvN = 0;
    const preview = () => { clearTimeout(pvT); pvT = setTimeout(async () => {
      const n = ++pvN;
      let r; try { r = await jsend("/api/sched/preview", { freq: readFreq() }); }
      catch (err) { if (n === pvN && o.isConnected) q("#t-next").textContent = t("算不出下次时间：{e}", { e: err.message }); return; }   // 别留着旧频率算出的时间冒充（审查 E09）
      if (n !== pvN || !o.isConnected) return;
      q("#t-next").textContent = r.error ? t("看不懂：{e}", { e: r.error }) : r.next.length ? t("下次 {a}", { a: whenText(r.next[0]) }) + (r.next[1] ? t("，再下次 {b}", { b: whenText(r.next[1]) }) : "") : t("算不出下一次（时间已经过了？）");
    }, 250); };
    preview();
    o.addEventListener("pick", (e) => {
      const name = e.target.dataset.name;
      if (name === "kind") { const k = picked(o, "kind"); q("#t-freq").innerHTML = FREQ[k](); preview(); }
      if (name === "perm") q("#t-tools").classList.toggle("hidden", picked(o, "perm") !== "custom");
      if (name === "until") { const k = picked(o, "until"); q("#t-udate").classList.toggle("hidden", k !== "date"); q("#t-ucount").classList.toggle("hidden", k !== "count"); }
    });
    o.addEventListener("click", (e) => {
      const d = e.target.closest("[data-day]"); if (d) { d.classList.toggle("on"); keepFreq(); preview(); }
      const c = e.target.closest("[data-col]"); if (c) { const open = c.getAttribute("aria-expanded") !== "true"; c.setAttribute("aria-expanded", String(open)); q(".pj-colbody").classList.toggle("hidden", !open); }
    });
    o.addEventListener("input", (e) => { if (e.target.closest("#t-freq")) { keepFreq(); preview(); } });
    o.addEventListener("change", (e) => {
      if (e.target.closest("#t-freq")) { keepFreq(); preview(); }
      if (e.target.id === "t-notify") q("#t-quiet-row").classList.toggle("hidden", e.target.value !== "found");
    });
    const collect = () => ({
      name: q("#t-name").value.trim(), prompt: q("#t-prompt").value.trim(), projectId: q("#t-proj").value || null, freq: readFreq(),
      session: picked(o, "session"), perm: picked(o, "perm"), tools: q("#t-tools").value.trim(), model: q("#t-model").value, effort: q("#t-effort").value, provider: q("#t-prov") ? q("#t-prov").value : "",
      cond: { wifi: q("#t-wifi").checked, charging: q("#t-chg").checked, battery: +q("#t-bat").value }, busy: picked(o, "busy"),
      limitCost: +q("#t-cost").value, limitMin: +q("#t-min").value, retry: +q("#t-retry").value, missed: q("#t-missed").value,
      notify: q("#t-notify").value, quiet: q("#t-quiet").value.trim(), saveSession: q("#t-save").checked, carryLast: q("#t-carry").checked,
      until: { kind: picked(o, "until"), date: q("#t-udate").value, count: +q("#t-ucount").value },
    });
    q("#t-ok").addEventListener("click", async (e) => {
      const btn = e.currentTarget;    // await 之后 currentTarget 就成 null 了：保存失败时按钮恢复不了（审查 E01）
      const b = collect();
      if (b.until.kind === "count" && !(b.until.count >= 1)) return toast(t("次数至少填 1"), true);   // 审查 E10
      if (b.until.kind === "date" && !b.until.date) return toast(t("到期日要填一个日期"), true);
      if (!b.name || !b.prompt) return toast(t("名称和要做的事都要填"), true);
      if (q("#t-model").disabled) return toast(t("型号清单还在加载，稍等再保存"), true);
      if (b.freq.kind === "weekly" && !b.freq.days.length) return toast(t("每周至少挑一天"), true);
      if (b.notify === "found" && !b.quiet) return toast(t("「只在有发现时」要填没发现时它回的那句话"), true);
      btn.disabled = true;
      try {
        const r = edit ? await jsend("/api/sched/" + encodeURIComponent(x.id), b, "PATCH") : await jsend("/api/sched", b);
        OV.close(o); toast(edit ? t("已保存") : t("已创建：{f}", { f: freqText(r.task.freq) }));
        SC.openSeq = (SC.openSeq || 0) + 1; SC.cur = r.task.id; SC.detail = null; await loadSched(true);
        if (curPage !== "sched") openPage("sched"); else renderSched();
      } catch (err) { btn.disabled = false; toast(err.message, true); }
    });
    // 试跑按网关里已保存的任务跑：改了没保存就先说清，别拿旧配置的结果冒充新改的（#178-6）
    let touched = false;
    for (const ev of ["input", "change", "pick"]) o.addEventListener(ev, (e) => { if (e.type === "pick" || e.isTrusted) touched = true; });
    o.addEventListener("click", (e) => { if (e.target.closest("[data-day]")) touched = true; });
    q("#t-try")?.addEventListener("click", () => {
      if (touched) return toast(t("改动还没保存：试跑跑的是已保存的版本，先点「保存」再试跑"), true);
      runTaskNow(x, true);
    });
    // 换接口：型号下拉换成那家的清单（旧型号名是给原来那家的，清掉）
    let fmN = 0, fmPid = "";
    // 这个任务真用哪家：接口留空（跟随）时和网关一样先看所选项目指定的那家，再落到全局（#143-1：以前空接口一律当全局，列出的是全局那家的型号）
    const effProv = () => (q("#t-prov") ? q("#t-prov").value : "") || (PJ.list.find((p) => p.id === q("#t-proj").value) || {}).provider || "";
    const fillModels = async (keep) => {
      // 快速连换接口：慢的那家清单迟到不许盖掉现在这家的（审查 E04）
      const n = ++fmN, pid = effProv(), msel = q("#t-model");
      fmPid = pid;
      if (!msel) return;
      // 清单回来之前型号框锁住、旧型号先清掉：否则这时点保存会存成「新接口 + 旧型号」（审查 #52 E04）
      const cur = keep ? msel.value : "";
      if (!keep) msel.innerHTML = `<option value="" selected>${esc(t("跟随项目 / 全局"))}</option>`;
      msel.disabled = true;
      const ms = await provModelsOf(pid);
      if (n !== fmN || !msel.isConnected) return;
      costNote();   // 接口清单这时才可能到齐
      msel.disabled = false;
      msel.innerHTML = [["", t("跟随项目 / 全局")], ...ms.map((m) => [m.id, prettyModel(m.id)]), ...(cur && !ms.some((m) => m.id === cur) ? [[cur, prettyModel(cur)]] : [])]
        .map(([a, b]) => `<option value="${esc(a)}"${a === cur ? " selected" : ""}>${esc(b)}</option>`).join("");
    };
    // 第三方端口不计花费（195-U.3 用户定）：用的不是官方那家就把金额上限不生效写在旁边
    const costNote = () => {
      const pid = effProv() || globalProv(), pv = (state.provList || []).find((x) => x.id === pid);
      q("#t-costnote")?.classList.toggle("hidden", !pv || !!pv.nativeModels);
      q("#t-subnote")?.classList.toggle("hidden", !pv || !pv.login);
    };
    q("#t-prov")?.addEventListener("change", costNote);
    q("#t-proj").addEventListener("change", costNote);
    costNote();
    q("#t-prov")?.addEventListener("change", () => fillModels(false));
    // 接口跟随项目时换了项目：有效那家可能变了，型号清单跟着换（同一家就不动，免得清掉已选的）
    q("#t-proj").addEventListener("change", () => { if (!(q("#t-prov") ? q("#t-prov").value : "") && effProv() !== fmPid) fillModels(false); });
    if (effProv() && effProv() !== globalProv()) fillModels(true);
    if (!MODELS.length && !PJ.mLoaded) api("/api/models").then((r) => {
      MODELS = r.models || []; PJ.mLoaded = true; PJ.effLevels = r.effortLevels || [];
      if (o.isConnected && q("#t-model")) fillModels(true);   // 清单晚到：把已经打开的对话框下拉补上（195-K.6）
    }).catch(() => {});
    setTimeout(() => (edit ? null : q("#t-name").focus()), 50);
  }

  // 网关推来的：任务变了 / 跑完了的提醒（App 在前台时只弹一句，后台由外壳发系统通知）
  let schedT = 0;
  function onSchedEvent(ev) {
    clearTimeout(schedT); schedT = setTimeout(() => { if (SC.cur) { SC.openSeq = (SC.openSeq || 0) + 1; SC.detail = null; } loadSched(true); }, 400);
    if (ev.type === "sched_note" && !document.hidden) {
      const msg = ev.title + (ev.text ? "：" + ev.text.slice(0, 60) : "");
      if (ev.sessionId) toastAct(msg, t("打开"), () => openSession(ev.sessionId)); else toast(msg, !ev.ok);
      loadSessions();
    }
  }

  // 定时任务页开着时每 5 秒补拉一次：hello 不一定来（别的会话跑完、后台状态变化），
  // 不补拉的话“在跑”、下次时间、补跑按钮会长期停在打开那一刻的值（195-BB.4）
  let schedPoll = 0;
  function schedPollSet(on) {
    clearTimeout(schedPoll); schedPoll = 0;
    if (!on || !pageVisible("sched")) return;
    const visit = pageVisit;
    schedPoll = setTimeout(async () => {
      if (!pageVisible("sched", visit)) return;
      try { await loadSched(); } catch {}
      if (pageVisible("sched", visit)) schedPollSet(true);
    }, 5000);
  }

  // UI 读取可合并在途请求，不缓存结果、不合并写操作。重进时等旧读退出，再取新快照。
  const pageReads = new Map();
  function viewRead(key, ticket, live, read) {
    if (!live()) return Promise.resolve();
    const pending = pageReads.get(key);
    if (pending) {
      if (pending.ticket === ticket) return pending.done;
      const next = () => viewRead(key, ticket, live, read);
      return pending.done.then(next, next);
    }
    const done = read().finally(() => pageReads.delete(key));
    pageReads.set(key, { ticket, done });
    return done;
  }
  const sameGet = (url) => viewRead(url, 0, () => true, () => api(url));
  let pageVisit = 0;
  function pageVisible(name, visit = pageVisit) {
    return visit === pageVisit && pageOn(name);
  }
  function pausePageReads(name, leaving) {
    pageVisit++;
    if (name === "usage") { clearTimeout(us.poll); us.poll = 0; }
    if (name === "lineage") linPause(leaving);
    if (name === "ext") pauseExtReads();
    if (name === "sched") schedPollSet(false);
    if (name === "changelog" && typeof CL !== "undefined") { clearTimeout(CL.pinT); CL.pinT = 0; CL.pin = null; }
    if (name === "sessions" && typeof sessQT !== "undefined") { clearTimeout(sessQT); sessQT = 0; sessQN++; }
  }
  function resumePageReads(name) {
    if (!name || !pageVisible(name)) return;
    if (name === "usage") { resumeUsage(); loadEnergy(); loadQuota(); loadAcctCard(false); }
    if (name === "lineage") { loadLineage(); pfResume(); }
    if (name === "ext") { loadModules(); loadComponents(60); }
    if (name === "sched") { renderSched(); loadSched(); schedPollSet(true); }
    if (name === "projects") renderProjects();
    if (name === "sessions") { renderSessions(); loadSessions(); if (sess.mode === "trash") loadTrash(); }
    if (name === "trash") loadTrash();
    if (name === "bookmarks") loadBookmarks();
    if (name === "caps") renderCaps();
    if (name === "changelog") loadChangelogVersion();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { pausePageReads(curPage, false); if (setOpen) pauseSetReads(); }
    else if (setOpen) { setBaseRead = refreshSettings(false); enterSetCat(setCatOpen, true); }
    else resumePageReads(curPage);
  });
  /** 打开整页：窄屏收起侧栏、盖住对话；宽屏侧栏照旧常驻，高亮当前项 */
  function openPage(name, cat) {
    if (!PAGES[name] || name === "settings") return openSettings(cat);
    OV.closeAll();
    const prev = curPage;
    if (prev && prev !== name) pausePageReads(prev, true);
    curPage = name;
    document.documentElement.classList.add("pg-on");   // 整页盖着时藏起会话的上下文用量条（#39：小数缩放下整页上沿和顶栏差一丝，条会漏出来）
    document.documentElement.classList.toggle("pg-lineage", name === "lineage");   // 脉络页整页不滚（地图自己接手势）
    // 从对话进整页：窄屏从右边推进来（盖住对话），宽屏只在对话那一块浮上来；整页之间切换：新的那一页浮上来
    const pg = $("pages"), fromChat = pg.classList.contains("hidden") || !!pg._moLeave;
    MO.cancel(pg);
    pg.classList.remove("hidden");
    if (fromChat) MO.play(pg, innerWidth < 680 ? "mo-in-push" : "mo-in-rise", 1400);
    else if (prev !== name) { if (prev && $("tab-" + prev)) MO.ghost($("tab-" + prev), "fade"); MO.play($("tab-" + name), "mo-in-fade", 1400); }   // 整页之间换：新旧交叉淡变，不上下走
    pageSub = "";
    if (name !== "projects" && name !== "sched") pageTitleOv = "";   // 先清再画：以前清在后面，从项目详情切到帮助，顶栏还写着那个项目名（审查 #48 NAV-04）
    paintTitle();
    // 旧页的替身也是 .tab-pane：别把它一起藏了，交叉淡变就成了先白一下再淡入（审查 #48 NAV-02）
    document.querySelectorAll("#page-body > .tab-pane:not(.mo-ghost)").forEach((p) => p.classList.toggle("hidden", p.id !== "tab-" + name));
    if (prev !== name) $("page-body").scrollTop = 0;    // 换页从顶上看起
    closeDrawer();
    renderSideNav();
    refreshStatus();
    if (name === "sessions") { renderSessions(); loadSessions(); if (sess.mode === "trash") loadTrash(); }   // 回收站视图重进也要重读，别接着画上回的（#178-5）
    if (name === "caps") { renderCaps(); loadCaps(); }
    if (name === "ext") loadExt();
    if (SUBNAVS[name]) paintSubnav(name);
    if (name === "help") loadHelp(cat);
    if (name === "changelog") { loadChangelog(); loadChangelogVersion(); }
    if (name === "bookmarks") loadBookmarks();
    if (name === "usage") { loadQuota(); resumeUsage(); loadEnergy(); loadAcctCard(false); }
    if (name === "projects") { if (prev !== name && !PJ.cur) PJ.detail = null; renderProjects(); loadProjects(); loadSched(); }
    if (name === "sched") { renderSched(); loadSched(); loadProjects(); }
    schedPollSet(name === "sched");   // 离开就停，进来就开始补拉（195-BB.4）
    if (name === "lineage") { if (prev !== name) linPickEnd(); if (LIN.g && LIN.map) linPaint(prev !== name); else linState(t("加载中…")); loadLineage(); }   // 头一回进：图还没取回来先说一声，别空白（#38）
  }
  function closePage() {
    if (!curPage) return;
    pausePageReads(curPage, true);
    curPage = null;
    pageTitleOv = "";
    document.documentElement.classList.remove("pg-lineage", "pg-on");
    // 回到对话：窄屏整页滑出去、底下的对话从左边一点点回来；宽屏淡掉
    const pg = $("pages");
    MO.leave(pg, innerWidth < 680 ? "mo-out-push" : "mo-out-fade", 170, () => pg.classList.add("hidden"));
    if (innerWidth < 680) MO.play(chatEl, "mo-in-back", 1400);
    renderSideNav();
    paintTitle();
  }
  // 顶栏标题：对话里是会话名 + 状态；整页时是页名 + 这一页的一句概况（照设计稿，整页自己不再有标题条）
  var chatStatus = chatStatus || ["", ""], pageSub = pageSub || "";   // setStatus 可能在这行之前就调过
  function paintTitle() {
    const el = $("app-title");
    if (curPage) { el.textContent = pageTitleOv || t(PAGES[curPage].name); subEl.textContent = pageSub; subEl.className = ""; }
    else { el.textContent = view.title || t("新对话"); subEl.textContent = chatStatus[0] + (chatStatus[1] === "ok" ? archSub() : ""); subEl.className = chatStatus[1]; }
  }
  // 空闲时状态行后面接上档号和起止日期（建过档的会话才有）
  function archSub() {
    try {
      const s = view.sessionId && (state.sessions || []).find((x) => x.id === view.sessionId);
      return s && s.no ? " · " + s.no + " · " + fmtRange(s.created, s.mtime) : "";
    } catch { return ""; }
  }
  function setPageSub(name, text) { if (curPage !== name) return; pageSub = text || ""; subEl.textContent = pageSub; }

