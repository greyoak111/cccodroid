import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { CFG, PATHS, PREFIX, log, tz } from "./config.mjs";
import { ledger } from "./agy.mjs";
import { onSealUnknown } from "./agyseal.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { ghProxyEnabled } from "./pget.mjs";
import { SETTINGS, saveSettings } from "./settings-store.mjs";
import { writeAtomic } from "./statefile.mjs";
import { termEnv } from "./terminal.mjs";
import { ccMem, privCall } from "./usage.mjs";

// ── 开发端（非 cccodroid 布局）：没有 Java 那一层，更新和 Shizuku 状态由网关自己做 ──────────
const DEV_UPD_FILE = path.join(CFG.home, "ccapp-update.json");
const AGY_MANIFEST_BASE = (process.env.AGY_MANIFEST_BASE || "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests").replace(/\/+$/, "");

function detectPlat() {
  if (process.env.AGY_PLATFORM) return process.env.AGY_PLATFORM;
  if (process.platform === "android" || fs.existsSync("/system/bin/linker64")) return "android_arm64";
  const archMap = { x64: "amd64", arm64: "arm64" };
  const osMap = { win32: "windows", linux: "linux", darwin: "darwin" };
  const o = osMap[process.platform] || process.platform;
  const a = archMap[process.arch] || process.arch;
  return `${o}_${a}`;
}

const devUpd = {
  auto: true, channel: "stable", lastCheck: 0, lastAutoCheck: 0, checkedOnce: false, checking: false, error: "",
  agy: { id: "agy", name: "Antigravity CLI", current: "", latest: "", state: "unknown", message: "", done: 0, total: 0 },
};

try {
  const disk = JSON.parse(fs.readFileSync(DEV_UPD_FILE, "utf8"));
  if (disk && typeof disk === "object" && !Array.isArray(disk)) {
    const defAgy = { ...devUpd.agy };
    if (typeof disk.auto === "boolean") devUpd.auto = disk.auto;
    if (disk.channel === "stable" || disk.channel === "latest") devUpd.channel = disk.channel;
    if (Number.isFinite(Number(disk.lastCheck))) devUpd.lastCheck = Number(disk.lastCheck);
    if (Number.isFinite(Number(disk.lastAutoCheck))) devUpd.lastAutoCheck = Number(disk.lastAutoCheck);
    const c = disk.agy || disk.claude;
    if (c && typeof c === "object" && !Array.isArray(c)) {
      devUpd.agy = {
        ...defAgy,
        current: typeof c.current === "string" ? c.current : "",
        latest: typeof c.latest === "string" ? c.latest : "",
        state: typeof c.state === "string" && c.state !== "installing" ? c.state : "unknown",
        message: typeof c.message === "string" ? c.message : "",
      };
    }
  }
} catch {}

const devUpdSave = () => {
  try {
    const { checkedOnce: _co, ...disk } = devUpd;
    return writeAtomic(DEV_UPD_FILE, JSON.stringify(disk), { mode: 0o600 });
  } catch { return false; }
};

const cmpVer = (a, b) => {
  const x = String(a).split(/[^0-9]+/).map(Number), y = String(b).split(/[^0-9]+/).map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
};

function agyVersionOf(bin) {
  return new Promise((ok) => {
    if (!bin || !fs.existsSync(bin)) return ok("");
    const useLinker = process.env.CCAPP_EXEC === "loader" && fs.existsSync("/system/bin/linker64");
    const cmd = useLinker ? "/system/bin/linker64" : bin;
    const args = useLinker ? [bin, "--version"] : ["--version"];
    execFile(cmd, args, { timeout: 25000, env: { ...process.env, HOME: CFG.home } }, (e, out) => {
      const m = String(out || "").match(/\d+\.\d+\.\d+/);
      ok(m ? m[0] : "");
    });
  });
}

async function fetchAgyManifest() {
  const plat = detectPlat();
  const url = process.env.AGY_MANIFEST_URL || `${AGY_MANIFEST_BASE}/${plat}.json`;
  let r;
  for (let i = 0; i < 2; i++) {
    try {
      r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      break;
    } catch (e) {
      if (i === 1) throw e;
      await new Promise((res) => setTimeout(res, 500));
    }
  }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (!j || !/^\d+\.\d+\.\d+/.test(j.version || "") || !/^[0-9a-f]{128}$/i.test(j.sha512 || "") || typeof j.url !== "string") {
    throw new Error(tz("Antigravity 更新清单格式不对"));
  }
  return { version: j.version.trim(), url: j.url, sha512: j.sha512.toLowerCase(), plat };
}

