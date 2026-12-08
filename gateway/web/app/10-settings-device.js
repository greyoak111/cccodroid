  // ── Shizuku ──
  const PRIV_TEXT = {
        not_installed: ["warn", t("没装 Shizuku")],
        not_running: ["warn", t("Shizuku 已安装，但服务没在运行（重启手机后需要在 Shizuku 里重新启动）")],
        no_permission: ["warn", t("Shizuku 在运行，还没授权给 Nyavity")],
        unreachable: ["err", t("连不上应用的后台服务")],
  };
  const SETUP_BUSY = ["downloading", "installing", "connecting", "pairing", "starting", "permission"];
  let privPoll = null, privSplitBusy = false;
  function paintSplitPairing(st) {
    const split=st.splitPairing;
    const supported=split?.supported===true&&Number.isInteger(split.sdk)&&split.sdk>=24;
    $("priv-split").classList.toggle("hidden",!supported||st.setup?.phase!=="pairing");
    $("priv-split-settings").disabled=privSplitBusy||split?.phase==="opening";
    $("priv-split-state").textContent=split?.message||t("通知栏不便输入时，可先分屏并排打开系统设置，再点开配对码弹窗。");
  }
  $("priv-split-settings").addEventListener("click",async()=>{
    if(privSplitBusy||$("priv-split-settings").disabled)return;
    privSplitBusy=true;$("priv-split-settings").disabled=true;
    $("priv-split-state").textContent=t("正在分屏打开设置…");
    try {
      const result=await appPost("/api/app/shz_split_settings",{});
      if(result?.message)$("priv-split-state").textContent=result.message;
    }finally{privSplitBusy=false;await loadPriv();}
  });
  // 这些按钮背后是原生跳转 / priv 调用：失败会回 200 + {ok:false}，以前只接网络错误，用户点了没反应（195-N.7）
  const appPost = async (url, body) => {
    try {
      const r = await post(url, body);
      if (r && r.ok === false) toast(t("操作失败：{msg}", { msg: r.message || "?" }), true);
      return r;
    } catch (e) { toast(e.message, true); return null; }
  };
  // 各家系统里"允许后台运行"的位置。红魔/中兴为实测，其余是常见路径
  const BG_HOW = {
        nubia: t("红魔 / 努比亚：应用信息 → 应用的电池用量 → 电池优化 → <b>后台运行：允许</b>（<b>自启动</b>也选允许，开机激活 Shizuku、更新后自动恢复都靠它）"),
        zte: t("中兴：应用信息 → 应用的电池用量 → 电池优化 → <b>后台运行：允许</b>，<b>自启动：允许</b>"),
        xiaomi: t("小米 / 红米：应用信息 → <b>省电策略：无限制</b>，<b>自启动</b>打开（常见路径，可能因系统版本不同）"),
        redmi: t("小米 / 红米：应用信息 → <b>省电策略：无限制</b>，<b>自启动</b>打开（常见路径，可能因系统版本不同）"),
        oppo: t("OPPO / 一加 / 真我：应用信息 → 耗电管理 → <b>允许后台行为</b>、<b>允许自启动</b>（常见路径）"),
        oneplus: t("OPPO / 一加 / 真我：应用信息 → 耗电管理 → <b>允许后台行为</b>、<b>允许自启动</b>（常见路径）"),
        realme: t("OPPO / 一加 / 真我：应用信息 → 耗电管理 → <b>允许后台行为</b>、<b>允许自启动</b>（常见路径）"),
        vivo: t("vivo / iQOO：设置 → 电池 → 后台耗电管理 → Nyavity <b>允许后台高耗电</b>；i管家里允许<b>自启动</b>（常见路径）"),
        huawei: t("华为 / 荣耀：设置 → 应用启动管理 → Nyavity 关闭「自动管理」，手动允许<b>自启动</b>和<b>后台活动</b>（常见路径）"),
        honor: t("华为 / 荣耀：设置 → 应用启动管理 → Nyavity 关闭「自动管理」，手动允许<b>自启动</b>和<b>后台活动</b>（常见路径）"),
  };
  function renderBg(fz) {
    const show = fz && fz.count > 0;
    $("bg-field").classList.toggle("hidden", !show);
    if (!show) return;
        $("bg-state").textContent = t("检测到 Nyavity 在后台被系统冻结过 {n} 次（最近一次约 {sec} 秒，{at}）。", { n: fz.count, sec: Math.round(fz.ms / 1000), at: new Date(fz.at).toLocaleString() }) +
      t("冻结期间网关和正在跑的任务全部停住，回到前台才继续。前台服务挡不住这类厂商冻结器。");
    $("bg-how").innerHTML = BG_HOW[fz.vendor] || t("在系统设置里给 Nyavity 允许后台运行、关闭电池优化、允许自启动（各家叫法不同）。");
  }
  $("bg-actions").addEventListener("click", async (e) => {
    const act = e.target.dataset && e.target.dataset.act;
    if (act === "appsettings") appPost("/api/app/open_app_settings");
    if (act === "ack") { const st = await post("/api/app/freeze_ack").catch(() => null); if (st) renderBg(st.frozen); }
  });

  let privBusy = false;
  async function loadPriv() {
    const visit = setVisit, cat = setCatOpen;
    if ((cat !== "device" && cat !== "run") || !setVisible(cat, visit)) return;
    let st;
    try { st = await api("/api/priv/status"); } catch (e) {
      if (!setVisible(cat, visit) || cat === "run") return;
      // 已经画出过卡片（例如正在填配对码或瞬时 502）就保留原状并在后台重拉；
      // 首次打开就遇到 502 不能直接 return 把整张 Shizuku 卡片留在 hidden，按 unreachable 画出来并自动重试
      if (!$("priv-field").classList.contains("hidden")) { privLater(2000, visit); return; }
      st = { state: "unreachable", message: (e && e.message) || "" };
    }
    if (!setVisible(cat, visit)) return;
    if (cat === "run") { renderBg(st.frozen); return; }
    $("priv-field").classList.toggle("hidden", st.state === "unsupported");
    if (st.state === "unsupported") { privBusy = false; return; }          // 旧版：没有这项集成
    // ── 特权通道（后端）── su：以 root 身份执行；shizuku：以 shell 身份执行。切换由 App 侧的 Priv 落盘
    const be = st.backend || "shizuku";
    const suMode = be === "su";
    const suAv = !!(st.su && st.su.available);
    const suDetail = (st.su && st.su.detail) || "";
    const whoText = st.execUid === 0 ? "root" : st.execUid === 2000 ? "shell" : "uid " + st.execUid;
    const beSel = $("priv-backend"), beState = $("priv-backend-state");
    if (beSel) {
      if (document.activeElement !== beSel) beSel.value = be;     // 正在下拉时别把用户的选择顶回去
      beSel.disabled = false;
    }
    if (beState) {
      beState.className = "prov-state " + (suMode ? (suAv ? "ok" : "warn") : "");
      beState.textContent = suMode
        ? (suAv ? t("✓ 已切到 Root（su）：特权命令以 root 身份执行") : t("暂不可用：{why}", { why: suDetail || t("没有可用的 su") }))
        : t("✓ 已切到 Shizuku：以 shell 身份执行") + (suAv ? t("（这台机器也有可用的 su，可以切过去）") : "");
    }
    paintSplitPairing(st);
    const el = $("priv-state");
    if (st.state === "ok") {
      el.className = "prov-state ok";
      el.textContent = t("✓ 已就绪 · 以 {who} 身份执行", { who: whoText }) + (suMode ? " · su" : st.sui ? " · Sui" : st.version ? " · Shizuku v" + st.version : "");
    } else if (st.state === "not_rooted") {
      el.className = "prov-state warn";
      el.textContent = t("Root（su）通道不可用：{why}。可以切回 Shizuku，或先给手机获取 root。", { why: suDetail || t("没有可用的 su") });
    } else {
      const [cls, txt] = PRIV_TEXT[st.state] || ["err", st.message || t("状态未知")];
      el.className = "prov-state " + cls;
      el.textContent = txt + (st.state === "unreachable" && st.message ? "（" + st.message + "）" : "") + (st.lastPermission === "denied" ? t("（上次被拒绝了）") : "");
    }
    // 一键安装 / 激活的进度
    const su = st.setup || { phase: "idle" };
    const busy = SETUP_BUSY.includes(su.phase);
    privBusy = busy;
    const se = $("priv-setup");
    const showSetup = su.message && (st.state !== "ok" || ["done", "need_wifi", "pairing"].includes(su.phase));
    se.classList.toggle("hidden", !showSetup);
    if (showSetup) {
      se.className = "prov-state " + (su.phase === "error" ? "err" : su.phase === "done" ? "ok" : "warn");
      se.textContent = su.message + (su.phase === "downloading" && su.total ? `（${fmtSize(su.done) || "0 MB"} / ${fmtSize(su.total)}）` : "");
    }
    $("priv-pair").classList.toggle("hidden", su.phase !== "pairing");
    const wl = st.wireless !== false;
    $("priv-actions").innerHTML =
      st.state === "not_installed" ? `<button class="btn sm" data-act="activate" ${busy ? "disabled" : ""}>${t("一键安装并激活")}</button>
        <a class="btn sm ghost" href="https://shizuku.rikka.app/download/" target="_blank" rel="noopener">${t("手动下载")} ↗</a>` :
      st.state === "not_running" ? (wl ? `<button class="btn sm" data-act="activate" ${busy ? "disabled" : ""}>${t("一键激活（无线调试）")}</button>` : "") +
        `<button class="btn sm ghost" data-act="open">${t("打开 Shizuku")}</button>` :
      st.state === "no_permission" ? `<button class="btn sm" data-act="request">${t("授权给 Nyavity")}</button>` : "";
    // Shizuku 在跑，但没有（或已失效的）无线调试配对：重启后就没法自动激活。这种情况平时看不出来，主动提示
    const pairingWasLost = st.pairOk === 0 || (!st.paired && st.pairedBefore);
    const adbNeedsRepair = st.adbKeepalive && (pairingWasLost || ["unauthorized", "unavailable"].includes(st.adbKeepaliveState));
    if (st.state === "ok" && wl && !st.paired && !busy && su.phase !== "need_wifi") {
      se.classList.remove("hidden");
      se.className = "prov-state warn";
      se.textContent = pairingWasLost
                ? t("无线调试里 Nyavity 的配对已被取消：现在还能用，但重启手机后没法自动激活。")
        : t("Shizuku 不是由 Nyavity 激活的：重启手机后 Nyavity 没法自动激活它。配对一次即可。");
    }
    const needsFirstPair = !st.paired && !pairingWasLost;
    if (st.state === "ok" && wl && !busy && (needsFirstPair || adbNeedsRepair)) {
      $("priv-actions").insertAdjacentHTML("afterbegin", `<button class="btn sm" data-act="repair">${adbNeedsRepair ? t("重新配对") : t("配对")}</button>`);
    }
    // 说的是「这次开机」，允许了自启动也要等下次开机才会消失；点「已允许」就收起到下次开机
    if (st.bootMissed && !(st.bootAt && Math.abs(st.bootAt - (+localStorage.getItem("cc.bootAck") || 0)) <= 1)) {
      se.classList.remove("hidden");
      se.className = "prov-state warn";
      se.textContent = t("这次开机系统没通知 Nyavity（被系统的「自启动」管理拦了），所以开机没能自动激活；打开 Nyavity 时会补上。") +
        t("想开机就激活：在应用详情里允许 Nyavity 自启动 / 后台启动，下次开机生效。");
      $("priv-actions").insertAdjacentHTML("beforeend", `<button class="btn sm ghost" data-act="appsettings">${t("去允许自启动")}</button>` +
        (st.bootAt ? `<button class="btn sm ghost" data-act="bootack" data-boot="${esc(st.bootAt)}">${t("已允许，下次开机再看")}</button>` : ""));
    }
    if (st.dev) {                                     // 开发端：Shizuku 由它自己的应用管理，这里只报实测状态
      $("priv-actions").innerHTML = "";
      if (st.state !== "ok") {
        se.classList.remove("hidden");
        se.className = "prov-state warn";
        se.textContent = t("在 Shizuku 应用里启动服务（建议开「开机启动（无线调试）」），并确认已授权给本应用。") + (st.message ? "（" + st.message + "）" : "");
      }
    }
    if (suMode) {
      // root 通道用不上 Shizuku 的一键安装 / 激活 / 配对 / 无线 ADB 保活：这些行收起来，动作只留刷新与记录
      $("priv-actions").innerHTML = "";
      for (const id of ["priv-setup", "priv-pair", "priv-split", "priv-auto-row", "priv-adb-keepalive-row"]) {
        const n = $(id); if (n) n.classList.add("hidden");
      }
    }
    $("priv-actions").insertAdjacentHTML("beforeend", `<button class="btn sm ghost" data-act="refresh">${t("刷新")}</button>` +
      (st.dev ? "" : `<button class="btn sm ghost" data-act="audit">${t("特权命令记录")}</button>`));
    $("priv-auto-row").classList.toggle("hidden", !(wl && st.paired));
    $("priv-auto").checked = !!st.autostart;
    $("priv-adb-keepalive-row").classList.toggle("hidden", !st.adbKeepaliveSupported || !!st.dev);
    const adbKeepalive = $("priv-adb-keepalive");
    if (!adbKeepalive.dataset.saving) {
      adbKeepalive.checked = !!st.adbKeepalive;
      adbKeepalive.disabled = !st.adbKeepalive && !(st.wss && st.paired);
    }
    $("priv-adb-keepalive-state").textContent = !st.adbKeepalive ? "" : ({
      ready: t("本机 ADB 通道已就绪"),
      preparing: t("正在建立本机 ADB 通道…"),
      conflict: t("系统正在使用另一个 ADB 端口。"),
      waiting: t("等待本机 ADB 通道。手机重启后请先连 Wi-Fi 激活 Shizuku。"),
      binder: t("ADB 已连接，等待 Shizuku 授权就绪。"),
      unauthorized: t("本机 ADB 尚未获系统授权。请检查系统调试授权，需要时重新配对。"),
      unavailable: t("本机 ADB 通道暂不可用，将自动重试。如果调试授权已撤销，可重新配对。"),
    })[st.adbKeepaliveState] || "";
    adbKeepalive.setAttribute("aria-label", t("无线 ADB 保活"));
    $("priv-ka-row").classList.toggle("hidden", !!st.dev);
    $("priv-ka-row").style.opacity = st.state === "ok" ? "1" : ".45";
    $("priv-ka").disabled = st.state !== "ok";
    $("priv-ka").checked = !!st.keepalive;
    $("priv-na-row").classList.toggle("hidden", !!st.dev);
    $("priv-na-row").style.opacity = st.state === "ok" ? "1" : ".45";
    $("priv-na").disabled = st.state !== "ok";
    $("priv-na").checked = !!st.noask;
    // 时长只在关着时能选：开着时改它没意义（要关了再开才按新时长算）
    const duration = $("priv-na-hours");
    if (Array.isArray(st.noaskDurations) && st.noaskDurations.length) {
      const current = duration.value;
      duration.replaceChildren(...st.noaskDurations.map(({ minutes, label }) => new Option(label, String(minutes))));
      const hasOption = (value) => st.noaskDurations.some(({ minutes }) => String(minutes) === value);
      if (st.noask) {
        const active = String(st.noaskMinutes);
        if (hasOption(active)) duration.value = active;
        else {
          duration.add(new Option(t("未知"), ""));
          duration.value = "";
        }
      } else duration.value = hasOption(current) ? current : "1440";
    }
    duration.disabled = st.state !== "ok" || !!st.noask;
    // 免确认限时（打开时选，1 小时到 7 天，应用侧到点自动关）：开着时写上到什么时候
    const naOut = $("priv-na-result");
    if (st.noask && st.noaskUntil) { naOut.className = "prov-state warn"; naOut.textContent = t("已打开，{t} 自动关闭", { t: new Date(st.noaskUntil).toLocaleString() }); naOut.dataset.until = "1"; }
    else if (naOut.dataset.until) { naOut.textContent = ""; delete naOut.dataset.until; }
    // 安装、配对、启动继续在后台执行，只在设备分类里跟进状态；连不上网关时也 2 秒自动重拉自愈。
    clearTimeout(privPoll);
    if (busy || st.adbKeepalive || st.state === "unreachable") privLater(busy ? 1500 : st.state === "unreachable" ? 2000 : 5000, visit);
  }
  function privLater(ms, visit = setVisit) {
    if (!setVisible("device", visit)) return;
    clearTimeout(privPoll);
    privPoll = setTimeout(() => { if (setVisible("device", visit)) loadPriv(); }, ms);
  }
  // 经 priv 执行过的命令（谁发起、命令、退出码、用时）。再点一次收起
  const privBy = (k) => ({ agy: "Antigravity", claude: "Antigravity", terminal: t("终端"), gateway: "agydroid", "cc-mem": t("内存管家"), other: t("其他") })[k] || k;
  async function togglePrivAudit() {
    const box = $("priv-audit");
    if (!box.classList.contains("hidden")) { box.classList.add("hidden"); return; }
    box.classList.remove("hidden");
    box.textContent = t("加载中…");
    try {
      const r = await api("/api/priv/audit");
      if (!r.items.length) { box.innerHTML = `<div class="tiny">${t("还没有经 priv 执行过命令")}</div>`; return; }
      const two = (n) => String(n).padStart(2, "0");
      box.innerHTML = `<div class="tiny" style="margin-bottom:6px">${t("最近 {n} 条（最新的在前）。只记在本机，不上传。", { n: r.items.length })}</div>` +
        r.items.map((x) => {
          const d = new Date(x.t);
          const when = `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
          return `<div class="audit-row${x.rc ? " bad" : ""}"><span class="audit-meta">${when} · ${esc(privBy(x.by))} · rc=${+x.rc || 0}${x.ms >= 1000 ? " · " + (x.ms / 1000).toFixed(1) + "s" : ""}</span><code>${esc(x.cmd)}</code></div>`;
        }).join("");
    } catch (e) { box.textContent = e.message; }
  }
  let privReqGen = 0;
  $("priv-actions").addEventListener("click", async (e) => {
    const act = e.target.dataset && e.target.dataset.act;
    if (!act) return;
    if (act === "open") await appPost("/api/priv/open");
    if (act === "appsettings") return appPost("/api/app/open_app_settings");
    if (act === "audit") return togglePrivAudit();
    // 原地换成一句确认、不重排：整段收起会让下面的开关挪到手指底下被误点。下次打开设置页才真正消失
    if (act === "bootack") { localStorage.setItem("cc.bootAck", e.target.dataset.boot); $("priv-setup").textContent = t("好的，下次开机后再检查。"); e.target.disabled = true; return; }
    const visit = setVisit;
    if (act === "repair") { await appPost("/api/app/shz_repair"); return privLater(500, visit); }
    if (act === "activate") { await appPost("/api/app/shz_activate"); return privLater(500, visit); }
    if (act === "request") {
      const myGen = ++privReqGen;
      const r = await post("/api/priv/request").catch((e2) => ({ message: e2.message }));
      if (myGen !== privReqGen) return;
      toast(r.message || t("已请求"));
      // 授权对话框在 Shizuku 那边弹，回来后多刷几次（串行防重叠轮询）
      for (let i = 0; i < 10 && myGen === privReqGen && setVisible("device", visit); i++) {
        await new Promise((ok) => setTimeout(ok, 1500));
        if (myGen !== privReqGen || !setVisible("device", visit)) break;
        await loadPriv(); if ($("priv-state").classList.contains("ok")) break;
      }
      return;
    }
    loadPriv();
  });
  $("priv-pair").addEventListener("click", async (e) => {
    if (!(e.target.dataset && e.target.dataset.act === "pair")) return;
    const code = $("priv-code").value.replace(/\D/g, "");
    if (code.length !== 6) return toast(t("配对码是 6 位数字"), true);
    const port = $("priv-port").value.replace(/\D/g, "");
    // 端口必填：只按自动发现的端口发码，别的应用冒充配对服务就能把码骗走（审查 v0.5.4 H1-1）
    if (port.length < 4) return toast(t("把配对框里的端口也填上（冒号后面那串数字）"), true);
    const visit = setVisit;
    $("priv-code").value = "";
    await post("/api/app/shz_pair", { code: code + " " + port }).catch((e2) => toast(e2.message, true));
    privLater(500, visit);
  });
  // 特权通道：su（root）/ Shizuku（shell）之间切换。App 侧会先真跑一次 su 探活；切不过去就把下拉框弹回原值
  if ($("priv-backend")) $("priv-backend").addEventListener("change", async (e) => {
    const sel = e.target, want = sel.value;
    sel.disabled = true;
    const r = await post("/api/priv/backend", { backend: want }).catch((err) => ({ ok: false, message: err.message }));
    sel.disabled = false;
    if (!r || r.ok === false) toast((r && r.message) || t("切换失败"), true);
    else if (r.warning) toast(r.warning, true);
    else toast(want === "su" ? t("已切到 Root（su）通道") : t("已切回 Shizuku 通道"));
    await loadPriv();
  });
  // 打开要在原生对话框里点头（再验一次锁屏存档）：没允许时开关按实际状态弹回去
  $("priv-auto").addEventListener("change", (e) => {
    const visit = setVisit;
    const body = { enable: e.target.checked };
    if (body.enable) Object.assign(body, deviceConsentTicket(e, "shz_autostart", "1"));
    post("/api/app/shz_autostart", body).catch(() => {}).finally(() => privLater(300, visit));
  });

  $("priv-adb-keepalive").addEventListener("change", async (e) => {
    const visit = setVisit, input = e.target, enable = input.checked;
    input.disabled = true;
    input.dataset.saving = "1";
    try {
      const body = { enable };
      if (enable) Object.assign(body, deviceConsentTicket(e, "shz_adb_keepalive", "1"));
      const r = await post("/api/app/shz_adb_keepalive", body);
      if (!r.ok) throw new Error(r.message);
    } catch (err) {
      input.checked = !enable;
      toast(err.message, true);
    } finally {
      delete input.dataset.saving;
      privLater(200, visit);
    }
  });

  // ── 更新：应用本体 / 开发工具包 / Claude Code ──
    const UPD_TEXT = { uptodate: t("已是最新"), available: t("有新版本"), downloading: t("下载中"), ready: t("已下载，待安装"), installing: t("安装中"), error: t("出错"), unknown: t("未检查"), verifying: t("校验中"), damaged: t("已损坏"), missing: t("未安装") };
  let updPoll = null;
  let updFollowUntil = 0;
  const followUpd = () => { updFollowUntil = Date.now() + 15000; };
  let lastUpd = {}, orphanVisit = -1, updRev = 0;
  function readUpdateStatus() {
    const rev = updRev;
    return viewRead("update-status", rev, () => rev === updRev, async () => {
      const st = await api("/api/app/upd_status");
      if (rev !== updRev) return;
      if (st?.ok && st.items) lastUpd = st;   // 菜单 / 日志只消费状态，不启动更新页的轮询。
      return st;
    });
  }
  function updLater(ms, visit = setVisit) {
    if (!setVisible("update", visit)) return;
    clearTimeout(updPoll);
    updPoll = setTimeout(() => { if (setVisible("update", visit)) loadUpd(); }, ms);
  }
  // 升级工具包时留下的旧程序（网关启动时隔离到 files/orphans-<日期>/，14 天后自动删）：有就提一句，给个立即删
  async function loadOrphans() {
    const visit = setVisit;
    if (!setVisible("update", visit)) return;
    const r = await api("/api/orphans").catch(() => null);
    if (!setVisible("update", visit)) return;
    const el = $("upd-orphans");
    const n = r && r.ok ? r.dirs.reduce((a, d) => a + d.count, 0) : 0;
    el.classList.toggle("hidden", !n);
    if (!n) return;
    const bytes = r.dirs.reduce((a, d) => a + d.bytes, 0);
    el.innerHTML = `<div class="row-actions" style="justify-content:space-between">
      <span class="tiny">${esc(t("旧工具包留下的 {n} 个程序（{size}）已隔离，{d} 天后自动删除。", { n, size: fmtSize(bytes), d: r.ttlDays }))}</span>
      <button class="btn sm ghost danger" id="orphans-purge">${t("立即删除")}</button></div>`;
    $("orphans-purge").onclick = async () => {
      if (!confirm(t("立即删除隔离的 {n} 个旧程序？删了就找不回来了。", { n }))) return;
      const x = await post("/api/orphans/purge", {}).catch((e2) => ({ ok: false, message: e2.message }));
      toast(x.ok ? t("已删除 {n} 个", { n: x.removed }) : x.message, !x.ok);
      loadOrphans();
    };
  }
  // 更新状态取不到时不能把整个分类藏掉（用户会以为没有更新功能）；明确说失败、给重试（195-M.8）
  function updFailed(msg) {
    $("upd-field").classList.remove("hidden");
    // 还没有成功过：画错误和重试；已经有旧结果就留着旧行，但底部补一个重试
    if (!lastUpd.items) {
      $("upd-items").innerHTML = `<div class="tiny err">${esc(t("取不到更新状态：{msg}", { msg }))}</div>
        <div class="it-acts"><button class="btn ghost sm" id="upd-retry">${t("重试")}</button></div>`;
    } else if (!$("upd-retry")) {
      $("upd-items").insertAdjacentHTML("beforeend", `<div class="it-acts"><button class="btn ghost sm" id="upd-retry">${t("重试")}</button></div>`);
    }
    $("upd-last").textContent = "✗ " + msg;
    const rt = $("upd-retry"); if (rt) rt.onclick = () => loadUpd();   // 反复失败也只挂一个监听
  }
  let updWasMoving = false;
  async function loadUpd(changed = false) {
    if (changed) updRev++;
    const visit = setVisit, rev = updRev;
    const live = () => setVisible("update", visit) && rev === updRev;
    if (!live()) return;
    if ($("upd-notices")) $("upd-notices").checked = !state.settings || state.settings.remoteNotices !== false;
    if ($("upd-ghproxy")) $("upd-ghproxy").checked = !!(state.settings && state.settings.ghProxy);
    let st;
    try { st = await readUpdateStatus(); }
    catch (e) {
      if (live()) {
        updFailed(e.message || "?");
        if (updWasMoving || Date.now() < updFollowUntil) updLater(2000, visit);
      }
      return;
    }
    if (!live() || !st) return;
    if (st?.ok === false && st.message && st.state !== "unsupported") {
      updFailed(st.message);
      if (updWasMoving || Date.now() < updFollowUntil) updLater(2000, visit);
      return;
    }
    if (!st?.ok || !st.items) { updWasMoving = false; $("upd-field").classList.add("hidden"); return; }
    $("upd-field").classList.remove("hidden");
    $("upd-auto").checked = !!st.auto;
    if ($("upd-ghproxy") && st.ghProxy !== undefined) $("upd-ghproxy").checked = !!st.ghProxy;
    $("upd-channel").value = st.channel === "pinned" ? "pinned" : st.channel || "stable";
    // 安装包方案（28 / 36）：老外壳没有这几个字段就不显示
    $("upd-flavor-row").classList.toggle("hidden", !st.flavor);
    if (st.flavor) {
      $("upd-flavor").value = st.flavorPref || "auto";
      let now = t("现在装的是 targetSdk {n}", { n: st.flavor });
      if (st.wantFlavor && st.wantFlavor !== st.flavor) now += " · " + t("下次更新换成 targetSdk {n}", { n: st.wantFlavor });
      if (st.only36) now += " · " + t("系统已不让装 targetSdk 28，只能用 36");
      $("upd-flavor-now").textContent = now;
    }
    $("upd-channel").querySelector("option[value=pinned]").textContent = st.channel === "pinned" && st.pin ? t("CLI：固定 {v}", { v: st.pin }) : t("CLI：固定版本…");
    let moving = st.checking;
    $("upd-items").innerHTML = st.items.map((it) => {
      const busy = it.state === "downloading" || it.state === "installing" || it.state === "verifying";
      moving ||= busy;
      const ver = esc(it.current || "?") + (it.latest && it.latest !== it.current && it.state !== "uptodate" ? " → " + esc(it.latest) : "");
      const prog = it.state === "downloading" && it.total ? `（${fmtSize(it.done) || "0 MB"} / ${fmtSize(it.total)} · ${Math.floor(it.done * 100 / it.total)}%）`
        : (it.state === "installing" || it.state === "verifying") && it.total ? `（${Math.floor(it.done * 100 / it.total)}%）` : "";
      const cls = it.state === "error" || it.state === "damaged" || it.state === "missing" ? "err" : it.state === "uptodate" ? "ok" : it.state === "unknown" ? "" : "warn";
      const btn = it.state === "missing" ? t("安装…") : it.state === "available" ? (it.id === "agy" ? t("更新") : t("下载并安装"))
        : it.state === "ready" ? t("安装") : it.state === "damaged" ? t("修复") : it.state === "error" && it.latest ? t("重试") : "";
      // 工具包：随时可以逐个核对文件；坏了就「修复」（重装同一版本）
      const act = it.state === "damaged" ? "repair" : it.state === "missing" ? "pick" : "";
      const verifyBtn = it.id === "devkit" && it.current && ["uptodate", "unknown", "error", "damaged"].includes(it.state)
        ? `<button class="btn sm ghost" data-item="devkit" data-act="verify">${t("校验")}</button>` : "";
      // 从本地文件装（离线、或者已经用电脑下好了）：外壳弹系统文件选择器，认身份、替换都在外壳里做
      const localBtn = it.id === "devkit" && !busy && window.CCApp && CCApp.pickDevkit
        ? `<button class="btn sm ghost" data-item="devkit" data-act="local" title="${esc(t("选一个已经下好的工具包文件来安装"))}">${t("本地文件…")}</button>` : "";
      const unBtn = (it.id === "devkit" || it.id === "agy") && it.current && !busy && window.CCApp && CCApp.uninstall
        ? `<button class="btn sm ghost danger" data-item="${esc(it.id)}" data-act="uninstall">${t("卸载")}</button>` : "";
      const verBtn = it.id === "agy" && it.current && !busy
        ? `<button class="btn sm ghost" data-item="agy" data-act="versions">${t("版本…")}</button>` : "";
      return `<div class="row-actions" style="justify-content:space-between">
        <div><b>${esc(it.name)}</b> <span class="tiny">${ver}</span><br>
          <span class="prov-state ${cls}" style="margin:0">${UPD_TEXT[it.state] || esc(it.state)}${prog}${it.message ? " · " + esc(it.message) : ""}</span></div>
        <div class="row-actions">${verifyBtn}${localBtn}${verBtn}${unBtn}${btn ? `<button class="btn sm" data-item="${esc(it.id)}"${act ? ` data-act="${act}"` : ""}>${btn}</button>` : ""}</div></div>`;
    }).join("");
    const v = st.verify;
    if (v && v.manifest && (v.missing || v.changed) && (v.samples || []).length)
      $("upd-items").insertAdjacentHTML("beforeend", `<pre class="tiny mono" style="white-space:pre-wrap;margin:6px 0 0;color:var(--fg3)">${esc(v.samples.join("\n"))}${v.missing + v.changed > v.samples.length ? "\n…" : ""}</pre>`);
    if (orphanVisit !== visit) { orphanVisit = visit; loadOrphans(); }
    $("upd-last").textContent = st.checking ? t("检查中…") : st.error ? "✗ " + st.error
      : st.lastCheck ? t("上次检查：{at}", { at: new Date(st.lastCheck).toLocaleString() }) : t("还没检查过");
    clearTimeout(updPoll);
    updWasMoving = !!(moving || st.checking);
    // 点完按钮 / 换完渠道后的一小段时间也接着刷：后台的检查、换版本要过一会儿才开始，只看「正在进行」会漏掉结果
    if (moving || st.checking || Date.now() < updFollowUntil) updLater(1500, visit);
    return st;
  }
  /** Claude Code 版本选单：跟随 stable / latest，或固定到某一版（固定后自动更新、检查更新都不动它） */
  async function openClaudeVersions() {
    if ($("ccv-pick")) return;
    const it = ((lastUpd && lastUpd.items) || []).find((x) => x.id === "agy") || {};
    const mode = (lastUpd && lastUpd.channel) || "stable", pin = (lastUpd && lastUpd.pin) || "";
    const m = document.createElement("div");
    m.id = "ccv-pick";
    m.innerHTML = `<div class="sheet-panel mp-panel">
      <div class="mp-head"><b>${t("Antigravity 版本")}</b><button class="mp-x" type="button" aria-label="${t("关闭")}">${uiI("x")}</button></div>
      <div class="mp-lbl">${t("跟随渠道（自动更新跟着它走）")}</div><div class="ccv-ch"><div class="tiny">${t("读取中…")}</div></div>
      <div class="mp-lbl">${t("固定到某一版（自动更新不再改它）")}</div>
      <label class="searchbox mp-sb"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg><input class="mp-q" type="search" inputmode="decimal" autocomplete="off" placeholder="${t("搜索版本号")}"></label>
      <div class="mp-list"><div class="tiny">${t("读取中…")}</div></div>
      <div class="tiny mp-note">${t("登录、会话和设置不受影响。")}</div></div>`;
    OV.open(m, { kind: "modal", keep: true, cover: true });
    const close = () => OV.close(m);
    m.addEventListener("click", (e) => { if (e.target === m || e.target.closest(".mp-x")) close(); });
    let info;
    try { info = await api("/api/agy/versions?lang=" + encodeURIComponent(I18N.lang || "zh")); } catch (e) { info = { ok: false, message: e.message, versions: [] }; }
    if (!m.isConnected) return;
    const chBox = m.querySelector(".ccv-ch"), list = m.querySelector(".mp-list"), q = m.querySelector(".mp-q");
    const ver = info.verified || {}, bad = info.bad || {};
    // 验证状态：验过的写上在哪台设备上验的；有问题的给出原因（维护者经 cccodroid.net 发布的签名记录，见 gw/ccverified.mjs）
    // 网关已把 targetSdk 传下来：28 包和 36 包走的执行方式不同，验过的是哪一种要写出来（构建报告第四节）
    const sdk = (r) => (r.targetSdk ? ` · targetSdk ${r.targetSdk}` : "");
    const vTip = (v) => ver[v] ? t("真机验证过：{who}", { who: ver[v].map((r) => `${r.device} · Android ${r.android}${sdk(r)}（${r.at}）`).join("；") }) : "";
    // 标记后面直接写在哪台设备上验的（手机上长按看不到 title）：第一台 + 「等 N 台」
    const okMark = (v) => `<b class="ccv-ok">${t("已验证")}</b> · ${esc(`${ver[v][0].device} · Android ${ver[v][0].android}${sdk(ver[v][0])}`)}${ver[v].length > 1 ? " " + esc(t("等 {n} 台", { n: ver[v].length })) : ""}`;
    const badLine = (v) => bad[v] ? `<small class="ccv-bad">${esc(t("有已知问题：{why}", { why: bad[v].text }) + (bad[v].fixed ? " · " + t("{v} 已修", { v: bad[v].fixed }) : ""))}</small>` : "";
    const chRow = (ch, v, sub) => `<button type="button" class="mp-item${mode === ch ? " cur" : ""}" data-ch="${ch}"${vTip(v) ? ` title="${esc(vTip(v))}"` : ""}><span>${t("跟随 {ch}", { ch })}${v ? " · " + esc(v) : ""}</span><small>${esc(sub)}${v && ver[v] ? " · " + okMark(v) : v && !bad[v] ? " · " + t("还没验证") : ""}</small>${badLine(v)}</button>`;
    chBox.innerHTML = chRow("stable", info.stable, t("官方稳定渠道")) + chRow("latest", info.latest, t("最新发布，比 stable 新，也可能没那么稳"));
    const tags = (v) => [v === info.stable ? "stable" : "", v === info.latest ? "latest" : "", v === it.current ? t("当前装的") : "", mode === "pinned" && v === pin ? t("已固定") : ""].filter(Boolean).join(" · ");
    const paint = () => {
      const kw = q.value.trim();
      const vs = (info.versions || []).filter((v) => !kw || v.includes(kw));
      list.innerHTML = vs.slice(0, 200).map((v) => {
        const tg = esc(tags(v)), ok = ver[v] ? okMark(v) : "";
        return `<button type="button" class="mp-item${mode === "pinned" && v === pin ? " cur" : ""}" data-v="${esc(v)}"${vTip(v) ? ` title="${esc(vTip(v))}"` : ""}><span>${esc(v)}</span>${tg || ok ? `<small>${[tg, ok].filter(Boolean).join(" · ")}</small>` : ""}${badLine(v)}</button>`;
      }).join("")
        || `<div class="tiny">${info.versions && info.versions.length ? t("没有匹配的版本") : esc(info.message || t("取不到版本列表"))}</div>`;
    };
    paint();
    q.addEventListener("input", paint);
    m.querySelector(".mp-panel").addEventListener("click", async (e) => {
      const b = e.target.closest(".mp-item");
      if (!b) return;
      const ch = b.dataset.ch || "pinned", v = b.dataset.v || "";
      if (ch === mode && (ch !== "pinned" || v === pin) && it.state !== "missing") { close(); toast(t("已经是这个设置")); return; }
      const target = ch === "pinned" ? v : info[ch];
      if (target && bad[target] && !confirm(t("{v} 有已知问题：{why}\n\n仍然换到这一版？", { v: target, why: bad[target].text }))) return;
      close();
      const r = await post("/api/app/upd_set", ch === "pinned" ? { channel: ch, version: v } : { channel: ch }).catch((e2) => ({ ok: false, message: e2.message }));
      // 卸载过（未安装）：改设置不会自动装回，要再明说装一次
      if (it.state === "missing" && r.ok !== false) {
        const r2 = await post("/api/app/upd_apply", { item: "agy", version: ch === "pinned" ? v : ch }).catch((e2) => ({ ok: false, message: e2.message }));
        toast(r2.message || (r2.ok ? t("开始") : t("失败")), !r2.ok);
      } else toast(r.ok === false ? (r.message || t("失败")) : ch === "pinned" ? t("已固定到 {v}，正在切换", { v }) : t("已改为跟随 {ch}", { ch }), r.ok === false);
      followUpd(); updRev++; updLater(500);
    });
  }
  $("upd-items").addEventListener("click", async (e) => {
    const btn = e.target.closest && e.target.closest("button[data-item]");
    const item = btn ? btn.dataset.item : (e.target.dataset && e.target.dataset.item);
    if (!item || (btn && btn.disabled)) return;
    const act = btn ? btn.dataset.act : e.target.dataset.act;
    if (act === "pick" || act === "versions") { openClaudeVersions(); return; }   // 卸载后重装、平时换版本：都走版本选单
    if (act === "uninstall") {
      const msg = item === "devkit"
        ? t("卸载开发工具包？\n\n会删掉整个工具包，连同装在里面的组件、加装的模块、你用 pip / npm -g / pkg 装的东西，然后回到首次安装，重新选下载来源和模块。\n\n会话、工作区、登录和设置都保留。正在跑的终端会被关掉。")
        : t("卸载 Antigravity？\n\n删掉已下载的 Antigravity 程序，之后不会自动装回。要用时在这里点「安装…」装回。\n\n登录、会话和设置都保留；没装的时候发消息会提示先安装。");
      if (!confirm(msg)) return;
      CCApp.uninstall(item);
      return;
    }
    if (act === "local") {
      if (!confirm(t("从本地文件安装开发工具包？\n\n选一个 devkit-cc.codroid.tar.gz（或 .tar），可以在 GitHub 发布页或 cccodroid.net 下载。装之前会核对它是不是已发布的版本；装的时候暂停服务 1–2 分钟。\n你用 pip / npm -g 装进工具包的东西会被保留。"))) return;
      CCApp.pickDevkit();
      return;
    }
    if (act === "verify" || act === "repair") {
      if (act === "repair" && !confirm(t("修复开发工具包？\n\n会重新下载当前这一版你装着的部分（断点续传）并重装，装的时候暂停服务 1–2 分钟。\n你用 pip / npm -g 装进工具包的东西会被保留。"))) return;
      if (btn) btn.disabled = true;
      try {
        const r = await post(act === "verify" ? "/api/app/upd_verify" : "/api/app/upd_repair", { full: true }).catch((e2) => ({ ok: false, message: e2.message }));
        toast(r.message || (r.ok ? t("开始") : t("失败")), !r.ok);
        followUpd(); updRev++; updLater(500);
      } finally { if (btn && btn.isConnected) btn.disabled = false; }
      return;
    }
    if (item === "devkit" && !confirm(t("更新开发工具包？\n\n要下多少见这一项旁边标的大小（断点续传），装的时候会暂停服务 1–2 分钟。\n你用 pip / npm -g 装进工具包的东西会被保留。"))) return;
    if (btn) btn.disabled = true;
    try {
      const r = await post("/api/app/upd_apply", { item }).catch((e2) => ({ ok: false, message: e2.message }));
      toast(r.message || (r.ok ? t("开始") : t("失败")), !r.ok);
      followUpd(); updRev++; updLater(500);
    } finally { if (btn && btn.isConnected) btn.disabled = false; }
  });
  // ── 通知（只有 cccodroid：GatewayService 订阅事件流发通知）──
  let ntfPoll = 0;
  const isTransientSetErr = (e) => /HTTP 50[234]|Failed to fetch|NetworkError|Load failed/i.test((e && e.message) || "");
  async function loadNotify() {
    const visit = setVisit;
    if (!setVisible("device", visit)) return;
    let st;
    try {
      st = await api("/api/app/notify_status");
      if (!st?.ok && st?.message && st.state !== "unsupported") throw new Error(st.message);
    } catch (e) {
      if (!setVisible("device", visit)) return;
      // 网关刚起 / 断网：以前直接隐藏整块，和「这个版本没有这项」分不出来（稳定性报告 FIND-032）
      $("ntf-err").textContent = t("读取失败") + (e && e.message ? "：" + e.message : "");
      $("ntf-err-block").classList.remove("hidden");
      if (isTransientSetErr(e)) { clearTimeout(ntfPoll); ntfPoll = setTimeout(() => { if (setVisible("device", visit)) loadNotify(); }, 2000); }
      return;
    }
    if (!setVisible("device", visit)) return;
    clearTimeout(ntfPoll);
    $("ntf-err-block").classList.add("hidden");
    $("ntf-field").classList.toggle("hidden", !st.ok);
    if (!st.ok) return;                              // 开发端 / 旧版：没有这项
    $("ntf-field").classList.remove("hidden");
    $("ntf-done").checked = !!st.done;
    $("ntf-ask").checked = !!st.ask;
    // 系统层面关掉了（整个应用 / 单个渠道）：开关开着也收不到，说清楚并给个入口
    const off = !st.system ? t("系统设置里关掉了本应用的通知，上面的开关不起作用。")
      : (st.ask && !st.chAsk) || (st.done && !st.chDone) ? t("系统设置里关掉了其中一类通知（「等你确认」或「任务完成」）。") : "";
    $("ntf-off").textContent = off;
    $("ntf-off").classList.toggle("hidden", !off);
    $("ntf-actions").classList.toggle("hidden", !off);
  }
  for (const k of ["done", "ask"])
    // 没存上：说出来，并按网关的真实状态把开关拨回去（#177-7）
    $("ntf-" + k).addEventListener("change", (e) => post("/api/app/notify_set", { [k]: e.target.checked })
      .then((j) => { if (j && j.ok === false) throw new Error(j.message || t("保存失败")); })
      .then(loadNotify, (err) => { toast(t("保存失败：{msg}", { msg: err.message || "" }), true); loadNotify(); }));
  $("ntf-sys").addEventListener("click", () => appPost("/api/app/notify_settings"));
  $("ntf-retry").addEventListener("click", () => loadNotify());
  // 去系统设置里改完通知权限再回来，设置页不会重新打开：状态要自己重拉一次，不然一直显示改之前的（稳定性报告 FIND-031）
  document.addEventListener("visibilitychange", () => { if (!document.hidden && setOpen) loadNotify(); });

  // ── 设备工具（只有 cccodroid：DeviceTools.java + A11y.java，经 device-mcp.mjs 给 Claude）──
  const devName = (n) => ({
    device_status: t("设备状态"), notify: t("发通知"), clipboard_read: t("读剪贴板"), clipboard_write: t("写剪贴板"),
    open: t("打开应用 / 链接 / 日历…"), share_file: t("分享文件"), app_list: t("已装应用列表"),
    screen_read: t("读屏"), screen_tap: t("点按"), screen_swipe: t("滑动 / 滚动"), screen_type: t("输入文字"), screen_key: t("返回 / 主页等按键"), screenshot: t("截屏"),
  })[n] || n;
  function devRender(st) {
    $("dev-field").classList.remove("hidden");
    $("dev-on").checked = !!st.on;
    const box = $("dev-tools");
    box.replaceChildren();
    for (const tl of st.tools || []) {
      const l = document.createElement("label");
      l.className = "tiny";
      l.style.cssText = "display:flex;gap:6px;align-items:center";
      l.innerHTML = `<input type="checkbox" style="width:auto;margin:0"${tl.enabled ? " checked" : ""}${st.on ? "" : " disabled"}><span>${esc(devName(tl.name))}</span>`;
      l.firstChild.addEventListener("change", (e) => devSet({ tool: tl.name, enabled: e.target.checked }));
      box.appendChild(l);
    }
    const a = st.a11y || {};
    $("dev-a11y").value = a.mode || "off";
    $("dev-a11y").disabled = !st.on;
    $("dev-idle").value = a.idle || 10;
    $("dev-idle-row").classList.toggle("hidden", a.mode !== "auto");
    const s = $("dev-a11y-state");
    s.className = "prov-state " + (a.connected ? "ok" : a.mode === "off" ? "" : "warn");
    s.textContent = a.connected ? t("无障碍服务：已连接") : a.mode === "off" ? t("无障碍服务：关") : t("无障碍服务：现在没开（用到时再开）");
    // 自己开不了（没 WRITE_SECURE_SETTINGS）时，只能让用户去系统设置里开；安卓 13+ 侧载的应用还要先「允许受限设置」
    $("dev-a11y-how").textContent = a.mode !== "off" && !a.canToggle
      ? t("还没激活 Shizuku，应用没法自己开关无障碍：去系统无障碍设置里手动打开 Nyavity。安卓 13 起，侧载的应用要先在 应用信息 → 右上角菜单 → 允许受限设置。")
      : "";
    if (st.message) toast(st.message, true);
  }
  // 网关转发失败也回 200（{ ok:false, message }，没有工具清单）：不能拿它去重画，否则清单清空、无障碍状态乱报（审查 D-R01）
  // 没存上：重读一遍，开关回到真实状态（审查 D-05）；连重读也失败（网关断了）就退回上次画过的那份，别把没存上的值留在开关上（审查 #52 D-05）
  let lastDev = null, devPoll = 0;
  const devBack = (visit) => {
    if (!setVisible("device", visit)) return;
    return loadDev().then((ok) => { if (setVisible("device", visit) && !ok && lastDev) devRender(lastDev); });
  };
  function devSet(body) {
    const visit = setVisit;
    const ok = latest("dev");
    return post("/api/app/dev_set", body).then((st) => {
      if (!st || st.ok === false || !Array.isArray(st.tools)) {
        if (!ok()) return;
        toast((st && st.message) || t("保存失败"), true);
        return devBack(visit);
      }
      if (!ok() || !setVisible("device", visit)) return;
      lastDev = st; devRender(st);
      // 打开设备工具、切读屏模式都要在原生对话框里点头（DeviceTools.set）：提示一下，点完把状态拉回来
      if (st.message && (body.a11y || body.on === true)) {
        toast(st.message);
        const was = JSON.stringify([st.on, st.a11y?.mode]);
        const until = Date.now() + 60000;
        const tick = async () => {
          if (!setVisible("device", visit)) return;
          await loadDev();
          if (setVisible("device", visit) && Date.now() < until && JSON.stringify([lastDev?.on, lastDev?.a11y?.mode]) === was) devPoll = setTimeout(tick, 1500);
        };
        clearTimeout(devPoll); devPoll = setTimeout(tick, 1500);
      }
    })
    .catch((e2) => { if (!ok()) return; toast(e2.message, true); devBack(visit); });
  }
  async function loadDev() {
    const visit = setVisit;
    if (!setVisible("device", visit)) return false;
    const ok = latest("dev");
    let st;
    try {
      st = await api("/api/app/dev_status");
      if (!st?.ok && st?.message && st.state !== "unsupported") throw new Error(st.message);
    } catch (e) {
      if (!ok() || !setVisible("device", visit)) return false;
      // 同通知：首读失败要说出原因、给重试，不能和「这个版本没有设备工具」一样整块隐藏（FIND-032）
      $("dev-err").textContent = t("读取失败") + (e && e.message ? "：" + e.message : "");
      $("dev-err-block").classList.remove("hidden");
      if (isTransientSetErr(e)) { clearTimeout(devPoll); devPoll = setTimeout(() => { if (setVisible("device", visit)) loadDev(); }, 2000); }
      return false;
    }
    if (!ok() || !setVisible("device", visit)) return false;
    $("dev-err-block").classList.add("hidden");
    $("dev-field").classList.toggle("hidden", !st.ok);
    if (!st.ok) return false;
    lastDev = st;
    devRender(st);
    return true;
  }
  function deviceConsentTicket(event, operation, argument) {
    if (!(event.isTrusted || selectionChangesFromUser.has(event)) || !setVisible("device")) return {};
    const pageTicket = window.CCApp?.deviceConsentTicket?.(operation, argument);
    return pageTicket ? { pageTicket } : {};
  }
  $("dev-on").addEventListener("change", (e) => {
    const on = e.target.checked;
    devSet({ on, ...(on && deviceConsentTicket(e, "dev_set", "1:")) });
  });
  $("dev-a11y").addEventListener("change", (e) => {
    const a11y = e.target.value;
    devSet({ a11y, ...(a11y !== "off" && deviceConsentTicket(e, "dev_set", "0:" + a11y)) });
  });
  $("dev-idle").addEventListener("change", (e) => devSet({ idle: Number(e.target.value) || 10 }));
  $("dev-a11y-sys").addEventListener("click", () => appPost("/api/app/a11y_settings"));
  $("dev-retry").addEventListener("click", () => loadDev());

  // 打开更新页时自动查一次：正在查 / 下 / 装时补挂轮询窗口；否则若本进程尚未查过或距上次超过 10 分钟就触发检查（手动按钮无节流）
  async function updOnOpen() {
    const visit = setVisit, st = await loadUpd();
    if (!st || !setVisible("update", visit)) return;
    const busy = (st.items || []).some((it) => ["downloading", "installing", "verifying"].includes(it.state));
    if (st.checking || busy) { followUpd(); updLater(1000, visit); return; }
    if (Date.now() < updFollowUntil || (st.checkedOnce !== false && Date.now() - (st.lastCheck || 0) < 10 * 60_000)) return;
    followUpd();
    await post("/api/app/upd_check").catch(() => {});
    updRev++; updLater(300, visit);
  }
  $("upd-check").addEventListener("click", async () => {
    // 200 + {ok:false} 也是失败，以前只接网络错误，按钮像没反应（195-M.8）
    let r = null;
    try { r = await post("/api/app/upd_check"); } catch (e2) { return toast(e2.message, true); }
    if (r && r.ok === false) toast(r.message || t("检查更新失败"), true);
    followUpd(); updRev++; updLater(300);
  });
  $("upd-flavor").addEventListener("change", async (e) => {
    const v = e.target.value;
    if (v !== "auto" && lastUpd && v !== lastUpd.flavor &&
        !confirm(t("换成 targetSdk {n} 的安装包？\n\n会下载同一版本的另一套安装包（约 14 MB）覆盖安装，对话、设置、工具包都保留。安装时应用会重启一次。", { n: v }))) {
      e.target.value = (lastUpd && lastUpd.flavorPref) || "auto"; return;
    }
    const r = await post("/api/app/upd_set", { flavor: v }).catch((e2) => ({ ok: false, message: e2.message }));
    if (r.refused) alert(r.message);
    else if (r.ok === false) toast(r.message, true);
    followUpd(); loadUpd(true);
  });
  // 存不上（网关回 ok:false 或断了）：开关先退回上次读到的值，再重读（审查 #52 D-05）
  const updBack = (msg) => {
    toast(msg || t("保存失败"), true);
    if (lastUpd && lastUpd.items) {
      $("upd-auto").checked = !!lastUpd.auto;
      if ($("upd-ghproxy")) $("upd-ghproxy").checked = lastUpd.ghProxy !== undefined ? !!lastUpd.ghProxy : !!(state.settings && state.settings.ghProxy);
      $("upd-channel").value = lastUpd.channel === "pinned" ? "pinned" : lastUpd.channel || "stable";
    }
    loadUpd(true);
  };
  $("upd-auto").addEventListener("change", (e) => post("/api/app/upd_set", { auto: e.target.checked })
    .then((r) => (r && r.ok === false ? updBack(r.message) : loadUpd(true))).catch((e2) => updBack(e2.message)));
  $("upd-notices")?.addEventListener("change", async (e) => {
    const want = e.target.checked;
    try {
      const r = await post("/api/settings", { remoteNotices: want });
      if (!r || r.ok === false) throw new Error((r && (r.error || r.message)) || t("保存失败"));
      if (state.settings) state.settings.remoteNotices = want;
    } catch (e2) {
      e.target.checked = !want;
      toast(e2.message || t("保存失败"), true);
    }
  });
  $("upd-ghproxy")?.addEventListener("change", async (e) => {
    const want = e.target.checked;
    try {
      const r = await post("/api/settings", { ghProxy: want });
      if (!r || r.ok === false) throw new Error((r && (r.error || r.message)) || t("保存失败"));
      if (state.settings) state.settings.ghProxy = want;
      if (lastUpd && lastUpd.items) loadUpd(true);
    } catch (e2) {
      e.target.checked = !want;
      toast(e2.message || t("保存失败"), true);
    }
  });
  $("upd-channel").addEventListener("change", (e) => {
    // 固定版本要先挑一版：开选单，下拉框先退回原样，挑完 loadUpd 会刷新成「固定 x.y.z」
    if (e.target.value === "pinned") { e.target.value = (lastUpd && lastUpd.channel) || "stable"; openClaudeVersions(); return; }
    followUpd(); post("/api/app/upd_set", { channel: e.target.value }).then((r) => (r && r.ok === false ? updBack(r.message) : loadUpd(true))).catch((e2) => updBack(e2.message));
  });
  $("priv-ka").addEventListener("change", async (e) => {
    const ck = e.target, on = ck.checked;
    if (on && !confirm(t("开启后台保活增强？\n\n会改几项系统设置：幽灵进程上限（影响所有应用）、本应用的电池白名单与后台运行限制。关掉开关会恢复前两项。"))) {
      ck.checked = false; return;
    }
    ck.disabled = true;
    try {
      const out = $("priv-ka-result");
      out.className = "prov-state"; out.textContent = on ? t("正在应用…") : t("正在恢复…");
      const r = await post("/api/priv/keepalive", { enable: on, ...(on && deviceConsentTicket(e, "keepalive", "1")) }).catch((e2) => ({ ok: false, message: e2.message }));
      out.className = "prov-state " + (r.ok ? "ok" : "err");
      out.textContent = r.ok
              ? (on ? t("✓ 已应用") + (r.phantom ? t("（幽灵进程上限 {n}）", { n: r.phantom }) : "") : t("✓ 已恢复"))
        : "✗ " + (r.message || t("失败"));
      await loadPriv();
      // 关的时候有几步没恢复成：开关留在开着，再点一次关就是重试（GHSA-7wwv）
      if (!on && !r.ok) $("priv-ka").checked = true;
    } finally {
      if (ck.isConnected) ck.disabled = false;
    }
  });

  // 特权命令免确认：打开时由应用弹原生的免责说明（这里不另问一遍），点了「打开」才生效
  $("priv-na").addEventListener("change", async (e) => {
    const ck = e.target, on = ck.checked, out = $("priv-na-result");
    ck.disabled = true;
    try {
      out.className = "prov-state"; out.textContent = on ? t("请在弹出的说明里确认…") : t("正在关闭…");
      const minutes = +$("priv-na-hours").value || 1440;
      const r = await post("/api/priv/noask", { enable: on, minutes, ...(on && deviceConsentTicket(e, "noask", String(minutes))) }).catch((e2) => ({ ok: false, message: e2.message }));
      out.className = "prov-state " + (r.ok ? (on ? "warn" : "ok") : "err");
      out.textContent = r.ok ? (on ? t("已打开：特权命令不再逐条确认") : t("✓ 已关闭，恢复逐条确认")) : "✗ " + (r.message || t("失败"));
      await loadPriv();
    } finally {
      if (ck.isConnected) ck.disabled = false;
    }
  });

  // ── 内存管家（cc-mem）──
  function fillMem() {
    const g = (state.settings && state.settings.memGuard) || {};
    $("mem-on").checked = !!g.enabled;
    if (document.activeElement !== $("mem-wl")) $("mem-wl").value = (g.whitelist || []).join("\n");
  }
  function memOut(cls, text) { const o = $("mem-result"); o.className = "prov-state " + cls; o.textContent = text; }
  const GB = (b) => (b / 1073741824).toFixed(1) + "G";
  let memSeq = 0;
  function saveMem(patch) {
    const n = ++memSeq;
    // 串入 saveQ：既防与 saveSettings 并发互盖，也防 refreshSettings 看到 savePending>0 却拿到已兑现 saveQ 形成微任务请求风暴
    saveGen++; savePending++;
    const run = async () => {
      let r;
      try { r = await api("/api/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ memGuard: patch }) }); }
      catch (e) { if (n !== memSeq) e.stale = true; throw e; }
      // 连着存了两次、回执倒着到：只认最后一次的，旧的那份别把界面退回去（审查 #52 S2-04）
      if (n !== memSeq) return r;
      if (r && r.settings) state.settings.memGuard = r.settings.memGuard;
      fillMem();
      return r;
    };
    const p = saveQ.then(run, run);
    saveQ = p.catch(() => {}).finally(() => { savePending--; });
    return p;
  }
  $("mem-on").addEventListener("change", async (e) => {
    const on = e.target.checked;
    if (on && !confirm(t("开启内存管家？\n\n开启后，清理时会停掉白名单以外的后台应用：它们要等你再打开、或被系统重新唤起才会恢复，这段时间可能收不到它们的消息。要一直收消息的应用（比如聊天软件）请加进白名单。"))) {
      e.target.checked = false; return;
    }
    try { await saveMem({ enabled: on }); memOut("ok", on ? t("✓ 已开启") : t("✓ 已关闭")); }
    catch (e2) { if (!e2.stale) e.target.checked = !on; memOut("err", "✗ " + e2.message); }
  });
  $("mem-actions").addEventListener("click", async (e) => {
    const act = e.target.dataset && e.target.dataset.act;
    if (!act) return;
    if (act === "save") {
      const wl = $("mem-wl").value.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean);
      const bad = wl.filter((x) => !/^[A-Za-z][\w]*(\.[\w]+)+$/.test(x));
      if (bad.length) return memOut("err", t("不是合法的包名：{list}", { list: bad.join("、") }));
      try { await saveMem({ whitelist: wl }); memOut("ok", t("✓ 白名单已保存（{n} 个）", { n: wl.length })); }
      catch (e2) { memOut("err", "✗ " + e2.message); }
      return;
    }
    if (act === "status") {
      memOut("", t("正在统计…"));
      const r = await api("/api/mem/status").catch((e2) => ({ ok: false, message: e2.message }));
      if (!r.ok) return memOut("err", "✗ " + (r.message || t("失败")));
      const stop = r.apps.filter((a) => !a.protect), sum = stop.reduce((n, a) => n + a.pss, 0);
      memOut("ok", t("可用 {avail} / 共 {total}。可停的后台应用 {n} 个，约占 {sum}：{list}", {
        avail: GB(r.mem.available), total: GB(r.mem.total), n: stop.length, sum: GB(sum),
        list: stop.slice(0, 8).map((a) => a.pkg).join("、") + (stop.length > 8 ? " …" : ""),
      }));
      return;
    }
    if (act === "clear") {
      if (!$("mem-on").checked) return memOut("err", t("先打开上面的开关"));
      memOut("", t("正在清理…"));
      const r = await api("/api/mem/clear", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch((e2) => ({ ok: false, message: e2.message }));
      if (!r.ok) return memOut("err", "✗ " + (r.message || t("失败")));
      // 没停下的单独说（#107 09-003）：以前全算停了
      const failed = r.failed || [];
      const msg = r.stopped.length
        ? t("✓ 停了 {n} 个，可用内存 {a} → {b}", { n: r.stopped.length, a: GB(r.availableBefore), b: GB(r.availableAfter) })
        : failed.length ? "" : t("没有可停的后台应用");
      const bad = failed.length ? t("{n} 个没停下：{list}", { n: failed.length, list: failed.slice(0, 8).join("、") + (failed.length > 8 ? " …" : "") }) : "";
      memOut(failed.length ? "err" : "ok", [msg, bad].filter(Boolean).join("；"));
    }
  });

  // ── 耗电卡：小时 / 日 / 周三档，SVG 手画（像 macOS 的电池页：上面电量，下面用量柱）──
  const en = { view: "hour", data: null, sel: -1 };
  const enW = 320, enH = 96, enTop = 6, enBot = 80;
  const enPct = (x) => (Math.round(x * 10) / 10) + "%";
  function enLabel(b, view, long) {
    if (view === "hour") {
      const a = new Date(b.t), z = new Date(b.t + 3600e3), hm = (d) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      return long ? hm(a) + "–" + hm(z) : String(a.getHours()).padStart(2, "0");
    }
    const [y, m, d] = b.t.split("-").map(Number), dt = new Date(y, m - 1, d);
    if (!long) return (m) + "/" + d;
    if (view === "day") return dt.toLocaleDateString([], { month: "short", day: "numeric", weekday: "short" });
    const e = new Date(dt); e.setDate(e.getDate() + 6);
    return dt.toLocaleDateString([], { month: "short", day: "numeric" }) + " – " + e.toLocaleDateString([], { month: "short", day: "numeric" });
  }
  /** 柱状图：series = [[键, 样式类]]，后面的叠画在前面的上面（比如亮屏里套前台）；fmtMax 给左上角的刻度 */
  function enBars(bars, series, fmtMax, labelEvery) {
    const n = bars.length, slot = enW / n, bw = Math.max(2, slot * 0.68);
    const max = Math.max(...bars.flatMap((b) => series.map(([k]) => b[k] || 0)), 0);
    if (!(max > 0)) return null;
    let s = `<line class="grid" x1="0" x2="${enW}" y1="${enTop}" y2="${enTop}"/><line class="grid" x1="0" x2="${enW}" y1="${enBot}" y2="${enBot}"/>`;
    s += `<text x="${enW}" y="${enTop - 1}" text-anchor="end">${esc(fmtMax(max))}</text>`;
    bars.forEach((b, i) => {
      const x = i * slot + (slot - bw) / 2, dim = en.sel >= 0 && en.sel !== i ? " dim" : "";
      for (const [k, cls] of series) {
        const h = ((b[k] || 0) / max) * (enBot - enTop);
        if (h > 0) s += `<rect class="bar ${cls}${dim}" x="${x.toFixed(1)}" y="${(enBot - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(h, 0.8).toFixed(1)}" rx="1.5"/>`;
      }
      if (i % labelEvery === 0) s += `<text x="${(i * slot + slot / 2).toFixed(1)}" y="${enH - 4}" text-anchor="middle">${esc(enLabel(b, en.data.view))}</text>`;
      s += `<rect class="hit" data-i="${i}" x="${(i * slot).toFixed(1)}" y="0" width="${slot.toFixed(1)}" height="${enH}"/>`;
    });
    return s;
  }
  /** 电量曲线（近 24 小时）：充电的时段铺一层绿底 */
  function enLevels(levels, now) {
    if (levels.length < 2) return null;
    const t0 = now - 24 * 3600e3, X = (t) => ((t - t0) / (24 * 3600e3)) * enW, Y = (v) => enBot - (v / 100) * (enBot - enTop);
    let s = [0, 50, 100].map((v) => `<line class="grid" x1="0" x2="${enW}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${enW}" y="${Y(v) - 1}" text-anchor="end">${v}%</text>`).join("");
    for (let i = 1; i < levels.length; i++) {
      // 中间隔了超过半小时（关机 / 网关没跑）就断开，不连成一条假的直线
      if (levels[i][2] && levels[i - 1][2] && levels[i][0] - levels[i - 1][0] < 1800e3)
        s += `<rect class="chg" x="${X(levels[i - 1][0]).toFixed(1)}" y="${enTop}" width="${(X(levels[i][0]) - X(levels[i - 1][0])).toFixed(1)}" height="${enBot - enTop}"/>`;
    }
    let seg = [];
    const flush = () => {
      if (seg.length > 1) {
        const pts = seg.map((l) => X(l[0]).toFixed(1) + "," + Y(l[1]).toFixed(1)).join(" ");
        s += `<polygon class="lvl-a" points="${X(seg[0][0]).toFixed(1)},${enBot} ${pts} ${X(seg[seg.length - 1][0]).toFixed(1)},${enBot}"/><polyline class="lvl" points="${pts}"/>`;
      }
      seg = [];
    };
    levels.forEach((l, i) => { if (i && l[0] - levels[i - 1][0] > 1800e3) flush(); seg.push(l); });
    flush();
    for (let h = 0; h < 24; h += 6) {
      const d = new Date(now - (24 - h) * 3600e3); d.setMinutes(0, 0, 0);
      const t = d.getTime() + 3600e3;
      s += `<text x="${X(t).toFixed(1)}" y="${enH - 4}" text-anchor="middle">${String(new Date(t).getHours()).padStart(2, "0")}</text>`;
    }
    return s;
  }
  function enChart(title, legend, body) {
    if (!body) return "";
    return `<div class="en-chart"><div class="en-t"><span>${esc(title)}</span><span>${legend || ""}</span></div><svg viewBox="0 0 ${enW} ${enH}">${body}</svg></div>`;
  }
  const enDot = (cls, text) => `<span class="en-dot ${cls}"><i></i>${esc(text)}</span>`;
  function enCaption() {
    const d = en.data;
    if (!d) return;
    const pick = en.sel >= 0 ? [d.bars[en.sel]] : d.bars;
    const tot = pick.reduce((a, b) => { for (const k of ["c", "f", "s", "d"]) a[k] += b[k] || 0; return a; }, { c: 0, f: 0, s: 0, d: 0 });
    const head = en.sel >= 0 ? enLabel(d.bars[en.sel], d.view, true) : t({ hour: tk("近 24 小时"), day: tk("近 14 天"), week: tk("近 12 周") }[d.view]);
    const parts = [t("本应用 CPU {d}", { d: fmtDur(tot.c * 1000) })];
    if (d.native) parts.push(t("前台 {d}", { d: fmtDur(tot.f * 1000) }), t("亮屏 {d}", { d: fmtDur(tot.s * 1000) }), t("整机掉电 {p}", { p: enPct(tot.d) }));
    $("en-cap").textContent = head + " · " + parts.join(" · ");
  }
  function enRender() {
    const d = en.data, box = $("en-charts");
    if (!d) return;
    // 一律按数据自己那一档解释：切档请求还在路上时，图上还是旧档的柱子（审查 #52 F-005）
    const every = { hour: 6, day: 2, week: 3 }[d.view];
    const empty = !d.bars.some((b) => b.c || b.s);
    let h = "";
    if (d.view === "hour") h += enChart(t("电量"), enDot("chg", t("充电")), enLevels(d.levels, d.now));
    else if (d.native) h += enChart(t("整机掉电"), "", enBars(d.bars, [["d", ""]], enPct, every));
    h += enChart(t("本应用 CPU 时间"), "", enBars(d.bars, [["c", ""]], (v) => fmtDur(v * 1000), every));
    if (d.native) h += enChart(t("亮屏时间"), enDot("s", t("亮屏")) + enDot("f", t("本应用在前台")), enBars(d.bars, [["s", "s"], ["f", "f"]], (v) => fmtDur(v * 1000), every));
    if (empty) h += `<div class="tiny">${esc(t("刚开始记录，每 5 分钟采一次，过一会儿再来看。"))}</div>`;
    if (!d.native) h += `<div class="tiny">${esc(t("这个版本没有原生层，只记 CPU 时间（电量、亮屏、前台时长要 Nyavity）。"))}</div>`;
    box.innerHTML = h;
    const b = d.battery;
    // currentUa 按微安上报（Android BATTERY_PROPERTY_CURRENT_NOW 的口径）：一律 /1000 成 mA。
    // 以前只在 >20 mA 时才除，低电流设备会把 5000 µA 显示成 5000 mA（195-O.8）
    const ma = Number.isFinite(b && b.currentUa) && b.currentUa ? Math.abs(b.currentUa) / 1000 : null;
    $("en-bat").textContent = b ? [t("电池 {p}", { p: Math.round(b.level) + "%" }), b.charging ? t("充电中") : t("放电中"),
      ma == null ? "" : (ma >= 10 ? Math.round(ma) : ma.toFixed(1)) + " mA"].filter(Boolean).join(" · ") : "";
    enCaption();
  }
