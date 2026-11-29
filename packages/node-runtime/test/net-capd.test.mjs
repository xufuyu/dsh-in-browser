/**
 * `createCapdTransport`：capd 桥控制面/数据面协议的单测（mock capd，不跑真 guest）。
 * 契约：`/tcp-connect` 拿 token → 数据面首帧 `token\n` → `OK\n` 后是裸字节流；失败帧与控制面
 * 错误映射成 Node errno；listen/accept/unlisten 同步 bind + 长轮询；端口冲突是真实 EADDRINUSE。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createCapdTransport } from "../src/net/capd-transport.ts";
import { createMockCapdBridge, waitUntil } from "./net-capd-mock.mjs";

const newBridge = (options) => {
  const bridge = createMockCapdBridge(options);
  const transport = createCapdTransport({
    control: bridge.control,
    openData: bridge.openData,
    acceptWaitMs: options?.acceptWaitMs ?? 5,
    handshakeTimeoutMs: options?.handshakeTimeoutMs ?? 200,
  });
  return { bridge, transport };
};

/** 消费一条 transport 流（挂 data + resume；返回累计文本）。 */
const consume = (stream) => {
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  stream.resume();
  return {
    get text() {
      return Buffer.concat(chunks).toString();
    },
    get bytes() {
      return Buffer.concat(chunks);
    },
  };
};

test("connect：控制面 /tcp-connect + 数据面 token 握手 + 双向字节", async () => {
  const { bridge, transport } = newBridge();
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  assert.equal(listener.address, "127.0.0.1");
  assert.ok(listener.port > 0);

  const stream = await transport.connect("127.0.0.1", listener.port);
  const received = consume(stream);
  const connection = bridge.connections.at(-1);
  assert.ok(connection, "控制面应建立一条连接");
  const guest = connection.guestServer;

  const connectRequest = bridge.requests.find((request) => request.path === "/tcp-connect");
  assert.deepEqual(connectRequest.body, {
    host: "127.0.0.1",
    port: listener.port,
    timeoutMs: 5000,
    noDelay: true,
  });
  assert.equal(stream.remoteAddress, "127.0.0.1");
  assert.equal(stream.remotePort, listener.port);

  // Node → guest
  stream.write(Buffer.from("ping"));
  await guest.waitForBytes(4);
  assert.equal(guest.bytes.toString(), "ping");

  // guest → Node
  guest.write("pong");
  await waitUntil(() => received.text === "pong", 2000, "Node 收到 pong");
  assert.equal(received.text, "pong");

  // 半关闭：Node end() → guest 读到 EOF，反向仍可写
  stream.end();
  await waitUntil(() => guest.ended, 2000, "guest 读到 FIN");
  guest.write("after-eof");
  await waitUntil(() => received.text === "pongafter-eof", 2000, "半关闭后仍收到 guest 数据");

  guest.end();
  await waitUntil(() => stream.readableEnded === true, 2000, "Node 读到 EOF");
  stream.destroy();
  transport.close();
  bridge.close();
});

