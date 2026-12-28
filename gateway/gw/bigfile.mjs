// 大会话文件：按行流式读写 + 边读边写盘的 zip（导出 / 导入会话包）
// 会话记录能长到 1 GB 以上。readFileSync(…, "utf8") 一次读成一个字符串，过了 V8 单串上限（约 512 MB）直接抛错；
// 整包进内存的 zip 也一样撑不住。这里一律按块读、按行交出去、边压边写，内存只跟最长的一行有关
import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Transform, Writable } from "node:stream";
import { Worker } from "node:worker_threads";
import { zipReadCore } from "./zipcore.mjs";
import { tz } from "./config.mjs";

const CHUNK = 1 << 20;

/** 逐行回调 fn(line, i)，返回 false 就停。最后一行没有换行符也照交；行号和 split("\n") 的一致 */
// 单行上限：内存只跟最长的一行有关，这里给最长的一行也封个顶（没有换行的超大文件别整个读进来，审查 v0513b 低-5）
const LINE_MAX = 256 << 20;
/** 写满为止：fs.writeSync 写进一部分后再出错（比如满盘）会返回不足的正数而不是抛错，只写一次会把半截当成写完（#150-1）。
 *  剩下的再写一次，真出错就在那一次抛出来 */
export function writeAll(fd, b, pos) {
  for (let off = 0; off < b.length; ) {
    const k = pos == null ? fs.writeSync(fd, b, off, b.length - off) : fs.writeSync(fd, b, off, b.length - off, pos + off);
    if (!(k > 0)) throw Object.assign(new Error("short write"), { code: "EIO" });
    off += k;
  }
}

export function forEachLine(file, fn) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let rest = [], restLen = 0, i = 0, n;
    while ((n = fs.readSync(fd, buf, 0, CHUNK, null)) > 0) {
      let s = 0;
      for (let k = buf.indexOf(10, 0); k >= 0 && k < n; k = buf.indexOf(10, k + 1)) {
        const part = buf.subarray(s, k);
        const line = restLen ? Buffer.concat([...rest, part]).toString("utf8") : part.toString("utf8");
        rest = []; restLen = 0;
        if (fn(line, i++) === false) return i;
        s = k + 1;
      }
      if (s < n) { rest.push(Buffer.from(buf.subarray(s, n))); restLen += n - s; if (restLen > LINE_MAX) throw new Error(tz("文件里有一行超过 {n} MB，处理不了", { n: LINE_MAX >> 20 })); }
    }
    fn(restLen ? Buffer.concat(rest).toString("utf8") : "", i++);
    return i;
  } finally { fs.closeSync(fd); }
}

/** 攒着写：write(line) 自动补换行，close() 落盘（fsync 后关）。整份不进内存。
 *  写盘出过一次错，这个写手就作废（BUG-P02）：之后的 write / close 都抛同一个错。
 *  以前失败的那一批还留在缓冲里，上层要是吞了这次异常接着 write，下一次 flush 会把它连同新行再写一遍（重复行），
 *  短写之后再出错时前半截已经落盘，文件里就是半行坏 JSON —— 然后 close 成功、换名发布 */
export function lineWriter(file) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0), 0o600);      // 会话记录只给自己读（分叉出来的以前跟着 umask 是 0644，审查 v0513b 低-10）
  let parts = [], len = 0, err = null, closed = false;
  const flush = () => {
    if (err) throw err;
    if (!len) return;
    const b = Buffer.concat(parts, len); parts = []; len = 0;
    try { writeAll(fd, b); } catch (e) { err = e; throw e; }
  };
  return {
    write(line) { if (err) throw err; const b = Buffer.from(line + "\n", "utf8"); parts.push(b); len += b.length; if (len >= CHUNK) flush(); },
    close() {
      if (closed) { if (err) throw err; return; }
      closed = true;
      try { flush(); fs.fsyncSync(fd); }
      catch (e) { err = err || e; throw err; }
      finally { fs.closeSync(fd); }
    },
  };
}

