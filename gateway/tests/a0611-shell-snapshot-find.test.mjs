// claude 的 shell 快照把 find/grep 换成内嵌的 bfs/ugrep，调法是 exec -a bfs '<路径>' -S …，
// 路径写死自 process.execPath。我们经 glibc 加载器（libldlinux.so）起 claude，快照里就是加载器路径，
// 加载器把 -S/-G 当成要加载的程序，find/grep 全挂（"-S: cannot open shared object file"）。
// ensureShell 造的 bash 包装在每次起 bash 前把快照里那条加载器路径换成真 claude 二进制（内嵌 bfs/ugrep）。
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
// 必须在导入 config.mjs 之前设：PATHS 在模块求值时读环境
process.env.CCAPP_LOADER = fakeLoader;
process.env.CCAPP_CLAUDE = fakeClaude;
const { ensureShell } = await import("../gw/claude.mjs");

after(() => fs.rmSync(root, { recursive: true, force: true }));

const snapDir = path.join(home, ".claude", "shell-snapshots");
const snap = (name) => path.join(snapDir, name);
const run = (cmd) => spawnSync(ensureShell(), ["-c", cmd], {
  env: { ...process.env, HOME: home, CCAPP_LOADER: fakeLoader, CCAPP_CLAUDE: fakeClaude },
  encoding: "utf8",
});
const snapshotText = (loader, tool) => [
  `function ${tool} {`,
  `  if [[ -x '${loader}' ]]; then`,
  `    (exec -a ${tool === "find" ? "bfs" : "ugrep"} '${loader}' ${tool === "find" ? "-S dfs" : "-G --ignore-files"} \${1+"$@"})`,
  `  else command ${tool} \${1+"$@"}; fi`,
  `}`,
].join("\n") + "\n";

test("包装脚本把快照里的加载器路径换成真 claude 二进制", () => {
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(snap("snapshot-bash-t1.sh"), snapshotText(fakeLoader, "find") + snapshotText(fakeLoader, "grep"));
  const r = run("true");
  assert.equal(r.status, 0, r.stderr);
  const fixed = fs.readFileSync(snap("snapshot-bash-t1.sh"), "utf8");
  assert.ok(!fixed.includes(fakeLoader), "快照里不该再有加载器路径");
  assert.equal(fixed.split(fakeClaude).length - 1, 4, "find/grep 各两处（-x 判断 + 调用）都要换");
  assert.ok(fixed.includes("exec -a bfs '" + fakeClaude + "' -S dfs"), "bfs 调用要指向真 claude");
});

test("新会话的新快照也会修；包装脚本不把 _cc_ 变量漏进环境", () => {
  // 目录 mtime 变了才扫：新快照出现后下一次起 bash 要能修到
  fs.writeFileSync(snap("snapshot-bash-t2.sh"), snapshotText(fakeLoader, "find"));
  const r = run("env");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.readFileSync(snap("snapshot-bash-t2.sh"), "utf8").includes(fakeLoader), "新快照也要修");
  assert.doesNotMatch(r.stdout, /^_cc_/m, "内部变量不该漏给用户 shell");
});

test("没有新快照时不重复改（mtime 挡着）", () => {
  const f = snap("snapshot-bash-t2.sh");
  const before = fs.statSync(f).mtimeMs;
  const r = run("true");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.statSync(f).mtimeMs, before, "没新快照就不该重写");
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