test("握手：OK 行与首批载荷同包时不丢载荷（服务器 accept 方向）", async () => {
  const { bridge, transport } = newBridge();
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  const guest = bridge.guestConnect(listener.port);
  // guest 在 accept/数据面 attach 之前就发数据：capd 会把它和 OK\n 放进同一个 vsock 包。
  guest.remote.write("GET / HTTP/1.1\r\n\r\n");

  const accepted = await transport.accept(listener);
  assert.ok(accepted, "accept 应拿到连接");
  const received = consume(accepted);
  await waitUntil(
    () => received.text === "GET / HTTP/1.1\r\n\r\n",
    2000,
    "握手前到达的首批载荷不应丢失",
  );
  assert.equal(accepted.remoteAddress, "127.0.0.1");
  assert.ok(typeof accepted.remotePort === "number");

  accepted.write(Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
  await guest.remote.waitForBytes(19);
  assert.equal(guest.remote.bytes.toString(), "HTTP/1.1 200 OK\r\n\r\n");

  accepted.destroy();
  transport.close();
  bridge.close();
});

test("错误映射：ECONNREFUSED / ETIMEDOUT / 握手 ERR 帧 / 控制面 500", async () => {
  const { bridge, transport } = newBridge();

  // 1) 没人监听 → capd 返回 ECONNREFUSED
  await assert.rejects(transport.connect("127.0.0.1", 39999), (error) => {
    assert.equal(error.code, "ECONNREFUSED");
    assert.match(error.message, /capd tcp bridge: \/tcp-connect failed/u);
    return true;
  });

  // 2) 控制面直接给 ETIMEDOUT
  bridge.connectError = { code: "ETIMEDOUT", message: "connection timed out" };
  await assert.rejects(
    transport.connect("127.0.0.1", 39999),
    (error) => error.code === "ETIMEDOUT",
  );

  // 3) 未知 token：数据面回 ERR 帧（capd 真实行为）
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  const badOpenData = async () => {
    const { Duplex } = await import("node:stream");
    const channel = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        if (String(chunk).includes("\n")) {
          this.push(Buffer.from("ERR ENOENT token not found\n"));
          this.push(null);
        }
        callback();
      },
    });
    return channel;
  };
  const badTransport = createCapdTransport({
    control: {
      request: async (request) => {
        if (request.path === "/tcp-connect") {
          return { status: 200, body: { token: "deadbeef", localPort: 1234 } };
        }
        return { status: 200, body: { listener: 1, port: listener.port, address: "127.0.0.1" } };
      },
      requestSync: (request) => ({
        status: 200,
        body: { listener: 1, port: 6001, address: "127.0.0.1" },
      }),
    },
    openData: badOpenData,
    handshakeTimeoutMs: 200,
  });
  await assert.rejects(badTransport.connect("127.0.0.1", 6001), (error) => {
    assert.equal(error.code, "ENOENT");
    assert.match(error.message, /data plane handshake failed/u);
    return true;
  });

  // 4) 握手超时
  const silentOpenData = async () => {
    const { Duplex } = await import("node:stream");
    return new Duplex({
      read() {},
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
  };
  const silentTransport = createCapdTransport({
    control: {
      request: async () => ({ status: 200, body: { token: "cafebabe" } }),
    },
    openData: silentOpenData,
    handshakeTimeoutMs: 10,
  });
  await assert.rejects(silentTransport.connect("127.0.0.1", 6002), (error) => {
    assert.equal(error.code, "ETIMEDOUT");
    assert.match(error.message, /data plane handshake timed out/u);
    return true;
  });

  // 5) 坏握手帧
  const listener2 = transport.listen({ host: "127.0.0.1", port: 0 });
  bridge.corruptHandshakeOnce = true;
  await assert.rejects(transport.connect("127.0.0.1", listener2.port), (error) => {
    assert.equal(error.code, "EINVAL");
    return true;
  });

  transport.close();
  bridge.close();
});

test("listen：真实 EADDRINUSE，且没有同步控制面时诚实报不可用", async () => {
  const { bridge, transport } = newBridge();
  const first = transport.listen({ host: "127.0.0.1", port: 0 });
  assert.throws(
    () => transport.listen({ host: "127.0.0.1", port: first.port }),
    (error) => {
      assert.equal(error.code, "EADDRINUSE");
      return true;
    },
  );

  const asyncOnly = createCapdTransport({
    control: { request: async () => ({ status: 200, body: {} }) },
    openData: async () => {
      throw new Error("not used");
    },
  });
  assert.throws(
    () => asyncOnly.listen({ port: 0 }),
    (error) => {
      assert.equal(error.code, "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
      assert.match(error.message, /requestSync/u);
      return true;
    },
  );
  transport.close();
  bridge.close();
});

test("accept：长轮询超时返回 null；unlisten 后 listener.closed", async () => {
  const { bridge, transport } = newBridge({ acceptWaitMs: 5 });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  const started = Date.now();
  const timedOut = await transport.accept(listener);
  assert.equal(timedOut, null);
  assert.ok(Date.now() - started >= 3, "应等过 waitMs");

  const pending = transport.accept(listener);
  await waitUntil(() => bridge.listeners.size === 1, 1000, "listener 注册");
  transport.unlisten(listener);
  assert.equal(listener.closed, true);
  assert.equal(await pending, null);
  assert.equal(await transport.accept(listener), null);

  const stats = await transport.tcpStats();
  assert.equal(stats.dataPort, 43111);
  assert.equal(transport.stats.listeners, 0);
  transport.close();
  bridge.close();
});

test("close：销毁存活数据流并 unlisten 全部 listener", async () => {
  const { bridge, transport } = newBridge();
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  const stream = await transport.connect("127.0.0.1", listener.port);
  assert.equal(transport.stats.liveStreams, 1);
  transport.close();
  await waitUntil(() => transport.stats.liveStreams === 0, 1000, "存活流被销毁");
  assert.equal(listener.closed, true);
  await assert.rejects(transport.connect("127.0.0.1", listener.port), (error) => {
    assert.equal(error.code, "ERR_TRANSPORT_CLOSED");
    return true;
  });
  bridge.close();
});

test("resolve：只认 localhost/IP 字面量，其余诚实报 ENOTFOUND", async () => {
  const { transport, bridge } = newBridge();
  assert.deepEqual(await transport.resolve("localhost"), ["127.0.0.1"]);
  assert.deepEqual(await transport.resolve("127.0.0.1"), ["127.0.0.1"]);
  assert.deepEqual(await transport.resolve("::1"), ["::1"]);
  await assert.rejects(transport.resolve("example.com"), (error) => error.code === "ENOTFOUND");
  transport.close();
  bridge.close();
});
