/**
 * 线程启动器：boot 载荷校验 + 真 Node 线程里建运行时并执行入口脚本。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { parseThreadBootPayload } from "../src/thread-bootstrap.ts";
import { neutralizeWorkerGlobals } from "../src/thread-runtime.ts";

const FIXTURE = new URL("./lib/thread-bootstrap-fixture.mjs", import.meta.url);

test("parseThreadBootPayload：缺资产/树路径不对一律 EINVAL", () => {
  assert.throws(
    () => parseThreadBootPayload(null),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () => parseThreadBootPayload({}),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () => parseThreadBootPayload({ assets: { index: {}, nodeLib: new ArrayBuffer(0) } }),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () =>
      parseThreadBootPayload({
        assets: { index: { version: "x", modules: {} }, nodeLib: new ArrayBuffer(0) },
        tree: { mountPath: "relative", volume: new ArrayBuffer(0) },
      }),
    (error) => error.code === "EINVAL",
  );
  const parsed = parseThreadBootPayload({
    assets: { index: { version: "x", modules: {} }, nodeLib: new Uint8Array([1, 2, 3]) },
  });
  assert.deepEqual([...parsed.assets.bytes], [1, 2, 3]);
  assert.equal(parsed.tree, undefined);
});

test("真线程里 bootstrapThreadRuntime + runEntry：线程身份/env/脚本执行", async () => {
  const worker = new Worker(FIXTURE);
  const result = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`thread fixture exited with ${code}`));
    });
  });
  await worker.terminate();
  assert.equal(result.ok, true, JSON.stringify(result));
  const payload = JSON.parse(result.out);
  assert.equal(payload.threadId, 7);
  assert.equal(payload.isMainThread, false);
  assert.equal(payload.envTag, "boot-1");
  assert.ok(payload.cwd.includes("dshweb-thread-boot-"), payload.cwd);
  assert.ok(payload.ownBytes > 0);
  // 线程版 node:worker_threads：Emscripten pthread 检测所需字段都必须对。
  assert.deepEqual(payload.wt, {
    isMainThread: false,
    threadId: 7,
    threadName: "node-thread-7",
    workerData: { marker: "thread-wd" },
    hasParentPort: true,
    hasWorker: "function",
    hasMessageChannel: "function",
  });
  // 线程脚本通过 parentPort（Node MessageChannel 另一端）发的消息已到达。
  assert.deepEqual(result.received, [{ fromEntry: { marker: "thread-wd" } }]);
});

test("eval: true 入口：源码当线程主模块跑（Node 的 new Worker(code, {eval:true}) 语义）", async () => {
  const worker = new Worker(FIXTURE, { workerData: { mode: "eval" } });
  const result = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`thread fixture exited with ${code}`));
    });
  });
  await worker.terminate();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.received.length, 1);
  const fromEval = result.received[0].fromEval;
  assert.deepEqual(fromEval.workerData, { marker: "thread-wd" });
  // Node 里 eval 入口的 `__filename` 是 `[worker eval]`，`__dirname` 是 cwd。
  assert.equal(fromEval.filename, "[worker eval]");
  assert.equal(fromEval.dirname, result.cwd);
  assert.equal(fromEval.isMainThread, false);
  assert.equal(fromEval.threadId, 7);
  assert.deepEqual(JSON.parse(result.out), { evalRan: true, hasParent: true });
});

test("neutralizeWorkerGlobals：把 onmessage/postMessage 让给用户脚本，帧通道不依赖它们", () => {
  const scope = {
    postMessage: () => {},
    onmessage: () => {},
    addEventListener: () => {},
    close: () => {},
  };
  neutralizeWorkerGlobals(scope);
  assert.equal(scope.onmessage, null);
  assert.equal(scope.postMessage, undefined);
});