/** 逐行改写 src → dst，换行结构原样保留（结尾有没有换行都照旧）；写完 fsync 保持久 */
export function rewriteLines(src, dst, fn, { mode = 0o600 } = {}) {
  const fd = fs.openSync(dst, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0), mode);
  let parts = [], len = 0, prev = null;
  const put = (s) => { const b = Buffer.from(s, "utf8"); parts.push(b); len += b.length; if (len >= CHUNK) { writeAll(fd, Buffer.concat(parts, len)); parts = []; len = 0; } };
  try {
    forEachLine(src, (l) => { if (prev !== null) put(prev + "\n"); prev = fn(l); });
    if (prev) put(prev);
    if (len) writeAll(fd, Buffer.concat(parts, len));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

/** 把一段流按行改写（line → line），给导入时改 cwd 用 */
export function lineMapper(fn) {
  let rest = Buffer.alloc(0);
  return new Transform({
    transform(chunk, _e, cb) {
      const b = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const out = [];
      let s = 0;
      for (let k = b.indexOf(10); k >= 0; k = b.indexOf(10, s)) { out.push(Buffer.from(fn(b.toString("utf8", s, k)) + "\n", "utf8")); s = k + 1; }
      rest = Buffer.from(b.subarray(s));
      if (rest.length > LINE_MAX) return cb(new Error(tz("文件里有一行超过 {n} MB，处理不了", { n: LINE_MAX >> 20 })));
      cb(null, out.length ? Buffer.concat(out) : undefined);
    },
    flush(cb) { cb(null, rest.length ? Buffer.from(fn(rest.toString("utf8")), "utf8") : undefined); },
  });
}

// ── 流式 zip（只 deflate，zip32：单条和总量都在 4 GB 以内）──
// 写：每条先写本地头（第 3 位标记：大小和 CRC 在数据后面的描述符里），边读边压边写，最后补中央目录。
// 读：照中央目录找到每条，按字节范围读出来解压，一条一条交给调用方写盘
const ZIP32 = 0xffffffff;
const dosTime = (d) => ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
const dosDate = (d) => (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;

/** fd0：调用方已经用 O_EXCL | O_NOFOLLOW 占好的文件，直接往里写，不关掉重开（11-03 审查 L-1） */
export async function zipToFile(file, entries, fd0) {
  const fd = fd0 ?? fs.openSync(file, "w");
  let off = 0;
  const writeChunkAsync = (b) => new Promise((resolve, reject) => {
    const step = (pos) => {
      if (pos >= b.length) return resolve();
      fs.write(fd, b, pos, b.length - pos, null, (err, n) => {
        if (err) return reject(err);
        if (!n) return reject(new Error("short write"));
        step(pos + n);
      });
    };
    step(0);
  });
  const put = async (b) => { await writeChunkAsync(b); off += b.length; };
  const now = new Date(), central = [];
  try {
    for (const e of entries) {
      const name = Buffer.from(e.name, "utf8"), at = off;
      const h = Buffer.alloc(30);
      h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0808, 6); h.writeUInt16LE(8, 8);
      h.writeUInt16LE(dosTime(now), 10); h.writeUInt16LE(dosDate(now), 12); h.writeUInt16LE(name.length, 26);
      await put(h); await put(name);
      let crc = 0, usize = 0, csize = 0;
      const src = e.file ? fs.createReadStream(e.file, { highWaterMark: CHUNK }) : [Buffer.from(e.data)];
      await pipeline(src,
        new Transform({ transform(c, _e, cb) { crc = zlib.crc32(c, crc); usize += c.length; cb(null, c); } }),
        zlib.createDeflateRaw({ level: 6 }),
        new Writable({ write(c, _e, cb) { put(c).then(() => { csize += c.length; cb(); }, cb); } }));
      if (usize > ZIP32 || off > ZIP32) throw new Error(tz("会话包超过 4 GB，分几次导出"));
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc >>> 0, 4); dd.writeUInt32LE(csize, 8); dd.writeUInt32LE(usize, 12);
      await put(dd);
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0808, 8); c.writeUInt16LE(8, 10);
      c.writeUInt16LE(dosTime(now), 12); c.writeUInt16LE(dosDate(now), 14);
      c.writeUInt32LE(crc >>> 0, 16); c.writeUInt32LE(csize, 20); c.writeUInt32LE(usize, 24);
      c.writeUInt16LE(name.length, 28); c.writeUInt32LE(at, 42);
      central.push(c, name);
    }
    const cd = Buffer.concat(central), cdAt = off;
    if (cdAt + cd.length > ZIP32 || entries.length > 0xffff) throw new Error(tz("会话包超过 4 GB，分几次导出"));
    await put(cd);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(cdAt, 16);
    await put(end);
    return off;
  } catch (err) { try { fs.closeSync(fd); } catch {} fs.rmSync(file, { force: true }); throw err; }
  finally { try { fs.closeSync(fd); } catch {} }
}

