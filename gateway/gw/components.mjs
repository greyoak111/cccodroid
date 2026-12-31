import fs from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import { CFG, LIVE, LAST_LANG, PREFIX, log, tr, tz } from "./config.mjs";
import { claudeEnv, killTree } from "./claude.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { termEnv } from "./terminal.mjs";
import { SKILLS_DIR, addMcp, removeMcp, skillMeta } from "./extension-ops.mjs";
import { modulesMissingFor } from "./devkit-manifest.mjs";
import {
  COMP_DIR, compOnDevkit, compRecFile, compRecord, compRecordInfo, compUsers, compWriteRecord, devkitIdentity, readSmall,
} from "./component-store.mjs";
import {
  COMP_RUN_DIR, breathe, compRun, markChild, rmTreeBatched, sha256File, unmarkChild,
} from "./component-runtime.mjs";
import {
  SKILL_OWNER, compClearStage, compDropDanglingDocs, compFsExclusive, compInstallSkill, compRecover,
  compRemovalRecord, compRemoveFiles, compSweepDanglingDocs, compSwitch, docLinkDangling, recoveryInFlight, skillDst,
} from "./component-fs.mjs";
import { ghHealGitCred, handleGh } from "./gh-login.mjs";
import { ghProxy, hostOfUrl, isSha256, pgetMulti } from "./pget.mjs";
import { clearComponentRemovedRecoveryLock, hasManagedBridgeRegistration, retireManagedBridge, warmManagedBridge } from "./managed-bridge.mjs";
import { clearBridgeConfigMapping, handleBridgeConfig, handleBridgeModels, handleBridgeRepair } from "./bridge-config.mjs";
import { archiveProblem, parseTarListing } from "./archive-check.mjs";
import { writeAtomic } from "./statefile.mjs";

// 兼容原有命名导出。安装任务、索引和路由共用本模块的一份状态。
export { COMP_DIR, compNeeds, compRecord, compRecordInfo, compRecords, devkitIdentity } from "./component-store.mjs";
export {
  COMP_RUN_DIR, bootId, breathe, compRun, markChild, reapComponentRuns, rmTreeBatched, sha256File, unmarkChild, uptimeMs,
} from "./component-runtime.mjs";
export { compFsExclusive, compRecover, compSweepDanglingDocs, skillDst } from "./component-fs.mjs";
export { ghEnv, ghHealGitCred, ghLoginEnv, ghSetupGit, ghVerifyGitCred, hasPoisonedGhGitConfig, parseGhDeviceOutput } from "./gh-login.mjs";

// ── 可选组件（v0.1.9 起：浏览器组件 = 无头 Chromium）───────────────────
// 照 livehime 浏览器组件的路子：
//   · 组件有自己的版本，跟工具包（devkit）走，不跟 App 走。索引里每个构建声明它要求的工具包（gz 的 sha256），
//     对不上就不装、已装的显示"需要重新安装"。
//   · 两阶段：先下载 → 核 sha256 → 解到暂存区 → 按 MANIFEST 逐文件核对；全部通过才把文件换进 $PREFIX。
//     中途任何一步失败，$PREFIX 一根毫毛不动。
//   · 已装记录在 files/components/<id>.json（$PREFIX 之外：工具包整体替换时不会把记录一起换掉）；
//     记录里列着装进去的每个文件，卸载就按它删，不会误删工具包自己的东西。
//   · 状态：absent / downloading / verifying / installing / ok / outdated（工具包变了）/ damaged / error
// 只在 cccodroid（有 Termux 前缀）上可用；开发端没有 $PREFIX，接口返回 supported:false。
const COMP_INDEX = process.env.CCAPP_COMPONENTS_INDEX ||
  "https://github.com/greyoak111/cccodroid/releases/download/components/components.json";
// 社区组件（v0.2.0 起）：greyoak111/cccodroid-components 仓库，CI 按配方打包、出签名索引
const COMP_COMMUNITY_INDEX = process.env.CCAPP_COMPONENTS_COMMUNITY_INDEX ||
  "https://github.com/greyoak111/cccodroid-components/releases/download/index/components.json";
// 索引签名公钥（ed25519）：每份索引旁边都有 <索引>.sig（对原始字节的签名，base64），验不过整份不用。
// 索引里有每个包的 sha256，所以验了索引就等于验了包。私钥只在发布机和组件仓库的 CI 密钥里。
const COMP_INDEX_PUBKEY = crypto.createPublicKey(
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA4u1V3UuRVZgXwqXXQaQIBaefPf2PCGqKqvsna9Pgzzs=\n-----END PUBLIC KEY-----\n");
const COMP_JOBS = new Map();      // id → { phase, done, total, error, child, cancelled }
export const hasActiveComponentJobs = () => [...COMP_JOBS.values()].some((j) => j && !j.finished);
export let compIndexCache = { at: 0, data: null, error: "" };

export const _compForTest = { compWriteRecord, compRecordInfo, compRecFile, compDropDanglingDocs, compSweepDanglingDocs,
  compState, compVerCmp, compOlder, compInstall, compRunInstall, compSwitch, compRecover, compClearStage, compMcpSpec,
  compMirrorUrl, compSourcesFor,
  compRecovering: recoveryInFlight };   // 只给测试用：恢复单飞当前登记（复核第三轮 §1）

function compFetch(src, quick, signal = undefined) {
  // quick：拉索引用——连不上 8 秒就放弃、只重试一次，配合对冲并发竞速尽快切镜像（GitHub 被墙时不再干等超时）
  const t = quick ? ["--connect-timeout", "8", "--max-time", "20", "--retry", "1"] : ["--max-time", "30", "--retry", "2"];
  return new Promise((resolve, reject) => {
    execFile(path.join(PREFIX, "bin", "curl"), ["-fsSL", ...t, src],
      { env: claudeEnv(), maxBuffer: 4 << 20, encoding: "buffer", ...(signal ? { signal } : {}) },
      (e, so, se) => (e ? reject(new Error(String(se || e.message).trim().slice(0, 200))) : resolve(so)));
  });
}
// 备用源：cccodroid.net 镜像了两份索引（连同 .sig，逐字节同 GitHub）。主地址慢或拉不到时自动并发对冲 / 接手；照样验签，镜像不需要被信任
const COMP_INDEX_MIRROR = { preset: process.env.CCAPP_COMPONENTS_INDEX_MIRROR || "https://cccodroid.net/components/official/components.json",
  community: process.env.CCAPP_COMPONENTS_COMMUNITY_INDEX_MIRROR || "https://cccodroid.net/components/community/components.json" };   // 环境变量只给测试用
/** 取一份索引并验签。没签名、签名不对一律拒绝；只有网关启动时带了 CCAPP_COMPONENTS_ALLOW_UNSIGNED=1（测试用）才放行。
 *  以前看私有目录里有没有 allow-unsigned 文件，应用身份跑的任何程序（包括模型自己）touch 一下就把签名关了（审查 v0.5.9 D2） */
const allowUnsigned = () => process.env.CCAPP_COMPONENTS_ALLOW_UNSIGNED === "1";
// 上回主地址拉不到或太慢、靠镜像拉到的：这回先试镜像（记在磁盘缓存里，重开 App 也记得）
// 镜像地址 → 改用镜像的时刻（两份索引各记各的）；一天后重新先试主地址——镜像是定时同步的，可能比 GitHub 晚一拍
let compIndexViaMirror = {};

async function compFetchSignedOne(u, signal) {
  const body = await compFetch(u, true, signal);
  let sig = null;
  try { sig = Buffer.from(String(await compFetch(u + ".sig", true, signal)).trim(), "base64"); }
  catch { /* 取不到 .sig 留 null，由下方验签门禁统一拦截 */ }
  const ok = !!(sig && sig.length === 64 && crypto.verify(null, body, COMP_INDEX_PUBKEY, sig));
  if (!ok && !allowUnsigned()) {
    const err = new Error(sig ? tz("索引签名不对，已拒绝") : tz("索引没有签名，已拒绝"));
    err.sigError = true;
    throw err;
  }
  const parsed = JSON.parse(String(body));
  // 原始正文与签名一起带回去：磁盘缓存要按它们复核（195-V.3），不能再存一份合并后的对象当可信数据
  return { url: u, data: { ...parsed, signed: !!ok, _raw: String(body), _sig: sig && sig.length === 64 ? sig.toString("base64") : "" } };
}

/** 对冲并发拉取签名索引：首选在 hedgeMs 内完成就不碰备选；首选报错或挂起超 hedgeMs 立刻并发拉备选，谁先验签通过用谁并中止慢侧 */
function compRaceIndex(order) {
  if (order.length <= 1) return compFetchSignedOne(order[0]);
  const hedgeMs = Number(process.env.CCAPP_COMPONENTS_INDEX_HEDGE_MS) > 0
    ? Number(process.env.CCAPP_COMPONENTS_INDEX_HEDGE_MS) : 1500;
  return new Promise((resolve, reject) => {
    const ctls = order.map(() => new AbortController());
    let settled = false, inFlight = 0, nextIdx = 0;
    let firstErr = null, sigErr = null, hedgeTimer = null;
    const clearHedge = () => { if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; } };
    const launchNext = () => {
      if (settled || nextIdx >= order.length) return;
      const idx = nextIdx++;
      const u = order[idx], ctl = ctls[idx];
      inFlight++;
      if (nextIdx < order.length) {
        clearHedge();
        hedgeTimer = setTimeout(launchNext, hedgeMs);
        hedgeTimer.unref?.();
      }
      compFetchSignedOne(u, ctl.signal).then(
        (res) => {
          if (settled) return;
          settled = true;
          clearHedge();
          for (let i = 0; i < ctls.length; i++) if (i !== idx) ctls[i].abort();
          resolve(res);
        },
        (e) => {
          if (settled) return;
          if (!ctl.signal.aborted) {
            if (e && e.sigError && !sigErr) sigErr = e;
            if (!firstErr) firstErr = e;
          }
          inFlight--;
          if (nextIdx < order.length) {
            clearHedge();
            launchNext();
            return;
          }
          if (inFlight === 0) {
            settled = true;
            clearHedge();
            reject(sigErr || firstErr || e);
          }
        },
      );
    };
    launchNext();
  });
}

