import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import { CFG, LIVE, LAST_LANG, PREFIX, log, tr, tz } from "./config.mjs";
import { claudeEnv, killTree } from "./claude.mjs";
import { NEXT, readJsonObj, sendJson } from "./http.mjs";
import { termEnv } from "./terminal.mjs";
import { SKILLS_DIR, addMcp, removeMcp, skillMeta } from "./extensions.mjs";
import { modulesMissingFor } from "./modules.mjs";
import { ghProxy, pget } from "./pget.mjs";
import { clearComponentRemovedRecoveryLock, hasManagedBridgeRegistration, retireManagedBridge, warmManagedBridge } from "./managed-bridge.mjs";
import { clearBridgeConfigMapping, handleBridgeConfig, handleBridgeModels, handleBridgeRepair } from "./bridge-config.mjs";
import { archiveProblem, parseTarListing } from "./archive-check.mjs";
import { baseOwnedPaths } from "./orphans.mjs";
import { ucAppBegin, ucAppWrote } from "./userconf.mjs";
import { writeAtomic } from "./statefile.mjs";

/** 前端文件（web/ 下全部，含 i18n.js 与各语言词典）的最后修改时间戳。界面拿它来判断「我是不是该刷新了」——
 *  这样以后只改 web/ 也能自动生效，不用重开 App。 */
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
export const COMP_DIR = PREFIX ? path.join(path.dirname(PREFIX), "components") : "";
/** 读普通文件（lstat + O_NOFOLLOW|O_NONBLOCK）：FIFO/设备文件直接当读不到，别把网关事件循环卡死 */
function readSmall(f, max = 1 << 20) {
  try {
    if (!fs.lstatSync(f).isFile()) return null;
    const fd = fs.openSync(f, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > max) return null;
      const b = Buffer.alloc(st.size);
      let off = 0;
      while (off < b.length) { const n = fs.readSync(fd, b, off, b.length - off, off); if (!n) break; off += n; }
      return b.subarray(0, off).toString("utf8");
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}
const COMP_JOBS = new Map();      // id → { phase, done, total, error, child, cancelled }
// 跨组件的文件操作串行链。COMP_JOBS 只按组件 id 独占，两个不同组件同时装 / 卸时，
// 各自都要「看别的组件还要用哪些文件」（compRemoveFiles 还会把共享文件转记到别的组件名下），
// 中间隔着下载解包、首启脚本这些 await，两段能交错；两边各读一份记录再各写回去就会丢改动。
// 会改 $PREFIX 文件清单、组件记录、技能目录的阶段都排进这条链（196-供应链.1）。
// 链上一步失败不影响后面排队的人；返回值 / 异常原样交给调用方。
let compFsTail = Promise.resolve();
export function compFsExclusive(fn) {
  const run = compFsTail.catch(() => {}).then(fn);
  compFsTail = run.catch(() => {});
  return run;
}
export let compIndexCache = { at: 0, data: null, error: "" };

export function devkitIdentity() {
  try { return JSON.parse(fs.readFileSync(path.join(PREFIX, ".devkit-ok"), "utf8")); } catch { return null; }
}
const compRecFile = (id) => path.join(COMP_DIR, id + ".json");
/** 读组件记录，返回 { rec, missing, bad }：没有记录和记录坏了不是一回事（195-Z.11）。
 *  坏记录不能当成没装——文件还在 $PREFIX 里，界面得还能列出它、还能卸。
 *  这里没有用 statefile 的 loadState：它读坏了会把原文件改名成 .bad-*，
 *  列表按 <id>.json 就再也找不到这个组件，正好落回 Z.11 的老毛病。
 *  rec 只做「是个普通对象」这层形状检查，逐字段校验仍由各调用方按自己的用途做（compRemovalRecord 等）。 */
const COMP_REC_CACHE = new Map();
export function compRecordInfo(id) {
  const f = compRecFile(id);
  let st;
  try { st = fs.lstatSync(f, { bigint: true }); }
  catch (e) { COMP_REC_CACHE.delete(id); return { rec: null, missing: e.code === "ENOENT", bad: e.code !== "ENOENT" }; }
  if (!st.isFile()) { COMP_REC_CACHE.delete(id); return { rec: null, missing: false, bad: true }; }       // 软链 / 目录 / 设备文件
  // 仅对大记录（> 4 KB，通常为含上千文件清单的真实组件记录）做 stat 签名缓存，避免短时间同 tick 原地覆写小记录误命中
  const cacheable = st.size > 4096n;
  const sig = cacheable ? `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}` : "";
  if (cacheable) {
    const hit = COMP_REC_CACHE.get(id);
    if (hit && hit.sig === sig) return hit.info;
  } else {
    COMP_REC_CACHE.delete(id);
  }
  // 记录上限放 8 MB：共享清单大的组件（melt 的 x11 闭包 19k 条共享文件）记录会过 1 MB，
  // 默认上限会把自家刚写好的记录判成坏记录，界面永远「已损坏」（2026-11-16 真机验证发现）
  const t = readSmall(f, 8 << 20);
  if (t == null) { const info = { rec: null, missing: false, bad: true }; if (cacheable) COMP_REC_CACHE.set(id, { sig, info }); return info; }
  try {
    const j = JSON.parse(t);
    if (!j || typeof j !== "object" || Array.isArray(j)) { const info = { rec: null, missing: false, bad: true }; if (cacheable) COMP_REC_CACHE.set(id, { sig, info }); return info; }
    const info = { rec: j, missing: false, bad: false };
    if (cacheable) COMP_REC_CACHE.set(id, { sig, info });
    return info;
  } catch { const info = { rec: null, missing: false, bad: true }; if (cacheable) COMP_REC_CACHE.set(id, { sig, info }); return info; }
}
export function compRecord(id) { return compRecordInfo(id).rec; }
/** 写组件记录：临时文件 + fsync + 换名（statefile.mjs 的 writeAtomic），失败返回 false，
 *  由调用方如实回给界面——以前是直接覆盖写，掉电 / 写满就留下半截 JSON，整条记录报废（195-Z.10） */
function compWriteRecord(id, rec) {
  COMP_REC_CACHE.delete(id);
  return writeAtomic(compRecFile(id), JSON.stringify(rec, null, 1));
}
export const _compForTest = { compWriteRecord, compRecordInfo, compRecFile, compDropDanglingDocs, compSweepDanglingDocs,
  compState, compVerCmp, compOlder, compInstall, compRunInstall, compSwitch, compRecover, compClearStage, compMcpSpec,
  compRecovering: () => compRecovering };   // 只给测试用：恢复单飞当前登记（复核第三轮 §1）

function compFetch(src, quick) {
  // quick：拉索引用——连不上 8 秒就放弃、只重试一次，好尽快换镜像（GitHub 被墙时以前要干等一分多钟）
  const t = quick ? ["--connect-timeout", "8", "--max-time", "20", "--retry", "1"] : ["--max-time", "30", "--retry", "2"];
  return new Promise((resolve, reject) => {
    execFile(path.join(PREFIX, "bin", "curl"), ["-fsSL", ...t, src],
      { env: claudeEnv(), maxBuffer: 4 << 20, encoding: "buffer" },
      (e, so, se) => (e ? reject(new Error(String(se || e.message).trim().slice(0, 200))) : resolve(so)));
  });
}
// 备用源：cccodroid.net 镜像了两份索引（连同 .sig，逐字节同 GitHub）。主地址拉不到才用；照样验签，镜像不需要被信任
const COMP_INDEX_MIRROR = { preset: process.env.CCAPP_COMPONENTS_INDEX_MIRROR || "https://cccodroid.net/components/official/components.json",
  community: process.env.CCAPP_COMPONENTS_COMMUNITY_INDEX_MIRROR || "https://cccodroid.net/components/community/components.json" };   // 环境变量只给测试用
/** 取一份索引并验签。没签名、签名不对一律拒绝；只有网关启动时带了 CCAPP_COMPONENTS_ALLOW_UNSIGNED=1（测试用）才放行。
 *  以前看私有目录里有没有 allow-unsigned 文件，应用身份跑的任何程序（包括模型自己）touch 一下就把签名关了（审查 v0.5.9 D2） */
const allowUnsigned = () => process.env.CCAPP_COMPONENTS_ALLOW_UNSIGNED === "1";
// 上回主地址拉不到、靠镜像拉到的：这回先试镜像（记在磁盘缓存里，重开 App 也记得）
// 镜像地址 → 改用镜像的时刻（两份索引各记各的）；一天后重新先试主地址——镜像是定时同步的，可能比 GitHub 晚一拍
let compIndexViaMirror = {};
async function compFetchIndex(src, mirror) {
  let body;
  const preferMirror = mirror && Date.now() - (compIndexViaMirror[mirror] || 0) < 24 * 3600e3;
  const order = preferMirror ? [mirror, src] : [src, mirror].filter(Boolean);
  let first;
  for (const u of order) {
    try { body = await compFetch(u, true); src = u; break; }
    catch (e) { first = first || e; }
  }
  if (body === undefined) throw first;
  if (mirror) {
    if ((src === mirror) !== !!compIndexViaMirror[mirror]) log(src === mirror ? `组件索引改用镜像：${mirror}` : `组件索引回到主地址：${order.find((u) => u !== mirror)}`);
    if (src !== mirror) delete compIndexViaMirror[mirror];
    else if (!preferMirror) compIndexViaMirror[mirror] = Date.now();     // 刚换过来才记时刻，一直走镜像不续期
  }
  let sig = null;
  try { sig = Buffer.from(String(await compFetch(src + ".sig", true)).trim(), "base64"); } catch {}
  const ok = sig && sig.length === 64 && crypto.verify(null, body, COMP_INDEX_PUBKEY, sig);
  if (!ok && !allowUnsigned()) throw new Error(sig ? tz("索引签名不对，已拒绝") : tz("索引没有签名，已拒绝"));
  const parsed = JSON.parse(String(body));
  // 原始正文与签名一起带回去：磁盘缓存要按它们复核（195-V.3），不能再存一份合并后的对象当可信数据
  return { ...parsed, signed: !!ok, _raw: String(body), _sig: sig && sig.length === 64 ? sig.toString("base64") : "" };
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
  return (entry.builds || []).find((b) => sha && b.base === sha) || null;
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
/** 这条记录还属于当前工具包吗：base 对不上的记录，文件已随旧工具包没了，
 *  不能再拿它认领文件 / 拦卸载 / 拦安装（0.6.9 审计 195-M.3、05-工具包重装丢组件） */
function compOnDevkit(rec, dk = devkitIdentity()) {
  return !!(rec && dk && rec.base === dk.sha256);
}
/** 已装的组件里，requires 了 id 的那些（卸载 id 会把它们弄坏）。
 *  装在旧工具包上的记录不算：它的文件已经不在，卸 id 不会再弄坏一个本来就要重装的组件 */
function compUsers(id, dk = devkitIdentity(), recMap = null) {
  const out = [];
  if (recMap) {
    for (const [oid, r] of recMap) {
      if (oid !== id && compOnDevkit(r, dk) && (r.requires || []).includes(id)) out.push(oid);
    }
    return out;
  }
  try {
    for (const f of fs.readdirSync(COMP_DIR)) {
      if (!f.endsWith(".json") || f === id + ".json") continue;
      const r = compRecord(f.slice(0, -5));
      if (compOnDevkit(r, dk) && (r.requires || []).includes(id)) out.push(f.slice(0, -5));
    }
  } catch {}
  return out;
}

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

// 给了 size 且是小文件就一次读完再算：逐个开流对成千个小文件很慢（gpu-driver-glibc 末尾 5600 多个小文件，
// 平板上流式 7 秒、整读 0.4 秒，慢机上几分钟，进度看着像卡死）。整读会占住事件循环，循环里配合 breathe() 让一让
const SMALL_FILE = 1 << 20;
export function sha256File(f, job, size) {
  if (size !== undefined && size < SMALL_FILE) {
    try {
      if (job && job.cancelled) return Promise.reject(new Error("cancelled"));
      const b = fs.readFileSync(f); if (job) job.done += b.length; return Promise.resolve(crypto.createHash("sha256").update(b).digest("hex"));
    }
    catch (e) { return Promise.reject(e); }
  }
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256"), s = fs.createReadStream(f, { highWaterMark: 1 << 20 });
    // 校验中途点取消：别让整文件读完才停（0.6.9 审计 195-F.5）
    s.on("data", (c) => { h.update(c); if (job) job.done += c.length; if (job && job.cancelled) s.destroy(new Error("cancelled")); });
    s.on("end", () => resolve(h.digest("hex")));
    s.on("error", reject);
  });
}

