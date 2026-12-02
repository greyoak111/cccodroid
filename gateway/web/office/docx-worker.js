// 同源经典 Worker：mammoth 解压与 XML 解析只在这里跑，不占主线程，也不给主页面留 'unsafe-eval'。
"use strict";
importScripts("/office/mammoth.browser.min.js");

const DOCX_MAX_BYTES = 32 * 1024 * 1024;
const DOCX_ZIP_TOTAL = 256 * 1024 * 1024;
const DOCX_ZIP_ENTRY = 128 * 1024 * 1024;
const DOCX_ZIP_FILES = 20000;
const DOCX_HTML_MAX = 48 * 1024 * 1024;  // 兼顾 Mammoth 内嵌图片 base64 膨胀（对齐 v0.8.3 带图文档预览），同时防极端巨串撑爆 DOMParser

function zipExpandsTooMuch(buf) {
  const b = new Uint8Array(buf);
  if (b.length < 22 || b[0] !== 0x50 || b[1] !== 0x4b) {
    throw new Error("Invalid .docx archive header");
  }
  let end = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 0x05 && b[i + 3] === 0x06) { end = i; break; }
  }
  if (end < 0) return true;
  const dv = new DataView(buf), count = dv.getUint16(end + 10, true);
  let off = dv.getUint32(end + 16, true), total = 0;
  if (count === 0xffff || count > DOCX_ZIP_FILES || off === 0xffffffff || dv.getUint32(end + 12, true) === 0xffffffff) return true;
  for (let n = 0; n < count; n++) {
    if (off + 46 > b.length || dv.getUint32(off, true) !== 0x02014b50) return true;
    const size = dv.getUint32(off + 24, true);
    if (size === 0xffffffff || size > DOCX_ZIP_ENTRY || (total += size) > DOCX_ZIP_TOTAL) return true;
    off += 46 + dv.getUint16(off + 28, true) + dv.getUint16(off + 30, true) + dv.getUint16(off + 32, true);
    if (off > end) return true;
  }
  if (b[2] !== 0x03 || b[3] !== 0x04) {
    throw new Error("Invalid .docx archive header");
  }
  return false;
}

self.onmessage = async ({ data }) => {
  if (!data || !Number.isSafeInteger(data.id) || data.id < 1) return;
  const { id, op } = data;
  try {
    if (op !== "convert" || !(data.buffer instanceof ArrayBuffer) || data.buffer.byteLength > DOCX_MAX_BYTES) {
      throw new Error("docx input");
    }
    if (zipExpandsTooMuch(data.buffer)) {
      const e = new Error("docx budget"); e.code = "tooBig"; throw e;
    }
    const r = await self.mammoth.convertToHtml({ arrayBuffer: data.buffer });
    const html = (r && typeof r.value === "string") ? r.value : "";
    if (html.length > DOCX_HTML_MAX) {
      const e = new Error("docx html budget"); e.code = "tooBig"; throw e;
    }
    self.postMessage({ id, value: { html } });
  } catch (e) {
    self.postMessage({ id, error: { code: e && e.code === "tooBig" ? "tooBig" : "read", message: String((e && e.message) || e).slice(0, 500) } });
  }
};
