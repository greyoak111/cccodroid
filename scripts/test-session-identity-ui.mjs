#!/usr/bin/env node
// Optional Chromium acceptance for duplicate session identities and stale Web-entry windows.
// Real checkout frontend + synthetic loopback APIs only: no gateway import, user config, or model traffic.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { startManagedUiServer, SESSION_A } from "../gateway/tests/fixtures/managed-ui-server.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 10000) {
  const end = Date.now() + timeout;
  let value;
  while (Date.now() < end) { value = await fn(); if (value) return value; await sleep(40); }
  throw new Error(`Timeout: ${label}; last value: ${JSON.stringify(value)}`);
}
class CDP {
  constructor(ws, label) {
    this.ws = ws; this.label = label; this.seq = 0; this.pending = new Map(); this.handlers = new Map();
    ws.addEventListener("message", ({ data }) => {
      const m = JSON.parse(data);
      if (m.id) {
        const p = this.pending.get(m.id); if (!p) return;
        this.pending.delete(m.id); clearTimeout(p.timer);
        m.error ? p.reject(new Error(`${p.method}: ${m.error.message}`)) : p.resolve(m.result);
      } else for (const fn of this.handlers.get(m.method) || []) fn(m.params);
    });
    ws.addEventListener("close", () => {
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("Chromium CDP closed")); }
      this.pending.clear();
    });
  }
  on(method, fn) { const list = this.handlers.get(method) || []; list.push(fn); this.handlers.set(method, list); }
  call(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
      this.pending.set(id, { resolve, reject, timer, method }); this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  }
}

const q = JSON.stringify;
const base = process.env.TMPDIR || path.join(os.homedir(), ".cache");
await fs.mkdir(base, { recursive: true });
const lock = path.join(base, "cccodroid-managed-ui-chromium.lock");
try { await fs.mkdir(lock); }
catch (e) { if (e.code === "EEXIST") throw new Error(`Another Chromium acceptance holds ${lock}`); throw e; }
const tmp = await fs.mkdtemp(path.join(base, "identity-ui-"));
let fixture, browser, stderr = "", launchError;
const pages = [], errors = [], blocked = [], results = [];
const pass = (name) => { results.push(name); console.log("PASS " + name); };
const click = async (cdp, selector) => {
  await cdp.call("Page.bringToFront");
  return cdp.eval(`(() => { const e = document.querySelector(${q(selector)}); if (!e) throw new Error(${q("Missing control: ")} + ${q(selector)}); e.click(); return true; })()`);
};
const fill = (cdp, selector, value) => cdp.eval(`(() => { const e = document.querySelector(${q(selector)}); e.value = ${q(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
const openCopy = async (cdp, project) => {
  await cdp.call("Page.bringToFront");
  await cdp.eval("__cc.openPage('sessions')");
  try {
    await until(() => cdp.eval(`!!document.querySelector('.srow-sess[data-project=${q(project)}]')`), `session row ${project}`);
  } catch (e) {
    const debug = await cdp.eval("({ page: document.querySelector('.page.on')?.id, sessions: __cc.state.sessions, list: document.querySelector('#session-list')?.innerHTML, text: document.querySelector('#session-list')?.innerText })");
    throw new Error(e.message + "; " + JSON.stringify(debug));
  }
  await click(cdp, `.srow-sess[data-project=${q(project)}]`);
  await until(() => cdp.eval(`__cc.view.sessionProject === ${q(project)} && __cc.view.histOk && document.querySelector('#hist').innerText.includes(${q("Synthetic history " + project)})`), `history ${project}`);
};
const chooseModel = async (cdp, model, project) => {
  await click(cdp, "#model-chip");
  await until(() => cdp.eval(`!!document.querySelector('#model-pick .mp-item[data-id=${q(model)}]')`), `model choice ${model}`);
  await click(cdp, `#model-pick .mp-item[data-id=${q(model)}]`);
  await until(() => fixture.state.sessionModelWrites.some((w) => w.sessionProject === project && w.model === model), `model write ${project}`);
};
const addWebTool = async (cdp, name) => {
  await click(cdp, "#wt-add");
  await fill(cdp, "#wt-name", name);
  await fill(cdp, "#wt-url", "https://example.com/" + name.toLowerCase());
  await click(cdp, "#wt-save");
};

