/**
 * `ThreadHost` 的契约：注入的 spawner 在 Node 单测里就是原生 `worker_threads`，
 * 所以线程表/生命周期/帧路由/退出码/错误传播都能真跑。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { ThreadHost } from "../src/thread-host.ts";
import { THREAD_PROTOCOL_VERSION, decodeThreadFrame } from "../src/thread-message-codec.ts";

const ECHO = new URL("./lib/thread-echo-worker.mjs", import.meta.url);
const CRASH = new URL("./lib/thread-crash-worker.mjs", import.meta.url);

/** 把 Node 原生 Worker 适配成 host 需要的 `ThreadEndpoint`。 */
const nodeSpawner = (filename) => {
  const target = filename instanceof URL ? filename : new URL(filename);
  const worker = new Worker(target);
  // 测试进程不要被测试线程保活：句柄 unref，线程生命周期由用例显式管理。
  worker.unref();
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
  const logs = [];
  const host = new ThreadHost({
    spawn: (init) => {
      const endpoint = nodeSpawner(init.filename);
      options.endpoints?.push(endpoint);
      return endpoint;
    },
    environment: () => ({
      cwd: "/data/work",
      env: { DSH_HOME: "/data/dshhome" },
      execArgv: [],
      pid: 42,
      hostId: "test-host",
    }),
    onLog: (message) => logs.push(message),
    ...options.host,
  });
  return { host, logs };
};

test("spawn → ready → 消息往返 → 线程退出码", async () => {
  const { host } = createHost();
  const thread = host.spawn({ filename: ECHO.href, workerData: { n: 1 } });
  assert.equal(thread.threadId, 1);
  assert.equal(thread.state, "starting");
  await thread.ready;
  assert.equal(thread.state, "running");
  assert.equal(host.stats.live, 1);

  const seen = [];
  thread.onMessage((data) => seen.push(data));
  thread.postMessage({ ping: 1 });
  thread.postMessage("hello");
  // 消息是异步的：等到两条都回来。
  for (let attempt = 0; attempt < 100 && seen.length < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(seen, [{ echo: { ping: 1 } }, { echo: "hello" }]);

  thread.postMessage("exit");
  const exit = await thread.exited;
  assert.deepEqual(exit, { threadId: 1, code: 7, terminated: false });
  assert.equal(thread.state, "exited");
  assert.equal(host.stats.live, 0);
  assert.equal(host.stats.spawned, 1);
  assert.equal(host.stats.exits, 1);
  host.dispose();
});

test("线程内的错误帧只记日志，不冒充退出；明确 terminate 才结束", async () => {
  const { host, logs } = createHost();
  const thread = host.spawn({ filename: ECHO.href });
  await thread.ready;
  thread.postMessage("throw");
  for (let attempt = 0; attempt < 100 && logs.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(logs.some((line) => line.includes("boom")));
  assert.equal(thread.state, "running", "错误帧不改变线程存活状态");

  thread.terminate(1);
  const exit = await thread.exited;
  assert.equal(exit.terminated, true);
  assert.equal(host.stats.live, 0);
  host.dispose();
});

test("非法帧被丢弃并记日志，host 不崩", async () => {
  const { host, logs } = createHost();
  const thread = host.spawn({ filename: ECHO.href });
  await thread.ready;
  thread.postMessage("garbage");
  for (
    let attempt = 0;
    attempt < 100 && !logs.some((l) => l.includes("invalid frame"));
    attempt += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(logs.some((line) => line.includes("invalid frame")));
  assert.equal(thread.state, "running");
  thread.terminate();
  await thread.exited;
  host.dispose();
});

test("ready 之前崩溃：ready reject，exited 带非零码", async () => {
  const { host, logs } = createHost();
  const thread = host.spawn({ filename: CRASH.href });
  await assert.rejects(() => thread.ready, /crash on load/);
  const exit = await thread.exited;
  assert.notEqual(exit.code, 0);
  assert.equal(host.stats.errors >= 1, true);
  assert.ok(logs.some((line) => line.includes("crashed")));
  host.dispose();
});

test("线程上限：超过 maxThreads 抛 ERR_THREAD_LIMIT", async () => {
  const { host } = createHost({ host: { maxThreads: 1 } });
  const first = host.spawn({ filename: ECHO.href });
  await first.ready;
  assert.throws(
    () => host.spawn({ filename: ECHO.href }),
    (error) => error.code === "ERR_THREAD_LIMIT",
  );
  first.terminate();
  await first.exited;
  // 回收之后可以再起。
  const again = host.spawn({ filename: ECHO.href });
  await again.ready;
  again.terminate();
  await again.exited;
  host.dispose();
});

test("codec：非法帧一律 null（版本/threadId/未知类型）", () => {
  assert.equal(decodeThreadFrame(null), null);
  assert.equal(decodeThreadFrame({ t: "thread-ready" }), null);
  assert.equal(
    decodeThreadFrame({ t: "thread-ready", v: THREAD_PROTOCOL_VERSION, threadId: 0 }),
    null,
  );
  assert.equal(
    decodeThreadFrame({ t: "thread-ready", v: THREAD_PROTOCOL_VERSION + 1, threadId: 1 }),
    null,
  );
  assert.equal(decodeThreadFrame({ t: "unknown", v: THREAD_PROTOCOL_VERSION, threadId: 1 }), null);
  assert.equal(
    decodeThreadFrame({ t: "thread-exit", v: THREAD_PROTOCOL_VERSION, threadId: 1, code: 1.5 }),
    null,
  );
  // 合法帧往返
  const frame = decodeThreadFrame({
    t: "thread-message",
    v: THREAD_PROTOCOL_VERSION,
    threadId: 2,
    data: { a: 1 },
  });
  assert.deepEqual(frame, {
    t: "thread-message",
    v: THREAD_PROTOCOL_VERSION,
    threadId: 2,
    data: { a: 1 },
  });
});
