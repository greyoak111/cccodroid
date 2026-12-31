import { CFG, GLIBC_PRELOAD, PATHS, glibcEnv } from "../gw/config.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { classifyEntry, inspectEntry, launchProfile, profileFor } from "../gw/launch-profile.mjs";
import { componentEnv, verifiedExecpath } from "../gw/component-env.mjs";
import { claudeArgv, claudeEnv, ensureLoaderBin } from "../gw/claude.mjs";
import { loaderBinHealth, refreshLoaderBin } from "../gw/loader-bin.mjs";
import { elf } from "./fixtures/launch-elf.mjs";

const tmp = t => {
  const root = fs.mkdtempSync(path.join(CFG.workspace, "loader-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};

test("ELF64 AArch64 同时核对 e_type、解释器和动态表，拒绝截断与 ABI 错配", () => {
  const g = elf(true), b = elf(false);
  assert.deepEqual(classifyEntry(g), { kind: "glibc-dynamic", elfType: "ET_EXEC",
    interp: "/lib/ld-linux-aarch64.so.1", hasDynamic: true });
  g.writeUInt16LE(3, 16);
  assert.equal(classifyEntry(g).kind, "glibc-dynamic");
  assert.equal(classifyEntry(b).kind, "bionic-pie");
  b.writeUInt16LE(2, 16);
  assert.equal(classifyEntry(b).kind, "unknown", "非 PIE 不交给 linker64");
  b.writeUInt32LE(1, 64);
  assert.equal(classifyEntry(b).kind, "unknown", "仅有动态表不判静态");
  b.writeUInt32LE(1, 120);
  assert.equal(classifyEntry(b).kind, "static-elf");
  assert.equal(profileFor("static-elf", "loader"), null);
  for (const n of [0, 3, 63, 100, 272, 300, 335]) assert.equal(classifyEntry(g.subarray(0, n)).kind, "unknown");
  assert.equal(classifyEntry(g.subarray(0, 336)).kind, "glibc-dynamic");
  const empty = elf(false);
  empty.writeBigUInt64LE(0n, 152);
  assert.equal(classifyEntry(empty).kind, "unknown");
  for (const [at, value] of [[4, 1], [5, 2], [18, 62], [54, 1], [120, 1], [120, 3], [261, 0]]) {
    const bad = Buffer.from(g);
    bad[at] = value;
    assert.equal(classifyEntry(bad).kind, "unknown", String(at));
  }
  g.writeBigUInt64LE(2n ** 63n, 32);
  assert.equal(classifyEntry(g).kind, "unknown");
});

test("程序头表在远端偏移时定长读取，解释器可位于表前面", t => {
  const root = tmp(t), file = path.join(root, "copilot");
  const b = elf(true), offset = 104857613;
  b.writeBigUInt64LE(BigInt(offset), 32);
  const fd = fs.openSync(file, "w");
  try {
    fs.writeSync(fd, b);
    fs.writeSync(fd, b, 64, 112, offset);
  } finally { fs.closeSync(fd); }
  let total = 0;
  const read = fs.readSync;
  t.mock.method(fs, "readSync", (...args) => { total += args[3]; return read(...args); });
  assert.equal(inspectEntry(file).kind, "glibc-dynamic");
  assert.ok(total < 1024);
  fs.truncateSync(file, offset + 100);
  assert.equal(inspectEntry(file).kind, "unknown");
});

test("只识别脚本，不执行 shebang，不把 ELF 当作 JS", () => {
  for (const line of ["#!/usr/bin/env node", "#!/usr/bin/env -S node --no-warnings", "#!/usr/bin/node"]) {
    assert.equal(classifyEntry(Buffer.from(line + "\r\n")).kind, "node-entry");
  }
  assert.equal(classifyEntry(Buffer.from("#!/bin/sh\n"), "file.mjs").kind, "script");
  const long = "#!/usr/bin/env node ".padEnd(258, "x");
  assert.equal(classifyEntry(Buffer.from(long)).kind, "node-entry");
  assert.equal(classifyEntry(Buffer.from(long + "\n"), "file.js").kind, "unknown");
  assert.equal(classifyEntry(Buffer.from(long.slice(0, -1) + "\r\n")).kind, "node-entry");
  assert.equal(classifyEntry(Buffer.from("import fs from 'node:fs'"), "agent-harness-node.mjs").kind, "node-entry");
  assert.equal(classifyEntry(elf(true), "cli.js").kind, "glibc-dynamic");
  assert.equal(profileFor("script", "loader"), null);
});

function host(files, native) {
  return {
    CCAPP_EXEC: "loader", CCAPP_RUNTIME: files, CCAPP_HOME: files + "/home", CCAPP_PREFIX: files + "/usr",
    CCAPP_BIN: files + "/app/bin", CCAPP_NATIVE_LIB: native, CCAPP_LD: native + "/libldlinux.so",
    CCAPP_LOADER_RUN: native + "/libccrun.so", CCAPP_LOADER_BIN: files + "/loader-bin",
    CCAPP_GLIBC_LIB: files + "/usr/glibc/lib",
    CCAPP_GLIBC_PRELOAD: ["libccenosys.so", "libccexecshim.so", "libccnodump.so"].map(x => native + "/" + x).join(":"),
    CCAPP_BIONIC_PRELOAD: native + "/libccexecshimb.so:" + files + "/usr/lib/libtermux-exec-linker-ld-preload.so",
    LD_PRELOAD: "/wrong.so", LD_LIBRARY_PATH: "/gw/lib", NODE_OPTIONS: "--require=/tmp/lib/execpath.cjs",
    ANTHROPIC_API_KEY: "sensitive", CCAPP_TOKEN_FILE: "sensitive", HTTP_PROXY: "sensitive", CCAPP_SELF_EXE: "/stale",
  };
}

test("direct 和 loader 配方不可变，Node 与 Bionic 自路径绑定当前目标", () => {
  const src = Object.freeze(host("/data/user/0/cc.codroid/files", "/apk/lib"));
  const u = src.CCAPP_PREFIX, entry = "/cli/agent-harness-node.mjs", verified = src.CCAPP_RUNTIME + "/app/lib/execpath.cjs";
  const input = { kind: "node-entry", host: src, entry, args: ["--acp", "a b; $HOME"] };
  const direct = launchProfile({ ...input, host: { ...src, CCAPP_EXEC: "direct" } });
  assert.equal(direct.cmd, u + "/bin/node");
  assert.deepEqual(direct.args, ["--openssl-config=/dev/null", entry, ...input.args]);
  assert.ok(!direct.env.PATH.includes("loader-bin"));
  assert.equal(direct.env.LD_PRELOAD, undefined);
  assert.equal(direct.env.NODE_OPTIONS, undefined);
  const out = launchProfile({ ...input, verifiedExecpath: verified });
  assert.equal(out.cmd, "/system/bin/linker64");
  assert.deepEqual(out.args, [direct.cmd, ...direct.args]);
  assert.equal(out.env.NODE_OPTIONS, "--require=" + verified);
  assert.equal(out.env.TERMUX_EXEC__PROC_SELF_EXE, direct.cmd);
  assert.equal(out.env.LD_LIBRARY_PATH, u + "/lib");
  assert.equal(out.env.TERMUX_APP__DATA_DIR, "/data/user/0/cc.codroid");
  assert.equal(out.env.TERMUX_APP__LEGACY_DATA_DIR, "/data/data/cc.codroid");
  assert.equal(out.env.TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE, "force");
  assert.equal(out.env.LD_PRELOAD, src.CCAPP_BIONIC_PRELOAD);
  assert.equal(out.env.SHELL, src.CCAPP_LOADER_BIN + "/bash");
  assert.equal(out.env.CCAPP_SHELL, u + "/bin/bash");
  assert.deepEqual(out.env.PATH.split(":"), [src.CCAPP_LOADER_BIN, src.CCAPP_RUNTIME + "/app/pre", u + "/bin", src.CCAPP_BIN, "/system/bin", "/system/xbin"]);
  const app = launchProfile({ ...input, kind: "bionic-pie", entry: "/bin/app-server" });
  assert.equal(app.env.TERMUX_EXEC__PROC_SELF_EXE, "/bin/app-server");
  assert.equal(app.env.NODE_OPTIONS, undefined);
  for (const p of [direct, out, app]) {
    assert.ok(Object.isFrozen(p) && Object.isFrozen(p.args) && Object.isFrozen(p.env));
    assert.doesNotMatch(JSON.stringify(p.env), /sensitive|wrong|stale/);
  }
  assert.throws(() => launchProfile(input), /unverified/);
  assert.throws(() => launchProfile({ ...input, verifiedExecpath: "/tmp/lib/execpath.cjs" }), /invalid/);
  assert.throws(() => launchProfile({ ...input, kind: "static-elf" }), /invalid/);
  assert.throws(() => launchProfile({ ...input, kind: "bionic-pie", args: ["a\0b"] }), /invalid/);
});

test("glibc 的 loader、预载顺序、库路径和自路径独立于 Bionic 与网关", () => {
  const src = Object.freeze(host("/data/data/cc.codroid/files", "/apk"));
  const entry = "/vibe/vibe-acp", lib = "/vibe/_internal:" + src.CCAPP_GLIBC_LIB;
  const p = launchProfile({ host: src, kind: "glibc-dynamic", entry, lib, args: ["--acp"] });
  assert.deepEqual([p.cmd, ...p.args], [src.CCAPP_LD, "--argv0", entry, "--library-path", lib,
    "--preload", src.CCAPP_GLIBC_PRELOAD, entry, "--acp"]);
  assert.equal(p.env.CCAPP_GLIBC_LIB, lib);
  assert.equal(p.env.CCAPP_BIONIC_PRELOAD, src.CCAPP_BIONIC_PRELOAD);
  const apk = launchProfile({ host: { ...src, CCAPP_LD: undefined }, kind: "glibc-dynamic", entry });
  assert.equal(apk.cmd, src.CCAPP_LD);
  assert.equal(apk.env.CCAPP_LD, apk.cmd);
  const ld = src.CCAPP_GLIBC_LIB + "/ld-linux-aarch64.so.1";
  const direct = launchProfile({ host: { ...src, CCAPP_EXEC: "direct", CCAPP_LOADER: ld }, kind: "glibc-dynamic", entry });
  assert.equal(direct.cmd, ld);
  assert.equal(direct.env.CCAPP_LD, undefined);
  assert.equal(direct.env.CCAPP_SELF_EXE, entry);
  assert.doesNotMatch(JSON.stringify(p.env), /sensitive|wrong|stale/);
  for (const env of [p.env, glibcEnv(src, entry)]) {
    assert.equal(env.CCAPP_SELF_EXE, entry);
    for (const k of ["LD_PRELOAD", "LD_LIBRARY_PATH", "TERMUX_EXEC__PROC_SELF_EXE"]) assert.ok(!(k in env));
  }
  assert.equal(glibcEnv(src).CCAPP_SELF_EXE, undefined);
  assert.equal(claudeEnv().CCAPP_SELF_EXE, PATHS.claude);
  assert.deepEqual(claudeArgv(["--version"]), ["--argv0", PATHS.claude, "--library-path", PATHS.claudeLib,
    ...(GLIBC_PRELOAD ? ["--preload", GLIBC_PRELOAD] : []), PATHS.claude, "--version"]);
});

test("execpath 预载使用部署清单快照核验当前字节，拒绝同名替换与软链", t => {
  const root = tmp(t), file = root + "/app/lib/execpath.cjs";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fixture = Buffer.from("verified"), app = { code: rel => rel === "lib/execpath.cjs" && fixture };
  fs.writeFileSync(file, fixture);
  assert.equal(verifiedExecpath(root, app), file);
  fs.writeFileSync(file, "tampered");
  assert.throws(() => verifiedExecpath(root, app), /mismatch/);
  fs.renameSync(file, file + ".old");
  fs.symlinkSync(file + ".old", file);
  assert.throws(() => verifiedExecpath(root, app), /mismatch/);
});

test("两个 Node 入口都核对预载，运行时目录缺省时由 PREFIX 推导，网关库仅供网关 Node 使用", t => {
  const root = tmp(t), src = host(root, root + "/apk");
  delete src.CCAPP_RUNTIME;
  src.CCAPP_GW_LIB = root + "/gw";
  src.CCAPP_GW_NODE = root + "/gw/node";
  const file = root + "/app/lib/execpath.cjs";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "verified");
  const app = { code: rel => rel === "lib/execpath.cjs" && Buffer.from("verified") };
  const launch = target => componentEnv(src.CCAPP_HOME, src.CCAPP_PREFIX, src, target, app);
  for (const target of [root + "/usr/bin/node", src.CCAPP_GW_NODE]) {
    const env = launch(target);
    assert.equal(env.TERMUX_EXEC__PROC_SELF_EXE, target);
    assert.equal(env.NODE_OPTIONS, "--require=" + file);
    assert.equal(env.LD_LIBRARY_PATH, (target === src.CCAPP_GW_NODE ? src.CCAPP_GW_LIB + ":" : "") + root + "/usr/lib");
    assert.doesNotMatch(JSON.stringify(env), /sensitive|wrong/);
  }
  fs.writeFileSync(file, "different");
  assert.throws(() => launch(src.CCAPP_GW_NODE), /execpath mismatch/);
  const flock = launch("/system/bin/flock");
  assert.equal(flock.NODE_OPTIONS, undefined);
  assert.equal(flock.LD_LIBRARY_PATH, root + "/usr/lib");
});

test("仅 chmod 改变可执行位时刷新跳板，不依赖父目录时间戳变化", t => {
  const root = tmp(t), src = host(root, root + "/apk"), bin = root + "/usr/bin";
  fs.mkdirSync(src.CCAPP_NATIVE_LIB);
  fs.writeFileSync(src.CCAPP_LOADER_RUN, "run", { mode: 0o755 });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(bin + "/tool", "tool", { mode: 0o644 });
  const dir = refreshLoaderBin(src);
  assert.equal(dir, src.CCAPP_LOADER_BIN);
  assert.equal(fs.existsSync(dir + "/tool"), false);
  for (const mode of [0o755, 0o644]) {
    fs.chmodSync(bin + "/tool", mode);
    assert.equal(refreshLoaderBin(src), dir);
    if (mode === 0o755) assert.equal(fs.readlinkSync(dir + "/tool"), src.CCAPP_LOADER_RUN);
    else assert.equal(fs.existsSync(dir + "/tool"), false);
    assert.equal(loaderBinHealth(src).healthy, true);
  }
});

test("APK 更新全量逐链原子换名，非 bash 污染、换名失败均能重试，组件复用跳板", t => {
  const root = tmp(t), a = host(root, root + "/old"), b = host(root, root + "/new");
  const dir = a.CCAPP_LOADER_BIN;
  for (const h of [a, b]) {
    fs.mkdirSync(h.CCAPP_NATIVE_LIB);
    fs.writeFileSync(h.CCAPP_LOADER_RUN, "run", { mode: 0o755 });
  }
  for (const rel of ["app/pre/pkg", "usr/bin/git", "usr/bin/node", "home/.cccodroid/bin/helper", "app/bin/rg"]) {
    fs.mkdirSync(path.dirname(root + "/" + rel), { recursive: true });
    fs.writeFileSync(root + "/" + rel, "tool", { mode: 0o755 });
  }
  assert.equal(ensureLoaderBin(a), dir);
  const initial = fs.readdirSync(dir);
  assert.equal(initial.length, 9);
  fs.unlinkSync(a.CCAPP_LOADER_RUN);
  const rename = fs.renameSync, seen = [];
  let fail = true;
  const hook = t.mock.method(fs, "renameSync", (from, to) => {
    if (path.dirname(to) === dir) {
      assert.equal(path.dirname(from), dir);
      assert.equal(fs.readlinkSync(to), a.CCAPP_LOADER_RUN);
      assert.equal(fs.readlinkSync(from), b.CCAPP_LOADER_RUN);
      if (fail) { fail = false; throw new Error("simulated ENOSPC"); }
      seen.push(path.basename(to));
    }
    return rename(from, to);
  });
  assert.equal(ensureLoaderBin(b), "");
  assert.deepEqual(fs.readdirSync(dir), initial);
  assert.equal(ensureLoaderBin(b), dir);
  hook.mock.restore();
  assert.deepEqual(seen.sort(), initial.sort());
  for (const name of initial) assert.equal(fs.readlinkSync(path.join(dir, name)), b.CCAPP_LOADER_RUN);
  const git = dir + "/git";
  const dirSnap = fs.lstatSync(dir, { bigint: true });
  const rawLstat = fs.lstatSync;
  // 模拟 Android 文件系统粗时钟粒度：删链重建与增删子项不推进 loader-bin 目录的 ctimeNs/mtimeNs。
  const freezeStamp = t.mock.method(fs, "lstatSync", (targetPath, opts) => {
    const cur = rawLstat(targetPath, opts);
    if (cur && path.resolve(String(targetPath)) === path.resolve(dir) && opts?.bigint) {
      return Object.assign(Object.create(Object.getPrototypeOf(cur)), cur, {
        ctimeNs: dirSnap.ctimeNs,
        mtimeNs: dirSnap.mtimeNs,
      });
    }
    return cur;
  });
  fs.unlinkSync(git);
  fs.symlinkSync(a.CCAPP_LOADER_RUN, git);
  assert.equal(loaderBinHealth(b).healthy, false);
  const env = componentEnv(b.CCAPP_HOME, b.CCAPP_PREFIX, b);
  assert.equal(env.PATH.split(":")[0], dir);
  assert.equal(env.TERMUX_EXEC__PROC_SELF_EXE, b.CCAPP_PREFIX + "/bin/node");
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.doesNotMatch(JSON.stringify(env), /sensitive|wrong/);
  assert.equal(fs.readlinkSync(git), b.CCAPP_LOADER_RUN);
  assert.equal(loaderBinHealth(b).healthy, true);
  // 目录时间戳不变时出现未知多余软链或缺失软链，同样失效缓存并修复。
  fs.symlinkSync(b.CCAPP_LOADER_RUN, dir + "/orphan-link");
  assert.equal(loaderBinHealth(b).healthy, false);
  assert.equal(refreshLoaderBin(b), dir);
  assert.equal(fs.existsSync(dir + "/orphan-link"), false);
  assert.equal(loaderBinHealth(b).healthy, true);
  fs.unlinkSync(git);
  assert.equal(loaderBinHealth(b).healthy, false);
  assert.equal(refreshLoaderBin(b), dir);
  assert.equal(fs.readlinkSync(git), b.CCAPP_LOADER_RUN);
  assert.equal(loaderBinHealth(b).healthy, true);
  freezeStamp.mock.restore();
  assert.equal(componentEnv(b.CCAPP_HOME, b.CCAPP_PREFIX, b, "/system/bin/flock").TERMUX_EXEC__PROC_SELF_EXE, "/system/bin/flock");
  fs.unlinkSync(root + "/usr/bin/git");
  assert.equal(ensureLoaderBin(b), dir);
  assert.ok(!fs.existsSync(git));
  const redirected = root + "/redirected";
  fs.symlinkSync(dir, redirected);
  assert.equal(ensureLoaderBin({ ...b, CCAPP_LOADER_BIN: redirected }), "");
});
