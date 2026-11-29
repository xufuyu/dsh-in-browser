/**
 * VM 进程宿主（`proc-run`/`proc-spawn`）：exec 结果解码、错误透传、缺异步 lane 时诚实报 ENOTSUP。
 * 生产路径就是它（capd 的 `/exec` 早已移除）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createVmProcessHost } from "../src/process-vm.ts";

/** 只实现同步 lane 的假传输；`reply` 决定返回还是抛错。 */
function makeTransport(reply) {
  const calls = [];
  return {
    calls,
    transport: {
      sync(method, params) {
        calls.push([method, params]);
        return reply(method, params);
      },
    },
  };
}

test("proc-run 成功：code/stdout/stderr 按 base64 解码，走同步 lane", () => {
  const { transport, calls } = makeTransport(() => ({
    value: { code: 0, stdout: Buffer.from("hi").toString("base64"), stderr: "" },
    body: new Uint8Array(),
  }));
  const host = createVmProcessHost(transport);
  const result = host.runSync({ cmd: "/bin/echo", args: ["hi"] });
  assert.equal(result.code, 0);
  assert.equal(Buffer.from(result.stdout).toString("utf8"), "hi");
  assert.equal(Buffer.from(result.stderr).toString("utf8"), "");
  assert.equal(calls[0][0], "proc-run");
  assert.equal(calls[0][1].cmd, "/bin/echo");
  assert.equal(calls[0][1].args, "hi");
});

test("proc-run 失败原样抛出宿主/guest 的真实错误", () => {
  const { transport } = makeTransport(() => {
    throw Object.assign(new Error("ENOENT: spawn"), { code: "ENOENT" });
  });
  const host = createVmProcessHost(transport);
  assert.throws(
    () => host.runSync({ cmd: "/nope" }),
    (error) => error.code === "ENOENT",
  );
});

test("异步 lane 缺 fetch 时诚实报 ENOTSUP（不回退成假成功）", async () => {
  const { transport } = makeTransport(() => ({ value: {}, body: new Uint8Array() }));
  const host = createVmProcessHost(transport);
  await assert.rejects(
    () => host.run({ cmd: "/bin/true" }),
    (error) => error.code === "ENOTSUP",
  );
});

test("proc-spawn 必须回真实 pid：缺失/非法时明确失败", () => {
  const { transport } = makeTransport(() => ({ value: { pid: 0 }, body: new Uint8Array() }));
  const host = createVmProcessHost(transport);
  assert.throws(
    () => host.spawn({ cmd: "/bin/true" }),
    (error) => error.code === "ESPAWN",
  );
});
