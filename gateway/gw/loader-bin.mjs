import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

// libccrun 按 argv[0] 在去掉跳板目录后的 PATH 中找原程序。维护与诊断共用命令集合。
const CORE = ["bash", "sh", "xdg-open", "termux-open-url"];
const cache = new Map();

function layout(env, { runtime = env.CCAPP_RUNTIME, prefix = env.CCAPP_PREFIX, home = env.CCAPP_HOME, extraDirs = [] }) {
  const bin = env.CCAPP_BIN;
  return {
    dir: env.CCAPP_LOADER_BIN || (runtime && path.join(runtime, "loader-bin")),
    target: env.CCAPP_LOADER_RUN,
    sources: [...new Set([bin && path.join(bin, "../pre"), prefix && path.join(prefix, "bin"),
      home && path.join(home, ".cccodroid/bin"), bin, ...extraDirs].filter(Boolean))],
  };
}

function wanted(sources) {
  const names = new Set(CORE);
  for (const dir of sources) {
    let entries;
    try { entries = fs.readdirSync(dir); }
    catch (e) {
      // 用户命令目录可缺省。不可读的目录不能当作空目录清理。
      if (e.code === "ENOENT") continue;
      throw e;
    }
    for (const name of entries) {
      if (name.startsWith(".") || names.has(name)) continue;
      try {
        const st = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
        if (st?.isFile() && (st.mode & 0o111)) names.add(name);
      } catch (e) {
        // 单个工具的循环链接不影响其余命令。其他 I/O 故障保留旧集合，等待重试。
        if (e.code !== "ELOOP" && e.code !== "ENOTDIR") throw e;
      }
    }
  }
  return names;
}

function stamp(st) {
  return st ? [st.dev, st.ino, st.ctimeNs, st.mtimeNs].join(":") : "-";
}

function linksMatch(dir, names, target) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return false; }
  if (entries.length !== names.size) return false;
  for (const entry of entries) {
    if (!names.has(entry.name) || !entry.isSymbolicLink()) return false;
    try {
      if (fs.readlinkSync(path.join(dir, entry.name)) !== target) return false;
    } catch { return false; }
  }
  return true;
}

// 旧链一直可见到换名成功。换名失败不删除旧链，也不记成功缓存。
function replaceLink(dir, name, target) {
  const tmp = path.join(dir, ".ccrun-" + randomUUID());
  fs.symlinkSync(target, tmp);
  try { fs.renameSync(tmp, path.join(dir, name)); }
  catch (e) {
    // 仅清理由本次创建、尚未发布的临时链。
    fs.unlinkSync(tmp);
    throw e;
  }
}

export function refreshLoaderBin(env, options = {}) {
  if (env.CCAPP_EXEC !== "loader") return "";
  const { dir, target, sources } = layout(env, options);
  if (!dir || !target || !path.isAbsolute(dir) || !path.isAbsolute(target)) return "";
  try {
    if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return "";
    const dest = () => fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    let st = dest();
    if (!st) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      st = dest();
    }
    if (!st?.isDirectory()) throw new Error("invalid loader-bin directory");
    // chmod 和软链目标的权限变化不会更新源目录时间戳。缓存命中也要核对当前可执行命令集合。
    const names = wanted(sources);
    const key = JSON.stringify([target, sources.map(p => [p, stamp(fs.statSync(p, { bigint: true, throwIfNoEntry: false }))]), [...names].sort()]);
    const hit = cache.get(dir);
    if (hit?.key === key && hit.dest === stamp(st) && linksMatch(dir, names, target)) return dir;
    cache.delete(dir);
    let unexpected = false;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const link = path.join(dir, entry.name);
      if (!entry.isSymbolicLink()) {
        // 不覆盖普通文件，也不因它阻断其他旧 APK 链的换名。
        names.delete(entry.name);
        unexpected = true;
        continue;
      }
      if (!names.delete(entry.name)) fs.unlinkSync(link); // 已卸载的工具及中断遗留的临时链
      else if (fs.readlinkSync(link) !== target) replaceLink(dir, entry.name, target);
    }
    for (const name of names) replaceLink(dir, name, target);
    if (unexpected) throw new Error("unexpected loader-bin entry");
    cache.set(dir, { key, dest: stamp(dest()) });
    return dir;
  } catch (e) {
    // 不把半完成的目录放入 PATH。下次调用重新检查每个跳板。
    cache.delete(dir);
    options.onError?.(e);
    return "";
  }
}

// 仅供离线诊断。不走维护缓存，不回传用户命令名或 APK 路径。
export function loaderBinHealth(env) {
  const required = env.CCAPP_EXEC === "loader";
  const result = { required, healthy: !required, missing: 0, stale: 0, checked: 0 };
  if (!required) return result;
  const { dir, target, sources } = layout(env, {});
  try {
    const names = wanted(sources);
    result.missing = names.size;
    if (!dir || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return result;
    const live = !!target && fs.statSync(target, { throwIfNoEntry: false })?.isFile();
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      result.checked++;
      if (!names.delete(item.name) || !live || !item.isSymbolicLink() || fs.readlinkSync(path.join(dir, item.name)) !== target) result.stale++;
    }
    result.missing = names.size;
    result.healthy = result.stale === 0 && !result.missing;
  } catch {
    // 读取中途发生变化或目录不可读，不能宣称一致。
    result.healthy = false;
  }
  return result;
}
