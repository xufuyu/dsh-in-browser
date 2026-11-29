/**
 * 跨进程 Worker 代理：父侧把 thread-spawn 请求变成真线程，子侧拿到 user lane 直连。
 *
 * 用内存假端口把两端接起来（真端口语义由 node-message-port 的测试覆盖）。
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { MessageChannel } from "node:worker_threads";

import { createRemoteThreadHost, createRemoteWorkerClass } from "../src/remote-threads.ts";
import { createNodeMessagePort, nodeMessagePortEndpoint } from "../src/node-message-port.ts";

const wrapPort = (native) => createNodeMessagePort(nodeMessagePortEndpoint(native));

/** 测试里创建的端口统一收尾，否则测试进程被端口句柄挂住。 */
const openChannels = [];
after(() => {
  for (const channel of openChannels) {
    channel.port1.close();
    channel.port2.close();
  }
});

const waitFor = async (predicate, label) => {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`not reached: ${label}`);
};

const createRig = () => {
  let childListener = null;
  const spawns = [];
  let exitCb = null;
  let errorCb = null;
  let terminatedCode = null;
  let hostPort = null;
  const lanes = [];

  const host = createRemoteThreadHost({
    spawnThread: (request) => {
      spawns.push(request);
      const lane = new MessageChannel();
      openChannels.push(lane);
      lanes.push(lane);
      hostPort = createNodeMessagePort(nodeMessagePortEndpoint(lane.port1));
      return {
        threadId: 7,
        port: lane.port2,
        onExit: (listener) => {
          exitCb = listener;
        },
        onError: (listener) => {
          errorCb = listener;
        },
        terminate: (code) => {
          terminatedCode = code;
          exitCb?.(code);
        },
      };
    },
    postToChild: (message, transfer = []) => childListener?.(message, transfer),
  });

  const childChannel = {
    postToParent: (message, transfer = []) => host.handleMessage(message, transfer),
    onMessage: (listener) => {
      childListener = listener;
    },
  };
  const WorkerCtor = createRemoteWorkerClass({ channel: childChannel, wrapPort });

  return {
    host,
    WorkerCtor,
    spawns,
    lanes,
    get hostPort() {
      return hostPort;
    },
    get terminatedCode() {
      return terminatedCode;
    },
    exit: (code) => exitCb?.(code),
    error: (message) => errorCb?.(message),
  };
};

test("spawn 请求带 workerData/name；online 后 threadId 与 user lane 直连", async () => {
  const rig = createRig();
  const worker = new rig.WorkerCtor("/data/worker.js", {
    workerData: { a: 1 },
    name: "em-pthread",
  });
  assert.deepEqual(rig.spawns, [
    { filename: "/data/worker.js", workerData: { a: 1 }, name: "em-pthread" },
  ]);
  const online = [];
  worker.on("online", () => online.push(true));
  await waitFor(() => online.length === 1, "online");
  assert.equal(worker.threadId, 7);
  assert.equal(worker.threadName, "node-thread-7");

  // 子 → 线程（父侧 hostPort 收到）
  const fromChild = [];
  rig.hostPort.on("message", (value) => fromChild.push(value));
  worker.postMessage({ ping: 1 });
  await waitFor(() => fromChild.length === 1, "child→thread");
  assert.deepEqual(fromChild, [{ ping: 1 }]);

  // 线程 → 子（直接走 user lane）
  const fromThread = [];
  worker.on("message", (value) => fromThread.push(value));
  rig.hostPort.postMessage({ pong: 2 });
  await waitFor(() => fromThread.length === 1, "thread→child");
  assert.deepEqual(fromThread, [{ pong: 2 }]);

  // 线程退出码由父侧生命周期帧转发。
  const exits = [];
  worker.on("exit", (code) => exits.push(code));
  rig.exit(3);
  await waitFor(() => exits.length === 1, "exit");
  assert.deepEqual(exits, [3]);
  assert.equal(await worker.exited, 3);
  rig.host.dispose();
});

test("terminate 走父侧 terminate；错误帧转成 error 事件", async () => {
  const rig = createRig();
  const worker = new rig.WorkerCtor("/data/worker.js");
  await waitFor(() => worker.threadId === 7, "adopt");
  worker.terminate();
  assert.equal(rig.terminatedCode, 1);
  assert.equal(await worker.exited, 1);

  const rig2 = createRig();
  const errors = [];
  const worker2 = new rig2.WorkerCtor("/data/worker.js");
  worker2.on("error", (error) => errors.push(error.message));
  await waitFor(() => worker2.threadId === 7, "adopt2");
  rig2.error("thread exploded");
  await waitFor(() => errors.length === 1, "error");
  assert.deepEqual(errors, ["thread exploded"]);
  rig2.host.dispose();
});

test("thread-spawn-error：构造同步返回，error/exit 异步结算", async () => {
  const host = createRemoteThreadHost({
    spawnThread: () => {
      throw new Error("no lane available");
    },
    postToChild: (message, transfer = []) => childListener?.(message, transfer),
  });
  let childListener = null;
  const childChannel = {
    postToParent: (message) => host.handleMessage(message),
    onMessage: (listener) => {
      childListener = listener;
    },
  };
  const WorkerCtor = createRemoteWorkerClass({ channel: childChannel, wrapPort });
  const worker = new WorkerCtor("/data/worker.js");
  const errors = [];
  worker.on("error", (error) => errors.push(error.message));
  const exits = [];
  worker.on("exit", (code) => exits.push(code));
  assert.equal(await worker.exited, 1);
  assert.deepEqual(exits, [1]);
  assert.deepEqual(errors, ["no lane available"]);
  host.dispose();
});

test("eval: true：源码原样进 thread-spawn 请求（宿主据此按 eval 入口起线程）", async () => {
  const rig = createRig();
  const source = "require('node:worker_threads').parentPort.postMessage(1)";
  const worker = new rig.WorkerCtor(source, { eval: true });
  await waitFor(() => rig.spawns.length === 1, "thread-spawn");
  assert.equal(rig.spawns[0].eval, true);
  assert.equal(rig.spawns[0].filename, source);
  await worker.terminate();
  rig.host.dispose();
});
