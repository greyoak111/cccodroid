// 私有备份的网页/网关边界：只转 export|import，密码、密钥、路径等字段必须被丢弃。
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import fs from "node:fs";
import vm from "node:vm";
import { routeDevside } from "../gw/devside.mjs";

test("private_backup 只转模式，密码和任意私有路径不经过原生 socket", async (t) => {
  const calls = [];
  const original = process.env.CCAPP_PRIV_SOCK;
  const sock = path.join(process.env.CCAPP_TMP, "private-backup.sock");
  process.env.CCAPP_PRIV_SOCK = sock;
  t.after(() => { if (original === undefined) delete process.env.CCAPP_PRIV_SOCK; else process.env.CCAPP_PRIV_SOCK = original; });
  const app = net.createServer((client) => {
    client.setEncoding("utf8"); let input = "";
    client.on("data", (chunk) => {
      input += chunk; if (!input.includes("\n")) return;
      const request = JSON.parse(input); calls.push(request);
      client.end(JSON.stringify({ ok: true, asked: true }) + "\n");
    });
  });
  await new Promise((ok) => app.listen(sock, ok)); t.after(() => app.close());
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://localhost"); await routeDevside(req, res, u, u.pathname);
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok)); t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/app/private_backup`;
  const post = (body) => fetch(url, { method: "POST", body: JSON.stringify(body) });

  for (const body of [{}, { mode: "delete" }, { mode: 1 }]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(calls, []);
  for (const mode of ["export", "import"]) {
    const r = await post({ mode, password: mode === "export" ? 42 : "must-not-cross-the-gateway", apiKey: "fake", path: "/data/private" });
    assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: true, asked: true });
  }
  assert.deepEqual(calls, [{ op: "private_backup", mode: "export" }, { op: "private_backup", mode: "import" }]);
});

test("排障页按钮只发模式，原生结果按纯文本显示且进度能驱动按钮", async () => {
  const file = new URL("../web/app/08-extensions.js", import.meta.url);
  const src = fs.readFileSync(file, "utf8"), start = src.indexOf("  // 私有备份：");
  const end = src.indexOf("\n  // 到 GitHub 反馈", start);
  assert.ok(start >= 0 && end > start, "找不到私有备份界面块");
  const els = new Map(), listeners = new Map(), posts = [];
  const el = (id) => {
    if (!els.has(id)) els.set(id, { id, disabled: false, textContent: "", innerHTML: "unchanged",
      classList: { toggle() {} }, addEventListener(ev, fn) { listeners.set(id + ":" + ev, fn); } });
    return els.get(id);
  };
  const box = {
    console, setTimeout, clearTimeout,
    window: { addEventListener(ev, fn) { listeners.set("window:" + ev, fn); } },
    $: el, toast() {}, fmtSize: (n) => n + " B",
    t: (s, v = {}) => s.replace(/\{(\w+)\}/g, (m, k) => String(v[k] ?? m)),
    post: async (url, body) => { posts.push({ url, body: JSON.parse(JSON.stringify(body)) }); return { ok: true, asked: true }; },
  };
  vm.runInNewContext(src.slice(start, end), box);
  await listeners.get("btn-private-export:click")();
  await listeners.get("btn-private-import:click")();
  assert.deepEqual(posts, [
    { url: "/api/app/private_backup", body: { mode: "export" } },
    { url: "/api/app/private_backup", body: { mode: "import" } },
  ]);
  const event = listeners.get("window:ccapp-backup");
  event({ detail: { value: JSON.stringify({ running: true, mode: "export", stage: "copy", files: 2, totalFiles: 9, bytes: 20, totalBytes: 100 }) } });
  assert.match(el("private-backup-state").textContent, /2\/9/);
  assert.equal(el("btn-private-import").disabled, true);
  const hostile = "<img src=x onerror=globalThis.pwned=1>";
  event({ detail: { value: JSON.stringify({ running: false, mode: "import", ok: false, message: hostile }) } });
  assert.ok(el("private-backup-state").textContent.includes(hostile));
  assert.equal(el("private-backup-state").innerHTML, "unchanged");
  assert.equal(box.pwned, undefined);
  assert.equal(el("btn-private-import").disabled, false);
});

test("最终恢复切换只在独立进程，启动恢复先于任何首选项读取", () => {
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
  const main = read("../../android/java/cc/codroid/PrivateBackup.java");
  const service = read("../../android/java/cc/codroid/PrivateBackupService.java");
  const activity = read("../../android/java/cc/codroid/MainActivity.java");
  const gateway = read("../../android/java/cc/codroid/GatewayService.java");
  const manifest = read("../../android/AndroidManifest.xml");
  assert.ok(!main.includes("PrivateBackupStore.commit("), "主进程不得直接提交恢复");
  assert.ok(main.includes("startForegroundService(service)") && main.includes("putBinder"));
  assert.ok(main.includes("p.exportName + \".part\"") && main.includes("DocumentsContract.renameDocument"));
  assert.ok(service.includes("death.linkToDeath") && service.includes("PrivateBackupStore.commitLocked(work, null)"));
  assert.ok(service.includes("PrivateBackupStore.withLock(root") && service.includes("killProcess"));
  assert.ok(service.includes("START_NOT_STICKY") && service.includes("relaunch.send()"));
  assert.match(manifest, /android:name="\.PrivateBackupService"[\s\S]*?android:process=":privatebackup"[\s\S]*?android:exported="false"/);
  for (const src of [activity, gateway]) {
    const recover = src.indexOf("PrivateBackup.recoverAtStartup"), tr = src.indexOf("Tr.init(");
    assert.ok(recover >= 0 && tr > recover, "Tr.init 不得先于事务恢复");
  }
  assert.ok(activity.indexOf("PrivateBackup.recoverAtStartup") < activity.indexOf("setTheme(uiDark() ?"));
  assert.ok(gateway.includes("pending && !PrivateBackup.committedOnly(this)"), "活动事务仍须阻断网关");
  assert.ok(gateway.includes("boolean retained = pending;") && gateway.includes("if (!pending)"),
    "仅留底待迁移时不得再次等恢复锁");
  assert.equal(activity.split("pending = getIntent()").length - 1, 1, "恢复完成不得覆盖等待期间的新 Intent");
  assert.ok(activity.includes("if (backupRecoveryInFlight) { pending = i; return; }"));
  assert.ok(activity.includes("if (backupRecoveryInFlight) { backupRecoveryResumed = true; return; }"));
  assert.ok(activity.includes("if (backupRecoveryResumed) { backupRecoveryResumed = false; resumeAfterBackupRecovery(); }"));
  assert.equal(activity.split("if (backupRecoveryInFlight) { backupRecoveryResumed = false; super.on").length - 1, 2,
    "等待页 onPause/onStop 都不得提前构造数据组件");
});

test("原生备份文案在九组 Android 词典中都实际存在，占位符不丢", () => {
  const java = ["PrivateBackup.java", "PrivateBackupService.java"]
    .map((name) => fs.readFileSync(new URL(`../../android/java/cc/codroid/${name}`, import.meta.url), "utf8")).join("\n");
  const required = new Set();
  for (const m of java.matchAll(/Tr\.[tf]\(([\s\S]*?)\)/g))
    for (const s of m[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      const value = s[1]; if (/\p{Script=Han}/u.test(value)) required.add(value);
    }
  required.add("上次私有备份恢复没有完成，自动回滚也失败了。为避免带着半新半旧的数据运行，应用已停止启动。请保留数据并导出诊断信息，不要反复尝试导入。");
  assert.ok(required.size >= 29, `实际抽到 ${required.size} 个原生键`);
  for (const lang of ["en", "zh-Hant", "fr", "es", "ru", "ar", "ja", "ko", "id"]) {
    const dict = JSON.parse(fs.readFileSync(new URL(`../../android/assets/i18n/java-${lang}.json`, import.meta.url), "utf8"));
    for (const key of required) {
      assert.equal(typeof dict[key], "string", `${lang} 缺 ${key}`);
      assert.ok(dict[key].length > 0, `${lang} 空译 ${key}`);
      const want = [...key.matchAll(/\{\d+\}/g)].map((x) => x[0]).sort();
      const got = [...dict[key].matchAll(/\{\d+\}/g)].map((x) => x[0]).sort();
      assert.deepEqual(got, want, `${lang} 占位符不符 ${key}`);
    }
  }
});