async function compFetchIndex(src, mirror) {
  const preferMirror = mirror && Date.now() - (compIndexViaMirror[mirror] || 0) < 24 * 3600e3;
  const order = (preferMirror ? [mirror, src] : [src, mirror]).filter(Boolean);
  let won;
  try {
    won = await compRaceIndex(order);
  } catch (err) {
    const proxyIdx = !src.startsWith("file://") ? ghProxy(src) : "";
    if (proxyIdx && !order.includes(proxyIdx)) {
      try { won = await compFetchSignedOne(proxyIdx); }
      catch (pe) { throw (pe && pe.sigError) ? pe : err; }
    } else {
      throw err;
    }
  }
  if (mirror) {
    const usedMirror = won.url === mirror;
    if (usedMirror !== !!compIndexViaMirror[mirror]) {
      log(usedMirror ? `组件索引改用镜像：${mirror}` : `组件索引回到主地址：${order.find((u) => u !== mirror)}`);
    }
    if (!usedMirror) delete compIndexViaMirror[mirror];
    else if (!preferMirror) compIndexViaMirror[mirror] = Date.now();     // 刚换过来才记时刻，一直走镜像不续期
  }
  return won.data;
}

/** 两个来源合并：预置（cccodroid 仓库）在前，社区（cccodroid-components）在后；id 撞了以预置为准。
 *  拉索引与读磁盘缓存都走这里，合并口径只有一份。 */
function compMerge(got) {
  const components = {};
  for (const g of got) {
    if (g.e) continue;
    for (const [id, e] of Object.entries(g.d.components || {})) if (!components[id]) components[id] = { ...e, source: g.source, signed: g.d.signed };
  }
  return components;
}

// 磁盘缓存：上回验过签的索引正文与签名按来源各存一份，重开 App 后扩展页先拿它出列表，不用等网络（群友：每次重开组件栏都要等好久）。
// 名字别以 .json 结尾——COMP_DIR 里的 *.json 都当已装记录读。
// 以前存的是合并后的对象、读回来只 JSON.parse：同 uid 改一改就能塞进「已签名」的条目、绕过整条验签链去执行包里
// 的 first-run.sh（0.6.9 审计 195-V.3）。现在读回来当场按公钥复核，`signed` 字段不再从缓存里信。
const compCacheFile = () => COMP_DIR && path.join(COMP_DIR, "index.cache");
let compIndexRaw = null;      // 这份索引可复核的原始正文与签名（source → { body, sig }），存盘用
function compLoadDiskCache() {
  if (compIndexCache.data || !compCacheFile()) return;
  try {
    const t = readSmall(compCacheFile()); if (t == null) return;
    const c = JSON.parse(t);
    const via = c && c.viaMirror && typeof c.viaMirror === "object" ? c.viaMirror : {};
    if (c && c.sources && typeof c.sources === "object") {
      const got = [], raw = {};
      let rejected = false;
      for (const source of ["preset", "community"]) {
        const v = c.sources[source];
        if (!v || typeof v.body !== "string" || !v.body) continue;
        let ok = false;
        try {
          const sig = v.sig ? Buffer.from(String(v.sig), "base64") : null;
          ok = !!(sig && sig.length === 64 && crypto.verify(null, Buffer.from(v.body), COMP_INDEX_PUBKEY, sig));
        } catch {}
        if (!ok && !allowUnsigned()) { rejected = true; continue; }
        let parsed = null;
        try { parsed = JSON.parse(v.body); } catch { rejected = true; continue; }
        if (!parsed || typeof parsed !== "object" || !parsed.components) { rejected = true; continue; }
        got.push({ source, d: { components: parsed.components, signed: ok } });
        raw[source] = { body: v.body, sig: v.sig ? String(v.sig) : "" };
      }
      if (got.length) {
        // 有来源没复核过：整份当过期，下一次 compIndex 重新拉，别让半份数据顶十分钟
        compIndexCache = { at: rejected ? 0 : c.at || 0, data: { components: compMerge(got) }, error: "" };
        compIndexRaw = raw;
        compIndexViaMirror = via;
      }
      return;
    }
    if (c && c.data && c.data.components) {
      // 旧格式缓存（0.6.10 之前写的）：没有可复核的正文和签名，只能当没验过的数据用。
      // signed 一律 false——显示、查依赖可以，装不行（compInstall 会拒）；at 置 0，联网后马上换成新格式
      const components = {};
      for (const [id, e] of Object.entries(c.data.components)) components[id] = { ...e, signed: false };
      compIndexCache = { at: 0, data: { components }, error: "" };
      compIndexRaw = null;
      compIndexViaMirror = via;
    }
  } catch {}
}
function compSaveDiskCache() {
  if (!compCacheFile() || !compIndexCache.data) return;
  writeAtomic(compCacheFile(), JSON.stringify({ at: compIndexCache.at, viaMirror: compIndexViaMirror, sources: compIndexRaw || {} }));
}

