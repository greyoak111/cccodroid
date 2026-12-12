// HTML 预览专用：文件选择仍交回原来的 input，不走主界面的聊天附件分流。
// 新壳默认就是网页直传；这里只兼容旧壳。不含、也不读取主框架桥口令，调用不改变新壳的任何后续选择器。
document.addEventListener("click", (e) => {
  const t = e.target;
  if (!t || typeof t.closest !== "function" || !t.closest('input[type="file"]')) return;
  try { if (window.CCApp && typeof window.CCApp.webFilePreview === "function") window.CCApp.webFilePreview(); } catch {}
}, true);
