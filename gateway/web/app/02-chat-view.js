  // ── 对话视图 ──────────────────────────────────────────────────────
  //  v3：照 Claude Desktop 的路子 —— 生成归网关管，界面只是订阅者。
  //   · 一条 EventSource（/api/events）收所有进度；断线自动续传，续不上就整轮重放
  //   · 发消息只是 POST 一下拿个号，排队也在网关那边（刷新不丢、两个窗口看到同一份）
  //   · 历史从文件尾倒着按页取，往上滚再取更早的
  //  #chat 里分三层：#older（加载更早）/ #hist（历史页）/ #live（本次打开后实时跑的）
  chatEl.innerHTML = `<button id="older" class="hidden">${t("加载更早的消息")}</button><div id="hist"></div><div id="live"></div>`;
  chatEl.appendChild(queueStrip);
  const olderEl = $("older"), histEl = $("hist"), liveEl = $("live");

  // Android 的「全选」默认选整个 document，侧栏、输入框也会跟着变蓝。
  // 记住从哪条消息开始选，把越界的端点裁回正文；不重建消息、不接管系统选字菜单，输入框和查看器仍走原生选择。
  (() => {
    let box = null;
    const boxOf = (node) => {
      const el = node?.nodeType === 1 ? node : node?.parentElement;
      const b = el?.closest(".bubble, .note, .hook-ctx-b");
      return b && chatEl.contains(b) ? b : null;
    };
    document.addEventListener("pointerdown", (e) => { box = boxOf(e.target); }, true);
    document.addEventListener("selectionchange", () => {
      const active = document.activeElement;
      if (active?.matches("input, textarea, select") || active?.isContentEditable) { box = null; return; }
      const s = getSelection();
      if (!s || !s.rangeCount) { box = null; return; }
      if (s.isCollapsed) { if (!box?.contains(s.anchorNode)) box = null; return; }
      if (!box?.isConnected) box = null;
      const a = boxOf(s.anchorNode), f = boxOf(s.focusNode);
      if (a && a === f) box = a;
      else if (!box) box = a;
      if (!box) return;
      const r = s.getRangeAt(0), bounds = document.createRange();
      bounds.selectNodeContents(box);
      const start = bounds.comparePoint(r.startContainer, r.startOffset), end = bounds.comparePoint(r.endContainer, r.endOffset);
      // 新选区整个在别处（如查看器）：不是拖出消息边界，不拽回来。
      if (start > 0 || end < 0) { box = null; return; }
      if (start === 0 && end === 0) return;
      const backward = s.anchorNode === r.endContainer && s.anchorOffset === r.endOffset;
      const sn = start < 0 ? box : r.startContainer, so = start < 0 ? 0 : r.startOffset;
      const en = end > 0 ? box : r.endContainer, eo = end > 0 ? box.childNodes.length : r.endOffset;
      s.setBaseAndExtent(backward ? en : sn, backward ? eo : so, backward ? sn : en, backward ? so : eo);
    });
  })();

  const view = {
    sessionId: null,
    sessionProject: null, // 同 SID 可有多份正文：打开哪份，就把它的存储项目目录贯穿后续操作
    gen: 0,              // 每换一次会话 +1，迟到的历史响应据此作废
    cursor: null,        // 历史翻页游标（字节偏移，0 = 到头）
    loading: false,
    runIds: new Set(),   // 属于本视图的 run（新会话在拿到会话号前靠它认亲）
    cids: new Set(),     // 本窗口发出的消息号
    cidRuns: new Map(),  // 消息号 → run 号：聚合草稿 init 后要按会话拆开时，连 cid 一起摘掉（#191-1）
    lastRunId: null,
    title: "",
    goal: null,          // 本会话的 /goal 状态（网关从会话记录里推出来的，见 goalStateOf）
    goalHide: 0,         // 点 ✕ 收起的那条达成 / 失败记录的时间戳
    tasks: null,         // 本会话的任务清单（TaskCreate / TaskUpdate，网关读 ~/.claude/tasks 推过来）
    tasksHide: "",       // 点 ✕ 收起时这份清单的编号集合；换了一份清单（增删了项）才重新露出来
  };
  // 正文接口不能只传 SID：同一个会话号可能同时存在于多个项目目录。
  function sessApi(id, action = "", project = view.sessionProject) {
    return "/api/session/" + encodeURIComponent(id) + (action ? "/" + action : "")
      + (project ? "?project=" + encodeURIComponent(project) : "");
  }
  function sessRefInView(id, project = "") {
    return !!view.sessionId && id === view.sessionId && (project || "") === (view.sessionProject || "");
  }
  // run / queue 只算当前视图的（本会话正在跑的那一轮、本会话排着的）；runs / queueAll 是网关上的全部
  const srv = { run: null, queue: [], runs: [], queueAll: [], intr: [], max: 3, connected: false };
  const runViews = new Map();     // runId → { av, startedAt }
  const TOOL_CARDS = new Map();   // tool_use id → 卡片（结果可能在另一页、另一个气泡里）
  // 弱索引不拽住 DOM；移页/换会话的调用方都在摘节点前 dropCards(root)。
  // 只清工具索引不够：工具组里的思考、回放刷新函数、尚未展开的子代理也有生命周期。
  const CHAT_BLOCKS = new WeakMap();
  function trackChatBlock(block) { CHAT_BLOCKS.set(block.el, block); return block; }
  function dropCards(root) {
    if (!root) return;
    for (const el of [root, ...root.querySelectorAll(".txt, .think, .tool, .tgroup")]) CHAT_BLOCKS.get(el)?.dispose();
    for (const [k, c] of TOOL_CARDS) {
      const el = c.el || c.host;
      if (el && root.contains(el)) { c.dispose?.(); if (TOOL_CARDS.get(k) === c) TOOL_CARDS.delete(k); }
    }
    for (const [k, c] of AG.cards) if (c.el && root.contains(c.el)) {
      clearTimeout(c.tick); AG.dirty?.delete(c); AG.cards.delete(k);
    }
  }
  // 工具结果按 tool_use id 单独留一份，不跟着卡片走（#120-4）：结果可能比卡片先到（在同一页里结果排在调用后面、
  // 但跨页时可能先渲染），也可能卡片所在页已经被 MAX_PAGES 窗口裁掉、等往上翻回来时才重建；
  // 只贴着卡片存的话，裁掉再补回来结果正文和失败状态就没了。条数和总字数都有上限，长会话也不会一直涨。
  const TOOL_RESULTS = new Map();     // tool_use id → { ok, text }
  const SUB_DONE_PENDING = new Map(); // tool_use id → sub_done status（结果先于卡片到达时暂存）
  const RESULT_MAX = 2000, RESULT_CHARS = 8000000;
  let resultChars = 0;
  function rememberResult(id, ok, text) {
    const old = TOOL_RESULTS.get(id);
    if (old) { resultChars -= old.text.length; TOOL_RESULTS.delete(id); }
    const v = { ok: !!ok, text: String(text || "") };
    TOOL_RESULTS.set(id, v); resultChars += v.text.length;
    while (TOOL_RESULTS.size > RESULT_MAX || (resultChars > RESULT_CHARS && TOOL_RESULTS.size > 1)) {
      const k = TOOL_RESULTS.keys().next().value;      // 先丢最早的；刚存进来的最后才轮到（只剩它就不再丢）
      resultChars -= TOOL_RESULTS.get(k).text.length;
      TOOL_RESULTS.delete(k);
    }
  }
  /** 换会话 / 重连时连同结果表一起清：历史重新加载时会再送一遍，跨会话的旧结果没必要留着 */
  function clearToolResults() { TOOL_RESULTS.clear(); SUB_DONE_PENDING.clear(); resultChars = 0; }
  /** 用户亲手收起 / 展开过的步骤组、子代理卡：按会话记在内存里，切走再切回按原样还原（#87）。
   *  键是组里第一个工具的 id（"g:"）或代理卡第一个工具的 id（"a:"），值 true = 展开、false = 收起。只记这次打开应用期间 */
  const FOLDS = new Map();
  function foldGet(key) { const m = view.sessionId && FOLDS.get(view.sessionId); return m ? m.get(key) : undefined; }
  function foldSet(key, open) {
    if (!view.sessionId || !key) return;
    let m = FOLDS.get(view.sessionId);
    if (!m) { m = new Map(); FOLDS.set(view.sessionId, m); if (FOLDS.size > 40) FOLDS.delete(FOLDS.keys().next().value); }
    m.delete(key); m.set(key, open);
    if (m.size > 400) m.delete(m.keys().next().value);
  }

  function mkMsg(role, label, parent) {
    const el = document.createElement("div");
    el.className = `msg ${role}`;
    const name = label || (role === "user" ? t("你") : role === "sys" ? t("命令") : "Claude");
    el.innerHTML = `<div class="who"><span class="dot"></span>${esc(name)}</div><div class="bubble" dir="auto"></div>`;
    (parent || liveEl).appendChild(el);
    return el.querySelector(".bubble");
  }
  function addSysMsg(text, title, parent) {
    const b = mkMsg("sys", t("命令"), parent);
    setHtml(b, title
      ? `<div class="cmd-card"><div class="cmd-name">${esc(title)}</div>${renderMd(text)}</div>`
      : renderMd(text));
    scrollDown(true);
    return b;
  }
  // 钩子往上下文里塞的话：平时只露一行「钩子塞了多少字」，点开才把原文放进 DOM（长文本别常驻，同思考块的懒渲染）
  function hookCtxEl(ev, text) {
    const el = document.createElement("div");
    el.className = "hook-ctx";
    const b = document.createElement("button");
    b.type = "button"; b.className = "hook-ctx-h";
    b.textContent = t("钩子（{e}）往这一轮的上下文里加了 {n} 字", { e: ev || "?", n: String(text).length });
    b.setAttribute("aria-expanded", "false");
    b.onclick = () => {
      const open = b.getAttribute("aria-expanded") !== "true";
      b.setAttribute("aria-expanded", String(open));
      if (!open) return el.querySelector(".hook-ctx-b")?.remove();
      const pre = document.createElement("pre");
      pre.className = "hook-ctx-b"; pre.textContent = text;
      el.appendChild(pre);
    };
    el.appendChild(b);
    return el;
  }
  function addHookCtx(ev, text, parent) { const el = hookCtxEl(ev, text); (parent || liveEl).appendChild(el); return el; }
  function addNote(text, parent) {
    const el = document.createElement("div");
    el.className = "note";
    el.textContent = text;
    (parent || liveEl).appendChild(el);
    return el;
  }
  const ICONS = {
    copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    share: '<path d="M4 12v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6"/><path d="M12 15V3"/><path d="m7 8 5-5 5 5"/>',
    resend: '<path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/>',
    fork: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10"/><path d="M18 9c0 5-7 4-11.2 8.6"/>',
    rewind: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><path d="M12 8v4l3 2"/>',
    mark: '<path d="M7 3.5h10a1 1 0 0 1 1 1V20l-6-4.2L6 20V4.5a1 1 0 0 1 1-1z"/>',
    del: '<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4h6v3"/>',
  };
  // 消息底下按钮行里藏哪几个（0.4.20，设置 → 通用 → 消息下面的按钮；存 ccapp-ui.json 的 msgActs = { user: [...], bot: [...] }）。
  // 只用一段样式藏起来，不改渲染：长对话里成百上千个按钮行不用重画
  const ACTS = { user: ["copy", "resend", "rewind", "mark", "del"], bot: ["copy", "share", "fork", "mark", "del"] };
  function msgActsHidden() {
    const v = uiGet("msgActs") || {}, ok = (w, a) => (Array.isArray(a) ? a.filter((k) => ACTS[w].includes(k)) : []);
    return { user: ok("user", v.user), bot: ok("bot", v.bot) };
  }
  function paintActHide() {
    const h = msgActsHidden(), sel = [];
    for (const w of ["user", "bot"]) {
      for (const k of h[w]) sel.push(`.msg.${w} > .msg-acts > [data-a="${k}"]`);
      if (h[w].length === ACTS[w].length) sel.push(`.msg.${w} > .msg-acts`);
    }
    let el = document.getElementById("acts-hide");
    if (!el) { el = document.createElement("style"); el.id = "acts-hide"; document.head.appendChild(el); }
    el.textContent = sel.length ? sel.join(",") + "{display:none !important}" : "";
  }
  paintActHide();
  document.addEventListener("cc:ui", (e) => { if (e.detail.key === "msgActs") paintActHide(); if ((e.detail.key === "accent" || e.detail.key === "gcPaper") && window.Theme) Theme.apply(); });

  const UI_I = {
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    list: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 10l2 2 4-4M8 16h8"/>',
    target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r=".8"/>',
    hourglass: '<path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9s8 4 8 9"/>',
    pause: '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
    chevDown: '<path d="M6 9l6 6 6-6"/>',
    ring: '<circle cx="12" cy="12" r="6.5"/>',
    half: '<circle cx="12" cy="12" r="6.5"/><path d="M12 5.5a6.5 6.5 0 0 1 0 13z" fill="currentColor" stroke="none"/>',
    warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17v.01"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v.01"/>',
    clip: '<rect x="6" y="4.5" width="12" height="16" rx="2"/><path d="M9 4.5V3h6v1.5M9 10h6M9 14h4"/>',
  };
  const uiI = (n, cls) => `<svg class="ui-i${cls ? " " + cls : ""}" viewBox="0 0 24 24" aria-hidden="true">${UI_I[n]}</svg>`;
  const userTextOf = new WeakMap();   // 用户气泡 → 原文（分叉时拿它在 transcript 里认出是哪一轮）
  const actBtn = (a, label) => `<button data-a="${a}" title="${esc(label)}" aria-label="${esc(label)}"><svg viewBox="0 0 24 24">${ICONS[a]}</svg></button>`;
  // 发送时附件以「@路径」接在末尾（claude 靠它读文件）。气泡里不露这串前缀：末尾那段纯 @路径 拆出来，
  // 图片画成缩略图、别的文件画成小卡片；复制 / 重发仍用原文
  const IMG_RE = /\.(png|jpe?g|gif|webp|bmp|avif|heic)$/i;
  // 大附件（超过 BIG_ATT）不写成 @路径（claude 会整份读进上下文），写成「[附件：路径 · 大小，…]」只给路径，
  // 气泡里照样画成文件卡片（不出缩略图）
  //   认准后面那段固定文字（05-composer.js attRef），路径按最短匹配取：文件名里带「 · 」「]」也不截错
  const BIG_REF = "\\[附件：(\\/[^\\n]+?) · [^\\n·，\\]]+，文件较大没有直接读入，需要时按路径读取\\]"; /* i18n-ignore */
  // 线性逆向扫描（O(N)），根治回溯正则 O(2^N) ReDoS；保留 BIG_REF 供 18f-lineage-profile.js 复用
  const BIG_HEAD = "[附件：/", BIG_TAIL = "，文件较大没有直接读入，需要时按路径读取]"; /* i18n-ignore */
  const isWs = (ch) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v" || /\s/.test(ch);
  function splitRefs(text) {
    const s = String(text || "");
    let end = s.length;
    while (end > 0 && isWs(s[end - 1])) end--;
    if (!end) return [text, []];
    const refs = [];
    let best = s.length;
    const bsBefore = (idx) => { let k = 0; for (let i = idx - 1; i >= 0 && s[i] === "\\"; i--) k++; return k; };
    while (end > 0) {
      let cut = -1, item = null;
      if (s[end - 1] === "]" && end >= BIG_HEAD.length + BIG_TAIL.length + 4 && s.slice(end - BIG_TAIL.length, end) === BIG_TAIL) {
        const sizeEnd = end - BIG_TAIL.length;
        const lineStart = s.lastIndexOf("\n", sizeEnd - 1) + 1;
        const sep = s.lastIndexOf(" · ", sizeEnd - 1);
        if (sep >= lineStart + BIG_HEAD.length) {
          const sizePart = s.slice(sep + 3, sizeEnd);
          if (sizePart.length && !/[\n·，\]]/.test(sizePart)) {
            const headPos = s.lastIndexOf(BIG_HEAD, sep - 1);
            if (headPos >= lineStart) {
              cut = headPos;
              item = { p: s.slice(headPos + BIG_HEAD.length - 1, sep), big: true };
            }
          }
        }
      }
      if (!item && s[end - 1] === '"' && bsBefore(end - 1) % 2 === 0) {
        for (let j = end - 2; j >= 1; j--) {
          if (s[j] === '"' && bsBefore(j) % 2 === 0) {
            if (s[j - 1] === "@") {
              cut = j - 1;
              item = { p: s.slice(j + 1, end - 1).replace(/\\(\\|"|n|r|t)/g, (_, c) => (c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c)) };
            }
            break;
          }
        }
      }
      if (!item) {
        let ws = end;
        while (ws > 0 && !isWs(s[ws - 1])) ws--;
        const at = s.indexOf("@/", ws);
        if (at >= ws && at + 2 < end) {
          cut = at;
          item = { p: s.slice(at + 1, end) };
        }
      }
      if (!item) break;
      refs.push(item);
      best = cut;
      if (cut === 0 || !isWs(s[cut - 1])) break;
      end = cut;
      while (end > 0 && isWs(s[end - 1])) end--;
    }
    if (!refs.length) return [text, []];
    refs.reverse();
    return [s.slice(0, best).trimEnd(), refs];
  }
  function refsHtml(refs) {
    const FILE = '<svg class="ui-i" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
    return `<div class="u-refs">${refs.map(({ p, big }) => !big && IMG_RE.test(p)
      ? `<button class="u-ref img" data-p="${esc(p)}"><img src="${fileUrl(p)}" alt="" loading="lazy" decoding="async"></button>`
      : `<button class="u-ref" data-p="${esc(p)}">${FILE}<span>${esc(p.split("/").pop())}</span></button>`).join("")}</div>`;
  }
  function renderUser(text, parent, uuid) {
    const b = mkMsg("user", null, parent);
    if (uuid) b.parentElement.dataset.uuid = uuid;   // 书签落点
    userTextOf.set(b.parentElement, text);
    const [body, refs] = splitRefs(text);
    setHtml(b, body ? renderMd(body) : "");
    linRefLinks(b);   // 档号可点（18e-lineage-merge.js）
    b.addEventListener("click", (e) => { const a = e.target.closest(".u-chref"); if (a) linGoRef(a.dataset.ref); });
    b.addEventListener("keydown", (e) => { const a = e.key === "Enter" && e.target.closest(".u-chref"); if (a) linGoRef(a.dataset.ref); });
    if (refs.length) {
      b.insertAdjacentHTML("beforebegin", refsHtml(refs));
      if (!body) b.classList.add("hidden");
      b.parentElement.querySelector(".u-refs").addEventListener("click", (e) => {
        const r = e.target.closest(".u-ref"); if (!r) return;
        r.classList.contains("img") ? openLightbox(r.dataset.p) : openPath(r.dataset.p);
      });
    }
    const acts = document.createElement("div");
    acts.className = "msg-acts";
    acts.innerHTML = actBtn("copy", t("复制")) + actBtn("resend", t("重发")) + actBtn("rewind", t("回退到这里")) + actBtn("mark", t("书签")) + actBtn("del", t("删除"));
    acts.addEventListener("click", (e) => {
      const a = e.target.closest("button")?.dataset.a;
      // 复制只要说的话：附件那几行 @/data/user/0/…/uploads/… 是给模型读文件用的，粘到别处只是一串长路径（群友 10-31）。
      // 只发了附件没打字的，才照原样复制路径；重发照旧带上附件
      if (a === "copy") copyText(body.trim() || text).then((ok) => toast(ok ? t("已复制") : t("复制失败"), !ok));
      if (a === "resend") { inputEl.value = text; autoGrow(); inputEl.focus(); draftPersistSoon(); }   // 程序性放回也要落盘（UIFS-008）
      if (a === "rewind") rewindTo(b.parentElement);
      if (a === "mark") toggleMark(b.parentElement);
      if (a === "del") deleteMsg(b.parentElement, "user");
    });
    b.parentElement.appendChild(acts);
    return b;
  }

  // ── 渲染规矩（沿用 2026-10-13 的教训，并更进一步）──────────────────
  //   · 正文增量渲染：空行处（且不在代码块里）把前面的部分"冻结"成定稿 DOM，
  //     之后每帧只重渲染最后那一小段 —— 再长的回答也是 O(n)，不是 O(n²)
  //   · 思考块折叠时一个字符都不进 DOM，只更新字数；展开流式只贴尾巴
  //   · 工具卡的参数/结果点开才渲染
  const THINK_TAIL = 4000;
  const THINK_CAP  = 200000;
  const THINK_TICK = 250;
  const DOTS = `<div class="dots"><span></span><span></span><span></span></div>`;
  const fmtChars = (n) => (n < 1000 ? t("{n} 字", { n }) : t("{n}k 字", { n: (n / 1000).toFixed(1) }));

  /** from 之后、不在代码块里的最后一个空行位置；没有返回 -1 */
  function safeSplit(s, from) {
    // 代码块（```）和独占一行的公式块（$$ 或 \[ … \]）里面都不切。
    // 围栏开闭的判据必须与 renderMdLines 一致（BUG-UIFS-003）：开块允许带 info string（```js）；
    // 块里只有不带 info 的围栏才是收尾，否则代码里以 ``` 开头的一行（如 ```js）会被当成收尾，
    // 切段器在代码块中间冻一段，收尾时 tail 又从代码内容中间开始渲染，排版就跟一次性渲染对不上了。
    const scan = /^[ \t]*```[^\n]*$|^[ \t]*(\$\$|\\\[|\\\])[ \t]*$/gm;
    scan.lastIndex = from;   // from 只会落在代码块外的空行处，从这里起状态一定是「没开块」
    let open = null, regionStart = from, best = -1, m;
    // 列表中间的空行不切：切开后前后两段各自渲染，子项就接不回父项下面了（嵌套列表，见 renderMdLines）。
    // 空行后面是缩进行或列表项、前面也是列表项或缩进行，就算还在列表里；正文还没来（空行在末尾）时也先不切
    const LI = /^[ \t]*(?:[-*+]|\d+[.)])\s/, IND = /^[ \t]+\S/;
    const inList = (i) => {
      const ps = s.lastIndexOf("\n", i - 1), pv = s.slice(ps + 1, i);
      if (!LI.test(pv) && !IND.test(pv)) return false;
      let j = i; while (s[j] === "\n") j++;
      const e = s.indexOf("\n", j), nx = s.slice(j, e < 0 ? s.length : e);
      return !nx || LI.test(nx) || IND.test(nx);
    };
    const consider = (a, b) => {
      let i = s.lastIndexOf("\n\n", b - 1);
      while (i >= a && i > from && inList(i)) i = s.lastIndexOf("\n\n", i - 1);
      if (i >= a && i > from) best = i;
    };
    while ((m = scan.exec(s))) {
      const line = m[0];
      if (/^[ \t]*```/.test(line)) {
        if (open === "math") continue;                       // 公式块里的 ``` 是内容
        if (open === "code") {
          if (/^[ \t]*```[ \t]*$/.test(line)) { open = null; regionStart = m.index + line.length; }
          continue;                                          // 带 info 的 ```（```js）是代码内容
        }
        if (/^[ \t]*```[ \t]*([^\s`]*)(?:[ \t]+.*)?$/.test(line)) { consider(regionStart, m.index); open = "code"; }
        continue;
      }
      const tok = m[1];
      if (open === "code") continue;                         // 代码块里的 $$ / \[ / \] 是内容
      if (!open) {
        if (tok === "\\]") continue;
        consider(regionStart, m.index); open = "math";
      } else if (tok === "$$" || tok === "\\]") {            // \[ 在公式块里也是内容，不是收尾
        open = null; regionStart = m.index + line.length;
      }
    }
    if (!open) consider(regionStart, s.length);
    return best;
  }

  // ── 流式尾巴：只换变了的节点 + 同步套用高亮/公式 ────────────────────
  const SYNC_IN = new Set(["OL", "UL", "LI", "BLOCKQUOTE", "TABLE", "THEAD", "TBODY", "TR"]);
  const HL_CACHE = new Map(), HL_BUDGET = 400000;
  let hlSize = 0;
  const hlPut = (k, v) => {
    const sz = k.length + (v ? v.length : 0);
    if (sz > HL_BUDGET / 8) return v;
    while (hlSize + sz > HL_BUDGET && HL_CACHE.size) {
      const [ok, ov] = HL_CACHE.entries().next().value;
      HL_CACHE.delete(ok); hlSize -= ok.length + (ov ? ov.length : 0);
    }
    HL_CACHE.set(k, v); hlSize += sz; return v;
  };
  const sameAttrs = (a, b) => {
    const x = a.attributes, y = b.attributes;
    if (x.length !== y.length) return false;
    for (const at of y) if (a.getAttribute(at.name) !== at.value) return false;
    return true;
  };
  function syncKids(dst, src, depth) {
    let o = dst.firstChild;
    for (const n of [...src.childNodes]) {
      const raw = n.nodeType === 1 ? n.outerHTML : n.nodeValue;
      if (o && o.nodeType === n.nodeType && o._raw === raw) { o = o.nextSibling; continue; }
      if (o && depth < 4 && n.nodeType === 1 && o.nodeType === 1 && o.nodeName === n.nodeName
          && (SYNC_IN.has(n.nodeName) || n.classList.contains("tbl-wrap")) && sameAttrs(o, n)) {
        syncKids(o, n, depth + 1); o._raw = raw; o = o.nextSibling; continue;
      }
      n._raw = raw;
      if (o) { const nx = o.nextSibling; dst.replaceChild(n, o); o = nx; } else dst.appendChild(n);
    }
    while (o) { const nx = o.nextSibling; o.remove(); o = nx; }
  }
  function fenceOpen(s) {
    const scan = /^[ \t]*```[^\n]*$|^[ \t]*(\$\$|\\\[|\\\])[ \t]*$/gm;
    let open = null, m;
    while ((m = scan.exec(s))) {
      const line = m[0];
      if (/^[ \t]*```/.test(line)) {
        if (open === "math") continue;
        if (open === "code") { if (/^[ \t]*```[ \t]*$/.test(line)) open = null; continue; }
        if (/^[ \t]*```[ \t]*([^\s`]*)(?:[ \t]+.*)?$/.test(line)) open = "code";
        continue;
      }
      if (open === "code") continue;
      if (!open) { if (m[1] !== "\\]") open = "math"; }
      else if (m[1] === "$$" || m[1] === "\\]") open = null;
    }
    return open === "code";
  }
  function hlText(H, lang, text) {
    const k = lang + "\0" + text, hit = HL_CACHE.get(k);
    if (hit !== undefined) return hit;
    let v = null;
    try { v = H.highlight(text, { language: lang, ignoreIllegals: true }).value; } catch {}
    return hlPut(k, v);
  }
  let openHl = { k: "", v: null };
  function hlOpen(H, lang, head) {
    const k = lang + "\0" + head;
    if (openHl.k !== k) {
      let v = null;
      try { v = H.highlight(head, { language: lang, ignoreIllegals: true }).value; } catch {}
      openHl = { k, v };
    }
    return openHl.v;
  }
  function quickEnhance(el, openLast) {
    el._openLast = !!openLast;
    if (el.querySelector("code[data-lang]:not(.hlq)")) {
      const H = window.hljs;
      if (!H) loadScript("/vendor/hljs/highlight.min.js").then(() => { if (el.isConnected) quickEnhance(el, el._openLast); }).catch(() => {});
      else {
        const all = el.querySelectorAll("pre code"), last = all[all.length - 1];
        for (const c of el.querySelectorAll("code[data-lang]:not(.hlq)")) {
          const isOpenTail = !!(openLast && c === last);
          if (!isOpenTail) c.classList.add("hlq");
          const lang = c.dataset.lang, text = c.textContent;
          if (!H.getLanguage(lang) || !codeHighlightable(text, true)) continue;
          let html;
          if (isOpenTail) {
            const cut = text.lastIndexOf("\n"), head = cut < 0 ? "" : text.slice(0, cut);
            const hh = head ? hlOpen(H, lang, head) : "";
            if (hh == null) continue;
            html = (head ? hh + "\n" : "") + esc(text.slice(cut + 1));
          } else html = hlText(H, lang, text);
          if (html != null) c.innerHTML = html;
        }
      }
    }
    if (el.querySelector(".math:not(.k)")) {
      const K = window.katex;
      if (!K) loadScript("/vendor/katex/katex.min.js", "/vendor/katex/katex.min.css").then(() => { if (el.isConnected) quickEnhance(el, el._openLast); }).catch(() => {});
      else for (const m of el.querySelectorAll(".math:not(.k)")) {
        m.classList.add("k");
        const d = m.classList.contains("math-d"), k = (d ? "$D\0" : "$I\0") + m.dataset.tex;
        let h = HL_CACHE.get(k);
        if (h === undefined) {
          h = null;
          try { h = K.renderToString(m.dataset.tex, { displayMode: d, throwOnError: false, output: "html" }); } catch {}
          hlPut(k, h);
        }
        if (h != null) m.innerHTML = h;
      }
    }
  }
  function streamTail(tail, src) {
    const tpl = document.createElement("template");
    tpl.innerHTML = renderMd(src);
    syncKids(tail, tpl.content, 0);
    quickEnhance(tail, fenceOpen(src));
  }

  // 匀速吐字：厂商常常一口吐一大段（几十上百字），原样贴上去就是一顿一顿地跳。
  // 收到的先进缓冲，每 STREAM_TICK 吐一截；积压越多吐得越快（约 STREAM_STEPS 步追平），不会越落越远。
  // 只管显示，text 永远是收全了的；回复结束 / 切到后台时一次补齐。
  // STREAM_STEPS 原来是 8：实测上游（Trae@38、万象）把 400 字在 1～3 秒内整段推完，8 步只能摊成 0.26 秒，
  // 肉眼就是「啪一下全出来」，等于没有流式。调到 24：集中到达的一段正文约 0.8 秒追平，看得出来在往外冒。
  // 步长按当前整块长度算，不能按不断缩小的剩余量算，否则尾部会退化成每次两字、再拖几十个 tick。
  // 收尾时仍按 3 倍速追平，不会拖慢结束。
  const STREAM_TICK = 33, STREAM_STEPS = 24, STREAM_END_STEPS = Math.max(1, Math.round(STREAM_STEPS / 3));
  function TextBlock(parent, live) {
    const el = document.createElement("div");
    el.className = "txt";
    const frozen = document.createElement("div"), tail = document.createElement("div");
    el.append(frozen, tail);
    parent.appendChild(el);
    let text = "", fz = 0, timer = 0, shown = 0, ending = false, disposed = false, burst = 0;
    el._src = () => text;   // 书签：没有 uuid 时按正文开头去文件里认领

    function paint(final) {
      if (disposed) return;
      if (timer) { clearTimeout(timer); timer = 0; }
      if (final) shown = text.length;
      const vis = text.slice(0, shown);
      if (fz > vis.length) { frozen.innerHTML = ""; fz = 0; }
      if (!final) {
        // 整块重画会新建 <pre> / 表格：正横着看长行的，横向位置别每来一个字就归零（审查 #48 06-04）。
        // 先记下来再冻结：冻进 frozen 的那几块也要接着原来的位置（审查 #52 06-04）
        const sl = keepX();
        const idx = safeSplit(vis, fz);
        if (idx > fz) {
          const c = document.createElement("div");
          setHtml(c, renderMd(vis.slice(fz, idx)));
          frozen.appendChild(c);
          fz = idx;
          sl.into = c;
        }
        // 光标不跟在每段正文后面：整条回复只留一个，见 AssistantView 的 liveTail
        // 只换变了的节点、当帧套上缓存的高亮/公式（见 streamTail）；长代码仍按流式预算先显示原文
        streamTail(tail, vis.slice(fz));
        sl();
      } else {
        const sl = keepX();
        setHtml(tail, renderMd(vis.slice(fz)));
        sl();
      }
      if (live && el.isConnected) scrollDown();
    }
    // 记下 tail 里各个代码块 / 表格的横向位置，重画后按顺序还回去；sl.into = 这次新冻结的那块（排在 tail 前面）
    function keepX() {
      const SEL = "pre, .tbl-wrap", xs = [...tail.querySelectorAll(SEL)].map((x) => x.scrollLeft);
      if (!xs.some(Boolean)) return () => {};
      const sl = () => [...(sl.into ? sl.into.querySelectorAll(SEL) : []), ...tail.querySelectorAll(SEL)].forEach((x, i) => { if (xs[i]) x.scrollLeft = xs[i]; });
      return sl;
    }
    function tick() {
      timer = 0;
      const left = text.length - shown;
      if (document.hidden || left <= 0) { if (ending) return paint(true); shown = text.length; return paint(false); }
      // 步长按当前突发 / 积压算：已经显示的历史前缀不能把下一小段 delta 一步放大到整段弹出。
      // 追平后收到新的一段就重新起一份预算；还在追平时来了更大的积压则提速，避免越落越远。
      let n = Math.max(2, Math.ceil((burst || left) / (ending ? STREAM_END_STEPS : STREAM_STEPS)));
      // 别把一个代理对（emoji、生僻字）劈成两半
      const c = text.charCodeAt(shown + n - 1); if (c >= 0xd800 && c <= 0xdbff) n++;
      shown = Math.min(text.length, shown + n);
      paint(false);
      if (shown < text.length || ending) timer = setTimeout(tick, STREAM_TICK);
    }
    // 整轮重放：正文直接整段、攒到 sync 一次画；增量续传（busCatchup）不攒，照常吐字（tick 按剩余量自适应提速追平）
    const batch = () => busReplay && !(typeof busCatchup === "boolean" && busCatchup);
    const kick = () => { if (disposed) return; if (batch()) REPLAY_FLUSH.add(flushNow); if (!timer) timer = setTimeout(tick, STREAM_TICK); };
    function flushNow() { if (timer && el.isConnected) { shown = text.length; paint(ending); } }
    // 释放链（dropCards）：流到一半切会话/换页，tick 不能继续在新会话里滚屏，也不能残留进 REPLAY_FLUSH
    function dispose() { if (disposed) return; disposed = true; if (timer) { clearTimeout(timer); timer = 0; } if (typeof REPLAY_FLUSH !== "undefined") REPLAY_FLUSH.delete(flushNow); text = ""; shown = 0; CHAT_BLOCKS.delete(el); }
    return trackChatBlock({
      kind: "text",
      append(t) {
        if (disposed) return;
        const caught = shown >= text.length;
        text += t;
        const left = text.length - shown;
        burst = caught ? left : Math.max(burst, left);
        if (batch()) shown = text.length;
        kick();
      },
      // 整段正文（没有逐字增量的厂商）重放时同样直接整段显示，不再从头吐一遍（审查 #48 06-06 / F8）
      set(t) {
        if (disposed) return;
        const caught = shown >= text.length;
        text = t;
        if (live) {
          shown = batch() ? text.length : Math.min(shown, text.length);
          const left = text.length - shown;
          burst = caught ? left : Math.max(burst, left);
          kick();
        } else paint(true);
      },
      finish() { if (disposed || !live) return; if (shown >= text.length) paint(true); else { ending = true; kick(); } },
      /** 从末尾删掉 n 个字（流断了、那半截不算数）；冻结的段落可能也在里面，整块重画 */
      drop(n) { if (disposed) return 0; text = text.slice(0, Math.max(0, text.length - n)); shown = Math.min(shown, text.length); burst = Math.min(burst, text.length - shown); frozen.innerHTML = ""; fz = 0; paint(!live); return text.length; },
      remove() { dispose(); el.remove(); },
      dispose,
      get text() { return text; },
      el,
    });
  }

  function ThinkBlock(parent) {
    const el = document.createElement("details");
    el.className = "think";
    el.innerHTML = `<summary>${t("思考过程")} <span class="think-size"></span></summary><div class="think-body"></div>`;
    parent.appendChild(el);
    const body = el.querySelector(".think-body"), label = el.querySelector(".think-size");
    let thinking = "", timer = 0, shown = 0, moreBtn = null, done = false, disposed = false;
    function cancel() { if (timer) { clearTimeout(timer); timer = 0; } }
    function dispose() { if (disposed) return; disposed = true; cancel(); thinking = ""; moreBtn = null; CHAT_BLOCKS.delete(el); }

    function moreSync(left) {
      if (!moreBtn) {
        moreBtn = document.createElement("button");
        moreBtn.className = "think-more";
        moreBtn.addEventListener("click", () => { shown += THINK_CAP; render("full"); });
        el.appendChild(moreBtn);
      }
      moreBtn.textContent = t("继续渲染（还有 {left}）", { left: fmtChars(left) });
      moreBtn.style.display = left > 0 ? "block" : "none";
    }
    function render(mode) {
      if (disposed || !el.open) return;
      if (mode === "tail") {
        body.textContent = thinking.length > THINK_TAIL ? "…" + thinking.slice(-THINK_TAIL) : thinking;
        shown = 0; moreSync(0);
        return;
      }
      shown = Math.min(Math.max(shown, THINK_CAP), thinking.length);
      const left = thinking.length - shown;
      body.textContent = thinking.slice(0, shown) + (left > 0 ? "\n\n" + t("…（还有 {left}没渲染）", { left: fmtChars(left) }) : "");
      moreSync(left);
    }
    el.addEventListener("toggle", () => {
      if (disposed) return;
      if (el.open) render(done ? "full" : "tail");
      else { body.textContent = ""; shown = 0; }
    });
    const tick = () => {
      if (timer || disposed) return;
      timer = setTimeout(() => {
        timer = 0;
        if (disposed) return;
        label.textContent = fmtChars(thinking.length);
        if (el.open && !done) { render("tail"); scrollDown(); }
      }, THINK_TICK);
    };
    const finish = () => {
      cancel();
      if (disposed) return;
      done = true; el.classList.remove("live"); label.textContent = fmtChars(thinking.length);
      if (el.open) render("full");
    };
    return trackChatBlock({
      kind: "think",
      el,
      // 整段思考合并且不是同一段的逐字增量时，保留内容块边界，不能把两段首尾粘在一起。
      append(t, separate = false) { if (disposed) return; if (separate && thinking && t) thinking += "\n\n"; thinking += t; if (!done) { el.classList.add("live"); tick(); } else finish(); },
      set(t) { if (disposed) return; thinking = t; finish(); },
      drop(n) { if (disposed) return 0; thinking = thinking.slice(0, Math.max(0, thinking.length - n)); label.textContent = fmtChars(thinking.length); if (el.open) render(done ? "full" : "tail"); return thinking.length; },
      dispose,
      remove() { dispose(); el.remove(); },
      finish,
      pause() { cancel(); },
      resume() { if (!disposed && !done) tick(); },
    });
  }

  function summarizeTool(name, input) {
    if (!input) return "";
    // Bash 带了说明（模型写的「停止抓包并统计目的地址」）：标题用说明，命令本身展开卡片在参数里看（群反馈 11-06）
    if ((name === "Bash" || name === "PowerShell") && typeof input.description === "string" && input.description.trim()) {
      const d = input.description.trim();
      return d.length > 90 ? d.slice(0, 90) + "…" : d;
    }
    const v = input.command || input.file_path || input.path || input.pattern ||
              input.url || input.prompt || input.description || input.skill || "";
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.length > 90 ? s.slice(0, 90) + "…" : s;
  }

  const isShellToolName = (n, inp) => n === "Bash" || n === "PowerShell" || n === "run_command" || n === "run_shell"
    || !!(inp && (typeof inp.CommandLine === "string" || typeof inp.command === "string"));
  const isBgShellResult = (name, inp, txt) => {
    if (!isShellToolName(name, inp)) return false;
    if (inp && inp.IsDaemon) return false;   // 常驻服务启动即算该步完成，存活态由底部 runStrip「常驻」单独追踪，避免对话步骤组永久转圈
    const s = String(txt || "");
    const head = s.split(/\r?\n/, 6).join("\n");
    if (/^Command (?:exited with code \d+|was terminated by signal)/m.test(head)) return false;
    return !!(inp && inp.run_in_background)
      || /^(?:Command running in (?:the )?background|Tool is running (?:as a background task|in the background))\b/im.test(head);
  };
  /** 收着的子代理过程里的一步：只记数据，不建 DOM。子代理正在跑时每一步都会来，十几个子代理各几百步，
   *  全建成卡片就是几千个节点常驻页面（展开过程时才 realize 成真卡片，见 ToolBlock 的 openSub）。
   *  孙代理的步骤挂在它下面同样记着；结果、汇报、状态都按调用顺序存，展开时原样重放 */
  // 折叠子代理步骤缓存封顶：单条结果正文最多留 64K 字符，避免长会话几百个折叠子步撑爆堆内存
  const LAZY_TEXT_CAP = 65536;
  function LazyCard(id, name, input, live) {
    const calls = [];
    const c = { kind: "tool", lazy: true, id, name, input, live, calls, disposed: false, isAgent: name === "Agent" || name === "Task",
                state: live ? "run" : "unknown", summary: summarizeTool(name, input), onChange: null };
    for (const k of ["result", "subText", "subProgress", "subDone", "subResume", "stop", "fail", "finish", "subLazy"]) {
      c[k] = (...a) => {
        if (c.disposed) return;
        if ((k === "result" || k === "subText") && typeof a[k === "result" ? 1 : 0] === "string") {
          const idx = k === "result" ? 1 : 0;
          if (a[idx].length > LAZY_TEXT_CAP) a = a.slice(), a[idx] = a[idx].slice(0, LAZY_TEXT_CAP) + "\n…";
        }
        if (calls[calls.length - 1]?.[0] === k && ["subText", "subProgress", "subLazy", "finish"].includes(k)) calls[calls.length - 1][1] = a;
        else calls.push([k, a]);
        if (k === "result") {
          c.state = a[0] ? "ok" : "err"; c.hasResult = true;
          if (c.isAgent && a[0] && /^Async agent launched/.test(String(a[1] || "")) && !c.subEnded) {
            const fin = AG.byTool.get(id)?.status;
            c.state = fin && fin !== "running" ? (fin === "done" ? "ok" : "err") : "run";
          } else if (live && !c.isAgent && a[0] && isBgShellResult(c.name, c.input, String(a[1] || "")) && !c.bgEnded) {
            c.state = "run";
          }
          c.attention = (!a[0] && live) || (a[0] && /\.(png|jpe?g|gif|webp)\b/i.test(String(a[1] || "")));
        }
        if (k === "subDone") {
          if (c.isAgent) c.subEnded = true;
          else c.bgEnded = true;
          if (c.isAgent || c.state === "run" || c.hasResult || a[0] !== "completed") c.state = a[0] === "completed" ? "ok" : "err";
        }
        if (k === "subResume") {
          c.subEnded = false; c.bgEnded = false; c.state = "run";
        }
        if ((k === "stop" || k === "fail") && c.state === "run") c.state = "err";
        c.onChange && c.onChange();
      };
    }
    c.sub = (sid, sn, si) => {
      if (c.disposed) return null;
      const n = LazyCard(sid, sn, si, live); n.host = c.host;
      calls.push(["sub", [sid, sn, si, n]]); if (sid) TOOL_CARDS.set(sid, n); return n;
    };
    c.dispose = () => {
      if (c.disposed) return;
      c.disposed = true;
      for (const [k, a] of calls) if (k === "sub") a[3].dispose();
      if (id && TOOL_CARDS.get(id) === c) TOOL_CARDS.delete(id);
      calls.length = 0; input = null; c.input = null; c.host = null; c.onChange = null; c.reveal = null; c.bind = null;
    };
    c.remove = c.dispose;
    if (id && typeof SUB_DONE_PENDING !== "undefined" && SUB_DONE_PENDING.has(id)) {
      const pendSt = SUB_DONE_PENDING.get(id);
      SUB_DONE_PENDING.delete(id);
      c.subDone(pendSt);
    }
    return c;
  }
  const SUB_SHOW = 50;
  function realize(c, list) {
    if (c.disposed) return null;
    const host = c.host, reveal = c.reveal, bind = c.bind;
    const hasQueuedRes = c.calls.some(([k]) => k === "result");
    const b = ToolBlock(list, c.id, c.name, c.input, c.live, hasQueuedRes ? { skipPendingResult: true } : null);
    bind?.(b);
    const replay = (from, to) => {
      for (const [k, a] of from.calls) {
        if (k !== "sub") to[k](...a);
        else replay(a[3], to.sub(a[0], a[1], a[2]));
      }
      from.dispose();       // 新卡已接管同号索引，旧 lazy 的闭包/子树不再保留
    };
    replay(c, b);
    b.host = host; b.reveal = reveal;
    return b;
  }

  function syncCardFlags(from) {
    const stop = typeof chatEl !== "undefined" ? chatEl : null;
    for (let el = from; el && el !== stop; el = el.parentNode) {
      if (!el.classList) continue;
      if (el.classList.contains("tool-sub")) {
        el.classList.toggle("has-perm", !!el.querySelector(".perm:not(.done)"));
      } else if (el.classList.contains("tool")) {
        el.classList.toggle("is-box", el.classList.contains("open") || !!el.querySelector(".tool-peek, .tool-sub.open, .perm:not(.done)"));
      } else if (el.classList.contains("tgroup")) {
        el.classList.toggle("has-perm", !!el.querySelector(".perm:not(.done)"));
        el.classList.toggle("has-focus", !!el.querySelector(".tool.open, .tool-peek"));
      }
    }
  }
  // 实化懒卡时 replay 会把早到的结果一次补上：卡片本来就是刚出现，这一下不放「完成」动效（只添合成层抖动）
  let toolMoQuiet = 0;
  function ToolBlock(parent, id, name, input, live, opts = null) {
    let disposed = false;
    const card = document.createElement("div");
    card.className = "tool";
    card.innerHTML =
      `<div class="tool-head"><span class="chev">▶</span><span class="tool-name">${esc(name)}</span>` +
      `<span class="tool-arg"${input && typeof input.command === "string" ? ` title="${esc(input.command.slice(0, 500))}"` : ""}>${esc(summarizeTool(name, input))}</span>` +
      (input && /^\//.test(input.file_path || input.notebook_path || "") ? `<a class="fpath tool-open" href="#" data-path="${esc(input.file_path || input.notebook_path)}" title="${t("在查看器中打开")}">↗</a>` : "") +
      `<span class="tool-state ${live ? "run" : "unknown"}">${live ? t("运行中") : t("状态未知")}</span></div>` +
      `<div class="tool-body"></div>`;
    parent.appendChild(card);
    const st = card.querySelector(".tool-state"), bodyEl = card.querySelector(".tool-body");
    let result = null, built = false, bgDone = false, subEnded = false;
    // 子代理（Agent / 旧名 Task）：卡片下面挂一块「子代理过程」，它的每一步是嵌套的工具卡，默认收起
    const isAgent = name === "Agent" || name === "Task";
    let sub = null;
    const subArea = () => {
      if (sub) return sub;
      const box = document.createElement("div");
      box.className = "tool-sub";
      box.innerHTML = `<button class="ts-head" type="button"><span class="chev">▶</span><span class="ts-label"></span><span class="tool-arg ts-now"></span></button><div class="ts-list"></div>`;
      card.insertBefore(box, bodyEl);
      sub = { box, list: box.lastChild, label: box.querySelector(".ts-label"), now: box.querySelector(".ts-now"), n: 0, textEl: null, text: null, lazy: null, queue: [], kids: [] };
      box.firstChild.addEventListener("click", (e) => {
        e.stopPropagation();
        if (box.classList.contains("open")) { box.classList.remove("open"); syncCardFlags(box); }
        else openSub();
      });
      subLabel();
      return sub;
    };
    // 展开过程：先把收着时记下的步骤建成卡片、汇报排到最后，历史里的再去取
    const openSub = () => {
      if (disposed) return;
      const s = subArea();
      s.box.classList.add("open");
      syncCardFlags(s.box);
      // 一次只建最近 SUB_SHOW 步（200 步全建要卡半秒多，压测实测），更早的点一下再建，插在最前面
      if (s.queue.length) {
        const q = s.queue; s.queue = [];
        const cut = q.length > SUB_SHOW + 10 ? q.length - SUB_SHOW : 0;
        if (cut) {
          const box = document.createElement("div"), more = document.createElement("button");
          more.type = "button"; more.className = "ts-older"; more.textContent = t("更早的 {n} 步", { n: cut });
          box.appendChild(more);
          const skipped = s.list.querySelector(":scope > .ts-skipped");   // 「前面没加载」的说明总在最顶上
          if (skipped) skipped.after(box); else s.list.prepend(box);
          const older = q.slice(0, cut);
          (s.older = s.older || []).push(older);              // 还没建的更早步骤：停止时也要收
          older.open = () => { if (disposed) return; more.remove(); s.older = s.older.filter((x) => x !== older); for (const c of older) { const b = realize(c, box); if (b) s.kids.push(b); } older.length = 0; };
          more.addEventListener("click", (e) => { e.stopPropagation(); if (!disposed) older.open?.(); });
        }
        // 建出来的卡记进 kids：停止时要连它们一起收成「中断」（审查 #52 UI07-01）
        for (const c of q.slice(cut)) { const b = realize(c, s.list); if (b) s.kids.push(b); }
      }
      if (s.text != null) paintSubText();
      if (s.lazy) { const f = s.lazy; s.lazy = null; f(); }
    };
    const paintSubText = () => {
      const s = sub;
      if (!s.textEl) { s.textEl = document.createElement("div"); s.textEl.className = "ts-text md"; }
      s.list.appendChild(s.textEl);
      setHtml(s.textEl, renderMd(s.text));
    };
    const subLabel = () => { sub.label.textContent = t("子代理过程") + (sub.n ? " · " + t("{n} 个步骤", { n: sub.n }) : ""); };
    const build = () => {           // 点开才把参数、结果铺进 DOM
      if (disposed || built) return;
      built = true;
      let html = `<div class="lbl">${t("参数")}</div><pre>${esc(JSON.stringify(input, null, 2))}</pre>`;
      if (result) html += `<div class="lbl">${t("结果")}</div><pre>${esc(result.text)}</pre>`;
      bodyEl.innerHTML = html;
      if (result) embedLocalImages(bodyEl);
    };
    card.querySelector(".tool-head").addEventListener("click", (e) => {
      if (disposed || e.target.closest(".fpath")) return;          // 点的是"打开文件"，交给对话区的委托
      card.classList.toggle("open");
      if (card.classList.contains("open")) build();
      syncCardFlags(card);
    });
    const api = {
      kind: "tool",
      id,
      el: card,
      name, summary: summarizeTool(name, input), state: live ? "run" : "unknown",
      onChange: null,
      result(ok, text) {
        if (disposed) return;
        const repeat = !!result;
        result = { ok, text: String(text || "") };
        api.state = ok ? "ok" : "err";
        st.className = "tool-state " + (ok ? "ok" : "err");
        st.textContent = ok ? t("完成") : t("失败");
        if (live && !busReplay && !toolMoQuiet && !(ok && typeof api.quiet === "function" && api.quiet())) {
          MO.play(st, "mo-tick", 1400, repeat); if (ok) MO.play(card, "mo-ok", 1400, repeat);
        }
        // 后台子代理：工具结果只是「已启动」，真正跑完靠 sub_done
        // 状态也记成在跑：不然步骤组的摘要按「完成」算（审查 #48 UI07-03）
        if (isAgent && ok && /^Async agent launched/.test(result.text) && !subEnded && !(sub && sub.done)) {
          // 联络簿比这张卡先到、已经记着它结束了（翻历史时常见）：直接按终态收，别挂成「后台运行」（#95 01-003）
          const fin = AG.byTool.get(id)?.status;
          if (fin && fin !== "running") api.subDone(fin === "done" ? "completed" : fin);
          else { api.state = "run"; st.className = "tool-state run"; st.textContent = t("后台运行"); }
        } else if (live && !isAgent && ok && isBgShellResult(name, input, result.text) && !bgDone) {
          api.state = "run"; st.className = "tool-state run"; st.textContent = t("后台运行");
        }
        if (built) { built = false; build(); }
        if (!ok && live) { card.classList.add("open"); build(); }
        // 工具产出的图片（渲染结果、截图）直接露出来，不用点开
        if (ok && /\.(png|jpe?g|gif|webp)\b/i.test(result.text)) {
          const peek = card.querySelector(".tool-peek") || document.createElement("div");
          peek.className = "tool-peek";
          peek.textContent = result.text.slice(0, 600);
          card.appendChild(peek);
          embedLocalImages(peek);
          const imgs = peek.querySelectorAll(".inline-img");
          if (imgs.length) peek.replaceChildren(...imgs);
          else peek.remove();
          // 读不到的图（root 才能读的 /data/adb、别的应用私有目录、find 列出来但其实不在的）在这里只会剩一行打不开的路径，
          // 还把整个步骤组撑着收不起来（群友 11-02）。工具预览里读不到就直接拿掉；路径在展开的结果里照样看得到。
          // 捕获阶段先拦下，不让 makeInlineImg 换成那行「读不到」的链接
          if (!peek.dataset.quiet) {
            peek.dataset.quiet = "1";
            peek.addEventListener("error", (e) => {
              if (e.target.tagName !== "IMG") return;
              e.stopPropagation();
              e.target.closest(".inline-img")?.remove();
              if (!peek.querySelector(".inline-img")) { peek.remove(); syncCardFlags(card); api.onChange && api.onChange(); }
            }, true);
          }
        }
        syncCardFlags(card);
        api.onChange && api.onChange();
      },
      // 停了这一轮：后台子代理（结果只是「已启动」）和它过程里还在跑的步骤也一起收成「中断」，别一直转圈计时（审查 #48 UI07-01）
      stop() {
        if (disposed) return;
        if (!result || api.state === "run") { api.state = "err"; st.className = "tool-state err"; st.textContent = t("中断"); if (sub) sub.now.textContent = ""; api.onChange && api.onChange(); }
        if (sub) { for (const c of sub.queue) c.stop(); for (const c of (sub.older || []).flat()) c.stop(); for (const k of sub.kids) k.stop(); }
      },
      // 这一轮失败（不是用户中断）：还在转圈的卡收成「失败」，别一直亮着「运行中」（0.6.9 审计 195-BB.1）
      fail() {
        if (disposed) return;
        if (api.state === "run") { api.state = "err"; st.className = "tool-state err"; st.textContent = t("失败"); if (sub) sub.now.textContent = ""; api.onChange && api.onChange(); }
        if (sub) {
          for (const c of sub.queue) c.fail ? c.fail() : c.stop();
          for (const c of (sub.older || []).flat()) c.fail ? c.fail() : c.stop();
          for (const k of sub.kids) k.fail ? k.fail() : k.stop();
        }
      },
      // 历史里没等到结果的卡保持「结果未知」，别覆盖成「—」冒充已结束（FIND-038）
      finish() { if (disposed) return; if (!result && api.state === "unknown") st.textContent = t("状态未知"); },
      dispose() {
        if (disposed) return;
        disposed = true; api.onChange = null;
        if (id && TOOL_CARDS.get(id) === api) TOOL_CARDS.delete(id);
        if (sub) {
          for (const c of [...sub.queue, ...(sub.older || []).flat(), ...sub.kids]) c.dispose?.();
          for (const older of sub.older || []) { older.length = 0; older.open = null; }
          sub.queue.length = sub.kids.length = 0;
          sub.older = []; sub.lazy = null; sub.text = null; sub.textEl = null;
        }
        for (const [node, cls] of [[st, "mo-tick"], [card, "mo-ok"]]) {
          clearTimeout(node["_mo_" + cls]); delete node["_mo_" + cls]; node.classList.remove(cls);
        }
        result = null; input = null; api.reveal = null; api.bind = null; api.host = null; CHAT_BLOCKS.delete(card);
      },
      remove() { api.dispose(); card.remove(); },
      isAgent,
      // 子代理的一步：嵌套工具卡（注册进 TOOL_CARDS，结果和权限卡照常按 id 找到它）
      sub(sid, sname, sinput) {
        if (disposed) return null;
        const s = subArea();
        s.n++; subLabel();
        const sum = summarizeTool(sname, sinput);
        s.now.textContent = sname + (sum ? " " + sum : "");
        if (!s.box.classList.contains("open")) {          // 收着：只记数据
          const c = LazyCard(sid, sname, sinput, live);
          c.host = card;                                  // 没有 DOM：记下挂在哪张真卡下面，裁剪历史页时据此一并放掉
          s.queue.push(c);
          if (sid) TOOL_CARDS.set(sid, c);
          return c;
        }
        const b = ToolBlock(s.list, sid, sname, sinput, live);
        s.kids.push(b);
        if (s.textEl) s.list.appendChild(s.textEl);       // 汇报总在最后
        return b;
      },
      openSub,
      hasSub() { return !!(sub && (sub.n > 0 || sub.lazy || sub.text != null || sub.queue.length || sub.kids.length)); },
      openBody() { if (!disposed) { card.classList.add("open"); build(); syncCardFlags(card); } },
      // 联络卡要定位的孙代理在「更早的 n 步」里：把它所在的那一批建出来（#95 01-005）。找到了返回 true
      realizeFor(tid) {
        if (disposed) return false;
        const b = sub?.older?.find((x) => x.some((c) => c.id === tid));
        if (b) b.open();
        return !!b;
      },
      // 新版 claude 跑得久的普通命令（Bash 等）也会发 task_progress / task_notification，
      // id 是那张工具卡自己的：只有子代理卡才有「过程」可放，别的卡只更新状态，不挂空的「子代理过程」
      subText(text) {
        if (disposed || !isAgent) return;
        const s = subArea();
        s.text = String(text || "");
        if (s.box.classList.contains("open")) paintSubText();   // 收着就只记下，展开时再排版
      },
      subProgress(desc) {
        if (disposed || !desc) return;
        if (isAgent) { subArea().now.textContent = desc; return; }
        if (api.state === "run") {
          const s = String(desc).trim();
          st.textContent = t("后台运行") + (s ? " · " + (s.length > 24 ? s.slice(0, 24) + "…" : s) : "");
        }
      },
      subDone(status) {
        if (disposed) return;
        const ok = status === "completed";
        if (!isAgent) {
          bgDone = true;
          if (api.state !== "run" && result && result.ok === ok) return;          // 工具结果已经说清楚了
          if (api.state !== "run" && !result && ok) return;                        // 结果马上就到，交给 result()
        } else {
          subEnded = true;
          if (sub) { sub.done = true; sub.now.textContent = ""; }
        }
        st.className = "tool-state " + (ok ? "ok" : "err");
        st.textContent = ok ? t("完成") : status === "failed" ? t("失败") : t("已停止");
        api.state = ok ? "ok" : "err";
        syncCardFlags(card);
        api.onChange && api.onChange();      // 步骤组的摘要跟着变（审查 #48 UI07-03）
      },
      subResume() {
        if (disposed) return;
        subEnded = false; bgDone = false;
        if (sub) sub.done = false;
        api.state = "run";
        st.className = "tool-state run";
        st.textContent = t("后台运行");
        syncCardFlags(card);
        api.onChange && api.onChange();
      },
      // 历史里的子代理：点开「过程」时才去取
      // mk(工具调用 id) → 取那个代理过程的函数：过程里又派了孙代理的，孙代理的卡也要能点开取它自己的（审查 #48 UI07-02）
      subLazy(load, mk) {
        if (disposed) return;
        const s = subArea();
        const run = async () => {
          if (disposed) return;
          s.now.textContent = t("加载中…");
          const gen = view.gen;
          const current = () => !disposed && gen === view.gen && card.isConnected && (!id || TOOL_CARDS.get(id) === api);
          try {
            const items = await load();
            // 永久裁剪不能复活；分页暂存的卡仍归原组，翻回来允许重取。
            if (!current()) { if (!disposed && api.host && TOOL_CARDS.get(id) === api && !card.isConnected) { s.lazy = run; s.now.textContent = ""; } return; }
            // 先按「收着」只记数据，再走 openSub 那套「一次只建最近 SUB_SHOW 步」；以前展开着来就逐项全建（#71）
            const wasOpen = s.box.classList.contains("open");
            s.box.classList.remove("open");
            syncCardFlags(s.box);
            if (items.more) {
              const note = document.createElement("div");
              note.className = "ts-older ts-skipped"; note.textContent = t("过程太长，只显示最近的部分");
              s.list.prepend(note);
            }
            for (const m of items) {
              if (m.role === "tool_use") { const k = api.sub(m.id, m.name, m.input); if (mk && (m.name === "Agent" || m.name === "Task") && k && k.subLazy) k.subLazy(mk(m.id), mk); }
              else if (m.role === "tool_result") toolResult(m.id, m.ok, m.text);
              else if (m.role === "assistant") api.subText(m.text);
            }
            s.now.textContent = items.length ? "" : t("没有记录");
            if (wasOpen) openSub();
          } catch (e) {
            if (!current()) { if (!disposed && api.host && TOOL_CARDS.get(id) === api && !card.isConnected) { s.lazy = run; s.now.textContent = ""; } return; }
            // 取失败（断网、网关重启）：把加载器放回去，收起再点开就重取。
            s.now.textContent = e.message + " · " + t("收起再点开可重试"); s.lazy = run;
          }
        };
        s.lazy = run;
      },
    };
    if (id) {
      TOOL_CARDS.set(id, api);
      // 结果已经先到过（结果排在调用前面、或者这页刚被裁掉又补回来）：当场贴上，别留一个默认成功的空卡（#120-4）
      // realize() 构造时由 LazyCard.replay() 按原顺序重放，跳过此处防二次执行
      if (!opts?.skipPendingResult) {
        const res = TOOL_RESULTS.get(id);
        if (res) api.result(res.ok, res.text);
        if (typeof SUB_DONE_PENDING !== "undefined" && SUB_DONE_PENDING.has(id)) {
          const pendSt = SUB_DONE_PENDING.get(id);
          SUB_DONE_PENDING.delete(id);
          api.subDone(pendSt);
        }
      }
    }
    trackChatBlock(api);
    return api;
  }
  // 折叠组只存调用数据；展开也只挂一页。失败、图片和权限所在条目单独保留，不能被分页藏住。
  const TOOL_GROUP_PAGE = 40;
  // 步骤组的重画在实时轮次里按帧合批，并行多次工具调用不再一帧反复重排 DOM 和重写组头
  const TG_SUM = 1, TG_DRAW = 4, TG_ATT = 8;
  function ToolGroup(parent) {
    const el = document.createElement("div");
    el.className = "tgroup single";
    el.innerHTML = `<button class="tg-head" type="button"></button><div class="tg-body"></div>`;
    parent.appendChild(el);
    const head = el.firstChild, body = el.lastChild, entries = [], members = [], pinned = new Set(), shown = new Set(), counts = { run: 0, err: 0, unknown: 0, ok: 0 };
    const older = document.createElement("button"), newer = document.createElement("button");
    for (const b of [older, newer]) { b.type = "button"; b.className = "ts-older tg-page"; b.hidden = true; body.appendChild(b); }
    let key = "", disposed = false, start = 0, follow = true, drawing = false, batching = false, isLive = false, autoOpen = false, autoOpened = false, autoSettled = false, dirty = 0, raf = 0;
    const attention = new Set();
    const stash = document.createDocumentFragment();
    // 实时轮次（真在跑、不是重放）里步骤组自己摊开，每一步的名字、摘要、状态都看得见，不用点开；
    // 用户亲手收起（shut）就听用户的。这一轮结束 settleLive() 收回，照旧折成一行「n 个步骤」。
    // 重放 / 翻历史（busReplay）不摊开：那是已经说完的步骤，几十张卡全展开只会把屏幕刷满
    const showing = () => members.length < 2 || el.classList.contains("open") || (autoOpen && !el.classList.contains("shut"));
    const syncLiveOpen = () => {
      el.classList.toggle("live", autoOpen);
      if (!autoOpen || el.classList.contains("shut")) return;
      if (!el.classList.contains("open")) { el.classList.add("open"); autoOpened = true; }
    };
    // 这一轮跑完：收回自己加的那次展开。用户手动展开过（foldGet 为 true）就保持，否则按原折叠状态收回。
    // 收回要把页里的卡退回暂存，不然 40 张卡留在 DOM 里只靠 CSS 藏着
    function settleLive() {
      if (!autoOpen) return;
      autoOpen = false;
      el.classList.remove("live");
      let folded = false;
      const preference = foldGet(key);
      if (autoOpened && preference !== true) {
        el.classList.remove("open");
        // 权限定位可能临时撤掉 shut；显式折叠的偏好在收尾时恢复，后续失败也不能再展开。
        el.classList.toggle("shut", preference === false);
        folded = true;
      }
      autoOpened = false;
      // 只有这一轮自动摊开后又被自动收回，才压制晚到 attention 的二次展开；重放 / 手动展开不受影响。
      if (folded) autoSettled = true;
      if (folded) draw();
    }
    const setText = (n, s) => { if (n._t !== s) { n.textContent = s; n._t = s; } };
    const deferPaint = () => isLive && !busReplay && typeof requestAnimationFrame === "function";
    function paint(f) {
      if (disposed) return;
      if (!deferPaint()) return paintNow(f);
      dirty |= f;
      if (raf) return;
      raf = -1;
      const id = requestAnimationFrame(flushPaint);
      if (raf === -1) raf = id;
    }
    function flushPaint() {
      raf = 0;
      const f = dirty; dirty = 0;
      if (!disposed && f) paintNow(f);
    }
    function paintNow(f) {
      const drew = f & TG_ATT ? flushAttention() : false;
      if (!drew && (f & TG_DRAW)) draw();
      if (f & TG_SUM) summary();
    }
    const quietDone = () => !showing();
    function mount(e) {
      if (!e.box) { e.box = document.createElement("div"); e.box.className = "tg-entry"; }
      if (e.block.lazy) {
        if (e.mounting) return e.box;
        let b;
        e.mounting = true; toolMoQuiet++;
        try { b = realize(e.block, e.box); } finally { e.mounting = false; toolMoQuiet--; }
        if (!b) return;
        e.block = b; b.host = el; b.reveal = (remember) => reveal(e, remember); b.onChange = () => changed(e); b.quiet = quietDone;
        if (b.state !== e.state) { counts[e.state]--; counts[b.state]++; e.state = b.state; if (!batching) paint(TG_SUM); }
      } else if (e.block.el?.parentNode !== e.box) e.box.appendChild(e.block.el);
      return e.box;
    }
    function draw() {
      if (disposed || drawing) return;
      dirty &= ~TG_DRAW;
      drawing = true;
      if (follow) start = Math.max(0, entries.length - TOOL_GROUP_PAGE);
      start = Math.max(0, Math.min(start, Math.max(0, entries.length - TOOL_GROUP_PAGE)));
      const end = Math.min(entries.length, start + TOOL_GROUP_PAGE), visible = showing();
      for (const e of [...pinned]) {
        const box = e.box;
        // 自动收尾仍让失败正文可读；普通成功卡只在组仍展开时保留，折起后照常退回暂存。
        // 用户显式折叠则连 DOM 也收回暂存，不挂隐形卡。
        const openAttention = !el.classList.contains("shut") && box?.querySelector(".tool.open") && (visible || e.state === "err");
        if (!box?.querySelector(".perm:not(.done), .tool-peek") && !openAttention) pinned.delete(e);
      }
      for (const e of shown) if (e.box?.querySelector(".perm:not(.done), .tool-peek")) pinned.add(e);
      const wanted = new Set(pinned);
      if (visible) for (let i = start; i < end; i++) wanted.add(entries[i]);
      for (const e of shown) if (!wanted.has(e)) { stash.appendChild(e.box); shown.delete(e); }
      let next = newer;
      for (const e of [...wanted].sort((a, b) => b.at - a.at)) {
        const box = mount(e); if (box && (box.parentNode !== body || box.nextSibling !== next)) body.insertBefore(box, next);
        if (box) { shown.add(e); next = box; }
      }
      older.hidden = !visible || !start; newer.hidden = !visible || end >= entries.length;
      setText(older, t("更早的 {n} 步", { n: start }));
      setText(newer, t("下一步") + " · " + t("{n} 个步骤", { n: entries.length - end }));
      drawing = false;
      syncCardFlags(el);
    }
    // 组头各段只建一次，之后原地改字与类名，避免每步重建节点重启转圈动画
    let hd = null;
    function summary() {
      dirty &= ~TG_SUM;
      const n = members.length;
      el.classList.toggle("single", n < 2);
      if (n < 2) return;
      // 组头写「正在跑的那一步」，不是永远写最后一步：上一步的结果在等模型时，头里还显示着它为什么在等
      let cur = members[n - 1].block;
      if (counts.run) for (let i = n - 1; i >= 0; i--) if (members[i].state === "run") { cur = members[i].block; break; }
      const [cls, label] = counts.run ? ["run", t("运行中")] : counts.err ? ["err", t("有失败")] : counts.unknown ? ["unknown", t("状态未知")] : ["ok", t("完成")];
      if (!hd) {
        head.textContent = "";
        const mk = (c) => { const s = document.createElement("span"); s.className = c; head.appendChild(s); return s; };
        mk("chev").textContent = "▶";
        hd = { count: mk("tg-count"), arg: mk("tool-arg"), state: mk("tool-state") };
      }
      setText(hd.count, t("{n} 个步骤", { n }));
      setText(hd.arg, cur.name + (cur.summary ? " " + cur.summary : ""));
      const sc = "tool-state " + cls;
      if (hd.state._c !== sc) { hd.state.className = sc; hd.state._c = sc; }
      setText(hd.state, label);
    }
    function changed(e) {
      // replay 会同步汇报子卡/结果；等新卡接管 entry 后由 mount 一次校准，不能重入实化。
      if (disposed || e.mounting) return;
      const state = e.block.state;
      if (state !== e.state) { counts[e.state]--; counts[state]++; e.state = state; }
      const show = e.block.lazy ? e.block.attention : e.block.el?.classList.contains("open") || e.block.el?.querySelector(".tool.open, .tool-peek");
      if (show) attention.add(e);
      if (!batching) paint(TG_SUM | (attention.size ? TG_ATT : 0));
    }
    function flushAttention() {
      if (!attention.size) return false;
      const pending = [...attention]; attention.clear();
      for (const e of pending) { pinned.add(e); mount(e); }
      // 实时轮次已经自动收尾：失败项由 draw() 单独 pin 出来，不再把整页重新撑开。
      if (!autoSettled && !el.classList.contains("shut")) el.classList.add("open");
      draw();
      return true;
    }
    function reveal(e, remember = true) {
      if (disposed) return null;
      follow = false; start = Math.max(0, e.at - TOOL_GROUP_PAGE + 1);
      const wasOpen = el.classList.contains("open");
      el.classList.add("open"); el.classList.remove("shut");
      // 权限定位也可能临时打开一个已折叠的实时组；收尾要按原有偏好收回。
      if (!remember && autoOpen && !wasOpen) autoOpened = true;
      if (key && remember) foldSet(key, true);   // 用户导航才记偏好；权限卡自动定位传 false
      draw();
      return e.block;
    }
    older.addEventListener("click", () => { follow = false; start = Math.max(0, start - TOOL_GROUP_PAGE); draw(); });
    newer.addEventListener("click", () => { start += TOOL_GROUP_PAGE; follow = start + TOOL_GROUP_PAGE >= entries.length; draw(); });
    head.addEventListener("click", () => {
      if (disposed) return;
      const open = showing() || body.getClientRects().length > 0;
      el.classList.toggle("open", !open); el.classList.toggle("shut", open); foldSet(key, !open);
      if (open) {
        for (const root of [body, stash]) {
          const parents = new Set();
          root.querySelectorAll(".tool.open, .tool-sub.open").forEach((x) => {
            x.classList.remove("open");
            x.classList.remove("is-box");
            const p = x.parentElement?.closest(".tool");
            if (p) parents.add(p);
          });
          root.querySelectorAll("details[open]").forEach((d) => { d.open = false; });
          parents.forEach((p) => syncCardFlags(p));
        }
      }
      draw();
    });
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (raf > 0 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      raf = 0; dirty = 0;
      for (const e of entries) { e.block.onChange = null; e.block.reveal = null; e.block.quiet = null; e.block.dispose?.(); e.box?.remove(); }
      entries.length = members.length = 0; pinned.clear(); shown.clear(); attention.clear(); stash.replaceChildren(); CHAT_BLOCKS.delete(el);
    };
    function add(m) {
      if (disposed) { m.dispose?.(); return; }
      if (!members.length && m.id) {
        key = "g:" + m.id;
        const f = foldGet(key);
        if (f !== undefined) { el.classList.toggle("open", f); el.classList.toggle("shut", !f); }
      }
      const e = { block: m, state: m.state, box: null, at: entries.length };
      entries.push(e); members.push(e); counts[m.state]++;
      const bind = (c, path = []) => {
        c.host = el;
        c.reveal = (remember) => {
          let block = reveal(e, remember);
          for (const id of path) { block?.openSub?.(); block?.realizeFor?.(id); block = TOOL_CARDS.get(id); }
          return block;
        };
        c.onChange = () => changed(e);
        c.bind = (next) => bind(next, path);
        const sub = c.sub; c.sub = (...a) => { const child = sub(...a); if (child) bind(child, [...path, child.id]); return child; };
      };
      bind(m);
      m.quiet = quietDone;
      // 实时跑的这一轮把组摊开：每一步的名字、摘要、状态在屏上滚动，用户看得见 agent 在忙什么；
      // 跑完 finish() 收回一行摘要（用户亲手收起过的组不摊开，也不在收尾时动它）。
      // 重放 / 翻历史不摊开（busReplay），那是已经说完的步骤
      if (m.live && !busReplay) { autoOpen = true; syncLiveOpen(); }
      paint(TG_SUM | (showing() || members.length <= 2 ? TG_DRAW : 0));
      return e;
    }
    return trackChatBlock({
      kind: "tgroup", el, body,
      get lastInner() { return entries[entries.length - 1]?.block; },
      retained() { return { nodes: stash.querySelectorAll("*").length, chars: stash.textContent.length }; },
      pause() { for (const e of entries) e.block.pause?.(); },
      resume() { for (const e of entries) e.block.resume?.(); },
      tool(id, name, input, live) {
        if (live) isLive = true;
        const m = LazyCard(id, name, input, live), e = add(m);
        if (!e) return null;
        if (id && !m.disposed) TOOL_CARDS.set(id, m);
        const res = id && TOOL_RESULTS.get(id);
        if (res) { if (e.block.lazy) e.block.result(res.ok, res.text); else changed(e); }
        return e.block;
      },
      add,
      addThink(b) {
        if (disposed) { b.dispose?.(); return; }
        // ThinkBlock 构造时会直接插进 body；工具却按帧合批。先摘下，统一由 draw 按 at 挂回，别让后到的思考先上屏。
        b.el?.remove();
        const e = { block: b, box: null, at: entries.length }; entries.push(e);
        if (showing()) paint(TG_DRAW); else { mount(e); stash.appendChild(e.box); }
      },
      finish() { if (disposed) return; batching = true; for (const e of entries) e.block.finish?.(); batching = false; flushAttention(); settleLive(); summary(); },
      stop() { if (disposed) return; batching = true; for (const e of entries) if (e.block.kind === "think") e.block.finish(); for (const e of members) e.block.stop(); batching = false; flushAttention(); settleLive(); summary(); },
      fail() { if (disposed) return; batching = true; for (const e of entries) if (e.block.kind === "think") e.block.finish(); for (const e of members) e.block.fail ? e.block.fail() : e.block.stop(); batching = false; flushAttention(); settleLive(); summary(); },
      dispose,
      remove() { dispose(); el.remove(); },
    });
  }
  function toolResult(id, ok, text) {
    if (id) rememberResult(id, ok, text);   // 卡片现在没有、或以后被裁掉重建，结果都还在（#120-4）
    const c = TOOL_CARDS.get(id);
    if (c) c.result(ok, text);
  }

