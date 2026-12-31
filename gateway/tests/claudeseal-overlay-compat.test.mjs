import "../gw/config.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatProcMapsDev, lastSealInvalidWhy, sealStillValid } from "../gw/claudeseal.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claudeseal-compat-"));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test("claudeseal：Linux makedev 保留完整的 32 位主设备号与次设备号", () => {
  for (const [major, minor] of [[0x1234n, 0x56789n], [0x12345678n, 0xf56789abn], [0xf56789abn, 0x12345678n]]) {
    const dev = (minor & 0xffn) | ((major & 0xfffn) << 8n) | ((minor & ~0xffn) << 12n) | ((major & ~0xfffn) << 32n);
    assert.equal(formatProcMapsDev(dev), major.toString(16) + ":" + minor.toString(16));
  }
});

test("claudeseal：OverlayFS 挂载点路径元数据复核与子进程 exec 前过渡态兼容", () => {
  const root = fs.mkdtempSync(path.join(tmpDir, "ovl-"));
  const verDir = path.join(root, "2.1.358");
  const procRoot = path.join(root, "proc");
  const pid = 4242;
  fs.mkdirSync(verDir, { recursive: true });
  fs.mkdirSync(path.join(procRoot, String(pid)), { recursive: true });
  fs.mkdirSync(path.join(procRoot, "self"), { recursive: true });

  const realClaude = path.join(verDir, "claude");
  const fakeLoader = path.join(root, "libldlinux.so");
  const fakeGwNode = path.join(root, "gw-node");
  const otherDir = path.join(root, "other");
  fs.mkdirSync(otherDir, { recursive: true });
  const otherClaude = path.join(otherDir, "claude");
  const symDir = path.join(root, "sym");
  fs.mkdirSync(symDir, { recursive: true });
  const symClaude = path.join(symDir, "claude");

  for (const f of [realClaude, fakeLoader, fakeGwNode, otherClaude]) {
    fs.writeFileSync(f, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  fs.symlinkSync(realClaude, symClaude);
  fs.symlinkSync(fakeGwNode, path.join(procRoot, "self", "exe"));

  const st = fs.statSync(realClaude, { bigint: true });
  const dirSt = fs.statSync(verDir, { bigint: true });
  const sealSnap = {
    ok: true,
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    ctimeNs: st.ctimeNs,
    dirDev: dirSt.dev,
    dirIno: dirSt.ino,
    dirCtimeNs: dirSt.ctimeNs,
    linkDev: st.dev,
    linkIno: st.ino,
    linkCtimeNs: st.ctimeNs,
  };

  // OverlayFS：maps 记录底层块设备号 fe:99（与上层 stat.dev 不同），存活路径 lstat 与快照一致时正常通过
  const procExe = path.join(procRoot, String(pid), "exe");
  const procMaps = path.join(procRoot, String(pid), "maps");
  fs.symlinkSync(fakeLoader, procExe);
  fs.writeFileSync(procMaps, [
    `7f00000000-7f00020000 r-xp 00000000 fe:99 9999991 ${fakeLoader}`,
    `7f10000000-7f12000000 r-xp 00000000 fe:99 9999992 ${realClaude}`,
  ].join("\n") + "\n");
  assert.equal(sealStillValid(realClaude, sealSnap, pid, { strictMaps: false, procRoot }), true);
  assert.equal(sealStillValid(realClaude, sealSnap, pid, { strictMaps: true, procRoot }), true);

  // 已失效映射带 (deleted) 标记时不予通过
  fs.writeFileSync(procMaps, [
    `7f00000000-7f00020000 r-xp 00000000 fe:99 9999991 ${fakeLoader}`,
    `7f10000000-7f12000000 r-xp 00000000 fe:99 9999992 ${realClaude} (deleted)`,
  ].join("\n") + "\n");
  assert.equal(sealStillValid(realClaude, sealSnap, pid, { strictMaps: false, procRoot }), false);
  assert.equal(lastSealInvalidWhy(), "proc-maps-target-deleted");

  // 不同目录同名文件或符号链接条目经 lstat 校验不匹配
  for (const altPath of [otherClaude, symClaude]) {
    fs.writeFileSync(procMaps, [
      `7f00000000-7f00020000 r-xp 00000000 fe:99 9999991 ${fakeLoader}`,
      `7f10000000-7f12000000 r-xp 00000000 fe:99 9999993 ${altPath}`,
    ].join("\n") + "\n");
    assert.equal(sealStillValid(realClaude, sealSnap, pid, { strictMaps: false, procRoot }), false);
    assert.equal(lastSealInvalidWhy(), "proc-maps-target-mismatch");
  }

  // 尚未映射目标二进制时：启动初期放行，init 后 strictMaps=true 要求已映射
  fs.writeFileSync(procMaps, [
    `7f00000000-7f00020000 r-xp 00000000 fe:99 9999991 ${fakeLoader}`,
    `7f10000000-7f12000000 r-xp 00000000 fe:99 9999994 ${fakeGwNode}`,
  ].join("\n") + "\n");
  assert.equal(sealStillValid(realClaude, sealSnap, pid, { strictMaps: false, procRoot }), true);
  assert.equal(sealStillValid(realClaude, sealSnap, pid, { strictMaps: true, procRoot }), false);
  assert.equal(lastSealInvalidWhy(), "proc-maps-missing-strict");

  // 直跑模式下子进程 fork 后尚未完成 execve 时 /proc/<pid>/exe 仍指向父进程自身
  fs.unlinkSync(procExe);
  fs.symlinkSync(fakeGwNode, procExe);
  assert.equal(sealStillValid(realClaude, sealSnap, pid, { strictMaps: false, procRoot }), true);
  assert.equal(sealStillValid(realClaude, sealSnap, pid, { strictMaps: true, procRoot }), false);
  assert.equal(lastSealInvalidWhy(), "proc-exe-mismatch");
});
