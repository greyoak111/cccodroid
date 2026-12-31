import fs from "node:fs";
import path from "node:path";

// 只看调用方提供的文件头。越界、未知 ABI、共享库、截断的解释器均不猜启动方式。
export function classifyEntry(head, filename = "") {
  if (!(head instanceof Uint8Array) || !head.length) return { kind: "unknown" };
  const b = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  return parseEntry((offset, n) => b.subarray(offset, offset + n), b.length, filename);
}

// Copilot 的程序头表在约 100 MiB 处。按偏移定长读取，切版时也只读同一个 fd。
export function inspectEntry(file) {
  const real = fs.realpathSync.native(file);
  const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { kind: "unknown" };
    return parseEntry((offset, n) => {
      const buf = Buffer.alloc(n);
      let done = 0;
      while (done < n) {
        const got = fs.readSync(fd, buf, done, n - done, offset + done);
        if (!got) break;
        done += got;
      }
      return buf.subarray(0, done);
    }, st.size, file);
  } finally { fs.closeSync(fd); }
}

function parseEntry(read, length, filename) {
  const unknown = { kind: "unknown" };
  const b = read(0, Math.min(length, 258));
  if (!b.length) return unknown;
  if (b.length < 4 || b.readUInt32BE(0) !== 0x7f454c46) {
    if (b[0] === 35 && b[1] === 33) {
      const window = b.toString("utf8", 2, 258);
      if (length > 258 && !/[\r\n]/.test(window)) return unknown;
      const line = window.split(/[\r\n]/, 1)[0].trim();
      if (!line || line.includes("\0")) return unknown;
      const node = /^(?:\S*\/)?(?:env\s+(?:-S\s+)?)?node(?:js)?(?:\s|$)/.test(line);
      return { kind: node ? "node-entry" : "script", shebang: line };
    }
    return /\.[cm]?js$/i.test(filename) && !b.subarray(0, 256).includes(0) ? { kind: "node-entry" } : unknown;
  }
  if (b.length < 64 || b[4] !== 2 || b[5] !== 1 || b.readUInt16LE(18) !== 183) return unknown;
  const type = b.readUInt16LE(16), offset = Number(b.readBigUInt64LE(32));
  const size = b.readUInt16LE(54), count = b.readUInt16LE(56);
  if ((type !== 2 && type !== 3) || !count || offset < 64 || size !== 56 ||
    count * size > 65536 || offset + count * size > length) return unknown;
  const table = read(offset, count * size);
  if (table.length !== count * size) return unknown;
  let interp = null, hasDynamic = false;
  for (let i = 0; i < count; i++) {
    const p = i * size, tag = table.readUInt32LE(p);
    if (tag !== 2 && tag !== 3) continue; // PT_DYNAMIC / PT_INTERP
    const start = Number(table.readBigUInt64LE(p + 8)), len = Number(table.readBigUInt64LE(p + 32));
    if (!len || start + len > length) return unknown;
    if (tag === 2) { hasDynamic = true; continue; }
    if (interp !== null || len < 2 || len > 4096) return unknown;
    const raw = read(start, len);
    if (raw.length !== len || raw[len - 1] !== 0) return unknown;
    interp = raw.toString("utf8", 0, len - 1);
    if (!interp.startsWith("/") || interp.includes("\0")) return unknown;
  }
  let kind = "unknown";
  if (!interp && !hasDynamic && type === 2) kind = "static-elf";
  if (hasDynamic && interp === "/system/bin/linker64" && type === 3) kind = "bionic-pie";
  if (hasDynamic && interp && /\/ld-linux-aarch64\.so\.1$/.test(interp)) kind = "glibc-dynamic";
  return { kind, elfType: type === 2 ? "ET_EXEC" : "ET_DYN", interp, hasDynamic };
}

// 28 档的 glibc 也需自己的 ld.so。loader 档不直接把脚本或静态 ELF 交给 linker64。
export function profileFor(kind, execMode) {
  if (execMode !== "direct" && execMode !== "loader") return null;
  if (kind === "glibc-dynamic") return "glibc-loader";
  if (kind === "node-entry" || kind === "bionic-pie") return execMode === "loader" ? "bionic-loader" : "direct";
  return execMode === "direct" && (kind === "script" || kind === "static-elf") ? "direct" : null;
}

const requiredPath = value => {
  if (typeof value !== "string" || !path.isAbsolute(value) || /[\0\r\n:]/.test(value)) throw new TypeError("invalid launch path");
  return value;
};
function pathList(value) {
  if (typeof value !== "string") throw new TypeError("missing loader paths");
  return value.split(":").map(requiredPath).join(":");
}

export function glibcArgs(entry, args, lib, preload) {
  return ["--argv0", entry, "--library-path", lib, ...(preload ? ["--preload", preload] : []), entry, ...args];
}

