import { assertHarnessDriver, CAPABILITY_TRAITS } from "./harness-contract.mjs";

// 注册与选择彼此独立。每次执行都显式指定驱动，没有进程级“当前引擎”。
export class HarnessRegistry {
  #drivers = new Map();
  #traits = new Map();
  #active = new Map();
  #leases = new WeakSet();
  #disposed = false;

  constructor(drivers = []) {
    for (const driver of drivers) this.register(driver);
  }
  register(driver) {
    if (this.#disposed) throw new Error("registry disposed");
    assertHarnessDriver(driver);
    const { id, traits } = driver;
    if (this.#drivers.has(id)) throw new Error("duplicate harness " + id);
    const enabled = CAPABILITY_TRAITS.filter((k) => {
      if (!Object.hasOwn(traits, k)) return false;
      const value = traits[k];
      return value === true || (typeof value === "object" && Object.hasOwn(value, "supported") && value.supported === true);
    });
    this.#drivers.set(id, driver);
    this.#traits.set(id, new Set(enabled));
    return driver;
  }
  ids() { return [...this.#drivers.keys()]; }
  get(id) { return this.#drivers.get(id); }
  has(id) { return this.#drivers.has(id); }
  require(id) {
    const driver = this.get(id);
    if (!driver || driver.id !== id) throw new Error("unregistered harness " + id);
    return driver;
  }
  supports(id, trait) {
    return this.get(id)?.id === id && this.#traits.get(id)?.has(trait) === true;
  }
  get activeCount() { return this.#active.size; }

  // 共用 registry 的多个内核也不能并发占有同一 runId 或重复借出同一租约。
  // 常驻进程可复用，单轮 lease 必须是单独的对象。
  reserve(plan) {
    const { runId, harnessId, requiredTraits, visibility } = plan;
    const driver = this.require(harnessId);
    const required = visibility === "private" ? [...requiredTraits, "readOnlyReview"] : requiredTraits;
    for (const trait of required) {
      if (!this.supports(harnessId, trait)) throw new Error("unsupported trait " + trait);
    }
    if (this.#active.has(runId)) throw new Error("duplicate active run");
    const token = Symbol();
    this.#active.set(runId, token);
    let acquired = null;
    const current = () => this.#active.get(runId) === token;
    return {
      driver, current,
      claim: (lease) => {
        if (!current() || acquired || !lease || typeof lease !== "object" || this.#leases.has(lease)) {
          throw new Error("invalid or occupied lease");
        }
        this.#leases.add(lease);
        acquired = lease;
      },
      // acquire 在取消宽限期后才返回时仍需独占回收。不能误杀其他活动 grant 的租约。
      discardLate: async (lease, discard) => {
        if (!lease || typeof lease !== "object" || this.#leases.has(lease)) return;
        this.#leases.add(lease);
        try { await discard(lease); }
        finally { this.#leases.delete(lease); }
      },
      finish: () => {
        if (!current()) return false;
        if (acquired) this.#leases.delete(acquired);
        return this.#active.delete(runId);
      },
    };
  }

  async dispose(reason = "shutdown") {
    if (this.#active.size) throw new Error("active harness leases");
    this.#disposed = true;
    const drivers = [...this.#drivers.values()];
    this.#drivers.clear();
    this.#traits.clear();
    const results = await Promise.allSettled(drivers.map(async (driver) => driver.dispose(reason)));
    const errors = results.filter((r) => r.status === "rejected").map((r) => r.reason);
    if (errors.length) throw new AggregateError(errors, "harness disposal failed");
  }
}

export const createHarnessRegistry = (drivers) => new HarnessRegistry(drivers);
export const defaultRegistry = createHarnessRegistry();
