/**
 * 线程服务端到端：子运行时（remote Worker 代理）→ 控制帧 → 宿主真线程；
 * 双向消息经 user lane 转发，线程继承发起者的环境，capability lane 有独立 realm。
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { MessageChannel, Worker as NodeWorkerThread } from "node:worker_threads";

import { ThreadHost } from "../src/thread-host.ts";
import { createThreadService } from "../src/thread-service.ts";
import { createRemoteWorkerClass } from "../src/remote-threads.ts";
import { createNodeMessagePort, nodeMessagePortEndpoint } from "../src/node-message-port.ts";

const FIXTURE = new URL("./lib/thread-runtime-fixture.mjs", import.meta.url);
const channels = [];
const workers = [];
after(() => {
  for (const worker of workers) void worker.terminate();
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
});

const wrapPort = (native) => createNodeMessagePort(nodeMessagePortEndpoint(native));

const createNodeSpawner = () => {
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
    postMessage: (message, transfer = []) => worker.postMessage(message, transfer),
    onMessage: (listener) => onMessage.add(listener),
    onExit: (listener) => onExit.add(listener),
    onError: (listener) => onError.add(listener),
    terminate: () => void worker.terminate(),
  };
};

const waitFor = async (predicate, label) => {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`not reached: ${label}`);
};

test("子运行时 Worker 代理 → 宿主真线程：环境继承/lane realm/双向消息/退出", async () => {
  const threadHost = new ThreadHost({
    spawn: () => createNodeSpawner(),
    environment: () => ({
      cwd: "/data/fallback",
      env: {},
      execArgv: [],
      pid: 1,
      hostId: "fallback",
    }),
  });
  const lanes = [];
  let realm = 200;
  let childListener = null;
  const service = createThreadService({
    threadHost,
    boot: { tag: "svc-boot" },
    createPortPair: () => {
      const channel = new MessageChannel();
      channels.push(channel);
      return { local: channel.port1, remote: channel.port2 };
    },
    wrapPort,
    attachCapabilityLane: (local, laneRealm) => lanes.push({ local, realm: laneRealm }),
    nextRealm: () => realm++,
    postToChild: (message, transfer = []) => childListener?.(message, transfer),
  });
  const ReadyWorker = createRemoteWorkerClass({
    channel: {
      postToParent: (message, transfer = []) => service.handleMessage(message, transfer),
      onMessage: (listener) => {
        childListener = listener;
      },
    },
    wrapPort,
    environment: {
      cwd: "/data/work",
      env: { DSH_HOME: "/data/dshhome" },
      execArgv: [],
      pid: 42,
      hostId: "test-host",
    },
  });

  const worker = new ReadyWorker("/data/worker.js", {
    workerData: { marker: "svc-wd" },
    name: "em-pthread",
  });
  await waitFor(() => worker.threadId > 0, "adopt");
  assert.deepEqual(
    lanes.map((lane) => lane.realm),
    [200],
  );

  const messages = [];
  worker.on("message", (value) => messages.push(value));
  worker.postMessage({ ping: 1 });
  await waitFor(() => messages.length === 1, "echo");
  assert.equal(messages[0].echo.ping, 1);
  assert.equal(messages[0].marker, "svc-wd");
  assert.equal(messages[0].bootTag, "svc-boot");
  assert.equal(messages[0].initPorts, 1);
  assert.equal(messages[0].cwd, "/data/work");
  assert.equal(messages[0].hostId, "test-host");

  worker.terminate();
  assert.equal(await worker.exited, 1);
  service.dispose();
  threadHost.dispose();
});
