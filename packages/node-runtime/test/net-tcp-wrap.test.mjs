/**
 * `tcp_wrap` 端到端单测：真的 Node 24 `lib/net.js` 跑在 capd 桥 mock 上。
 * 链路是 `node:net` → `internalBinding('tcp_wrap')`（src/net/tcp-wrap.ts）→ NetworkRouter
 * → CapdTransport → mock capd 控制面/数据面；这里过了，`net.connect`/`net.Server` 就是 Node 语义。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createCapdTransport } from "../src/net/capd-transport.ts";
import { createNetworkRouter, installNetworkRouter } from "../src/net/router.ts";
import { transportError } from "../src/net/transport.ts";
import { createCapdFsHost } from "../src/fs-capd.ts";
import { createNodeRuntime } from "../src/index.ts";
import { createHostTransport } from "./host-fs.mjs";
import { createMockCapdBridge, onceEvent, waitUntil } from "./net-capd-mock.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

/** net/tls 的 lib 在加载期就要 fs binding 里的 writeBuffer（`internal/net`）。 */
const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform },
  fs: createCapdFsHost(createHostTransport()),
});
const net = runtime.require("node:net");
const dns = runtime.require("node:dns");

/** 每个用例独立的 mock capd + transport + router，用完自动卸载。 */
const withNetwork = (t, options = {}) => {
  const bridge = createMockCapdBridge(options);
  const transport = createCapdTransport({
    control: bridge.control,
    openData: bridge.openData,
    acceptWaitMs: options.acceptWaitMs ?? 5,
    handshakeTimeoutMs: 500,
  });
  const router = createNetworkRouter({ guest: transport, external: options.external });
  const uninstall = installNetworkRouter(router);
  t.after(() => {
    uninstall();
    bridge.close();
  });
  return { bridge, transport, router };
};

/** 收集一个 socket 的 data 文本。 */
const collect = (socket) => {
  const chunks = [];
  socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  return {
    get text() {
      return Buffer.concat(chunks).toString();
    },
  };
};

test("tcp 句柄的 getAsyncId 稳定：net.Socket 的 async id 是句柄属性，不是计数器", async (t) => {
  const { transport } = withNetwork(t);
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  const socket = net.connect({ host: "127.0.0.1", port: listener.port });
  socket.on("error", () => {});
  await onceEvent(socket, "connect");
  const handle = socket._handle;
  assert.equal(typeof handle.getAsyncId, "function");
  const first = handle.getAsyncId();
  assert.equal(typeof first, "number");
  assert.equal(handle.getAsyncId(), first);
  const closed = onceEvent(socket, "close");
  socket.destroy();
  await closed;
});

test("net.connect：双向数据 + 半关闭（Node end → guest EOF，反向仍可写）", async (t) => {
  const { bridge, transport } = withNetwork(t);
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });

  const socket = net.connect({ host: "127.0.0.1", port: listener.port });
  const received = collect(socket);
  await onceEvent(socket, "connect");
  assert.equal(socket.connecting, false);
  assert.equal(socket.remoteAddress, "127.0.0.1");
  assert.equal(socket.remotePort, listener.port);

  const connection = bridge.connections.at(-1);
  assert.ok(connection, "guest 侧应看到一条连接");
  const guest = connection.guestServer;

  socket.write("ping");
  await guest.waitForBytes(4);
  assert.equal(guest.bytes.toString(), "ping");

  guest.write("pong");
  await waitUntil(() => received.text === "pong", 2000, "socket 收到 pong");

  // 半关闭：socket.end() 发 FIN → guest 读到 EOF；反向 guest 还能写，socket 还能读。
  const guestEnded = onceEvent(guest, "end");
  socket.end();
  await guestEnded;
  guest.write("after-fin");
  await waitUntil(() => received.text === "pongafter-fin", 2000, "FIN 之后仍能收到 guest 数据");

  // guest 收尾 → socket end/close
  const closed = onceEvent(socket, "close");
  guest.end();
  await closed;
  assert.equal(socket.destroyed, true);
});

test("同运行时间回环：net.connect 连到自己 net.Server（双向经 mock capd 中转）", async (t) => {
  withNetwork(t);
  const server = net.createServer((socket) => {
    socket.on("error", () => {}); // destroy 对应 RST：真 Node 里也会给 server socket 发 ECONNRESET
    socket.on("data", (chunk) => socket.write(`srv:${chunk.toString()}`));
  });
  const listening = onceEvent(server, "listening");
  server.listen(0);
  await listening;

  const client = net.connect({ host: "127.0.0.1", port: server.address().port });
  const received = collect(client);
  await onceEvent(client, "connect");
  client.write("hi");
  await waitUntil(() => received.text === "srv:hi", 2000, "client 收到自己 server 的回显");

  const closed = onceEvent(server, "close");
  client.destroy();
  server.close();
  await closed;
});

