import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

// 只有锁工具继承到 fd 3。Node 打开的描述符默认 close-on-exec，锁随父进程
// 最后一个描述符关闭释放。不要 unlink，也不要向普通 CLI 传递该描述符。
export function acquireHomeLease(home) {
  const file = path.join(fs.realpathSync(home), ".cccodroid-gateway.lock");
  const { O_RDWR, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1) throw new Error("HOME_LOCK_NOT_REGULAR");
    const darwin = process.platform === "darwin";
    const tool = darwin ? "/usr/bin/lockf" : fs.existsSync("/system/bin/flock") ? "/system/bin/flock" : "/usr/bin/flock";
    const args = darwin ? ["-s", "-t", "0", "3"] : ["-n", "3"];
    const r = spawnSync(tool, args, { stdio:["ignore","ignore","pipe",fd], timeout:3000, env:{} });
    if (r.error) throw r.error;
    if (r.status !== 0) {
      const code = r.status === (darwin ? 75 : 1) ? "HOME_LOCK_BUSY" : "HOME_LOCK_FAILED";
      throw Object.assign(new Error(code), { code, status:r.status });
    }
    const after = fs.lstatSync(file);
    if (after.ino !== before.ino || after.dev !== before.dev || after.nlink !== 1) throw new Error("HOME_LOCK_CHANGED");
    let held = true;
    return Object.freeze({ release() { if (held) { held = false; fs.closeSync(fd); } } });
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}