let devUpdAgain = false;
let devUpdAgainAuto = false;
async function devUpdCheck(manual = true) {
  if (devUpd.checking) { devUpdAgain = true; if (!manual) devUpdAgainAuto = true; return; }
  devUpd.checking = true; devUpd.error = "";
  const c = devUpd.agy;
  try {
    if (!c.current || c.state !== "installing") c.current = await agyVersionOf(PATHS.agy);
    const man = await fetchAgyManifest();
    c.latest = man.version;
    if (c.state !== "installing") {
      const d = cmpVer(man.version, c.current);
      c.state = d === 0 ? "uptodate" : d > 0 || !c.current ? "available" : "uptodate";
      c.message = "";
    }
    devUpd.lastCheck = Date.now();
    if (!manual) devUpd.lastAutoCheck = devUpd.lastCheck;
  } catch (e) {
    devUpd.error = tz("连不上 Antigravity 更新源：{err}", { err: e.message });
  } finally {
    if (!devUpdAgain) devUpd.checkedOnce = true;
    devUpd.checking = false; devUpdSave();
    if (devUpdAgain) {
      const nextManual = !devUpdAgainAuto;
      devUpdAgain = false; devUpdAgainAuto = false;
      setImmediate(() => devUpdCheck(nextManual));
    }
  }
}

async function devUpdInstall(ver) {
  const c = devUpd.agy;
  if (c.state === "installing") return;
  c.state = "installing"; c.message = ""; c.done = 0; c.total = 0;
  try {
    const installJs = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "android", "assets", "scripts", "install-agy.mjs");
    const script = process.env.CCAPP_BIN && fs.existsSync(path.join(process.env.CCAPP_BIN, "..", "scripts", "install-agy.mjs"))
      ? path.join(process.env.CCAPP_BIN, "..", "scripts", "install-agy.mjs")
      : installJs;
    const targetVer = (ver && String(ver).trim()) || c.latest || "latest";
    await new Promise((resolve, reject) => {
      const ch = execFile(process.execPath, [script, targetVer], { env: { ...process.env, HOME: CFG.home, USERPROFILE: CFG.home }, timeout: 600000 }, (e, out, err) => {
        if (e) reject(new Error(String(err || out || e.message).slice(0, 300)));
        else resolve();
      });
      ch.stdout?.on("data", (d) => {
        for (const l of String(d).split("\n")) {
          const m = /^@progress (\d+) (\d+)/.exec(l.trim());
          if (m) { c.done = +m[1]; c.total = +m[2]; }
        }
      });
    });
    c.current = await agyVersionOf(PATHS.agy);
    c.state = "uptodate";
    c.message = tz("已更新到 {v}（下一轮对话起生效）", { v: c.current });
    log(`Antigravity 已更新 → ${c.current}`);
  } catch (e) {
    c.state = "error";
    c.message = e.message;
  } finally { devUpdSave(); }
}

function devUpdStatus() {
  const { agy, ...rest } = devUpd;
  return { ok: true, ...rest, ghProxy: ghProxyEnabled(), items: [agy] };
}

if (!PREFIX) {
  const tick = async () => {
    if (devUpd.auto && Date.now() - (devUpd.lastAutoCheck || 0) >= 6 * 3600_000) {
      await devUpdCheck(false);
      if (devUpd.auto && devUpd.agy.state === "available") devUpdInstall();
    } else if (!devUpd.checkedOnce) {
      await devUpdCheck(true);
    }
  };
  setTimeout(tick, 60_000).unref?.();
  setInterval(tick, 30 * 60_000).unref?.();
}

