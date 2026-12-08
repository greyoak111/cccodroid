// Reusable NDJSON-RPC 2.0 ACP mock fixture for gateway run.mjs / acp.mjs tests.
// Cross-platform (Windows/Linux/Android): invoked via process.execPath when PATHS.agy ends with .mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RUNNER_SRC = String.raw`import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { spawn } from "node:child_process";

const scriptPath = process.env.AGY_MOCK_SCRIPT || new URL("./acp-script.json", import.meta.url);
const recordPath = process.env.AGY_MOCK_RECORD || new URL("./acp-record.json", import.meta.url);
const spec = JSON.parse(fs.readFileSync(scriptPath, "utf8"));

const rec = {
  pid: process.pid,
  argv: process.argv.slice(2),
  env: {
    HOME: process.env.HOME || "",
    GEMINI_API_KEY: process.env.GEMINI_API_KEY || "",
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY || "",
    GOOGLE_GEMINI_BASE_URL: process.env.GOOGLE_GEMINI_BASE_URL || "",
    CCAPP_PRIV_SESS: process.env.CCAPP_PRIV_SESS || "",
  },
  requests: [],
  configOptions: [],
  prompts: [],
  permReplies: [],
  cancelled: false,
  closed: false,
};
const saveRec = () => { try { fs.writeFileSync(recordPath, JSON.stringify(rec, null, 2)); } catch {} };
saveRec();

if (spec.markerFile) {
  try { fs.mkdirSync(path.dirname(spec.markerFile), { recursive: true }); fs.writeFileSync(spec.markerFile, "called\n"); } catch {}
}
if (spec.rawBeforeHandshake) {
  const r = spec.rawBeforeHandshake;
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  process.exit(r.exitCode ?? 0);
}
if (spec.closeStdinAndExit != null) {
  try { process.stdin.destroy(); } catch {}
  process.exit(spec.closeStdinAndExit);
}

const send = (obj) => { process.stdout.write(JSON.stringify(obj) + "\n"); };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
let nextServerId = 9000;
const pendingServerReqs = new Map();
let activeSessionId = spec.sessionId || crypto.randomUUID();
let turnIdx = 0;
let holdResolvers = [];