let compIndexInflight = null;
export async function compIndex(force) {
  // force：true = 必拉、等结果（「检查更新」）；数字 = 缓存超过这么多毫秒就该拉（打开扩展页用，刚合并的验证记录不用等 10 分钟）
  const maxAge = typeof force === "number" ? force : force ? -1 : 10 * 60e3;
  compLoadDiskCache();
  if (compIndexCache.data && Date.now() - compIndexCache.at < maxAge) return compIndexCache;
  if (!compIndexInflight) compIndexInflight = compIndexFetch().finally(() => { compIndexInflight = null; });
  // 手里有旧的、又不是「检查更新」：先拿旧的回去，后台接着拉（refreshing 告诉前端过会儿再要一次）
  if (compIndexCache.data && force !== true) { compIndexInflight.catch(() => {}); return { ...compIndexCache, refreshing: true }; }
  return compIndexInflight;
}

async function compIndexFetch() {
  // 共享目录里的索引只在网关启动时带了 CCAPP_COMPONENTS_USE_LOCAL_INDEX=1 才认：/sdcard 别的应用也能写，
  // 放一份 GitHub 上公开的旧索引（签名是真的）就能把组件压回旧构建（审查 10-29 中2）。
  // 以前看私有目录里的 use-local-index 文件，应用身份跑的任何程序（包括模型自己）touch 一下就能换来源；
  // 和 allow-unsigned 一样只认启动环境变量（0.6.9 审计 195-V.2）
  const local = process.env.CCAPP_COMPONENTS_USE_LOCAL_INDEX === "1" && process.env.CCAPP_SHARED && COMP_DIR &&
    path.join(process.env.CCAPP_SHARED, "components", "components.json");
  const sources = [
    { source: "preset", url: local && fs.existsSync(local) ? "file://" + local : COMP_INDEX },
    { source: "community", url: COMP_COMMUNITY_INDEX },
  ];
  const got = await Promise.all(sources.map((s) => compFetchIndex(s.url, s.url.startsWith("file://") ? null : COMP_INDEX_MIRROR[s.source]).then((d) => ({ ...s, d }), (e) => ({ ...s, e }))));
  const components = compMerge(got), errors = [];
  for (const g of got) if (g.e) errors.push(`${g.source}: ${g.e.message}`);
  // 某个来源这次没取到：沿用上次那个来源的条目，免得已装组件的状态跳成"不在索引里"
  const prev = (compIndexCache.data && compIndexCache.data.components) || {};
  for (const g of got) if (g.e) for (const [id, e] of Object.entries(prev)) if (e.source === g.source && !components[id]) components[id] = e;
  const anyOk = got.some((g) => !g.e);
  compIndexCache = anyOk || !compIndexCache.data
    ? { at: errors.length ? Date.now() - 9 * 60e3 : Date.now(), data: { components }, error: errors.join("；") }   // 有失败的一分钟后再试
    : { at: Date.now() - 9 * 60e3, data: compIndexCache.data, error: errors.join("；") };
  if (anyOk) {
    // 缓存里只存这次拿到、能复核的正文与签名；沿用来的旧条目在缓存里没有可信来源，不存
    const raw = {};
    for (const g of got) if (!g.e && g.d._raw) raw[g.source] = { body: g.d._raw, sig: g.d._sig || "" };
    compIndexRaw = raw;
    compSaveDiskCache();
  }
  return compIndexCache;
}

/** 给当前工具包挑一个构建：base 等于已装工具包 gz 的 sha256 */
function compBuildFor(entry, dk) {
  const sha = dk && dk.sha256;
  return Array.isArray(entry.builds) ? entry.builds.find((b) => sha && b?.base === sha) || null : null;
}

// 版本号比较：数字段逐段比，缺的当 0（和 custom.mjs 的 verCmp 同一个口径）
function compVerCmp(a, b) { const x = String(a).split("."), y = String(b).split("."); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (+x[i] || 0) - (+y[i] || 0); if (d) return d; } return 0; }
// 索引里的构建是不是比已装记录旧。只有两边版本都是非空字符串、且索引确实更旧才算——
// 版本缺失（旧索引 / 旧记录）时一律当不旧，宁可照旧显示可更新，也不误拦（0.6.9 审计 195-V.1）
function compOlder(build, rec) {
  return !!(build && rec && typeof build.version === "string" && build.version &&
    typeof rec.version === "string" && rec.version && compVerCmp(build.version, rec.version) < 0);
}

function compState(id, entry, dk) {
  const job = COMP_JOBS.get(id);
  if (job && !job.finished) return job.phase;
  const { rec, bad } = compRecordInfo(id);
  if (!rec) {
    // 记录文件在、但读不出来（坏 JSON / 超上限 / 不是普通文件）：不能当成「没装」，
    // 否则界面显示未装，另一组件卸载时也会当它不存在（0.6.9 审计 195-Z.11）
    if (bad) return "damaged";
    return job && job.error ? "error" : "absent";
  }
  if (rec.state !== "ok") return "damaged";
  if (!dk || rec.base !== dk.sha256) return "outdated";          // 工具包换过：组件的文件已随旧工具包一起没了
  for (const b of rec.bin || []) if (!fs.existsSync(path.join(PREFIX, "bin", b))) return "damaged";
  // 没有命令的组件（库 / 驱动）光看 bin 会漏：记录里的包内 MANIFEST 不在了，就是文件已经被整批删掉
  const man = `libexec/devkit/components/${id}/MANIFEST`;
  if ((rec.files || []).includes(man) && !fs.existsSync(path.join(PREFIX, man))) return "damaged";
  const build = entry && compBuildFor(entry, dk);
  // 索引能是旧的（镜像晚一拍、磁盘缓存用了十分钟）：里面的构建比已装的还旧时不算「可更新」，
  // 否则界面推着用户降级（0.6.9 审计 195-V.1）
  if (build && build.sha256 !== rec.sha256 && !compOlder(build, rec)) return "update";
  return "ok";
}

// 只限某家 GPU 的组件：needs.gpu 写 "adreno"（Turnip 走 /dev/kgsl-3d0）或 "mali"（厂商驱动走 /dev/mali0），
// 别家 SoC 上没有那个节点，装了也用不了
const GPU_NODE = { adreno: "/dev/kgsl-3d0", mali: "/dev/mali0" };
const compUnsupported = (e) => { const g = e && e.needs && e.needs.gpu; return GPU_NODE[g] && !fs.existsSync(GPU_NODE[g]) ? g : ""; };
// 依赖的组件装好了没有（有新版本可更新也算装好）
const compDepOk = (rid, comps, dk) => ["ok", "update"].includes(compState(rid, comps[rid] || null, dk));
const compName = (rid, comps) => (comps[rid] && comps[rid].name) || { zh: rid, en: rid };

