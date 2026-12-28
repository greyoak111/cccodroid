import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("S1..S5: pre-deletion salvage patches are present in cccodroid-only modules", () => {
  // S1: ccverified.mjs uses fetchBufCapped with 2 MiB / 16 KiB caps
  const ccv = readRel("gateway/gw/ccverified.mjs");
  assert.match(ccv, /fetchBufCapped/);
  assert.match(ccv, /2 << 20/);
  assert.match(ccv, /16 << 10/);

  // S2: seal.mjs skips symlinks in mdUnder/userPluginFiles/pluginFiles and uses random hex tmp
  const seal = readRel("gateway/gw/seal.mjs");
  assert.match(seal, /lstatSync\(d\)\.isSymbolicLink\(\)/);
  assert.match(seal, /e\.isSymbolicLink\(\)/);
  assert.match(seal, /randomBytes/);

  // S3: custom.mjs has treeUsage wired into runCapped & exported in _customForTest
  const custom = readRel("gateway/gw/custom.mjs");
  assert.match(custom, /function treeUsage\(/);
  assert.match(custom, /Math\.max\(\(st\.blocks \|\| 0\) \* 512, st\.size \|\| 0\)/);
  assert.match(custom, /treeUsage/);

  // S4a & S4b: backfill.mjs and session-rewind.mjs#rewindFiles pass UC_SEALED when sealed()
  const backfill = readRel("gateway/gw/backfill.mjs");
  assert.match(backfill, /ucPending\(sealed\(\)\s*\?\s*UC_SEALED\s*:\s*null\)/);
  const sessops = readRel("gateway/gw/session-rewind.mjs");
  assert.match(sessops, /ucPending\(sealed\(\)\s*\?\s*UC_SEALED\s*:\s*null\)/);

  // S5: login.mjs writes rate limits via writeAtomic
  const login = readRel("gateway/gw/login.mjs");
  assert.match(login, /writeAtomic\(RL_FILE,/);
});

test("S3 behavioral: custom.mjs treeUsage accounts for logical size on sparse files and ignores symlinks", async () => {
  const { _customForTest } = await import("../gw/custom.mjs");
  assert.equal(typeof _customForTest.treeUsage, "function");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cc-treeusage-"));
  try {
    const f = path.join(tmp, "sparse.bin");
    const fd = fs.openSync(f, "w");
    fs.ftruncateSync(fd, 2 * 1024 * 1024);
    fs.closeSync(fd);
    fs.symlinkSync("/etc/hosts", path.join(tmp, "link"));

    const usage = _customForTest.treeUsage(tmp);
    assert.ok(usage.bytes >= 2 * 1024 * 1024, `expected >= 2 MiB logical bytes, got ${usage.bytes}`);
    assert.ok(usage.files >= 2, `expected >= 2 entries, got ${usage.files}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Group A security invariants: cc-seal, claudeseal, access, gwpin, projtrust, userconf, providers", () => {
  const ccSeal = readRel("gateway/guard/cc-seal.mjs");
  assert.match(ccSeal, /const siblingHome = path\.basename\(HERE\) === "app" \? path\.resolve\(HERE, "\.\.", "home"\) : "";/);
  assert.match(ccSeal, /const home = deployedApp \? siblingHome :/);
  assert.match(ccSeal, /if \(cs\.ok !== true\) cs\.ok = false;/);
  assert.ok(ccSeal.indexOf("versionOnly") < ccSeal.indexOf("if (cs.ok === false)"));

  const claudeSeal = readRel("gateway/gw/claudeseal.mjs");
  assert.match(claudeSeal, /if \(!ref\) return !DEPLOYED;/);
  assert.match(claudeSeal, /if \(ref\.ok === false\) return false;/);

  const access = readRel("gateway/gw/access.mjs");
  assert.match(access, /o !== `http:\/\/\$\{host\}`/);

  const gwpin = readRel("gateway/gw/gwpin.mjs");
  assert.match(gwpin, /PIN_BAD/);
  assert.match(gwpin, /O_NOFOLLOW/);
  assert.match(gwpin, /O_NONBLOCK/);

  const projtrust = readRel("gateway/gw/projtrust.mjs");
  assert.match(projtrust, /lstatSync\(f\)/);

  const userconf = readRel("gateway/gw/userconf.mjs");
  assert.match(userconf, /<scan-error>/);

  const providers = readRel("gateway/gw/providers.mjs");
  assert.match(providers, /if \(stateUnread\(PROVIDERS_FILE\)\)/);
});

test("Group B/C invariants: queue non-escalation & fail-closed START_GUARDS, reconcile GONE_CACHE", () => {
  const queue = readRel("gateway/gw/queue.mjs");
  assert.match(queue, /onSafeModeChange/);
  assert.match(queue, /return "hold";/);

  const reconcile = readRel("gateway/gw/reconcile.mjs");
  assert.match(reconcile, /let GONE_CACHE = null;/);
  assert.match(reconcile, /finally \{\s*OWNED = null;\s*GONE_CACHE = null;\s*\}/);

  const settings = readRel("gateway/gw/settings.mjs");
  const store = readRel("gateway/gw/settings-store.mjs");
  assert.match(settings, /if \(!updateSettings\(patch\)\)/);
  assert.match(store, /const saved = writeSettings\(\{ \.\.\.SETTINGS, \.\.\.changes \}\);/);
  assert.match(store, /if \(saved \|\| keepOnFailure\) Object\.assign\(SETTINGS, changes\);/);
});

test("http.mjs readJsonObj rejects invalid JSON and non-object JSON with 400", async () => {
  const { readJsonObj } = await import("../gw/http.mjs");

  const makeReqRes = (body) => {
    const req = Readable.from([Buffer.from(body, "utf8")]);
    const res = {
      status: 0,
      headers: null,
      body: "",
      writeHead(s, h) { this.status = s; this.headers = h; },
      end(b) { this.body = String(b || ""); },
    };
    return { req, res };
  };

  {
    const { req, res } = makeReqRes("{bad");
    const out = await readJsonObj(req, res);
    assert.equal(out, null);
    assert.equal(res.status, 400);
  }
  {
    const { req, res } = makeReqRes("[1,2,3]");
    const out = await readJsonObj(req, res);
    assert.equal(out, null);
    assert.equal(res.status, 400);
  }
  {
    const { req, res } = makeReqRes('{"ok":true}');
    const out = await readJsonObj(req, res);
    assert.deepEqual(out, { ok: true });
    assert.equal(res.status, 0);
  }
});
