import "../gw/config.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { PUBKEY, _noticeVersionInRange } from "../gw/notices.mjs";

test("仓库内 notices.json 与 claude-code/verified.json 签名必须能通过内置公钥验签", () => {
  for (const rel of ["../../notices/notices.json", "../../claude-code/verified.json"]) {
    const body = fs.readFileSync(new URL(rel, import.meta.url));
    const sig = fs.readFileSync(new URL(rel + ".sig", import.meta.url), "utf8").trim();
    assert.equal(crypto.verify(null, body, PUBKEY, Buffer.from(sig, "base64")), true, `${rel} 签名失配`);
  }
});

test("v0.8.5 重装通知不进入后续版本，开发版同数字版本仍按 0.8.5 处理", () => {
  const data = JSON.parse(fs.readFileSync(new URL("../../notices/notices.json", import.meta.url), "utf8"));
  const n = data.notices.find((x) => x.id === "20261211-v085-reinstall");
  assert.ok(n, "通知仍存在");
  assert.equal(n.maxVer, "0.8.5");
  assert.equal(_noticeVersionInRange(n, "0.8.4"), true);
  assert.equal(_noticeVersionInRange(n, "0.8.5"), true);
  assert.equal(_noticeVersionInRange(n, "0.8.5-dev.1"), true);
  assert.equal(_noticeVersionInRange(n, "0.8.6"), false);
  assert.equal(_noticeVersionInRange(n, "0.9.0"), false);
  assert.equal(_noticeVersionInRange(n, "1.0.0"), false);
  assert.equal(_noticeVersionInRange(n, ""), true, "拿不到 App 版本时沿用既有兼容行为");
});

test("通知版本范围同时尊重 minVer / maxVer", () => {
  const n = { minVer: "0.8.2", maxVer: "0.8.5" };
  assert.equal(_noticeVersionInRange(n, "0.8.1"), false);
  assert.equal(_noticeVersionInRange(n, "0.8.2"), true);
  assert.equal(_noticeVersionInRange(n, "0.8.10"), false, "按数字段比较，不按字符串比较");
});
