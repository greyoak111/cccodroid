// 只定义数据与行为契约。驱动的命令、凭据、进程和连接均由驱动私有持有。
export const HARNESS_PRIMITIVES = Object.freeze([
  "probe", "prepare", "acquire", "openSession", "events", "startTurn",
  "answerPermission", "setPermissionMode", "cancelTurn", "drain", "release", "dispose",
]);
export const CAPABILITY_TRAITS = Object.freeze([
  "resumableSession", "residentPool", "liveInput", "nativeHistory", "nativeRollback",
  "historyFork", "protocolBridge", "toolPermissions", "backgroundTasks", "subagents",
  "workflowParent", "readOnlyReview", "modelDiscovery", "usageReceipts",
]);
export const CLAUDE_HARNESS = "claude-code";
export const LOCAL_HARNESS = "local";
export const CLAUDE_TRAITS = Object.freeze({
  resumableSession: true, liveInput: true, nativeHistory: true, nativeRollback: true,
  historyFork: true, protocolBridge: true, toolPermissions: true, backgroundTasks: true,
  subagents: true, modelDiscovery: true, usageReceipts: true,
});

export function assertHarnessId(id) {
  if (typeof id !== "string" || !/^[a-z][a-z0-9._-]{0,63}$/.test(id)) throw new TypeError("invalid harnessId");
  return id;
}

export function assertHarnessDriver(driver) {
  assertHarnessId(driver?.id);
  for (const name of HARNESS_PRIMITIVES) {
    if (typeof driver[name] !== "function") throw new TypeError(driver.id + " missing primitive " + name);
  }
  const traits = driver.traits;
  if (!traits || typeof traits !== "object" || Array.isArray(traits)) throw new TypeError("missing traits");
  // 结构声明可附元数据和驱动方法，只有自有的布尔 supported 才是能力标志。
  // 读取数据描述符，注册时不执行访问器。未声明 supported 的对象视作未开启。
  for (const [name, field] of Object.entries(Object.getOwnPropertyDescriptors(traits))) {
    const value = field.value;
    if (!CAPABILITY_TRAITS.includes(name) || !field.enumerable) throw new TypeError("invalid trait " + name);
    if (typeof value === "boolean") continue;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("invalid trait " + name);
    const flag = Object.getOwnPropertyDescriptor(value, "supported");
    if (flag && typeof flag.value !== "boolean") throw new TypeError("invalid trait " + name);
  }
  return driver;
}

// 不冻结调用方持有的对象，也不把运行中的 socket、run、可变配置传给第二个驱动。
function snapshot(value, depth = 0) {
  if (value == null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return value;
  if (depth > 24 || typeof value !== "object") throw new TypeError("invalid execution plan data");
  if (Array.isArray(value)) return Object.freeze(value.map((item) => snapshot(item, depth + 1)));
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new TypeError("invalid execution plan object");
  // 隐藏的配置或访问器不能在复制时静默消失，让一条有钉选的请求落入默认路由。
  for (const d of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if (!d.enumerable || !Object.hasOwn(d, "value")) throw new TypeError("invalid execution plan descriptor");
  }
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, v]) => [key, snapshot(v, depth + 1)])));
}

export function createExecutionPlan(input) {
  const { runId, harnessId, binding = null, turn, visibility = "public", requiredTraits = [] } = input || {};
  assertHarnessId(harnessId);
  if (typeof runId !== "string" || !runId || runId.length > 200 || /[\0-\x1f]/.test(runId)) throw new TypeError("invalid runId");
  if (visibility !== "public" && visibility !== "private") throw new TypeError("invalid visibility");
  if (!turn || typeof turn !== "object" || Array.isArray(turn)) throw new TypeError("missing turn");
  if (binding !== null && (!binding || binding.harnessId !== harnessId)) throw new TypeError("binding harness mismatch");
  if (!Array.isArray(requiredTraits) || requiredTraits.some((trait) => !CAPABILITY_TRAITS.includes(trait))) {
    throw new TypeError("invalid requiredTraits");
  }
  return snapshot({ ...input, binding, visibility, requiredTraits: [...new Set(requiredTraits)] });
}
