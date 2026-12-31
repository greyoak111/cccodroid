import fs from "node:fs";
import path from "node:path";
import { PATHS, PREFIX } from "./config.mjs";
import { readSmallFile } from "./saferead.mjs";
import { inspectEntry, profileFor } from "./launch-profile.mjs";
import { loaderBinHealth } from "./loader-bin.mjs";
import { CAPABILITY_TRAITS, CLAUDE_HARNESS, LOCAL_HARNESS } from "./harness-contract.mjs";
import { defaultRegistry } from "./harness-registry.mjs";

const NATIVE = ["libldlinux.so", "libccenosys.so", "libccexecshim.so", "libccexecshimb.so", "libccnodump.so", "libccrun.so"];
const TOOLS = { glibc: "glibc", node: "nodejs", python3: "python", git: "git", rg: "ripgrep" };
const under = (base, rel) => base ? path.join(base, rel) : "";

// 文件存在与可运行分开。loader 路径在 Android 上不能用 access(X_OK) 判定。
function regular(file, executable = false) {
  try {
    const st = file && fs.statSync(file, { throwIfNoEntry: false });
    return !!(st && st.isFile() && st.size && (!executable || (st.mode & 0o111)));
  } catch { /* 文件不可读、循环软链等均按未就绪计 */ return false; }
}

function packageVersions(prefix) {
  const versions = new Map();
  if (!prefix) return versions;
  try {
    // 不调用会记录坏清单、恢复状态或主动自检的入口。只给出本机清单所列版本。
    const manifest = JSON.parse(readSmallFile(path.join(prefix, "libexec/devkit/modules.json"), 4 << 20));
    if (!Array.isArray(manifest?.modules)) return versions;
    for (const m of manifest.modules) {
      if (!Array.isArray(m?.packages)) continue;
      for (const pkg of m.packages) {
        if (typeof pkg?.version === "string" && /^\d{1,8}(?:[.:+~-]\d{1,8}){0,6}$/.test(pkg.version)) {
          versions.set(pkg.name, pkg.version);
        }
      }
    }
  } catch { /* 清单损坏时仍报告磁盘状态，版本未知 */ }
  return versions;
}

function devkitFacts(prefix) {
  const versions = packageVersions(prefix);
  return Object.fromEntries(Object.entries(TOOLS).map(([name, pkg]) => {
    const glibc = name === "glibc";
    const rel = glibc ? "glibc/lib/ld-linux-aarch64.so.1" : "bin/" + name;
    const ready = regular(under(prefix, rel), !glibc) && (!glibc || regular(under(prefix, "glibc/lib/libc.so.6")));
    return [name, { ready, path: "$PREFIX/" + rel, version: ready ? versions.get(pkg) ?? null : null }];
  }));
}

function entryFacts(file, expected, execMode) {
  const exists = regular(file);
  let info = { kind: "unknown" };
  if (exists) {
    try {
      // 组件可用软链指向自己的二进制。限长、非阻塞，只投影 ABI，不返回解释器或 shebang 原文。
      info = inspectEntry(file);
    } catch { /* 探测中发生切版，保留未知分类 */ }
  }
  const profile = profileFor(info.kind, execMode);
  return { exists, kind: info.kind, elfType: info.elfType ?? null, hasDynamic: info.hasDynamic ?? null,
    profile, matched: info.kind === expected && !!profile };
}

function loaderReady(env, claude) {
  if (!claude) return env.CCAPP_EXEC !== "loader" || (regular("/system/bin/linker64")
    && !!env.CCAPP_BIONIC_PRELOAD && env.CCAPP_BIONIC_PRELOAD.split(":").every(file => regular(file)));
  // 与 claudeArgv 共用网关专属路径的优先级。不能拿 devkit 的另一份 glibc 替代。
  const ld = env.CCAPP_GW_LOADER || env.CCAPP_LOADER || env.CCAPP_LD || PATHS.claudeLoader;
  const lib = env.CCAPP_GW_GLIBC_LIB || env.CCAPP_GLIBC_LIB || PATHS.claudeLib;
  const preload = env.CCAPP_GLIBC_PRELOAD || env.CCAPP_CLAUDE_PRELOAD;
  return regular(ld) && lib.split(":").some(p => regular(under(p, "libc.so.6")))
    && !!preload && preload.split(":").every(file => regular(file));
}

// 仅允许已复核的两个无副作用 probe。新驱动注册不会自动获得在 GET 里启动探测的权限。
export async function engineCatalog({ env = process.env, registry = defaultRegistry } = {}) {
  const prefix = env.CCAPP_PREFIX ?? PREFIX;
  const sdk = Number(env.CCAPP_TARGET_SDK);
  const execMode = env.CCAPP_EXEC === "loader" ? "loader" : "direct";
  const nativeLib = Object.fromEntries(NATIVE.map(name => [name, regular(under(env.CCAPP_NATIVE_LIB, name))]));
  const runtime = { targetSdk: Number.isSafeInteger(sdk) && sdk > 0 ? sdk : null, execMode,
    nativeLib, loaderBin: loaderBinHealth(env), devkit: devkitFacts(prefix) };
  const engines = [];
  for (const id of [CLAUDE_HARNESS, LOCAL_HARNESS]) {
    if (!registry.has(id)) continue;
    const claude = id === CLAUDE_HARNESS;
    const file = claude ? env.CCAPP_CLAUDE || PATHS.claude : under(prefix, "bin/llama-server");
    const entry = entryFacts(file, claude ? "glibc-dynamic" : "bionic-pie", execMode);
    const traits = Object.fromEntries(CAPABILITY_TRAITS.map(k => [k, registry.supports(id, k)]));
    let probe;
    try { probe = { available: (await registry.require(id).probe())?.available === true }; }
    catch { /* 异常文本可能含私有路径或令牌 */ probe = { available: false, failed: true }; }
    engines.push({ id, traits, entry, loaderReady: loaderReady(env, claude), probe });
  }
  return { runtime, engines };
}