// cccodroid 启动后定期复核 agy 校验
if (PREFIX && process.env.CCAPP_BIN) {
  const dest = path.join(CFG.home, ".local", "share", "cccodroid", "agy", "versions");
  const script = path.join(process.env.CCAPP_BIN, "..", "scripts", "install-agy.mjs");
  let rechecking = false;
  const recheck = () => {
    if (rechecking) return;
    let pending = false;
    try {
      pending = fs.existsSync(path.join(CFG.home, ".local/share/cccodroid/agy/current/agy")) &&
        (!fs.existsSync(path.join(fs.realpathSync(path.join(CFG.home, ".local/share/cccodroid/agy/current")), ".seal.json")) ||
          fs.readdirSync(dest).some((d) => fs.existsSync(path.join(dest, d, ".mismatch"))));
    } catch {}
    if (!pending || !fs.existsSync(script)) return;
    rechecking = true;
    execFile(path.join(PREFIX, "bin", "node"), [script, "--recheck"], { env: termEnv(), timeout: 600000 }, (e, out) => {
      rechecking = false;
      const msg = String(out || "").trim();
      if (msg) log("[agy 校验] " + msg.replace(/\n/g, "；"));
      if (e) ledger("verify", false, "Antigravity 与官方清单不符", msg);
      else if (msg) ledger("verify", true, "Antigravity 已按官方清单校验", msg);
    });
  };
  setTimeout(recheck, 120_000).unref?.();
  setInterval(recheck, 6 * 3600_000).unref?.();
  let lastAsk = 0;
  onSealUnknown(() => { if (Date.now() - lastAsk < 60_000) return; lastAsk = Date.now(); setTimeout(recheck, 1000).unref?.(); });
}

export function devPrivStatus() {
  return new Promise((ok) => {
    execFile("priv", ["id -u"], { timeout: 8000, env: process.env }, (e, out, err) => {
      const uid = String(out || "").trim();
      if (uid === "2000" || uid === "0") return ok({ state: "ok", installed: true, running: true, granted: true, uid: +uid, wireless: false, paired: true, dev: true });
      const msg = String(err || out || (e && e.message) || "").trim();
      ok({
        state: /not running|binder|没在运行|isn't running/i.test(msg) ? "not_running" : "no_permission",
        installed: true, running: false, granted: false, wireless: false, paired: true, dev: true, message: msg.slice(0, 200),
      });
    });
  });
}

async function devApp(op, b) {
  if (op === "upd_status") {
    if (!devUpd.agy.current) devUpd.agy.current = await agyVersionOf(PATHS.agy);
    return devUpdStatus();
  }
  if (op === "upd_check") { await devUpdCheck(); return devUpdStatus(); }
  if (op === "upd_set") {
    if (typeof b.auto === "boolean") devUpd.auto = b.auto;
    if (typeof b.ghProxy === "boolean") { SETTINGS.ghProxy = b.ghProxy; saveSettings(); }
    devUpdSave();
    return devUpdStatus();
  }
  if (op === "upd_apply") {
    if (b.item !== "agy" && b.item !== "claude") return { ok: false, message: tz("开发端只更新 Antigravity CLI") };
    devUpdInstall(b.version);
    return { ok: true, message: tz("开始更新 Antigravity CLI") };
  }
  return { ok: false, message: tz("开发端不支持：{op}", { op }) };
}

let agyVerCache = { at: 0, data: null };
async function agyVersions(force) {
  if (!force && agyVerCache.data && Date.now() - agyVerCache.at < 300e3) return agyVerCache.data;
  try {
    const m = await fetchAgyManifest();
    const data = { ok: true, versions: [m.version], stable: m.version, latest: m.version, message: "" };
    agyVerCache = { at: Date.now(), data };
    return data;
  } catch (e) {
    return { ok: false, versions: [], stable: "", latest: "", message: tz("取不到 Antigravity 版本信息：{err}", { err: e.message }) };
  }
}

const APP_FIELDS = {
  upd_apply: { item: "string", version: "string" },
  upd_set: { auto: "boolean", ghProxy: "boolean", channel: "string", version: "string", flavor: "string" },
  upd_verify: { full: "boolean" }, upd_repair: { full: "boolean" },
  share_file: { path: "string", mime: "string" },
  apk_install: { path: "string" },
  shz_pair: { code: "string" }, shz_autostart: { enable: "boolean", pageTicket: "string" }, shz_adb_keepalive: { enable: "boolean", pageTicket: "string" },
  notify_set: { done: "boolean", ask: "boolean" },
  island_set: { systemIsland: "boolean", overlay: "boolean", overlayY: "number", overlayOpacity: "number" },
  dev_set: { on: "boolean", tool: "string", enabled: "boolean", a11y: "string", idle: "number", pageTicket: "string" },
};

const consentTicket = (value) => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value) ? value : undefined;

