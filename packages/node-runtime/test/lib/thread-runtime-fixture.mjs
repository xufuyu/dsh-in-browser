/**
 * `createThreadRuntime` 的测试线程脚本：Node 原生 worker_threads 里跑我们的线程运行时。
 *
 * 用 TS 源码直接 import（Node 24 类型剥离；与 node-runtime 单测的其它 .ts 导入一致）。
 * 线程脚本应答：echo / exit(ThreadExitSignal) / boom(普通错误)。
 */
import { parentPort } from "node:worker_threads";

import { createThreadRuntime } from "../../src/thread-runtime.ts";
import { ThreadExitSignal } from "../../src/thread-environment.ts";
import { createNodeMessagePort, nodeMessagePortEndpoint } from "../../src/node-message-port.ts";

if (parentPort === null) throw new Error("thread-runtime-fixture must run inside a worker");

const runtime = createThreadRuntime({
  endpoint: {
    postMessage: (message, transfer = []) => parentPort.postMessage(message, transfer),
    // 端口必须走 onmessage（MessageEvent 带 ports）；`on("message")` 会丢掉转移端口。
    onMessage: (listener) => {
      parentPort.onmessage = (event) => listener(event.data, event.ports ?? []);
    },
    close: () => parentPort.close(),
  },
  wrapPort: (native) => createNodeMessagePort(nodeMessagePortEndpoint(native)),
  main(context) {
    // workerData 来自 host 的 init 帧（不是 Node 的 Worker 构造参数）。
    const marker = context.workerData?.marker ?? null;
    const bootTag = context.boot?.tag ?? null;
    if (context.initPorts.length > 0) {
      const port = createNodeMessagePort(nodeMessagePortEndpoint(context.initPorts[0]));
      port.on("message", (message) => port.postMessage({ viaInitPort: message }));
    }
    context.parentPort.on("message", (value, ports) => {
      if (value === "exit") throw new ThreadExitSignal(3);
      if (value === "close") throw new ThreadExitSignal(0);
      if (value === "boom") throw new Error("thread boom");
      if (value === "stdout") {
        context.writeStdout("out-hello");
        context.writeStderr("err-hello");
        return;
      }
      if (value === "port-echo" && ports !== undefined && ports.length > 0) {
        const port = ports[0];
        port.on("message", (message) => port.postMessage({ pong: message }));
        return;
      }
      context.parentPort.postMessage({
        echo: value,
        threadId: context.threadId,
        marker,
        bootTag,
        initPorts: context.initPorts.length,
        filename: context.filename,
        cwd: context.environment.cwd,
        pid: context.environment.pid,
        hostId: context.environment.hostId,
        envHome: context.environment.env.DSH_HOME,
      });
    });
  },
});
runtime.start();
