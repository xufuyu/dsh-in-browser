/**
 * 线程启动器测试脚本：真 Node 线程里 bootstrapThreadRuntime + runEntry。
 *
 * 两种入口（由宿主用 `workerData.mode` 选）：
 * - 默认：写一个 `entry.cjs` 文件，走 `loader.loadEntry`；
 * - `mode: "eval"`：`entry` 直接是源码、`eval: true`（Node 的 `new Worker(code, {eval:true})`）。
 *
 * 资产从 vendor 读，fs 用宿主 transport；stdout 走我们给它的 writeStdout，最后把结果回传宿主。
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel, parentPort, workerData } from "node:worker_threads";

import { bootstrapThreadRuntime } from "../../src/thread-bootstrap.ts";
import { createNodeMessagePort, nodeMessagePortEndpoint } from "../../src/node-message-port.ts";
import { createHostTransport } from "./host-transport.ts";

const vendor = join(import.meta.dirname, "..", "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

const dir = mkdtempSync(join(tmpdir(), "dshweb-thread-boot-"));
const evalMode = workerData?.mode === "eval";

const fileEntryLines = [
  'const { readFileSync } = require("node:fs");',
  'const wt = require("node:worker_threads");',
  "const own = readFileSync(__filename);",
  "wt.parentPort.postMessage({ fromEntry: wt.workerData });",
  "process.stdout.write(JSON.stringify({",
  "  threadId: process.threadId,",
  "  isMainThread: process.isMainThread,",
  "  cwd: process.cwd(),",
  "  envTag: process.env.TAG,",
  "  ownBytes: own.length,",
  "  wt: {",
  "    isMainThread: wt.isMainThread,",
  "    threadId: wt.threadId,",
  "    threadName: wt.threadName,",
  "    workerData: wt.workerData,",
  "    hasParentPort: wt.parentPort !== null,",
  "    hasWorker: typeof wt.Worker,",
  "    hasMessageChannel: typeof wt.MessageChannel,",
  "  },",
  "}));",
];

/** eval 入口的源码：它自己就是线程主模块（`__filename` 是 `[worker eval]`）。 */
const evalEntryLines = [
  'const wt = require("node:worker_threads");',
  "wt.parentPort.postMessage({ fromEval: {",
  "  workerData: wt.workerData,",
  "  filename: __filename,",
  "  dirname: __dirname,",
  "  isMainThread: process.isMainThread,",
  "  threadId: wt.threadId,",
  "} });",
  "process.stdout.write(JSON.stringify({ evalRan: true, hasParent: wt.parentPort !== null }));",
];

let entry;
if (evalMode) {
  entry = evalEntryLines.join("\n");
} else {
  entry = join(dir, "entry.cjs");
  writeFileSync(entry, fileEntryLines.join("\n"));
}

// 线程侧的 parentPort：Node MessageChannel 的 port1（port2 留给夹具收消息）。
const wtChannel = new MessageChannel();
const threadParentPort = createNodeMessagePort(nodeMessagePortEndpoint(wtChannel.port1));
const received = [];
wtChannel.port2.on("message", (message) => received.push(message));

const out = [];
const boot = bootstrapThreadRuntime({
  boot: { assets: { index, nodeLib: bytes } },
  transport: createHostTransport(),
  environment: { cwd: dir, env: { TAG: "boot-1" }, execArgv: [], pid: 42, hostId: "h" },
  entry,
  ...(evalMode ? { eval: true } : {}),
  threadId: 7,
  workerThreads: {
    isMainThread: false,
    threadId: 7,
    threadName: "node-thread-7",
    workerData: { marker: "thread-wd" },
    parentPort: threadParentPort,
    createMessageChannel: () => {
      const channel = new MessageChannel();
      return {
        port1: createNodeMessagePort(nodeMessagePortEndpoint(channel.port1)),
        port2: createNodeMessagePort(nodeMessagePortEndpoint(channel.port2)),
      };
    },
    wrapPort: (native) => createNodeMessagePort(nodeMessagePortEndpoint(native)),
  },
  writeStdout: (chunk) =>
    out.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)),
  writeStderr: () => {},
});
try {
  await boot.runEntry();
  // 等端口投递一拍（线程脚本 postMessage 是异步的）。
  await new Promise((resolve) => setTimeout(resolve, 20));
  parentPort.postMessage({ ok: true, out: out.join(""), received, cwd: dir });
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error), out: out.join("") });
}
