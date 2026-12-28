// 仅供开发机检查。借用 Node 自带的解析器，缺失时硬失败，绝不执行待审源码。
import { createRequire, isBuiltin } from "node:module";
import { createHash } from "node:crypto";
import path from "node:path";
const { parse } = createRequire(import.meta.url)("internal/deps/acorn/acorn/dist/acorn");
const digest = s => createHash("sha256").update(s.replace(/\s+/g, " ")).digest("hex").slice(0, 20);
const functionNode = n => /Function/.test(n?.type);
const mutates = /^(?:(?:writeFile|appendFile|truncate|ftruncate|rename|unlink|rm|rmdir|mkdir|mkdtemp|chmod|fchmod|chown|copyFile|cp|symlink|link|utimes|lutimes|writev|spawn|execFile|fork)(?:Sync)?|execSync|openSync|writeSync|createWriteStream|setTimeout|setInterval|setImmediate|saveState|keepBad|writeAtomic|recoverState|loadState|listen|Worker|fetch|createRequire)$/;
const mutators = /^(set|add|delete|clear|push|pop|splice|unshift|shift|sort|reverse|fill|copyWithin)$/;
const property = n => n?.computed ? n.property.value : n?.property?.name;
const modulePath = (file, spec) => path.posix.join(path.posix.dirname(file), spec);
function children(node, visit) {
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) { for (const c of v) if (c?.type) visit(c, node); }
    else if (v?.type) visit(v, node);
  }
}

// 函数参数或局部声明可以遮蔽同名导入。记录词法绑定，同时给 eager 解析块内的类和函数。
function localScope(n, outer) {
  const block = n.type === "BlockStatement" || n.type === "Program";
  if (!block && !functionNode(n) && n.type !== "CatchClause") return outer;
  const scope = Object.create(outer);
  function bind(pattern, value = null) {
    if (!pattern) return;
    if (pattern.type === "Identifier") scope[pattern.name] = value;
    else if (pattern.type === "RestElement") bind(pattern.argument);
    else if (pattern.type === "AssignmentPattern") bind(pattern.left);
    else if (pattern.type === "ArrayPattern") for (const item of pattern.elements) bind(item);
    else if (pattern.type === "ObjectPattern") for (const item of pattern.properties) bind(item.value ?? item.argument);
  }
  if (block) {
    for (const stmt of n.body) {
      const d = stmt.declaration || stmt;
      if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") bind(d.id, d);
      for (const item of d.declarations || []) bind(item.id, item.init);
    }
  } else if (functionNode(n)) {
    bind(n.id, n);
    for (const param of n.params) bind(param);
  } else bind(n.param);
  return scope;
}
const portOwners = {
  isRuntimeBusy:"index", readPublicFrame:"queue", dispatchReserved:"run", retireIdle:"queue",
  guardScheduledStart:"sched", recoverScheduledHandoffs:"sched", settleScheduledRun:"sched", onSessionRemoved:"queue",
};
const writers = {
  INTERRUPTED:"queue-journal", RUNS:"runs", SESSIONS:"runs", QUEUE:"queue-lanes", RUN_SESSIONS:"queue-lanes", RUN_LANE:"queue-lanes",
  SETTINGS:"settings-store", NAMES:"session-index", PINS:"session-index", PEEK_CACHE:"session-index",
  PROVIDERS_CFG:"providers", PROJECTS:"project-store", DB:"sched-ledger", RUNLOG:"sched-ledger",
};

// 仅允许 loadPgp 循环体中检查过的两个固定候选。相邻的 import(f) 不能借用这个豁免。
function pgpCandidate(n, parents) {
  const ret = parents.at(-1), guard = parents.at(-2), loop = parents.at(-3), fn = parents.at(-5);
  if (n.source.name !== "f" || n.options != null || ret?.type !== "ReturnStatement" || ret.argument !== n ||
    guard?.type !== "IfStatement" || guard.consequent !== ret || loop?.type !== "ForOfStatement" ||
    loop.body !== guard || loop.await || loop.left.kind !== "const" || loop.left.declarations[0].id.name !== "f" ||
    fn?.type !== "FunctionDeclaration" || fn.id?.name !== "loadPgp" || fn.body !== parents.at(-4)) return false;
  const call = (node, obj, key) => node?.type === "CallExpression" && !node.optional && !node.callee.optional &&
    node.callee.object?.name === obj && !node.callee.computed && node.callee.property.name === key;
  const candidate = (node, parts) => call(node, "path", "join") && node.arguments.length === parts.length + 1 &&
    node.arguments[0].name === "HERE" && parts.every((part, i) => node.arguments[i + 1].value === part);
  const paths = loop.right.elements;
  return call(guard.test, "fs", "existsSync") && guard.test.arguments.length === 1 && guard.test.arguments[0].name === "f" &&
    loop.right.type === "ArrayExpression" && paths.length === 2 &&
    candidate(paths[0], ["bin", "pgp.mjs"]) && candidate(paths[1], ["..", "devkit", "pgp.mjs"]);
}

