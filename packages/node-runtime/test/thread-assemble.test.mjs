/**
 * 线程模式的装配：真 Node 线程里 assembleThreadRuntime + loader.loadEntry。
 *
 * 验证线程身份（process.threadId/isMainThread）、宿主 transport 的 fs、环境变量、
 * cwd 与真实脚本执行。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";

const FIXTURE = new URL("./lib/thread-assemble-fixture.mjs", import.meta.url);

test("线程装配：process 身份 + 宿主 fs + 脚本执行", async () => {
  const worker = new Worker(FIXTURE);
  const result = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`thread fixture exited with ${code}`));
    });
  });
  await worker.terminate();
  assert.equal(result.ok, true, result.error);
  const payload = JSON.parse(result.out);
  assert.equal(payload.threadId, 5);
  assert.equal(payload.isMainThread, false);
  assert.equal(payload.pid, 1);
  assert.equal(payload.envTag, "t1");
  assert.ok(payload.cwd.includes("dshweb-thread-assemble-"), payload.cwd);
  assert.ok(payload.ownBytes > 0);
  assert.equal(payload.hasRequire, "function");
});