async function runTurn(promptMsg) {
  const idx = turnIdx++;
  const steps = Array.isArray(spec.turns?.[idx]) ? spec.turns[idx] : (spec.turns?.[idx] ? [spec.turns[idx]] : []);
  let replySpec = null;
  for (const st of steps) {
    if (!st) continue;
    if (st.delayMs > 0) await delay(st.delayMs);
    if (st.raw != null) process.stdout.write(String(st.raw) + "\n");
    if (st.stdout != null) process.stdout.write(String(st.stdout));
    if (st.stderr != null) process.stderr.write(String(st.stderr));
    if (st.transcript) {
      fs.mkdirSync(path.dirname(st.transcript.file), { recursive: true });
      fs.writeFileSync(st.transcript.file, st.transcript.content);
    }
    if (st.update) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: activeSessionId, update: st.update } });
    }
    if (st.perm) {
      const rpcId = st.perm.rpcId ?? (++nextServerId);
      const waitReply = new Promise((resolve) => {
        pendingServerReqs.set(rpcId, resolve);
      });
      send({
        jsonrpc: "2.0",
        id: rpcId,
        method: "session/request_permission",
        params: {
          sessionId: activeSessionId,
          toolCall: st.perm.toolCall,
          options: st.perm.options || [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      const reply = st.perm.noWait ? null : await waitReply;
      rec.permReplies.push({ rpcId, id: st.perm.id || null, reply });
      saveRec();
    }
    if (st.holdPipeMs > 0) {
      const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, " + Number(st.holdPipeMs) + ")"], {
        cwd: os.tmpdir(),
        detached: true,
        stdio: ["ignore", process.stdout, "ignore"],
      });
      holder.unref();
    }
    if (st.exitCode != null) {
      saveRec();
      process.exit(st.exitCode);
    }
    if (st.hold) {
      await new Promise((resolve) => holdResolvers.push(resolve));
    }
    if (st.reply) replySpec = st.reply;
  }
  if (replySpec?.error) {
    send({ jsonrpc: "2.0", id: promptMsg.id, error: replySpec.error });
  } else {
    send({ jsonrpc: "2.0", id: promptMsg.id, result: replySpec || { stopReason: "end_turn" } });
  }
  const afterSteps = Array.isArray(spec.afterTurns?.[idx]) ? spec.afterTurns[idx] : [];
  for (const st of afterSteps) {
    if (!st) continue;
    if (st.delayMs > 0) await delay(st.delayMs);
    if (st.update) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: activeSessionId, update: st.update } });
    if (st.perm) {
      const rpcId = st.perm.rpcId ?? (++nextServerId);
      const waitReply = new Promise((resolve) => { pendingServerReqs.set(rpcId, resolve); });
      send({
        jsonrpc: "2.0", id: rpcId, method: "session/request_permission",
        params: {
          sessionId: activeSessionId, toolCall: st.perm.toolCall,
          options: st.perm.options || [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }, { optionId: "reject_once", kind: "reject_once", name: "Reject" }],
        },
      });
      const reply = st.perm.noWait ? null : await waitReply;
      rec.permReplies.push({ rpcId, id: st.perm.id || null, reply });
      saveRec();
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { return; }

  if (msg.id != null && !msg.method && pendingServerReqs.has(msg.id)) {
    const res = pendingServerReqs.get(msg.id);
    pendingServerReqs.delete(msg.id);
    res(msg.result ?? msg.error ?? {});
    return;
  }

  rec.requests.push({ id: msg.id ?? null, method: msg.method, params: msg.params ?? null });
  if (msg.method === "session/set_config_option") rec.configOptions.push(msg.params);
  if (msg.method === "session/prompt") rec.prompts.push(msg.params);
  saveRec();

  if (msg.method === "initialize") {
    if (spec.initDelayMs > 0) await delay(spec.initDelayMs);
    if (spec.initError) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: spec.initError } });
    else send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "agy", version: spec.version || "1.0.0" } } });
    return;
  }
  if (msg.method === "authenticate") {
    if (spec.authError) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: spec.authError } });
    else send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/new" || msg.method === "session/load") {
    if (spec.sessionDelayMs > 0) await delay(spec.sessionDelayMs);
    if (msg.method === "session/load" && spec.resumeError) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: spec.resumeError } });
      return;
    }
    activeSessionId = spec.sessionId || msg.params?.sessionId || activeSessionId;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        configOptions: spec.configOptions || [],
        models: spec.models || undefined,
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: spec.configOptions || [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    runTurn(msg).catch((e) => {
      try { send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: e.message } }); } catch {}
    });
    return;
  }
  if (msg.method === "session/cancel") {
    rec.cancelled = true;
    saveRec();
    const list = holdResolvers.splice(0);
    for (const r of list) r();
    return;
  }
  if (msg.method === "session/close") {
    rec.closed = true;
    saveRec();
    const list = holdResolvers.splice(0);
    for (const r of list) r();
    if (spec.closeDelayMs > 0) await delay(spec.closeDelayMs);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    setTimeout(() => process.exit(0), 20);
    return;
  }
  if (msg.id != null) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

export function createAcpMock(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const cli = path.join(dir, "fake-agy.mjs");
  const scriptPath = path.join(dir, "acp-script.json");
  const recordPath = path.join(dir, "acp-record.json");
  fs.writeFileSync(cli, RUNNER_SRC, { mode: 0o700 });
  const setScript = (spec = {}) => {
    fs.rmSync(recordPath, { force: true });
    fs.writeFileSync(scriptPath, JSON.stringify(spec));
  };
  const readRecord = () => {
    try { return JSON.parse(fs.readFileSync(recordPath, "utf8")); }
    catch { return null; }
  };
  setScript({});
  return { cli, scriptPath, recordPath, setScript, readRecord };
}