// 名称锚定词法归属，不使用行号或相邻语句。具名函数、箭头变量、类方法及回调彼此独立。
function enclosingNames(parents, slice) {
  const names = [];
  for (let i = 0; i < parents.length; i++) {
    const p = parents[i], child = parents[i + 1];
    if (p.type === "VariableDeclarator") names.push("var:" + slice(p.id));
    else if (p.type === "ClassDeclaration" || p.type === "ClassExpression") names.push("class:" + (p.id?.name || ""));
    else if (p.type === "Property" || p.type === "MethodDefinition" || p.type === "PropertyDefinition") names.push("key:" + slice(p.key));
    else if (p.type === "AssignmentExpression" && functionNode(child)) names.push("assign:" + slice(p.left));
    else if ((p.type === "CallExpression" || p.type === "NewExpression") && functionNode(child)) {
      const method = p.callee.name || property(p.callee) || "";
      const event = p.arguments[0]?.type === "Literal" ? p.arguments[0].value : "";
      names.push("callback:" + method + ":" + event + ":" + p.arguments.indexOf(child));
    } else if (functionNode(p)) names.push("function:" + (p.id?.name || ""));
  }
  return names;
}
export function inspect(file, text) {
  const ast = parse(text, { ecmaVersion:"latest", sourceType:"module", locations:true });
  const slice = n => text.slice(n.start, n.end);
  const edges = [], effects = [], catches = [], errors = [], scopes = new WeakMap(), aliases = new Map();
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
  const processModules = new Set(), imports = new Map(), parents = [], copies = new Map();
  // 先收齐模块绑定，import 在文本上晚于写入也不能漏查。
  for (const n of ast.body) if (n.type === "ImportDeclaration") {
    for (const s of n.specifiers) {
      const local = s.local.name;
      if (/^(node:)?child_process$/.test(n.source.value)) processModules.add(local);
      if (s.imported) aliases.set(local, s.imported.name ?? s.imported.value);
      if (s.imported || s.type === "ImportNamespaceSpecifier") imports.set(local, modulePath(file, n.source.value));
    }
  }
  function checkWrite(target, n) {
    if (!target) return;
    if (target.type === "ArrayPattern") return target.elements.forEach(x => checkWrite(x, n));
    if (target.type === "ObjectPattern") return target.properties.forEach(x => checkWrite(x.value ?? x.argument, n));
    if (target.type === "AssignmentPattern" || target.type === "RestElement") return checkWrite(target.left ?? target.argument, n);
    let root = target, first;
    while (root.type === "MemberExpression" || root.type === "ChainExpression") {
      if (root.type === "ChainExpression") root = root.expression;
      else { first = property(root); root = root.object; }
    }
    if (root.type !== "Identifier" || !imports.has(root.name) || root.name in scopes.get(n)) return;
    const name = aliases.get(root.name) ?? first;
    if (!Object.hasOwn(writers, name)) return;
    // DB 等通用名只标识排程账本导出的对象，其他模块可以有同名数据。
    if ((name === "DB" || name === "RUNLOG") && imports.get(root.name) !== "gw/sched-ledger.mjs") return;
    if (file !== "gw/" + writers[name] + ".mjs") errors.push(at(n) + " 状态越权写入 " + name);
  }
  function scan(n, parent) {
    scopes.set(n, localScope(n, parent ? scopes.get(parent) : null));
    if (n.source && /^(?:ImportDeclaration|ImportExpression|ExportNamedDeclaration|ExportAllDeclaration)$/.test(n.type)) {
      let spec = n.source.value;
      if (n.type === "ImportExpression" && !spec) {
        const expr = slice(n.source);
        if (file === "gw/config.mjs" && pgpCandidate(n, parents)) return;
        if (file === "boot.mjs" && expr === "pathToFileURL(server).href") spec = "./server.mjs";
        if (file === "guard/cc-guard.mjs" && expr === 'new URL("../gw/breach.mjs", import.meta.url)') spec = "../gw/breach.mjs";
      }
      if (typeof spec === "string" && spec.startsWith(".")) edges.push({ to:modulePath(file, spec), dynamic:n.type === "ImportExpression" });
      else if (typeof spec !== "string" || !isBuiltin(spec)) errors.push(at(n) + " 不可解析的依赖 " + slice(n.source));
    }
    const method = n.type === "CallExpression" ? property(n.callee) : undefined;
    if (n.type === "CallExpression" && (aliases.get(n.callee.name) === "bindRuntimePorts" ||
      (method === "bindRuntimePorts" && imports.get(n.callee.object?.name) === "gw/runtime-ports.mjs"))) {
      const ports = n.arguments[0];
      if (ports?.type !== "ObjectExpression") errors.push(at(n) + " 端口必须具名装配");
      else for (const prop of ports.properties) {
        const key = prop.key?.name;
        if (prop.computed || !Object.hasOwn(portOwners, key) || file !== "gw/" + portOwners[key] + ".mjs")
          errors.push(at(prop) + " 逆向端口归属错误 " + key);
      }
    }
    if (["AssignmentExpression", "UpdateExpression", "ForInStatement", "ForOfStatement"].includes(n.type) || n.operator === "delete")
      checkWrite(n.left || n.argument, n);
    else if (mutators.test(method)) checkWrite(n.callee.object, n);
    if ((n.callee?.object?.name === "Object" && /^(assign|defineProperty|defineProperties)$/.test(method)) ||
        (n.callee?.object?.name === "Reflect" && /^(set|defineProperty|deleteProperty)$/.test(method))) checkWrite(n.arguments[0], n);
    const callback = method === "catch" ? n.arguments[0] : method === "then" ? n.arguments[1] : null;
    const block = n.type === "CatchClause" ? n.body : functionNode(callback) ? callback.body : null;
    if (block?.type === "BlockStatement" && !block.body.length && !/[\p{L}\p{N}]{2}/u.test(slice(block))) {
      const source = n.type === "CatchClause" ? slice(parent.block) : slice(n.callee.object);
      const identity = JSON.stringify([enclosingNames(parents, slice), method ?? "try", source]);
      // 同一函数内完全相同的保护语句逐个占位，中间插入其他代码不改变已有键。
      const occurrence = copies.get(identity) || 0;
      copies.set(identity, occurrence + 1);
      catches.push({ at:at(n), key:file + "#" + digest(identity + "#" + occurrence) });
    }
    parents.push(n);
    children(n, scan);
    parents.pop();
  }
  scan(ast);
  // 跟随同文件的直接调用、立即执行函数和同步集合回调。延迟回调不在导入阶段执行。
  const seen = new Set();
  function eager(n) {
    if (!n || functionNode(n) || seen.has(n)) return;
    seen.add(n);
    if (n.type === "CallExpression" || n.type === "NewExpression") {
      const name = n.callee.name || property(n.callee);
      const op = aliases.get(n.callee.name) || name;
      const asyncExec = op === "exec" && processModules.has(n.callee.object?.name || n.callee.name);
      if ((asyncExec || mutates.test(op)) && !(op === "openSync" && (n.arguments[1]?.value === "r" || /^fs\.constants\.O_RDONLY(?: \| fs\.constants\.O_(?:NOFOLLOW|NONBLOCK))*$/.test(n.arguments[1] && slice(n.arguments[1])))))
        effects.push({ at:at(n), key:file + "#" + op + "#" + digest(slice(n)) });
      const defs = scopes.get(n);
      const def = n.callee.name ? defs[name] : n.callee;
      if (functionNode(def)) eager(def.body);
      if (n.type === "NewExpression" && (def?.type === "ClassDeclaration" || def?.type === "ClassExpression")) {
        const ctor = def.body.body.find(m => m.kind === "constructor");
        if (ctor) eager(ctor.value.body);
      }
      if ((n.type === "NewExpression" && name === "Promise") || /^(map|filter|some|find|forEach|reduce|every|flatMap)$/.test(name)) {
        const cb = n.arguments[0];
        const impl = cb?.type === "Identifier" ? defs[cb.name] : cb;
        if (functionNode(impl)) eager(impl.body);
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
