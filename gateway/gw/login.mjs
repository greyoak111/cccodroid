import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { CFG, HERE, PATHS, log, tz } from "./config.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { RUNS } from "./runs.mjs";
import { isLoginMode, noteLoggedIn } from "./models.mjs";
import { agyBlocked, agyCmd, agyEnv, killTree, runAgy } from "./agy.mjs";
import { PROVIDER, providerById } from "./providers.mjs";
import { RATE_LIMITS, clearRateLimits, setRateLimits } from "./stream.mjs";

const BIONIC_PRELOAD = process.env.CCAPP_BIONIC_PRELOAD || "";
let LOGIN = null;
export let AUTH_CACHE = null;
let AUTH_GOOD = null;
let authInFlight = null;

function agyCliDir() {
  return path.join(PATHS.home, ".gemini", "antigravity-cli");
}

function googleProfileCachePath() {
  return path.join(agyCliDir(), "cache", "google-profile.json");
}

function authStatusCachePath() {
  return path.join(agyCliDir(), "cache", "auth-status.json");
}

function oauthTokenPath() {
  return path.join(agyCliDir(), "antigravity-oauth-token");
}

function hasOAuthToken() {
  try { return fs.statSync(oauthTokenPath()).size > 10; } catch { return false; }
}

function loadDiskAuthCache() {
  try {
    const j = JSON.parse(fs.readFileSync(authStatusCachePath(), "utf8"));
    if (j && j.v && typeof j.at === "number" && j.tokenExists === hasOAuthToken()) {
      return j;
    }
  } catch {}
  return null;
}

function saveDiskAuthCache(entry) {
  try {
    const p = authStatusCachePath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(entry));
  } catch {}
}

function clearDiskAuthCache() {
  try { fs.unlinkSync(authStatusCachePath()); } catch {}
}

/** 从 agy 登录态读取 Google 账号邮箱，并拉取头像/昵称（缓存到本地 data URI） */
async function readGoogleProfile() {
  const tokenPath = path.join(agyCliDir(), "antigravity-oauth-token");
  let raw;
  try { raw = fs.readFileSync(tokenPath, "utf8"); } catch { return null; }
  let tok;
  try { tok = JSON.parse(raw); } catch { return null; }
  const email = typeof tok?.id_token_email === "string" ? tok.id_token_email.trim() : "";
  const accessToken = typeof tok?.token?.access_token === "string" ? tok.token.access_token : "";
  const cachePath = googleProfileCachePath();
  let cached = null;
  try {
    const c = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (c && (!email || c.email === email)) cached = c;
  } catch {}
  if (cached && cached.avatar && Date.now() - (cached.at || 0) < 86400000) {
    return { email: cached.email || email || null, name: cached.name || null, avatar: cached.avatar || null };
  }
  let name = cached?.name || null;
  let avatar = cached?.avatar || null;
  let finalEmail = email || cached?.email || null;
  if (accessToken) {
    try {
      const res = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const u = await res.json();
        if (u?.email) finalEmail = String(u.email).trim();
        if (u?.name) name = String(u.name).trim();
        if (u?.picture) {
          try {
            const imgRes = await fetch(String(u.picture), { signal: AbortSignal.timeout(4000) });
            if (imgRes.ok) {
              const ct = String(imgRes.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
              if (/^image\/[a-z+.-]+$/i.test(ct)) {
                const b64 = Buffer.from(await imgRes.arrayBuffer()).toString("base64");
                if (b64.length < 512 * 1024) avatar = `data:${ct};base64,${b64}`;
              }
            }
          } catch {}
        }
        try {
          fs.mkdirSync(path.dirname(cachePath), { recursive: true });
          fs.writeFileSync(cachePath, JSON.stringify({ email: finalEmail, name, avatar, at: Date.now() }));
        } catch {}
      }
    } catch {}
  }
  if (!finalEmail && !name && !avatar) return null;
  return { email: finalEmail, name, avatar };
}

