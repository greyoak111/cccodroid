  // ── 用户级侧栏 Web 入口（#277）──────────────────────────────────────
  // 配置经 uiSet 存进 ccapp-ui.json；这里校验给表单即时反馈，gw/webtools.mjs 与 WebToolUrl 各自独立复核。
  const WT_ICONS = {
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18"/>',
    bot: '<rect x="4" y="7" width="16" height="13" rx="3"/><path d="M12 3v4M8 12h.01M16 12h.01M8 16h8"/>',
    terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/>',
    chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  };
  const WT_MAX = 12;
  function webToolRawLoopback(raw, u) {
    const m = /^http:\/\/([^\/?#]*)/i.exec(raw);
    if (!m || m[1].includes("@")) return false;
    const authority = m[1];
    if (authority.startsWith("[")) {
      const end = authority.indexOf("]");
      if (end < 0 || (authority.slice(end + 1) && !/^:\d+$/.test(authority.slice(end + 1)))) return false;
      return u.hostname === "[::1]" || u.hostname === "[::ffff:7f00:1]";
    }
    const at = authority.lastIndexOf(":");
    if (at >= 0 && !/^:\d+$/.test(authority.slice(at))) return false;
    const host = (at >= 0 ? authority.slice(0, at) : authority).toLowerCase();
    if (!["127.0.0.1", "localhost", "localhost."].includes(host)) return false;
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "localhost.";
  }
  function webToolUrl(raw) {
    try {
      const s = String(raw == null ? "" : raw).trim();
      if (!s || s.length > 2048 || /[\x00-\x20\x7f]/.test(s)) throw new Error("syntax");
      if (!/^https?:\/\/[^\/\\]/i.test(s)) throw new Error("authority");
      const u = new URL(s);
      if (u.username || u.password || !u.hostname) throw new Error("authority");
      if (u.protocol === "http:") { if (!webToolRawLoopback(s, u)) throw new Error("host"); }
      else if (u.protocol !== "https:") throw new Error("scheme");
      return u.href;
    } catch { throw new Error(t("只允许 HTTPS，或 127.0.0.1 / localhost 上的 HTTP 页面")); }
  }
  function webToolEntries() {
    const raw = uiGet("webTools"), out = [], ids = new Set();
    if (!Array.isArray(raw)) return out;
    for (const x of raw) {
      try {
        if (!x || typeof x !== "object" || !/^[a-z0-9]{2,40}$/.test(x.id) || ids.has(x.id)) continue;
        const name = typeof x.name === "string" ? x.name.trim() : "";
        if (!name || [...name].length > 40 || /[\x00-\x1f\x7f]/.test(name) || !WT_ICONS[x.icon] || typeof x.enabled !== "boolean") continue;
        const url = webToolUrl(x.url);
        ids.add(x.id); out.push({ id: x.id, name, url, icon: x.icon, enabled: x.enabled });
      } catch {}
    }
    return out;
  }
  const webToolItems = () => webToolEntries().filter((x) => x.enabled);
  const webToolSave = (items, op) => uiSet("webTools", items.length ? items : null, { webToolsOp: op });
  function webToolNavHtml() {
    return webToolItems().map((x) => `<button class="nav-item nav-web-tool" data-web-tool="${x.id}" title="${esc(x.name + " · " + x.url)}"><svg viewBox="0 0 24 24">${WT_ICONS[x.icon]}</svg><span>${esc(x.name)}</span></button>`).join("");
  }
  function renderWebToolNav() {
    const nav = $("side-web-tools"); if (!nav) return;
    const h = webToolNavHtml();
    nav.classList.toggle("hidden", !h);
    if (nav._html !== h) { nav._html = h; nav.innerHTML = h; }
  }
  function openWebToolEntry(id) {
    const x = webToolItems().find((x) => x.id === id); if (!x) return;
    const url = webToolUrl(x.url);   // 即使本地镜像被改过，也不在主界面窗格中兜底打开。
    if (window.CCApp && typeof window.CCApp.openWebTool === "function") window.CCApp.openWebTool(url);
    else { toast(t("网页版不能隔离会话 Cookie，请在 Android 应用中打开此入口"), true); return; }
    if (typeof closeDrawer === "function") closeDrawer();
  }
  $("side-web-tools")?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-web-tool]"); if (b) openWebToolEntry(b.dataset.webTool);
  });

  // 设置 → 通用：列表顺序就是侧栏顺序；上下按钮在触屏和窄屏上都比拖柄可靠。
  let webToolEditing = "";
  function webToolFormError(msg) {
    const el = $("wt-error"); if (!el) return;
    el.textContent = msg || ""; el.classList.toggle("hidden", !msg);
    if (msg) toast(msg, true);
  }
  function renderWebToolSettings() {
    const box = $("wt-list"); if (!box) return;
    const items = webToolEntries();
    box.innerHTML = items.length ? items.map((x, i) => `<div class="wt-item" data-wt="${x.id}"><span class="wt-ico"><svg viewBox="0 0 24 24">${WT_ICONS[x.icon]}</svg></span><span class="wt-meta"><b>${esc(x.name)}</b><small title="${esc(x.url)}">${esc(x.url)}</small></span>`
      + `<input type="checkbox" class="sw" data-wt-enabled${x.enabled ? " checked" : ""} aria-label="${esc(t("在侧栏显示"))}"><span class="wt-actions"><button type="button" class="icon-btn" data-wt-action="up" title="${esc(t("上移"))}"${i === 0 ? " disabled" : ""}>↑</button><button type="button" class="icon-btn" data-wt-action="down" title="${esc(t("下移"))}"${i === items.length - 1 ? " disabled" : ""}>↓</button><button type="button" class="icon-btn" data-wt-action="edit" title="${esc(t("编辑"))}"><svg viewBox="0 0 24 24"><path d="M4 20l4-1 11-11-3-3L5 16zM14 6l3 3"/></svg></button><button type="button" class="icon-btn" data-wt-action="del" title="${esc(t("删除"))}"><svg viewBox="0 0 24 24">${ICONS.del}</svg></button></span></div>`).join("")
      : `<p class="wt-empty">${esc(t("还没有 Web 入口。添加后会显示在侧栏「新对话」下方。"))}</p>`;
  }
  function webToolShowForm(id) {
    const form = $("wt-form"); if (!form) return;
    const x = webToolEntries().find((x) => x.id === id);
    webToolEditing = x ? id : "";
    $("wt-name").value = x ? x.name : "";
    $("wt-url").value = x ? x.url : "http://127.0.0.1:8790/";
    $("wt-icon").value = x ? x.icon : "bot";
    $("wt-enabled").checked = x ? x.enabled : true;
    $("wt-save").textContent = x ? t("保存") : t("添加");
    webToolFormError("");
    form.classList.remove("hidden");
    $("wt-name").focus();
  }
  function webToolHideForm() { $("wt-form")?.classList.add("hidden"); webToolEditing = ""; webToolFormError(""); }
  function webToolSubmit() {
    const items = webToolEntries(), old = items.find((x) => x.id === webToolEditing);
    const name = $("wt-name").value.trim(), icon = $("wt-icon").value;
    if (!name || [...name].length > 40 || /[\x00-\x1f\x7f]/.test(name)) return webToolFormError(t("名称不能为空，且最长 40 个字符"));
    if (!WT_ICONS[icon]) return webToolFormError(t("请选择一个内置图标"));
    let url;
    try { url = webToolUrl($("wt-url").value); } catch (e) { return webToolFormError(e.message); }
    if (!old && items.length >= WT_MAX) return webToolFormError(t("最多添加 {n} 个侧栏入口", { n: WT_MAX }));
    if (!old && !confirm(t("确认添加侧栏入口「{name}」？\n打开：{url}\n\n页面在独立浏览器中运行，不继承 cccodroid 的会话 Cookie。", { name, url }))) return;
    const next = { id: old ? old.id : "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), name, url, icon, enabled: $("wt-enabled").checked };
    if (old) items[items.indexOf(old)] = next; else items.push(next);
    webToolSave(items, { op: old ? "update" : "add", id: next.id, item: next }); webToolHideForm(); renderWebToolSettings(); renderWebToolNav();
  }
  $("wt-add")?.addEventListener("click", () => webToolShowForm(""));
  $("wt-cancel")?.addEventListener("click", webToolHideForm);
  $("wt-form")?.addEventListener("submit", (e) => { e.preventDefault(); webToolSubmit(); });
  $("wt-list")?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-wt-action]"); if (!b) return;
    const id = b.closest("[data-wt]").dataset.wt, items = webToolEntries(), i = items.findIndex((x) => x.id === id);
    if (i < 0) return;
    const act = b.dataset.wtAction;
    if (act === "edit") return webToolShowForm(id);
    if (act === "del") {
      if (!confirm(t("删除侧栏入口「{name}」？", { name: items[i].name }))) return;
      items.splice(i, 1); if (webToolEditing === id) webToolHideForm();
    } else if (act === "up" && i > 0) [items[i - 1], items[i]] = [items[i], items[i - 1]];
    else if (act === "down" && i + 1 < items.length) [items[i + 1], items[i]] = [items[i], items[i + 1]];
    else return;
    webToolSave(items, act === "del" ? { op: "delete", id } : { op: "move", id, dir: act === "up" ? -1 : 1 }); renderWebToolSettings(); renderWebToolNav();
  });
  $("wt-list")?.addEventListener("change", (e) => {
    if (!e.target.matches("[data-wt-enabled]")) return;
    const id = e.target.closest("[data-wt]").dataset.wt, items = webToolEntries(), x = items.find((x) => x.id === id);
    if (!x) return;
    x.enabled = e.target.checked; webToolSave(items, { op: "setEnabled", id, enabled: x.enabled }); renderWebToolNav();
  });
  document.addEventListener("cc:ui", (e) => {
    if (e.detail.key !== "webTools") return;
    renderWebToolSettings(); renderWebToolNav();
  });