/** 读 zip 的中央目录（不读数据）：[{ name, method, crc, csize, usize, data }]，data 是数据在文件里的起点 */
export function zipEntries(file) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 22 + 65535));
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    let e = tail.length - 22;
    while (e >= 0 && tail.readUInt32LE(e) !== 0x06054b50) e--;
    if (e < 0) throw new Error(tz("不是 zip 文件"));
    const n = tail.readUInt16LE(e + 10), cdLen = tail.readUInt32LE(e + 12), cdAt = tail.readUInt32LE(e + 16);
    if (cdAt + cdLen > size) throw new Error(tz("zip 目录损坏"));
    if (cdLen > (256 << 20)) throw new Error(tz("zip 目录太大了"));   // 一次读进内存：别让一个包撑爆网关（11-03 审查 L-3）
    const cd = Buffer.alloc(cdLen);
    fs.readSync(fd, cd, 0, cdLen, cdAt);
    const out = [], lh = Buffer.alloc(30);
    let p = 0;
    for (let i = 0; i < n; i++) {
      if (p + 46 > cdLen || cd.readUInt32LE(p) !== 0x02014b50) throw new Error(tz("zip 目录损坏"));
      const method = cd.readUInt16LE(p + 10), crc = cd.readUInt32LE(p + 16), csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
      const nlen = cd.readUInt16LE(p + 28), xlen = cd.readUInt16LE(p + 30), clen = cd.readUInt16LE(p + 32), lo = cd.readUInt32LE(p + 42);
      const name = cd.toString("utf8", p + 46, p + 46 + nlen).replace(/\\/g, "/");
      p += 46 + nlen + xlen + clen;
      if (name.endsWith("/")) continue;
      if (method !== 0 && method !== 8) throw new Error(tz("不支持的压缩方式：{name}", { name }));
      if (fs.readSync(fd, lh, 0, 30, lo) < 30 || lh.readUInt32LE(0) !== 0x04034b50) throw new Error(tz("zip 目录损坏"));
      const data = lo + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      if (data + csize > size) throw new Error(tz("zip 目录损坏"));
      out.push({ name, method, crc, csize, usize, data });
    }
    return out;
  } finally { fs.closeSync(fd); }
}

