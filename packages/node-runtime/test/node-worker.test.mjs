/**
 * `Worker`（真线程版）的公开形状与错误路径。
 *
 * 用真 Node Worker + 线程 fixture 跑：online/message/exit/error/terminate，
 * 以及"不支持的面显式报错"（data: 入口、端口转移、stdio 管道）。
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Worker as NodeWorkerThread } from "node:worker_threads";

import { ThreadHost } from "../src/thread-host.ts";
import { createNodeWorkerClass } from "../src/node-worker.ts";
import {
  createNodeMessageChannel,
  createNodeMessagePort,
  nodeMessagePortEndpoint,
} from "../src/node-message-port.ts";

const transfer = {
  wrap: (native) => createNodeMessagePort(nodeMessagePortEndpoint(native), transfer),
};

const FIXTURE = new URL("./lib/thread-runtime-fixture.mjs", import.meta.url);
const workers = [];
after(() => {
  for (const worker of workers) void worker.terminate();
});

const spawnNodeThread = () => {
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

const createHost = (options = {}) => {
  const host = new ThreadHost({
    spawn: spawnNodeThread,
    environment: () => ({
      cwd: "/data/work",
      env: {},
      execArgv: [],
      pid: 42,
      hostId: "test-host",
    }),
  });
  return {
    host,
    Worker: createNodeWorkerClass({
      spawner: host,
      ...(options.wrapPort ? { wrapPort: options.wrapPort } : {}),
    }),
  };
};

const waitFor = async (predicate, label) => {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`not reached: ${label}`);
};

test("online → message 往返 → exit 事件", async () => {
  const { host, Worker } = createHost();
  const worker = new Worker("/data/worker.js", { workerData: { marker: "w1" } });
  let online = false;
  const messages = [];
  const exits = [];
  worker.on("online", () => {
    online = true;
  });
  worker.on("message", (value) => messages.push(value));
  worker.on("exit", (code) => exits.push(code));
  assert.equal(typeof worker.threadId, "number");
  assert.equal(worker.stdout, null);
  await waitFor(() => online, "online");
  worker.postMessage({ hello: 1 });
  await waitFor(() => messages.length === 1, "message");
  assert.equal(messages[0].echo.hello, 1);
  assert.equal(messages[0].marker, "w1");

  worker.postMessage("exit");
  await waitFor(() => exits.length === 1, "exit");
  assert.deepEqual(exits, [3]);
  host.dispose();
});

test("ArrayBuffer 转移可用；端口转移/stdio/data: 入口显式报错", async () => {
  const { host, Worker } = createHost();
  const worker = new Worker("/data/worker.js");
  await new Promise((resolve) => worker.on("online", resolve));
  const buffer = new Uint8Array([1, 2, 3]).buffer;
  const messages = [];
  worker.on("message", (value) => messages.push(value));
  worker.postMessage({ buf: buffer }, [buffer]);
  await waitFor(() => messages.length === 1, "buffer message");
  assert.deepEqual([...new Uint8Array(messages[0].echo.buf)], [1, 2, 3]);
  assert.equal(buffer.byteLength, 0, "转移之后发送方的 ArrayBuffer 应被 detach");

  assert.throws(
    () => worker.postMessage({ port: {} }, [{}]),
    (error) => error.code === "ERR_MESSAGE_PORT_TRANSFER_UNSUPPORTED",
  );
  assert.throws(
    () => new Worker("data:text/javascript,1"),
    (error) => error.code === "ERR_WORKER_UNSUPPORTED",
  );
  assert.throws(
    () => new Worker("/data/worker.js", { stdout: true }),
    (error) => error.code === "ERR_WORKER_UNSUPPORTED",
  );
  worker.terminate();
  host.dispose();
});

test("线程内异常 → error 事件 + exit code 1", async () => {
  const { host, Worker } = createHost();
  const worker = new Worker("/data/worker.js");
  await new Promise((resolve) => worker.on("online", resolve));
  const errors = [];
  const exits = [];
  worker.on("error", (error) => errors.push(error.message));
  worker.on("exit", (code) => exits.push(code));
  worker.postMessage("boom");
  await waitFor(() => exits.length === 1, "exit after error");
  assert.ok(
    errors.some((message) => message.includes("thread boom")),
    errors.join(","),
  );
  assert.deepEqual(exits, [1]);
  host.dispose();
});

test("terminate() 返回退出码并触发 exit 事件", async () => {
  const { host, Worker } = createHost();
  const worker = new Worker("/data/worker.js");
  await new Promise((resolve) => worker.on("online", resolve));
  const exits = [];
  worker.on("exit", (code) => exits.push(code));
  const code = await worker.terminate();
  assert.equal(code, 1);
  assert.deepEqual(exits, [1]);
  host.dispose();
});

test("消息监听挂上之前的消息会补投（Node 语义）", async () => {
  const { host, Worker } = createHost();
  const worker = new Worker("/data/worker.js");
  await new Promise((resolve) => worker.on("online", resolve));
  // 立即让线程发一条消息，然后才挂监听：应补投而不是丢。
  worker.postMessage("early");
  await new Promise((resolve) => setTimeout(resolve, 30));
  const messages = [];
  worker.on("message", (value) => messages.push(value));
  await waitFor(() => messages.length === 1, "buffered message");
  assert.equal(messages[0].echo, "early");
  worker.terminate();
  host.dispose();
});

test("MessagePort 转移：host 与线程双向通信", async () => {
  const { host, Worker } = createHost({ wrapPort: (native) => transfer.wrap(native) });
  const worker = new Worker("/data/worker.js");
  await new Promise((resolve) => worker.on("online", resolve));
  const native = new (await import("node:worker_threads")).MessageChannel();
  const hostPorts = createNodeMessageChannel(
    nodeMessagePortEndpoint(native.port1),
    nodeMessagePortEndpoint(native.port2),
    transfer,
  );
  const replies = [];
  hostPorts.port1.on("message", (value) => replies.push(value));
  worker.postMessage("port-echo", [hostPorts.port2]);
  // 等线程把接收到的端口挂好监听（线程侧在 port-echo 分支里同步挂）。
  await new Promise((resolve) => setTimeout(resolve, 50));
  hostPorts.port1.postMessage("ping");
  await waitFor(() => replies.length === 1, "pong over transferred port");
  assert.deepEqual(replies, [{ pong: "ping" }]);
  worker.terminate();
  host.dispose();
});
