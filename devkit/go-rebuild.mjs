#!/usr/bin/env node
// 从 plan 冻结的 Termux golang .deb 取出已打 Termux 补丁的源码，
// 应用 cccodroid 的 Android loader 补丁，保留原有内部链接与 CGO_ENABLED=0 支持并重建。
// 输出只是“发生变化且原包中已存在”的文件；devkit.mjs 打包时逐项核对并替换。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkGoElf, GO_ROOT } from "./go-overlay.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const planFile = opt("plan");
const cache = path.resolve(opt("cache", path.join(HERE, "cache")));
const out = path.resolve(opt("out", ""));
if (!planFile || !argv.includes("--out")) throw new Error("用法：node devkit/go-rebuild.mjs --plan modules.plan.json --cache DIR --out DIR [--host-cc CC --host-cxx CXX] [--compile-only]");
const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
const rec = plan.records?.golang;
if (!rec) throw new Error("plan 里没有 golang");
const man = JSON.parse(fs.readFileSync(path.join(HERE, "devkit.json"), "utf8"));
const repo = (man.repos || [man.repo]).find((r) => (r.name || "main") === rec.repo);
if (!repo) throw new Error(`golang 的仓库 ${rec.repo} 不在 devkit.json`);
const patchFile = path.join(HERE, "go-android-loader.patch");
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const hashFile = (f) => sha(fs.readFileSync(f));
const run = (program, args, options = {}) => execFileSync(program, args, { stdio: "inherit", ...options });
const capture = (program, args, options = {}) => execFileSync(program, args, { encoding: "utf8", ...options }).trim();

function fetchDeb() {
  fs.mkdirSync(cache, { recursive: true });
  const dest = path.join(cache, path.basename(rec.file).replace(/:/g, "%3a"));
  if (fs.existsSync(dest) && hashFile(dest) === rec.sha256) return dest;
  const part = `${dest}.go-rebuild-${process.pid}.part`;
  try {
    for (const base of [repo.base, ...(repo.mirrors || [])]) {
      try {
        run("curl", ["-fL", "--retry", "4", "--retry-all-errors", "--retry-delay", "3", "--max-time", "600", "-o", part, base + rec.file]);
        const st = fs.statSync(part);
        if (st.size !== rec.size || hashFile(part) !== rec.sha256) throw new Error("大小或 SHA-256 不符");
        fs.renameSync(part, dest);
        return dest;
      } catch (e) {
        console.error(`下载 golang 失败（${new URL(base).host}）：${e.message}`);
      }
    }
    throw new Error("golang 所有镜像都未通过冻结哈希校验");
  } finally {
    fs.rmSync(part, { force: true });
  }
}

function filesUnder(root) {
  const result = [];
  const walk = (dir, rel = "") => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      const p = path.join(dir, ent.name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p, r);
      else if (st.isFile()) result.push(r);
      else if (!st.isSymbolicLink()) throw new Error(`不支持的文件类型：${r}`);
    }
  };
  walk(root);
  return result.sort();
}

function defaultJobs() {
  const value = opt("jobs") || process.env.GOMAXPROCS || (() => {
    try { return capture("cc-mem", ["jobs"]); } catch { return String(os.availableParallelism()); }
  })();
  if (!/^[1-9]\d*$/.test(String(value))) throw new Error(`非法并行数：${value}`);
  return String(value);
}

const expectedVersion = "go" + rec.version.replace(/^\d+:/, "").replace(/-\d+$/, "");
const bootstrap = path.resolve(opt("bootstrap") || process.env.GOROOT_BOOTSTRAP || capture("go", ["env", "GOROOT"]));
const bootstrapGo = path.join(bootstrap, "bin/go");
if (!fs.statSync(bootstrapGo, { throwIfNoEntry: false })?.isFile()) throw new Error(`bootstrap 不存在或不完整：${bootstrap}`);
// plan 是冻结目标；引导工具链也必须是同一版，否则 CI 的固定 setup-go 漂移后仍会悄悄产出不同 provenance。
const bootstrapEnv = { ...process.env, GOTOOLCHAIN: "local", GOENV: "off" };
delete bootstrapEnv.GOROOT;
const bootstrapText = capture(bootstrapGo, ["version"], { env: bootstrapEnv });
const bootstrapMatch = /^go version (go\S+) /.exec(bootstrapText);
if (!bootstrapMatch) throw new Error(`无法识别 bootstrap Go 版本：${bootstrapText}`);
const bootstrapVersion = bootstrapMatch[1];
if (bootstrapVersion !== expectedVersion) throw new Error(`bootstrap Go 版本不符：${bootstrapVersion} != ${expectedVersion}（请同步 CI setup-go 与冻结 plan）`);