try {
  fixture = await startManagedUiServer({ duplicateSessions: true });
  const LOADER_SHIM_VARS = new Set(["CCAPP_EXEC", "CCAPP_NATIVE_LIB", "CCAPP_LD", "CCAPP_BIONIC_PRELOAD", "CCAPP_GLIBC_PRELOAD", "CCAPP_LOADER_BIN", "CCAPP_LOADER_RUN", "CCAPP_SHELL"]);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CCAPP_") || LOADER_SHIM_VARS.has(k)));
  if (clean.PATH && process.env.CCAPP_LOADER_BIN) clean.PATH = clean.PATH.split(":").filter((p) => p && p !== process.env.CCAPP_LOADER_BIN).join(":");
  const profile = path.join(tmp, "profile");
  browser = spawn(process.env.CHROMIUM_BIN || "chromium-headless", [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update",
    "--disable-sync", "--disable-default-apps", "--disable-extensions", "--no-proxy-server", "--metrics-recording-only",
    "--disable-domain-reliability", "--disable-client-side-phishing-detection", "--password-store=basic", "--use-mock-keychain",
    "--disable-features=Translate,MediaRouter,OptimizationHints,OptimizationGuideModelDownloading,AutofillServerCommunication",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--renderer-process-limit=2", "--window-size=1280,900", "about:blank",
  ], { env: { ...clean, HOME: tmp, TMPDIR: tmp }, stdio: ["ignore", "ignore", "pipe"], detached: true });
  browser.on("error", (e) => { launchError = e; });
  browser.stderr.on("data", (b) => { stderr = (stderr + b).slice(-6000); });
  const port = await until(async () => {
    if (launchError) throw launchError;
    if (browser.exitCode !== null || browser.signalCode !== null) throw new Error(`Chromium exited: ${stderr}`);
    try { return Number((await fs.readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]); } catch { return false; }
  }, "Chromium CDP startup", 15000);
  const attach = async (target, label) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl); await once(ws, "open");
    const cdp = new CDP(ws, label); pages.push(cdp);
    cdp.on("Runtime.exceptionThrown", ({ exceptionDetails: d }) => errors.push(label + ": " + (d.exception?.description || d.text)));
    cdp.on("Runtime.consoleAPICalled", ({ type, args }) => { if (type === "error") errors.push(label + ": " + args.map((a) => a.description || a.value || "").join(" ")); });
    cdp.on("Fetch.requestPaused", ({ requestId, request }) => {
      const u = new URL(request.url);
      if (u.origin === fixture.origin || ["data:", "blob:"].includes(u.protocol)) cdp.call("Fetch.continueRequest", { requestId }).catch(() => {});
      else { blocked.push(request.url); cdp.call("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {}); }
    });
    cdp.on("Page.javascriptDialogOpening", () => { cdp.call("Page.handleJavaScriptDialog", { accept: true }).catch(() => {}); });
    await cdp.call("Runtime.enable"); await cdp.call("Page.enable");
    await cdp.call("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    await cdp.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.__fixtureErrors = [];
      addEventListener('error', e => __fixtureErrors.push(e.message));
      addEventListener('unhandledrejection', e => __fixtureErrors.push(String(e.reason?.message || e.reason)));
      localStorage.setItem('ccapp.lang', 'en'); localStorage.setItem('cc.motion', 'off');
    ` });
    return cdp;
  };
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const c1 = await attach(targets.find((t) => t.type === "page"), "page1");
  const second = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const c2 = await attach(second, "page2");
  await Promise.all([c1.call("Page.navigate", { url: fixture.origin + "/?lang=en" }), c2.call("Page.navigate", { url: fixture.origin + "/?lang=en" })]);
  const boot = (c) => until(() => c.eval("!!(window.__cc && __cc.srv.connected && __cc.state.sessions.length === 2 && new Set(__cc.state.sessions.map(s => s.project)).size === 2)"), "duplicate-session app boot");
  await Promise.all([boot(c1), boot(c2)]);
  pass("isolated two-page boot with two same-SID project copies");

  await c1.call("Page.bringToFront"); await c1.eval("__cc.openPage('sessions')");
  await until(() => c1.eval("!!document.querySelector('.srow-sess[data-project=project-b] .ss-more')"), "project B more button");
  await click(c1, ".srow-sess[data-project=project-b] .ss-more");
  await until(() => c1.eval("document.querySelectorAll('.pop-menu button').length >= 7"), "same-SID project menu opens");
  await click(c1, ".srow-sess[data-project=project-b] .ss-more");
  pass("list more button opens the menu for its exact project copy");

  await openCopy(c1, "project-a");
  await openCopy(c1, "project-b");
  const historyQueries = fixture.state.requests.filter((r) => r.path === "/api/session/" + SESSION_A).map((r) => r.query);
  assert.ok(historyQueries.some((s) => s.includes("project=project-a")));
  assert.ok(historyQueries.some((s) => s.includes("project=project-b")));
  pass("list clicks open the exact project copy and history carries project");

  await openCopy(c1, "project-a"); await chooseModel(c1, "synthetic-old-model", "project-a");
  await openCopy(c1, "project-b"); await chooseModel(c1, "synthetic-model", "project-b");
  await openCopy(c1, "project-a");
  await until(() => c1.eval("__cc.state.sessEff?.model === 'synthetic-old-model'"), "project A model restored");
  assert.equal(fixture.state.sessionModels["project-b"].model, "synthetic-model");
  pass("model pins remain isolated by SID + project");

  await openCopy(c1, "project-b");
  await click(c1, '#hist .msg.bot > .msg-acts [data-a="del"]');
  await until(() => fixture.state.sessionOps.some((o) => o.action === "delmsg" && o.project === "project-b"), "exact-copy delete");
  await click(c1, ".toast-act");
  await until(() => fixture.state.sessionOps.some((o) => o.action === "undodel" && o.project === "project-b"), "exact-copy undo");
  await until(() => c1.eval("__cc.view.sessionProject === 'project-b' && document.querySelector('#hist').innerText.includes('Synthetic history project-b')"), "undo reopens project B");
  pass("delete and undo use the selected project copy");

  await openCopy(c1, "project-a");
  fixture.state.forkMode = "held";
  await click(c1, '#hist .msg.bot > .msg-acts [data-a="fork"]');
  await until(() => fixture.state.pendingFork && fixture.state.sessionOps.some((o) => o.action === "fork" && o.project === "project-a"), "held project A fork");
  await openCopy(c1, "project-b");
  fixture.finishFork();
  await sleep(250);
  assert.equal(await c1.eval("__cc.view.sessionProject"), "project-b");
  assert.ok(await c1.eval("document.querySelector('#hist').innerText.includes('Synthetic history project-b')"));
  assert.equal(fixture.state.requests.some((r) => r.path === "/api/session/synthetic-forked"), false);
  pass("late fork receipt from project A cannot pull the view away from project B");

  await openCopy(c1, "project-a");
  fixture.emit({ type: "goal", sessionId: SESSION_A, sessionProject: "project-a", goal: { active: true, setAt: Date.now(), at: Date.now(), condition: "Synthetic goal A" } });
  await until(() => c1.eval("__cc.view.goal?.condition === 'Synthetic goal A'"), "project A goal event");
  fixture.emit({ type: "tasks", sessionId: SESSION_A, sessionProject: "project-a", tasks: [{ id: "1", subject: "Synthetic task A", status: "pending" }] });
  await until(() => c1.eval("__cc.view.tasks?.[0]?.subject === 'Synthetic task A'"), "project A task event");
  fixture.emit({ type: "goal", sessionId: SESSION_A, sessionProject: "project-b", goal: { active: true, setAt: Date.now(), at: Date.now(), condition: "Synthetic goal B" } });
  fixture.emit({ type: "tasks", sessionId: SESSION_A, sessionProject: "project-b", tasks: [{ id: "1", subject: "Synthetic task B", status: "pending" }] });
  await sleep(150);
  assert.equal(await c1.eval("__cc.view.goal?.condition"), "Synthetic goal A");
  assert.equal(await c1.eval("__cc.view.tasks?.[0]?.subject"), "Synthetic task A");
  pass("goal and task events update only their matching SID + project view");

  await c1.eval(`__cc.view.tasks = null; __cc.srv.run = { id: 'synthetic-run-a', sessionId: ${q(SESSION_A)}, sessionProject: 'project-a', idle: false, startedAt: Date.now() }; __cc.srv.runs = [__cc.srv.run]; __cc.bus({ type: 'goal', sessionId: ${q(SESSION_A)}, sessionProject: 'project-a', goal: { active: true, setAt: Date.now(), at: Date.now(), condition: 'Synthetic goal A' } });`);
  await until(() => c1.eval("!!document.querySelector('.rs-goal-stop')"), "goal stop button");
  await click(c1, ".rs-goal-stop");
  await until(() => c1.eval("__cc.view.goalClearAfter?.project === 'project-a'"), "goal clear captures project A");
  await openCopy(c1, "project-b");
  fixture.emit({ type: "run_end", runId: "synthetic-run-a", sessionId: SESSION_A, sessionProject: "project-a", at: Date.now(), aborted: true });
  await until(() => fixture.state.chatRequests.length === 1, "delayed goal clear posted after A ends while viewing B");
  assert.equal(fixture.state.chatRequests[0].message, "/goal clear");
  assert.equal(fixture.state.chatRequests[0].sessionId, SESSION_A);
  assert.equal(fixture.state.chatRequests[0].sessionProject, "project-a");
  assert.equal(await c1.eval("__cc.view.sessionProject"), "project-b");
  pass("delayed goal clear stays pinned to project A after switching to same-SID project B");

  await openCopy(c1, "project-a");
  await c1.eval(`__cc.srv.run = null; __cc.bus({ type: 'state', runs: [], queue: [], interrupted: [{ id: 'synthetic-intr-b', sessionId: ${q(SESSION_A)}, sessionProject: 'project-b', text: 'B interrupted', startedAt: Date.now() }] });`);
  await sleep(100);
  assert.equal(await c1.eval("!!document.querySelector('#intr-card')"), false, "project A must not show B's continue card");
  await c1.eval(`__cc.bus({ type: 'state', runs: [], queue: [], interrupted: [{ id: 'synthetic-intr-a', sessionId: ${q(SESSION_A)}, sessionProject: 'project-a', text: 'A interrupted', startedAt: Date.now() }] });`);
  await until(() => c1.eval("document.querySelector('#intr-card')?.innerText.includes('A interrupted')"), "project A interruption card");
  await openCopy(c1, "project-b");
  assert.equal(await c1.eval("!!document.querySelector('#intr-card')"), false, "switching to B must not reuse A's continue card");
  await c1.eval("__cc.bus({ type: 'state', runs: [], queue: [], interrupted: [] });");
  pass("interruption cards and continue affordances stay with their exact project copy");

  await c1.call("Page.bringToFront"); await c1.eval("__cc.openPage('settings')");
  await c2.call("Page.bringToFront"); await c2.eval("__cc.openPage('settings')");
  await Promise.all([
    until(() => c1.eval("!!document.querySelector('#wt-add')"), "page1 Web entries"),
    until(() => c2.eval("!!document.querySelector('#wt-add')"), "page2 Web entries"),
  ]);
  await addWebTool(c1, "Alpha");
  await until(() => fixture.state.ui.webTools?.length === 1, "page1 add");
  const alphaId = fixture.state.ui.webTools[0].id;
  await addWebTool(c2, "Beta");
  await until(() => fixture.state.ui.webTools?.length === 2, "stale page2 add merges");
  assert.deepEqual(fixture.state.ui.webTools.map((x) => x.name), ["Alpha", "Beta"]);

  await click(c1, `.wt-item[data-wt=${q(alphaId)}] [data-wt-action="edit"]`);
  await until(() => c1.eval("document.querySelector('#wt-name').value === 'Alpha'"), "page1 stale editor open");
  await click(c2, `.wt-item[data-wt=${q(alphaId)}] [data-wt-action="del"]`);
  await until(() => fixture.state.ui.webTools?.length === 1 && fixture.state.ui.webTools[0].name === "Beta", "page2 deletes Alpha");
  await fill(c1, "#wt-name", "Alpha stale edit");
  await click(c1, "#wt-save");
  await until(() => fixture.state.uiWrites.some((w) => w.webToolsOp?.op === "update" && w.webToolsOp.id === alphaId), "stale update reaches server");
  await sleep(150);
  assert.deepEqual(fixture.state.ui.webTools.map((x) => x.name), ["Beta"], "stale editor cannot resurrect Alpha or erase Beta");
  pass("two stale Web-entry windows merge adds and never resurrect a deleted item");

  for (const [label, c] of [["page1", c1], ["page2", c2]]) errors.push(...(await c.eval("window.__fixtureErrors || []")).map((e) => label + ": " + e));
  assert.deepEqual([...new Set(errors)], [], "no browser runtime errors");
  assert.deepEqual(blocked, [], "no external requests");
  assert.deepEqual(fixture.state.unexpected, [], "all API calls handled by synthetic fixture");
  assert.equal(fixture.state.chatRequests.length, 1, "only the synthetic delayed /goal clear command was posted");
  assert.ok(fixture.state.chatRequests.every((r) => r.message === "/goal clear" && r.sessionProject === "project-a"));
  console.log(JSON.stringify({ checks: results.length, synthetic: true, duplicateSid: SESSION_A, projects: ["project-a", "project-b"], webToolOps: fixture.state.uiWrites.map((w) => w.webToolsOp?.op).filter(Boolean), syntheticCommandRequests: fixture.state.chatRequests.length, realModelRequests: 0, externalRequests: 0, errors: 0, note: "Headless Chromium with synthetic APIs; not real-device WebView acceptance." }));
} catch (err) {
  console.error("FAIL " + err.stack);
  if (fixture) console.error("Evidence " + JSON.stringify({ passed: results, sessionOps: fixture.state.sessionOps, modelWrites: fixture.state.sessionModelWrites, webTools: fixture.state.ui.webTools, unexpected: fixture.state.unexpected }));
  if (errors.length) console.error("Runtime errors " + JSON.stringify(errors));
  if (blocked.length) console.error("Blocked requests " + JSON.stringify(blocked));
  if (stderr) console.error("Chromium stderr " + stderr.slice(-2000));
  process.exitCode = 1;
} finally {
  for (const c of pages) c.ws.close();
  if (browser?.pid) {
    try { process.kill(-browser.pid, "SIGTERM"); } catch {}
    await Promise.race([once(browser, "exit").catch(() => {}), sleep(2000)]);
    if (browser.exitCode === null) { try { process.kill(-browser.pid, "SIGKILL"); } catch {} }
  }
  if (fixture) await fixture.close();
  await fs.rm(tmp, { recursive: true, force: true });
  await fs.rm(lock, { recursive: true, force: true });
}
