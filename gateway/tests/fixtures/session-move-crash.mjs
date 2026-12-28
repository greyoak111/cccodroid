// Synthetic crash driver. It only touches the isolated HOME passed by session-move-crash.test.mjs.
import fs from "node:fs";
import path from "node:path";

const [home, phase, sid, src, dst] = process.argv.slice(2);
const KEEP = new Set(["CCAPP_LD", "CCAPP_BIONIC_PRELOAD", "CCAPP_GLIBC_LIB", "CCAPP_GLIBC_PRELOAD"]);
for (const k of Object.keys(process.env)) if (/^(CCAPP_|CLAUDE_CODE_|ANTHROPIC_)/.test(k) && !KEEP.has(k)) delete process.env[k];
const ws = path.join(home, "workspace"), prefix = path.join(home, "usr");
Object.assign(process.env, {
  CCAPP_TEST: "1", CCAPP_HOME: home, HOME: home, CCAPP_WORKSPACE: ws, CCAPP_PREFIX: prefix,
  CCAPP_PORT: "8898", CCAPP_LOG: path.join(home, "gateway.log"), CCAPP_TMP: home,
});
const { moveSession } = await import("../../gw/projects.mjs");
const { findSessionCopies } = await import("../../gw/sessions.mjs");
const side = path.join(path.dirname(src), sid), sideDst = path.join(path.dirname(dst), sid);

if (phase === "rewrite") {
  const open = fs.openSync, write = fs.writeSync, fdPath = new Map();
  fs.openSync = (p, ...args) => { const fd = open(p, ...args); fdPath.set(fd, String(p)); return fd; };
  fs.writeSync = (fd, buf, off, len, pos) => {
    const name = fdPath.get(fd) || "";
    if (Buffer.isBuffer(buf) && name.startsWith(dst + ".mv-") && !name.endsWith(".json")) {
      write(fd, buf, off, Math.min(len, 16), pos); process.exit(97);
    }
    return write(fd, buf, off, len, pos);
  };
}
if (["beforePublish", "afterPublish", "afterSide"].includes(phase)) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    const publishing = String(to) === dst && String(from).startsWith(dst + ".mv-") && !String(from).endsWith(".json");
    if (publishing && phase === "beforePublish") process.exit(97);
    rename(from, to);
    if ((publishing && phase === "afterPublish") || (phase === "afterSide" && String(from) === side && String(to) === sideDst)) process.exit(97);
  };
}
if (["beforeSourceDelete", "afterSourceDelete"].includes(phase)) {
  const rm = fs.rmSync;
  fs.rmSync = (p, ...args) => {
    if (String(p) === src && phase === "beforeSourceDelete") process.exit(97);
    rm(p, ...args);
    if (String(p) === src && phase === "afterSourceDelete") process.exit(97);
  };
}

try {
  const result = moveSession(sid, null, path.basename(path.dirname(src)));
  if (phase !== "retry") {
    console.error("crash point was not reached: " + phase);
    process.exit(98);
  }
  console.log(JSON.stringify({ ok: true, result, copies: findSessionCopies(sid).map((x) => x.project) }));
} catch (e) {
  if (phase !== "retry") { console.error(e.stack); process.exit(99); }
  console.log(JSON.stringify({ ok: false, error: e.message, copies: findSessionCopies(sid).map((x) => x.project) }));
}
process.exit(0);