// host 只取宿主配置的固定键。应用核对过预载文件后传 verifiedExecpath，不解释外部 NODE_OPTIONS。
export function runtimeEnv(host, { home, prefix, loaderBin, verifiedExecpath, bionicTarget }) {
  const files = host.CCAPP_RUNTIME || path.dirname(prefix);
  const loader = host.CCAPP_EXEC === "loader";
  const bin = host.CCAPP_BIN || path.join(files, "app/bin");
  const env = {
    HOME: requiredPath(home), PREFIX: requiredPath(prefix), TMPDIR: host.TMPDIR || path.join(prefix, "tmp"),
    PATH: [loader && loaderBin, path.join(bin, "../pre"), path.join(prefix, "bin"), bin, "/system/bin", "/system/xbin"].filter(Boolean).join(":"),
    CCAPP_EXEC: host.CCAPP_EXEC, TERMUX_VERSION: "1", SHELL: path.join(prefix, "bin/bash"),
  };
  for (const k of ["LANG", "TZ", "ANDROID_ROOT", "ANDROID_DATA"]) if (host[k]) env[k] = host[k];
  if (bionicTarget) env.LD_LIBRARY_PATH = path.join(prefix, "lib");
  if (loader) {
    if (bionicTarget || host.CCAPP_BIONIC_PRELOAD) env.CCAPP_BIONIC_PRELOAD = pathList(host.CCAPP_BIONIC_PRELOAD);
    if (bionicTarget) {
      if (bionicTarget === host.CCAPP_GW_NODE && host.CCAPP_GW_LIB) {
        env.LD_LIBRARY_PATH = requiredPath(host.CCAPP_GW_LIB) + ":" + env.LD_LIBRARY_PATH;
      }
      env.LD_PRELOAD = env.CCAPP_BIONIC_PRELOAD;
      env.TERMUX_EXEC__PROC_SELF_EXE = requiredPath(bionicTarget);
    }
    env.TERMUX_APP__DATA_DIR = host.TERMUX_APP__DATA_DIR || path.dirname(files);
    env.TERMUX_APP__LEGACY_DATA_DIR = host.TERMUX_APP__LEGACY_DATA_DIR || "/data/data/cc.codroid";
    env.TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE = "force";
    for (const k of ["CCAPP_LD", "CCAPP_LOADER", "CCAPP_GLIBC_LIB", "CCAPP_GLIBC_PRELOAD"]) if (host[k]) env[k] = pathList(host[k]);
    if (loaderBin) {
      env.CCAPP_LOADER_BIN = requiredPath(loaderBin);
      env.CCAPP_LOADER_RUN = requiredPath(host.CCAPP_LOADER_RUN);
      env.CCAPP_SHELL = env.SHELL;
      env.SHELL = path.join(loaderBin, "bash");
    }
    if (verifiedExecpath) {
      if (verifiedExecpath !== path.join(files, "app/lib/execpath.cjs") || /[\s"'\\]/.test(verifiedExecpath)) {
        throw new TypeError("invalid execpath preload");
      }
      env.NODE_OPTIONS = "--require=" + verifiedExecpath;
    }
  }
  return env;
}

/** entry 与 kind 来自核验过的入口。返回新对象，不读取进程环境、不探盘、不启动程序。 */
export function launchProfile({ host, kind, entry, args = [], home = host.CCAPP_HOME, prefix = host.CCAPP_PREFIX,
  loaderBin = host.CCAPP_LOADER_BIN, verifiedExecpath, lib = host.CCAPP_GLIBC_LIB }) {
  const profile = profileFor(kind, host.CCAPP_EXEC);
  if (!profile || !Array.isArray(args) || args.some(a => typeof a !== "string" || a.includes("\0"))) throw new TypeError("invalid launch");
  const node = kind === "node-entry";
  const target = node ? path.join(prefix, "bin/node") : requiredPath(entry);
  let cmd = target, argv = node ? ["--openssl-config=/dev/null", requiredPath(entry), ...args] : [...args];
  const env = runtimeEnv(host, { home, prefix, loaderBin, verifiedExecpath: node && verifiedExecpath,
    bionicTarget: (node || kind === "bionic-pie") && target });
  if (profile === "glibc-loader") {
    const loader = host.CCAPP_EXEC === "loader";
    const apkLd = host.CCAPP_NATIVE_LIB && path.join(host.CCAPP_NATIVE_LIB, "libldlinux.so");
    cmd = requiredPath(loader ? host.CCAPP_LD || apkLd || host.CCAPP_LOADER : host.CCAPP_LOADER);
    const preload = pathList(host.CCAPP_GLIBC_PRELOAD);
    argv = glibcArgs(entry, args, pathList(lib), preload);
    // glibc 环境按白名单独立构造，从未引入 Bionic LD_* 和父进程自路径。
    env.CCAPP_SELF_EXE = target;
    env.CCAPP_LOADER = cmd;
    if (loader) env.CCAPP_LD = cmd;
    env.CCAPP_GLIBC_LIB = lib;
    env.CCAPP_GLIBC_PRELOAD = preload;
  } else if (profile === "bionic-loader") {
    if (node && !env.NODE_OPTIONS) throw new TypeError("unverified execpath preload");
    cmd = "/system/bin/linker64";
    argv.unshift(target);
  }
  return Object.freeze({ cmd, args: Object.freeze(argv), env: Object.freeze(env) });
}
