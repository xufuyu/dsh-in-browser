/**
 * `node:os` 的形状回归（浏览器运行时）。
 * Node 24 的 `lib/os.js` 从 `_getOSInformation()` 按下标解构四个字段，多包一层数组会让
 * `os.type()` 返回数组、`os.release()/version()/machine()` 全是 undefined，真实业务
 * （DSH 的 `isWsl()` 调 `os.release().toLowerCase()`）随即崩。断言的是语义，不是实现。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createAuditRuntime } from "./lib/binding-audit.mjs";

const audited = createAuditRuntime();
const os = audited.runtime.require("node:os");

test("os.type/release/version/machine 是与真 Node 同形的字符串", () => {
  assert.equal(os.type(), "Linux");
  assert.equal(typeof os.release(), "string");
  assert.equal(os.release(), "6.1.0");
  assert.equal(typeof os.version(), "string");
  assert.equal(typeof os.machine(), "string");
  assert.equal(os.machine(), "aarch64");
  // DSH native-command 的 isWsl() 会直接对 release() 调 .toLowerCase()。
  assert.equal(os.release().toLowerCase().includes("microsoft"), false);
});

test("os.arch/platform/endianness 与运行时契约一致", () => {
  assert.equal(os.platform(), "linux");
  assert.equal(os.arch(), "arm64");
  assert.equal(os.endianness(), "LE");
});

test("os 的其它常用面不抛 TypeError（返回诚实值）", () => {
  assert.equal(typeof os.homedir(), "string");
  assert.equal(typeof os.tmpdir(), "string");
  assert.equal(typeof os.hostname(), "string");
  assert.equal(Array.isArray(os.cpus()), true);
  assert.equal(typeof os.totalmem(), "number");
  assert.equal(typeof os.freemem(), "number");
  assert.equal(typeof os.uptime(), "number");
  assert.deepEqual(os.loadavg(), [0, 0, 0]);
  assert.equal(typeof os.networkInterfaces(), "object");
  assert.equal(typeof os.userInfo().username, "string");
});