test("net.Server.listen(0)/address()/connection 回环 + EADDRINUSE + close", async (t) => {
  const { bridge } = withNetwork(t);
  const connections = [];
  const server = net.createServer((socket) => {
    // 收尾 destroy 对应 RST：真 Node 里 server socket 也会收到 'error'（ECONNRESET）。
    socket.on("error", () => {});
    connections.push(socket);
  });
  const listening = onceEvent(server, "listening");
  server.listen(0);
  await listening;

  const address = server.address();
  assert.equal(address.family, "IPv4");
  // Node 的 listen(0) 不给 host：先试 `::`（我们诚实报 ENOTSUP），再回退 `0.0.0.0`。
  // 这里如实回报 0.0.0.0，不改写成 127.0.0.1（改回去会伪造 server.address()）。
  assert.equal(address.address, "0.0.0.0");
  assert.ok(address.port > 0, "listen(0) 应拿到 capd/guest 分配的真实端口");
  assert.equal(server.listening, true);

  const guest = bridge.guestConnect(address.port);
  await waitUntil(() => connections.length === 1, 2000, "server 收到 connection");
  const socket = connections[0];
  const received = collect(socket);
  assert.equal(socket.remoteAddress, "127.0.0.1");

  guest.remote.write("hello-from-guest");
  await waitUntil(
    () => received.text === "hello-from-guest",
    2000,
    "server socket 收到 guest 数据",
  );
  socket.write("hello-from-node");
  await guest.remote.waitForBytes(15);
  assert.equal(guest.remote.bytes.toString(), "hello-from-node");

  // 端口冲突：真实 EADDRINUSE（capd 的 /tcp-listen 在 guest 里真 bind）
  const second = net.createServer();
  const secondError = onceEvent(second, "error");
  second.listen(address.port, "127.0.0.1");
  const [error] = await secondError;
  assert.equal(error.code, "EADDRINUSE");
  assert.match(error.message, /listen EADDRINUSE/u);
  assert.equal(second.listening, false);

  // 关闭：先断干净连接，server close 才完成
  const closed = onceEvent(server, "close");
  socket.destroy();
  server.close();
  await closed;
  assert.equal(server.listening, false);
  // 端口释放：guest 再连会 ECONNREFUSED
  assert.throws(
    () => bridge.guestConnect(address.port),
    (err) => err.code === "ECONNREFUSED",
  );
});

test("net.Server：多条连接各自独立 + 长轮询 accept 不串线", async (t) => {
  const { bridge } = withNetwork(t);
  const connections = [];
  const server = net.createServer((socket) => {
    socket.on("error", () => {}); // 收尾 destroy 的 RST
    const received = collect(socket);
    socket.on("data", () => socket.write(`echo:${received.text}`));
    connections.push(socket);
  });
  const listening = onceEvent(server, "listening");
  server.listen(0, "localhost");
  await listening;

  const guests = [
    bridge.guestConnect(server.address().port),
    bridge.guestConnect(server.address().port),
  ];
  await waitUntil(() => connections.length === 2, 2000, "两条 connection");
  const replies = connections.map((socket) => collect(socket));
  guests[0].remote.write("one");
  guests[1].remote.write("two");
  await waitUntil(() => guests[0].remote.bytes.toString() === "echo:one", 2000, "第一条回显");
  await waitUntil(() => guests[1].remote.bytes.toString() === "echo:two", 2000, "第二条回显");

  const closed = onceEvent(server, "close");
  for (const socket of connections) socket.destroy();
  server.close();
  await closed;
});

test("错误码：ECONNREFUSED / ETIMEDOUT 经 net.Socket 'error' 事件上报", async (t) => {
  const { bridge } = withNetwork(t);

  const refused = net.connect({ host: "127.0.0.1", port: 39999 });
  const [refusedError] = await onceEvent(refused, "error");
  assert.equal(refusedError.code, "ECONNREFUSED");
  // ExceptionWithHostPort 的形状：code/errno/syscall/address/port
  assert.equal(refusedError.syscall, "connect");
  assert.equal(refusedError.address, "127.0.0.1");
  assert.equal(refusedError.port, 39999);

  bridge.connectError = { code: "ETIMEDOUT", message: "connection timed out" };
  const timedOut = net.connect({ host: "127.0.0.1", port: 39998 });
  const [timeoutError] = await onceEvent(timedOut, "error");
  assert.equal(timeoutError.code, "ETIMEDOUT");

  // 连接失败之后 socket 应被销毁（与真 Node 一致）
  await onceEvent(timedOut, "close");
  assert.equal(timedOut.destroyed, true);
});

