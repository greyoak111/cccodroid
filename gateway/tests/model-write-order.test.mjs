// 快速连点模型/项目档位：旧请求晚到也不能盖掉最后一次选择。
import "../gw/config.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { Readable } from "node:stream";
import { CFG } from "../gw/config.mjs";

const { routeSessModel, forgetSessModel, flushSessModel } = await import("../gw/sessmodel.mjs");
const sid = "model-write-order-sid";
after(() => { forgetSessModel(sid); flushSessModel(); });

const call = async (body) => {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: "POST" });
  const u = new URL("/api/session-model", "http://x");
  const res = { code: 0, body: null, writeHead(c) { this.code = c; }, end(b) { this.body = JSON.parse(b.toString()); } };
  await routeSessModel(req, res, u, u.pathname);
  assert.equal(res.code, 200, JSON.stringify(res.body));
  return res.body;
};

test("会话模型：第一次写请求晚到，最后一次选择仍落盘", async () => {
  const source = fs.readFileSync(new URL("../web/app/12-model-caps.js", import.meta.url), "utf8");
  const start = source.indexOf("  let pickSeq = 0");
  const end = source.indexOf("  function paintModel(", start);
  assert.ok(start >= 0 && end > start, "pickSessModel extraction markers exist");
  const calls = [];
  const box = {
    view: { sessionId: sid, gen: 1 }, state: {}, smSeq: 0,
    refreshSessModel: async () => {}, provChanged: () => {},
    api: (url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body.effort);
      const delay = calls.length === 1 ? 40 : 0;
      return new Promise((resolve, reject) => setTimeout(() => call(body).then(resolve, reject), delay));
    },
  };
  vm.runInNewContext(source.slice(start, end) + "\nglobalThis.pick = pickSessModel;", box, { filename: "12-model-caps.js" });
  const first = box.pick({ effort: "low" });
  const second = box.pick({ effort: "high" });
  await Promise.allSettled([first, second]);
  assert.deepEqual(calls, ["low", "high"]);
  const disk = JSON.parse(fs.readFileSync(path.join(CFG.home, "ccapp-session-models.json"), "utf8"));
  assert.equal(disk[sid].effort, "high", "旧请求最后到达时把 high 盖成了 low");
  assert.equal(box.state.sessEff.effort, "high");
});

test("项目默认档位：响应乱序不回写旧项目快照", async () => {
  const source = fs.readFileSync(new URL("../web/app/14-projects-sched.js", import.meta.url), "utf8");
  const start = source.indexOf("  const projectDefWrites = new Map();");
  const end = source.indexOf("  function openProject(", start);
  assert.ok(start >= 0 && end > start, "project change extraction markers exist");
  const stored = { id: "project-order", effort: "" };
  const project = { ...stored };
  const calls = [];
  const box = {
    PJ: { detail: { project } }, t: (s) => s,
    toast: () => {}, loadProjects: () => {}, renderProject: () => {},
    jsend: (url, patch, method) => {
      assert.equal(url, "/api/projects/project-order");
      assert.equal(method, "PATCH");
      calls.push(patch.effort);
      const delay = calls.length === 1 ? 40 : 0;
      return new Promise((resolve) => setTimeout(() => {
        Object.assign(stored, patch);
        resolve({ project: { ...stored } });
      }, delay));
    },
  };
  box.$ = (id) => {
    assert.equal(id, "tab-projects");
    return { addEventListener(type, fn) { assert.equal(type, "change"); box.change = fn; } };
  };
  vm.runInNewContext(source.slice(start, end), box, { filename: "14-projects-sched.js" });
  const first = box.change({ target: { dataset: { def: "effort" }, value: "low" } });
  const second = box.change({ target: { dataset: { def: "effort" }, value: "high" } });
  await Promise.all([first, second]);
  assert.deepEqual(calls, ["low", "high"]);
  assert.equal(stored.effort, "high", "旧 PATCH 最后执行，覆盖了最新选择");
  assert.equal(project.effort, "high", "旧响应把详情页快照盖回 low");
});