async function compList(force) {
  if (!PREFIX) return { supported: false };
  const dk = devkitIdentity();
  const ix = await compIndex(force);
  const comps = (ix.data && ix.data.components) || {};
  const ids = new Set([...Object.keys(comps)]);
  const recMap = new Map();
  try {
    for (const f of fs.readdirSync(COMP_DIR)) {
      if (!f.endsWith(".json")) continue;
      const cid = f.slice(0, -5);
      ids.add(cid);
      const r = compRecord(cid);
      if (r) recMap.set(cid, r);
    }
  } catch {}
  const items = [...ids].map((id) => {
    const e = comps[id] || null, b = e && compBuildFor(e, dk), rec = recMap.get(id) || null, job = COMP_JOBS.get(id);
    return {
      id, name: e ? e.name : { zh: id, en: id }, desc: e ? e.desc : null,
      version: b ? b.version : null, bytes: b ? b.bytes : 0, installed: b ? b.installed : 0,
      available: !!b, installedVersion: rec ? rec.version : null,
      state: compState(id, e, dk),
      progress: job && !job.finished ? { phase: job.phase, done: job.done, total: job.total, files: !!job.files, via: job.phase === "downloading" ? job.via || "" : "" } : null,
      error: job && job.error ? tr(LAST_LANG, job.error) : "",
      bin: (b && b.bin) || (rec && rec.bin) || [],
      selftest: (b && b.selftest) || "",
      // 来源与可信度：预置组件由 cccodroid 发布、随版本测过；社区组件看 verified（真机验证记录）
      source: e ? e.source : (rec && rec.source) || "", signed: e ? !!e.signed : true,
      verified: e ? e.source === "preset" || !!(b && b.verified) : true,
      license: (e && e.license) || "", homepage: (e && e.homepage) || "", needs: (e && e.needs) || {},
      category: (e && e.category) || "",          // 扩展页分类索引条用（配方的 category）
      // 依赖：requires 了哪些组件、各自装好没有；谁在依赖它（卸载前要先卸那些）；本机能不能用
      requires: [
        ...((e && e.requires) || (rec && rec.requires) || []).map((rid) => ({ id: rid, name: compName(rid, comps), ok: compDepOk(rid, comps, dk) })),
        // 模块化工具包：还没装的模块也算没满足的依赖（界面同样置灰安装按钮、写明先装哪个）
        ...(b ? modulesMissingFor(b.baseDeps).map((m) => ({ id: "module:" + m.id, name: m.name, ok: false })) : []),
      ],
      usedBy: rec ? compUsers(id, dk, recMap).map((rid) => ({ id: rid, name: compName(rid, comps) })) : [],
      unsupported: compUnsupported(e),
    };
  });
  // 签名检查关着就一直挂个警示（审查 10-29 第六份 低5）
  return { supported: true, devkit: dk ? (dk.sha256 || "").slice(0, 12) : null, indexError: ix.error, refreshing: !!ix.refreshing, allowUnsigned: allowUnsigned(), items };
}

/** 正在装（还没结束）的组件和它们要的底座包 */
export function compJobsDeps() { return [...COMP_JOBS].filter(([, j]) => !j.finished && j.baseDeps).map(([id, j]) => ({ id, baseDeps: j.baseDeps })); }
/** 组件依赖链里由底座提供的包。先看安装记录（装的时候记下的，#104 05-001），旧记录没有就查索引里这个构建的 baseDeps ——
 *  内存里还没有索引（刚启动、离线）先读磁盘缓存；都查不到为 null（不知道） */
export function compBaseDeps(id, sha, rec) {
  if (rec && Array.isArray(rec.baseDeps)) return rec.baseDeps.filter((d) => typeof d === "string");
  compLoadDiskCache();
  const e = compIndexCache.data && compIndexCache.data.components && compIndexCache.data.components[id];
  const b = e && (e.builds || []).find((x) => x.sha256 === sha);
  return b && Array.isArray(b.baseDeps) ? b.baseDeps.map((d) => (typeof d === "string" ? d : d.name)) : null;
}

async function compInstall(id) { const x = await compStart(id); return x.job ? x.r : x; }
/** 核对记录的「修补」（reconcile.mjs）：同版本原地重装；done 在任务结束时给出错误信息（成功是 ""），只给网关内部等 */
export async function compRepair(id) {
  const x = await compStart(id);
  return x.job ? { ...x.r, done: x.job.promise.then(() => x.job.error || (x.job.cancelled ? tz("已取消") : "")) } : { ...x, done: Promise.resolve("") };
}
/** 起安装任务：起了返回 { r, job }，没起返回给界面的结果 */
async function compStart(id) {
  if (!PREFIX) return { ok: false, message: "only available in cccodroid" };
  const cur = COMP_JOBS.get(id);
  if (cur && !cur.finished) return { ok: false, message: "busy" };
  const dk = devkitIdentity();
  if (!dk || !dk.sha256) return { ok: false, message: tz("工具包还没装好（或是本地文件装的，没有版本身份），装不了组件") };
  // 60 秒内已验过签的索引直接复用，避免并发点装多个组件时反复阻塞重拉远程索引抢带宽
  const freshSigned = compIndexCache.data && Date.now() - compIndexCache.at < 60e3 && compIndexCache.data.components?.[id]?.signed;
  const ix = freshSigned ? compIndexCache : await compIndex(true);
  // 拉索引期间可能已有配置、取清单或卸载占槽；不能覆盖它们的 job。
  const pending = COMP_JOBS.get(id);
  if (pending && !pending.finished) return { ok: false, message: "busy" };
  const entry = ix.data && ix.data.components && ix.data.components[id];
  if (!entry) return { ok: false, message: ix.error || tz("没有这个组件") };
  // 旧格式磁盘缓存里的条目没复核过签名（signed:false），拿它查到的东西不能直接执行：
  // 同 uid 改缓存正如以前能绕过整条验签链（195-V.3）。只拦安装/更新，列表和依赖查询照常
  if (!entry.signed && !allowUnsigned()) return { ok: false, message: tz("索引没有通过验签，不能安装组件") };
  const un = compUnsupported(entry);
  if (un) return { ok: false, message: un === "mali" ? tz("这个组件只能用在 ARM Mali GPU（天玑、Exynos 等）的设备上，本机用不了") : tz("这个组件只能用在高通骁龙（Adreno GPU）的设备上，本机用不了") };
  const miss = (entry.requires || []).filter((rid) => !compDepOk(rid, ix.data.components, dk));
  if (miss.length) return { ok: false, message: tz("要先装：{names}", { names: miss.map((rid) => compName(rid, ix.data.components).zh || rid).join("、") }) };
  const b0 = compBuildFor(entry, dk), b = b0 && { ...b0, source: entry.source, requires: entry.requires || [], mcp: compMcpSpec(entry) };
  if (!b) return { ok: false, message: tz("这个组件还没有对应当前工具包的版本，先更新工具包或稍后再试") };
  if (!isSha256(b.sha256) || !Number.isInteger(b.bytes) || b.bytes <= 0) return { ok: false, message: tz("{pkg} 的索引条目不对", { pkg: id }) };
  // 防回滚：已装好且索引里的构建版本更旧，不装。过期索引（镜像晚一拍、缓存十分钟）里常有上一版，
  // 用户点一下「更新」反而把新版换掉；损坏/装到一半的记录不拦，那是修复（0.6.9 审计 195-V.1）。
  // 只比同一个工具包上的记录：换过工具包后旧记录（outdated）不能拿旧版本号拦住新工具包的构建 ——
  // 旧构建已经装不回来了，这不是降级（05-工具包重装丢组件）
  {
    const oldRec = compRecordInfo(id).rec;
    if (oldRec && oldRec.state === "ok" && compOnDevkit(oldRec, dk) && compOlder(b, oldRec))
      return { ok: false, message: tz("索引里的版本（{v}）比已装的（{now}）旧，已拒绝降级", { v: b.version, now: oldRec.version }) };
  }
  // 模块化工具包：组件依赖的底座包所在的模块得先装上
  const needMods = modulesMissingFor(b.baseDeps);
  if (needMods.length) return { ok: false, needModules: needMods.map((m) => m.id), message: tz("要先装工具包模块：{names}（扩展页上方「工具包模块」）", { names: needMods.map((m) => m.name.zh || m.id).join("、") }) };
  // 空间：压缩包 + 解开后的大小，再留 10%。上次失败特意留下的压缩包（大小对得上）已经占着空间了，
  // 不再重复索要；先占 COMP_JOBS 槽再分批清解包树，防并发重试互相把对方刚解包进 stageTree 的文件删掉
  const job = { phase: "downloading", done: 0, total: b.bytes, error: "", child: null, cancelled: false, finished: false,
    baseDeps: (Array.isArray(b.baseDeps) ? b.baseDeps : []).map((d) => (typeof d === "string" ? d : d && d.name)).filter(Boolean) };
  COMP_JOBS.set(id, job);
  const stageRoot = path.join(COMP_DIR, ".staging"), stageTree = path.join(stageRoot, id), stageGz = path.join(stageRoot, `${id}-${b.sha256.slice(0, 12)}.tar.gz`);
  try {
    if (fs.existsSync(stageTree)) { try { await rmTreeBatched(stageTree); } catch {} }
    let reuse = 0; try { if (fs.statSync(stageGz).size === b.bytes) reuse = b.bytes; } catch {}
    try {
      const sf = fs.statfsSync(path.dirname(PREFIX));
      const need = (b.bytes - reuse + b.installed) * 1.1;
      if (sf.bavail * sf.bsize < need) {
        if (COMP_JOBS.get(id) === job) COMP_JOBS.delete(id);
        return { ok: false, message: tz("存储空间不够：需要约 {n} MB", { n: Math.ceil(need / 1048576) }) };
      }
    } catch {}
  } catch (e) {
    if (COMP_JOBS.get(id) === job) COMP_JOBS.delete(id);
    throw e;
  }
  job.promise = compRunInstall(id, b, job).then(
    () => {
      job.finished = true;
      log(`[comp] ${id} ${b.version} 装好了`);
      if (id === "openai-bridge") {
        if (clearComponentRemovedRecoveryLock()) log("[comp] openai-bridge 已清除工具包切换遗留的停用故障锁");
        warmManagedBridge().catch(() => {});
      }
    },
    async (e) => {
      // 取消、校验失败都走这里：解包树（chromium 约 1GB）分批清理避免卡死事件循环，压缩包留着重试不用重下
      if (/^[a-z0-9][a-z0-9-]*$/.test(id)) try { await rmTreeBatched(path.join(COMP_DIR, ".staging", id)); } catch {}
      job.finished = true; job.error = job.cancelled ? "" : e.message; log(`[comp] ${id} 安装失败：${e.message}`);
    });
  return { r: { ok: true }, job };
}

