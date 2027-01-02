import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { refreshLoaderBin } from "../gw/loader-bin.mjs";

function goFixture(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "go-entry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prefix = path.join(dir, "tool kit"), root = path.join(prefix, "lib/go");
  const pre = path.join(dir, "app/pre"), script = path.join(pre, "go");
  const real = path.join(root, "bin/go"), fallback = path.join(prefix, "bin/go");
  for (const d of [pre, path.dirname(real), path.dirname(fallback), path.join(root, "pkg/tool")]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const source = new URL("../../android/assets/pre/go", import.meta.url);
  assert.ok(fs.statSync(source).mode & 0o111, "pre/go 必须可执行");
  // 桌面测试只替换 Android 专有的解释器与加载器路径。
  fs.writeFileSync(script, fs.readFileSync(source, "utf8")
    .replace("#!/system/bin/sh", "#!/bin/sh").replaceAll("/system/bin/linker64", '"$PREFIX/linker64"'), { mode: 0o755 });
  fs.writeFileSync(path.join(prefix, "linker64"), '#!/bin/sh\necho linked\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(real, '#!/bin/sh\nprintf "%s\\n" "$0" "$GOROOT" "$@"\n', { mode: 0o755 });
  const env = { PREFIX: prefix, PATH: [pre, path.dirname(fallback), "/usr/bin", "/bin"].join(":") };
  const run = (vars, command = script) => spawnSync(command, ["run", "a b.go"], {
    env: { ...env, ...vars }, encoding: "utf8", timeout: 3000,
  });
  return { dir, prefix, root, script, real, fallback, env, run };
}

test("pre/go：direct 与 loader 均保留用户 GOROOT 和参数，缺少工具时退出 127", (t) => {
  const { root, real, fallback, script, run } = goFixture(t);
  fs.writeFileSync(fallback, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  for (const CCAPP_EXEC of ["direct", "loader"]) {
    for (const GOROOT of [undefined, "/custom/go"]) {
      const r = run({ CCAPP_EXEC, GOROOT });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, (CCAPP_EXEC === "loader" ? "linked\n" : "") + `${real}\n${GOROOT || root}\nrun\na b.go\n`);
    }
  }
  assert.equal(run({ CCAPP_EXEC: "loader", LD_PRELOAD: " " }).stdout, `${real}\n${root}\nrun\na b.go\n`,
    "已有预加载环境时不再显式调用 linker64");
  fs.renameSync(real, fallback);
  assert.equal(run({}).stdout, `${fallback}\n${root}\nrun\na b.go\n`);
  fs.rmdirSync(path.join(root, "pkg/tool"));
  assert.equal(run({}).stdout, `${fallback}\n\nrun\na b.go\n`, "没有 pkg/tool 时不注入 GOROOT");
  fs.unlinkSync(fallback);
  for (const CCAPP_EXEC of ["direct", "loader"]) {
    const r = run({ CCAPP_EXEC });
    assert.equal(r.status, 127);
    assert.match(r.stderr, /Go 语言模块/);
  }
  fs.symlinkSync(script, fallback);
  assert.equal(run({}).status, 127, "回退路径不能指向 pre/go 自身");
});

test("loader-bin/go：libccrun 解析到 pre/go，回退链接指向加载器时不递归", (t) => {
  const cc = process.env.CC || "clang";
  if (spawnSync(cc, ["--version"]).status !== 0) return t.skip("无可用 C 编译器");
  const { dir, prefix, root, env, real, fallback, run } = goFixture(t);
  const loader = path.join(dir, "loader-bin"), runner = path.join(dir, "libccrun.so");
  const source = fileURLToPath(new URL("../../android/native/loader-run.c", import.meta.url));
  const built = spawnSync(cc, ["-o", runner, source], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
  const vars = {
    CCAPP_EXEC: "loader", CCAPP_BIN: path.join(dir, "app/bin"), CCAPP_PREFIX: prefix,
    CCAPP_LOADER_BIN: loader, CCAPP_LOADER_RUN: runner, PATH: loader + ":" + env.PATH,
  };
  assert.equal(refreshLoaderBin(vars), loader);
  const entry = path.join(loader, "go");
  assert.equal(fs.readlinkSync(entry), runner);
  const r = run(vars, entry);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `linked\n${real}\n${root}\nrun\na b.go\n`);
  fs.unlinkSync(real);
  fs.symlinkSync(entry, fallback);
  assert.equal(run(vars, entry).status, 127);
});
