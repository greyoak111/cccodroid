// 唯一逆向接缝。高层模块在同步装配时各登记一次，入口在恢复前封口。
// 未装配的独立测试只能调用不涉及该端口的路径。
const slots = Object.create(null);
const names = ["isRuntimeBusy", "readPublicFrame", "dispatchReserved", "retireIdle",
  "guardScheduledStart", "recoverScheduledHandoffs", "settleScheduledRun", "onSessionRemoved"];
export function bindRuntimePorts(bindings) {
  for (const [name, fn] of Object.entries(bindings)) {
    if (Object.isFrozen(slots) || !names.includes(name) || typeof fn !== "function" || slots[name])
      throw new TypeError("runtime port invalid or already bound: " + name);
  }
  Object.assign(slots, bindings);
}
export function sealRuntimePorts() {
  const missing = names.filter(name => !slots[name]);
  if (missing.length) throw new Error("runtime ports unbound: " + missing.join(", "));
  Object.freeze(slots);
}
function call(name, ...args) {
  const fn = slots[name];
  if (!fn) throw new Error("runtime port unbound: " + name);
  return fn(...args);
}
export const isRuntimeBusy = () => call("isRuntimeBusy"); // P1
export const readPublicFrame = opts => call("readPublicFrame", opts); // P2
export const dispatchReserved = item => call("dispatchReserved", item); // P3
export const retireIdle = run => call("retireIdle", run); // P4
export const guardScheduledStart = (item, opts) => call("guardScheduledStart", item, opts); // P5
export const recoverScheduledHandoffs = (runs, ev) => call("recoverScheduledHandoffs", runs, ev); // P6
export const settleScheduledRun = (run, fields) => call("settleScheduledRun", run, fields); // P7
export const onSessionRemoved = event => call("onSessionRemoved", event); // P8
