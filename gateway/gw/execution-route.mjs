import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { log } from "./config.mjs";
import { KEY_FILE, PROVIDER, keyOf } from "./providers.mjs";
import { modelScope, modelScopeKey } from "./model-cache.mjs";

function freezeTree(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeTree(child);
  }
  return value;
}

// 仅清由本模块写出的、所属网关已退出的文件。PID 复用或权限不足时宁可保留。
let swept = false;
function sweepOrphans(dir) {
  if (swept) return;
  try {
    for (const name of fs.readdirSync(dir)) {
      const match = /^ccapp-key-lease-([1-9]\d*)-[a-f0-9]{32}$/.exec(name);
      if (!match) continue;
      try { process.kill(Number(match[1]), 0); }
      catch (e) {
        if (e.code === "ESRCH") {
          try { fs.unlinkSync(path.join(dir, name)); } catch { /* 可能已被回收 */ }
        }
      }
    }
    swept = true;
  } catch { /* 当前租约仍可独立创建文件，稍后重试回收 */ }
}

/** 在第一个 await 前捕获。计划、持久化和日志仅用 scope。
 * 同一厂商的并发轮次也各有独立的 apiKeyHelper，不能随全局设置改写旧轮次的认证。
 * 除了已选线路，原始配置中的其他线路、作用域密钥及凭据来源都不交给执行方。 */
export function captureExecutionRoute(p, { harnessId = p.harnessId || "claude-code", model = p.model ?? p.defaultModel ?? "" } = {}) {
  const scope = modelScope({ ...p, harnessId }, model);
  const snapshot = { ...p, ...scope };
  for (const name of ["apiKey", "apiKeys", "apiKeyEnv", "endpoints"]) delete snapshot[name];
  const provider = freezeTree(structuredClone(snapshot));
  const credential = p.login || p.endpointLost ? null : keyOf(p);
  const credentialEnv = !p.custom && /^[A-Z][A-Z0-9_]{0,63}$/.test(p.apiKeyEnv || "") ? p.apiKeyEnv : null;
  return createLease(provider, scope, credential, credentialEnv, p.id === PROVIDER.id);
}

function createLease(provider, scope, secret, credentialEnv, isDefault) {
  let file = null, closed = false;
  const read = () => {
    if (closed) throw new Error("execution route closed");
    return secret;
  };
  const release = () => {
    closed = true;
    secret = null;
    if (file) {
      try { fs.unlinkSync(file); }
      catch (e) { if (e.code !== "ENOENT") log("[route] helper cleanup: " + e.code); }
      file = null;
    }
  };
  const helperFile = () => {
    if (!read()) return "";
    if (file) return file;
    const dir = path.dirname(KEY_FILE);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    sweepOrphans(dir);
    const target = KEY_FILE + "-lease-" + process.pid + "-" + randomBytes(16).toString("hex");
    const fd = fs.openSync(target, "wx", 0o600);
    file = target;
    try { fs.writeFileSync(fd, secret); }
    catch (e) { release(); throw e; }
    finally { fs.closeSync(fd); }
    return file;
  };
  // 队列复用空闲进程时，即使 provider id 没变，线路或认证变了也必须另起进程。
  const matches = (next) => !closed && !next.endpointLost &&
    modelScopeKey(scope) === modelScopeKey(next, scope.model) &&
    next.baseUrl === provider.baseUrl && next.authStyle === provider.authStyle &&
    !!next.login === !!provider.login && (next.login ? null : keyOf(next)) === secret;
  // 不可枚举字段不随对象展开、JSON 或常规 inspect 暴露，密钥只存在于闭包。
  return Object.freeze(Object.defineProperties({ scope }, {
    provider: { value: provider },
    isDefault: { value: isDefault },
    // 旁路可比主轮活得久，认证来自同一快照，临时文件与释放时机独立。
    fork: { value: () => createLease(provider, scope, read(), credentialEnv, isDefault) },
    credentialEnv: { value: credentialEnv },
    keyOf: { value: read },
    helperFile: { value: helperFile },
    matches: { value: matches },
    release: { value: release },
  }));
}
