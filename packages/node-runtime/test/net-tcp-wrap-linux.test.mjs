/**
 * `tcp_wrap` 在目标平台 linux（浏览器 Worker 里 `process.platform === "linux"`）下的冒烟。
 * net.js 里有 `isWindows/isLinux` 分支（DNS hints、监听回退、默认主机名），这里固定 linux 分支。
 * 单独成文件：一个进程只保留一个全局 `internalBinding`，不同平台的运行时不能塞进同一文件。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createCapdTransport } from "../src/net/capd-transport.ts";
import { createNetworkRouter, installNetworkRouter } from "../src/net/router.ts";
import { createCapdFsHost } from "../src/fs-capd.ts";
import { createNodeRuntime } from "../src/index.ts";
import { createHostTransport } from "./host-fs.mjs";
import { createMockCapdBridge, onceEvent, waitUntil } from "./net-capd-mock.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: "linux" },
  fs: createCapdFsHost(createHostTransport()),
});
const net = runtime.require("node:net");
const dns = runtime.require("node:dns");

test("linux 平台：server.listen(0) + guest 回显 + net.connect 默认 host=localhost", async (t) => {
  const bridge = createMockCapdBridge();
  const transport = createCapdTransport({
    control: bridge.control,
    openData: bridge.openData,
    acceptWaitMs: 5,
  });
  const router = createNetworkRouter({ guest: transport });
  const uninstall = installNetworkRouter(router);
  t.after(() => {
    uninstall();
    bridge.close();
  });

  // net.connect 默认 host 是 localhost → 走 dns.lookup（linux 上 hints=ADDRCONFIG）→ 127.0.0.1
  const [lookupError, address, family] = await new Promise((resolve) => {
    dns.lookup("localhost", (error, addr, fam) => resolve([error, addr, fam]));
  });
  assert.equal(lookupError, null);
  assert.equal(address, "127.0.0.1");
  assert.equal(family, 4);

  const connections = [];
  const server = net.createServer((socket) => {
    connections.push(socket);
    // 对端 destroy（RST）在真 Node 里也是 server socket 的 'error'；不监听会成为
    // 未捕获异常（测试收尾阶段尤其容易踩到）。
    socket.on("error", () => {});
    socket.on("data", (chunk) => socket.write(`echo:${chunk.toString()}`));
  });
  const listening = onceEvent(server, "listening");
  server.listen(0);
  await listening;
  const serverAddress = server.address();
  assert.equal(serverAddress.family, "IPv4");
  assert.ok(serverAddress.port > 0);

  // 入站：guest 进程写 → server 回显 → guest 读到
  const guest = bridge.guestConnect(serverAddress.port);
  guest.remote.write("linux");
  await waitUntil(
    () => guest.remote.bytes.toString() === "echo:linux",
    2000,
    "guest 收到 server 回显",
  );

  // 出站默认 host：net.connect({port}) 省略 host → localhost → dns.lookup → 127.0.0.1
  const socket = net.connect({ port: serverAddress.port });
  socket.on("error", () => {}); // destroy 收尾时对端 RST 会以 'error' 形式出现
  await onceEvent(socket, "connect");
  assert.equal(socket.remoteAddress, "127.0.0.1");
  socket.destroy();

  const closed = onceEvent(server, "close");
  for (const connection of connections) connection.destroy();
  server.close();
  await closed;
});
