import path from "node:path";
import { APP } from "./appfiles.mjs";
import { readSmallFile } from "./saferead.mjs";
import { runtimeEnv } from "./launch-profile.mjs";
import { refreshLoaderBin } from "./loader-bin.mjs";

// 拉组件子进程（桥配置、受管桥）用的最小环境：不全量透传，免得把接口凭据、会话变量带给组件。
// 经加载器时（36 版包 / Env.java applyLoader）LD_PRELOAD 挂的是 termux-exec 的 linker 版，
// 它要靠 TERMUX_APP__* 和 TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE 才知道把数据目录里的程序改走 linker64；
// 少了这几个，组件 spawn node 直接 EACCES（#66 第 3 项）。
const PASS = ["LANG", "TZ", "TMPDIR", "ANDROID_ROOT", "ANDROID_DATA"];
const LEGACY = [...PASS, "LD_PRELOAD", "LD_LIBRARY_PATH",
  "TERMUX_APP__DATA_DIR", "TERMUX_APP__LEGACY_DATA_DIR", "TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE"];

// 部署环境只接受安装清单核过的固定文件。比对当前字节，不把其他同名文件当作预载。
export function verifiedExecpath(files, app = APP) {
  if (!app || !files) return undefined;
  const rel = "lib/execpath.cjs", file = path.join(files, "app", rel);
  const expected = app.code(rel);
  if (!expected?.length || !readSmallFile(file, 64 << 10, null)?.equals(expected)) throw new Error("execpath mismatch");
  return file;
}

export function componentEnv(home, prefix, src = process.env, target = path.join(prefix, "bin/node"), app = APP) {
  if (src.CCAPP_EXEC === "loader") {
    const files = src.CCAPP_RUNTIME || (prefix && path.dirname(prefix));
    const node = target === path.join(prefix, "bin/node") || target === src.CCAPP_GW_NODE;
    const loaderBin = refreshLoaderBin(src, { runtime: files, prefix, home: src.CCAPP_HOME || home });
    return runtimeEnv(src, { home, prefix, loaderBin, bionicTarget: target,
      verifiedExecpath: node && verifiedExecpath(files, app) });
  }
  // 旧开发环境没给 CCAPP_EXEC，沿用最小路径。direct 不继承外层的加载器变量。
  const keys = src.CCAPP_EXEC ? PASS : LEGACY;
  const env = Object.fromEntries(keys.filter((k) => src[k]).map((k) => [k, src[k]]));
  if (!src.CCAPP_EXEC && src.TERMUX_APP__DATA_DIR &&
    src.NODE_OPTIONS === "--require=" + path.join(src.TERMUX_APP__DATA_DIR, "files/app/lib/execpath.cjs")) {
    env.NODE_OPTIONS = src.NODE_OPTIONS;
  }
  return { ...env, HOME: home, PREFIX: prefix, PATH: [path.join(prefix, "bin"), "/system/bin", "/system/xbin"].join(":") };
}