// 长时间同步核对时隔几十毫秒让出一次事件循环，别让界面请求、SSE 干等
let lastBreath = 0;
export async function breathe() {
  if (Date.now() - lastBreath < 40) return;
  await new Promise((r) => setImmediate(r));
  lastBreath = Date.now();
}

// 安装心跳的时间戳用开机以来的单调毫秒（/proc/uptime，安卓 SELinux 禁读时回落 os.uptime() → CLOCK_BOOTTIME），
// 和安卓侧 SystemClock.elapsedRealtime 同一基准：用户改系统时间（墙钟跳变）不再让全部心跳提前过期或集体新鲜（复核 P2-9）。
// 字段名 at/phase/boot 与 GatewayService.parseBeatAt 的解析口径一致，改字段要两头一起改（复核 P2-14 契约）
export function uptimeMs() {
  try {
    const ms = Math.round(Number(fs.readFileSync("/proc/uptime", "utf8").split(/\s+/)[0]) * 1000);
    if (ms > 0) return ms;
  } catch {}
  try {
    // 安卓上 untrusted_app 读 /proc/uptime 恒定 EACCES；os.uptime() 走 libuv clock_gettime(CLOCK_BOOTTIME)，
    // 与 Java SystemClock.elapsedRealtime() 同基准，向下取整为整秒毫秒严格 <= now，不会被 parseBeatAt 当成未来时间拒掉
    const sec = Math.floor(os.uptime());
    if (sec > 0) return sec * 1000;
  } catch {}
  if (!uptimeFallbackLogged) { uptimeFallbackLogged = true; log("[comp] /proc/uptime 与 os.uptime() 均读不到，心跳退回墙钟（看门狗会当成未来时间不放行）"); }
  return Date.now();   // 读不到：退墙钟——Java 侧按单调时间读会当成未来时间不放行，安全方向（复核 R2-P3-4）
}
let uptimeFallbackLogged = false;
/** 开机代号：心跳里带上，重启后的旧心跳在 Java 侧直接判无效（复核 R2-P3-4） */
export function bootId() {
  try { const b = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); if (b) return b; } catch {}
  return "";
}

// 组件安装 / 模块下载 / 自检这些 detached 子进程，网关被 SIGKILL 后会继续写 $PREFIX（0.6.9 审计 195-T.4）。
// 起的时候落一份运行标记，正常退出删掉；新网关启动时按标记清掉上一任留下的。
export const COMP_RUN_DIR = PREFIX ? path.join(COMP_DIR, ".runs") : "";
/** 落一份运行标记；office 的转换子进程也走这里（0.6.9 审计 195-T.4），别另起一套 */
export function markChild(child, cmd, args) {
  if (!COMP_RUN_DIR || !child.pid) return "";
  try {
    fs.mkdirSync(COMP_RUN_DIR, { recursive: true });
    const f = path.join(COMP_RUN_DIR, `${child.pid}-${crypto.randomBytes(4).toString("hex")}.json`);
    fs.writeFileSync(f, JSON.stringify({ pid: child.pid, gw: process.pid, cmd, args: args.map(String).join(" ").slice(0, 4000), at: Date.now() }), { mode: 0o600 });
    return f;
  } catch { return ""; }
}
export const unmarkChild = (f) => { if (f) try { fs.rmSync(f, { force: true }); } catch {} };
/** 清掉上一任网关留下的组件子进程；只在启动时调用（正常运行时标记随子进程退出删除） */
export function reapComponentRuns() {
  if (!COMP_RUN_DIR) return 0;
  let files = []; try { files = fs.readdirSync(COMP_RUN_DIR); } catch { return 0; }
  let n = 0;
  for (const f of files) {
    const p = path.join(COMP_RUN_DIR, f);
    if (f.endsWith(".installing")) {
      // 安装心跳（复核 P2-7/R2-P3-3）：别的活网关在装 → 别动；记录已不是 installing（装完/卸载/删了）→ 清掉。
      // 记录仍是 installing 的留给 compRecover 收，它需要心跳文件作「另一任网关还活着」的判断
      let j = null; try { j = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
      if (j && Number.isInteger(j.gw) && j.gw !== process.pid) { try { process.kill(j.gw, 0); continue; } catch {} }
      const rec = compRecord(f.slice(0, -".installing".length));
      if (!rec || rec.state !== "installing") { try { fs.rmSync(p, { force: true }); } catch {} }
      continue;
    }
    if (!f.endsWith(".json")) continue;
    let j = null; try { j = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
    // 标记的网关还活着（双网关重叠启动）：那是人家的子进程，别抢着杀
    if (j && Number.isInteger(j.gw) && j.gw !== process.pid) { try { process.kill(j.gw, 0); continue; } catch {} }
    let alive = false;
    if (j && Number.isInteger(j.pid) && j.pid > 0) { try { process.kill(j.pid, 0); alive = true; } catch {} }
    let mine = false;
    if (alive) { try { mine = fs.readFileSync(`/proc/${j.pid}/cmdline`, "utf8").includes(String(j.cmd || "").split("/").pop()); } catch {} }
    if (alive && mine) { try { killTree({ pid: j.pid }); n++; } catch {} }
    try { fs.rmSync(p, { force: true }); } catch {}
  }
  if (n) log(`[comp] 清掉上一任网关留下的 ${n} 个组件子进程`);
  return n;
}


export function compRun(job, cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: termEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true, ...opts });
    job.child = child;
    const mark = markChild(child, cmd, args);
    let err = "";
    child.stdout.on("data", () => {});
    child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
    child.on("error", (e) => { job.child = null; unmarkChild(mark); reject(e); });
    child.on("exit", (code) => { job.child = null; unmarkChild(mark); job.cancelled ? reject(new Error("cancelled")) : code === 0 ? resolve() : reject(new Error(tz("{cmd} 退出码 {code}：{err}", { cmd: path.basename(cmd), code, err: `${err.trim().split("\n").filter((l) => l.trim() && !/Exiting with failure status|Error is not recoverable/.test(l)).slice(-3).join(" · ") || err.trim().split("\n").pop() || ""}` }))); });
  });
}

/** 把暂存区里的 usr/ 树逐个搬进 $PREFIX；返回搬进去的相对路径（文件与软链）。
 *  每 256 条让出一次事件循环（组件安装报告 §3：数千文件的包搬移时 /__proof 也能答），
 *  beat 把进度写进心跳文件（应用看门狗据它放宽「证明不了自己」的时限）。 */
async function compMoveIn(stageUsr, rel = "", moved = [], skipped = [], orphans = new Set(), beat = () => {}) {
  const ents = fs.readdirSync(path.join(stageUsr, rel), { withFileTypes: true });
  for (let i = 0; i < ents.length; i++) {
    const d = ents[i];
    const r = rel ? rel + "/" + d.name : d.name;
    const src = path.join(stageUsr, r), dst = path.join(PREFIX, r);
    if (d.isDirectory()) {
      let st = null; try { st = fs.lstatSync(dst); } catch {}
      if (st && !st.isDirectory()) { skipped.push(r); continue; }
      if (!st) fs.mkdirSync(dst, { recursive: true });
      await compMoveIn(stageUsr, r, moved, skipped, orphans, beat);
      continue;
    }
    // 工具包已有的同名文件不覆盖（组件只带底座里没有的包，撞名多半是共用的目录索引之类）
    let exists = false; try { fs.lstatSync(dst); exists = true; } catch {}
    if (exists && !orphans.has(r)) { skipped.push(r); continue; }
    fs.renameSync(src, dst);
    moved.push(r);
    await breathe();   // 单次 rename 也可能被存储卡住：按时间让出，别只按条数（复核 P2-13）
    if ((moved.length & 255) === 0) { beat(moved.length); await new Promise((r2) => setImmediate(r2)); }
  }
  return { moved, skipped };
}

