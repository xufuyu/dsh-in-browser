/**
 * 线程入口的生命周期：init → parentPort 往返 → 线程退出码 / 错误传播。
 *
 * 用真 Node Worker 跑 `thread-runtime-fixture.mjs`（里面有我们的 `createThreadRuntime`），
 * host 侧就是 `ThreadHost` —— 两端都是真代码，只替换了环境适配器。
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Worker } from "node:worker_threads";

import { ThreadHost } from "../src/thread-host.ts";

const FIXTURE = new URL("./lib/thread-runtime-fixture.mjs", import.meta.url);
const workers = [];
after(() => {
  for (const worker of workers) void worker.terminate();
});

const spawnNodeThread = () => {
  const worker = new Worker(FIXTURE);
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

const createHost = () => {
  const logs = [];
  const host = new ThreadHost({
    spawn: spawnNodeThread,
    environment: () => ({
      cwd: "/data/work",
      env: { DSH_HOME: "/data/dshhome" },
      execArgv: [],
      pid: 42,
      hostId: "test-host",
    }),
    onLog: (message) => logs.push(message),
  });
  return { host, logs };
};

const waitFor = async (predicate, label) => {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`not reached: ${label}`);
};

test("init → parentPort 往返（线程身份/环境/workerData 全对）", async () => {
  const { host } = createHost();
  const thread = host.spawn({
    filename: "/data/worker.js",
    workerData: { marker: "m1" },
    boot: { tag: "boot-1" },
  });
  await thread.ready;
  const received = [];
  thread.onMessage((data) => received.push(data));
  thread.postMessage({ hello: 1 });
  await waitFor(() => received.length === 1, "echo");
  assert.deepEqual(received[0], {
    echo: { hello: 1 },
    threadId: thread.threadId,
    marker: "m1",
    bootTag: "boot-1",
    initPorts: 0,
    filename: "/data/worker.js",
    cwd: "/data/work",
    pid: 42,
    hostId: "test-host",
    envHome: "/data/dshhome",
  });
  thread.postMessage("close");
  const exit = await thread.exited;
  assert.deepEqual(exit, { threadId: thread.threadId, code: 0, terminated: false });
  assert.equal(host.stats.live, 0);
  host.dispose();
});

test("ThreadExitSignal → 线程退出码原样上报", async () => {
  const { host } = createHost();
  const thread = host.spawn({ filename: "/data/worker.js" });
  await thread.ready;
  thread.postMessage("exit");
  const exit = await thread.exited;
  assert.equal(exit.code, 3);
  host.dispose();
});

test("普通异常 → thread-error 诊断帧 + 退出码 1", async () => {
  const { host, logs } = createHost();
  const thread = host.spawn({ filename: "/data/worker.js" });
  await thread.ready;
  thread.postMessage("boom");
  const exit = await thread.exited;
  assert.equal(exit.code, 1);
  assert.ok(
    logs.some((line) => line.includes("thread boom")),
    logs.join("\n"),
  );
  host.dispose();
});

test("线程 stdout/stderr 走帧：宿主能收到（不写主线程控制台）", async () => {
  const { host } = createHost();
  const events = [];
  host.onStdio((event) => events.push(event));
  const thread = host.spawn({ filename: "/data/worker.js" });
  await thread.ready;
  thread.postMessage("stdout");
  await waitFor(() => events.length === 2, "stdio frames");
  assert.deepEqual(
    events.map((event) => [event.threadId, event.stream, event.text]),
    [
      [thread.threadId, "stdout", "out-hello"],
      [thread.threadId, "stderr", "err-hello"],
    ],
  );
  thread.terminate();
  await thread.exited;
  host.dispose();
});

test("init 帧可带转移端口（capability transport 的形态），线程侧能用它通信", async () => {
  const { MessageChannel } = await import("node:worker_threads");
  const native = new MessageChannel();
  const { host } = createHost();
  const thread = host.spawn({
    filename: "/data/worker.js",
    boot: { tag: "with-port" },
    ports: [native.port2],
  });
  await thread.ready;
  const replies = [];
  native.port1.on("message", (value) => replies.push(value));
  native.port1.start();
  // 线程 main 在 ready 之前已把 init 端口挂好监听；这里发一条，应收到经该端口的回包。
  native.port1.postMessage("ping-init");
  await waitFor(() => replies.length === 1, "init port reply");
  assert.deepEqual(replies, [{ viaInitPort: "ping-init" }]);
  thread.terminate();
  await thread.exited;
  native.port1.close();
  host.dispose();
});
