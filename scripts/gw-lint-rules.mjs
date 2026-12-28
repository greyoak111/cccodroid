// 仅供开发机检查。借用 Node 自带的解析器，缺失时硬失败，绝不执行待审源码。
import { createRequire, isBuiltin } from "node:module";
import { createHash } from "node:crypto";
import path from "node:path";
const { parse } = createRequire(import.meta.url)("internal/deps/acorn/acorn/dist/acorn");
const digest = s => createHash("sha256").update(s.replace(/\s+/g, " ")).digest("hex").slice(0, 20);
const functionNode = n => /Function/.test(n?.type);
const mutates = /^(?:(?:writeFile|appendFile|truncate|rename|unlink|rm|rmdir|mkdir|mkdtemp|chmod|chown|copyFile|symlink|link|utimes|spawn|execFile|fork|exec|open)Sync|writeSync|writeFile|appendFile|rename|rm|unlink|mkdir|chmod|copyFile|createWriteStream|truncate|rmdir|mkdtemp|chown|symlink|link|utimes|spawn|execFile|fork|setTimeout|setInterval|setImmediate|saveState|keepBad|writeAtomic|recoverState|loadState|listen|Worker)$/;
function children(node, visit) {
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) { for (const c of v) if (c?.type) visit(c, node); }
    else if (v?.type) visit(v, node);
  }
}
const portOwners = {
  isRuntimeBusy:"index", readPublicFrame:"queue", dispatchReserved:"run", retireIdle:"queue",
  guardScheduledStart:"sched", recoverScheduledHandoffs:"sched", settleScheduledRun:"sched", onSessionRemoved:"queue",
};
const writers = {
  INTERRUPTED:"queue-journal", RUNS:"runs", SESSIONS:"runs", QUEUE:"queue-lanes", RUN_SESSIONS:"queue-lanes", RUN_LANE:"queue-lanes",
  SETTINGS:"settings-store", NAMES:"session-index", PINS:"session-index", PEEK_CACHE:"session-index",
};
export function inspect(file, text) {
  const ast = parse(text, { ecmaVersion:"latest", sourceType:"module", locations:true });
  const slice = n => text.slice(n.start, n.end);
  const edges = [], effects = [], catches = [], errors = [], defs = new Map(), aliases = new Map();
  const at = n => file + ":" + n.loc.start.line;
  if (file === "gw/runtime-ports.mjs") {
    const required = new Set(["bindRuntimePorts", "sealRuntimePorts", ...Object.keys(portOwners)]);
    for (const stmt of ast.body) if (stmt.type.startsWith("Export")) {
      const decl = stmt.declaration;
      const names = decl?.declarations?.map(d => d.id.name) || [decl?.id?.name];
      for (const key of names) if (!required.delete(key)) errors.push(at(stmt) + " 非法端口导出 " + key);
    }
    for (const key of required) errors.push(file + " 缺少端口 " + key);
  }
  const processModules = new Set();
  function scan(n, parent) {
    if (n.type === "ImportDeclaration" && /^(node:)?child_process$/.test(n.source.value))
      for (const s of n.specifiers) processModules.add(s.local.name);
    if (n.type === "ImportDeclaration") for (const s of n.specifiers) if (s.imported) aliases.set(s.local.name, s.imported.name);
    if (n.source && /^(?:ImportDeclaration|ImportExpression|ExportNamedDeclaration|ExportAllDeclaration)$/.test(n.type)) {
      let spec = n.source.value;
      if (n.type === "ImportExpression" && !spec) {
        const expr = slice(n.source);
        if (file === "gw/config.mjs" && expr === "f" && /for \(const f of \[path.join\(HERE, "bin", "pgp.mjs"\), path.join\(HERE, "..", "devkit", "pgp.mjs"\)\]\) if \(fs.existsSync\(f\)\) return import\(f\)/.test(text)) return;
        if (file === "boot.mjs" && expr === "pathToFileURL(server).href") spec = "./server.mjs";
        if (file === "guard/cc-guard.mjs" && expr === 'new URL("../gw/breach.mjs", import.meta.url)') spec = "../gw/breach.mjs";
      }
      if (spec?.startsWith(".")) edges.push({ to:path.posix.join(path.posix.dirname(file), spec), dynamic:n.type === "ImportExpression" });
      else if (!spec || !isBuiltin(spec)) errors.push(at(n) + " 不可解析的依赖 " + slice(n.source));
    }
    if (n.type === "CallExpression" && aliases.get(n.callee.name) === "bindRuntimePorts") {
      const ports = n.arguments[0];
      if (ports?.type !== "ObjectExpression") errors.push(at(n) + " 端口必须具名装配");
      else for (const prop of ports.properties) {
        const key = prop.key?.name;
        if (prop.computed || !Object.hasOwn(portOwners, key) || file !== "gw/" + portOwners[key] + ".mjs")
          errors.push(at(prop) + " 逆向端口归属错误 " + key);
      }
    }
    const write = ["AssignmentExpression", "UpdateExpression"].includes(n.type) || n.operator === "delete"
      ? n.left || n.argument : n.type === "CallExpression" &&
        /^(?:set|add|delete|clear|push|pop|splice|unshift|shift|sort|reverse|fill)$/.test(n.callee.property?.name)
        ? n.callee : n.callee?.object?.name === "Object" && n.callee.property?.name === "assign" ? n.arguments[0] : null;
    if (write?.type === "MemberExpression" || write?.type === "Identifier") {
      const local = write.object?.name || write.name;
      const name = aliases.get(local) || local;
      if (Object.hasOwn(writers, name) && aliases.has(local) && file !== "gw/" + writers[name] + ".mjs")
        errors.push(at(n) + " 状态越权写入 " + name);
    }
    const block = n.type === "CatchClause" ? n.body :
      n.type === "CallExpression" && n.callee.property?.name === "catch" ? n.arguments[0]?.body : null;
    if (block?.type === "BlockStatement" && !block.body.length && !/[\p{L}\p{N}]{2}/u.test(slice(block))) {
      catches.push({ at:at(n), key:file + "#" + digest(n.type === "CatchClause" ? slice(parent.block) : slice(n.callee.object)) });
    }
    children(n, scan);
  }
  scan(ast);
  for (const stmt of ast.body) {
    const n = stmt.declaration || stmt;
    if (n.type === "FunctionDeclaration") defs.set(n.id.name, n);
    for (const d of n.declarations || []) if (functionNode(d.init)) defs.set(d.id.name,d.init);
  }
  // 跟随同文件的直接调用、立即执行函数和同步集合回调。延迟回调不在导入阶段执行。
  const seen = new Set();
  function eager(n) {
    if (!n || functionNode(n) || seen.has(n)) return;
    seen.add(n);
    if (n.type === "CallExpression" || n.type === "NewExpression") {
      const name = n.callee.name || n.callee.property?.name;
      const op = aliases.get(name) || name;
      const asyncExec = op === "exec" && processModules.has(n.callee.object?.name || n.callee.name);
      if ((asyncExec || mutates.test(op)) && !(op === "openSync" && (n.arguments[1]?.value === "r" || /^fs\.constants\.O_RDONLY(?: \| fs\.constants\.O_(?:NOFOLLOW|NONBLOCK))*$/.test(n.arguments[1] && slice(n.arguments[1])))))
        effects.push({ at:at(n), key:file + "#" + op + "#" + digest(slice(n)) });
      if (functionNode(n.callee)) eager(n.callee.body);
      if (n.callee.name) eager(defs.get(name)?.body);
      if (/^(map|filter|some|find|forEach|reduce|every|flatMap)$/.test(name)) {
        const cb = n.arguments[0];
        eager((functionNode(cb) ? cb : defs.get(cb?.name))?.body);
      }
    }
    children(n, eager);
  }
  if (file.startsWith("gw/")) eager(ast);
  return { edges, effects, catches, errors };
}

// 强连通分量内的每条边都计入棘轮，避免只比较环的个数而掩盖环扩大。
export function cycles(graph, mixed) {
  const reach = new Map();
  for (const root of graph.keys()) {
    const found = new Set(), pending = [root];
    while (pending.length) for (const e of graph.get(pending.pop()) || []) {
      if ((!mixed && e.dynamic) || found.has(e.to)) continue;
      found.add(e.to); pending.push(e.to);
    }
    reach.set(root, found);
  }
  return [...graph].flatMap(([from, edges]) => edges.filter(e =>
    (mixed || !e.dynamic) && reach.get(e.to)?.has(from)).map(e => from + " -> " + e.to));
}

export function compare(items, baseline) {
  const left = new Map(Object.entries(baseline));
  return items.filter(({key}) => {
    if (!left.get(key)) return true;
    left.set(key, left.get(key) - 1);
    return false;
  });
}
