#!/usr/bin/env node
// 启动入口。拿锁前不导入业务状态，监听成功前不恢复。锁随进程退出释放。
import fs from "node:fs";
import http from "node:http";
import { CFG } from "./gw/config.mjs";
import { acquireHomeLease } from "./gw/home-lease.mjs";

fs.mkdirSync(CFG.home, { recursive:true });
// 让内核在进程退出、所有同步退出钩子跑完后关闭 fd。
acquireHomeLease(CFG.home);
let shutdown = () => process.exit(0);
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
const cold = (req, res) => {
  req.resume();
  res.writeHead(503, { Connection:"close", "Retry-After":"1" });
  res.end();
};
const server = http.createServer(cold);
server.maxConnections = 256;
server.on("error", e => {
  console.error("主地址 127.0.0.1 监听失败", e.code || e.message);
  setTimeout(() => process.exit(1), 200);
});
// 保持在 boot.mjs 的顶层 await 调用链内。清单拒载必须由 boot 映射为退出码 3。
await new Promise(resolve => server.listen(CFG.port, "127.0.0.1", resolve));
const { startGateway } = await import("./gw/index.mjs");
server.off("request", cold);
shutdown = startGateway(server);