export async function routeDevside(req, res, u, p) {
  if (req.method === "GET" && p === "/api/agy/versions") {
    return sendJson(res, 200, await agyVersions(u.searchParams.get("refresh") === "1"));
  }
  if (req.method === "GET" && p === "/api/mem/status") return sendJson(res, 200, await ccMem(["status", "--json"]));
  if (req.method === "POST" && p === "/api/mem/clear") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    return sendJson(res, 200, await ccMem(["clear", "--json", ...(b.hard ? ["--hard"] : []), ...(b.dryRun ? ["--dry-run"] : [])]));
  }
  if (req.method === "GET" && p === "/api/priv/status") return sendJson(res, 200, await privCall({ op: "status" }));
  if (req.method === "POST" && p === "/api/priv/request") return sendJson(res, 200, await privCall({ op: "request" }));
  if (req.method === "POST" && p === "/api/priv/open") return sendJson(res, 200, await privCall({ op: "open_manager" }));
  // 切换特权通道（su / Shizuku）：真正干活的是 App 侧的 Priv，这里只转发。切到 su 前 Priv 会真跑一次 su 探活
  if (req.method === "POST" && p === "/api/priv/backend") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const backend = b.backend === "su" ? "su" : b.backend === "shizuku" ? "shizuku" : "";
    if (!backend) return sendJson(res, 200, { ok: false, message: tz("不认识的特权通道") });
    return sendJson(res, 200, await privCall({ op: "set_backend", backend }, 60000));
  }
  if (req.method === "GET" && p === "/api/priv/audit") {
    const f = path.join(CFG.home, "priv-audit.jsonl"), items = [];
    for (const ff of [f, f + ".1"]) {
      let txt = ""; try { txt = fs.readFileSync(ff, "utf8"); } catch {}
      for (const l of txt.split("\n").reverse()) { if (items.length >= 300) break; try { if (l) items.push(JSON.parse(l)); } catch {} }
      if (items.length >= 300) break;
    }
    return sendJson(res, 200, { ok: true, supported: !!PREFIX, items });
  }
  if (req.method === "POST" && p === "/api/priv/noask") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    const minutes = Number.isSafeInteger(b.minutes) ? b.minutes : undefined;
    const hours = Number.isSafeInteger(b.hours) ? b.hours : undefined;
    return sendJson(res, 200, await privCall({ op: "noask", enable: b.enable === true, minutes, hours, pageTicket: consentTicket(b.pageTicket) }, 90000));
  }
  if (req.method === "POST" && p === "/api/priv/keepalive") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    return sendJson(res, 200, await privCall({ op: "keepalive", enable: b.enable !== false, pageTicket: consentTicket(b.pageTicket) }, 60000));
  }
  if (p.startsWith("/api/app/")) {
    const op = p.slice(9);
    const OPS = ["upd_status", "upd_check", "upd_apply", "upd_set", "upd_verify", "upd_repair", "share_logs", "factory_reset", "share_file", "apk_install", "shz_install", "shz_activate", "shz_pair", "shz_autostart", "shz_adb_keepalive", "shz_repair", "shz_split_settings", "open_app_settings", "freeze_ack", "notify_status", "notify_set", "notify_settings", "island_status", "island_set", "island_preview", "island_promo_settings", "island_overlay_settings", "dev_status", "dev_set", "a11y_settings"];
    if (op === "shz_split_settings" && req.method !== "POST") return sendJson(res, 405, { ok: false });
    if (!OPS.includes(op)) return sendJson(res, 404, { ok: false, message: tz("未知操作") });
    let raw = {};
    if (req.method === "POST") {
      raw = await readJsonObj(req, res);
      if (!raw) return;
    }
    const b = {};
    for (const [k, ty] of Object.entries(APP_FIELDS[op] || {})) {
      const v = raw && raw[k];
      if (v === undefined) continue;
      if (typeof v !== ty || (ty === "string" && v.length > 4096) || (ty === "number" && !Number.isFinite(v))) return sendJson(res, 400, { ok: false, message: tz("请求参数不对") });
      b[k] = v;
    }
    if (op === "shz_adb_keepalive" && typeof b.enable !== "boolean") return sendJson(res, 400, { ok: false, message: tz("请求参数不对") });
    if (!PREFIX) return sendJson(res, 200, await devApp(op, b));
    const out = await privCall({ ...b, op }, op === "shz_activate" || op === "shz_autostart" || op === "shz_adb_keepalive" ? 65000 : op === "apk_install" ? 120000 : undefined);
    if (op === "upd_set" && typeof b.ghProxy === "boolean" && (!out || out.ok !== false)) {
      SETTINGS.ghProxy = b.ghProxy;
      saveSettings();
    }
    return sendJson(res, 200, out);
  }
  return NEXT;
}
