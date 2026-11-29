/**
 * 本地 wisp 服务器的协议测试：裸 WebSocket 帧验证握手（stream 0 CONTINUE）与
 * CONNECT/DATA/CLOSE、运行时自己的 `createWispClient` 做一次真实回显、`--allow` 白名单
 * 拒绝未授权目标。不依赖外网：目标 TCP 服务就在测试进程里。
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import { WebSocket } from "ws";

import { createWispClient } from "../../node-runtime/src/net/wisp.ts";
import { startWispServer } from "../src/wisp-server.mjs";

const HEADER = 5;

const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${label}`)), ms)),
  ]);

/** 本地回显服务器（测试目标）。 */
async function startEchoServer() {
  const server = createServer((socket) => {
    socket.on("data", (chunk) => socket.write(chunk));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    port: address.port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** 收集 wisp 包（按流 id 过滤）。 */
function collectPackets(ws) {
  const packets = [];
  const waiters = [];
  ws.on("message", (data, isBinary) => {
    if (!isBinary) return;
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (bytes.length < HEADER) return;
    const packet = {
      type: bytes[0],
      id: bytes.readUInt32LE(1),
      payload: bytes.subarray(HEADER),
    };
    packets.push(packet);
    for (const waiter of [...waiters]) {
      if (waiter.match(packet)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(packet);
      }
    }
  });
  return {
    packets,
    next(match, ms = 2000) {
      const existing = packets.find(match);
      if (existing !== undefined) {
        packets.splice(packets.indexOf(existing), 1);
        return Promise.resolve(existing);
      }
      return withTimeout(
        new Promise((resolve) => waiters.push({ match, resolve })),
        ms,
        "waiting for wisp packet",
      );
    },
  };
}

const packet = (type, id, payload) => {
  const frame = Buffer.alloc(HEADER + (payload?.length ?? 0));
  frame[0] = type;
  frame.writeUInt32LE(id, 1);
  if (payload !== undefined) frame.set(payload, HEADER);
  return frame;
};

test("裸协议：握手 + CONNECT + DATA 回显 + CLOSE", async () => {
  const echo = await startEchoServer();
  const wisp = await startWispServer({ port: 0 });
  const ws = new WebSocket(wisp.url);
  try {
    const received = collectPackets(ws);
    const handshake = await received.next((item) => item.type === 0x03 && item.id === 0);
    assert.equal(handshake.payload.readUInt32LE(0), 64);

    const connectPayload = Buffer.alloc(3 + "127.0.0.1".length);
    connectPayload[0] = 1;
    connectPayload.writeUInt16LE(echo.port, 1);
    connectPayload.set(Buffer.from("127.0.0.1"), 3);
    ws.send(packet(0x01, 1, connectPayload));

    ws.send(packet(0x02, 1, Buffer.from("hello wisp")));
    const echoed = await received.next(
      (item) => item.type === 0x02 && item.id === 1 && item.payload.length > 0,
    );
    assert.equal(echoed.payload.toString("utf8"), "hello wisp");

    ws.send(packet(0x04, 1, Buffer.from([0x02])));
  } finally {
    ws.close();
    await wisp.close();
    await echo.close();
  }
});

test("运行时客户端集成：createWispClient 经本地 wisp 访问 TCP 回显", async () => {
  const echo = await startEchoServer();
  const wisp = await startWispServer({ port: 0 });
  const client = createWispClient({ servers: wisp.url, retryDelayMs: 0, handshakeTimeoutMs: 3000 });
  try {
    const chunks = [];
    const closed = new Promise((resolve) => {
      const stream = client.connect("127.0.0.1", echo.port, {
        onData(chunk) {
          chunks.push(Buffer.from(chunk));
          if (chunks.reduce((sum, part) => sum + part.length, 0) >= 9) {
            stream.close();
            resolve();
          }
        },
        onClose(error) {
          resolve(error);
        },
      });
      stream.write(Buffer.from("ping wisp"));
    });
    await withTimeout(closed, 4000, "wisp client echo");
    assert.equal(Buffer.concat(chunks).toString("utf8"), "ping wisp");
  } finally {
    client.close();
    await wisp.close();
    await echo.close();
  }
});

test("--allow 白名单：未授权目标返回 BLOCKED_BY_PROXY", async () => {
  const echo = await startEchoServer();
  const wisp = await startWispServer({ port: 0, allow: ["example.com"] });
  const ws = new WebSocket(wisp.url);
  try {
    const received = collectPackets(ws);
    await received.next((item) => item.type === 0x03 && item.id === 0);
    const connectPayload = Buffer.alloc(3 + "127.0.0.1".length);
    connectPayload[0] = 1;
    connectPayload.writeUInt16LE(echo.port, 1);
    connectPayload.set(Buffer.from("127.0.0.1"), 3);
    ws.send(packet(0x01, 1, connectPayload));
    const close = await received.next((item) => item.type === 0x04 && item.id === 1);
    assert.equal(close.payload[0], 0x48);
  } finally {
    ws.close();
    await wisp.close();
    await echo.close();
  }
});
