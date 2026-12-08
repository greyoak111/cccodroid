// 图片随消息直接发（第三方兼容兜底，接口设置里勾了才做）
//
// 平常的路：附件只以 @路径 接在消息末尾，claude 用 Read 读回来，图在 tool_result 里。官方接口和多数厂商都认。
// 有的第三方调用方式把 Anthropic 转成 OpenAI 时不映射 tool_result 里的 image：要么整块丢，要么把 base64 当文字塞给模型，
// 模型就照着乱码编一张图出来。勾上之后，消息里提到的图片再各带一份 image 块跟在用户消息里（这个位置各家都认）。
// 两条路并存：@路径 文字一字不动，模型照样能 Read、能拿路径改文件；只是多一份图。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { log } from "./config.mjs";
import { pathBlocked, safeFilePath } from "./files.mjs";
import { readHeadFile, readSmallFile } from "./saferead.mjs";

const MAX_IMAGES = 5;
const MAX_RAW = 3.75 * 1024 * 1024;        // base64 后 5 MB 是官方单图上限，第三方只会更紧
const MAX_SHRINK = 64 * 1024 * 1024;       // 再大的原图不交给 magick 缩（缩在别的进程里，但也要读、要时间），只走 Read
const REF = /@"((?:\/|[A-Za-z]:[\\/])[^"<>`\r\n]+?\.(?:png|jpe?g|gif|webp))"|@((?:\/|[A-Za-z]:[\\/])[^\s"'<>`]+?\.(?:png|jpe?g|gif|webp))(?=[\s"'<>`),.;，。；]|$)/gi;

/** 按文件头认格式：扩展名和内容对不上时，按扩展名报 media_type 会被拒 */
function sniff(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (buf.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** 这家要不要兜底：设置里勾了的，且不是端侧小模型 */
export const wantsInline = (P) => !!(P && P.inlineImages && !P.local);

/** 消息里提到的图片路径（去重、存在的、最多 5 张；返回真实路径以配合 O_NOFOLLOW 防软链 TOCTOU） */
export function imageRefs(msg) {
  const out = [];
  for (const m of String(msg || "").matchAll(REF)) {
    const p = m[1] || m[2];
    const r = safeFilePath(p);
    if (r.error || !r.file || out.includes(r.file)) continue;
    out.push(r.file);
    if (out.length >= MAX_IMAGES) break;
  }
  return out;
}

// 先看大小、只读文件头认格式，合适了才整读；统一 O_NOFOLLOW | O_NONBLOCK 防 FIFO 挂死与软链替换（P1-24）
function safeReadImage(f, max) {
  let fd = -1;
  try {
    const r = safeFilePath(f);
    if (r.error || pathBlocked(r.file)) return null;
    fd = fs.openSync(r.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.dev !== r.dev || st.ino !== r.ino || st.size > max) return null;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off);
      if (!n) break;
      off += n;
    }
    return buf.subarray(0, off);
  } catch { return null; }
  finally { if (fd >= 0) try { fs.closeSync(fd); } catch {} }
}
const sizeOf = (f) => { try { const s = fs.lstatSync(f); return s.isFile() ? s.size : -1; } catch { return -1; } };
function head(f) {
  return readHeadFile(f, 12, "") || Buffer.alloc(0);
}

function block(buf) {
  if (!buf) return null;
  const mt = sniff(buf);
  return mt && buf.length <= MAX_RAW ? { type: "image", source: { type: "base64", media_type: mt, data: buf.toString("base64") } } : null;
}

/** 太大的图缩到长边 1568（官方建议的尺寸）再发；剥离所有凭据环境变量并隔离 HOME/TMPDIR（对齐 imgfix.mjs，P1-24） */
function shrink(file, { tmpDir, env }) {
  const work = path.join(tmpDir, `.inline-work-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`);
  const out = path.join(work, "out.jpg");
  const cleanEnv = { ...(env || process.env) };
  for (const k of Object.keys(cleanEnv)) if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(k)) delete cleanEnv[k];
  cleanEnv.HOME = work;
  cleanEnv.TMPDIR = work;
  try { fs.mkdirSync(work, { recursive: true, mode: 0o700 }); } catch { return Promise.resolve(null); }
  return new Promise((ok) => {
    execFile("magick", [file + "[0]", "-auto-orient", "-resize", "1568x1568>", "-quality", "85", out], { timeout: 30000, env: cleanEnv, cwd: work }, (err) => {
      let buf = null;
      if (!err) buf = readSmallFile(out, MAX_RAW + 1, "");
      try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
      ok(buf);
    });
  });
}

/** 起一轮之前用：太大的图会先缩（env 给 claude 那套，magick 在它的 PATH 里） */
export async function inlineImages(msg, P, { tmpDir, env } = {}) {
  if (!wantsInline(P)) return [];
  const blocks = [];
  for (const f of imageRefs(msg)) {
    const size = sizeOf(f);
    if (size < 0) continue;
    let b = null;
    try {
      if (size <= MAX_RAW) b = block(safeReadImage(f, MAX_RAW));
      else if (size <= MAX_SHRINK && tmpDir && sniff(head(f))) { const s = await shrink(f, { tmpDir, env }); if (s) b = block(s); }
    } catch { continue; }
    if (b) blocks.push(b); else log(`[图片随消息] ${path.basename(f)} 没带上（格式不认或太大且缩不了），只走 Read`);
  }
  return blocks;
}

/** 插话用（同步写 stdin，不能等）：只带不用缩的 */
export function inlineImagesSync(msg, P) {
  if (!wantsInline(P)) return [];
  const blocks = [];
  for (const f of imageRefs(msg)) {
    let b = null;
    const size = sizeOf(f);
    try { if (size >= 0 && size <= MAX_RAW) b = block(safeReadImage(f, MAX_RAW)); } catch {}
    if (b) blocks.push(b); else log(`[图片随消息] ${path.basename(f)} 没带上（插话里不缩图），只走 Read`);
  }
  return blocks;
}
