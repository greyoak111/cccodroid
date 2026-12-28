import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

// 私有目录里的 Bionic 工具需要 termux-exec 在 envp 中辨认应用目录及 linker 模式。
// 仅传递加载器所需变量，系统工具仍用空环境。
const LOADER_ENV_KEYS = [
  "LD_PRELOAD", "LD_LIBRARY_PATH", "CCAPP_LD", "CCAPP_BIONIC_PRELOAD", "CCAPP_EXEC",
  "TERMUX_APP__DATA_DIR", "TERMUX_APP__LEGACY_DATA_DIR", "TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE",
  "ANDROID_ROOT", "ANDROID_DATA", "CCAPP_GLIBC_LIB", "CCAPP_EXEC_DEBUG", "CCAPP_PREFIX", "PREFIX",
];
function loaderEnv(env = process.env) {
  const out = {};
  for (const k of LOADER_ENV_KEYS) if (env[k]) out[k] = env[k];
  return out;
}

export function lockCandidates(platform = process.platform, env = process.env, execPath = process.execPath) {
  if (platform === "darwin") return [{ tool: "/usr/bin/lockf", args: ["-s", "-t", "0", "3"], env: {}, busy: 75 }];
  const prefix = env.CCAPP_PREFIX || "";
  const lenv = loaderEnv(env);
  const seen = new Set(), out = [];
  const push = (tool, useLoaderEnv = false) => {
    if (!tool || seen.has(tool)) return;
    seen.add(tool);
    out.push({ tool, args: ["-n", "3"], env: useLoaderEnv ? lenv : {}, busy: 1 });
  };
  push("/system/bin/flock", false);
  push("/usr/bin/flock", false);
  push("/bin/flock", false);
  if (prefix) push(path.join(prefix, "bin", "flock"), true);
  if (execPath) push(path.join(path.dirname(execPath), "flock"), true);
  return out;
}

// 只有锁工具继承到 fd 3。Node 打开的描述符默认 close-on-exec，锁随父进程
// 最后一个描述符关闭释放。不要 unlink，也不要向普通 CLI 传递该描述符。
export function acquireHomeLease(home, options = {}) {
  const file = path.join(fs.realpathSync(home), ".cccodroid-gateway.lock");
  const { O_RDWR, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1) throw new Error("HOME_LOCK_NOT_REGULAR");
    const candidates = options.candidates || lockCandidates();
    let locked = false, lastErr = null;
    for (const c of candidates) {
      const r = spawnSync(c.tool, c.args, { stdio: ["ignore", "ignore", "pipe", fd], timeout: 3000, env: c.env || {} });
      if (r.error) { lastErr = r.error; continue; }
      if (r.status === 0) { locked = true; break; }
      // 竞争失败说明该锁工具可用且已被另一实例持有：立即报忙，绝不换另一候选绕过同一把锁。
      if (r.status === c.busy) {
        throw Object.assign(new Error("HOME_LOCK_BUSY"), { code: "HOME_LOCK_BUSY", status: r.status });
      }
      lastErr = Object.assign(new Error("HOME_LOCK_FAILED"), { code: "HOME_LOCK_FAILED", status: r.status });
    }
    if (!locked) throw lastErr || Object.assign(new Error("HOME_LOCK_NO_TOOL"), { code: "HOME_LOCK_NO_TOOL" });
    const after = fs.lstatSync(file);
    if (after.ino !== before.ino || after.dev !== before.dev || after.nlink !== 1) throw new Error("HOME_LOCK_CHANGED");
    let held = true;
    return Object.freeze({ release() { if (held) { held = false; fs.closeSync(fd); } } });
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}