/** MCP 组件（索引里带 mcp: { name, bin }）：装好后替用户用 claude mcp add 注册成用户级 MCP，卸载时拿掉。
 *  名字、命令都过白名单；命令只能是本组件放进 $PREFIX/bin 的程序（安装时再按记录核一遍），不收参数和环境变量 */
function compMcpSpec(entry) {
  const m = entry && entry.mcp;
  if (!m || typeof m !== "object") return null;
  const name = String(m.name || ""), bin = String(m.bin || "");
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(bin)) return null;
  return { name, bin };
}
async function compRegisterMcp(id, b, rec) {
  const m = b.mcp;
  if (!m || !(rec.files || []).includes("bin/" + m.bin)) return;
  const r = await addMcp({ name: m.name, transport: "stdio", target: path.join(PREFIX, "bin", m.bin) });
  if (!r.ok) { log(`[comp] ${id} 注册 MCP ${m.name} 失败：${r.message || "?"}`); return; }
  rec.mcp = m.name;
  if (!compWriteRecord(id, rec)) log(`[comp] ${id} 注册了 MCP ${m.name}，但安装记录没写进去`);
  else log(`[comp] ${id} 已注册 MCP ${m.name}`);
}

// v0.1.9 拼错了 skill 路径（多了一层 usr/），装好的组件没有 skill：发现就补上
export function compHealSkills() {
  let fs_; try { fs_ = fs.readdirSync(COMP_DIR); } catch { return; }
  for (const f of fs_) {
    if (!f.endsWith(".json")) continue;
    const id = f.slice(0, -5), rec = compRecord(id);
    if (!rec || rec.state !== "ok" || rec.skill || (COMP_JOBS.get(id) && !COMP_JOBS.get(id).finished)) continue;
    const rel = `usr/share/cccodroid/components/${id}/skill`;
    if (!fs.existsSync(path.join(PREFIX, rel.slice(4), "SKILL.md"))) continue;
    try { fs.rmdirSync(path.join(SKILLS_DIR, id)); } catch {}     // 当时留下的空目录（只删空的）
    // 这段跑在启动定时器里（网关没装 uncaughtException 兜底）：哪一步抛了都只跳过这一个组件
    try {
      const want = skillDst((skillMeta(path.join(PREFIX, rel.slice(4))) || {}).name || id);
      if (!want) continue;                                            // 技能名不合法：安装时已记过日志
      let owner = (readSmall(path.join(want, SKILL_OWNER), 512) || "").trim();
      if (fs.existsSync(want) && owner !== id && (!fs.statSync(want).isDirectory() || fs.readdirSync(want).length)) continue;   // 同名已有别人的技能（或同名文件）：不补，也别每次刷列表都记一条日志
      compInstallSkill(id, rel, rec);
      if (rec.skill) {
        // 记录没写进去不算白干：下次启动还会再补一遍（技能目录有归属标记，会认出来重装）
        if (compWriteRecord(id, rec)) log(`[comp] ${id} 补装技能 ${rec.skill}`);
        else log(`[comp] ${id} 补装技能 ${rec.skill}，但安装记录写不进去，下次启动再补`);
      }
    } catch (e) { log(`[comp] ${id} 补装技能出错：${e.message}`); }
  }
}

// 启动后预取一次索引：首次打开「扩展」页时不用干等两份索引下载验签；顺带自愈旧版 linker64 写坏的 gh git 凭据助手
export function runComponentMaintenance() {
  if (!PREFIX || !LIVE) return;
  compHealSkills();
  ghHealGitCred().catch((e) => log("[comp] gh 凭据自愈失败", e.code || "error"));
  compIndex(false).catch((e) => log("[comp] 索引预取失败", e.code || "error"));
}

