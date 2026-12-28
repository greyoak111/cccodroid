// 会话号是工作台地址，原生引用只交给对应的驱动。这里不读写历史、不维护另一个会话列表。
// Claude 旧记录无需登记；未登记时使用调用者指定的项目，不替业务层在多个副本中挑一个。
import { SID_RE } from "./config.mjs";
import { assertHarnessId, CLAUDE_HARNESS, CLAUDE_TRAITS } from "./harness-contract.mjs";
import { defaultRegistry } from "./harness-registry.mjs";

function checkAddress(sid, project) {
  if (typeof sid !== "string" || !SID_RE.test(sid)) throw new TypeError("invalid publicSessionId");
  if (typeof project !== "string" || project.length > 220 || project === "." || project === ".." || /[/\\\0]/.test(project)) {
    throw new TypeError("invalid projectKey");
  }
}

function claudeBinding(publicSessionId, projectKey) {
  return Object.freeze({ publicSessionId, projectKey, harnessId: CLAUDE_HARNESS, nativeSessionRef: publicSessionId, generation: 0 });
}

export class SessionCatalog {
  #registry;
  #sessions = new Map();
  #revision = 0;
  #active = new Set();
  // 车道已串行化同 SID 的公开运行。租约结束前不能把后续帧映射给新代次。
  pin(binding) {
    const { publicSessionId: sid, projectKey } = binding;
    const current = this.resolve(sid, projectKey);
    if (current.harnessId !== binding.harnessId || current.generation !== binding.generation ||
        current.nativeSessionRef !== binding.nativeSessionRef || this.#active.has(sid)) throw new Error("session busy");
    this.#active.add(sid);
    let done = false;
    return () => {
      if (!done) this.#active.delete(sid);
      done = true;
    };
  }
  constructor({ registry = defaultRegistry } = {}) { this.#registry = registry; }
  get revision() { return this.#revision; }
  // 枚举磁盘时只排除已明确绑定到其他驱动的地址。旧版文件名保留各自原有校验。
  isForeign(sid) {
    const copies = this.#sessions.get(sid);
    return !!copies && copies.values().next().value.harnessId !== CLAUDE_HARNESS;
  }

  // 恢复凭据只证明公开归属与最低代次，绝不从运行日志构造原生句柄。
  holdRecovered({ publicSessionId, projectKey = "", harnessId, generation = 1 }) {
    checkAddress(publicSessionId, projectKey);
    assertHarnessId(harnessId);
    if (harnessId === CLAUDE_HARNESS) throw new TypeError("expected foreign harness");
    if (!Number.isSafeInteger(generation) || generation < 1) throw new TypeError("invalid generation");
    const copies = this.#sessions.get(publicSessionId) || new Map();
    if (copies.size && copies.values().next().value.harnessId !== harnessId) throw new Error("session harness conflict");
    const old = copies.get(projectKey);
    if (old && old.generation >= generation) return;
    if (this.#active.has(publicSessionId)) throw new Error("session busy");
    copies.set(projectKey, Object.freeze({ publicSessionId, projectKey, harnessId, generation, pending: true }));
    this.#sessions.set(publicSessionId, copies);
    this.#revision++;
  }

  bind({ publicSessionId, harnessId, nativeSessionRef, projectKey = "", generation = 1 }) {
    checkAddress(publicSessionId, projectKey);
    assertHarnessId(harnessId);
    if (typeof nativeSessionRef !== "string" || !nativeSessionRef || nativeSessionRef.length > 2048 || /[\0-\x1f]/.test(nativeSessionRef)) {
      throw new TypeError("invalid nativeSessionRef");
    }
    if (harnessId === CLAUDE_HARNESS && nativeSessionRef !== publicSessionId) throw new Error("invalid Claude reference");
    if (!Number.isSafeInteger(generation) || generation < 1) throw new TypeError("invalid generation");
    const copies = this.#sessions.get(publicSessionId) || new Map();
    if (copies.size && copies.values().next().value.harnessId !== harnessId) throw new Error("session harness conflict");
    const old = copies.get(projectKey);
    if (old && (generation < old.generation || (!old.pending && generation === old.generation))) {
      if (generation === old.generation && nativeSessionRef === old.nativeSessionRef) return old;
      throw new Error("stale session generation");
    }
    if (this.#active.has(publicSessionId)) throw new Error("session busy");
    const binding = Object.freeze({ publicSessionId, harnessId, nativeSessionRef, projectKey, generation });
    // 先保留归属，再由 resolve 检查是否可用。驱动暂未注册时绝不能把同号历史交给 Claude。
    copies.set(projectKey, binding);
    this.#sessions.set(publicSessionId, copies);
    this.#revision++;
    return binding;
  }

  resolve(publicSessionId, projectKey = "") {
    checkAddress(publicSessionId, projectKey);
    const copies = this.#sessions.get(publicSessionId);
    if (!copies) return claudeBinding(publicSessionId, projectKey);
    if (!projectKey && copies.size > 1) throw new Error("ambiguous_session");
    const first = copies.values().next().value;
    const binding = projectKey ? copies.get(projectKey) : first;
    if (first.harnessId === CLAUDE_HARNESS) return binding ?? claudeBinding(publicSessionId, projectKey);
    if (!binding) throw new Error("session_project_mismatch");
    if (binding.pending) throw new Error("unbound_harness");
    this.#registry.require(binding.harnessId);
    return binding;
  }

  // 仅接受驱动显式提供的操作。布尔 trait 只声明能力，不能隐式借用 Claude 的实现。
  // op 和 trait 由服务端调用点指定，不能取自请求。异步返回后复核代次，错误不带出原生细节。
  async invoke(sid, projectKey, trait, op, input) {
    if (!this.isForeign(sid) || !this.supports(sid, trait, projectKey)) return null;
    try {
      const binding = this.resolve(sid, projectKey);
      const capability = this.#registry.require(binding.harnessId).traits[trait];
      if (!Object.hasOwn(capability, op) || typeof capability[op] !== "function") return null;
      const result = await capability[op](binding, input);
      if (this.resolve(sid, projectKey) !== binding || !result || typeof result !== "object") return null;
      // 适配器必须返回公共投影，不能把原生句柄或内部信封传给 REST。
      const encoded = JSON.stringify(result, (key, value) => {
        if (key === "nativeSessionRef" || (binding.nativeSessionRef !== sid && value === binding.nativeSessionRef))
          throw new Error("private session reference");
        return value;
      });
      return JSON.parse(encoded);
    } catch { return null; }
  }

  supports(publicSessionId, trait, projectKey = "") {
    let binding;
    try { binding = this.resolve(publicSessionId, projectKey); }
    catch { return false; }
    const id = binding.harnessId;
    if (id === CLAUDE_HARNESS && !this.#registry.has(id)) return Object.hasOwn(CLAUDE_TRAITS, trait) && CLAUDE_TRAITS[trait] === true;
    return this.#registry.supports(id, trait);
  }
  isClaude(publicSessionId, projectKey = "") {
    try { return this.resolve(publicSessionId, projectKey).harnessId === CLAUDE_HARNESS; }
    catch { return false; }
  }
}

export const createSessionCatalog = (options) => new SessionCatalog(options);
export const defaultCatalog = createSessionCatalog();

// 即便其他驱动也实现 nativeHistory，Claude 专用 JSONL、CLI 与模型钉选仍不能处理它的会话。
export function canUseClaudeSession(sid, trait = "nativeHistory", projectKey = "") {
  return defaultCatalog.isClaude(sid, projectKey) && defaultCatalog.supports(sid, trait, projectKey);
}