/** 把一条解到 dst。budget = { left }：实际解出来的字节从里面扣（目录里写的大小可能是假的），扣光就停 */
export async function zipExtract(file, ent, dst, budget, map) {
  const tooBig = () => new Error(tz("压缩包解开后太大，没有导入"));
  const openDst = () => fs.openSync(dst, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0), 0o600);
  if (ent.csize === 0) {
    if (ent.usize || ent.crc) throw new Error(tz("压缩包里的 {name} 损坏了，没有导入", { name: ent.name }));
    const fd = openDst();
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return;
  }
  const src = fs.createReadStream(file, { start: ent.data, end: ent.data + ent.csize - 1, highWaterMark: CHUNK });
  const steps = [src];
  if (ent.method === 8) steps.push(zlib.createInflateRaw());
  // 解出来的原字节按目录里的 CRC 和长度核对（在改写之前）：压缩数据坏了一个 bit，inflate 往往照样解得开、JSON 也还合法，
  // 不核就把变了质的历史当成功导进来（审查 B15）。核不上就报错，调用方不会发布这份文件
  let crc = 0, n = 0;
  steps.push(new Transform({
    transform(c, _e, cb) { if ((budget.left -= c.length) < 0) return cb(tooBig()); crc = zlib.crc32(c, crc); n += c.length; cb(null, c); },
    flush(cb) { cb((crc >>> 0) !== ent.crc || (ent.usize !== ZIP32 && n !== ent.usize) ? new Error(tz("压缩包里的 {name} 损坏了，没有导入", { name: ent.name })) : null); },
  }));
  if (map) steps.push(lineMapper(map));
  const fd = openDst();
  steps.push(fs.createWriteStream(dst, { fd, autoClose: false }));
  try {
    await pipeline(...steps);
    fs.fsyncSync(fd);
  } catch (e) {
    try { fs.rmSync(dst, { force: true }); } catch {}
    throw e;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

/** 请求体直接落盘（不进内存），返回字节数；超过 max 就停。App 按次签名的请求照 readBodyBuf 核体哈希 */
export async function bodyToFile(req, file, max) {
  let n = 0;
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0), 0o600);
  try {
    await pipeline(req, new Transform({ transform(c, _e, cb) { if ((n += c.length) > max) return cb(new Error("body too large")); h.update(c); cb(null, c); } }), fs.createWriteStream(file, { fd, autoClose: false }));
    if (req.ccBodySha && h.digest("hex") !== req.ccBodySha) throw new Error("body does not match signature");
    fs.fsyncSync(fd);
  } catch (e) {
    try { fs.rmSync(file, { force: true }); } catch {}
    throw e;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
  return n;
}

// 极简 zip（只 deflate / store，够会话包用）。不引第三方包：网关是单文件分发的
export function zipBuild(entries) {
  const locals = [], centrals = [];
  let off = 0;
  const dosTime = (d) => ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
  const dosDate = (d) => (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
  const now = new Date();
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data);
    const comp = zlib.deflateRawSync(raw, { level: 6 });
    const store = comp.length >= raw.length;
    const body = store ? raw : comp;
    const crc = zlib.crc32(raw) >>> 0;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6);
    h.writeUInt16LE(store ? 0 : 8, 8); h.writeUInt16LE(dosTime(now), 10); h.writeUInt16LE(dosDate(now), 12);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(body.length, 18); h.writeUInt32LE(raw.length, 22);
    h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(store ? 0 : 8, 10); c.writeUInt16LE(dosTime(now), 12); c.writeUInt16LE(dosDate(now), 14);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
    locals.push(h, name, body);
    centrals.push(c, name);
    off += h.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

// zip 读取本体在 zipcore.mjs（worker 也用）；这里只负责把错误码翻成界面语言
const ZIP_MSG = { tooBig: "压缩包解开后太大（超过 {n} MB），没有导入", notZip: "不是 zip 文件", badDir: "zip 目录损坏", method: "不支持的压缩方式：{name}" };
const zipFail = (code, vars) => new Error(tz(ZIP_MSG[code], vars));
export function zipRead(buf, max = 512 * 1024 * 1024) {
  return zipReadCore(buf, max, zipFail);
}
/** 同 zipRead，但在 worker 线程里解：解压期间网关别的请求照常处理（F7，导入技能包用）。结果、报错与 zipRead 一致 */
export function zipReadAsync(buf, max = 512 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    // 只把这个包的字节交过去：buf 可能是大块共用内存（Buffer 池）里的一段，拷成独立的一份再转移
    const own = new Uint8Array(buf.byteLength);
    own.set(buf);
    let w;
    try { w = new Worker(new URL("./zip-worker.mjs", import.meta.url), { workerData: { buf: own, max }, transferList: [own.buffer] }); }
    catch (err) { return reject(err); }
    let done = false;
    w.once("message", (m) => {
      done = true;
      w.terminate().catch(() => {});
      if (m.files) resolve(m.files.map((f) => ({ name: f.name, data: Buffer.from(f.data.buffer, f.data.byteOffset, f.data.byteLength) })));
      else reject(m.err.code ? zipFail(m.err.code, m.err.vars) : new Error(m.err.message));
    });
    w.once("error", (err) => { if (!done) { done = true; reject(err); } });
    w.once("exit", (code) => { if (!done) { done = true; reject(new Error(tz("zip 目录损坏") + ` (worker ${code})`)); } });
  });
}
