/**
 * `ThreadHost` 单测用的线程脚本（Node 原生 `worker_threads`，不是我们的假面）。
 *
 * 按 `thread-message-codec` 的协议应答：ready / echo / exit / error / terminate。
 * 只用于测试 host 的帧路由与生命周期，不加载 Node 运行时。
 */
import { parentPort } from "node:worker_threads";

if (parentPort === null) throw new Error("thread-echo-worker must run inside a worker");

parentPort.on("message", (message) => {
  const v = message.v;
  const threadId = message.threadId;
  switch (message.t) {
    case "thread-init":
      parentPort.postMessage({ t: "thread-ready", v, threadId });
      return;
    case "thread-message": {
      const data = message.data;
      if (data === "exit") {
        parentPort.postMessage({ t: "thread-exit", v, threadId, code: 7 });
        // 线程自己的收尾：真线程里脚本跑完就退出；测试脚本有常驻监听，必须显式 exit。
        process.exit(7);
        return;
      }
      if (data === "throw") {
        parentPort.postMessage({ t: "thread-error", v, threadId, message: "boom" });
        return;
      }
      if (data === "garbage") {
        parentPort.postMessage({ t: "not-a-frame" });
        return;
      }
      parentPort.postMessage({ t: "thread-message", v, threadId, data: { echo: data } });
      return;
    }
    case "thread-terminate":
      process.exit(message.code ?? 1);
      return;
    default:
      return;
  }
});
