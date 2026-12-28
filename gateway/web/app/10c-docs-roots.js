  // ── 设置 → 存储 → 文件选择器侧边栏：把共享存储里的文件夹登记成系统「打开文档」选择器侧边栏的根目录 ──
  // 网关 gw/docs-roots.mjs 校验保存（只收 /sdcard 下的目录），Docs.java 读同一份配置提供根目录
  const DR = { roots: [], busy: false, result: null, seq: 0 };
  function drOut(cls, text) { DR.result = { cls, text }; drPaintResult(); }
  function drPaintResult() {
    const o = $("dr-result"); if (!o) return;
    o.className = "prov-state " + (DR.result ? DR.result.cls : "");
    o.textContent = DR.result ? DR.result.text : "";
  }
  function drPaint() {
    const box = $("dr-list"); if (!box) return;
    const roots = DR.roots || [];
    box.innerHTML = roots.length ? `<div class="list compact">${roots.map((r) =>
      `<div class="item"><div class="it-title wrap" title="${esc(r.display || r.path)}">${esc(r.title)}</div><div class="it-meta">${esc(r.display || r.path)}</div><div class="it-acts"><button class="btn sm ghost danger" data-dr-del="${esc(r.id)}">${esc(t("删除"))}</button></div></div>`).join("")}</div>`
      : `<p class="tiny">${esc(t("还没有添加文件夹。"))}</p>`;
    const add = $("dr-add"); if (add) add.disabled = !!DR.busy;
  }
  async function drLoad() {
    const seq = ++DR.seq;
    try {
      const r = await api("/api/docs-roots");
      if (seq !== DR.seq || DR.busy) return;
      DR.roots = (r && r.roots) || [];
      drPaint();
    } catch (e) { if (seq === DR.seq && !DR.busy) drOut("err", "✗ " + e.message); }
  }
  function drOnOpen() { drPaintResult(); drLoad(); }
  async function drSave(roots, okMsg) {
    if (DR.busy) return false;
    ++DR.seq;
    DR.busy = true; drPaint();
    drOut("", t("正在保存…"));
    let ok = false;
    try {
      const r = await post("/api/docs-roots", { roots });
      DR.roots = (r && r.roots) || [];
      drOut("ok", okMsg);
      ok = true;
    } catch (e) { drOut("err", "✗ " + e.message); }
    finally { DR.busy = false; drPaint(); }
    return ok;
  }
  async function drAdd() {
    const titleEl = $("dr-title"), pathEl = $("dr-path");
    const title = titleEl.value.trim(), path = pathEl.value.trim();
    if (!path) return drOut("err", "✗ " + t("请输入文件夹路径"));
    const roots = (DR.roots || []).map((r) => ({ id: r.id, title: r.title, path: r.path }));
    roots.push({ title, path });
    if (await drSave(roots, t("已保存，重新打开选择器即可看到"))) {
      titleEl.value = ""; pathEl.value = "";
    }
  }
  (function () {
    const add = $("dr-add"); if (!add) return;
    add.addEventListener("click", drAdd);
    for (const id of ["dr-title", "dr-path"]) {
      $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); drAdd(); } });
    }
    $("dr-list").addEventListener("click", async (e) => {
      const b = e.target.closest("[data-dr-del]"); if (!b || DR.busy) return;
      const roots = (DR.roots || []).filter((r) => r.id !== b.dataset.drDel)
        .map((r) => ({ id: r.id, title: r.title, path: r.path }));
      await drSave(roots, t("已删除"));
    });
  })();