// 组件包的镜像地址：官网生成器把两份签名索引里的包同步到 dl.cccodroid.net/components/<official|community>/<文件名>
function compMirrorUrl(b) {
  const asset = b.asset || String(b.url || "").split("/").pop();
  if (!/^[\w.+-]+$/.test(asset)) return "";
  const custom = process.env.CCAPP_COMPONENTS_PKG_MIRROR;
  if (!custom && !/^https:\/\/github\.com\//.test(b.url || "")) return "";
  const base = String(custom || "https://dl.cccodroid.net/components").replace(/\/+$/, "");
  const mirror = `${base}/${b.source === "community" ? "community" : "official"}/${asset}`;
  return mirror === b.url ? "" : mirror;
}
function compSourcesFor(b) {
  const out = [];
  if (b.url) out.push({ url: b.url, via: /^https:\/\/github\.com\//.test(b.url) ? "GitHub" : hostOfUrl(b.url) });
  const mirror = compMirrorUrl(b);
  if (mirror) out.push({ url: mirror, via: /^https:\/\/dl\.cccodroid\.net\//.test(mirror) ? "dl.cccodroid.net" : hostOfUrl(mirror) });
  for (const extra of Array.isArray(b.mirrors) ? b.mirrors : []) {
    if (typeof extra === "string" && /^https:\/\/[^\s]+$/i.test(extra)) out.push({ url: extra, via: hostOfUrl(extra) });
  }
  return out;
}

async function compRunInstall(id, b, job) {
  const stage = path.join(COMP_DIR, ".staging"), gz = path.join(stage, `${id}-${b.sha256.slice(0, 12)}.tar.gz`), tree = path.join(stage, id);
  fs.mkdirSync(stage, { recursive: true });
  // 上一轮留下的 .old：installing 走完整回滚；ok 只在当前文件齐全时清冗余备份。没恢复完就在下载前停下，别每次白下几百 MB。
  const left = compRecord(id), bak = path.join(stage, id + ".old");
  if (left && fs.existsSync(bak)) await compRecover();
  if (fs.existsSync(bak)) throw new Error(tz("上次安装的备份还没恢复，请重试；不行就先卸载再重装"));
  // 上回留下的压缩包也要先核对：以前只看存不存在，一份写坏的（被并发清理打断过）会被反复拿去解包，怎么重试都失败
  if (fs.existsSync(gz)) {
    job.phase = "verifying"; job.done = 0; job.total = b.bytes;
    if ((await sha256File(gz, job)) !== b.sha256.toLowerCase()) { log(`[comp] ${id} 暂存的压缩包校验不符，删掉重下`); fs.rmSync(gz, { force: true }); }
  }
  // 1) 下载（断点续传 + 下载前 256 KB 并发测速择优 + 校验不符拉黑自动换源，对齐软件本体与工具包 Installer.java）
  if (!fs.existsSync(gz)) {
    const part = gz + ".part";
    const probeGrace = Number(process.env.CCAPP_PGET_PROBE_GRACE_MS) || 0;
    const res = await pgetMulti({
      curl: path.join(PREFIX, "bin", "curl"),
      sources: compSourcesFor(b),
      proxyUrl: ghProxy(b.url),
      file: part,
      total: b.bytes,
      sha256: b.sha256,
      verifySha: (f) => { job.done = 0; job.total = b.bytes; return sha256File(f, job); },
      onPhase: (ph) => { job.phase = ph; if (ph === "downloading") job.total = b.bytes; },
      onVia: (via) => { job.via = via; },
      onProgress: (d) => { job.done = d; },
      onLog: (via, err) => log(`[comp] ${id} 从 ${via} 下载中断：${err}`),
      onProbeLog: (msg) => log(`[comp] ${id} 来源测速：${msg}`),
      onCorruptSwitch: (badVia, nextVia) => log(`[comp] ${id} 从 ${badVia} 下载的文件校验不符，改从 ${nextVia} 重新下载`),
      cancelled: () => !!job.cancelled,
      probeOpts: probeGrace > 0 ? { graceMs: probeGrace } : {},
    });
    if (res.cancelled || job.cancelled) throw new Error("cancelled");
    if (!res.ok) {
      if (res.corrupt) throw new Error(tz("下载的文件校验不符（已删除，重试会重新下载）"));
      throw new Error(res.error);
    }
    fs.renameSync(part, gz);
  }
  if (job.cancelled) throw new Error("cancelled");
  // 2) 解到暂存区，按包内 MANIFEST 逐个核对
  // 解包阶段没有可靠的字节进度：别画一个永远 0% 的条（0.6.9 审计 195-I.8），解完按清单重新给总量
  job.phase = "verifying"; job.done = 0; job.total = 0;
  if (fs.existsSync(tree)) await rmTreeBatched(tree);
  fs.mkdirSync(tree, { recursive: true });
  // 解包失败就把压缩包也删了：下次重试从头下载，不再拿同一份去撞
  // 解之前按目录查：MANIFEST 在包里、解完才核，经包内软链写到暂存区外面的条目那时已经落地了（v0514 审查低-2）
  try {
    const list = await new Promise((resolve, reject) => {
      const cmd = path.join(PREFIX, "bin", "tar"), args = ["-tzv", "--quoting-style=c", "-f", gz];
      const child = spawn(cmd, args, { env: termEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
      job.child = child;
      const mark = markChild(child, cmd, args);
      const chunks = [];
      let bytes = 0, err = "", overflow = false;
      child.stdout.on("data", (d) => {
        bytes += d.length;
        if (bytes > (256 << 20)) { overflow = true; killTree(child); return; }
        chunks.push(d);
      });
      child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
      child.on("error", (e) => { job.child = null; unmarkChild(mark); reject(e); });
      // 等 close 而不是 exit：exit 触发时 stdout 可能还有没读完的块，清单末尾被截掉就漏查后几条（逃逸检查必须看全）
      child.on("close", (code) => {
        job.child = null; unmarkChild(mark);
        if (job.cancelled) return reject(new Error("cancelled"));
        if (overflow) return reject(new Error("tar listing too large"));
        if (code !== 0) return reject(new Error(err.trim() || `tar exit ${code}`));
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });
    const bad = archiveProblem(parseTarListing(list));
    if (bad) throw new Error(tz("这个压缩包里有条目会写到包外面（{p}），为安全起见不解开", { p: String(bad.name).slice(0, 200) }));
    await compRun(job, path.join(PREFIX, "bin", "tar"), ["-xzf", gz, "-C", tree]);
  }
  catch (e) { if (!job.cancelled) fs.rmSync(gz, { force: true }); throw e; }
  const lx = `libexec/devkit/components/${id}`;
  const man = fs.readFileSync(path.join(tree, "usr", lx, "MANIFEST"), "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  if (!man.length) throw new Error(tz("组件包清单为空"));
  const manRelOk = (r) => typeof r === "string" && r.length > 0 && !r.startsWith("/") && !r.includes("\0") && !r.includes("\\")
    && r.split("/").every((seg) => seg && seg !== "." && seg !== "..");
  // 进度按清单里的字节算：索引的 installed 是装好后的总占用（含链接等），按它算永远到不了头，看着像卡住
  job.total = man.reduce((a, l) => a + (Number(l.split(" ")[1]) || 0), 0);
  for (const line of man) {
    await breathe();
    if (job.cancelled) throw new Error("cancelled");
    const [h, n, ...rest] = line.split(" "), rel = rest.join(" ");
    if (!manRelOk(rel) || !/^[0-9a-f]{64}$/i.test(h || "")) throw new Error(tz("组件包清单条目非法：{file}", { file: String(rel || line).slice(0, 120) }));
    const f = path.join(tree, "usr", rel);
    let st; try { st = fs.lstatSync(f); } catch { throw new Error(tz("组件包缺文件：{file}", { file: rel })); }
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(tz("组件包里的文件类型异常：{file}", { file: rel }));
    if (st.size !== Number(n) || (await sha256File(f, null, st.size)) !== h) throw new Error(tz("组件包里的文件校验不符：{file}", { file: rel }));
    job.done += st.size;
  }
  // 下载、校验跨了很久：依赖的工具包模块这期间可能被卸了，搬进去之前再核一次（#134）
  // 剩下的窗口只有「核完到搬完」这几毫秒：模块和组件两个管理器之间没有锁，真要严丝合缝得加一把（DeepSeek 复核 11-04）
  const goneMods = modulesMissingFor(b.baseDeps);
  if (goneMods.length) throw new Error(tz("要先装工具包模块：{names}（扩展页上方「工具包模块」）", { names: goneMods.map((m) => m.name.zh || m.id).join("、") }));
  // 同一段时间里依赖的组件也可能被卸了：按当前状态再核一遍（0.6.9 审计 195-I.6）
  const compsNow = (compIndexCache.data && compIndexCache.data.components) || {};
  const dkNow = devkitIdentity();
  const goneReq = (b.requires || []).filter((rid) => !compDepOk(rid, compsNow, dkNow));
  if (goneReq.length) throw new Error(tz("要先装：{names}", { names: goneReq.map((rid) => compName(rid, compsNow).zh || rid).join("、") }));
  // 3) 切换：先写"安装中"的记录（被打断就是 damaged，可以重装或卸载），再逐个搬进 $PREFIX。
  // 升级时旧版同路径文件先备份、新版全部就位后才删旧版不要的，中途失败原样放回（197-9.6 F8）。
  // 这一段和别的组件「按记录删文件 / 搬文件 / 写记录」互斥（196-供应链.1）；解包、首启仍在锁外，
  // 排队的安装可以照常取消（这时 phase 还是 verifying，compCancel 放行）
  const rec = await compFsExclusive(() => {
    if (job.cancelled) throw new Error("cancelled");
    job.phase = "installing";
    return compSwitch(id, b, tree, job);   // 回调返回的 Promise 由 compFsExclusive 的 then 展开
  });
  // 4) 首次运行配置（各包 postinst），失败不算安装失败
  const fr = path.join(PREFIX, lx, "first-run.sh");
  if (fs.existsSync(fr)) { try { await compRun(job, path.join(PREFIX, "bin", "sh"), [fr]); } catch (e) { log(`[comp] ${id} first-run：${e.message}`); } }
  // 首启脚本在锁外跑（可能几分钟）；收尾这步重新进锁：技能目录、共享文件复核、ok 记录
  // 和别的组件卸载时的删文件不能交错（196-供应链.1）
  await compFsExclusive(async () => {
    // 5) 给 Claude 的技能
    if (b.skill) compInstallSkill(id, b.skill, rec);
    // 首次配置这段时间里，另一个卸载 / pkg 卸载可能把本组件依赖的共享文件删掉了：
    // 提交 ok 之前再核一次，别报「装好了」却缺依赖（0.6.9 审计 #185）
    // 悬空的文档软链不算缺（底座不再带 LICENSES 时整批都断），从共享清单里摘掉，和 compDropDanglingDocs 一个口径
    const danglingDocs = (rec.shared || []).filter((r) => typeof r === "string" && docLinkDangling(r));
    if (danglingDocs.length) {
      rec.shared = (rec.shared || []).filter((r) => !danglingDocs.includes(r));
      log(`[comp] ${id}：${danglingDocs.length} 条共享文档软链是断的（底座没带 LICENSES），没留`);
    }
    const goneShared = (rec.shared || []).filter((r) => typeof r === "string" && !fs.existsSync(path.join(PREFIX, r)));
    if (goneShared.length) throw new Error(tz("安装期间有 {n} 个共享文件被卸载删掉了，请重新安装", { n: goneShared.length }));
    rec.state = "ok"; rec.at = Date.now();
    // 最后一次写盘失败要如实报：磁盘上还是 installing，界面按 damaged 显示，可以重装或卸掉重来
    if (!compWriteRecord(id, rec)) throw new Error(tz("文件已放进去了，但安装记录没写成（存储满了或没有权限），请重装或卸载"));
    await rmTreeBatched(tree);   // 暂存树几千文件：分批删（复核 R2-P2-4）
    fs.rmSync(gz, { force: true });
    if (job) job.done = job.total;   // 完成把进度走满（skipped 过的也能到 100%，复核 R2-P3-2）
  });
  // 6) MCP 组件：注册成用户级 MCP（走 claude mcp add，和扩展页手动添加同一条路）。失败不算安装失败，扩展页还能手动加
  if (b.mcp) await compRegisterMcp(id, b, rec);
}

function compCancel(id) {
  const job = COMP_JOBS.get(id);
  if (!job || job.finished) return { ok: false, message: "not running" };
  if (job.phase === "installing") return { ok: false, message: tz("正在放进工具包，这一步不能中断") };
  if (job.phase === "removing") return { ok: false, message: tz("正在卸载，这一步不能取消，请等待完成") };
  if (["configuring", "fetching-models"].includes(job.phase)) return { ok: false, message: "busy" };
  job.cancelled = true;
  if (job.child) killTree(job.child);
  return { ok: true };
}

export async function compRemove(id) {
  if (!PREFIX) return { ok: false, message: "only available in cccodroid" };
  if (typeof id !== "string" || !/^[a-z0-9-]{1,40}$/.test(id)) return { ok: false, message: "bad id" };
  const job = COMP_JOBS.get(id);
  if (job && !job.finished) return { ok: false, message: "busy" };
  const users = compUsers(id);
  if (users.length) {
    const comps = (compIndexCache.data && compIndexCache.data.components) || {};
    return { ok: false, message: tz("{names} 要用它，先卸载那些组件", { names: users.map((rid) => compName(rid, comps).zh || rid).join("、") }) };
  }
  // 停用服务需要等待子进程，期间仍占住组件槽，避免重装和第二次卸载交错。
  const removal = { phase: "removing", finished: false };
  COMP_JOBS.set(id, removal);
  let stage = "retire-managed-bridge";
  try {
    // 退役桥 / 清映射要等子进程；这期间别的组件可能刚把共享文件转记到这个组件名下。
    // 所以记录等退役完、进锁之后再读，不拿退役前的旧快照删文件（196-供应链.1）
    const retired = await retireManagedBridge(id);
    stage = "clear-app-mapping";
    // 若因工具包切换组件文件已不在而保留了注册与运行目录，同时保留 App 侧映射，重装后自动复接
    const unmapped = (id === "openai-bridge" && !retired && hasManagedBridgeRegistration())
      ? false : clearBridgeConfigMapping(id);
    let mcpName = "";
    const out = await compFsExclusive(async () => {
      stage = "read-record";
      const { exists, rec } = compRemovalRecord(id);
      mcpName = rec && typeof rec.mcp === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(rec.mcp) ? rec.mcp : "";
      if (!exists && !retired && !unmapped) return { ok: false, message: "not installed" };
      stage = "remove-files";
      // installing / damaged 的完整记录仍有原受管文件清单，照既有管理器处理共享文件和技能。
      if (rec) await compRemoveFiles(id, rec);
      else log(`[comp] ${id} 卸载恢复：安装记录缺失或损坏，未删除工具包内文件和技能`);
      stage = "remove-record";
      fs.rmSync(compRecFile(id), { force: true });
      try { fs.rmSync(compRecFile(id) + ".prev", { force: true }); } catch {}   // 旧记录备份也别留：重装撞上它会把已卸载的旧版本恢复回来（复核 P2-15）
      try { fs.rmSync(path.join(COMP_RUN_DIR, id + ".installing"), { force: true }); } catch {}   // 心跳标记一起清（复核 R2-P3-3）
      stage = "clear-stage";
      await compClearStage(id);
      log(`[comp] ${id} 已卸载（${rec ? rec.files.length : 0} 个文件）`);
      return { ok: true };
    });
    // 装的时候替用户注册的 MCP 一并拿掉（程序已经删了，留着只会每轮连不上）
    if (out.ok && mcpName) {
      const r = await removeMcp(mcpName);
      log(r.ok ? `[comp] ${id} 已移除 MCP ${mcpName}` : `[comp] ${id} 移除 MCP ${mcpName} 失败：${r.message || "?"}`);
    }
    return out;
  } catch (e) {
    if (stage === "retire-managed-bridge" && ["retire-lock", "retire-spawn", "retire-exit", "retire-timeout"].includes(e.stage)) stage = e.stage;
    log(`[comp] ${id} 卸载失败（stage=${stage}）`);
    return { ok: false, message: e.message, stage };
  } finally { if (COMP_JOBS.get(id) === removal) COMP_JOBS.delete(id); }
}

// ── 组件的运行数据：约定放在 ~/.cccodroid/<id>/（blender 的 Debian 环境、下载缓存等），卸载组件不碰它。
// 卸载后报出大小、问用户要不要一起删。目录名不一定等于 id（gpu-driver-glibc 用 gpu-driver 的目录），
// 所以只认和 id 同名的目录，还装着 <id>-xxx 组件时当作共用、不提议删
function compDataDir(id) { return path.join(CFG.home, ".cccodroid", id); }
// ~/.cccodroid 下别的子系统的目录：不是组件的运行数据，永远不许按「组件」删（11-03 审查 M-8）
const COMP_DATA_RESERVED = new Set(["custom", "bin", "services", "agents", "local-mode", "cache", "tmp", "logs"]);
/** 只有组件索引里有的 id 才算组件：清理接口只按 id 删目录，别让它删到不相干的东西 */
function compDataKnown(id) {
  if (COMP_DATA_RESERVED.has(id)) return false;
  compLoadDiskCache();
  return !!(compIndexCache.data && compIndexCache.data.components && Object.prototype.hasOwnProperty.call(compIndexCache.data.components, id));
}
function compDataShared(id) {
  try { return fs.readdirSync(COMP_DIR).some((f) => f.endsWith(".json") && f.startsWith(id + "-")); } catch { return false; }
}
async function compDuBytes(dir) {
  let n = 0;
  const walk = async (d) => {
    let es; try { es = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else { try { n += (await fs.promises.lstat(p)).size; } catch {} }
    }
  };
  await walk(dir);
  return n;
}
async function compDataInfo(id) {
  const dir = compDataDir(id);
  try { if (!fs.lstatSync(dir).isDirectory()) return null; } catch { return null; }
  // 记录坏了也当还装着：不能按「没装」把它的运行数据删了（195-Z.11）
  if (!compRecordInfo(id).missing || compDataShared(id) || !compDataKnown(id)) return null;
  return { path: "~/.cccodroid/" + id, bytes: await compDuBytes(dir) };
}
/** 卸掉的组件留下的运行数据（存储页汇总用）：~/.cccodroid 下每个够格提议删的目录 */
export async function compLeftovers() {
  const out = [];
  let ns = []; try { ns = fs.readdirSync(path.join(CFG.home, ".cccodroid")); } catch {}
  for (const id of ns) { const i = await compDataInfo(id).catch(() => null); if (i) out.push({ id, ...i }); }
  return out;
}
async function compPurgeData(id) {
  if (!compRecordInfo(id).missing) return { ok: false, message: "still installed" };
  if (compDataShared(id)) return { ok: false, message: "shared" };
  if (!compDataKnown(id)) return { ok: false, message: "not a component" };
  const dir = compDataDir(id);
  try { if (!fs.lstatSync(dir).isDirectory()) return { ok: true }; } catch { return { ok: true }; }
  const rm = () => fs.promises.rm(dir, { recursive: true, force: true });
  try { await rm(); }
  catch {
    // 解开的 Debian 包里有只读目录：先把目录都改成可写再删
    const fix = async (d) => {
      try { await fs.promises.chmod(d, 0o700); } catch {}
      let es; try { es = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const e of es) if (e.isDirectory()) await fix(path.join(d, e.name));
    };
    await fix(dir);
    try { await rm(); } catch (e) { return { ok: false, message: e.message }; }
  }
  log(`[comp] ${id} 的运行数据已删除`);
  return { ok: true };
}

// ── 组件的路由 ──────────────────────────────────────────────────────
async function handleComponents(req, res, p, u) {
  if (req.method === "GET" && p === "/api/components") return sendJson(res, 200, await compList(((r) => r === "1" ? true : /^\d+$/.test(r || "") ? Number(r) * 1000 : false)(u.searchParams.get("refresh"))));
  if (req.method !== "POST") return sendJson(res, 405, { error: "method" });
  const body = await readJsonObj(req, res);
  if (!body) return;
  const id = String(body.id || "");
  if (!/^[a-z0-9-]{1,40}$/.test(id)) return sendJson(res, 400, { ok: false, message: "bad id" });
  if (p === "/api/components/install") return sendJson(res, 200, await compInstall(id));
  if (p === "/api/components/cancel") return sendJson(res, 200, compCancel(id));
  if (p === "/api/components/remove") { const r = await compRemove(id); if (r.ok) r.data = await compDataInfo(id); return sendJson(res, 200, r); }
  if (p === "/api/components/purge") return sendJson(res, 200, await compPurgeData(id));
  return sendJson(res, 404, { error: "not found" });
}

// ── 路由：/api/components /api/gh/ ──
export async function routeComponents(req, res, u, p) {
  if (p === "/api/components/openai-bridge/config" || p === "/api/components/openai-bridge/models" || p === "/api/components/openai-bridge/repair") {
    const models = p === "/api/components/openai-bridge/models", repair = p === "/api/components/openai-bridge/repair";
    const handler = models ? handleBridgeModels : repair ? handleBridgeRepair : handleBridgeConfig;
    let current = COMP_JOBS.get("openai-bridge");
    // 保存优先于只读取清单：即使客户端 close 尚未到达，也先终止短命任务再接手，绝不等待活网络。
    if (!models && req.method === "POST" && current?.phase === "fetching-models" && !current.finished) {
      current.abort.abort();
      await current.completion;
      current = COMP_JOBS.get("openai-bridge");
    }
    if (current && !current.finished) return sendJson(res, 409, { ok: false, code: "BUSY", message: "busy" });
    if (req.method !== "POST") return handler(req, res);
    const job = { phase: models ? "fetching-models" : "configuring", done: 0, total: 0, finished: false };
    let complete;
    const disconnect = () => { if (!res.writableEnded) job.abort.abort(); };
    if (models) {
      job.abort = new AbortController();
      job.completion = new Promise((resolve) => { complete = resolve; });
      req.once("aborted", disconnect);
      res.once?.("close", disconnect);
      if (req.aborted || res.destroyed) disconnect();
    }
    COMP_JOBS.set("openai-bridge", job);
    try { return await handler(req, res, job.abort?.signal); }
    finally {
      if (models) { req.removeListener("aborted", disconnect); res.removeListener?.("close", disconnect); }
      if (COMP_JOBS.get("openai-bridge") === job) COMP_JOBS.delete("openai-bridge");
      complete?.();
    }
  }
  // ── 可选组件（浏览器组件等）──
  if (p === "/api/components" || p.startsWith("/api/components/")) return handleComponents(req, res, p, u);
  if (p.startsWith("/api/gh/")) return handleGh(req, res, p);
  return NEXT;
}
