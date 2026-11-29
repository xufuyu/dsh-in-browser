/**
 * `process.kill` 的可注入宿主。
 * 默认必须返回 true：Node 探针/单测没有 guest 进程表，不能因为"没注入 kill 宿主"而失败。
 * 浏览器里 bootstrap 注入 capd `/kill`（负 pid = 进程组、signal 0 = 存在性探测、失败抛真实 errno）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createProcess } from "../src/process.ts";

const baseHost = { version: "24.22.3" };

test("默认（未注入 kill 宿主）返回 true", () => {
  const process = createProcess(baseHost);
  assert.equal(process.kill(1234), true);
  assert.equal(process.kill(-1, "SIGTERM"), true);
});

test("注入的 kill 宿主收到 pid 与 signal，返回值原样透出", () => {
  const calls = [];
  const process = createProcess({
    ...baseHost,
    kill: (pid, signal) => {
      calls.push([pid, signal]);
      return pid !== 999;
    },
  });
  assert.equal(process.kill(4321, "SIGINT"), true);
  assert.equal(process.kill(-4321, 15), true);
  assert.equal(process.kill(999, 0), false);
  assert.deepEqual(calls, [
    [4321, "SIGINT"],
    [-4321, 15],
    [999, 0],
  ]);
});

test("kill 宿主的真实错误原样抛出（不吞成 false）", () => {
  const process = createProcess({
    ...baseHost,
    kill: () => {
      throw Object.assign(new Error("kill: No such process"), { code: "ESRCH" });
    },
  });
  assert.throws(
    () => process.kill(1234, "SIGTERM"),
    (error) => error.code === "ESRCH",
  );
});