// ── 悬空的文档软链（196-真机.3）──
// Termux 的包把 share/doc/<包>/copyright 做成指向 ../../LICENSES/<协议>.txt 的软链，LICENSES 又不在包里：
// 装进 $PREFIX 就是一堆断链（真机上 86 个），界面和对账都当异常。只碰 share/doc/ 下的软链，普通文件不碰。
// glibc 底座的包在 glibc/share/doc/，同样算（devkit-2026.10.28 的 glibc 2.44 不再带 LICENSES，
// 2026-11-16 真机验证时 gpu-driver-glibc / speech 装完被这批断链判成「共享文件被删」）。
const DOC_PREFIX = "share/doc/";
/** 这条相对路径是不是「share/doc/ 或 glibc/share/doc/ 下、目标已经断了的软链」 */
function docLinkDangling(rel) {
  if (typeof rel !== "string" || !/^(?:glibc\/)?share\/doc\//.test(rel)) return false;
  const abs = path.join(PREFIX, rel);
  try { if (!fs.lstatSync(abs).isSymbolicLink()) return false; } catch { return false; }
  try { fs.statSync(abs); return false; }
  catch (e) { return e.code === "ENOENT" || e.code === "ENOTDIR"; }
}
/** 安装收尾：本组件放进来的文档软链，目标不在（包里没带 LICENSES 之类）就删掉、不记进清单。
 *  返回删掉的条数；rec.files 同步改，最后那条 ok 记录里就不会再有它们。 */
function compDropDanglingDocs(rec) {
  const keep = [];
  let n = 0;
  for (const r of rec.files || []) {
    if (!docLinkDangling(r)) { keep.push(r); continue; }
    try { fs.rmSync(path.join(PREFIX, r), { force: true }); n++; } catch { keep.push(r); }
  }
  if (n) { rec.files = keep; log(`[comp] ${rec.id}：${n} 个文档软链是断的（目标不在包里），没留`); }
  return n;
}
/** 卸载 / 升级后扫一遍 share/doc/，把已经断掉的软链清掉（目标可能刚被这次卸载删了，或是旧工具包留下的）。
 *  只删软链本身；返回清掉的条数。 */
export function compSweepDanglingDocs() {
  let n = 0;
  const walk = (rel) => {
    let list; try { list = fs.readdirSync(path.join(PREFIX, rel), { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      const r = rel + "/" + d.name;
      if (d.isDirectory()) { walk(r); continue; }
      if (!d.isSymbolicLink()) continue;
      try { fs.statSync(path.join(PREFIX, r)); }
      catch (e) {
        if (e.code !== "ENOENT" && e.code !== "ENOTDIR") continue;
        try { fs.rmSync(path.join(PREFIX, r), { force: true }); n++; } catch {}
      }
    }
  };
  for (const base of ["share/doc", "glibc/share/doc"]) {
    try { if (fs.lstatSync(path.join(PREFIX, base)).isDirectory()) walk(base); } catch {}
  }
  if (n) log(`[comp] 清掉 ${n} 个悬空的文档软链`);
  return n;
}

const PKG_LIST = /^var\/lib\/dpkg\/info\/(.+)\.list$/;

/** 没人认领的文件：不在任何包的清单（工具包 + 已装组件带进来的 .list）里，也没有已装组件在用。
 *  0.3.9 及以前升级工具包时 carryOver 认错了路径，把旧工具包 / 旧组件 bin/ 下的东西当成用户自己装的搬了过来
 *  （10.18 带的 poppler 的 pdfinfo 就这样留下，配上组件新带的 libpoppler 链接失败）。装组件撞上这种文件就覆盖 */
function compOrphans(list, selfId) {
  const owned = new Set();
  try {
    for (const f of fs.readdirSync(path.join(PREFIX, "var/lib/dpkg/info")))
      if (f.endsWith(".list")) for (const r of compPkgFiles(f.slice(0, -5))) owned.add(r);
  } catch {}
  for (const [id, rec] of compRecords()) if (id !== selfId) for (const r of compNeeds(id, rec)) owned.add(r);
  const out = new Set();
  for (const r of list) {
    // 只管 bin/：carryOver 只搬过 bin/ 这类目录；share/ 下的目录索引、缓存（gschemas.compiled 等）本来就不在清单里，不能动。
    // 另加组件自己的命名空间 lib/<id>/、share/<id>/：手工装过、旧版残留的同名入口没人认领，
    // 留着就成了「新包旧入口」，装完显示成功却用不了（#66 第 1 项）
    const own = selfId && (r.startsWith("lib/" + selfId + "/") || r.startsWith("share/" + selfId + "/"));
    if (!(r.startsWith("bin/") || own) || owned.has(r)) continue;
    try { const st = fs.lstatSync(path.join(PREFIX, r)); if (st.isFile() || (own && st.isSymbolicLink())) out.add(r); } catch {}
  }
  return out;
}
/** 磁盘上某个包现在的文件清单（devkit 给每个包写的 var/lib/dpkg/info/<包>.list，绝对路径 → 相对 $PREFIX） */
function compPkgFiles(pkg) {
  const out = [];
  try {
    for (const l of fs.readFileSync(path.join(PREFIX, "var/lib/dpkg/info", pkg + ".list"), "utf8").split("\n")) {
      const i = l.indexOf("/files/usr/");
      if (i >= 0 && l.length > i + 11) out.push(l.slice(i + 11));
    }
  } catch {}
  return out;
}

/** 已装组件要用的全部文件：
 *  · 自己放进去的（files）+ 装的时候已经在、没放的（shared）；0.1.10 及以前的记录没有 shared，拿包内 MANIFEST 补；
 *  · 再加上它带的每个包「磁盘上现在那一版」的整份文件清单。两个组件带了同一个包、版本却不同时
 *    （浏览器带 mesa 26.2.4、GPU 驱动带 26.2.5），后装的跳过了同名文件、用的是先装那版 —— 而那版还有
 *    文件名带版本号的库（libgallium-26.2.4.so），光按路径比对会把它删掉，留下的同名文件就找不到它了 */
export function compNeeds(id, rec) {
  const s = new Set([...(rec.files || []), ...(rec.shared || [])]);
  if (!rec.shared) {
    try {
      for (const line of fs.readFileSync(path.join(PREFIX, "libexec/devkit/components", id, "MANIFEST"), "utf8").split("\n")) {
        const rel = line.split(" ").slice(2).join(" ");
        if (rel) s.add(rel);
      }
    } catch {}
  }
  for (const r of [...s]) { const m = PKG_LIST.exec(r); if (m) for (const f of compPkgFiles(m[1])) s.add(f); }
  return s;
}

/** 已装、且装在当前工具包上的组件记录（id → rec）：判断「谁还在用这些文件 / 底座包」都用它。
 *  工具包换过之后，旧组件的记录还在（界面显示「需要更新」），文件却已随旧 usr 一起没了 —— 不能再算它认领：
 *  不然 10.22 装的 pdf-tools 认领着 gnupg，卸 libreoffice 时它新装的 1038 个 gnupg 文件全留下（10-22 真机验证查出） */
/** 正在装（还没结束）的组件和它们要的底座包 */
export function compJobsDeps() { return [...COMP_JOBS].filter(([, j]) => !j.finished && j.baseDeps).map(([id, j]) => ({ id, baseDeps: j.baseDeps })); }
export function compRecords() {
  const out = new Map(), dk = devkitIdentity();
  try {
    for (const f of fs.readdirSync(COMP_DIR)) if (f.endsWith(".json")) {
      const id = f.slice(0, -5), r = compRecord(id);
      // installing 也算：记录已经写下了它要用的文件，别的组件/模块卸载时不能当它不存在（0.6.9 审计 #185）
      if (r && (r.state === "ok" || r.state === "installing") && dk && r.base === dk.sha256) out.set(id, r);
      else if (!r) {
        // 记录读不出：按包内 MANIFEST 保守认领（0.6.9 审计 195-Z.11），宁可不删
        try { if (fs.existsSync(path.join(PREFIX, "libexec/devkit/components", id, "MANIFEST"))) out.set(id, { files: [], shared: [] }); } catch {}
      }
    }
  } catch {}
  return out;
}
/** 组件依赖链里由底座提供的包。先看安装记录（装的时候记下的，#104 05-001），旧记录没有就查索引里这个构建的 baseDeps ——
 *  内存里还没有索引（刚启动、离线）先读磁盘缓存；都查不到为 null（不知道） */
export function compBaseDeps(id, sha, rec) {
  if (rec && Array.isArray(rec.baseDeps)) return rec.baseDeps.filter((d) => typeof d === "string");
  compLoadDiskCache();
  const e = compIndexCache.data && compIndexCache.data.components && compIndexCache.data.components[id];
  const b = e && (e.builds || []).find((x) => x.sha256 === sha);
  return b && Array.isArray(b.baseDeps) ? b.baseDeps.map((d) => (typeof d === "string" ? d : d.name)) : null;
}

/** 删掉一个组件放进去的文件。两个组件带了同一个依赖包（浏览器和 GPU 驱动都带 mesa）时，
 *  后装的那个跳过了已存在的文件、记录里没有它们 —— 所以删之前先看别的组件要不要用：要用的留下、记到它名下，
 *  不然卸一个，另一个就悄悄坏了。keep 里的路径不删：升级时新版里还有的同名文件（已经换成新内容） */
async function compRemoveFiles(id, rec, keep = null, beat = () => {}) {
  // 记录文件同 uid 可改：卸载/升级只认普通相对路径，别让 ../ 把前缀外的文件删了
  const safeRel = (r) => typeof r === "string" && r && !r.startsWith("/") && !r.split("/").includes("..");
  const files = (Array.isArray(rec.files) ? rec.files : []).filter(safeRel);
  const others = [];
  for (const [oid, orec] of compRecords()) if (oid !== id) others.push({ id: oid, rec: orec, needs: compNeeds(oid, orec), gained: [] });
  // 工具包升级后新底座 / 模块可能接管了同名路径，旧记录还写着它：底座认领的一律不删（审查 B23）。
  // 记录装在旧工具包上时（base 明确对不上），它列的 .list 已经不是它的了（同名路径现在是新底座的），
  // 不能再当 skip 传进去；base 缺失的老记录照旧当自己的，免得升级 / 卸载留下包文件
  const dk = devkitIdentity();
  const ownLists = rec && (!rec.base || (dk && rec.base === dk.sha256));
  const base = baseOwnedPaths(ownLists ? new Set(files) : new Set());
  let baseKept = 0;
  const dirs = new Set();
  // Python 运行时在旁边的 __pycache__ 里生成 .pyc（不在组件清单里）：删 .py 时一并删掉，不然卸载后留下几十 MB
  const pyc = new Map();
  const pycOf = (d) => { if (!pyc.has(d)) { let l = []; try { l = fs.readdirSync(path.join(PREFIX, d)); } catch {} pyc.set(d, l); } return pyc.get(d); };
  for (let i = 0; i < files.length; i++) {
    const r = files[i];
    const keeper = others.find((o) => o.needs.has(r));
    if (keeper) { keeper.gained.push(r); continue; }
    if (keep && keep.has(r)) continue;    // 新版里还有这个路径：已经换成新内容，别删
    if (base.has(r)) { baseKept++; continue; }
    try { fs.unlinkSync(path.join(PREFIX, r)); } catch {}
    for (let d = path.dirname(r); d && d !== "."; d = path.dirname(d)) dirs.add(d);
    if (r.endsWith(".py")) {
      const pc = path.join(path.dirname(r), "__pycache__"), stem = path.basename(r, ".py") + ".";
      for (const f of pycOf(pc)) if (f.startsWith(stem) && f.endsWith(".pyc")) try { fs.unlinkSync(path.join(PREFIX, pc, f)); } catch {}
      dirs.add(pc);
    }
    await breathe();                          // 删旧文件同样按时间让出 + 心跳（复核 P2-13）
    if ((i & 255) === 0) beat(i + 1);
  }
  for (const o of others) {
    if (!o.gained.length) continue;
    o.rec.files = [...new Set([...(o.rec.files || []), ...o.gained])];
    // 写不进去就如实记日志：文件留在原处不删（安全方向），只是没归到 o 名下，以后卸 o 会剩下
    if (compWriteRecord(o.id, o.rec)) log(`[comp] ${id}：${o.gained.length} 个文件 ${o.id} 也要用，留下归它`);
    else log(`[comp] ⚠️ ${id}：${o.gained.length} 个文件 ${o.id} 也要用，但 ${o.id} 的记录写不进去，没归到它名下`);
  }
  if (baseKept) log(`[comp] ${id}：${baseKept} 个文件现在归工具包，留下`);
  // 由深到浅删掉变空的目录（工具包自己的目录不空，自然删不掉）
  const dirsSorted = [...dirs].sort((a, b) => b.length - a.length);
  for (let i = 0; i < dirsSorted.length; i++) {
    try { fs.rmdirSync(path.join(PREFIX, dirsSorted[i])); } catch {}
    if ((i & 1023) === 0) await breathe();
  }
  const sk = rec.skill && skillDst(rec.skill);
  // 标记写着别的组件（那边接管了同名目录）就不删；没有标记的是旧版装的，照旧删
  let owner = sk ? (readSmall(path.join(sk, SKILL_OWNER), 512) || "").trim() : "";
  if (sk && (!owner || owner === id)) { const ucb = ucAppBegin(); fs.rmSync(sk, { recursive: true, force: true }); ucAppWrote([sk], ucb); }
  // 这次删掉的文件可能让别的文档软链变得悬空；旧工具包留下的断链也顺手清掉（196-真机.3）
  compSweepDanglingDocs();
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

/** 把组件带的 skill 目录拷进 ~/.claude/skills。skill 路径相对 files/（以 usr/ 开头），PREFIX 已经是 files/usr */
// 技能目录名来自组件包里 SKILL.md 的 name：先过和手动导入一样的白名单，再确认拼出来的路径就在技能目录下一层，
// 不然 ".."、带斜杠的名字能把下面的 rmSync 引到技能目录外面去（审查 v0.5.7 M1：索引签名之外再加一道）
export const skillDst = (name) => {
  if (typeof name !== "string" || !SKILL_NAME_RE.test(name)) return null;
  const dst = path.join(SKILLS_DIR, name);
  return path.dirname(dst) === path.resolve(SKILLS_DIR) ? dst : null;
};
const SKILL_OWNER = ".cccodroid-component";
const SKILL_NAME_RE = /^(?!\.+$)[A-Za-z0-9._-]{1,64}$/;
function compInstallSkill(id, rel, rec) {
  const src = path.join(PREFIX, rel.replace(/^usr\//, ""));
  const name = (skillMeta(src) || {}).name || id;
  const dst = skillDst(name);
  if (!dst) { log(`[comp] ${id} 技能名不合法，没装：${String(name).slice(0, 80)}`); return; }
  // 同名目录已经在：用户自己的、手动导入的、别的组件的 —— 不是本组件的就不碰（#104 05-010）。
  // 本组件上一版的技能在升级/重装时已由 compRemoveFiles 按 rec.skill 删掉；空目录（v0.1.9 留下的）照旧删。
  // 目录里的 .cccodroid-component 记着是哪个组件放的：装到一半被杀、记录还没写上 skill 的，重装时认得出是自己的
  const ucb = ucAppBegin();
  try { fs.rmdirSync(dst); } catch {}
  let owner = (readSmall(path.join(dst, SKILL_OWNER), 512) || "").trim();
  if (owner === id) fs.rmSync(dst, { recursive: true, force: true });
  if (fs.existsSync(dst)) { log(`[comp] ${id} 的技能 ${name} 跟已有技能同名，没装（保留原来的）`); return; }
  const stage = path.join(SKILLS_DIR, `.stage-${id}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  const copyDirNoLink = (from, to, depth = 0) => {
    if (depth > 8) return;
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      const s = path.join(from, e.name), d = path.join(to, e.name);
      const st = fs.lstatSync(s);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) copyDirNoLink(s, d, depth + 1);
      else if (st.isFile()) fs.copyFileSync(s, d);
    }
  };
  try {
    fs.mkdirSync(SKILLS_DIR, { recursive: true });
    copyDirNoLink(src, stage);
    fs.writeFileSync(path.join(stage, SKILL_OWNER), id + "\n");
    fs.renameSync(stage, dst);
    rec.skill = name;
    ucAppWrote([dst], ucb);    // 组件带的技能是应用装的：认下（见 userconf.mjs）
  } catch (e) {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
    log(`[comp] ${id} 技能没装上：${e.message}`);
  }
}
// ── 安装中断恢复（组件安装报告 §2；独立复核 67ea9ba/9c33900 后重写）──
// 上一任网关在组件安装中途被杀（F2FS 卡住被看门狗结束、掉电之类），残留 installing 记录 + .old 备份 + 半搬移的 $PREFIX。
// 按残留状态回滚或收口：
//  · committed（提交点落盘）/ moved（搬完落盘）/ 无备份计划且文件全在 → 补成 ok、收掉暂存；不齐则留 installing 可重装，不删 $PREFIX
//  · 有 .old → 回滚：备份放回、只删「本次新搬进去」的（files \ prev.files \ 备份里还有的），记录退回旧版；放回失败留 installing 再试
//  · 无 .old 有暂存树 → 备份前被杀或搬移中：撤掉确定搬进去的（prev.files 与备份计划里的路径都不动），压缩包留着重装
// 恢复本身分批 + 写 recover 心跳，别被看门狗在启动时再杀一轮（复核 P1-3）；单飞 + 锁内重读，防并发恢复互删（复核 R2-P0-1）。
let compRecovering = null;
export async function compRecover() {
  if (compRecovering) return compRecovering;   // 启动恢复和安装前的预恢复可能同时跑：已经在跑就共用同一个
  compRecovering = sweepRecover().finally(() => { compRecovering = null; });
  return compRecovering;
}

async function sweepRecover() {
  if (!COMP_DIR || !PREFIX) return;
  let entries = []; try { entries = fs.readdirSync(COMP_DIR); } catch { return; }
  const stage = path.join(COMP_DIR, ".staging");
  const safeRel = (r) => typeof r === "string" && r && !r.startsWith("/") && !r.split("/").includes("..");
  const prevOf = (id) => compRecFile(id) + ".prev";
  // 用 readSmall 读：FIFO / 软链 / 超大文件都当读不到，别把网关事件循环卡死（复核 P2-11）；还要确实是我们自己的旧记录（P2-15）
  const readPrev = (id) => {
    const t = readSmall(prevOf(id), 8 << 20);
    if (t == null) return null;
    try { const j = JSON.parse(t); return j && typeof j === "object" && !Array.isArray(j) && j.id === id ? j : null; } catch { return null; }
  };
  // .prev 是旧记录的最后一份：写回成功才删；写不进去两份都留着，下次启动再试（复核 P2-10）
  const writePrevOrDrop = (id, prev) => {
    if (prev && compWriteRecord(id, prev)) { log(`[comp] ${id}：启动恢复把记录退回安装前`); try { fs.rmSync(prevOf(id), { force: true }); } catch {} }
    else if (!prev) { try { fs.rmSync(compRecFile(id), { force: true }); log(`[comp] ${id}：启动恢复删掉了半截安装记录，可以重新安装`); } catch {} }
    else log(`[comp] ${id}：启动恢复想退回安装前，但记录写不进去；记录和 .prev 都留着，下次启动再试`);
  };
  const dk = devkitIdentity();
  for (const f of entries) {
    if (!f.endsWith(".json")) continue;
    const id = f.slice(0, -5);
    // 恢复心跳：看门狗看到新鲜的 recover 心跳就放行探活失败（与应用侧 installingPhase 的 recover 对应）
    const mark = path.join(COMP_RUN_DIR, id + ".installing");
    const beat = (n) => { try { fs.writeFileSync(mark, JSON.stringify({ id, phase: "recover", moved: n, at: uptimeMs(), gw: process.pid, boot: bootId() })); } catch {} };
    const clean = () => { try { fs.rmSync(mark, { force: true }); } catch {} };
    let tookOver = false;   // 只有真接管了这条记录（写过自己的 beat(0)）才清心跳：跳过别的活网关时心跳是人家正在用的（复核第三轮 P2-1）
    try {
      await compFsExclusive(async () => {
        // 全部状态在锁内重读（复核 R2-P0-1）：锁外看到的 installing 可能已被一次失败回滚或另一次恢复改掉了，
        // 拿旧快照算删除集会删掉刚放回的旧版文件
        const rec = compRecord(id), staleBak = path.join(stage, id + ".old");
        // ok + .old 也可能出现：上次已经回滚/提交，只是备份目录没删净。不能永久跳过，否则下次更新必被 compSwitch 拒绝。
        if (!rec || (rec.state !== "installing" && !(rec.state === "ok" && fs.existsSync(staleBak)))) return;
        // 心跳写着另一任还活着的网关（双网关重叠）：人家正在装，别动它的记录
        const hb = readSmall(mark, 4096);
        if (hb) {
          try {
            const j = JSON.parse(hb);
            if (j && Number.isInteger(j.gw) && j.gw !== process.pid) { try { process.kill(j.gw, 0); return; } catch {} }
          } catch {}
        }
        beat(0);
        tookOver = true;
        const files = new Set(Array.isArray(rec.files) ? rec.files.filter(safeRel) : []);   // files 不是数组只当没有，别中断整轮（复核 P2-8）
        const bak = path.join(stage, id + ".old");
        if (rec.state === "ok") {
          // 只有当前记录拥有的文件和共享依赖都还在，备份才确定是冗余的；缺任何一个都留下备份，别删最后一份旧版。
          const tracked = [...new Set([...files, ...(Array.isArray(rec.shared) ? rec.shared.filter(safeRel) : [])])];
          const missing = tracked.filter((r) => !docLinkDangling(r) && !fs.existsSync(path.join(PREFIX, r)));
          if (!tracked.length || missing.length) {
            log(`[comp] ${id}：ok 记录旁有旧备份，但${tracked.length ? `有 ${missing.length} 个当前文件缺失` : "没有可核对的文件"}；备份保留`);
            return;
          }
          await rmTreeBatched(bak, (n) => beat(n));
          if (!fs.existsSync(bak)) log(`[comp] ${id}：当前文件齐全，清掉了上次没删净的旧备份`);
          else log(`[comp] ${id}：旧备份还没删净，保留到下次恢复`);
          return;
        }
        // 这条 installing 是旧工具包上的：$PREFIX 已经整体换过，清单里的路径现在归新底座。只清记录和暂存，不碰 $PREFIX（复核 P1-6）
        if (dk && rec.base && rec.base !== dk.sha256) {
          await compClearStage(id, beat);
          try { fs.rmSync(compRecFile(id), { force: true }); } catch {}
          try { fs.rmSync(prevOf(id), { force: true }); } catch {}
          log(`[comp] ${id}：启动恢复发现记录是旧工具包上的，已清掉（$PREFIX 里的文件没动）`);
          return;
        }
        const prev = readPrev(id);
        const prevFiles = new Set((prev && Array.isArray(prev.files) ? prev.files : []).filter(safeRel));
        const backupPlan = new Set(Array.isArray(rec.backup) ? rec.backup.filter(safeRel) : []);   // 备份计划：分辨「备份前被杀」和「搬完没提交」（复核 R2-P1-2/R2-P2-1）
        const tree = path.join(stage, id);
        // 文件都还在（断链文档软链不算缺，提交点会摘掉）、shared 按安装收尾同一口径复核过 → 补 ok 并收掉暂存；
        // 不齐 / 共享没了 → 不删 $PREFIX（重装会补齐），留 installing 让界面显示可重装（复核 P0-1/R2-P3-5：files 可以空）
        const missing = [...files].filter((r) => !docLinkDangling(r) && !fs.existsSync(path.join(PREFIX, r)));
        const danglingShared = (rec.shared || []).filter((r) => typeof r === "string" && docLinkDangling(r));
        const goneShared = (rec.shared || []).filter((r) => typeof r === "string" && !danglingShared.includes(r) && !fs.existsSync(path.join(PREFIX, r)));
        if ((rec.committed || (!fs.existsSync(bak) && !fs.existsSync(tree))) && !rec.rolledBack) {
          if (!missing.length && !goneShared.length) {
            rec.state = "ok"; rec.at = Date.now();
            if (compWriteRecord(id, rec)) log(`[comp] ${id}：上次安装实际已完成，记录补成 ok`);
            else log(`[comp] ${id}：上次安装的文件都在，但补写 ok 记录失败`);
          } else {
            log(`[comp] ${id}：上次安装没收尾（${missing.length} 个文件不在、${goneShared.length} 个共享文件没了），记录留在 installing，可以重新安装`);
          }
          await compClearStage(id, beat);   // 两条路都清暂存树和压缩包，别留几百 MB
          return;
        }
        if (fs.existsSync(bak)) {
          // 回滚：备份原样放回。备份循环 / 恢复自身都可能被杀在半路，所以要分清「哪些路径本次新搬进去」：
          // 只删 files \ prev.files \ 备份里还有的；prev.files 是旧版文件（可能还没备份、或上一轮已放回），一律不动（复核 P0-2）
          const inBak = new Set();
          const list = [];
          let restored = true;
          (function walk(rel) {
            let ds; try { ds = fs.readdirSync(path.join(bak, rel), { withFileTypes: true }); } catch { restored = false; return; }   // 遍历读失败=没放回，别装成功（复核 R2-P1-1）
            for (const d of ds) {
              const r = rel ? rel + "/" + d.name : d.name;
              inBak.add(r);
              if (d.isDirectory()) walk(r); else list.push(r);
            }
          })("");
          for (let i = 0; i < list.length; i++) {
            const r = list[i];
            try { fs.mkdirSync(path.dirname(path.join(PREFIX, r)), { recursive: true }); fs.renameSync(path.join(bak, r), path.join(PREFIX, r)); }
            catch { restored = false; }
            await breathe();
            if ((i & 255) === 0) beat(i + 1);
          }
          if (restored) {
            await rmTreeBatched(bak, (n) => beat(n));   // 删备份也分批让出（复核 R2-P2-4）
          } else {
            // 有备份没放回去：不删新文件、不写回旧记录（那会显示 ok 其实缺文件）——留 installing + 备份 + .prev，
            // 下次启动 / 下次安装再恢复（复核 §3）
            log(`[comp] ${id}：启动回滚时有备份没放回去，记录留在 installing，下次启动再试`);
            return;
          }
          // prev 丢了（写失败 / 被删）就没法区分新旧：新文件一个都不敢删，记录也留着 installing——
          // 删了记录就新旧混杂且无人认领，重装 / 卸载都还能走（复核 R2-P2-2）。
          // 给记录盖「已回滚」章：下一轮恢复看到章就不能把「内容已是旧版」补成假的新版本 ok（复核第三轮 P2-2）
          if (!prev) {
            rec.rolledBack = true;
            if (compWriteRecord(id, rec)) log(`[comp] ${id}：启动回滚放回了备份，但没有旧记录可对照，新文件没敢删，记录留在 installing（已盖章防第二轮补假 ok）`);
            else log(`[comp] ${id}：启动回滚放回了备份，但没有旧记录可对照，新文件没敢删，记录留在 installing（盖章没写进去，下次启动再试）`);
            return;
          }
          const del = [...files].filter((r) => !inBak.has(r) && !prevFiles.has(r));
          for (let i = 0; i < del.length; i++) {
            try { fs.rmSync(path.join(PREFIX, del[i]), { force: true }); } catch {}
            await breathe();
            if ((i & 255) === 0) beat(i + 1);
          }
          writePrevOrDrop(id, prev);
          return;
        }
        // 无备份、有暂存树。搬完的证据是 moved / committed 落盘，或「没有备份计划且没有旧记录」（全新安装）：
        // 只看「files 全在」会把升级的备份前状态（同路径旧文件还在）误判成搬完补成假 ok（复核 R2-P1-2）。
        // 上一轮已经回滚过的记录（rolledBack 章）更不能补 ok：内容已是旧版，补了就假报新版装好（复核第三轮 P2-2）
        const complete = (rec.committed || rec.moved || (backupPlan.size === 0 && !prev)) && !rec.rolledBack;
        if (complete && !missing.length && !goneShared.length) {
          rec.state = "ok"; rec.at = Date.now();
          if (compWriteRecord(id, rec)) log(`[comp] ${id}：上次安装实际已完成，记录补成 ok`);
          else log(`[comp] ${id}：上次安装的文件都在，但补写 ok 记录失败`);
          await compClearStage(id, beat);
          return;
        }
        // 备份前被杀 / 搬移中：prev.files 里的旧版文件与备份计划里的路径都不动（备份前还没进 .old 的旧版/孤儿文件别删，
        // 复核 R2-P2-1），只撤确定搬进去的。旧格式记录（没有 backup/moved 字段）分不清哪些是这次搬进去的——
        // 宁可不删，重装时 compOrphans 会把没人认领的当孤儿覆盖（复核 R2-P2-1 的旧记录残留）
        const canTell = Array.isArray(rec.backup) || !!rec.moved || !!rec.committed;
        const del = canTell ? [...files].filter((r) => !prevFiles.has(r) && !backupPlan.has(r)) : [];
        if (!canTell && files.size) log(`[comp] ${id}：旧格式记录分不清哪些文件是这次搬进去的，都没敢删`);
        for (let i = 0; i < del.length; i++) {
          try { fs.rmSync(path.join(PREFIX, del[i]), { force: true }); } catch {}
          await breathe();
          if ((i & 255) === 0) beat(i + 1);
        }
        writePrevOrDrop(id, prev);
      });
    } catch (e) { log(`[comp] ${id} 启动恢复失败：${e.message}`); }
    if (tookOver) clean();
  }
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
  if (PREFIX && LIVE) setTimeout(() => { compHealSkills(); ghHealGitCred().catch(() => {}); compIndex(false).catch(() => {}); }, 8000).unref?.();
}

// 分批递归删一棵树：大组件的暂存 / 备份有几百 MB 几千文件，同步 rm 会占死事件循环被看门狗杀（复核 R2-P2-4）。
// 删不掉的就留着（下次再清），别为清垃圾卡死。
export async function rmTreeBatched(p, beat = () => {}) {
  const ents = [];
  (function walk(rel) {
    let ds; try { ds = fs.readdirSync(path.join(p, rel), { withFileTypes: true }); } catch { return; }
    for (const d of ds) {
      const r = rel ? rel + "/" + d.name : d.name;
      if (d.isDirectory()) walk(r); else ents.push(r);
    }
  })("");
  for (let i = 0; i < ents.length; i++) {
    try { fs.unlinkSync(path.join(p, ents[i])); } catch {}
    await breathe();
    if ((i & 255) === 0) beat(i + 1);
  }
  const dirs = [];
  (function walkDirs(rel) {
    let ds; try { ds = fs.readdirSync(path.join(p, rel), { withFileTypes: true }); } catch { return; }
    for (const d of ds) {
      const r = rel ? rel + "/" + d.name : d.name;
      if (d.isDirectory()) { walkDirs(r); dirs.push(r); }
    }
  })("");
  for (let i = 0; i < dirs.length; i++) {
    try { fs.rmdirSync(path.join(p, dirs[i])); } catch {}
    if ((i & 255) === 0) { await breathe(); beat(i + 1); }
  }
  try { fs.rmdirSync(p); } catch {}
}

// 暂存区是所有组件共用的：只清这一个组件自己的东西（<id>-<sha12>.tar.gz[.part]、解包目录 <id> 和 <id>.old 备份）。
// 以前卸载时整个 .staging 一起删，别的组件正在下载的 .part 就被连带删掉 —— curl 写完退出、校验时报 ENOENT。
// <id>.old 以前永远清不掉：安装被杀留下几百 MB 备份，重装开头才清（组件安装报告 §4）
async function compClearStage(id, beat = () => {}) {
  const stage = path.join(COMP_DIR, ".staging");
  let list = []; try { list = fs.readdirSync(stage); } catch { return; }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return;   // 组件 id 只有小写字母、数字、连字符
  const mine = new RegExp("^" + id + "(-[0-9a-f]{12}\\.tar\\.gz(\\.part(\\.seg)?)?|\\.old)$");
  for (const n of list) {
    if (n !== id && !mine.test(n)) continue;
    const t = path.join(stage, n);
    try {
      if (fs.lstatSync(t).isDirectory()) await rmTreeBatched(t, beat);
      else fs.unlinkSync(t);
    } catch {}
  }
}

// 组件包的镜像地址：官网生成器把两份签名索引里的包同步到 dl.cccodroid.net/components/<official|community>/<文件名>
let compMirrorFirst = false;
function compMirrorUrl(b) {
  const asset = b.asset || String(b.url || "").split("/").pop();
  if (!/^https:\/\/github\.com\//.test(b.url || "") || !/^[\w.+-]+$/.test(asset)) return "";
  return `https://dl.cccodroid.net/components/${b.source === "community" ? "community" : "official"}/${asset}`;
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
    if ((await sha256File(gz, job)) !== b.sha256) { log(`[comp] ${id} 暂存的压缩包校验不符，删掉重下`); fs.rmSync(gz, { force: true }); }
  }
  // 1) 下载（断点续传：.part 的名字带着 sha，换了版本不会接错）
  if (!fs.existsSync(gz)) {
    const part = gz + ".part";
    {
      // 几个来源轮流试：GitHub 与 dl.cccodroid.net 镜像（逐字节同一份，内容一律按签名索引里的 sha256 把关，镜像不需要被信任）。
      // 同一个 .part 接着续传；哪边成功了下回先试哪边。gh-proxy 只排最后兜底。分段并行下载见 pget.mjs
      const urls = (compMirrorFirst ? [compMirrorUrl(b), b.url] : [b.url, compMirrorUrl(b)]).concat(ghProxy(b.url));
      const srcs = urls.filter(Boolean);
      let lastErr;
      for (let i = 0; i < 4 && !job.cancelled; i++) {
        const url = srcs[i % srcs.length];
        job.via = url === b.url ? "GitHub" : url.startsWith("https://gh-proxy.com/") ? "gh-proxy.com" : "dl.cccodroid.net";
        const err = await pget({ curl: path.join(PREFIX, "bin", "curl"), url, file: part, total: b.bytes,
          onProgress: (d) => { job.done = d; }, cancelled: () => !!job.cancelled });
        if (!err) { lastErr = null; if (url === b.url || url === compMirrorUrl(b)) compMirrorFirst = url !== b.url; break; }
        lastErr = new Error(err); if (job.cancelled) break; log(`[comp] ${id} 从 ${job.via} 下载中断：${err}`);
      }
      if (job.cancelled) throw new Error("cancelled");
      // 上回已经下全、没来得及改名就被打断：续传会得到 416，直接去校验
      let have = 0; try { have = fs.statSync(part).size; } catch {}
      // 分段下载的 .part 一开始就占满总大小，还有 .seg 就说明没下完
      if (lastErr && (have !== b.bytes || fs.existsSync(part + ".seg"))) throw lastErr;
    }
    job.phase = "verifying"; job.done = 0; job.total = b.bytes;
    const got = await sha256File(part, job);
    if (got !== b.sha256) { fs.rmSync(part, { force: true }); fs.rmSync(part + ".seg", { force: true }); throw new Error(tz("下载的文件校验不符（已删除，重试会重新下载）")); }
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

/** 安装切换（在 compFsExclusive 里跑）：把暂存树 tree/usr 里的新版放进 $PREFIX。
 *  升级 / 重装时旧版同路径文件先挪进 <tree>.old 备份（别的组件也要用、底座认领的不动），
 *  新版全部就位（提交点）后才删旧版里新版不要的文件；搬运中途失败把备份原样放回、记录退回旧版（197-9.6 F8）。
 *  返回写好的 installing 记录；首启、技能、写 ok 在锁外另一段里做 */
async function compSwitch(id, b, tree, job) {
  // 记录文件同 uid 可改：只认普通相对路径（和 compRemoveFiles 同口径）
  const safeRel = (r) => typeof r === "string" && r && !r.startsWith("/") && !r.split("/").includes("..");
  // 心跳：应用看门狗探活失败时看到它还新鲜，就把「证明不了自己」的时限放宽到 120 秒，
  // 别再在合法安装中途杀网关（组件安装报告 §1）。COMP_RUN_DIR 的遗留由下一任网关启动时清（runmarks 逻辑）
  const mark = path.join(COMP_RUN_DIR, id + ".installing");
  try { fs.mkdirSync(COMP_RUN_DIR, { recursive: true }); } catch {}
  let beatTotal = 0;
  const beat = (moved, phase = "move") => {
    try { fs.writeFileSync(mark, JSON.stringify({ id, phase, moved, at: uptimeMs(), gw: process.pid, boot: bootId() })); } catch {}
    if (job) job.done = Math.max(job.done || 0, moved);   // 界面进度条在 installing 阶段也动（单位是文件数；只前进不倒退，复核 R2-P3-2）
    log(`[comp] ${id} ${phase} ${moved}${beatTotal ? "/" + beatTotal : ""}`);   // 被杀后日志能看出停在哪批（组件安装报告 §5）
  };
  try { fs.writeFileSync(mark, JSON.stringify({ id, phase: "switch", moved: 0, at: uptimeMs(), gw: process.pid, boot: bootId() })); } catch {}
  try {
    const old = compRecord(id);
    const oldFiles = new Set(((old && old.files) || []).filter(safeRel));
    const bak = path.join(path.dirname(tree), id + ".old");
    // 备份还在 = 上次安装回滚失败没恢复（compRunInstall 开头那次恢复也没放回去）：现在接着装会把残留备份和本次备份
    // 混在一起。要在改 .prev / 记录之前就停手，否则反复重试会丢旧记录身份（复核 R2-P2-3）
    if (fs.existsSync(bak)) throw new Error(tz("上次安装的备份还没恢复，请重试；不行就先卸载再重装"));
    const rec = { id, source: b.source || "", version: b.version, upstream: b.upstream, base: b.base, sha256: b.sha256, bin: b.bin || [],
      requires: b.requires || [], skill: "", state: "installing", at: Date.now(), files: [], shared: [],
      // 依赖的底座包：卸工具包模块时据此判断有没有组件在用。不记的话要靠索引，刚启动 / 离线 / 索引里这个构建没了就判断不了（#104 05-001）
      ...(Array.isArray(b.baseDeps) ? { baseDeps: b.baseDeps.map((d) => (typeof d === "string" ? d : d && d.name)).filter(Boolean) } : {}) };
    // 先按包内文件清单记下"将要放进去的文件"：搬到一半被杀也能按它卸干净。几千文件的清单遍历也让出（复核 P2-13）
    const list = [];
    await (async function walk(rel) {
      for (const d of fs.readdirSync(path.join(tree, "usr", rel), { withFileTypes: true })) {
        const r = rel ? rel + "/" + d.name : d.name;
        if (d.isDirectory()) { await walk(r); continue; }
        list.push(r);
        if ((list.length & 255) === 0) await breathe();
      }
    })("");
    beatTotal = list.length;
    if (job) { job.done = 0; job.total = beatTotal; job.files = true; }   // installing 阶段进度按文件数算，别再复用校验的字节数（复核 P2-12）
    // 已经在的（工具包自带，或别的组件放进去的）不覆盖、不归我们，但记进 shared：那个组件卸载时要知道我们也在用
    const orphans = compOrphans(list, id);
    if (orphans.size) log(`[comp] ${id}：${orphans.size} 个没人认领的旧文件被新包覆盖（${[...orphans].slice(0, 5).join(", ")}）`);
    // 升级时旧版本自己的文件还在：没人跟它抢的换成新版（先备份）；别的组件也要用、底座认领的留在原地当 shared
    const othersNeed = new Set();
    for (const [oid, orec] of compRecords()) if (oid !== id) for (const r of compNeeds(oid, orec)) othersNeed.add(r);
    const baseNow = baseOwnedPaths(new Set(list));
    const replaceable = new Set();
    for (const r of list) {
      let st = null; try { st = fs.lstatSync(path.join(PREFIX, r)); } catch {}
      if (st && (st.isFile() || st.isSymbolicLink()) && (orphans.has(r) || (oldFiles.has(r) && !othersNeed.has(r) && !baseNow.has(r))))
        replaceable.add(r);
      (st && !replaceable.has(r) ? rec.shared : rec.files).push(r);
    }
    // 备份计划写进记录：恢复时据此分辨「备份前被杀」（同路径旧文件还在，看着像搬完了）和真搬完（复核 R2-P1-2/R2-P2-1）
    rec.backup = [...replaceable];
    // 写 installing 之前先把旧记录另存：进程一死，内存里的 old 就丢了，启动恢复要靠这份退回安装前（组件安装报告 §2）
    const prevFile = compRecFile(id) + ".prev";
    if (old) {
      try {
        const rawOld = fs.readFileSync(compRecFile(id));
        writeAtomic(prevFile, rawOld);
      } catch {}
    } else try { fs.rmSync(prevFile, { force: true }); } catch {}   // 上次失败留下的 .prev 别跟着新装走（复核 P2-15）
    // 记录写不进去就不能往下搬：文件搬进 $PREFIX 却没有清单，以后既卸不干净也认领不了（195-Z.10）
    if (!compWriteRecord(id, rec)) throw new Error(tz("安装记录写不进去（存储满了或没有权限），这次安装没有继续"));
    const backed = [], moved = [];
    try {
      for (const r of replaceable) {
        const to = path.join(bak, r);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(path.join(PREFIX, r), to);
        backed.push(r);
        await breathe();                                     // 备份也是同步搬文件：按时间让出，别占死事件循环（复核 P2-13）
        if ((backed.length & 255) === 0) beat(backed.length, "backup");   // 心跳不断档、单独阶段：看门狗分得清「在备份」和「卡在 switch」（复核 P2-13）
      }
      const { skipped } = await compMoveIn(path.join(tree, "usr"), "", moved, [], orphans, beat);
      if (job) job.done = Math.max(job.done || 0, moved.length);   // 搬完把进度走满（beat 每 256 一拍，末尾这一截补上；只前进，复核 R2-P3-2）
      // 搬完立即把 moved 落盘：恢复据此分辨「备份前被杀」（同路径旧文件还在，看着像搬完了）和真搬完（复核 R2-P1-2）
      rec.moved = true;
      if (!compWriteRecord(id, rec)) log(`[comp] ${id}：搬完的 moved 标记没写成，恢复会保守处理`);
      if (skipped.length) log(`[comp] ${id}：${skipped.length} 个文件已经在了（工具包或别的组件放的），保留原样`);
    } catch (e) {
      // 回滚：备份原样放回、撤掉这次新放进去的文件、记录退回旧版。回滚同样分批 + 心跳：被杀在回滚半路是复核 P0-2 的输入
      let restored = true;
      const backAgain = backed.reverse();
      for (let i = 0; i < backAgain.length; i++) {
        const r = backAgain[i];
        try { fs.mkdirSync(path.dirname(path.join(PREFIX, r)), { recursive: true }); fs.renameSync(path.join(bak, r), path.join(PREFIX, r)); } catch { restored = false; }
        await breathe();
        if ((i & 255) === 0) beat(i + 1, "switch");
      }
      for (let i = 0; i < moved.length; i++) {
        if (!replaceable.has(moved[i])) { try { fs.unlinkSync(path.join(PREFIX, moved[i])); } catch {} }
        await breathe();
        if ((i & 255) === 0) beat(i + 1, "switch");
      }
      // 还有没放回去的备份就先留着，别把旧版文件最后一份也删了
      if (restored) {
        await rmTreeBatched(bak, (n) => beat(n, "switch"));   // 备份只剩空目录，删起来便宜；分批让出（复核 R2-P2-4）
        try { fs.rmSync(prevFile, { force: true }); } catch {}
        if (old) {
          if (!compWriteRecord(id, old)) log(`[comp] ${id}：回滚后旧记录没写回去，界面会显示装到一半`);
        } else {
          // 首次安装回滚干净后清掉 installing 记录，避免界面把未装上的组件报成 damaged
          try { fs.rmSync(compRecFile(id), { force: true }); } catch {}
        }
      } else {
        // 回滚失败：别再写回 ok 假装旧版完好——留 installing + 备份 + .prev，让启动恢复（compRecover）或
        // 下次安装接手（复核 §3：界面按 damaged 显示，可重装可卸载，比「显示 ok 其实缺文件」诚实）
        log(`[comp] ${id}：回滚时有备份没放回去，记录留在 installing，下次启动会再恢复`);
      }
      throw e;
    }
    await rmTreeBatched(bak, (n) => beat(n, "switch"));   // 提交点删整份旧版备份：分批让出（复核 R2-P2-4）
    try { fs.rmSync(prevFile, { force: true }); } catch {}
    // 新版全部就位（提交点）：这时才删旧版里新版不要的文件，别的组件也要用的转记到它们名下，旧技能清掉。
    // 删旧文件同样分批 + 心跳：旧版独有文件也能有几千个（复核 P2-13）
    if (old) await compRemoveFiles(id, old, new Set(list), (n) => beat(n, "switch"));
    // 搬完再查（顺序不定，搬的时候目标可能还没就位）：目标仍然断掉的文档软链不留下（196-真机.3）
    compDropDanglingDocs(rec);
    // 提交点把 committed 和最终清单一起落盘：之后被杀，启动恢复按它补 ok，不会再把这批已装好的文件当「没搬完」删掉（复核 P0-1）。
    // 写不进不抛（旧版记录已删，抛了回滚反而是坏状态）：收尾那步还会再写一次 ok，真写不进用户会看到明确报错
    rec.committed = true;
    if (!compWriteRecord(id, rec)) log(`[comp] ${id}：提交点记录没写成（存储满了或没有权限），先继续收尾`);
    return rec;
  } finally { try { fs.rmSync(mark, { force: true }); } catch {} }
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

function compRemovalRecord(id) {
  let st;
  try { st = fs.lstatSync(compRecFile(id)); }
  catch (e) { if (e.code === "ENOENT") return { exists: false, rec: null }; throw e; }
  // 坏记录只能清自己的元数据；不能凭 id 猜文件，也不能跟着记录软链去信任另一份清单。
  const rec = st.isFile() && !st.isSymbolicLink() ? compRecord(id) : null;
  const safeRel = (r) => typeof r === "string" && r.length > 0 && !r.includes("\0") && !r.includes("\\") &&
    !path.isAbsolute(r) && r.split("/").every((p) => p && p !== "." && p !== "..");
  const valid = rec && typeof rec === "object" && !Array.isArray(rec) && rec.id === id &&
    Array.isArray(rec.files) && rec.files.every(safeRel) && (!rec.skill || !!skillDst(rec.skill));
  return { exists: true, rec: valid ? rec : null };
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

// ── gh 登录卡：设备码流程（显示一次性码 → 用户在浏览器里授权 → gh 自己轮询到完成）──
// 令牌只由 gh 自己存（~/.config/gh/hosts.yml）：网关不读那个文件、不转发、不记 gh 的输出，
// 对外只给账号名与状态。登录成功后跑 gh auth setup-git，git 走 https 推送就能用
const GH = { job: null };
// cccodroid：gh 组件装在 $PREFIX/bin；开发端没有组件这一层，用终端 PATH 里的 gh（devbin/gh）
function ghBin() {
  if (PREFIX) return path.join(PREFIX, "bin", "gh");
  for (const d of String(termEnv().PATH || "").split(":")) if (d && fs.existsSync(path.join(d, "gh"))) return path.join(d, "gh");
  return "";
}
// targetSdk ≥ 29 经 /system/bin/linker64 启动 Go 编的 gh 时，os.Executable() 直发裸 SYS_readlinkat(/proc/self/exe)
// 读到加载器路径，gh auth setup-git 会在未设 GH_PATH 时把 !/system/bin/linker64 auth git-credential 写进 .gitconfig 且退出码仍为 0。
// 统一注入官方 GH_PATH，并在 setup-git 后用 git credential fill 实测端到端可用性（不读不记输出里的凭据内容）。
function resolveGhPath(base = {}, bin = "") {
  if (bin) return bin;
  if (base.GH_PATH) return String(base.GH_PATH);
  const pfx = base.CCAPP_PREFIX || base.PREFIX || "";
  if (pfx) return path.join(pfx, "bin", "gh");
  if (base.CCAPP_RUNTIME) return path.join(base.CCAPP_RUNTIME, "usr", "bin", "gh");
  return ghBin();
}
export function ghEnv(base = termEnv(), bin = "") {
  const env = { ...base };
  const gp = resolveGhPath(env, bin);
  if (gp) env.GH_PATH = gp;
  return env;
}
const POISONED_GH_HELPER_RE = /!\s*["']?(?:\/system\/bin\/linker(?:64)?|[^\r\n"']*\/(?:libldlinux\.so|ld-linux-[^\s/"']+))(?=["'\s])\s*["']?\s+auth\s+git-credential\b/;
export function hasPoisonedGhGitConfig(home = CFG.home, xdg = "") {
  const xdgDir = xdg || (home === CFG.home ? process.env.XDG_CONFIG_HOME || "" : "");
  const files = [
    path.join(home, ".gitconfig"),
    path.join(xdgDir || path.join(home, ".config"), "git", "config"),
  ];
  for (const f of files) {
    const txt = readSmall(f, 256 * 1024);
    if (txt && POISONED_GH_HELPER_RE.test(txt)) return true;
  }
  return false;
}
export function ghVerifyGitCred({ env, bin = "", home, host = "github.com", timeout = 10000 } = {}) {
  const base = env || termEnv();
  const resolvedHome = home || base.HOME || CFG.home;
  if (hasPoisonedGhGitConfig(resolvedHome, base.XDG_CONFIG_HOME)) {
    return Promise.resolve({ ok: false, reason: "poisoned-loader-helper" });
  }
  const runEnv = {
    ...ghEnv(base, bin),
    HOME: resolvedHome,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GCM_INTERACTIVE: "never",
    LC_ALL: "C.UTF-8",
  };
  let cwd;
  try { if (fs.statSync(resolvedHome).isDirectory()) cwd = resolvedHome; } catch {}
  return new Promise((resolve) => {
    let timedOut = false, spawnErr = null, over = false, len = 0;
    const chunks = [];
    const child = spawn("git", ["-c", "credential.interactive=never", "credential", "fill"],
      { cwd, env: runEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeout);
    timer.unref?.();
    child.stdout.on("data", (d) => {
      len += d.length;
      if (len > 16384) { over = true; killGroup(); } else chunks.push(d);
    });
    child.stderr.on("data", () => {});
    child.on("error", (e) => { spawnErr = e; });
    child.on("close", (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks).toString("utf8");
      chunks.length = 0;
      if (timedOut) return resolve({ ok: false, reason: "credential-fill-timeout" });
      if (spawnErr) return resolve({ ok: false, reason: `git-${spawnErr.code || "error"}` });
      if (over || code !== 0) return resolve({ ok: false, reason: `credential-fill-exit-${code ?? 1}` });
      const ok = /^username=\S+/m.test(out) && /^password=\S+/m.test(out);
      resolve(ok ? { ok: true } : { ok: false, reason: "credential-fill-empty" });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(`protocol=https\nhost=${host}\n\n`);
  });
}
export async function ghSetupGit({ env, bin = "", home, timeout = 20000, verifyTimeout = 10000 } = {}) {
  const resolvedBin = bin || ghBin();
  if (!resolvedBin || !fs.existsSync(resolvedBin)) return { ok: false, reason: "gh-missing" };
  const base = env || termEnv();
  const resolvedHome = home || base.HOME || CFG.home;
  const execEnv = { ...ghEnv(base, resolvedBin), HOME: resolvedHome };
  const s = await new Promise((resolve) => execFile(resolvedBin, ["auth", "setup-git", "-h", "github.com"],
    { env: execEnv, timeout },
    (e, out, err) => resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: String(out || ""), err: String(err || "") })));
  if (s.code !== 0) return { ok: false, reason: `setup-git-exit-${s.code}` };
  return ghVerifyGitCred({ env: execEnv, bin: resolvedBin, home: resolvedHome, timeout: verifyTimeout });
}
let ghHealFlight = null;
export async function ghHealGitCred({ loggedIn = null, env, bin = "", home } = {}) {
  const base = env || termEnv();
  const resolvedHome = home || base.HOME || CFG.home;
  if (!hasPoisonedGhGitConfig(resolvedHome, base.XDG_CONFIG_HOME)) return null;
  const resolvedBin = bin || ghBin();
  if (!resolvedBin || !fs.existsSync(resolvedBin)) return null;
  if (ghHealFlight) return ghHealFlight;
  ghHealFlight = (async () => {
    try {
      let canHeal = loggedIn;
      if (canHeal === null) {
        const execEnv = { ...ghEnv(base, resolvedBin), HOME: resolvedHome };
        const r = await new Promise((resolve) => execFile(resolvedBin, ["auth", "status", "--json", "hosts", "-h", "github.com"],
          { env: execEnv, timeout: 20000 },
          (e, out, err) => resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: String(out || ""), err: String(err || "") })));
        try { canHeal = (JSON.parse(r.out).hosts["github.com"] || []).some((a) => a.active && a.state === "success"); }
        catch { canHeal = false; }
      }
      if (!canHeal) return { ok: false, reason: "not-logged-in" };
      const res = await ghSetupGit({ env: base, bin: resolvedBin, home: resolvedHome });
      log(`[gh] 自动修复加载器写坏的 git 凭据助手：${res.ok ? "成功" : res.reason}`);
      return res;
    } finally { ghHealFlight = null; }
  })();
  return ghHealFlight;
}
const GH_USER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
function ghExec(args, timeout = 20000) {
  const bin = ghBin();
  return new Promise((resolve) => execFile(bin, args, { env: ghEnv(termEnv(), bin), timeout },
    (e, out, err) => resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: String(out || ""), err: String(err || "") })));
}
function ghKill(job) {
  if (!job.child) return;
  try { process.kill(-job.child.pid, "SIGKILL"); } catch { try { job.child.kill("SIGKILL"); } catch {} }
}
async function ghStatus() {
  const bin = ghBin();
  if (!bin || !fs.existsSync(bin)) return { installed: false };
  // 没登录时也是退出码 0、输出 {"hosts":{}}；令牌失效的账号 state 不是 success
  const r = await ghExec(["auth", "status", "--json", "hosts", "-h", "github.com"]);
  let accounts = [];
  try { accounts = (JSON.parse(r.out).hosts["github.com"] || []).map((a) => ({ login: String(a.login || ""), active: !!a.active, ok: a.state === "success" })); } catch {}
  if (accounts.some((a) => a.active && a.ok) && hasPoisonedGhGitConfig()) {
    await ghHealGitCred({ loggedIn: true, bin }).catch(() => {});
  }
  const j = GH.job;
  return { installed: true, accounts, job: j ? { state: j.state, code: j.code, url: j.url, error: j.error, git: j.git } : null };
}
export function parseGhDeviceOutput(raw) {
  const clean = String(raw || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  // 兼容 gh 两种输出格式：
  // 1) 无剪贴板或复制失败：First copy your one-time code: ABCD-1234
  // 2) 剪贴板复制成功（如 app/pre/termux-clipboard-set 或桌面 pbcopy/xclip/wl-copy）：
  //    ✓ One-time code (ABCD-1234) copied to clipboard
  const m = clean.match(/one-time code(?::\s*|\s*\()([A-Z0-9]{4}-[A-Z0-9]{4})\)?/i);
  const u = clean.match(/https:\/\/github\.com\/login\/device\b/);
  return { code: m ? m[1].toUpperCase() : "", url: u ? u[0] : "" };
}
export function ghLoginEnv(base = termEnv(), bin = "") {
  const env = { ...ghEnv(base, bin), NO_COLOR: "1" };
  // 扩展页 gh 登录卡自带一次性码展示与「复制并打开浏览器」按钮；
  // 剥离 PATH 中的 app/pre（含 termux-clipboard-set / xdg-open），避免 gh auth login --web
  // 暗中调用 termux-clipboard-set 弹出「允许写入剪贴板？」确认框阻塞申请流程。
  const skip = new Set();
  if (env.CCAPP_BIN) skip.add(path.resolve(env.CCAPP_BIN, "..", "pre"));
  if (env.CCAPP_RUNTIME) skip.add(path.resolve(env.CCAPP_RUNTIME, "app", "pre"));
  if (skip.size && env.PATH) {
    env.PATH = env.PATH.split(":").filter((d) => d && !skip.has(path.resolve(d))).join(":");
  }
  return env;
}
function ghLogin() {
  const bin = ghBin();
  if (!bin || !fs.existsSync(bin)) return { ok: false, message: tz("gh 没装") };
  if (GH.job && ["starting", "waiting"].includes(GH.job.state)) return { ok: true };
  // 没有终端时 gh 不等回车、不开浏览器，只把一次性码和网址打到 stderr；-s workflow 让推 .github/workflows 也行
  const child = spawn(bin, ["auth", "login", "--web", "-h", "github.com", "-p", "https", "-s", "workflow"],
    { env: ghLoginEnv(termEnv(), bin), stdio: ["ignore", "pipe", "pipe"], detached: true });
  const job = (GH.job = { state: "starting", code: "", url: "", error: "", git: null, child });
  let buf = "";
  const onData = (d) => {
    buf = (buf + d).slice(-4000);
    const parsed = parseGhDeviceOutput(buf);
    if (parsed.code && !job.code) { job.code = parsed.code; job.state = "waiting"; }
    if (parsed.url) job.url = parsed.url;
  };
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");   // 按流解码：多字节字符跨块不会被拆坏
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  // 设备码 15 分钟过期，过了还没授权就收掉
  const timer = setTimeout(() => { if (job.child) { job.state = "error"; job.error = "timeout"; ghKill(job); } }, 16 * 60000);
  timer.unref?.();
  child.on("error", (e) => { clearTimeout(timer); job.child = null; job.state = "error"; job.error = e.message; });
  child.on("exit", async (code) => {
    clearTimeout(timer);
    job.child = null;
    if (job.state === "cancelled" || job.error === "timeout") return;
    if (code !== 0) {
      // 只取最后一行报错给界面（剪贴板那两行提示是 gh 自己复制失败，不算错）
      const last = buf.split("\n").map((l) => l.trim()).filter((l) => l && !/clipboard|xsel|one-time code|Open this URL/i.test(l)).pop();
      job.state = "error"; job.error = (last || tz("gh 退出码 {code}", { code })).slice(0, 300);
      return;
    }
    const g = await ghSetupGit({ bin });
    job.git = g.ok;
    job.state = "done";
    log(`[gh] 登录完成${job.git ? "，已配好 git 凭据" : `，setup-git 未就绪（${g.reason}）`}`);
  });
  return { ok: true };
}
async function handleGh(req, res, p) {
  if (req.method === "GET" && p === "/api/gh/auth") return sendJson(res, 200, await ghStatus());
  if (req.method !== "POST") return sendJson(res, 405, { error: "method" });
  const body = await readJsonObj(req, res);
  if (!body) return;
  if (p === "/api/gh/login") return sendJson(res, 200, ghLogin());
  if (p === "/api/gh/cancel") {
    const j = GH.job;
    if (j && j.child) { j.state = "cancelled"; ghKill(j); }
    GH.job = null;
    return sendJson(res, 200, { ok: true });
  }
  const user = String(body.user || "");
  if (!GH_USER.test(user)) return sendJson(res, 400, { ok: false, message: "bad user" });
  const args = { "/api/gh/logout": ["auth", "logout", "-h", "github.com", "-u", user], "/api/gh/switch": ["auth", "switch", "-h", "github.com", "-u", user] }[p];
  if (!args) return sendJson(res, 404, { error: "not found" });
  if (GH.job && GH.job.state !== "starting" && GH.job.state !== "waiting") GH.job = null;
  const r = await ghExec(args);
  if (p === "/api/gh/switch" && r.code === 0 && hasPoisonedGhGitConfig()) {
    await ghHealGitCred({ loggedIn: true }).catch(() => {});
  }
  return sendJson(res, 200, r.code === 0 ? { ok: true } : { ok: false, message: (r.err.trim().split("\n").pop() || "").slice(0, 300) });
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