test("dns.lookup：localhost 解析到 guest 环回；外网没有 wisp 时诚实 EAI_FAIL", async (t) => {
  const { bridge, transport } = withNetwork(t);

  const [lookupError, address, family] = await new Promise((resolve) => {
    dns.lookup("localhost", (error, addr, fam) => resolve([error, addr, fam]));
  });
  assert.equal(lookupError, null);
  assert.equal(address, "127.0.0.1");
  assert.equal(family, 4);

  // net.connect(host:'localhost') 走 dns.lookup → 127.0.0.1
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  const socket = net.connect({ host: "localhost", port: listener.port });
  await onceEvent(socket, "connect");
  socket.destroy();

  // guest-only 路由：外网主机名没有解析通道 → DNS 错误（dns 回调只能带 errno，见报告已知限制）
  const internetError = await new Promise((resolve) => {
    dns.lookup("example.com", (error) => resolve(error));
  });
  assert.equal(internetError.code, "EAI_FAIL");
  assert.match(internetError.message, /getaddrinfo/u);

  // 外网 connect 也是同一结论：net.connect 先 dns.lookup，因此 error 事件是 DNS 错误
  const internetSocket = net.connect({ host: "example.com", port: 80 });
  const [internetSocketError] = await onceEvent(internetSocket, "error");
  assert.equal(internetSocketError.code, "EAI_FAIL");
  bridge.close();
});

test("dns.lookup + net.connect：配置 external 后走假 IP 路由", async (t) => {
  // 外部传输替身：resolve 给 198.18.0.x 假 IP，connect 记录"假 IP → 主机名"的反查结果。
  const { Duplex } = await import("node:stream");
  const connectCalls = [];
  const external = {
    async resolve(host) {
      connectCalls.push({ kind: "resolve", host });
      return ["198.18.1.7"];
    },
    async connect(host, port) {
      connectCalls.push({ kind: "connect", host, port });
      const duplex = new Duplex({
        read() {},
        write(_chunk, _encoding, callback) {
          callback();
        },
      });
      duplex.remoteAddress = host;
      duplex.remotePort = port;
      return duplex;
    },
    close() {},
  };
  const { transport } = withNetwork(t, { external });
  void transport;

  const [lookupError, fakeAddress] = await new Promise((resolve) => {
    dns.lookup("api.example.com", (error, addr) => resolve([error, addr]));
  });
  assert.equal(lookupError, null);
  assert.equal(fakeAddress, "198.18.1.7");
  connectCalls.length = 0; // 清掉上面显式 dns.lookup 的记录，只看 net.connect 自己的链路

  const socket = net.connect({ host: "api.example.com", port: 8443 });
  await onceEvent(socket, "connect");
  assert.deepEqual(connectCalls, [
    { kind: "resolve", host: "api.example.com" },
    { kind: "connect", host: "198.18.1.7", port: 8443 },
  ]);
  socket.destroy();
});

test("net.Server：close() 后正在长轮询的 accept 会被唤醒（不泄漏 accept 循环）", async (t) => {
  const { bridge } = withNetwork(t);
  const server = net.createServer();
  const listening = onceEvent(server, "listening");
  server.listen(0);
  await listening;
  // 等 accept 循环进入长轮询（mock waitMs=5）
  await waitUntil(() => bridge.listeners.size === 1, 1000, "listener 注册");
  const closed = onceEvent(server, "close");
  server.close();
  await closed;
  assert.equal(server.listening, false);
  assert.equal(bridge.listeners.size, 0, "capd 侧 listener 已释放");
});

test("net.connect：外网地址没有 external 传输时保留可读的 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM", async (t) => {
  // 只装 guest 传输：外网 IP 字面量应被路由层拒绝，且**不**被压成泛化的 ENOTSUP。
  withNetwork(t);
  const socket = net.connect({ host: "93.184.215.14", port: 80 });
  const [error] = await onceEvent(socket, "error");
  assert.equal(error.code, "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
  assert.match(error.message, /external transport \(wisp\)/u);
  assert.equal(socket.destroyed, true);
});

test("net.connect：wisp 不可用时保留 transport 的原文（不是假 IP 的 connect ECONNREFUSED）", async (t) => {
  // 回归：wisp 的"目标拒绝"在流上（CLOSE 0x44）出现，`connect()` 自己 reject 只可能是
  // 代理不可用。被压成 libuv errno 后，上层只剩 "connect ECONNREFUSED <假IP>:443"，
  // fetch 的回退判定（按 message 区分"代理挂了"和"目标拒绝"）就失效了。
  const external = {
    async connect() {
      throw transportError("ECONNREFUSED", 'all wisp servers are unavailable: "wss://wisp.test/"', {
        host: "93.184.215.14",
        port: 443,
        syscall: "connect",
      });
    },
    async resolve() {
      return ["198.18.0.1"];
    },
    close() {},
  };
  withNetwork(t, { external });
  const socket = net.connect({ host: "93.184.215.14", port: 443 });
  const [error] = await onceEvent(socket, "error");
  assert.equal(error.code, "ECONNREFUSED");
  assert.match(error.message, /all wisp servers are unavailable/u);
  assert.equal(socket.destroyed, true);
});
