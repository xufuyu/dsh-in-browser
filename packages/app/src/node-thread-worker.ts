/**
 * 浏览器线程 Worker 入口（`new Worker(new URL("./node-thread-worker.ts", import.meta.url), {type:"module"})`）。
 *
 * 这个文件只做"接线"：init 帧 → capability transport → 线程里的 Node 运行时 → 跑线程入口。
 * 线程生命周期、消息路由、退出/错误帧都在 `@dshweb/node-runtime` 的 `createThreadRuntime`
 * 里（Node 单测已覆盖），这里不重复实现。
 *
 * 约定（宿主与线程共享）：
 * - `boot`：`{ assets: { index, nodeLib }, tree? }`（见 `thread-bootstrap.ts` 的约定）；
 * - `initPorts[0]`：capability transport 端口（宿主 broker 已注册 lane）；
 * - 线程脚本的 stdout/stderr 走 `thread-stdout` 帧，由 host-worker 写自己的输出。
 */
import { attachDshCapabilityClient } from "@dshweb/runtime/capability/dsh-client";
import {
  bootstrapThreadRuntime,
  browserMessagePortEndpoint,
  browserThreadSelfEndpoint,
  createNodeMessagePort,
  createThreadRuntime,
  neutralizeWorkerGlobals,
  type BrowserMessagePortLike,
  type BrowserThreadScopeLike,
  type CapabilitySyncTransport,
} from "@dshweb/node-runtime";

const scope = self as unknown as BrowserThreadScopeLike;

const thread = createThreadRuntime({
  endpoint: browserThreadSelfEndpoint(scope),
  wrapPort: (native) =>
    createNodeMessagePort(browserMessagePortEndpoint(native as BrowserMessagePortLike)),
  main: async (context) => {
    const transportPort = context.initPorts[0];
    if (transportPort === undefined) {
      throw Object.assign(new Error("thread init frame is missing the capability transport port"), {
        code: "EINVAL",
      });
    }
    const client = attachDshCapabilityClient(transportPort as unknown as MessagePort, {
      // 线程各占一条 lane：与子进程同尺寸（1 MiB），不复制 DSH 主客户端的 8 MiB。
      dataBytes: 1024 * 1024,
    });
    const wrapPort = (native: unknown): ReturnType<typeof createNodeMessagePort> =>
      createNodeMessagePort(browserMessagePortEndpoint(native as BrowserMessagePortLike));
    const boot = bootstrapThreadRuntime({
      boot: context.boot as Parameters<typeof bootstrapThreadRuntime>[0]["boot"],
      transport: client as unknown as CapabilitySyncTransport,
      environment: context.environment,
      entry: context.filename,
      ...(context.eval === true ? { eval: true } : {}),
      threadId: context.threadId,
      writeStdout: context.writeStdout,
      writeStderr: context.writeStderr,
      workerThreads: {
        isMainThread: false,
        threadId: context.threadId,
        threadName: `node-thread-${String(context.threadId)}`,
        workerData: context.workerData,
        parentPort: context.parentPort,
        createMessageChannel: () => {
          const channel = new MessageChannel();
          return {
            port1: createNodeMessagePort(
              browserMessagePortEndpoint(channel.port1 as unknown as BrowserMessagePortLike),
            ),
            port2: createNodeMessagePort(
              browserMessagePortEndpoint(channel.port2 as unknown as BrowserMessagePortLike),
            ),
          };
        },
        wrapPort,
      },
    });
    await boot.runEntry();
  },
});

// 把浏览器 Worker 的 `postMessage`/`onmessage` 让给用户脚本（Emscripten pthread glue 需要用
// `worker_threads.parentPort`，且只在 `!globalThis.postMessage` 时才绑定父端口）。
neutralizeWorkerGlobals(scope);
thread.start();
