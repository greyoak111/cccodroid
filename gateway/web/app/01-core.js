// ─────────────────────────────────────────────────────────────────────
//  app.js —— Claude CLI 图形化入口
//  原生 JS，无依赖。把 CLI 的能力（会话 / 斜杠命令 / 工具 / 设置）搬进界面。
//
//  源码按功能拆在 web/app/ 下（01-core … 19-boot），网关下发 /app.js 时按文件名顺序原样拼成一个文件，
//  所以各段共用同一个闭包（这一段开头的 "(() => {" 到 19-boot 末尾的 "})();"）。
//  检查语法、把报错行号对回分段：node scripts/appjs.mjs [--line N]
//
//  「家具」三条线：
//    递进来  uploadFiles()  ← 点回形针 / 粘贴 / 拖放 / 文件面板
//    拿出去  /api/file       ← 消息里的本地图片自动内联、点开大图
//    看得见  openFiles()     ← 全屏文件浏览器，能预览能引用
// ─────────────────────────────────────────────────────────────────────
// 宿主 WebView 用 #k=桥口令 首次加载（k 见 theme.js；老版本还有 ?t=令牌）；都别留在地址里
if (/[?&](t|k)=/.test(location.search) || /[#&]k=/.test(location.hash)) history.replaceState(null, "", location.pathname + (/[?&](t|k)=/.test(location.search) ? "" : location.search));

(() => {
  "use strict";
  // 界面文字一律过 t()（中文原文即键，见 i18n.js）；i18n.js 没加载时退化成原样返回
  const isZh = () => /^zh/.test((window.I18N && I18N.lang) || "zh");
  const I18N = window.I18N || { lang: "zh", t: (s, v) => (v ? s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m)) : s) };
  const t = I18N.t;
  const tk = (s) => s;   // 词条键：表格里先登记（扫描器认它），显示时再 t(变量)

  // 出错要看得见：脚本一挂界面就是死的，把原因写到顶栏副标题上，
  // 而不是让人对着一个不动的东西猜。
  const showErr = (msg) => {
    // 顶栏只放得下一行，截图常被截断：最近 5 条完整的存起来（cc.errLog），排障时能拿到文件和行号
    try { const l = JSON.parse(localStorage.getItem("cc.errLog") || "[]"); l.push({ at: Date.now(), msg: String(msg).slice(0, 600) }); localStorage.setItem("cc.errLog", JSON.stringify(l.slice(-5))); } catch {}
    const el = document.getElementById("sub-title");
    if (el) { el.textContent = t("界面脚本出错：{msg}", { msg }); el.className = "err"; }
  };
  window.addEventListener("error", (e) => {
    // 光秃秃的「Script error.」没有文件和行号：是从外壳 evaluateJavascript 注入的代码里冒出去的错，WebView 把细节抹了。
    // 写在顶栏上谁也看不懂，只进控制台；外壳注入的每段代码自己 try 住交给 __ccErr，页面这边的入口也用 guardHook 包着
    if (!e.filename && /^Script error\.?$/.test(e.message || "")) { console.warn("[cc] Host-injected script error (details hidden by WebView)"); return; }
    // 带上出错位置（app.js 是拼起来的一整份，行号用 scripts/appjs.mjs 对回分段）
    const at = e.filename ? `[${e.filename.split("/").pop().split("?")[0]}:${e.lineno}:${e.colno}] ` : "";   // 放前头：顶栏截断时位置还在
    showErr(at + (e.message || String(e.error)));
  });
  // 外壳（MainActivity）直接调用的入口：在页面自己的代码里接住错误，按原文报，不让它变成「Script error.」
  // 外壳注入的代码接住错误后交到这里（MainActivity.guarded / caught）：name 是哪个入口
  window.__ccErr = (name, err) => { console.error("[cc] " + name, err); showErr(name + "：" + (err && err.message || err)); };
  const guardHook = (name, fn) => function () {
    try { return fn.apply(this, arguments); }
    catch (err) { window.__ccErr(name, err); return false; }
  };
  window.addEventListener("unhandledrejection", (e) => {
    const el = document.getElementById("sub-title");
    if (el) { el.textContent = t("界面脚本出错：{msg}", { msg: e.reason?.message || String(e.reason) }); el.className = "err"; }
  });

  const $ = (id) => document.getElementById(id);
  // 新壳默认把选择交回网页，只有聊天附件用带口令的 chatFile 进入原生大文件分流；预览 iframe 拿不到口令，
  // 因而不能污染随后的聊天附件。webFile / webFilePreview 仍通知旧壳，保证新版网页装进旧壳时沿用旧分流。
  const webFilePick = (e) => {
    const el = e.target;
    if (!el || el.tagName !== "INPUT" || el.type !== "file") return;
    try {
      const attachment = el.id === "file-input" || el.id === "cam-input";
      if (attachment && window.CCApp && window.CCApp.chatFile) { window.CCApp.chatFile(); return; }
      if (el.hasAttribute("data-web-file") && window.CCApp && window.CCApp.webFile) window.CCApp.webFile();
    } catch {}
  };
  document.addEventListener("click", webFilePick, true);
  // 复制到剪贴板：外壳的系统剪贴板优先（WebView 里 navigator.clipboard.writeText 常被拒，拒了还会变成顶栏的「界面脚本出错」），
  // 再试 Clipboard API，最后退回 execCommand。不抛错，结果是 true / false
  async function copyText(text) {
    text = String(text ?? "");
    try { if (window.CCApp && window.CCApp.copyText && window.CCApp.copyText(text)) return true; } catch {}
    try { await navigator.clipboard.writeText(text); return true; } catch {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text; ta.setAttribute("readonly", ""); ta.style.cssText = "position:fixed;top:-1000px;opacity:0";
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand("copy"); ta.remove(); return ok;
    } catch { return false; }
  }
  // 读屏播报：整块聊天区不再当 live region（流式每帧都改 DOM，TalkBack 会一直念），
  // 只在轮次结束时往这个专用节点里放一句话（0.6.9 审计 195-L.7）。先清空再放，同样的话也能再播一次
  const srEl = document.getElementById("sr-status");
  function srSay(msg) {
    if (!srEl) return;
    srEl.textContent = "";
    setTimeout(() => { srEl.textContent = msg; }, 30);
  }
  // ── 浮层统一管理：弹出菜单、下拉菜单、速览卡、权限菜单、型号 / 版本面板、项目弹层都登记在这里 ──
  // kind "menu"：轻浮层，同时只开一个；点外面就关（按在锚点上不算，留给锚点自己的 click 去切换）
  // kind "modal"：弹层，开它先关掉所有浮层；点外面不管（各自的遮罩自己处理）
  // 返回键 / Esc 关最上面那个；打开整页、设置、侧栏时全关；布局补发的假 resize 只重摆，innerWidth 真变才关（keep 的不关）
  // cover：开着时让原生浏览器窗格让位（它是原生视图，总盖在网页上面）
  /** 看得见、能聚焦的控件（模态的初始焦点和 Tab 循环用） */
  const focusables = (root) => [...root.querySelectorAll("button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1'])")]
    .filter((x) => !x.disabled && x.getClientRects().length && getComputedStyle(x).visibility !== "hidden");
  // 最近一次操作是不是键盘：手指点的时候程序聚焦到按钮上，WebView 刚加载完会把它当键盘焦点描上选中框
  let kbNav = false;
  document.addEventListener("keydown", (e) => { const k = e.key; if (typeof k === "string" && (k === "Tab" || k.startsWith("Arrow"))) kbNav = true; }, true);   // 合成事件可能不带 key（#66）
  document.addEventListener("pointerdown", () => { kbNav = false; }, true);
  /** 焦点挪进模态：已经在里面就不动；用键盘才落到第一个控件，否则聚焦容器本身（审查 #52 P2-12） */
  function focusInto(root, prefer) {
    if (!root.isConnected || root.contains(document.activeElement)) return;
    // 不挑输入框：手机上程序聚焦输入框会直接弹出键盘
    const el = kbNav && ((prefer && prefer.getClientRects().length ? prefer : null) || focusables(root).find((x) => !x.matches("input, textarea, select")));
    if (el) return el.focus({ preventScroll: true });
    if (!root.hasAttribute("tabindex")) root.tabIndex = -1;
    root.dataset.fr = "";   // 容器本身拿焦点不描框（style.css [data-fr]）
    root.focus({ preventScroll: true });
  }
  /** Tab 不许跑出模态：首尾循环；焦点在外面、或在容器本身（手指打开时 focusInto 聚焦的是容器）时，按方向落到首 / 尾（#96 01-008） */
  function trapTab(root, e) {
    const fs = focusables(root);
    if (!fs.length) { e.preventDefault(); return; }
    const a = document.activeElement;
    if (!root.contains(a) || !fs.includes(a)) { e.preventDefault(); fs[e.shiftKey ? fs.length - 1 : 0].focus(); }
    else if (e.shiftKey && a === fs[0]) { e.preventDefault(); fs[fs.length - 1].focus(); }
    else if (!e.shiftKey && a === fs[fs.length - 1]) { e.preventDefault(); fs[0].focus(); }
  }
  const OV = (() => {
    let stack = [];   // { el, kind, anchor, onClose, place, keep, cover, w0 }
    let covered = false;
    const live = () => (stack = stack.filter((it) => it.el.isConnected));
    const find = (el) => stack.find((it) => it.el === el);
    function sync() {
      const c = live().some((it) => it.cover);
      if (c === covered) return;
      covered = c;
      if (window.CCLayout && CCLayout.cover) CCLayout.cover(c);
    }
    function drop(it) {
      stack = stack.filter((x) => x !== it);
      // 淡出再移走（MO 在下面定义，调用时早已就绪）；淡出途中又被打开（重新进栈）就不删
      MO.outRemove(it.el, () => !!find(it.el));
      try { it.onClose && it.onClose(); } catch (e) { console.error(e); }
      // 弹层关了：焦点还给打开它的那个控件（还在、看得见的话）
      if (it.kind === "modal" && it.from && (it.el.contains(document.activeElement) || document.activeElement === document.body)
          && it.from.isConnected && it.from.getClientRects().length) try { it.from.focus({ preventScroll: true }); } catch {}
    }
    function close(el) { const it = el && find(el); if (it) drop(it); else if (el) el.remove(); sync(); }
    function closeAll(kind) { for (const it of live().slice().reverse()) if (!kind || it.kind === kind) drop(it); sync(); }
    function open(el, o = {}) {
      const kind = o.kind || "menu";
      closeAll(kind === "modal" ? null : "menu");
      if (!el.isConnected) document.body.appendChild(el);
      const again = !!find(el);
      const from = document.activeElement;
      stack.push({ el, kind, anchor: o.anchor || null, onClose: o.onClose, place: o.place, keep: !!o.keep, cover: !!o.cover, w0: innerWidth, from });
      sync();
      if (kind === "modal" && !again) requestAnimationFrame(() => { if (find(el) && top() === el) focusInto(el); });
      if (!again) MO.enterOv(el, Array.isArray(o.anchor) ? o.anchor[0] : o.anchor);
      return el;
    }
    const anchorHit = (a, t) => Array.isArray(a) ? a.some((x) => x && x.contains && x.contains(t)) : !!(a && a.contains && a.contains(t));
    // 锚点上开着的菜单（同一个按钮再点 = 收起）
    const at = (anchor) => { const it = anchor && live().find((x) => x.anchor === anchor || (Array.isArray(x.anchor) && x.anchor.includes(anchor))); return it ? it.el : null; };
    const top = () => { const s = live(); return s.length ? s[s.length - 1].el : null; };
    function back() { const el = top(); if (!el) return false; close(el); return true; }
    // 点外面：从上往下关菜单，碰到点中的那层就停（菜单开在弹层里时，点弹层只关菜单）
    addEventListener("pointerdown", (e) => {
      for (const it of live().slice().reverse()) {
        if (it.el.contains(e.target) || anchorHit(it.anchor, e.target)) return;
        if (it.kind !== "menu") return;
        drop(it);
      }
      sync();
    }, true);
    addEventListener("keydown", (e) => {
      if (e.key === "Escape" && top()) { e.stopPropagation(); back(); }
      else if (e.key === "Tab") {
        const s = live(), it = s[s.length - 1];
        if (it && it.kind === "modal") trapTab(it.el, e);
        else if (it) {
          // 弹层里又开了轻菜单（自绘下拉框）：焦点在菜单里就在菜单里转，否则锁回下面那层弹层（#96 01-008）。
          // 下面没有弹层的（设置页、主界面上的菜单）不归这里管
          const m = s.slice().reverse().find((x) => x.kind === "modal");
          if (m) trapTab(it.el.contains(document.activeElement) ? it.el : m.el, e);
        }
      }
    }, true);
    addEventListener("resize", () => {
      for (const it of live().slice()) {
        if (innerWidth !== it.w0 && !it.keep) drop(it);
        else if (it.place) try { it.place(); } catch (e) { console.error(e); }
      }
      sync();
    });
    // 别处直接 remove() 掉的也要跟上（窗格让位状态别卡住）
    new MutationObserver(() => { if (stack.length) sync(); }).observe(document.body, { childList: true });
    return { open, close, closeAll, at, top, back, hasModal: () => live().some((x) => x.kind === "modal"), isOpen: (el) => !!(el && el.isConnected && find(el)) };
  })();

  // ── 动效：弹簧曲线 ────────────────────────────────────────────────
  // 只做「交代东西从哪来、去哪了」的动效，只动 transform / opacity；流式正文、对话区滚动、长列表一律不加。
  // 弹簧按物理积分出 0→1 的进度：一份写成 CSS @keyframes（多段 linear —— Chrome 104 没有 linear() 缓动也能播），
  // 一份给 Web Animations 现算帧。时间轴：对照稿「适中」档（×1.6）再提速 1.1 倍（10-26 真机看完定的）；
  // 固定时长的淡入淡出、退场、错开间隔也乘同一个系数 K（样式里是 var(--mo-x)），快慢一起变。三档：
  //   snap 面板 / 整页（过冲约 2%）· pop 小件 / 菜单（约 9%）· soft 不过冲（逐项错开、大块位移）
  // 进场弹、退场干脆（150ms 左右缓入，不弹）。设置「界面动效」：跟随系统（默认；系统开了减少动态效果就不放）/ 开 / 关
  //   → html[data-motion=on|off]；样式里的动效都挂在 html[data-motion="on"] 下面
  const MO = (() => {
    // BOUNCE：回弹力度（冲过头的那一截乘它，节奏和时长不变）；10-27 用户定 0.4（试过 0.85、0.6）
    const SPR = { snap: [420, 30], pop: [520, 26], soft: [320, 36] }, SPEED = 1.1, BOUNCE = 0.4, TEMPO = 1.6 / SPEED, K = 1 / SPEED, OUT = "cubic-bezier(.4,0,1,1)";
    const k = (ms) => Math.round(ms * K);
    const root = document.documentElement, cache = {};
    const reduce = window.matchMedia ? matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };
    const pref = () => { try { return localStorage.getItem("cc.motion") || "auto"; } catch { return "auto"; } };
    const on = () => root.dataset.motion === "on";
    const rtl = () => root.dir === "rtl";
    function curve(name) {
      if (cache[name]) return cache[name];
      const [k, c] = SPR[name], dt = 1 / 240, pts = [0];
      let x = 0, v = 0, t = 0, next = 1 / 60, still = 0;
      while (t < 2) {
        v += (k * (1 - x) - c * v) * dt; x += v * dt; t += dt;
        if (t >= next) { pts.push(x); next += 1 / 60; }
        still = Math.abs(1 - x) < 0.002 && Math.abs(v) < 0.02 ? still + 1 : 0;
        if (still > 8) break;
      }
      pts.push(1);
      for (let i = 0; i < pts.length; i++) if (pts[i] > 1) pts[i] = 1 + (pts[i] - 1) * BOUNCE;
      return (cache[name] = { pts, ms: Math.round((pts.length - 1) * 1000 / 60 * TEMPO) });
    }
    const ms = (name) => curve(name).ms;
    // 关键帧（写进 <style id="mo-kf">）：名字 → [弹簧档, 每一帧的声明]
    const lin = (a, b, p) => +(a + (b - a) * p).toFixed(3);
    const KF = {
      "mo-drawer": ["snap", (p) => `transform:translateX(${lin(-100, 0, p)}%)`],
      "mo-drawer-r": ["snap", (p) => `transform:translateX(${lin(100, 0, p)}%)`],
      "mo-page": ["snap", (p) => `transform:translateX(${lin(100, 0, p)}%)`],
      "mo-page-r": ["snap", (p) => `transform:translateX(${lin(-100, 0, p)}%)`],
      "mo-pop": ["pop", (p) => `opacity:${Math.min(1, lin(0, 2, p))};transform:scale(${lin(.86, 1, p)})`],
      "mo-rise": ["soft", (p) => `opacity:${Math.min(1, lin(0, 1.4, p))};transform:translateY(${lin(10, 0, p)}px)`],
      "mo-item": ["soft", (p) => `opacity:${Math.min(1, lin(0, 1.4, p))};transform:translateX(${lin(-12, 0, p)}px)`],
      "mo-item-r": ["soft", (p) => `opacity:${Math.min(1, lin(0, 1.4, p))};transform:translateX(${lin(12, 0, p)}px)`],
      "mo-drop": ["soft", (p) => `opacity:${Math.min(1, lin(0, 1.5, p))};transform:translateY(${lin(-5, 0, p)}px)`],
      "mo-card": ["snap", (p) => `opacity:${Math.min(1, lin(0, 2, p))};transform:translateY(${lin(24, 0, p)}px)`],
      "mo-tick": ["pop", (p) => `transform:scale(${lin(.6, 1, p)})`],
      "mo-bump": ["pop", (p) => `transform:scale(${lin(1.1, 1, p)})`],
      "mo-phase": ["pop", (p) => `opacity:${Math.min(1, lin(0, 1.6, p))};transform:translateY(${lin(8, 0, p)}px)`],
      "mo-back": ["snap", (p) => `opacity:${lin(.6, 1, p)};transform:translateX(${lin(-6, 0, p)}%)`],
      "mo-back-r": ["snap", (p) => `opacity:${lin(.6, 1, p)};transform:translateX(${lin(6, 0, p)}%)`],
      "mo-sheet": ["snap", (p) => `transform:translateY(${lin(100, 0, p)}%)`],
      "mo-pane": ["soft", (p) => `opacity:${Math.min(1, lin(0, 1.4, p))};transform:translateX(${lin(28, 0, p)}px)`],
      "mo-pane-r": ["soft", (p) => `opacity:${Math.min(1, lin(0, 1.4, p))};transform:translateX(${lin(-28, 0, p)}px)`],
      "mo-toast": ["pop", (p) => `opacity:${Math.min(1, lin(0, 2, p))};transform:translate(-50%,${lin(14, 0, p)}px) scale(${lin(.94, 1, p)})`],
      "mo-zoom": ["pop", (p) => `opacity:${Math.min(1, lin(0, 2, p))};transform:scale(${lin(.92, 1, p)})`],
    };
    function inject() {
      let css = ":root{" + ["snap", "pop", "soft"].map((n) => `--mo-${n}:${ms(n)}ms`).join(";") + `;--mo-x:${K.toFixed(4)}}`;
      for (const [name, [pre, fn]] of Object.entries(KF)) {
        const { pts } = curve(pre), n = pts.length - 1;
        css += `@keyframes ${name}{` + pts.map((p, i) => `${(i / n * 100).toFixed(2)}%{${fn(p)}}`).join("") + "}";
      }
      const st = document.createElement("style"); st.id = "mo-kf"; st.textContent = css;
      document.head.appendChild(st);
    }
    function apply() {
      const p = pref(), v = p === "on" || (p === "auto" && !reduce.matches) ? "on" : "off";
      if (root.dataset.motion !== v) root.dataset.motion = v;
      document.querySelectorAll("#seg-motion [data-mo]").forEach((b) => { const on = b.dataset.mo === p; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
    }
    function set(v) { try { localStorage.setItem("cc.motion", v); } catch {} apply(); }
    /** 现算帧播一次弹簧（给不挂 CSS 类的零散小件）：fn(p) → 样式对象；播完清掉，样式回到原样 */
    function spring(el, name, fn, delay = 0) {
      if (!on() || !el || !el.animate) return null;
      const { pts } = curve(name);
      const a = el.animate(pts.map(fn), { duration: ms(name), delay, easing: "linear", fill: "backwards" });
      a.finished.then(() => a.cancel(), () => {});
      return a;
    }
    /** 播一个 CSS 关键帧：时长按档位；用 Web Animations 的话会和元素自己的 CSS 动画打架，这里走 class 切换 */
    function play(el, cls, ttl, restart = true) {
      if (!on() || !el) return;
      // 工具结果成批到达时，首次播放不用逐张强制排版（避免同步读取 offsetWidth 触发重排）。
      if (restart) { el.classList.remove(cls); void el.offsetWidth; }
      el.classList.add(cls);
      clearTimeout(el["_mo_" + cls]);
      // 摘类名时元素自己原本的动画（比如 .msg 的淡入）会被浏览器当成新动画重播一遍 —— 看着就是「又渲染了一次」。
      // 摘掉后把刚起头的那几个直接拨到结尾
      el["_mo_" + cls] = setTimeout(() => {
        el.classList.remove(cls);
        if (el.getAnimations && window.CSSAnimation)
          for (const a of el.getAnimations()) if (a instanceof CSSAnimation && a.effect && a.effect.target === el && (a.currentTime || 0) < 50) a.finish();
      }, ttl || 1200);
    }
    /** 退场：给 el 挂 cls（样式里是干脆的缓入），ms 后执行 done；期间又打开了就 cancel 掉 */
    function leave(el, cls, dur, done) {
      cancel(el); stopJs(el);
      if (!on()) return done();
      // 进场还没播完就退：退场从它此刻的位置 / 透明度起步（关键帧 from 读这两个变量），不然先瞬移到全开再退（审查 #48 NAV-03）
      const cs = getComputedStyle(el);
      el.style.setProperty("--mo-from", cs.transform || "none"); el.style.setProperty("--mo-op", cs.opacity || "1");
      el.classList.add(cls);
      el._moLeave = { cls, t: setTimeout(() => { el._moLeave = null; el.classList.remove(cls); unfrom(el); done(); }, k(dur)) };
    }
    /** 停掉元素上还在播的脚本动画（弹簧尾巴约 0.6 秒，期间它压着 transform —— 不停掉的话，
     *  紧接着的退场 / 手指拖动都看不出效果，松手才「啪」地跳过去）。CSS 动画不动，由类名管 */
    function stopJs(el) {
      if (!el || !el.getAnimations) return;
      for (const a of el.getAnimations()) if (!(window.CSSAnimation && a instanceof CSSAnimation) && !(window.CSSTransition && a instanceof CSSTransition)) a.cancel();
    }
    /** 回程：内容马上要被换掉 / 藏掉时，留一张它的替身播退场（push 往右滑走、back 往左退一点变暗、fade 淡掉、drop 往下沉）。
     *  替身插在原元素旁边（above = 盖在新内容上面，否则垫在下面），吃得到同样的样式；播完删掉 */
    /** 元素自己是透明底时，往上找第一层不透明的底色（替身脱离原位置后就透出底下的东西了） */
    function solidBg(el) {
      const clear = (c) => !c || c === "transparent" || /rgba\([^)]*,\s*0\)$/.test(c);
      if (!clear(getComputedStyle(el).backgroundColor)) return "";
      for (let p = el.parentElement; p; p = p.parentElement) { const c = getComputedStyle(p).backgroundColor; if (!clear(c)) return c; }
      return getComputedStyle(document.body).backgroundColor || "";
    }
    // top：垫在下面时要盖在替身上的那个元素（默认是 el 自己 —— 同一个元素换内容的情况；换成另一个元素时要传进来）
    function ghost(el, kind, above = true, top = el) {
      if (!on() || !el || !el.isConnected || !el.animate) return;
      const r = el.getBoundingClientRect(); if (!r.width || !r.height) return;
      const g = el.cloneNode(true);
      g.querySelectorAll("canvas, video, iframe").forEach((x) => x.remove());
      g.classList.remove("hidden", "mo-in-push", "mo-in-back", "mo-in-rise", "mo-in-pane", "mo-in-pane-back");
      // id 照留（按 id 写的样式才吃得到）：替身插在真身后面，getElementById / querySelector 拿到的总是真身
      g.classList.add("mo-ghost");   // 按类名批量切 hidden 的地方要跳过它（:not(.mo-ghost)）
      g.setAttribute("aria-hidden", "true"); g.inert = true;
      const gbg = solidBg(el); if (gbg) g.style.backgroundColor = gbg;   // 透明底的替身滑过新内容会叠字（设置窄屏往回收）
      Object.assign(g.style, { position: "fixed", left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px",
        margin: "0", pointerEvents: "none", zIndex: above ? "5" : "0", animation: "none", overflow: "hidden", boxSizing: "border-box" });
      const st = el.scrollTop; el.after(g); if (st) g.scrollTop = st;
      // 祖先带 transform 时 fixed 是相对它定位的：量一下偏了多少，拨回来
      const q = g.getBoundingClientRect();
      if (Math.abs(q.left - r.left) > .5 || Math.abs(q.top - r.top) > .5) { g.style.left = 2 * r.left - q.left + "px"; g.style.top = 2 * r.top - q.top + "px"; }
      // 原来是被滚动容器裁着的（整页里的长列表）：替身也只露容器里那一块，别盖到标题栏上
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (!/auto|scroll|hidden/.test(getComputedStyle(p).overflowY)) continue;
        const c = p.getBoundingClientRect();
        const t = Math.max(0, c.top - r.top), b = Math.max(0, r.bottom - c.bottom);
        if (t || b) g.style.clipPath = `inset(${t}px 0 ${b}px 0)`;
        break;
      }
      // 垫在下面：上面那个必须是定位元素才压得住替身（静态元素的 z-index 不起作用，fixed 的替身反倒画在它上面）
      // 引用计数保存原始行内样式：250ms 内连切两次时，后一次不能把前一次垫上去的临时底色当成「原样」写死
      let lift = null;
      if (!above && top) {
        lift = top._moLift || (top._moLift = { n: 0, pos: top.style.position, z: top.style.zIndex, bg: top.style.backgroundColor });
        lift.n++;
        { const b = solidBg(top); if (b) top.style.backgroundColor = b; }   // 透明底的新内容挡不住身后的替身（项目页换层同理）
        if (getComputedStyle(top).position === "static") top.style.position = "relative";
        if (!top.style.zIndex) top.style.zIndex = "1";
        if (top !== el) top.classList.add("mo-lift");    // 换成另一个元素时再垫一圈底色：新内容比旧的短 / 窄，露出来的旧替身也别透着叠字（样式见 .mo-lift）
      }
      const s = rtl() ? -1 : 1;
      const fr = { push: [{ transform: "none" }, { transform: `translateX(${100 * s}%)` }],
        back: [{ transform: "none", opacity: 1 }, { transform: `translateX(${-18 * s}%)`, opacity: .4 }],
        fade: [{ opacity: 1 }, { opacity: 0 }],
        drop: [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(16px)" }] }[kind];
      const dur = kind === "back" ? ms("snap") * .5 : k(170);
      const a = g.animate(fr, { duration: dur, easing: kind === "back" ? "cubic-bezier(.2,.8,.2,1)" : OUT, fill: "forwards" });
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        g.remove();
        if (lift && --lift.n <= 0) {
          delete top._moLift;
          top.style.position = lift.pos; top.style.zIndex = lift.z; top.style.backgroundColor = lift.bg;
          top.classList.remove("mo-lift");
        }
      };
      a.finished.then(fin, fin);
    }
    function unfrom(el) { el.style.removeProperty("--mo-from"); el.style.removeProperty("--mo-op"); }
    function cancel(el) { const l = el && el._moLeave; if (!l) return; clearTimeout(l.t); el.classList.remove(l.cls); unfrom(el); el._moLeave = null; }
    /** 浮层收起：先淡出（小浮层再缩一点），再移走；还在 OV 栈里的说明又被打开了，不删 */
    function outRemove(el, still) {
      if (!on() || !el.animate || !el.isConnected) return el.remove();
      el.style.pointerEvents = "none";
      const big = el._moFull;
      const a = el.animate(big ? [{ opacity: 1 }, { opacity: 0 }] : [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(.96)" }], { duration: k(big ? 150 : 120), easing: OUT, fill: "forwards" });
      const fin = () => { a.cancel(); el.style.pointerEvents = ""; if (!still()) el.remove(); };
      a.finished.then(fin, fin);
    }
    /** OV 登记的浮层统一入场：铺满屏的（带遮罩的弹层）遮罩淡入、里面的卡片浮上来；
     *  贴着锚点的小浮层（速览卡、型号面板、权限菜单）从锚点那一侧弹出来。.pop-menu 由样式自己管。
     *  放在微任务里量：调用方 OV.open 之后才摆位置，绘制之前还来得及 */
    function enterOv(el, anchor) {
      if (!on() || !el.animate || el.classList.contains("pop-menu")) return;
      const hold = el.animate([{ opacity: 0 }, { opacity: 0 }], { duration: 1000, fill: "both" });   // 量好之前先别露出来
      Promise.resolve().then(() => {
        hold.cancel();
        if (!el.isConnected) return;
        const r = el.getBoundingClientRect();
        const full = el._moFull = r.width >= innerWidth - 2 && r.height >= innerHeight - 2;
        if (full) {
          el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: k(180), easing: "ease-out" });
          const card = [...el.children].find((c) => { const q = c.getBoundingClientRect(); return q.width && q.height && (q.width < innerWidth - 2 || q.height < innerHeight - 2); });
          const ar = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
          const q = card && card.getBoundingClientRect();
          if (q && q.width >= innerWidth - 2 && q.bottom >= innerHeight - 2) {
            // 窄屏贴底铺满宽度的面板（型号面板在手机上）：像底部菜单一样从下面弹上来
            spring(card, "snap", (p) => ({ transform: `translateY(${lin(100, 0, p)}%)` }));
          }
          else if (card && ar && ar.width) {
            // 透明铺满、贴着按钮出现的面板（型号面板在宽屏）：卡片从按钮那一侧弹出来
            card.style.transformOrigin = `${Math.max(12, Math.min(q.width - 12, ar.left + ar.width / 2 - q.left))}px ${q.top >= ar.top + ar.height / 2 ? "0" : "100%"}`;
            spring(card, "pop", (p) => ({ opacity: Math.min(1, p * 2), transform: `scale(${lin(.9, 1, p)})` }));
          }
          else if (card) spring(card, "soft", (p) => ({ opacity: Math.min(1, p * 1.4), transform: `translateY(${lin(14, 0, p)}px) scale(${lin(.97, 1, p)})` }));
          else spring(el, "snap", (p) => ({ transform: `translateX(${lin(rtl() ? -100 : 100, 0, p)}%)` }));   // 窄屏铺满的弹层：像整页一样推进来
          return;
        }
        const ar = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
        el.style.transformOrigin = ar ? `${Math.max(12, Math.min(r.width - 12, ar.left + ar.width / 2 - r.left))}px ${r.top >= ar.top + ar.height / 2 ? "0" : "100%"}` : "50% 50%";
        spring(el, "pop", (p) => ({ opacity: Math.min(1, p * 2), transform: `scale(${lin(.9, 1, p)})` }));
      });
    }
    /** 面板收起：挂退场类，dur 后真正藏起来（加 hidden）；then 在藏起来之后做（清内容之类）。中途又打开要先 cancel */
    function hide(el, cls, dur = 170, then) {
      if (!el || el.classList.contains("hidden")) { if (then) then(); return; }
      leave(el, cls, dur, () => { el.classList.add("hidden"); if (then) then(); });
    }
    /** 窗格（文件 / 查看器 / git / 终端）的退场类：宽屏停靠在右边就淡出，窄屏铺满就往右滑出去 */
    const paneOut = () => (root.classList.contains("has-right") ? "mo-out-fade" : "mo-out-push");
    /** 一组元素逐项错开：前 max 个挂 .mo-st 并设 --i（样式里 animation-delay 按它算）；之后重新渲染出来的没有这个类，不会再播 */
    function stagger(els, max = 12) { let i = 0; for (const el of els) { if (i >= max) break; el.classList.add("mo-st"); el.style.setProperty("--i", i++); } }

    inject(); apply();
    if (reduce.addEventListener) reduce.addEventListener("change", apply);
    document.addEventListener("click", (e) => { const b = e.target.closest && e.target.closest("#seg-motion [data-mo]"); if (b) set(b.dataset.mo); });
    document.addEventListener("DOMContentLoaded", apply);
    return { paneOut, stopJs, ghost, on, ms, rtl, spring, play, leave, cancel, hide, outRemove, enterOv, stagger, apply, set };
  })();
  // 项目 / 定时任务的状态（模块在 openPage 前；这两个要在启动早期就可用）
  var PJ = { list: [], colors: [], ws: "", cur: null, detail: null, loaded: false, effLevels: [], openSeq: 0 };
  var SC = { data: null, cur: null, detail: null, flt: "all", rflt: "all", openSeq: 0 };
  const chatEl = $("chat"), inputEl = $("input"), sendEl = $("btn-send");
  // 点了一下输入框、或用户手势里它刚拿到焦点：请外壳确认主 WebView 有视图焦点、重建输入连接并弹键盘。
  // 视图焦点丢了、或输入法手里还是空连接时，只靠 focus() 只有边框变色，既没光标也没键盘（0.7.3 的新对话实测）。
  // click 还要管「DOM 焦点本来就在输入框、只是连接坏了」再点一次的情况；程序化自动聚焦（没有用户手势）不弹键盘。
  const ccFocusInput = () => { try { if (window.CCApp && CCApp.inputFocus) CCApp.inputFocus(); } catch {} };
  inputEl.addEventListener("click", ccFocusInput);
  inputEl.addEventListener("focus", () => {
    if (!window.navigator.userActivation || navigator.userActivation.isActive) ccFocusInput();
  });
  const interjectEl = $("btn-interject");
  const subEl = $("sub-title"), statEl = $("stat-chip"), modelEl = $("model-chip");
  const permEl = $("perm-chip"), drawerEl = $("drawer"), toastEl = $("toast");
  const popupEl = $("popup"), popupList = $("popup-list"), popupHead = $("popup-head");
  const ctxBar = $("ctxbar"), ctxFill = $("ctxfill"), ctxTxt = $("ctxtxt");
  const fileInput = $("file-input"), filesEl = $("files"), lightboxEl = $("lightbox");

  /// 待发队列条：忙碌时排队的消息显示在这里（在附件条上方，composer 内）
  // 待发队列照 Claude Desktop 的样子：排队的消息直接出现在对话末尾（标「排队中」），
  // 底下有「立即发送」—— 递进正在跑的这一轮；停止键只管停止，挂起的不会自动发
  const queueStrip = document.createElement("div");
  queueStrip.id = "queued";
  queueStrip.className = "hidden";

  const state = {
    model: "—",
    permissionMode: "",
    caps: null,
    sessions: [],
    serverStatus: null,
    settings: {},
    providers: [],
    ctxUsed: 0,
    ctxTotal: 0,        // 真实值从 /api/models 拿，不写死
    compactAt: 0,       // 自动压缩窗口；设了就把它当上下文条的满刻度
    popup: { mode: null, items: [], sel: 0, range: null },
    lastUserText: "",
    fileDir: null,
    // 文件浏览器
    fs: { path: null, entries: [], sel: null, roots: [], q: "", hidden: false, parent: null },
    attachments: [],
  };

  // ── 基础工具 ──────────────────────────────────────────────────────
  /** 外来的链接（组件主页、厂商取 Key 页）只认 http(s)：拼进 href 之前过一下，其余一律当没有（审查 中10） */
  const webUrl = (u) => (/^https?:\/\//i.test(String(u || "")) ? String(u) : "");
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // 只认最新一次请求：const ok = latest("fs"); const r = await api(…); if (!ok()) return;
  // 先发的慢、后发的快时，迟到的旧响应不许再改界面。dropReq("fs") 让在途的全部作废（关面板、切走时用）
  const LATEST = {};
  const latest = (k) => { const n = (LATEST[k] = (LATEST[k] || 0) + 1); return () => LATEST[k] === n; };
  const dropReq = (k) => { LATEST[k] = (LATEST[k] || 0) + 1; };

  let toastTimer = null;
  // 原生浏览器窗格永远浮在页面上面，提示条落在它底下就看不见了：挪到没被盖住的那一边居中（11-04 报告 三）
  function placeToast() {
    const s = toastEl.style;
    s.left = s.maxWidth = "";
    const r = window.CCLayout && CCLayout.paneRect && CCLayout.paneRect();
    if (!r) return;
    const [x, , w] = r, lf = x, rf = innerWidth - (x + w);
    if (Math.max(lf, rf) < 160) return;   // 两边都没地方（窄屏铺满）：保持原样
    const a = lf >= rf ? 0 : x + w, span = Math.max(lf, rf);
    s.left = a + span / 2 + "px";
    s.maxWidth = Math.max(140, Math.min(560, span - 24)) + "px";
  }
  function toast(msg, isErr) {
    MO.cancel(toastEl);
    placeToast();
    toastEl.textContent = msg;
    toastEl.className = isErr ? "err" : "";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => MO.hide(toastEl, "mo-out-fade", 150), isErr ? 4200 : 3200);
  }
  // 带一个按钮的提示条（撤销之类），多停几秒
  function toastAct(msg, label, fn) {
    MO.cancel(toastEl);
    placeToast();
    toastEl.textContent = msg + " ";
    const b = document.createElement("button");
    b.className = "toast-act"; b.textContent = label;
    b.onclick = () => { MO.hide(toastEl, "mo-out-fade", 150); fn(); };
    toastEl.appendChild(b);
    toastEl.className = "";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => MO.hide(toastEl, "mo-out-fade", 150), 7000);
  }
  // ── 保存到（A4）：外壳有 CCApp.saveAs 时，下载 / 导出一律走系统「保存到」面板 ──
  //  不要存储权限，也不会把文件落进用户打不开的私有目录。结果由外壳回调 __ccSaved
  const canSaveAs = () => !!(window.CCApp && window.CCApp.saveAs);
  const canShare = () => !!(state.serverStatus && state.serverStatus.product === "cccodroid");
  function saveAs(path, mime) { window.CCApp.saveAs(path, path.split("/").pop(), mime || ""); }
  window.__ccSaved = guardHook("__ccSaved", (ok, msg) => {
    if (ok) return toast(t("已保存：{name}", { name: msg }));
    if (msg === "cancel") return;
    toast(t("保存失败：{msg}", { msg: msg === "missing" ? t("文件不存在") : msg === "nopicker" ? t("系统里没有可用的文件面板") : msg === "forbidden" ? t("这个文件不能导出") : msg === "lost" ? t("选位置时应用被系统关掉了，找不回要保存的文件，再保存一次就好") : msg === "busy" ? t("上一个文件还没选好保存位置") : msg }), true);
  });
  // 页面里所有指向 /api/file 的下载链接（文件浏览器的 ⤓、查看器的「下载」）：WebView 自己不会处理下载
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a[download]");
    if (!a || !canSaveAs()) return;
    const u = new URL(a.href, location.href);
    const p = u.pathname === "/api/file" && u.searchParams.get("path");
    if (!p) return;
    e.preventDefault();
    saveAs(p);
  }, true);

  // 查看器 / 图片灯箱里的「分享」：文件本来就在本机，再存一份没意义，交给系统分享面板发到别的应用。
  // 不在 cccodroid 里（开发端、浏览器）时退回下载
  async function shareFile(p) {
    if (!canShare()) { location.href = fileUrl(p, true); return; }
    try {
      const j = await post("/api/app/share_file", { path: p });
      if (!j.ok) toast(j.message || t("分享失败"), true);
    } catch (e) { toast(t("分享失败") + "：" + e.message, true); }
  }
  const shareIco = () => `<svg class="ico-share" viewBox="0 0 24 24">${ICONS.share}</svg>`;

  function syncSubRow() {
    const row = $("sub-row"), ctx = $("sub-ctx");
    if (!row) return;
    row.classList.toggle("has-ctx", !!ctx && !ctx.classList.contains("hidden"));
    row.classList.toggle("is-alert", subEl.classList.contains("err") || subEl.classList.contains("warn"));
  }
  function setStatus(text, cls) { chatStatus = [text, cls || ""]; if (!curPage) { subEl.textContent = text + (cls === "ok" ? archSub() : ""); subEl.className = cls || ""; syncSubRow(); } }

  // ── 跨刷新要记住的东西 ────────────────────────────────────────────
  //  界面代码一变网关就会让前端自动 reload（uiTag 机制）。要是会话号只存在内存里，
  //  一刷新就悄悄开新会话了 —— 上下文全丢，而且毫无提示。必须落盘。
  const LS_SID = "ccapp.sessionId", LS_CTX = "ccapp.ctxUsed", LS_PROJ = "ccapp.projectId", LS_SPROJ = "ccapp.sessionProject";
  function saveUiState() {
    try {
      // 有会话号就记会话号与所属项目副本；未开聊前若已选定新对话的项目（工作区），记下该项目号，
      // 重启应用或 WebView 被系统回收后仍保住工作区绑定，不会退回通用工作目录。
      if (view.sessionId) {
        localStorage.setItem(LS_SID, view.sessionId);
        if (view.sessionProject) localStorage.setItem(LS_SPROJ, view.sessionProject);
        else localStorage.removeItem(LS_SPROJ);
        localStorage.removeItem(LS_PROJ);
      } else {
        localStorage.removeItem(LS_SID);
        localStorage.removeItem(LS_SPROJ);
        if (view.projectId) localStorage.setItem(LS_PROJ, view.projectId);
        else localStorage.removeItem(LS_PROJ);
      }
      localStorage.setItem(LS_CTX, String(state.ctxUsed || 0));
    } catch {}
  }
  function loadUiState() {
    try {
      state.ctxUsed = Number(localStorage.getItem(LS_CTX)) || 0;
      const sid = localStorage.getItem(LS_SID) || null;
      view.sessionProject = sid ? (localStorage.getItem(LS_SPROJ) || null) : null;
      view.projectId = sid ? null : (localStorage.getItem(LS_PROJ) || null);
      return sid;
    } catch { return null; }
  }
  // 自动跟到底：用户一往上滑就停，回到底部附近再恢复。
  // 以前只看"离底部 <160px"，生成中每来一条事件就把正在惯性滑动的画面拽回去，表现为"滑不动、只能一点点拖"
  // 生成中往上翻会抖（#34）：跟底判断原本攒到 rAF 里做，而吐字每帧都 scrollDown，手指刚往上拖的那一帧还按「贴底」拽回去。
  // 现在：手指按着就不跟；scroll 事件里当场比 scrollTop（不读排版），比我们上次滚到的位置靠上 = 用户往上翻了，立刻停跟
  // 只认手指（按着或刚松手的惯性里）：内容变矮时浏览器会把 scrollTop 夹小，那不是用户往上翻
  let stick = true, progTop = -1, touching = false, touchEndAt = 0;
  // 网关整轮重放（切会话 / 重连续不上）期间为真，到 sync 为止：那些是已经说过的话，正文直接整段显示，不再匀速吐一遍（#36）
  let busReplay = false;
  // 前台小断线的增量续传（resume 且积压不多、页面可见）：其余照重放规矩（不弹动效、不抢状态、权限卡攒到 sync），
  // 只有正文照常匀速吐字追上来，不再攒到 sync 一次砸出整坨
  let busCatchup = false;
  // 重放期间等着画的正文：到 sync 一次画完再定位，别先按半截布局滚、正文随后再撑高（#88）
  const REPLAY_FLUSH = new Set();
  // 这次打开应用后进过的会话：再切回来不重播入场动画
  const seenSessions = new Set();
  chatEl.addEventListener("touchstart", () => { touching = true; }, { passive: true });
  const touchOff = () => { touching = false; touchEndAt = Date.now(); };
  chatEl.addEventListener("touchend", touchOff, { passive: true });
  chatEl.addEventListener("touchcancel", touchOff, { passive: true });
  // 滚轮 / 触控板也算「手在动」：小步往上滚时，随后的 scroll 判断要按 4px 算，不然又被 40px 的宽限判回贴底（审查 #48 06-02）
  let wheelAt = 0, wheelUpAt = 0;
  chatEl.addEventListener("wheel", (e) => { wheelAt = Date.now(); if (e.deltaY < 0) { stick = false; wheelUpAt = wheelAt; } }, { passive: true });
  // 对话区只挂一个 scroll 监听，事件里不读排版，攒到下一帧统一处理：跟底判断、翻到顶加载更早的、↓ 圆钮
  const chatScrollHooks = [];
  let chatScrollRaf = 0;
  chatEl.addEventListener("scroll", () => {
    const byHand = touching || Date.now() - touchEndAt < 2000 || Date.now() - wheelAt < 500;
    if (byHand && progTop >= 0 && chatEl.scrollTop < progTop - 1) stick = false;
    if (chatScrollRaf) return;
    chatScrollRaf = requestAnimationFrame(() => {
      chatScrollRaf = 0;
      // 不是我们自己滚的；手指操作期间要真到底（4px）才恢复跟随，否则往上拖的前 40px 会被判回「贴底」又拽下去
      // 刚往上滚过滚轮（哪怕只 1–3px）：这是要离开底部，不许按「离底不到 4px」判回贴底（审查 #52 06-02）
      if (chatEl.scrollTop !== progTop) stick = Date.now() - wheelUpAt < 500 ? false : chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < (byHand ? 4 : 40);
      for (const f of chatScrollHooks) f();
    });
  }, { passive: true });
  // 本地图片回复说完才拿到尺寸、把内容撑高：贴着底的接着跟下去（审查 #48 06-03）。load 不冒泡，捕获阶段接
  chatEl.addEventListener("load", (e) => { if (e.target.tagName === "IMG") scrollDown(); }, true);
  // 整轮重放时一条事件滚一次会逐条强制排版（上千张卡就是上千次），合并到每帧一次（#69）
  let scrollRaf = 0;
  function scrollDown(force) {
    if (force) stick = true;
    else if (!stick || touching) return;
    if (busReplay) {
      if (!scrollRaf) scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        if (stick && !touching) { chatEl.scrollTop = chatEl.scrollHeight; progTop = chatEl.scrollTop; }
      });
      return;
    }
    if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
    chatEl.scrollTop = chatEl.scrollHeight;
    progTop = chatEl.scrollTop;
  }
  // 工具事件可能同帧到一批，不要每增一张卡就写 DOM、再量聊天区。
  // 显式发送、返回最新和重放的收尾仍走原来的 scrollDown。
  let toolFollowGen = -1;
  function queueToolFollow() {
    if (busReplay) return scrollDown();
    if (!stick || touching || view.next != null || document.hidden) return;
    const gen = view.gen;
    if (scrollRaf && toolFollowGen === gen) return;
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    toolFollowGen = gen;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (gen === view.gen && view.next == null && !document.hidden && !busReplay) scrollDown();
    });
  }
  function relTime(ms) {
    const d = Date.now() - ms;
    if (d < 60000) return t("刚刚");
    if (d < 3600000) return t("{n} 分钟前", { n: Math.floor(d / 60000) });
    if (d < 86400000) return t("{n} 小时前", { n: Math.floor(d / 3600000) });
    if (d < 2592000000) return t("{n} 天前", { n: Math.floor(d / 86400000) });
    return new Date(ms).toLocaleDateString();
  }
  function fmtSize(n) {
    if (!n) return "";
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
    if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
  }
  // api() 的兜底超时：网关半死（TCP 连得上、但不回包）时 fetch 会永远挂着（FIND-004/035）。
  // 默认给足长操作（LibreOffice 转换、组件安装之类）；要更快失败 / 知道会跑很久的调用自己传 { timeout }，0 = 不设上限。
  // 上传（/api/upload）和下载另走 fetch / 链接，不经过这里。
  const API_TIMEOUT = 10 * 60 * 1000;
  // 冷启动易并发的只读接口前端单飞复用：避免同一时刻多处同时发 GET /api/login/status 或 /api/models
  // 占满 WebView 的 6 条同源连接池，把历史会话与消息列表堵在队列里
  const API_INFLIGHT = new Map();
  const API_COALESCE = new Set(["/api/login/status", "/api/models"]);
  async function api(path, opts) {
    const method = String((opts && opts.method) || "GET").toUpperCase();
    if (method !== "GET") API_INFLIGHT.clear();
    const canCoalesce = API_COALESCE.has(path) && (!opts || (method === "GET" && !opts.body && !opts.signal && opts.timeout === undefined));
    if (canCoalesce && API_INFLIGHT.has(path)) return API_INFLIGHT.get(path);
    const run = apiOnce(path, opts);
    if (!canCoalesce) return run;
    API_INFLIGHT.set(path, run);
    return run.finally(() => { if (API_INFLIGHT.get(path) === run) API_INFLIGHT.delete(path); });
  }
  async function apiOnce(path, opts) {
    // X-CC-Lang：网关据此选提示语的语言（网关侧本地化见 claude-apk/i18n/HANDOFF.md）
    opts = Object.assign({}, opts);
    opts.headers = Object.assign({ "X-CC-Lang": I18N.lang }, opts.headers);
    const timeout = opts.timeout === undefined ? API_TIMEOUT : Math.max(0, Number(opts.timeout) || 0);
    delete opts.timeout;
    let timer = 0, ctl = null;
    if (timeout > 0 && !opts.signal) {
      ctl = new AbortController();
      opts.signal = ctl.signal;
      timer = setTimeout(() => ctl.abort(), timeout);
    }
    try {
      const r = await fetch(path, opts);
      if (!r.ok) {
        // 服务端带出来的 message 比光秃秃的 "HTTP 409" 有用得多
        // （比如切厂商时那句"这一轮还在生成中，等它跑完再切"）
        let msg = "HTTP " + r.status;
        let j = null;
        try { j = await r.json(); msg = j.message || j.error || msg; } catch {}
        const e = new Error(msg); e.status = r.status; e.body = j; throw e;
      }
      return await r.json();
    } catch (e) {
      // 自己掐断的才叫超时；服务端回的错误（带 status）原样抛
      if (ctl && ctl.signal.aborted && e && !e.status) {
        const err = new Error(t("请求超时：网关没有响应（{n} 秒）", { n: Math.round(timeout / 1000) }));
        err.timeout = true;
        throw err;
      }
      throw e;
    } finally { if (timer) clearTimeout(timer); }
  }
  // ── 界面定制的统一存储（0.4.20）：网关 home/ccapp-ui.json 为准（gw/uistore.mjs），本地 cc.ui 是镜像 ──
  //   uiGet(键, 旧的 localStorage 键)：新位置没有就读旧位置（cc.navPins 这类以前存在本地的），写只写新位置。
  //   启动时 uiSync() 拉一次网关的：和镜像不一样就以网关为准，再通知各处重画（cc:ui 事件）
  const UIS = { d: (() => { try { const j = JSON.parse(localStorage.getItem("cc.ui")); return j && typeof j === "object" ? j : {}; } catch { return {}; } })() };
  const uiKeyVer = new Map(), uiKeyTail = new Map();
  function uiGet(k, legacy) {
    if (UIS.d[k] !== undefined) return UIS.d[k];
    if (legacy) { try { const v = JSON.parse(localStorage.getItem(legacy)); if (v != null) return v; } catch {} }
    return undefined;
  }
  function uiSet(k, v, extra = {}) {
    const ver = (uiKeyVer.get(k) || 0) + 1;
    uiKeyVer.set(k, ver);
    if (v == null) delete UIS.d[k]; else UIS.d[k] = v;
    try { localStorage.setItem("cc.ui", JSON.stringify(UIS.d)); } catch {}
    // 同一键按操作顺序发送：旧请求晚到服务端也不能把新选择盖回去。
    const send = () => api("/api/ui", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ [k]: v == null ? null : v, ...extra }) });
    const prev = uiKeyTail.get(k), request = prev ? prev.catch(() => {}).then(send) : send();
    uiKeyTail.set(k, request);
    const settled = () => { if (uiKeyTail.get(k) === request) uiKeyTail.delete(k); };
    request.then((d) => {
      // Web 入口由服务端把操作合并到最新列表；只有本地没有更新操作时，才采用这份权威结果。
      if (!extra.webToolsOp || uiKeyVer.get(k) !== ver || !d || typeof d !== "object") return;
      if (Object.prototype.hasOwnProperty.call(d, k)) UIS.d[k] = d[k]; else delete UIS.d[k];
      try { localStorage.setItem("cc.ui", JSON.stringify(UIS.d)); } catch {}
      document.dispatchEvent(new CustomEvent("cc:ui", { detail: { key: k } }));
    }).catch(async (e) => {
      toast(t("保存失败：{msg}", { msg: (e.body && (e.body.message || e.body.error)) || e.message }), true);
      // 服务端拒绝后不能一直显示乐观镜像；但旧失败也不能回滚掉用户后来的新操作。
      if (uiKeyVer.get(k) !== ver) return;
      const authoritative = await api("/api/ui").catch(() => null);
      if (!authoritative || typeof authoritative !== "object" || uiKeyVer.get(k) !== ver) return;
      if (Object.prototype.hasOwnProperty.call(authoritative, k)) UIS.d[k] = authoritative[k]; else delete UIS.d[k];
      try { localStorage.setItem("cc.ui", JSON.stringify(UIS.d)); } catch {}
      document.dispatchEvent(new CustomEvent("cc:ui", { detail: { key: k } }));
    });
    request.then(settled, settled);
    // 网关没存上：这里先显示的新样子只是本地镜像，重开会被网关的旧值盖回去，要说一声（#133）
    document.dispatchEvent(new CustomEvent("cc:ui", { detail: { key: k } }));
    return request;
  }
  // ── 外链图片点一下才加载（0.5.12）：md 里写的 http(s) 图一渲染就会去请求对方服务器，对方能看到 IP 和读的时间。
  //   默认先画成一个按钮，点了才加载；点过的地址本次记住。设置里关掉（extImg = "auto"）就照旧直接加载。
  //   本机地址、相对路径、data:/blob: 不拦
  const EXT_OK = new Set();
  function extImg(u) {
    if (!/^https?:/i.test(u) || EXT_OK.has(u) || uiGet("extImg") === "auto") return null;
    // 本机地址不一律放行（0.6.9 审计 196-前端注入.7）：同源的 /api/* 会带着 Cookie 被图片标签自动 GET，
    // 像 /api/cli?cmd=doctor、/api/components?refresh=1 这类有副作用的接口，不点也会被触发。
    // 只有明确只读的文件接口和页面自己的静态资源免点；其余（含别的端口的 127.*、localhost）都走「点一下加载」
    let url = null, host = "";
    try { url = new URL(u); host = url.hostname; } catch { host = u.slice(0, 40); }
    if (url && url.origin === location.origin && /^\/(?:api\/file(?:\/|$)|vendor\/|fonts\/)/.test(url.pathname)) return null;
    return { ext: 1, src: u, host, label: t("外链图片 · {host} · 点一下加载", { host }), ok: () => EXT_OK.add(u) };
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest?.(".md-img-ext"); if (!b) return;
    e.preventDefault(); e.stopPropagation();
    EXT_OK.add(b.dataset.src);
    const i = document.createElement("img");
    i.className = "md-img"; i.src = b.dataset.src; i.alt = b.dataset.alt || ""; i.decoding = "async"; i.referrerPolicy = "no-referrer";
    b.replaceWith(i);
  }, true);
  async function uiSync() {
    const snap = new Map(uiKeyVer);
    const d = await api("/api/ui").catch(() => null); if (!d || typeof d !== "object") return;
    for (const k of ["__proto__", "constructor", "prototype"]) if (Object.prototype.hasOwnProperty.call(d, k)) delete d[k];   // Object.assign 遇到它会改原型（11-03 审查 I-5）
    // 网关还没有、本地有（升级上来的第一次）：把本地的推上去，别被空的盖掉。
    // webTools 不能再走无基线的整表 POST：逐项迁移，任何一项被拒后只采用服务端权威值。
    const migrateTools = d.webTools === undefined && Array.isArray(UIS.d.webTools) ? [...UIS.d.webTools] : null;
    const up = {}; for (const k of Object.keys(UIS.d)) if (d[k] === undefined && k !== "webTools") up[k] = UIS.d[k];
    if (Object.keys(up).length) api("/api/ui", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(up) }).catch(() => {});
    if (migrateTools) {
      const version = snap.get("webTools");
      let accepted = [], complete = true, stale = false;
      for (const item of migrateTools) {
        if (uiKeyVer.get("webTools") !== version) { stale = true; break; }
        try {
          const r = await api("/api/ui", { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ webTools: [...accepted, item], webToolsOp: { op: "add", id: item && item.id, item } }) });
          accepted = r && Array.isArray(r.webTools) ? r.webTools : [...accepted, item];
        } catch { complete = false; break; }
      }
      if (!stale) {
        if (complete) d.webTools = accepted;
        else {
          const fresh = await api("/api/ui").catch(() => null);
          if (fresh && Object.prototype.hasOwnProperty.call(fresh, "webTools")) d.webTools = fresh.webTools;
        }
      }
    }
    const next = Object.assign({}, d, up);
    // 在途期间被用户 uiSet 改过的键保留最新本地值，不被旧快照覆写（P2-26）
    for (const [k, v] of uiKeyVer) {
      if (snap.get(k) !== v) {
        if (Object.prototype.hasOwnProperty.call(UIS.d, k)) next[k] = UIS.d[k];
        else delete next[k];
      }
    }
    const changed = Object.keys(Object.assign({}, next, UIS.d)).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(UIS.d[k]));
    if (!changed.length) return;
    UIS.d = next;
    try { localStorage.setItem("cc.ui", JSON.stringify(UIS.d)); } catch {}
    for (const k of changed) document.dispatchEvent(new CustomEvent("cc:ui", { detail: { key: k } }));
  }
  const fileUrl = (p, dl) =>
    "/api/file?path=" + encodeURIComponent(p) + (dl ? "&download=1" : "");

  // ── Markdown 渲染 ─────────────────────────────────────────────────
  // 本机绝对路径：回复里出现就变成可点的链接，点了在应用内查看器打开（目录则开文件面板）。
  // 只认这几个根，免得把 "/api/file" 这类接口名、"1/2" 这类分数当成路径。可带 ":行号" 尾巴（file.js:12）。
  // 路径可用字符：中文、emoji 及其连接符 / 皮肤色（0.6.9 审计 195-C.1）
  // 用 IIFE 自带字符集：pathnote.test.mjs 从这一行切到 inlineMd 末尾单独跑，不能引用上面的变量
  const PATH_RE = (() => {
    const C = "\\w.\\-+@%~=#?&" + String.fromCharCode(0x4e00) + "-" + String.fromCharCode(0x9fff)
      + String.fromCodePoint(0x1f300) + "-" + String.fromCodePoint(0x1faff)
      + String.fromCodePoint(0x200d) + String.fromCodePoint(0xfe0f)
      + String.fromCodePoint(0x1f3fb) + "-" + String.fromCodePoint(0x1f3ff);
    return new RegExp("(^|[\\s(（:：,，、;'\"`“])((?:\\/storage|\\/sdcard|\\/data|\\/mnt)(?:\\/[" + C + "]+)+\\/?)(:\\d+(?::\\d+)?)?", "gu");
  })();
  const PCH = "\\w.\\-+@%~=#?&" + String.fromCharCode(0x4e00) + "-" + String.fromCharCode(0x9fff)
    + String.fromCodePoint(0x1f300) + "-" + String.fromCodePoint(0x1faff)
    + String.fromCodePoint(0x200d) + String.fromCodePoint(0xfe0f)
    + String.fromCodePoint(0x1f3fb) + "-" + String.fromCodePoint(0x1f3ff);
  const PCHS = PCH + " ";
  // 带空格的路径（0.6.9 审计 195-C.1）：只认「以扩展名结尾」的最后一段，并且跨空格时只允许路径常用字符，
  // 免得把空格后面的正文一起吞进来；比它更宽松的 PATH_RE 放在后面跑
  const PATH_SPACE_RE = new RegExp("(^|[\\s(（:：,，、;'\"`“])((?:\\/storage|\\/sdcard|\\/data|\\/mnt)(?:\\/[" + PCHS + "]+)*\\/[" + PCHS + "]+?\\.[A-Za-z0-9]{1,8})(:\\d+(?::\\d+)?)?(?=$|[\\s)）:：,，、;*”。！？!?&]|\\.(?:\\s|$))", "gu");
  // 本会话写过 / 改过的文件（Write、Edit…）：回复里只写了文件名或相对路径时也能点。模型常偷懒不写全路径，
  // 网关会提醒它（gw/pathnote.mjs），这里兜底。键是文件名和各级尾部路径；同名不同路径的记 null，不猜
  const WROTE = new Map();
  function noteWrote(name, input) {
    const p = input && (input.file_path || input.notebook_path);
    // 路径是模型给的：带引号、尖括号这类的不登记（正常文件名不会有，登记了还要进 data-path 属性）
    if (!/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name) || typeof p !== "string" || !/^\//.test(p) || /["'<>&`\u0000-\u001f]/.test(p)) return;
    const parts = p.split("/").filter(Boolean);
    for (let i = parts.length - 1; i >= Math.max(1, parts.length - 4); i--) {
      const k = parts.slice(i).join("/");
      WROTE.set(k, WROTE.has(k) && WROTE.get(k) !== p ? null : p);
    }
  }
  // 取出来就是转义过的：两个调用处都直接拼进 data-path 属性
  const wroteOf = (s) => { const w = WROTE.size && !mdImg && WROTE.get(String(s).replace(/^\.\//, "")); return w ? esc(w) : null; };
  const WROTE_RE = /(^|[\s(（:：,，、;*“])((?:\.\/)?[\w.\-\u4e00-\u9fff]+(?:\/[\w.\-\u4e00-\u9fff]+)*\.[A-Za-z0-9]{1,8})(?=$|[\s)）:：,，、;*”。！？!?&]|\.(?:\s|$))/g;
  // file:// 网址 → 本机路径：模型常把路径包成 [路径](file:///…)，原样显示点不开。传进来的是转义过的文本；
  // %xx 先解码，解出引号、尖括号、控制字符的不认（要进 data-path 属性），返回转义好的路径或 null
  const fileUrlPath = (u) => {
    if (!u || String(u).includes("\u0000")) return null;
    let p = u.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    try { p = decodeURIComponent(p); } catch { return null; }
    return /^\/[^/]/.test(p) && !/["'<>&`\u0000-\u001f]/.test(p) ? esc(p.replace(/:\d+(?::\d+)?$/, "")) : null;
  };
  // 带行号的（a.js:42、[a.js](/x/a.js#L42-L50)）记进 data-line：点开查看器滚到那一行
  const pathLink = (p, line, label) => {
    let ln = (/^:(\d+)/.exec(line || "") || [])[1] || "";
    const rawP = p, h = /#L(\d+)(?:-L?\d+)?$/.exec(p);
    if (h) { p = p.slice(0, h.index); ln = ln || h[1]; }
    return `<a class="fpath" data-path="${p}" href="#" title="${t("在查看器中打开")}"${ln ? ` data-line="${ln}"` : ""}>${label || rawP + (line || "")}</a>`;
  };
  // 行内公式：$…$、\(…\)、行内的 $$…$$。先于转义从原文里抠出来（换成 \u0001N\u0001），代码片段里的不认。
  // $ 的规矩照 pandoc：开头 $ 后面不能是空格；收尾 $ 前面不能是空格、后面不能紧跟数字或字母，
  // 中间不许再有 $。这样 $5 到 $10、$PATH:$HOME、$HOME 这类都不会被当成公式。
  function holdMath(s, keep) {
    const put = (tex, raw) => "\u0001" + (keep.push({ tex, raw }) - 1) + "\u0001";
    return s.split(/(`[^`\n]+`)/).map((seg, i) => {
      if (i % 2) return seg;
      seg = seg.replace(/\$\$([^$\n]+?)\$\$/g, (raw, tex) => put(tex, raw))
        .replace(/\\\((.+?)\\\)/g, (raw, tex) => put(tex, raw));
      let out = "", i0 = 0;
      for (let a = seg.indexOf("$"); a >= 0; ) {
        const b = seg.indexOf("$", a + 1);
        if (b < 0) break;
        const okA = seg[a - 1] !== "\\" && !/\s/.test(seg[a + 1] || " ");
        const okB = !/\s/.test(seg[b - 1]) && !/[\w$]/.test(seg[b + 1] || "");
        if (okA && okB && b > a + 1) {
          out += seg.slice(i0, a) + put(seg.slice(a + 1, b), seg.slice(a, b + 1));
          i0 = b + 1; a = seg.indexOf("$", i0);
        } else a = b;                                   // 这个 $ 不成对，从下一个 $ 重新当开头
      }
      return (out + seg.slice(i0)).replace(/\\\$/g, "$");   // \$ 是转义，显示成 $
    }).join("");
  }
  // 图片地址只认 http(s)、本页相对路径和图片类型的 data:（0.6.9 审计 196-前端注入.10）：
  // data:text/html、javascript: 这类将来若被别处拿去当活动内容就是现成的注入面，这里先卡死
  const SAFE_IMG_DATA = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,[a-z0-9+/=\s]+$/i;
  function safeImgSrc(s) {
    s = String(s || "");
    const sch = (s.match(/^([a-z][a-z0-9+.-]*):/i) || [])[1];
    if (!sch) return s.startsWith("//") ? "" : s;                 // 相对路径（协议相对 //host 会带 Cookie，不认）
    const k = sch.toLowerCase();
    return k === "http" || k === "https" || k === "blob" || (k === "data" && SAFE_IMG_DATA.test(s)) ? s : "";
  }
  function inlineMd(s) {
    const maths = [];
    s = String(s).replace(/[\u0000\u0001]/g, "");   // 占位符用的控制字符：原文里自带的先去掉，免得和占位符撞上、把别的片段顶进来（审查 v0.5.5 W-L4）
    s = holdMath(s, maths);
    // 代码片段先换成占位符（片段里整段是路径的照样能点），再统一处理链接、加粗：
    // 这样 **`代码`** 这种跨着片段的加粗也能配上对，片段里的 * 也不会被当成强调
    const keep = [];
    const hold = (h) => "\u0000" + (keep.push(h) - 1) + "\u0000";
    // 属性值里绝不展开 <span class="math">（双引号/尖括号会破坏 DOM 属性），仅还原为转义后的源码文本
    const mathPlain = (x) => String(x).replace(/\u0001(\d+)\u0001/g, (_, n) => esc(maths[n].raw));
    const mathRaw = (x) => String(x).replace(/\u0001(\d+)\u0001/g, (_, n) => maths[n].raw);
    const mathSpan = (m) => `<span class="math" data-tex="${esc(m.tex)}">${esc(m.raw)}</span>`;
    let out = esc(s)
      // 代码片段先于图片/链接占位：避免行内代码里的 `![alt](x.png)` 被当成真实图片，也避免 \u0000 占位符落进属性里破坏边界
      .replace(/`([^`\n]+)`/g, (_, c) => {
        const m = c.match(/^((?:\/storage|\/sdcard|\/data|\/mnt)(?:\/[^\n]*?))(:\d+(?::\d+)?)?$/);
        const w = !m && wroteOf(c);
        return hold(m ? `<code>${pathLink(m[1], m[2], c)}</code>` : w ? `<code>${pathLink(w, "", c)}</code>` : `<code>${c}</code>`);
      })
      // 图片：只有调用方给了解析函数（查看器预览按文件所在目录解析相对路径）才渲染；聊天里不认
      .replace(/!\[([^\]]*)\]\(([^)\s\u0000]+)\)/g, (all, alt, u) =>
        { if (!mdImg) return all;
          const r = mdImg(mathRaw(u).replace(/&amp;/g, "&"));
          if (typeof r === "object") return hold(`<button type="button" class="md-img-ext" data-src="${esc(r.src)}" data-alt="${mathPlain(alt).replace(/\u0000/g, "")}">${esc(r.label)}</button>`);
          const src = safeImgSrc(r);
          return src ? hold(`<img class="md-img" src="${esc(src)}" alt="${mathPlain(alt).replace(/\u0000/g, "")}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`) : all; })
      // 链接里的路径按完整括号配平来取（0.6.9 审计 195-C.1），%xx 解码后进 data-path；禁止 \u0000 进 URL 破坏 href/data-path 属性边界
      // 带空格/括号的路径用 Markdown 的尖括号写法：[说明](</sdcard/My Files/a.pdf>)
      .replace(/\[([^\]]+)\]\(&lt;(\/[^\n\u0000]*?)&gt;\)/g, (all, l, u) => { const p = fileUrlPath(mathPlain(u)); return p ? hold(pathLink(p, "", l)) : all; })
      .replace(/\[([^\]]+)\]\((\/(?:[^()\s\u0000]|\([^()\s\u0000]*\))+)\)/g, (all, l, u) => { const p = fileUrlPath(mathPlain(u)); return p ? hold(pathLink(p, "", l)) : all; })
      .replace(/\[([^\]]+)\]\(file:\/\/(\/(?:[^()\s\u0000]|\([^()\s\u0000]*\))+)\)/g, (all, l, u) => { const p = fileUrlPath(mathPlain(u)); return p ? hold(pathLink(p, "", l)) : all; })
      .replace(/\[([^\]]+)\]\((https?:\/\/(?:[^()\s\u0000]|\([^()\s\u0000]*\))+)\)/g, (_, l, u) => hold(`<a class="weblink" href="${mathPlain(u)}" target="_blank" rel="noopener">${l}</a>`))
      // 裸网址也能点（本机开发服务 http://127.0.0.1:端口 最常见）；句末标点不算
      .replace(/https?:\/\/[^\s<>"'`）)】」，。；、\u0000]+/g, (u) => {
        // 结尾的 * 也不算：**http://…** 这种加粗包着的网址，不然 ** 会进链接、点开 404
        const tail = (u.match(/[.,;:!?*]+$/) || [""])[0];
        const h = mathPlain(u.slice(0, u.length - tail.length));
        return hold(`<a class="weblink" href="${h}" target="_blank" rel="noopener">${h}</a>`) + tail;
      })
      // 裸 file:///… 也认；句末标点、加粗的 * 不算（! ? 留着，文件名里可能有）；:行号 照 PATH_RE 显示在链接里
      .replace(/(^|[\s(（:：,，、;'"`“*])file:\/\/(\/[^\s<>"'`）)】」，。；、\u0000]+)/g, (all, pre, u) => {
        const tail = (u.match(/[.,;:*]+$/) || [""])[0], body = u.slice(0, u.length - tail.length);
        const p = fileUrlPath(mathPlain(body));
        return p ? pre + hold(pathLink(p, (body.match(/:\d+(?::\d+)?$/) || [""])[0])) + tail : all;
      })
      .replace(PATH_SPACE_RE, (_, pre, p, line) => {
        const tail = line ? "" : (p.match(/[.]+$/) || [""])[0];
        return pre + hold(pathLink(p.slice(0, p.length - tail.length), line)) + tail;
      })
      .replace(PATH_RE, (_, pre, p, line) => {
        const tail = line ? "" : (p.match(/[.]+$/) || [""])[0];     // 句末的点不算路径
        return pre + hold(pathLink(p.slice(0, p.length - tail.length), line)) + tail;
      })
      .replace(WROTE_RE, (all, pre, p) => { const w = wroteOf(p); return w ? pre + hold(pathLink(w, "", p)) : all; })
      .replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>")
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>")
      .replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
    for (let pass = 0; pass < 3 && out.includes("\u0000"); pass++) {
      out = out.replace(/\u0000(\d+)\u0000/g, (_, n) => keep[n]);
    }
    return out.replace(/\u0001(\d+)\u0001/g, (_, n) => mathSpan(maths[n]));
  }

  /** 支持标题/列表/表格/代码块/引用/分隔线；img(url) → 图片地址，给了才渲染 ![](…) */
  let mdImg = null;
  function renderMd(text, img) {
    const prev = mdImg; mdImg = img || null;
    try { return renderMdLines(text); } finally { mdImg = prev; }
  }
  // 代码块：```后面写了语言就在顶上标出来，并留 data-lang 给 enhanceMd 上高亮。没写完的块（流式中）也同样排版，免得收尾时跳一下
  // 两行起左边带一列行号（讨论 #170）：放在 code 外面，复制键取 code 的文字、高亮只改 code，都碰不到它
  const codeBlock = (lang, buf) =>
    `<div class="code-wrap${lang ? " has-lang" : ""}">${lang ? `<div class="code-lang">${esc(lang)}</div>` : ""}`
    + `<pre${buf.length > 1 ? ` class="ln"><span class="code-ln" aria-hidden="true">${buf.map((_, i) => i + 1).join("\n")}</span` : ""}>`
    + `<code${lang ? ` data-lang="${esc(lang.toLowerCase())}"` : ""}>${esc(buf.join("\n"))}</code></pre><button class="copy-btn">${t("复制")}</button></div>`;
  const mathBlock = (tex, raw) => `<div class="math math-d" data-tex="${esc(tex)}">${esc(raw)}</div>`;
  function renderMdLines(text) {
    const run = (src, depth) => {
      const lines = String(src).split("\n");
      let out = "", inCode = false, codeBuf = [], codeLang = "", inTable = false, tblRows = [];
      let inMath = false, mathBuf = [], bqBuf = [];

      let lists = [], listGap = false;
      const closeList = () => { while (lists.length) out += `</li></${lists.pop().type}>`; listGap = false; };
      const indentOf = (s) => /^[ \t]*/.exec(s)[0].replace(/\t/g, "    ").length;
      const listItem = (type, indent, startNum, li) => {
        listGap = false;
        while (lists.length && indent < lists[lists.length - 1].indent - 1) out += `</li></${lists.pop().type}>`;
        const top = lists[lists.length - 1];
        if (top && indent < top.indent + 2) {
          if (top.type === type) { out += "</li>" + li; return; }
          out += `</li></${lists.pop().type}>`;
        }
        out += (type === "ol" && startNum > 1 ? `<ol start="${startNum}">` : `<${type}>`) + li;
        lists.push({ type, indent });
      };
      const flushTable = () => {
        if (!inTable) return;
        inTable = false;
        if (!tblRows.length) return;
        const cells = (r) => r.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        let html = '<div class="tbl-wrap"><table>';
        tblRows.forEach((row, i) => {
          if (i === 1 && /^[\s:|-]+$/.test(row)) return;   // 分隔行（先判 i === 1 且无重叠量词，避免长空格行 O(N²) 回溯）
          const tag = i === 0 ? "th" : "td";
          html += "<tr>" + cells(row).map((c) => `<${tag}>${inlineMd(c)}</${tag}>`).join("") + "</tr>";
        });
        out += html + "</table></div>";
        tblRows = [];
      };
      const flushBq = () => {
        if (!bqBuf.length) return;
        const buf = bqBuf; bqBuf = [];
        const body = depth < 8
          ? run(buf.join("\n"), depth + 1)
          : buf.map((l) => (l.trim() ? `<p>${inlineMd(l)}</p>` : "")).join("");
        out += `<blockquote>${body}</blockquote>`;
      };

      for (const raw of lines) {
        const fence = (inCode ? /^\s*```\s*$/ : /^\s*```\s*([^\s`]*)(?:\s+.*)?$/).exec(raw);
        if (fence && !inMath) {
          if (inCode) {
            out += codeBlock(codeLang, codeBuf);
            codeBuf = []; inCode = false;
          } else { flushBq(); closeList(); flushTable(); inCode = true; codeLang = fence[1]; }
          continue;
        }
        if (inCode) { codeBuf.push(raw); continue; }

        // 公式块：独占一行的 $$…$$ / \[…\]，或者 $$ / \[ 开头、$$ / \] 收尾的多行
        if (inMath) {
          if (/^\s*(\$\$|\\\])\s*$/.test(raw)) { out += mathBlock(mathBuf.join("\n"), "$$" + mathBuf.join("\n") + "$$"); mathBuf = []; inMath = false; }
          else mathBuf.push(raw);
          continue;
        }
        const m1 = raw.match(/^\s*\$\$(.+?)\$\$\s*$/) || raw.match(/^\s*\\\[(.+?)\\\]\s*$/);
        if (m1) { flushBq(); closeList(); flushTable(); out += mathBlock(m1[1], raw.trim()); continue; }
        if (/^\s*(\$\$|\\\[)\s*$/.test(raw)) { flushBq(); closeList(); flushTable(); inMath = true; continue; }

        if (/^\s*\|.*\|\s*$/.test(raw)) { flushBq(); closeList(); inTable = true; tblRows.push(raw.trim()); continue; }
        flushTable();

        const bq = raw.match(/^>\s?(.*)$/);
        if (bq) { closeList(); bqBuf.push(bq[1]); continue; }
        flushBq();

        const h = raw.match(/^(#{1,4})\s+(.*)$/);
        if (h) { closeList(); const lv = Math.min(h[1].length + 1, 4); out += `<h${lv}>${inlineMd(h[2])}</h${lv}>`; continue; }

        if (/^\s*([-*_])\s*\1\s*\1[\s-*_]*$/.test(raw)) { closeList(); out += "<hr>"; continue; }

        const ul = raw.match(/^\s*[-*+]\s+(.*)$/);
        if (ul) {
          const task = ul[1].match(/^\[([ xX])\]\s+(.*)$/);      // 任务清单 - [ ] / - [x]
          listItem("ul", indentOf(raw), 0, task
            ? `<li class="task"><input type="checkbox" disabled${task[1] === " " ? "" : " checked"}>${inlineMd(task[2])}`
            : `<li>${inlineMd(ul[1])}`);
          continue;
        }
        const ol = raw.match(/^\s*(\d+)[.)]\s+(.*)$/);
        if (ol) { listItem("ol", indentOf(raw), Number(ol[1]), `<li>${inlineMd(ol[2])}`); continue; }

        if (!raw.trim()) { if (lists.length) listGap = true; continue; }
        // 列表项下面缩进的续行：仍属于这一项（空行隔开的另起一段）
        if (lists.length && indentOf(raw) >= 2) { out += (listGap ? "<p>" : "<br>") + inlineMd(raw.trim()) + (listGap ? "</p>" : ""); listGap = false; continue; }
        closeList();
        out += `<p>${inlineMd(raw)}</p>`;
      }
      if (inCode && codeBuf.length) out += codeBlock(codeLang, codeBuf);
      if (inMath && mathBuf.length) out += `<p>${esc("$$ " + mathBuf.join(" "))}</p>`;   // 流式中还没收尾的公式块，先按原文显示
      flushBq(); flushTable(); closeList();
      return out;
    };
    return run(text, 0);
  }

  // ── 本地图片内联（「拿出去」那条线）───────────────────────────────
  //  文本里出现的本机图片路径自动变成可点开的大图。
  //  前缀守卫：前面不能是 \w : / . - ，这样 URL 里的 /photo.png 不会被误认。
  const IMG_PATH_RE =
    /(^|[^\w:/.\-])((?:\/[\w.\-\u4e00-\u9fa5]+)+\.(?:png|jpe?g|gif|webp|bmp|avif|svg))/gi;
  const SKIP_TAGS = new Set(["CODE", "PRE", "A", "BUTTON", "IMG", "SUMMARY", "TEXTAREA"]);

  function makeInlineImg(path) {
    const wrap = document.createElement("span");
    wrap.className = "inline-img";
    const img = document.createElement("img");
    img.src = fileUrl(path);
    img.alt = path;
    img.loading = "lazy";
    img.decoding = "async";
    img.addEventListener("click", () => openLightbox(path));
    img.addEventListener("error", () => {
      const a = document.createElement("a");
      a.href = "#"; a.className = "missing-img"; a.textContent = path;
      // 命令输出里的路径常常是别的机器上的（SSH 连着的服务器、容器里），本机根本没有：说清楚，别像是应用坏了（群友 11-05）
      a.addEventListener("click", (e) => { e.preventDefault(); toast(t("本机读不到 {path}：可能在远程机器上，或者已经被删掉", { path }), true); });
      wrap.replaceWith(a);
    });
    wrap.appendChild(img);
    return wrap;
  }

  function embedLocalImages(root) {
    if (!root || !root.querySelectorAll) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!n.nodeValue || n.nodeValue.indexOf("/") < 0) return NodeFilter.FILTER_REJECT;
        for (let p = n.parentNode; p && p !== root; p = p.parentNode) {
          if (SKIP_TAGS.has(p.nodeName)) return NodeFilter.FILTER_REJECT;
          // 行号代码表 / 行内 diff 是 div+span 拼的源码：里面的 "/assets/x.png" 是字面量，不能换成图
          if (p.classList && (p.classList.contains("code-tbl") || p.classList.contains("tdiff"))) return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const targets = [];
    let n; while ((n = walker.nextNode())) targets.push(n);

    for (const node of targets) {
      const text = node.nodeValue;
      IMG_PATH_RE.lastIndex = 0;
      const hits = [];
      let m;
      while ((m = IMG_PATH_RE.exec(text))) {
        const path = m[2];
        const pathAt = m.index + m[1].length;
        // URL 查询串里的路径（…?path=/x.png）不是本机文件，跳过
        const before = text.slice(Math.max(0, pathAt - 60), pathAt);
        const tok = before.slice(Math.max(
          before.lastIndexOf(" "), before.lastIndexOf("\n"), before.lastIndexOf("\t")) + 1);
        if (tok.includes("://")) continue;
        hits.push({ pathAt, path });
      }
      if (!hits.length) continue;

      const frag = document.createDocumentFragment();
      let last = 0;
      for (const h of hits) {
        if (h.pathAt > last) frag.appendChild(document.createTextNode(text.slice(last, h.pathAt)));
        frag.appendChild(makeInlineImg(h.path));
        last = h.pathAt + h.path.length;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    }
  }

  /** 渲染 + 内联图片，一步到位 */
  function setHtml(el, html) {
    el.innerHTML = html;
    embedLocalImages(el);
    enhanceMd(el);
    return el;
  }

  // ── 代码高亮 / 公式：库按需加载，页面里真出现了才去拉 ─────────────────
  const loadOnce = {};
  function loadScript(src, css) {
    return loadOnce[src] || (loadOnce[src] = new Promise((ok, bad) => {
      if (css) { const l = document.createElement("link"); l.rel = "stylesheet"; l.href = css; document.head.appendChild(l); }
      const s = document.createElement("script");
      s.src = src; s.onload = ok; s.onerror = () => { delete loadOnce[src]; bad(new Error("load " + src)); };
      document.head.appendChild(s);
    }));
  }
  // 限频不能限制一次高亮造出的 token DOM；长块保留可复制的原文，别让着色阻塞输入。
  function codeHighlightable(text, streaming) {
    if (text.length > (streaming ? 2000 : 12000)) return false;
    let lines = 1, at = -1;
    while ((at = text.indexOf("\n", at + 1)) >= 0) if (++lines > (streaming ? 40 : 160)) return false;
    return true;
  }
  function enhanceMd(el, streaming = false) {
    if (!el || !el.querySelector) return;
    if (el.querySelector("code[data-lang]:not(.hl)")) {
      const codes = [...el.querySelectorAll("code[data-lang]:not(.hl)")].filter((c) => {
        if (codeHighlightable(c.textContent, streaming)) return true;
        c.classList.add("hl"); return false;
      });
      if (codes.length) loadScript("/vendor/hljs/highlight.min.js").then(() => {
        // 只处理这次画出的节点，别让旧流式回调按小预算标掉最终正文。
        for (const c of codes) {
          if (!el.contains(c) || c.classList.contains("hl")) continue;
          c.classList.add("hl");
          const text = c.textContent, lang = window.hljs.getLanguage(c.dataset.lang) ? c.dataset.lang : null;
          if (!lang || !codeHighlightable(text, streaming)) continue;   // 等库回来时尾块可能已经长大，再核一次预算
          try { c.innerHTML = window.hljs.highlight(text, { language: lang, ignoreIllegals: true }).value; } catch {}
        }
      }).catch(() => {});
    }
    if (el.querySelector(".math:not(.k)")) {
      loadScript("/vendor/katex/katex.min.js", "/vendor/katex/katex.min.css").then(() => {
        for (const m of el.querySelectorAll(".math:not(.k)")) {
          m.classList.add("k");
          try { window.katex.render(m.dataset.tex, m, { displayMode: m.classList.contains("math-d"), throwOnError: false, output: "html" }); } catch {}
        }
      }).catch(() => {});
    }
  }

  // ── 图片查看器 ────────────────────────────────────────────────────
  function openLightbox(path) {
    $("lightbox-img").src = fileUrl(path);
    $("lightbox-cap").textContent = path.split("/").pop();
    lightboxEl.dataset.path = path;
    $("lightbox-dl").innerHTML = shareIco() + esc(t("分享"));
    MO.cancel(lightboxEl); lightboxEl.classList.remove("hidden");
  }
  function closeLightbox() {
    if (lightboxEl.classList.contains("hidden")) return;
    MO.hide(lightboxEl, "mo-out-fade", 170, () => {
      if (lightboxEl.classList.contains("hidden")) {
        $("lightbox-img").removeAttribute("src");
        lightboxEl.dataset.path = "";
      }
    });
  }
  lightboxEl.addEventListener("click", (e) => {
    if (e.target === lightboxEl || e.target.id === "lightbox-close") closeLightbox();
    if (e.target.closest("#lightbox-dl")) shareFile(lightboxEl.dataset.path);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !lightboxEl.classList.contains("hidden")) {
      e.preventDefault();
      e.stopPropagation();
      closeLightbox();
    }
  }, true);

  // 代码复制 + 图片点击（事件委托）
  const onCopyBtn = (e) => {
    const b = e.target.closest(".copy-btn");
    if (!b) return;
    const code = b.parentElement.querySelector("code");
    if (code) copyText(code.textContent).then((ok) => {
      b.textContent = ok ? t("已复制") : t("复制失败"); setTimeout(() => (b.textContent = t("复制")), 1400);
    });
  };
  chatEl.addEventListener("click", onCopyBtn);
  $("vw-body").addEventListener("click", onCopyBtn);   // 文件查看器里渲染的 Markdown 也有代码块

  // 回复 / 查看器里的本机路径：点了直接在应用内打开
  async function openPath(p, line = 0) {
    const ok = typeof latest === "function" ? latest("openPath") : () => true;
    let r;
    try { r = await api("/api/file/stat?path=" + encodeURIComponent(p)); }
    catch (e) {
      if (!ok()) return;
      return toast(e.status === 403 ? t("这个位置受保护，不能在界面里打开：{p}", { p }) :
        e.status === 404 ? t("文件不存在：{p}", { p }) : t("打不开：{msg}", { msg: e.message }));
    }
    if (!ok()) return;
    if (r.dir) {
      // 查看器盖着文件页（窄屏两页都铺满、查看器 z 更高）：先关查看器，不然文件页开在它底下（0.6.9 审计 195-C.17）
      const vw = $("viewer");
      if (vw && !vw.classList.contains("hidden")) {
        closeViewer();
        if (VW.dirty) return;    // 弹了「有未保存的修改」后选了不丢弃：留在查看器里
      }
      return openFiles(r.path);
    }
    // APK 也算压缩包（v0.7.9 起按 archive 分类），但会话里点它要的是安装，不是浏览包内（文件页有单独的「打开压缩包」按钮，两不耽误）
    if (r.kind === "archive" && /\.apk$/i.test(r.path) && canShare()) return vwInstallApk(r.path);
    openViewer(r.path, r.kind, r.size, line > 0 ? { line } : undefined);
  }
  const onPathLink = (e) => {
    const a = e.target.closest(".fpath");
    if (!a) return;
    e.preventDefault(); e.stopPropagation();
    openPath(a.dataset.path, +a.dataset.line || 0);
  };
  chatEl.addEventListener("click", onPathLink);
  $("vw-body").addEventListener("click", onPathLink);

  // 网页链接：有应用内浏览器就在里面开（cccodroid / 开发端外壳提供），否则照常新窗口
  const hasBrowser = () => !!(window.CCApp && window.CCApp.openBrowser);
  // 宽屏（两栏起）且外壳支持嵌入：浏览器开在右侧工作区，和文件 / 终端并列；窄屏照旧全屏窗口。
  // 已经开着窗格时，窄屏下的新链接也送进窗格，别再叠一个全屏窗口
  const browserEl = $("browser");
  const hasPane = () => !!(window.CCApp && window.CCApp.hasPane && window.CCLayout);
  function openWeb(url) {
    if (hasPane() && (CCLayout.tier() >= 2 || !browserEl.classList.contains("hidden"))) {
      browserEl.classList.remove("hidden");
      CCLayout.raise("browser");
      window.CCApp.paneOpen(url || "");
      return;
    }
    if (hasBrowser()) return window.CCApp.openBrowser(url || "");
    if (url) window.open(url, "_blank", "noopener");
  }
  function closeBrowser() {
    if (window.CCApp && CCApp.paneCanBack && CCApp.paneCanBack()) return CCApp.paneGoBack();   // 返回手势先在网页里后退
    browserEl.classList.add("hidden");
    if (window.CCApp && CCApp.paneClose) CCApp.paneClose();
  }
  window.__ccBrowserClosed = guardHook("__ccBrowserClosed", () => browserEl.classList.add("hidden"));    // 窗格自己的 ✕
  const onWebLink = (e) => {
    const a = e.target.closest("a.weblink");
    if (!a || !hasBrowser()) return;
    e.preventDefault();
    openWeb(a.getAttribute("href"));
  };
  chatEl.addEventListener("click", onWebLink);
  $("vw-body").addEventListener("click", onWebLink);
  if (hasBrowser()) {
    $("btn-web").classList.remove("hidden");
    $("btn-web").addEventListener("click", () => openWeb(""));
  }