function parseSlashJson(text) {
  const s = String(text || "");
  for (const cand of [s.trim(), ...s.split("\n").reverse().map((l) => l.trim())]) {
    if (!cand || !cand.includes("{")) continue;
    try {
      const j = JSON.parse(cand);
      if (j && typeof j === "object" && ("command" in j || "status" in j || "error" in j)) return j;
    } catch {}
  }
  return null;
}

/** 将 agy /usage JSON 映射成前端额度卡片可读的窗口 + 完整分组数据 */
export function parseUsageQuota(usageJson, creditsJson = null) {
  const data = usageJson?.command?.data || usageJson?.data || null;
  if (!data || !Array.isArray(data.groups)) return null;
  const groups = data.groups.map((g) => ({
    name: String(g.name || ""),
    description: String(g.description || ""),
    buckets: (Array.isArray(g.buckets) ? g.buckets : []).map((b) => {
      const rem = Number(b.remaining_fraction);
      const frac = Number.isFinite(rem) ? Math.max(0, Math.min(1, rem)) : 1;
      const util = Math.round((1 - frac) * 1000) / 10;
      return {
        id: String(b.id || ""),
        name: String(b.name || ""),
        description: String(b.description || ""),
        window: String(b.window || ""),
        remaining_fraction: frac,
        remaining_pct: Math.round(frac * 1000) / 10,
        utilization: util,
        resets_at: b.reset_time && !String(b.reset_time).startsWith("1970-01-01") ? String(b.reset_time) : null,
      };
    }),
  }));

  const gemini = groups.find((g) => /gemini/i.test(g.name)) || groups[0];
  const partner = groups.find((g) => /claude|gpt|partner|3p/i.test(g.name)) || groups[1] || null;
  const b5h = gemini?.buckets?.find((b) => b.window === "5h" || /5h/i.test(b.id));
  const bWk = gemini?.buckets?.find((b) => b.window === "weekly" || /week/i.test(b.id));
  const p5h = partner?.buckets?.find((b) => b.window === "5h" || /5h/i.test(b.id));
  const pWk = partner?.buckets?.find((b) => b.window === "weekly" || /week/i.test(b.id));

  const credData = creditsJson?.command?.data || creditsJson?.data || null;
  return {
    at: Date.now(),
    provider: "antigravity",
    description: String(data.description || ""),
    groups,
    five_hour: b5h ? { utilization: b5h.utilization, remaining: b5h.remaining_pct, resets_at: b5h.resets_at } : null,
    seven_day: bWk ? { utilization: bWk.utilization, remaining: bWk.remaining_pct, resets_at: bWk.resets_at } : null,
    partner_five_hour: p5h ? { utilization: p5h.utilization, remaining: p5h.remaining_pct, resets_at: p5h.resets_at } : null,
    partner_seven_day: pWk ? { utilization: pWk.utilization, remaining: pWk.remaining_pct, resets_at: pWk.resets_at } : null,
    credits: credData ? {
      remaining: Number(credData.remaining_credits ?? 0),
      upgradeUri: credData.upgrade_uri ? String(credData.upgrade_uri) : null,
    } : null,
  };
}

