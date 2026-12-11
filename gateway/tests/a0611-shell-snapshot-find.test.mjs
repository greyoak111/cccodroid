// claude 的 shell 快照把 find/grep 换成内嵌的 bfs/ugrep，调法是 exec -a bfs '<路径>' -S …，
// 路径写死自 process.execPath。我们经 glibc 加载器（libldlinux.so）起 claude，快照里就是加载器路径，
// 加载器把 -S/-G 当成要加载的程序，find/grep 全挂（"-S: cannot open shared object file"）。
// ensureShell 保留加载器，按 bin/rg 的既有调用形式补库路径、preload、--argv0 和真 claude 路径。
// direct 不能改成直接 exec 真 claude：它的 PT_INTERP=/lib/ld-linux-aarch64.so.1 在安卓上不存在。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const home = process.env.CCAPP_HOME;
const root = fs.mkdtempSync(path.join(home, "snapfix-"));
const fakeLoader = path.join(root, "libldlinux.so");
const fakeClaude = path.join(root, "claude");
fs.writeFileSync(fakeLoader, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
fs.writeFileSync(fakeClaude, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

// runner 会有意清掉真实 CCAPP_*。真机集成由非 CCAPP 变量显式提供无密钥的只读路径，默认 CI 不碰宿主程序。
const hostPrefix = process.env.CCCODROID_TEST_HOST_PREFIX || "";
const hostDirect = process.env.CCCODROID_TEST_HOST_DIRECT === "1" ? {
  prefix: hostPrefix,
  shell: path.join(hostPrefix, "bin", "bash"),
  loader: process.env.CCCODROID_TEST_HOST_LOADER || "",
  lib: process.env.CCCODROID_TEST_HOST_LIB || "",
  claude: process.env.CCCODROID_TEST_HOST_CLAUDE || "",
  preload: process.env.CCCODROID_TEST_HOST_PRELOAD || "",
  bionic: "",
} : null;
const hostNative = process.env.CCCODROID_TEST_HOST_NATIVE_LIB || "";
const hostLoader = process.env.CCCODROID_TEST_HOST_LOADER_MODE === "1" ? {
  prefix: hostPrefix,
  shell: path.join(hostPrefix, "bin", "bash"),
  loader: path.join(hostNative, "libldlinux.so"),
  lib: process.env.CCCODROID_TEST_HOST_LIB || "",
  claude: process.env.CCCODROID_TEST_HOST_CLAUDE || "",
  preload: ["libccenosys.so", "libccexecshim.so", "libccnodump.so"].map((n) => path.join(hostNative, n)).join(":"),
  bionic: [path.join(hostNative, "libccexecshimb.so"), path.join(hostPrefix, "lib", "libtermux-exec-linker-ld-preload.so")].join(":"),
} : null;

// 必须在导入 config.mjs 之前设：PATHS 在模块求值时读环境
process.env.CCAPP_LOADER = fakeLoader;
process.env.CCAPP_CLAUDE = fakeClaude;
const { PATHS, GLIBC_PRELOAD } = await import("../gw/config.mjs");
const { ensureShell } = await import("../gw/claude.mjs");

after(() => fs.rmSync(root, { recursive: true, force: true }));

const sq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const expectedCall = (name, flag, paths, { quoted = false, argv0 = false } = {}) => {
  const prefix = argv0 ? "ARGV0=" + name : "exec -a " + name;
  return "unset LD_PRELOAD; " + prefix + " " + (quoted ? sq(paths.loader) : paths.loader) +
    " --library-path " + sq(paths.lib) + (paths.preload ? " --preload " + sq(paths.preload) : "") +
    " --argv0 " + name + " " + sq(paths.claude) + " " + flag;
};
const fakePaths = { loader: fakeLoader, lib: PATHS.claudeLib, preload: GLIBC_PRELOAD, claude: fakeClaude };

const snapDir = path.join(home, ".claude", "shell-snapshots");
const snap = (name) => path.join(snapDir, name);
const run = (cmd) => spawnSync(ensureShell(), ["-c", cmd], {
  env: { ...process.env, HOME: home, CCAPP_LOADER: fakeLoader, CCAPP_CLAUDE: fakeClaude },
  encoding: "utf8",
});
// 默认复刻真机 bash 快照：加载器路径不带引号。quoted 覆盖旧形态，argv0 覆盖 zsh / msys 分支。
const snapshotText = (loader, tool, { quoted = false, argv0 = false } = {}) => {
  const name = tool === "find" ? "bfs" : "ugrep";
  const flag = tool === "find" ? "-S dfs" : "-G --ignore-files";
  const prefix = argv0 ? "ARGV0=" + name : "exec -a " + name;
  const call = prefix + " " + (quoted ? sq(loader) : loader) + " " + flag + " \${1+\"$@\"}";
  return [
    `function ${tool} {`,
    `  if [[ -x '${loader}' ]]; then`,
    argv0 ? `    ${call}` : `    (${call})`,
    `  else command ${tool} \${1+"$@"}; fi`,
    `}`,
  ].join("\n") + "\n";
};

test("快照调用经原加载器并保留 bfs/ugrep argv0，不直接 exec 真 claude", () => {
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(snap("snapshot-bash-t1.sh"), snapshotText(fakeLoader, "find") + snapshotText(fakeLoader, "grep"));
  const r = run("true");
  assert.equal(r.status, 0, r.stderr);
  const fixed = fs.readFileSync(snap("snapshot-bash-t1.sh"), "utf8");
  assert.ok(fixed.includes(`if [[ -x '${fakeLoader}' ]]; then`), "原加载器的可执行判断应保留");
  assert.ok(fixed.includes(expectedCall("bfs", "-S dfs", fakePaths)), "bfs 要走完整 loader 参数");
  assert.ok(fixed.includes(expectedCall("ugrep", "-G --ignore-files", fakePaths)), "ugrep 要走完整 loader 参数");
  assert.equal(fixed.split(fakeClaude).length - 1, 2, "真 claude 只作为加载器目标出现，不能替换 -x 守卫");
  assert.ok(!fixed.includes("exec -a bfs " + sq(fakeClaude)), "direct 下这种形式会因 PT_INTERP 缺失而 127");
  assert.ok(!fixed.includes("exec -a ugrep " + sq(fakeClaude)));
  assert.ok(!fixed.includes("exec -a bfs " + fakeLoader + " -S"), "生产无引号形态不能再直调加载器");
  assert.ok(!fixed.includes("exec -a ugrep " + fakeLoader + " -G"));
});

test("新会话的新快照也会修；包装脚本不把 _cc_ 变量漏进环境", () => {
  // 目录 mtime 变了才扫：新快照出现后下一次起 bash 要能修到
  fs.writeFileSync(snap("snapshot-bash-t2.sh"), snapshotText(fakeLoader, "find"));
  const r = run("env");
  assert.equal(r.status, 0, r.stderr);
  const fixed = fs.readFileSync(snap("snapshot-bash-t2.sh"), "utf8");
  assert.ok(fixed.includes(expectedCall("bfs", "-S dfs", fakePaths)), "新快照也要补齐 loader 调用");
  assert.doesNotMatch(r.stdout, /^_cc_/m, "内部变量不该漏给用户 shell");
});

test("单引号旧快照与 ARGV0 分支也会修，所有形态都不残留直调加载器", () => {
  const variants = [];
  for (const tool of ["find", "grep"]) for (const argv0 of [false, true]) for (const quoted of [false, true]) {
    variants.push({ tool, argv0, quoted });
  }
  fs.writeFileSync(snap("snapshot-bash-t3.sh"), variants.map((v) => snapshotText(fakeLoader, v.tool, v)).join("\n"));
  const r = run("true");
  assert.equal(r.status, 0, r.stderr);
  const fixed = fs.readFileSync(snap("snapshot-bash-t3.sh"), "utf8");
  for (const { tool, argv0, quoted } of variants) {
    const name = tool === "find" ? "bfs" : "ugrep", flag = tool === "find" ? "-S dfs" : "-G --ignore-files";
    const prefix = argv0 ? "ARGV0=" + name : "exec -a " + name;
    const raw = prefix + " " + (quoted ? sq(fakeLoader) : fakeLoader) + " " + flag;
    assert.ok(fixed.includes(expectedCall(name, flag, fakePaths, { argv0, quoted })), `${prefix} / quoted=${quoted} 应补齐参数`);
    assert.ok(!fixed.includes(raw), `${prefix} / quoted=${quoted} 不能再直调加载器`);
  }
});

test("没有新快照时不重复改；强制重扫也不会重复插参数", () => {
  const f = snap("snapshot-bash-t2.sh");
  const before = fs.statSync(f).mtimeMs;
  const beforeText = fs.readFileSync(f, "utf8");
  const r = run("true");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.statSync(f).mtimeMs, before, "没新快照就不该重写");

  const future = new Date(Date.now() + 5000);
  fs.utimesSync(snapDir, future, future);
  const again = run("true");
  assert.equal(again.status, 0, again.stderr);
  assert.equal(fs.readFileSync(f, "utf8"), beforeText, "候选加载器重复时也只能修一次");
});

for (const [mode, host] of [["direct", hostDirect], ["loader", hostLoader]]) test(`真实 Android ${mode}：修后的 find/grep 快照能执行内嵌 bfs/ugrep`, {
  skip: host ? false : `仅在显式提供 CCCODROID_TEST_HOST_* 路径的 Android ${mode} 真机验证中运行`,
}, () => {
  for (const [name, file] of Object.entries({ shell: host.shell, loader: host.loader, claude: host.claude })) {
    assert.ok(file && fs.existsSync(file), `真实 ${mode} ${name} 不存在: ${file || "(未提供)"}`);
  }
  assert.ok(host.lib && fs.existsSync(host.lib), "真实 gateway glibc 库目录必须存在");
  assert.ok(host.preload, "必须提供与 claudeArgv 相同的 glibc preload；缺它会误载 libc.so 链接脚本");
  for (const file of host.preload.split(":")) assert.ok(file && fs.existsSync(file), `preload 不存在: ${file}`);
  if (mode === "loader") {
    for (const file of host.bionic.split(":")) assert.ok(file && fs.existsSync(file), `bionic preload 不存在: ${file}`);
  }

  const hostHome = fs.mkdtempSync(path.join(root, `host-${mode}-`));
  const hostSnapDir = path.join(hostHome, ".claude", "shell-snapshots");
  const hostSnap = path.join(hostSnapDir, "snapshot-bash-host.sh");
  fs.mkdirSync(hostSnapDir, { recursive: true });
  fs.writeFileSync(hostSnap, snapshotText(host.loader, "find") + snapshotText(host.loader, "grep", { argv0: true }));
  const hostEnv = {
    PATH: "/system/bin:/system/xbin",
    HOME: hostHome,
    PREFIX: host.prefix,
    CCAPP_TEST: "1",
    CCAPP_EXEC: mode,
    CCAPP_HOME: hostHome,
    CCAPP_WORKSPACE: hostHome,
    CCAPP_PREFIX: host.prefix,
    CCAPP_SHELL: host.shell,
    CCAPP_LOADER: host.loader,
    CCAPP_GW_LOADER: host.loader,
    CCAPP_GLIBC_LIB: host.lib,
    CCAPP_GW_GLIBC_LIB: host.lib,
    CCAPP_CLAUDE: host.claude,
    CCAPP_GLIBC_PRELOAD: host.preload,
    CCAPP_BIONIC_PRELOAD: host.bionic,
    ...(mode === "loader" ? { LD_PRELOAD: host.bionic, TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE: "force" } : {}),
  };
  const moduleUrl = new URL("../gw/claude.mjs", import.meta.url).href;
  const made = spawnSync(process.execPath, ["--input-type=module", "-e", "import(process.argv[1]).then((m) => process.stdout.write(m.ensureShell()))", moduleUrl], {
    env: hostEnv,
    encoding: "utf8",
  });
  assert.equal(made.status, 0, made.stderr);
  const shell = made.stdout.trim();
  assert.ok(fs.existsSync(shell), `真实 ${mode} 包装脚本没有生成`);
  const runHost = (tool) => spawnSync(shell, ["-c", ". " + sq(hostSnap) + "\n" + tool + " --version"], {
    env: hostEnv,
    encoding: "utf8",
    timeout: 30000,
  });

  const found = runHost("find");
  assert.equal(found.status, 0, found.stderr || found.error?.message);
  assert.match(found.stdout, /^bfs \d/m, found.stdout);
  const fixed = fs.readFileSync(hostSnap, "utf8");
  assert.ok(fixed.includes(expectedCall("bfs", "-S dfs", host)), "真实生产包装必须生成已验证的 bfs 命令");
  assert.ok(fixed.includes(expectedCall("ugrep", "-G --ignore-files", host, { argv0: true })), "真实生产包装必须生成已验证的 ARGV0=ugrep 命令");

  const grepped = runHost("grep");
  assert.equal(grepped.status, 0, grepped.stderr || grepped.error?.message);
  assert.match(grepped.stdout, /^ugrep \d/m, grepped.stdout);
});

test("loader 模式的冒号 preload 列表完整写进包装脚本", () => {
  const list = fakeLoader + ":" + fakeClaude;
  // ensureShell 在进程内缓存 SHELL_PATH；用新进程生成，避免前面用例的包装缓存盖住本例环境。
  const moduleUrl = new URL("../gw/claude.mjs", import.meta.url).href;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", "import(process.argv[1]).then((m) => process.stdout.write(m.ensureShell()))", moduleUrl], {
    env: { ...process.env, HOME: home, CCAPP_BIONIC_PRELOAD: list },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const body = fs.readFileSync(r.stdout.trim(), "utf8");
  assert.ok(body.includes(`export LD_PRELOAD="${list}"`), "两个真实存在的库都要保留，不能把冒号列表当成一个文件名");
});
