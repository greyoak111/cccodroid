// app.js 自身没加载出来（网关正在重启、静态文件缺失、脚本早退）时，静态壳会一直停在「连接中…」。
// 拆为同源外链脚本以符合 CSP script-src 'self'（P1-41）：5 秒后还没看到 window.__cc，把状态行改成可点重试提示。
setTimeout(function () {
  if (window.__cc) return;
  var el = document.getElementById("sub-title");
  if (!el) return;
  var msg = "界面加载失败，点此重试";
  el.textContent = (window.I18N && I18N.t) ? I18N.t(msg) : msg;
  el.className = "err";
  el.style.cursor = "pointer";
  el.onclick = function () { location.reload(); };
}, 5000);