const deb = fetchDeb();
const outExists = fs.existsSync(out);
if (outExists && (!fs.statSync(out).isDirectory() || fs.readdirSync(out).length)) throw new Error(`输出目录必须不存在或为空：${out}`);
fs.mkdirSync(out, { recursive: true });
const work = fs.mkdtempSync(path.join(path.dirname(out), ".go-rebuild-"));
let succeeded = false;
try {
  run("ar", ["x", deb], { cwd: work });
  const members = capture("ar", ["t", deb]).split("\n");
  const dataName = members.find((n) => /^data\.tar\.(?:xz|gz)$/.test(n));
  if (!dataName) throw new Error("golang deb 没有支持的 data.tar.xz/gz");
  const unpack = path.join(work, "unpack");
  fs.mkdirSync(unpack);
  // 只解数据归档，不执行 deb 的 maintainer scripts。
  run("tar", ["-xf", path.join(work, dataName), "-C", unpack]);
  const goRoot = path.join(unpack, "data/data/com.termux/files/usr/lib/go");
  if (!fs.statSync(goRoot, { throwIfNoEntry: false })?.isDirectory()) throw new Error("deb 中没有标准 GOROOT");
  const original = path.join(work, "original-go");
  fs.cpSync(goRoot, original, { recursive: true, verbatimSymlinks: true });

  const actualVersion = fs.readFileSync(path.join(goRoot, "VERSION"), "utf8").split("\n")[0].trim();
  if (actualVersion !== expectedVersion) throw new Error(`Go 版本不符：${actualVersion} != ${expectedVersion}`);
  run("patch", ["--silent", "-p1", "-i", patchFile], { cwd: goRoot });

  const env = {
    ...process.env,
    GOROOT_BOOTSTRAP: bootstrap,
    GOOS: "android", GOARCH: "arm64",
    // 保持原包默认 CGO=1、LDSO 与设备编译器；测试 smoke 再显式切到 CGO=0。
    CGO_ENABLED: "1", GO_LDSO: "/system/bin/linker64",
    CC: opt("host-cc", "gcc"), CXX: opt("host-cxx", "g++"),
    CC_FOR_TARGET: "aarch64-linux-android-clang", CXX_FOR_TARGET: "aarch64-linux-android-clang++",
    PKG_CONFIG: "", GOMAXPROCS: defaultJobs(), GOTOOLCHAIN: "local", GOENV: "off", GOEXPERIMENT: "",
  };
  delete env.GOROOT;
  delete env.GOBIN;
  delete env.GOFLAGS;
  delete env.GO_EXTLINK_ENABLED;
  delete env.CC_FOR_android_arm64;
  delete env.CXX_FOR_android_arm64;
  console.log(`重建 Go ${expectedVersion}：android/arm64 runtime argv 修正 + EACCES loader 回退；并行 ${env.GOMAXPROCS}`);
  run("bash", ["./make.bash"], { cwd: path.join(goRoot, "src"), env });

  const crossBin = path.join(goRoot, "bin/android_arm64");
  const targetBin = fs.statSync(crossBin, { throwIfNoEntry: false })?.isDirectory() ? crossBin : path.join(goRoot, "bin");
  const goBin = path.join(goRoot, "bin/go");
  // zdefaultcc 同时记录构建主机与设备默认编译器。原生 Android 构建不能复现
  // 原包 linux/amd64 → android/arm64 的主机条目，恢复原表并重链唯一使用它的两个命令，
  // 让二进制里的跨目标默认行为也与原包一致，而不只是源码看起来一致。
  for (const rel of ["src/cmd/cgo/zdefaultcc.go", "src/cmd/go/internal/cfg/zdefaultcc.go"]) {
    fs.copyFileSync(path.join(original, rel), path.join(goRoot, rel));
  }
  const buildcfg = "src/internal/buildcfg/zbootstrap.go";
  if (!fs.readFileSync(path.join(original, buildcfg)).equals(fs.readFileSync(path.join(goRoot, buildcfg))))
    throw new Error("Go 默认 CGO/LDSO/buildcfg 与原包不一致");
  const finalEnv = {
    ...env, GOROOT: goRoot, CGO_ENABLED: "0",
    GOCACHE: path.join(work, "final-cache"), GOPATH: path.join(work, "final-gopath"),
  };
  // Go 1.23 起不再使用 GOROOT_FINAL。消除构建路径，显式写入打包时可重定位的默认值。
  run(goBin, ["install", "-trimpath", `-ldflags=-X=runtime.defaultGOROOT=${GO_ROOT}`, "cmd/go", "cmd/cgo"],
    { cwd: work, env: finalEnv });
  const testEnv = {
    ...finalEnv,
    GOCACHE: path.join(work, "test-cache"),
    GOPATH: path.join(work, "test-gopath"),
  };
  // 测试驱动必须是主机版 go；交叉布局下 targetBin 里的 go 只能在 Android/arm64 上运行。
  const compileOnly = argv.includes("--compile-only");
  console.log(compileOnly ? "交叉编译 Go argv 回归（当前主机不能执行 Android/arm64）" : "运行 Go argv 边界回归");
  const syscallArgs = compileOnly
    ? ["test", "-c", "-o", path.join(work, "syscall.test"), "syscall"]
    : ["test", "syscall", "-run", "^TestAndroidLinkerArgv$", "-count=1"];
  run(goBin, syscallArgs, { cwd: work, env: testEnv });

  // CGO_ENABLED=0 的真实的内部链接程序必须同时保留环境变量，并在直接启动和
  // 显式 linker64 启动时看到同一份 [PROGRAM, one, two]。这只改 os.Args，
  // 不能碰 goenvs_unix 依赖的原始 argc/argv 布局。
  const smokeSource = path.join(work, "android_argv_smoke.go");
  const smokeBin = path.join(work, "android-argv-smoke");
  fs.writeFileSync(smokeSource, `package main
import ("fmt"; "os")
func main() {
 if len(os.Args) != 3 || os.Args[1] != "one" || os.Args[2] != "two" { panic(fmt.Sprintf("bad os.Args: %q", os.Args)) }
 if len(os.Environ()) == 0 { panic("environment lost") }
 fmt.Println("android argv/env ok")
}
`);
  run(goBin, ["build", "-o", smokeBin, smokeSource], { cwd: work, env: testEnv });
  if (!compileOnly) {
    run(smokeBin, ["one", "two"], { cwd: work, env: testEnv });
    run("/system/bin/linker64", [smokeBin, "one", "two"], { cwd: work, env: testEnv });
    run("/system/bin/linker64", [path.join(targetBin, "go"), "version"], { cwd: work, env: testEnv });
    run("/system/bin/linker64", [path.join(goRoot, "pkg/tool/android_arm64/compile"), "-V=full"], { cwd: work, env: testEnv });
  }

  const originals = filesUnder(original);
  const originalSet = new Set(originals);
  const required = new Set([
    "bin/go", "bin/gofmt",
    "src/syscall/exec_unix.go", "src/syscall/exec_linux.go", "src/runtime/runtime1.go",
  ]);
  for (const rel of originals) if (rel.startsWith("pkg/tool/android_arm64/")) required.add(rel);
  const records = [];
  for (const rel of originals) {
    const fromOriginal = path.join(original, rel);
    const built = rel === "bin/go" || rel === "bin/gofmt" ? path.join(targetBin, path.basename(rel)) : path.join(goRoot, rel);
    if (!fs.statSync(built, { throwIfNoEntry: false })?.isFile()) throw new Error(`重建后缺原包文件：${rel}`);
    const before = fs.readFileSync(fromOriginal), after = fs.readFileSync(built);
    if (before.equals(after)) {
      if (required.has(rel)) throw new Error(`关键文件没有变化，修复未生效：${rel}`);
      continue;
    }
    const archivePath = `usr/lib/go/${rel}`;
    const dest = path.join(out, archivePath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(built, dest);
    const mode = fs.statSync(fromOriginal).mode & 0o777;
    fs.chmodSync(dest, mode);
    records.push({ path: archivePath, originalSha256: sha(before), sha256: sha(after), size: after.length, mode });
  }
  const missing = [...required].filter((rel) => !records.some((r) => r.path === `usr/lib/go/${rel}`));
  if (missing.length) throw new Error(`overlay 缺关键文件：${missing.join(", ")}`);
  for (const r of records) {
    const rel = r.path.slice("usr/lib/go/".length);
    if (!originalSet.has(rel)) throw new Error(`overlay 不是原包替换项：${r.path}`);
    if (rel === "bin/go" || rel === "bin/gofmt" || rel.startsWith("pkg/tool/android_arm64/")) {
      const elf = fs.readFileSync(path.join(out, r.path));
      checkGoElf(rel, elf, work);
      const dynamic = capture("readelf", ["-d", path.join(out, r.path)]);
      // Android 内部链接也会写 INTERP=/system/bin/linker64；是否引入 libc 才是外部链接判据。
      if (/Shared library: \[libc\.so\]/.test(dynamic)) throw new Error(`意外变成外部链接：${r.path}`);
    }
  }
  const info = {
    format: 4, package: "golang", version: rec.version, goVersion: actualVersion, bootstrapVersion,
    debSha256: rec.sha256, patchSha256: hashFile(patchFile),
    goos: "android", goarch: "arm64", internalLink: true,
    runtimeArgvFix: "android-arm64-goargs-system-linker64",
    execveFallback: "android-arm64-eacces-system-linker64",
    files: records,
  };
  fs.writeFileSync(path.join(out, "rebuild-info.json"), JSON.stringify(info, null, 2) + "\n");
  succeeded = true;
  console.log(`✓ Go overlay：${records.length} 个替换文件，${(records.reduce((n, r) => n + r.size, 0) / 1048576).toFixed(1)} MiB`);
  console.log(`→ ${path.join(out, "rebuild-info.json")}`);
} finally {
  if (succeeded) fs.rmSync(work, { recursive: true, force: true });
  else console.error(`构建失败；现场保留在 ${work}`);
}