/** 通过 `agy acp --login` 启动 Google OAuth 交互登录（支持本地回环回调与手动粘贴授权码） */
export async function loginStart(method = "oauth-personal") {
  const blocked = await agyBlocked();
  if (blocked) return { ok: false, message: blocked };
  if (LOGIN && !LOGIN.done) {
    try { killTree(LOGIN.child); } catch {}
  }
  const urlFile = path.join(CFG.home, ".cache", `ccapp-login-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  const loginBinDir = path.join(CFG.home, ".cache", `ccapp-login-bin-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(loginBinDir, { recursive: true, mode: 0o700 });
  // 用 BROWSER 与 PATH 最前的 xdg-open / termux-open-url 拦截打开浏览器的 URL（无需真实桌面浏览器，也不会触发 Priv.open_url 确认框）
  const opener = process.platform === "win32"
    ? path.join(loginBinDir, "xdg-open.cmd")
    : path.join(loginBinDir, "xdg-open");
  if (process.platform === "win32") {
    fs.writeFileSync(opener, `@echo off\r\n> "${urlFile}" <nul set /p="%~1"\r\n`);
  } else {
    fs.writeFileSync(opener, `#!/system/bin/sh\nprintf '%s' "$1" > "${urlFile}"\n`, { mode: 0o700 });
    try { fs.symlinkSync(opener, path.join(loginBinDir, "termux-open-url")); } catch {}
    try { fs.symlinkSync(opener, path.join(loginBinDir, "sensible-browser")); } catch {}
  }

  const [cmd0, args0] = agyCmd(["acp", "--login"]);
  const baseEnv = agyEnv(PROVIDER, { BROWSER: opener });
  const env = { ...baseEnv, PATH: `${loginBinDir}${path.delimiter}${baseEnv.PATH || ""}` };
  if (BIONIC_PRELOAD && process.env.CCAPP_EXEC === "loader") env.LD_PRELOAD = BIONIC_PRELOAD;
  const ptyHost = [process.env.CCAPP_PTYHOST, path.join(HERE, "lib", "ptyhost")].find((p) => p && fs.existsSync(p));
  const spawnCmd = ptyHost || cmd0;
  const spawnArgs = ptyHost ? ["24", "120", cmd0, ...args0] : args0;
  const child = spawn(spawnCmd, spawnArgs, {
    cwd: CFG.home,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const st = {
    child,
    pty: !!ptyHost,
    method,
    out: "",
    url: "",
    urlFile,
    opener,
    loginBinDir,
    done: false,
    ok: false,
    reported: false,
    code: null,
  };
  LOGIN = st;
  const captureUrl = (s) => {
    const clean = String(s || "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    const m = clean.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+|https:\/\/[^\s"'<>]*oauth[^\s"'<>]*/i);
    if (m && !st.url) st.url = m[0];
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (d) => { st.out = (st.out + d).slice(-16000); captureUrl(d); });
  child.stderr?.on("data", (d) => { st.out = (st.out + d).slice(-16000); captureUrl(d); });

  const doneP = new Promise((resolve) => {
    const finish = (code) => {
      if (st.done) return;
      st.done = true;
      st.code = code;
      st.ok = code === 0;
      AUTH_CACHE = null;
      if (st.ok) noteLoggedIn(true);
      try { fs.rmSync(loginBinDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(urlFile, { force: true }); } catch {}
      resolve();
    };
    child.on("close", finish);
    child.on("error", (e) => { st.out += "\n" + e.message; finish(-1); });
  });

  // 等最多 4 秒拿到授权 URL（或者进程直接结束表示已有缓存凭据/出错）
  const t0 = Date.now();
  while (!st.done && !st.url && Date.now() - t0 < 4000) {
    try { const u = fs.readFileSync(urlFile, "utf8").trim(); if (u) st.url = u; } catch {}
    if (st.url) break;
    await Promise.race([doneP, new Promise((r) => setTimeout(r, 120))]);
  }
  return {
    ok: st.done ? st.ok : true,
    url: st.url || null,
    pending: !st.done,
    needsCode: /authorization code|paste/i.test(st.out),
    output: st.done && !st.ok ? st.out.slice(-800) : "",
  };
}

export async function loginSubmitCode(rawInput) {
  if (!LOGIN || LOGIN.done || !LOGIN.child?.stdin) {
    return { ok: false, message: tz("当前没有进行中的登录会话") };
  }
  const raw = String(rawInput || "").trim();
  if (!raw) return { ok: false, message: tz("请粘贴授权码") };
  let code = raw;
  // 用户可能直接粘了浏览器跳转失败的 http://localhost:.../oauth2callback?code=... 完整地址：
  // 先尝试直接回放给本地回调服务，同时提取出 code 喂给 stdin
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/i.test(raw)) {
    try {
      const u = new URL(raw);
      code = u.searchParams.get("code") || raw;
      await fetch(u.toString(), { signal: AbortSignal.timeout(3000) }).catch(() => {});
    } catch {}
  } else if (LOGIN.url) {
    try {
      const authUrl = new URL(LOGIN.url);
      const redir = authUrl.searchParams.get("redirect_uri");
      const state = authUrl.searchParams.get("state");
      if (redir && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/i.test(redir)) {
        const cb = new URL(redir);
        cb.searchParams.set("code", code);
        if (state) cb.searchParams.set("state", state);
        await fetch(cb.toString(), { signal: AbortSignal.timeout(2000) }).catch(() => {});
      }
    } catch {}
  }
  try {
    LOGIN.child.stdin.write(code + (LOGIN.pty ? "\r" : "\n"));
    return { ok: true };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

/** 通过 Antigravity `-p "/usage" --output-format json` 与 `/credits` 获取登录态与实时配额（带本地文件快检 + 磁盘缓存） */
export async function authStatus(force = false) {
  const tokenOk = hasOAuthToken();
  // 没有 OAuth token 文件时，直接判定未登录，避免首屏卡在 25s 的 CLI 启动等待上
  if (!tokenOk && !force) {
    const v = { loggedIn: false, authMethod: "none", email: null, name: null, avatar: null, org: null, plan: null, quota: null };
    AUTH_CACHE = { at: Date.now(), tokenExists: false, v };
    return v;
  }
  if (!AUTH_CACHE) {
    const disk = loadDiskAuthCache();
    if (disk) {
      AUTH_CACHE = disk;
      if (disk.v?.loggedIn) AUTH_GOOD = disk.v;
    }
  }
  if (!force && AUTH_CACHE && AUTH_CACHE.tokenExists === tokenOk) {
    const age = Date.now() - AUTH_CACHE.at;
    if (age < 300000) return AUTH_CACHE.v;
    // 超过 5 分钟但在 24 小时内：先秒回缓存，后台静默刷新，不卡界面
    if (age < 86400000) {
      if (!authInFlight) authStatus(true).catch(() => {});
      return AUTH_CACHE.v;
    }
  }
  if (authInFlight) return authInFlight;
  const run = (async () => {
    const activeAuth = PROVIDER?.login ? (PROVIDER.authMethod || "oauth-personal") : "oauth-personal";
    if (!hasOAuthToken()) {
      clearRateLimits();
      const v = { loggedIn: false, authMethod: "none", email: null, name: null, avatar: null, org: null, plan: null, quota: null };
      AUTH_CACHE = { at: Date.now(), tokenExists: false, v };
      AUTH_GOOD = v;
      noteLoggedIn(false);
      saveDiskAuthCache(AUTH_CACHE);
      return v;
    }
    const r = await runAgy(["-p", "/usage", "--output-format", "json"], { timeoutMs: 25000 });
    const combined = `${r.stdout || r.out || ""}\n${r.err || ""}`;
    const uJson = parseSlashJson(r.out || "") || parseSlashJson(combined);
    if (uJson && uJson.status === "SUCCESS") {
      const cr = await runAgy(["-p", "/credits", "--output-format", "json"], { timeoutMs: 12000 }).catch(() => null);
      const cJson = cr ? parseSlashJson(cr.out || "") : null;
      const quota = parseUsageQuota(uJson, cJson);
      if (quota) setRateLimits(quota);
      const gp = await readGoogleProfile().catch(() => null);
      const v = {
        loggedIn: true,
        authMethod: activeAuth,
        email: gp?.email || null,
        name: gp?.name || null,
        avatar: gp?.avatar || null,
        org: null,
        plan: quota?.credits ? (quota.credits.remaining > 0 ? "Antigravity" : "Google AI") : "Antigravity",
        quota,
      };
      AUTH_CACHE = { at: Date.now(), tokenExists: true, v };
      AUTH_GOOD = v;
      noteLoggedIn(true);
      saveDiskAuthCache(AUTH_CACHE);
      return v;
    }

    if (/not logged in|not authenticated|sign in|login required|unauthorized|oauth|credentials/i.test(combined)) {
      clearRateLimits();
      const v = { loggedIn: false, authMethod: "none", email: null, name: null, avatar: null, org: null, plan: null, quota: null };
      AUTH_CACHE = { at: Date.now(), tokenExists: hasOAuthToken(), v };
      AUTH_GOOD = v;
      noteLoggedIn(false);
      saveDiskAuthCache(AUTH_CACHE);
      return v;
    }

    const error = String(combined || r.err || "").trim().split("\n").pop()?.slice(0, 300) || `exit ${r.code}`;
    const v = AUTH_GOOD
      ? { ...AUTH_GOOD, stale: true, error }
      : { loggedIn: false, authMethod: "none", email: null, org: null, plan: null, unknown: true, error };
    AUTH_CACHE = { at: Date.now(), tokenExists: hasOAuthToken(), v };
    return v;
  })().finally(() => { if (authInFlight === run) authInFlight = null; });
  authInFlight = run;
  return run;
}

export async function routeLogin(req, res, u, p) {
  if (req.method === "POST" && p === "/api/login/start") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    return sendJson(res, 200, await loginStart(String(b.method || "oauth-personal")));
  }
  if (req.method === "POST" && p === "/api/login/code") {
    const b = await readJsonObj(req, res);
    if (!b) return;
    return sendJson(res, 200, await loginSubmitCode(b.code));
  }
  if (req.method === "GET" && p === "/api/login/status") {
    const active = !!(LOGIN && !LOGIN.done);
    const need = !!(LOGIN && LOGIN.done && !LOGIN.reported);
    if (LOGIN && LOGIN.done) LOGIN.reported = true;
    const refresh = u.searchParams.get("refresh") === "1";
    let url = "";
    if (active) {
      try { url = fs.readFileSync(LOGIN.urlFile, "utf8").trim(); } catch {}
      if (!url) url = LOGIN.url || (LOGIN.out.match(/https:\/\/\S+/) || [""])[0];
      return sendJson(res, 200, {
        loggedIn: false,
        authMethod: "none",
        email: null,
        org: null,
        plan: null,
        quota: null,
        pending: true,
        needsCode: /authorization code|paste|enter code/i.test(LOGIN.out),
        url: url || null,
        limits: null,
        last: null,
      });
    }
    const st = await authStatus(need || refresh);
    return sendJson(res, 200, {
      ...st,
      pending: false,
      needsCode: false,
      url: null,
      limits: st.loggedIn && RATE_LIMITS ? RATE_LIMITS : st.quota || null,
      last: LOGIN && LOGIN.done ? { ok: LOGIN.ok, output: LOGIN.ok ? "" : LOGIN.out.slice(-800) } : null,
    });
  }
  if (req.method === "GET" && p === "/api/login/quota") {
    const st = await authStatus(true);
    return sendJson(res, 200, { ok: !!st.loggedIn, loggedIn: !!st.loggedIn, quota: st.quota || RATE_LIMITS || null, error: st.error || null });
  }
  if (req.method === "POST" && p === "/api/login/cancel") {
    if (LOGIN && !LOGIN.done) try { killTree(LOGIN.child); } catch {}
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/login/logout") {
    if ([...RUNS.values()].some((r) => !r.ended && isLoginMode(providerById(r.provider) || undefined))) {
      return sendJson(res, 409, { error: "busy", message: tz("这一轮还在生成，等它跑完再退出登录。") });
    }
    const r = await runAgy(["-p", "/logout", "--output-format", "json"], { timeoutMs: 15000 });
    AUTH_CACHE = null;
    const j = parseSlashJson(r.out || "");
    const ok = r.code === 0 || j?.status === "SUCCESS";
    if (ok) {
      noteLoggedIn(false);
      AUTH_GOOD = null;
      clearDiskAuthCache();
      try { fs.unlinkSync(googleProfileCachePath()); } catch {}
    }
    clearRateLimits();
    return sendJson(res, 200, { ok, output: (r.out || r.err || "").slice(-500) });
  }
  return NEXT;
}
