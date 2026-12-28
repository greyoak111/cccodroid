#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
if (!process.execArgv.includes("--expose-internals")) {
  const p = spawnSync(process.execPath, ["--expose-internals", ...process.argv.slice(1)], {stdio:"inherit"});
  process.exit(p.status ?? 1);
}
const { inspect, cycles, compare } = await import("./gw-lint-rules.mjs");
const json = file => JSON.parse(fs.readFileSync(new URL(file, import.meta.url)));
const root = fileURLToPath(new URL("../gateway/", import.meta.url));
const files = ["boot.mjs","server.mjs", ...["gw","guard"].flatMap(dir =>
  fs.readdirSync(root + dir,{recursive:true}).filter(f => f.endsWith(".mjs")).map(f => dir + "/" + f))].sort();
const graph = new Map(), catches = [], effects = [], errors = [];
for (const file of files) {
  const check = inspect(file, fs.readFileSync(root + file, "utf8"));
  graph.set(file, check.edges);
  catches.push(...check.catches);
  effects.push(...check.effects);
  errors.push(...check.errors);
}
const layers = json("gw-layers.json"), baseline = json("gw-lint-baseline.json");
const upwards = [];
for (const [file, edges] of graph) {
  if (![0,1,2,3].includes(layers[file])) errors.push("未分层 " + file);
  for (const {to} of edges) {
    if (!graph.has(to)) errors.push(file + " 缺依赖 " + to);
    if (layers[file] < layers[to]) upwards.push(file + " -> " + to);
  }
}
const staticCycles = cycles(graph,false), mixedCycles = cycles(graph,true);
const stat = {modules:files.length, staticCycles:staticCycles.length, mixedCycles:mixedCycles.length, upwards:upwards.length, effects:effects.length, catches:catches.length};
// 环、越层和顶层副作用一律为零，基线文件不能为它们开例外。
for (const [name, entries] of Object.entries({staticCycles,mixedCycles,upwards})) {
  for (const edge of entries) errors.push(name + " " + edge);
}
for (const r of effects) errors.push("effect " + r.at + " " + r.key);
const allowances = Object.values(baseline.catches);
if (allowances.length > 628 || allowances.some(count => count !== 1))
  errors.push("空 catch 必须逐处核销，基线不得超过 628 处");
for (const r of compare(catches, baseline.catches)) errors.push("catch " + r.at + " " + r.key);
if (catches.length !== allowances.length)
  errors.push("空 catch 数量与基线不一致，请核销已收口项");
if (process.argv.includes("--inspect-graph")) console.log(JSON.stringify({graph:[...graph],staticCycles,mixedCycles,upwards,effects,catches}));
else {
  console.log(JSON.stringify(stat));
  for (const error of errors) console.error(error);
}
if (errors.length) process.exitCode = 1;
