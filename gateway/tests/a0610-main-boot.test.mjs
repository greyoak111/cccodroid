// 启动顺序（server.mjs）：端口拿到了才收上一任的运行标记（0.6.9 审计 195-T.2）
import "../gw/config.mjs";   // 放最前：没走 scripts/test.mjs（没有临时 home）就在这里拦下
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

const SERVER = new URL("../server.mjs", import.meta.url).pathname;
const home = fs.mkdtempSync(path.join(process.env.CCAPP_TMP, "boot-t2-"));
const busy = net.createServer();
after(() => { busy.close(); fs.rmSync(home, { recursive: true, force: true }); });
const sid = "0b0e0000-0000-4000-8000-000000000002";

test("端口被旧网关占着：重复拉起的这个退出，旧网关的运行标记原样不动", async () => {
  await new Promise((r) => busy.listen(0, "127.0.0.1", r));
  fs.mkdirSync(path.join(home, ".claude/projects/p"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude/projects/p", sid + ".jsonl"), "");
  const mark = path.join(home, "ccapp-run-mark.json");
  const body = JSON.stringify({ runs: [{ id: "r1", sessionId: sid, text: "一", startedAt: 1 }], queue: [{ id: "q1", sessionId: sid, message: "来" }] });
  fs.writeFileSync(mark, body);
  // 活跃网关自己的标记和一条已经到点的持久重试：没拿到端口的进程连恢复/排程都不能碰。
  const malformed = path.join(home, "ccapp-settings.json");
  fs.writeFileSync(malformed,"{");
  const flag = path.join(home, ".run-active"), next = path.join(home, "ccapp-sched-next");
  fs.writeFileSync(flag, String(process.pid));
  const schedBody = JSON.stringify({
    tasks: [{ id: "duplicate-boot-task", name: "n", prompt: "p", on: true, freq: { kind: "daily", time: "09:00" }, nextAt: Date.now() + 60000, busy: "run", session: "new", notify: "none" }],
    retries: [{ taskId: "duplicate-boot-task", at: Date.now() - 1000, attempt: 1, allowAutoOff: true, preserveOnce: false }],
    dailyBudget: 0, missed: [], pending: [], sids: [], lastTick: 0, allowLogin: false, spent: {}, monthly: {}, monthlySeeded: false,
  }, null, 2);
  fs.writeFileSync(path.join(home, "ccapp-sched.json"), schedBody);
  const env = { ...process.env, CCAPP_HOME: home, HOME: home, CCAPP_LOG: path.join(home, "gateway.log"), CCAPP_CLAUDE: path.join(home, "missing-claude") };
  delete env.NODE_TEST_CONTEXT; delete env.CCAPP_TEST;
  const child = spawn(process.execPath, [SERVER, String(busy.address().port)], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { out += d; });
  const code = await new Promise((r) => { const t = setTimeout(() => { child.kill("SIGKILL"); r("timeout"); }, 15000); child.on("exit", (c) => { clearTimeout(t); r(c); }); });
  assert.equal(code, 1, "应当因端口被占退出：\n" + out);
  assert.match(out, /监听失败/, out);
  assert.equal(fs.existsSync(mark) ? fs.readFileSync(mark, "utf8") : null, body, "旧网关的运行标记被改了：\n" + out);
  assert.equal(fs.readFileSync(malformed, "utf8"), "{");
  assert.equal(fs.existsSync(path.join(home, ".gateway-token")),false);
  assert.equal(fs.existsSync(path.join(home, ".cccodroid-gateway.lock")), false, "端口未抢到前不得在 HOME 落锁文件");
  assert.equal(fs.readFileSync(flag, "utf8"), String(process.pid), "重复网关不能改写活跃网关的 .run-active");
  assert.equal(fs.existsSync(next), false, "监听成功前不得恢复重试、重排闹钟或写 sched-next");
  assert.equal(fs.readFileSync(path.join(home, "ccapp-sched.json"), "utf8"), schedBody, "监听成功前不得改写调度账本");
});

test("不同端口争用同一已加锁 HOME：优雅退出码 1 且不导入业务状态或改盘", async (t) => {
  const { acquireHomeLease } = await import("../gw/home-lease.mjs");
  const lockedHome = fs.mkdtempSync(path.join(process.env.CCAPP_TMP, "boot-homelock-"));
  t.after(() => fs.rmSync(lockedHome, { recursive: true, force: true }));
  const mark = path.join(lockedHome, "ccapp-run-mark.json");
  const malformed = path.join(lockedHome, "ccapp-settings.json");
  fs.writeFileSync(mark, "keep-mark");
  fs.writeFileSync(malformed, "{");
  const lease = acquireHomeLease(lockedHome);
  t.after(() => lease.release());
  const env = { ...process.env, CCAPP_HOME: lockedHome, HOME: lockedHome, CCAPP_LOG: path.join(lockedHome, "gateway.log"), CCAPP_CLAUDE: path.join(lockedHome, "missing-claude") };
  delete env.NODE_TEST_CONTEXT; delete env.CCAPP_TEST;
  const child = spawn(process.execPath, [SERVER, "0"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { out += d; });
  const code = await new Promise((r) => { const timer = setTimeout(() => { child.kill("SIGKILL"); r("timeout"); }, 10000); child.on("exit", (c) => { clearTimeout(timer); r(c); }); });
  assert.equal(code, 1, out);
  assert.match(out, /HOME 目录独占锁获取失败\s+HOME_LOCK_BUSY/, out);
  assert.doesNotMatch(out, /at acquireHomeLease/, "锁忙应优雅报错退出，不抛未捕获调用栈");
  assert.equal(fs.readFileSync(mark, "utf8"), "keep-mark");
  assert.equal(fs.readFileSync(malformed, "utf8"), "{");
  assert.equal(fs.existsSync(path.join(lockedHome, ".gateway-token")), false);
});

test("端口冲突后收到 SIGTERM：未就绪网关的退出钩子也不能销掉活跃状态", async () => {
  const mark = path.join(home, "ccapp-run-mark.json"), intr = path.join(home, "ccapp-interrupted.json");
  const body = JSON.stringify({ runs: [{ id: "still-live", sessionId: sid, text: "活跃轮次", startedAt: 2 }], queue: [] });
  const staleIntr = JSON.stringify([{ id: "stale-filtered", sessionId: "missing-on-purpose", text: "旧卡" }]);
  fs.writeFileSync(mark, body); fs.writeFileSync(intr, staleIntr);
  const env = { ...process.env, CCAPP_HOME: home, HOME: home, CCAPP_LOG: path.join(home, "gateway.log"), CCAPP_CLAUDE: path.join(home, "missing-claude") };
  delete env.NODE_TEST_CONTEXT; delete env.CCAPP_TEST;
  const child = spawn(process.execPath, [SERVER, String(busy.address().port)], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { out += d; });
  const exited = new Promise((r) => child.once("exit", r));
  for (let i = 0; i < 500 && !out.includes("监听失败") && child.exitCode == null; i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(out, /监听失败/, out);
  child.kill("SIGTERM");
  const code = await Promise.race([exited, new Promise((r) => { const timer = setTimeout(() => r("timeout"), 5000); timer.unref(); })]);
  assert.equal(code, 0, "应在 EADDRINUSE 后走 SIGTERM 路径：" + out);
  assert.equal(fs.existsSync(mark) ? fs.readFileSync(mark, "utf8") : null, body, "未就绪退出钩子删了活跃运行标记");
  assert.equal(fs.existsSync(intr) ? fs.readFileSync(intr, "utf8") : null, staleIntr, "未就绪退出钩子删了既有中断记录");
});

test("监听后延迟加载模块被安装清单拒绝，保持退出码 3 且不恢复", {timeout: 10000}, async t => {
  const { createHash } = await import("node:crypto");
  const root = fs.mkdtempSync(path.join(home, "files-"));
  fs.mkdirSync(path.join(root, "gw"));
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  let files = "";
  for (const name of ["server.mjs", "gw/config.mjs", "gw/home-lease.mjs", "gw/index.mjs"]) {
    const data = fs.readFileSync(path.join(path.dirname(SERVER), name));
    files += sha(data) + " " + name + "\n";
    fs.writeFileSync(path.join(root, name), data);
  }
  fs.writeFileSync(path.join(root, "FILES"), files);
  fs.writeFileSync(path.join(root, "gw/index.mjs"), "process.exit(99)");
  const mark = path.join(home, "ccapp-run-mark.json");
  fs.writeFileSync(mark, "intact");
  const env = { ...process.env, HOME:home, CCAPP_HOME:home, CCAPP_FILES_SHA:sha(files) };
  delete env.NODE_TEST_CONTEXT;
  delete env.CCAPP_TEST;
  const boot = fs.readFileSync(new URL("../boot.mjs", import.meta.url), "utf8");
  const child = spawn(process.execPath, ["--input-type=module", "-e", boot, root, "0"], {env, stdio:["ignore","ignore","pipe"]});
  t.after(() => child.kill());
  let diagnostics = "";
  child.stderr.on("data", d => { diagnostics += d; });
  assert.equal(await new Promise(resolve => child.once("exit", resolve)), 3, diagnostics);
  assert.match(diagnostics, /gw\/index\.mjs/);
  assert.equal(fs.readFileSync(mark, "utf8"), "intact");
});
