/**
 * `node:worker_threads` 真线程模块：主线程面 / 线程面 / 环境数据 / 诚实报错。
 *
 * Worker 走真 Node 线程（ThreadHost + thread-runtime-fixture）；端口用 Node MessageChannel。
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import {
  MessageChannel as NodeMessageChannel,
  Worker as NodeWorkerThread,
} from "node:worker_threads";

import { ThreadHost } from "../src/thread-host.ts";
import { createWorkerThreadsModule } from "../src/worker-threads.ts";
import {
  createNodeMessageChannel,
  createNodeMessagePort,
  nodeMessagePortEndpoint,
} from "../src/node-message-port.ts";

const FIXTURE = new URL("./lib/thread-runtime-fixture.mjs", import.meta.url);
const natives = [];
const workers = [];
after(() => {
  for (const worker of workers) void worker.terminate();
  for (const native of natives) {
    native.port1.close();
    native.port2.close();
  }
});

const transfer = {
  wrap: (native) => createNodeMessagePort(nodeMessagePortEndpoint(native), transfer),
};

const createMainRuntime = () => {
  const host = new ThreadHost({
    spawn: () => {
      const worker = new NodeWorkerThread(FIXTURE);
      workers.push(worker);
      const onMessage = new Set();
      const onExit = new Set();
      const onError = new Set();
      worker.on("message", (message) => {
        for (const listener of onMessage) listener(message);
      });
      worker.on("exit", (code) => {
        for (const listener of onExit) listener(code);
      });
      worker.on("error", (error) => {
        for (const listener of onError) listener(error);
      });
      return {
        postMessage: (message, list = []) => worker.postMessage(message, list),
        onMessage: (listener) => onMessage.add(listener),
        onExit: (listener) => onExit.add(listener),
        onError: (listener) => onError.add(listener),
        terminate: () => void worker.terminate(),
      };
    },
    environment: () => ({
      cwd: "/data/work",
      env: {},
      execArgv: [],
      pid: 42,
      hostId: "test-host",
    }),
  });
  const runtime = createWorkerThreadsModule({
    isMainThread: true,
    threadId: 0,
    threadName: "MainThread",
    workerData: null,
    parentPort: null,
    spawnWorker: host,
    wrapPort: (native) => transfer.wrap(native),
    createMessageChannel: () => {
      const native = new NodeMessageChannel();
      natives.push(native);
      return createNodeMessageChannel(
        nodeMessagePortEndpoint(native.port1),
        nodeMessagePortEndpoint(native.port2),
        transfer,
      );
    },
  });
  return { host, runtime };
};

const waitFor = async (predicate, label) => {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`not reached: ${label}`);
};

test("主线程面：身份/端口/环境数据/Worker 真起线程", async () => {
  const { host, runtime } = createMainRuntime();
  assert.equal(runtime.isMainThread, true);
  assert.equal(runtime.threadId, 0);
  assert.equal(runtime.parentPort, null);
  assert.equal(runtime.workerData, null);

  const channel = new runtime.MessageChannel();
  const received = [];
  channel.port2.on("message", (value) => received.push(value));
  channel.port1.postMessage("hello-port");
  await waitFor(() => received.length === 1, "port message");
  assert.deepEqual(received, ["hello-port"]);

  runtime.setEnvironmentData("k", { v: 1 });
  assert.deepEqual(runtime.getEnvironmentData("k"), { v: 1 });
  assert.equal(runtime.getEnvironmentData("missing"), undefined);

  const marker = {};
  runtime.markAsUntransferable(marker);
  assert.equal(runtime.isMarkedAsUntransferable(marker), true);
  assert.equal(runtime.isMarkedAsUntransferable({}), false);

  assert.throws(
    () => runtime.receiveMessageOnPort(channel.port1),
    (error) => error.code === "ERR_NOT_IMPLEMENTED",
  );

  const worker = new runtime.Worker("/data/worker.js", { workerData: { marker: "wt" } });
  const messages = [];
  worker.on("message", (value) => messages.push(value));
  worker.postMessage({ ping: 1 });
  await waitFor(() => messages.length === 1, "worker echo");
  assert.equal(messages[0].echo.ping, 1);
  worker.terminate();
  host.dispose();
});

test("线程面：parentPort/workerData/threadId；没有宿主 lane 时起线程诚实报错", async () => {
  const native = new NodeMessageChannel();
  natives.push(native);
  const parentPort = createNodeMessagePort(nodeMessagePortEndpoint(native.port1), transfer);
  const runtime = createWorkerThreadsModule({
    isMainThread: false,
    threadId: 5,
    threadName: "node-thread-5",
    workerData: { marker: "thread-side" },
    parentPort,
    wrapPort: (port) => transfer.wrap(port),
  });
  assert.equal(runtime.isMainThread, false);
  assert.equal(runtime.threadId, 5);
  assert.deepEqual(runtime.workerData, { marker: "thread-side" });
  assert.equal(runtime.parentPort, parentPort);

  const received = [];
  runtime.parentPort.on("message", (value) => received.push(value));
  native.port2.postMessage("to-thread");
  await waitFor(() => received.length === 1, "parentPort message");
  assert.deepEqual(received, ["to-thread"]);

  assert.throws(
    () => new runtime.Worker("/data/nested.js"),
    (error) => error.code === "ERR_THREAD_SPAWN_UNSUPPORTED",
  );
  assert.throws(
    () => new runtime.MessageChannel(),
    (error) => error.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  );
});

test("SHARE_ENV/锁/广播通道是诚实占位（不伪装成功）", () => {
  const { host, runtime } = createMainRuntime();
  assert.equal(typeof runtime.SHARE_ENV, "symbol");
  assert.deepEqual(runtime.resourceLimits, {});
  assert.throws(
    () => new runtime.BroadcastChannel("x"),
    (error) => error.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  );
  assert.throws(
    () => runtime.postMessageToThread(1, {}),
    (error) => error.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  );
  host.dispose();
});
