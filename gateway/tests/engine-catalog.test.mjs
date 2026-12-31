import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { CFG } from "../gw/config.mjs";
import { TOKEN, denyReason } from "../gw/access.mjs";
import { NEXT } from "../gw/http.mjs";
import { routeFeedback } from "../gw/feedback.mjs";
import { defaultRegistry, HarnessRegistry } from "../gw/harness-registry.mjs";
import { engineCatalog } from "../gw/engine-catalog.mjs";
import { elf } from "./fixtures/launch-elf.mjs";
import "../gw/run.mjs"; // 按网关的装配路径注册两个内建驱动，不启动网关。

const libs = ["libldlinux.so", "libccenosys.so", "libccexecshim.so", "libccexecshimb.so", "libccnodump.so", "libccrun.so"];
const secret = "PRIVATE-CATALOG-CANARY";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(CFG.workspace, "engine-catalog-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const usr = root + "/usr", native = root + "/apk", bin = root + "/loader-bin";
  const home = root + "/home", claude = home + "/claude", ld = native + "/libldlinux.so";
  const manifest = usr + "/libexec/devkit/modules.json";
  const names = ["node", "python3", "git", "rg", "llama-server", "bash", "sh", "xdg-open", "termux-open-url"];
  for (const dir of [native, bin, home, usr + "/bin", usr + "/lib", usr + "/glibc/lib", path.dirname(manifest)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const write = (file, body) => fs.writeFileSync(file, body, { mode: 0o755 });
  for (const lib of libs) write(native + "/" + lib, elf(true));
  for (const name of names) {
    write(usr + "/bin/" + name, elf(false));
    fs.symlinkSync(native + "/libccrun.so", bin + "/" + name);
  }
  write(usr + "/glibc/lib/ld-linux-aarch64.so.1", elf(true));
  write(usr + "/glibc/lib/libc.so.6", elf(true));
  write(usr + "/lib/libtermux-exec-linker-ld-preload.so", elf(false));
  write(claude, elf(true));
  write(manifest, JSON.stringify({ modules: [{ kind: "base", id: "base", dir: "libexec/devkit",
    packages: [{ name: "nodejs", version: "26.15.1" }, { name: "git", version: secret + "/invalid" }] }] }));
  const env = Object.freeze({
    CCAPP_TARGET_SDK: "36", CCAPP_EXEC: "loader", CCAPP_RUNTIME: root, CCAPP_HOME: home, HOME: home,
    CCAPP_PREFIX: usr, CCAPP_CLAUDE: claude, CCAPP_NATIVE_LIB: native, CCAPP_LD: ld, CCAPP_LOADER: ld,
    CCAPP_GW_LOADER: ld, CCAPP_GW_GLIBC_LIB: usr + "/glibc/lib", CCAPP_GLIBC_LIB: usr + "/glibc/lib",
    CCAPP_GLIBC_PRELOAD: ["libccenosys.so", "libccexecshim.so", "libccnodump.so"].map(f => native + "/" + f).join(":"),
    CCAPP_BIONIC_PRELOAD: native + "/libccexecshimb.so:" + usr + "/lib/libtermux-exec-linker-ld-preload.so",
    CCAPP_LOADER_RUN: native + "/libccrun.so", CCAPP_LOADER_BIN: bin, ANTHROPIC_API_KEY: secret,
  });
  return { root, bin, manifest, env };
}

// 同时拦截命名导入和默认导入。即使探针吞掉错误，调用记录也会让测试失败。
async function readOnly(t, fn) {
  const attempts = [], hooks = [];
  const block = (obj, key) => hooks.push(t.mock.method(obj, key, () => {
    attempts.push(key);
    throw new Error("unexpected side effect: " + key);
  }));
  block(globalThis, "fetch");
  block(net.Socket.prototype, "connect");
  for (const k of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) block(childProcess, k);
  for (const k of ["writeFileSync", "mkdirSync", "renameSync", "unlinkSync", "symlinkSync", "rmSync"]) block(fs, k);
  syncBuiltinESMExports();
  try { return await fn(); }
  finally {
    for (const hook of hooks) hook.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(attempts, []);
  }
}

test("离线目录按 ABI 和当前文件报告宿主、工具与驱动，过滤路径、异常和探针私有字段", async t => {
  const { root, env } = fixture(t);
  const registry = new HarnessRegistry(defaultRegistry.ids().map(id => ({
    ...defaultRegistry.require(id),
    probe() {
      if (id === "local") throw new Error(secret);
      return { available: true, token: secret, home: env.HOME };
    },
  })));
  const data = await readOnly(t, () => engineCatalog({ env, registry }));
  assert.ok(!JSON.stringify(data).includes(root));
  assert.ok(!JSON.stringify(data).includes(secret));
  const { targetSdk, execMode, nativeLib, loaderBin, devkit } = data.runtime;
  assert.equal(targetSdk, 36);
  assert.equal(execMode, "loader");
  for (const lib of libs) assert.equal(nativeLib[lib], true, lib);
  assert.equal(loaderBin.required, true);
  assert.equal(loaderBin.healthy, true);
  for (const tool of ["node", "python3", "git", "rg", "glibc"]) {
    assert.equal(devkit[tool].ready, true, tool);
    assert.ok(devkit[tool].path);
  }
  assert.equal(devkit.node.version, "26.15.1");
  const claude = data.engines.find(e => e.id === "claude-code"), local = data.engines.find(e => e.id === "local");
  assert.equal(claude.probe.available, true);
  assert.equal(claude.entry.exists, true);
  assert.equal(claude.entry.kind, "glibc-dynamic");
  assert.equal(claude.entry.profile, "glibc-loader");
  assert.equal(local.probe.available, false);
  assert.equal(local.entry.kind, "bionic-pie");
  assert.equal(local.entry.profile, "bionic-loader");
});

test("读取时重新检查所有跳板，保留非 bash 悬链、缺失项与坏清单原状", async t => {
  const { bin, manifest, env } = fixture(t);
  const scan = () => readOnly(t, () => engineCatalog({ env }));
  assert.equal((await scan()).runtime.loaderBin.healthy, true);
  const old = "/old/" + secret + "/libccrun.so";
  fs.unlinkSync(bin + "/git");
  fs.symlinkSync(old, bin + "/git");
  fs.unlinkSync(bin + "/sh");
  fs.writeFileSync(manifest, "{bad");
  fs.writeFileSync(env.CCAPP_CLAUDE, elf(false));
  const data = await scan(), { loaderBin, devkit } = data.runtime;
  assert.equal(loaderBin.healthy, false);
  assert.ok(loaderBin.stale >= 1 && loaderBin.missing >= 1);
  assert.equal(devkit.node.version, null);
  assert.equal(data.engines.find(e => e.id === "claude-code").entry.matched, false);
  assert.ok(!JSON.stringify(data).includes(secret));
  assert.equal(fs.readlinkSync(bin + "/git"), old);
  assert.equal(fs.existsSync(bin + "/sh"), false);
  assert.equal(fs.readFileSync(manifest, "utf8"), "{bad");
  const direct = await engineCatalog({ env: { ...env, CCAPP_EXEC: "direct", CCAPP_TARGET_SDK: "28" } });
  assert.equal(direct.runtime.execMode, "direct");
  assert.equal(direct.runtime.loaderBin.required, false);
  assert.equal(direct.engines.find(e => e.id === "local").entry.profile, "direct");
});

test("GET /api/engines 与 env-facts 同一鉴权路径，限读，返回实际注册驱动的能力与 probe", async t => {
  const host = "127.0.0.1:" + CFG.port;
  const u = new URL("http://" + host + "/api/engines");
  async function dispatch(headers, method = "GET") {
    const req = { method, url: u.pathname, headers: { host, ...headers } };
    const deny = denyReason(req, u);
    if (deny) return { status: deny };
    const res = { req, setHeader() {}, writeHead(status) { this.status = status; }, end(buf) { this.body = JSON.parse(buf); } };
    if (await routeFeedback(req, res, u, u.pathname) === NEXT) return { status: 404 };
    return res;
  }
  const auth = { "x-cc-token": TOKEN };
  assert.equal((await dispatch({})).status, 403);
  assert.equal((await dispatch({ ...auth, origin: "https://example.invalid" })).status, 403);
  assert.equal((await dispatch(auth, "POST")).status, 404);
  const { status, body } = await readOnly(t, () => dispatch(auth));
  assert.equal(status, 200);
  assert.ok(!JSON.stringify(body).includes(TOKEN));
  assert.deepEqual(body.engines.map(e => e.id).sort(), ["claude-code", "local"]);
  for (const e of body.engines) {
    assert.equal(e.probe.available, (await defaultRegistry.require(e.id).probe()).available);
    assert.equal(e.traits.usageReceipts, true);
    assert.equal(e.traits.readOnlyReview, e.id === "local");
    assert.equal(e.traits.liveInput, e.id === "claude-code");
  }
  assert.equal(defaultRegistry.activeCount, 0);
});

test("网关在首个 HTTP 请求前完成升级重链，GET 受鉴权且不会修复后续损坏", { timeout: 12000 }, async t => {
  const { root, bin, env } = fixture(t);
  const link = bin + "/git", old = root + "/previous/libccrun.so";
  fs.unlinkSync(link);
  fs.symlinkSync(old, link);
  const probe = net.createServer();
  await new Promise((resolve, reject) => probe.on("error", reject).listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const server = new URL("../server.mjs", import.meta.url);
  const boot = "import net from 'node:net';" +
    "globalThis.fetch = net.Socket.prototype.connect = () => { throw new Error('offline fixture'); };" +
    "await import(" + JSON.stringify(server.href) + "); process.stdout.write('fixture-ready')";
  const child = childProcess.spawn(process.execPath, ["--input-type=module", "-e", boot], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, PATH: process.env.PATH, CCAPP_TEST: "1", CCAPP_PORT: String(port), CCAPP_UI_HOST: "127.0.0.1",
      CCAPP_WORKSPACE: root + "/work", CCAPP_LOG: root + "/gateway.log" },
  });
  const exited = new Promise(resolve => child.once("exit", resolve));
  let output = "";
  child.stdout.on("data", b => { output += b; });
  child.stderr.on("data", b => { output += b; });
  try {
    const until = Date.now() + 8000;
    while (!output.includes("fixture-ready") && child.exitCode === null && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.match(output, /fixture-ready/, output);
    assert.equal(fs.readlinkSync(link), env.CCAPP_LOADER_RUN);
    const url = "http://127.0.0.1:" + port + "/api/engines";
    const headers = { "x-cc-token": fs.readFileSync(env.HOME + "/.gateway-token", "utf8").trim() };
    assert.equal((await fetch(url)).status, 403);
    assert.equal((await fetch(url, { headers, method: "POST" })).status, 404);
    fs.unlinkSync(link);
    fs.symlinkSync(old, link);
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const data = await response.json();
    assert.equal(data.runtime.loaderBin.healthy, false);
    assert.equal(fs.readlinkSync(link), old);
    assert.deepEqual(data.engines.map(e => e.id), ["claude-code", "local"]);
    assert.ok(!JSON.stringify(data).includes(root));
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
});
