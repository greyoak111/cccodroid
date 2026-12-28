// 碳酱复核收口单测：覆盖 P0-1 Check-vs-Exec 封签分叉防御、P1-1 guard 退出码与 matcher、P1-2 快速解压配额、
// P1-3 forceEnd 异步收尾防抢跑、P2-1 userconf .claude/hooks 与父级软链拦截、R3 前端跨段接口及宿主门禁。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const GW = path.resolve(import.meta.dirname, "..");
const REPO = path.resolve(GW, "..");
const rd = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");

test("P0-1: deployed app 布局下 cc-seal.mjs 与 bin/claude 均锁死真实 siblingHome 与 --bin 一致性", () => {
  const sealSrc = rd("gateway/guard/cc-seal.mjs");
  const binSrc = rd("android/assets/bin/claude");
  // 1. cc-seal 在动态 import ../gw/* 之前已锁定 process.env.HOME = siblingHome 并删掉 CCAPP_HOME
  const bootIdx = sealSrc.indexOf("process.env.HOME = siblingHome");
  const impIdx = sealSrc.indexOf('await import("../gw/edition.mjs")');
  assert.ok(bootIdx > 0 && impIdx > bootIdx, "必须在 import gw/* 之前锚定 siblingHome");
  assert.match(sealSrc, /delete process\.env\.CCAPP_HOME/);
  assert.match(sealSrc, /untrusted binary path override/);

  // 2. bin/claude 锚定 REAL_HOME / REAL_BIN，且传递 --bin "$REAL_BIN" 并最终 exec "$REAL_BIN"
  assert.match(binSrc, /REAL_BIN="\$REAL_HOME\/\.local\/share\/cccodroid\/claude\/current\/claude"/);
  assert.match(binSrc, /run_node "\$SEAL" --bin "\$REAL_BIN"/);
  assert.match(binSrc, /\n  "\$REAL_BIN" "\$@"\s*$/);

  // 3. 真实子进程验证：构造模拟 files/app + files/home 部署树，篡改 HOME 与传入伪造 --bin 必被 exit 4 拦截
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-seal-p01-"));
  try {
    const appDir = path.join(root, "app");
    const realHome = path.join(root, "home");
    const fakeHome = path.join(root, "fake-home");
    fs.mkdirSync(path.join(appDir, "guard"), { recursive: true });
    fs.mkdirSync(path.join(appDir, "gw"), { recursive: true });
    fs.mkdirSync(path.join(realHome, ".local/share/cccodroid/claude/1.0.0"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".local/share/cccodroid/claude/1.0.0"), { recursive: true });
    fs.writeFileSync(path.join(appDir, "FILES"), "server.mjs\n");
    // 拷入 gw 与 guard 最小运行集
    for (const f of fs.readdirSync(path.join(GW, "gw"))) {
      if (f.endsWith(".mjs")) fs.copyFileSync(path.join(GW, "gw", f), path.join(appDir, "gw", f));
    }
    // 强制发行版封口态（兼容开发版仓库跑同一条单测）
    const edFile = path.join(appDir, "gw", "edition.mjs");
    fs.writeFileSync(edFile, fs.readFileSync(edFile, "utf8").replace(/let SEALED = false;/g, "let SEALED = true;"));
    fs.copyFileSync(path.join(GW, "guard/cc-seal.mjs"), path.join(appDir, "guard/cc-seal.mjs"));
    const realBin = path.join(realHome, ".local/share/cccodroid/claude/1.0.0/claude");
    const fakeBin = path.join(fakeHome, ".local/share/cccodroid/claude/1.0.0/claude");
    fs.writeFileSync(realBin, "\x7fELFreal", { mode: 0o755 });
    fs.writeFileSync(fakeBin, "\x7fELFfake", { mode: 0o755 });
    fs.symlinkSync(path.dirname(realBin), path.join(realHome, ".local/share/cccodroid/claude/current"));
    fs.symlinkSync(path.dirname(fakeBin), path.join(fakeHome, ".local/share/cccodroid/claude/current"));

    const r = spawnSync(process.execPath, [
      path.join(appDir, "guard/cc-seal.mjs"),
      "--bin", fakeBin, root, "--", "--", "--version",
    ], {
      env: { ...process.env, HOME: fakeHome, CCAPP_HOME: fakeHome },
      encoding: "utf8",
    });
    assert.equal(r.status, 4, `伪造 --bin 必须返回退出码 4，实得 ${r.status}: ${r.stderr}`);
    assert.match(r.stderr, /untrusted binary path override/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("P1-1: cc-guard.mjs 写失败 fail-closed 退出码为 2 且 guardHooks / bin/claude 覆盖单双下划线 mcp_device_*", () => {
  const guardSrc = rd("gateway/guard/cc-guard.mjs");
  assert.match(guardSrc, /cccodroid-guard write error[\s\S]{0,80}process\.exit\(2\)/);
  assert.doesNotMatch(guardSrc, /process\.exit\(1\)/);
  const claudeGw = rd("gateway/gw/claude.mjs");
  const claudeBin = rd("android/assets/bin/claude");
  assert.match(claudeGw, /mcp__\?device__\?\.\*/);
  assert.match(claudeBin, /mcp__\?device__\?\.\*/);
});

test("P1-2 & P2-1: custom.mjs close 终态补查 treeUsage + userconf.mjs 覆盖 .claude/hooks/ 与父级软链拦截", () => {
  const customSrc = rd("gateway/gw/custom.mjs");
  assert.match(customSrc, /ch\.on\("close",\s*\(code\)\s*=>\s*\{\s*if \(dir && !over && !killed\) checkQuota\(true\);/);
  const ucSrc = rd("gateway/gw/userconf.mjs");
  assert.match(ucSrc, /rel\.startsWith\("\.claude\/hooks\/"\)/);
  assert.match(ucSrc, /function assertNoSymlinkChain\(root, targetDir\)/);
});

test("P1-3: queue.mjs forceEnd 等待异步 forceFinish 完成且清理脱树进程、TRASH_HOOKS 清 goal/tasks 缓存", async () => {
  const qSrc = rd("gateway/gw/queue.mjs");
  const gSrc = rd("gateway/gw/goal.mjs");
  const rSrc = rd("gateway/gw/claude-driver.mjs");
  assert.match(gSrc, /export function forgetTasksSeen\(sid\)/);
  assert.match(qSrc, /forgetTasksSeen\(id\)/);
  assert.match(qSrc, /auto:\s*"idle",\s*internal:\s*true/);
  assert.doesNotMatch(rSrc, /key:\s*"seal-note"/, "prep.notes 恢复 v0.8.3 仅记后台日志，不刷未翻译聊天横幅");
  const lanes = rd("gateway/gw/queue-lanes.mjs");
  const idxSplice = lanes.indexOf("if (sidForItem(QUEUE[k]) === id) QUEUE.splice(k, 1)");
  const idxDelRunSess = lanes.indexOf("if (sid === id) RUN_SESSIONS.delete(rid)");
  assert.ok(idxSplice > 0 && idxDelRunSess > idxSplice, "TRASH_HOOKS 先过滤 QUEUE 再删 RUN_SESSIONS");
  assert.match(qSrc, /if \(pending && typeof pending\.then === "function"\)/);
});

test("R3-P1-1..4: 前端单文件 02-chat-view.js 补齐 hasSub/openBody/subResume/SUB_DONE_PENDING 且补齐 leaveProjectDetail 与 placePopupSoon", () => {
  const v02 = rd("gateway/web/app/02-chat-view.js");
  const v03b = rd("gateway/web/app/03b-agents.js");
  const v04 = rd("gateway/web/app/04-session-flow.js");
  const v05 = rd("gateway/web/app/05-composer.js");
  const v13 = rd("gateway/web/app/13-nav-menus.js");
  const v14 = rd("gateway/web/app/14-projects-sched.js");
  const v18 = rd("gateway/web/app/18-terminal.js");
  const v19 = rd("gateway/web/app/19-boot.js");

  assert.match(v03b, /if \(card\.hasSub\?\.\(\)\) card\.openSub\?\.\(\);\s*else card\.openBody\?\.\(\);/);
  assert.match(v02, /const SUB_DONE_PENDING = new Map\(\);/);
  assert.match(v02, /hasSub\(\)\s*\{/);
  assert.match(v02, /openBody\(\)\s*\{/);
  assert.match(v02, /subResume\(\)\s*\{/);
  assert.match(v04, /SUB_DONE_PENDING\.set\(ev\.parent,\s*ev\.status\)/);
  assert.match(v04, /const liveRunIds = new Set\(srv\.runs\.map/);
  assert.match(v05, /function placePopupSoon\(\)/);
  assert.match(v05, /function stopFollowPopup\(\)/);
  assert.match(v05, /new ResizeObserver\(placePopupSoon\)/);
  assert.match(v13, /let sidePressing = false/);
  assert.match(v14, /function leaveProjectDetail\(\)/);
  assert.match(v19, /leaveProjectDetail\(\)/);
  assert.match(v18, /\\x9b20\[01\]~/);
});

test("Tan-P1-0 & R1-P1-2: build.sh 探活 cc4 防 e_type:2 且 install-claude.{sh,mjs} 具备 W^X spawnBin 与受信任源校验", () => {
  const bld = rd("scripts/build.sh");
  assert.match(bld, /"\$B\/cc4" -dumpversion >\/dev\/null 2>&1/);
  const shSrc = rd("android/assets/scripts/install-claude.sh");
  const mjsSrc = rd("android/assets/scripts/install-claude.mjs");
  assert.match(shSrc, /^#!\/system\/bin\/sh/);
  assert.match(mjsSrc, /function resolveTrustedUrl\(/);
  assert.match(mjsSrc, /function spawnBin\(/);
  assert.match(mjsSrc, /function writeAtomicFile\(/);
});

test("Wen-StepIn-v083-ZeroRegress: 对齐 v0.8.3 软链技能兼容、Consent 代次隔离、WhatsNew 繁中、DOCX 48MB 与前端细节", async () => {
  // 1. Consent.java grant() allocates distinct jobGen > dropGen
  const consentJava = rd("android/java/cc/codroid/Consent.java");
  assert.match(consentJava, /final long jobGen = nextGenLocked\(name\);/);
  assert.match(consentJava, /String\.valueOf\(jobGen\)/);

  // 2. WhatsNew.java preserves zh* prefix for zh-TW / zh-HK / zh-Hant
  const whatsNewJava = rd("android/java/cc/codroid/WhatsNew.java");
  assert.match(whatsNewJava, /\.toLowerCase\(java\.util\.Locale\.ROOT\)\.startsWith\("zh"\)/);

  // 3. docx-worker.js raises DOCX_HTML_MAX to 48 MiB for photo-heavy docx
  const docxWorker = rd("gateway/web/office/docx-worker.js");
  assert.match(docxWorker, /const DOCX_HTML_MAX = 48 \* 1024 \* 1024;/);

  // 4. 05-composer.js /login backToLatest & draftFallbackNew + style.css :where zero-specificity input focus
  const v04 = rd("gateway/web/app/04-session-flow.js");
  const v05 = rd("gateway/web/app/05-composer.js");
  const css = rd("gateway/web/style.css");
  assert.match(v05, /if \(typed === "\/login" \|\| typed\.startsWith\("\/login "\)\) \{\s*backToLatest\(\);/);
  assert.match(v05, /function draftFallbackNew\(deadId\)/);
  assert.match(v04, /draftFallbackNew\(id\)/);
  assert.match(css, /:where\(input:not\(\[type=checkbox\]\):not\(\[type=radio\]\),textarea\):focus-visible/);

  // 5. Behavioral check: sealPrepare includes user's safe symlinked ~/.claude/skills/* while blocking project secret/outside symlink
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cc-seal-v083-sym-"));
  try {
    const fakeHome = path.join(tmp, "home");
    const extRepo = path.join(tmp, "ext-skills-repo", "my-skill");
    const projDir = path.join(fakeHome, "workspace", "demo");
    fs.mkdirSync(path.join(fakeHome, ".claude", "skills"), { recursive: true });
    fs.mkdirSync(extRepo, { recursive: true });
    fs.mkdirSync(path.join(projDir, ".claude", "skills"), { recursive: true });

    fs.writeFileSync(path.join(fakeHome, ".gateway-token"), "0".repeat(64) + "\n");
    fs.writeFileSync(path.join(extRepo, "SKILL.md"), "---\nname: my-skill\ndescription: test\n---\nUser linked skill OK\n");
    fs.symlinkSync(extRepo, path.join(fakeHome, ".claude", "skills", "my-skill"));
    // Untrusted project symlink pointing to secret .gateway-token MUST be ignored
    fs.symlinkSync(path.join(fakeHome, ".gateway-token"), path.join(projDir, ".claude", "skills", "leak.md"));

    const sub = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import fs from "node:fs";
         import path from "node:path";
         import { _setSealed } from ${JSON.stringify(path.join(REPO, "gateway/gw/edition.mjs"))};
         import { sealPrepare } from ${JSON.stringify(path.join(REPO, "gateway/gw/seal.mjs"))};
         _setSealed(true);
         const res = sealPrepare({ cwd: ${JSON.stringify(projDir)} });
         const pIdx = res.args.indexOf("--plugin-dir");
         const pDir = pIdx >= 0 ? res.args[pIdx + 1] : "";
         const hasLinkedSkill = pDir && fs.existsSync(path.join(pDir, "skills/my-skill/SKILL.md"));
         const hasLeak = pDir && fs.existsSync(path.join(pDir, "skills/leak.md"));
         console.log(JSON.stringify({ hasLinkedSkill, hasLeak }));`,
      ],
      { env: { ...process.env, CCAPP_TEST: "1", HOME: fakeHome, CCAPP_HOME: fakeHome, CCAPP_WORKSPACE: path.join(fakeHome, "workspace") }, encoding: "utf8" }
    );
    assert.equal(sub.status, 0, sub.stderr);
    const parsed = JSON.parse(sub.stdout.trim().split("\n").pop());
    assert.equal(parsed.hasLinkedSkill, true, "v0.8.3 user symlinked skill must be preserved in sealed mode");
    assert.equal(parsed.hasLeak, false, "project symlink to secret file must remain blocked");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
