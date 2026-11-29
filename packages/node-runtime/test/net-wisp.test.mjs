/**
 * Wisp v1 协议层单测（`src/net/wisp.ts`）：全部用自写 mock WebSocket 驱动，不引入 `ws` 依赖。
 * 覆盖握手/credit、双向数据、64 KiB 合并与拆分、credit 耗尽等待、关闭语义、
 * 多服务器故障转移、CLOSE reason → errno 映射、失败退避、headers 透传与回退。
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { WISP_CLOSE_REASON, createWispClient } from "../src/net/wisp.ts";
import {
  CLOSE,
  CONNECT,
  MockWebSocket,
  TCP,
  decodeConnect,
  textOf,
  tick,
  until,
  utf8,
} from "./net-mock-websocket.mjs";

const URL = "wss://wisp.test/";

beforeEach(() => {
  MockWebSocket.reset();
});

function createClient(overrides = {}) {
  return createWispClient({
    servers: [URL],
    WebSocketImpl: MockWebSocket,
    retryDelayMs: 0,
    ...overrides,
  });
}

/** 建一个记录事件的 observer。 */
function observe() {
  const state = { data: [], closeError: undefined, closed: false, opened: false, drains: 0 };
  let resolveOpened;
  let resolveClosed;
  const opened = new Promise((resolve) => {
    resolveOpened = resolve;
  });
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  const observer = {
    onData(chunk) {
      state.data.push(new Uint8Array(chunk));
    },
    onDrain() {
      state.drains += 1;
    },
    onOpen() {
      state.opened = true;
      resolveOpened();
    },
    onClose(error) {
      state.closed = true;
      state.closeError = error;
      resolveClosed();
    },
  };
  return { state, opened, closed, observer };
}

function connect(client, host = "example.com", port = 80) {
  const handle = observe();
  const stream = client.connect(host, port, handle.observer);
  return { stream, ...handle };
}

const dataTexts = (ws) => ws.dataPackets().map((packet) => textOf(packet.payload));

test("握手：stream 0 的 CONTINUE 开启连接，CONNECT 带 stream type / port / hostname", async (t) => {
  const entry = MockWebSocket.install(URL, (ws) => ws.accept(7));
  const client = createClient();
  t.after(() => client.close());

  const { stream, opened } = connect(client);
  assert.equal(client.connected, false);
  await opened;

  assert.equal(client.connected, true);
  assert.equal(client.server, URL);
  assert.equal(entry.sockets.length, 1);

  const ws = MockWebSocket.last(URL);
  const packets = ws.connectPackets();
  assert.equal(packets.length, 1);
  assert.equal(packets[0].type, CONNECT);
  assert.equal(packets[0].id, stream.id);
  assert.deepEqual(decodeConnect(packets[0].payload), {
    streamType: TCP,
    port: 80,
    host: "example.com",
  });
});

test("握手前收到非 CONTINUE / 非 stream 0 的包：忽略，不当成数据", async (t) => {
  MockWebSocket.install(URL, (ws) => {
    ws.sendData(1, utf8("too-early"));
    ws.sendContinue(7, 99); // 非 stream 0：不是握手
    ws.accept(3);
  });
  const client = createClient();
  t.after(() => client.close());

  const { state, opened } = connect(client);
  await opened;
  assert.equal(state.data.length, 0);
  assert.equal(client.connected, true);
});

test("服务端 → 客户端 DATA：按包投递，chunk 内容完整", async (t) => {
  MockWebSocket.install(URL, (ws) => ws.accept(10));
  const client = createClient();
  t.after(() => client.close());

  const { stream, state, opened } = connect(client);
  await opened;
  const ws = MockWebSocket.last(URL);
  ws.sendData(stream.id, utf8("hello"));
  ws.sendData(stream.id, utf8(" world"));
  await until(() => state.data.length === 2, { label: "两个 DATA 包" });
  assert.deepEqual(
    state.data.map((chunk) => textOf(chunk)),
    ["hello", " world"],
  );
});

test("客户端 → 服务端：同步多次 write 合并成一个 ≤64KiB 的 DATA 包", async (t) => {
  MockWebSocket.install(URL, (ws) => ws.accept(10));
  const client = createClient();
  t.after(() => client.close());

  const { stream, opened } = connect(client);
  await opened;
  stream.write(utf8("aaa"));
  stream.write(utf8("bb"));
  const ws = MockWebSocket.last(URL);
  await until(() => ws.dataPackets().length === 1, { label: "合并后的 DATA 包" });
  await tick(5);
  assert.deepEqual(dataTexts(ws), ["aaabb"]);
  assert.equal(stream.buffered, 0);
});

test("64KiB 上限：单个大块拆成 65536/65536/18928，credit 按包扣", async (t) => {
  MockWebSocket.install(URL, (ws) => ws.accept(10));
  const client = createClient();
  t.after(() => client.close());

  const { stream, opened } = connect(client);
  await opened;
  const payload = new Uint8Array(150_000);
  for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251;
  stream.write(payload);

  const ws = MockWebSocket.last(URL);
  await until(() => ws.dataPackets().length === 3, { label: "拆成三个 DATA 包" });
  const packets = ws.dataPackets();
  assert.deepEqual(
    packets.map((packet) => packet.payload.length),
    [65536, 65536, 18928],
  );
  assert.equal(packets[0].id, stream.id);
  const joined = new Uint8Array(payload.length);
  let offset = 0;
  for (const packet of packets) {
    joined.set(packet.payload, offset);
    offset += packet.payload.length;
  }
  assert.deepEqual(joined, payload);
  assert.equal(stream.buffered, 0);
});

test("credit 用尽：剩余数据留在本地队列，收到 CONTINUE 后继续发", async (t) => {
  MockWebSocket.install(URL, (ws) => ws.accept(1));
  const client = createClient();
  t.after(() => client.close());

  const { stream, opened } = connect(client);
  await opened;
  const payload = new Uint8Array(128 * 1024);
  stream.write(payload);

  const ws = MockWebSocket.last(URL);
  await until(() => ws.dataPackets().length === 1, { label: "credit=1 只发一个包" });
  await tick(5);
  assert.equal(ws.dataPackets().length, 1, "credit 用尽后不应该继续发");
  assert.equal(stream.buffered, 128 * 1024 - 65536);

  ws.sendContinue(stream.id, 4);
  await until(() => ws.dataPackets().length === 2, { label: "补充 credit 后发完" });
  await tick(5);
  assert.equal(stream.buffered, 0);
  assert.equal(
    ws.dataPackets().reduce((sum, packet) => sum + packet.payload.length, 0),
    payload.length,
  );
});

test("握手尚未完成时 write 先入队，不改动 CONNECT 顺序", async (t) => {
  MockWebSocket.install(URL, async (ws) => {
    await tick(15);
    ws.accept(4);
  });
  const client = createClient();
  t.after(() => client.close());

  const { stream, opened } = connect(client);
  stream.write(utf8("early"));
  assert.equal(stream.buffered, 5, "握手前的写入只进本地队列");
  await opened;
  const ws = MockWebSocket.last(URL);
  assert.equal(ws.connectPackets().length, 1, "CONNECT 必须先于 DATA");
  await until(() => ws.dataPackets().length === 1, { label: "握手后发出排队的 DATA" });
  assert.deepEqual(dataTexts(ws), ["early"]);
});

test("服务端 CLOSE：reason → errno 映射（0x02 正常关闭为 null）", async (t) => {
  const cases = [
    [WISP_CLOSE_REASON.VOLUNTARY, null],
    [WISP_CLOSE_REASON.UNSPECIFIED, "ECONNRESET"],
    [WISP_CLOSE_REASON.NETWORK_ERROR, "ECONNRESET"],
    [WISP_CLOSE_REASON.INVALID_INFO, "EINVAL"],
    [WISP_CLOSE_REASON.HOST_UNREACHABLE, "EHOSTUNREACH"],
    [WISP_CLOSE_REASON.CONNECT_TIMEOUT, "ETIMEDOUT"],
    [WISP_CLOSE_REASON.CONNECTION_REFUSED, "ECONNREFUSED"],
    [WISP_CLOSE_REASON.TRANSFER_TIMEOUT, "ETIMEDOUT"],
    [WISP_CLOSE_REASON.BLOCKED_BY_PROXY, "EACCES"],
    [WISP_CLOSE_REASON.THROTTLED, "EBUSY"],
    [0x7f, "ECONNRESET"], // 未知 reason：按连接重置，不崩
  ];
  for (const [reason, expectedCode] of cases) {
    const url = `${URL}reason-${reason.toString(16)}`;
    MockWebSocket.install(url, async (ws) => {
      ws.accept(4);
      await until(() => ws.connectPackets().length > 0, { label: "等待 CONNECT" });
      ws.sendClose(ws.connectPackets()[0].id, reason);
    });
    const client = createWispClient({
      servers: [url],
      WebSocketImpl: MockWebSocket,
      retryDelayMs: 0,
    });
    try {
      const { closed, state } = connect(client);
      await closed;
      if (expectedCode === null) {
        assert.equal(state.closeError, null, `reason 0x${reason.toString(16)} 应为正常关闭`);
      } else {
        assert.equal(state.closeError?.code, expectedCode, `reason 0x${reason.toString(16)}`);
        assert.match(state.closeError?.message ?? "", /wisp:/u);
      }
    } finally {
      client.close();
    }
  }
});

test("客户端 close()：发 CLOSE(0x02)，不回调 observer.onClose", async (t) => {
  MockWebSocket.install(URL, (ws) => ws.accept(4));
  const client = createClient();
  t.after(() => client.close());

  const { stream, state, opened } = connect(client);
  await opened;
  stream.close();
  const ws = MockWebSocket.last(URL);
  await until(() => ws.packets().some((packet) => packet.type === CLOSE), {
    label: "客户端 CLOSE 包",
  });
  const closePacket = ws.packets().find((packet) => packet.type === CLOSE);
  assert.equal(closePacket.id, stream.id);
  assert.equal(closePacket.payload[0], WISP_CLOSE_REASON.VOLUNTARY);
  assert.equal(state.closed, false);
});

test("底层 WebSocket 断开：所有流 ECONNRESET，之后可重新握手", async (t) => {
  MockWebSocket.install(URL, (ws) => ws.accept(4));
  const client = createClient();
  t.after(() => client.close());

  const handle = connect(client);
  await handle.opened;
  const ws = MockWebSocket.last(URL);
  ws.drop();
  await handle.closed;
  assert.equal(handle.state.closeError?.code, "ECONNRESET");
  assert.equal(client.connected, false);

  // 重连：同一个客户端下一次 connect 会重新握手（与 unkernel 的按需重连一致）。
  MockWebSocket.install(URL, (newWs) => newWs.accept(4));
  const again = connect(client, "example.org", 443);
  await again.opened;
  assert.equal(client.connected, true);
  assert.notEqual(MockWebSocket.last(URL), ws, "重连应该建一条新的 WebSocket");
});

test("多服务器故障转移：失败的被关掉，最快握手者胜出", async (t) => {
  const slowUrl = `${URL}slow`;
  const fastUrl = `${URL}fast`;
  MockWebSocket.install(slowUrl, (ws) => ws.drop()); // 第一个先失败
  MockWebSocket.install(fastUrl, (ws) => {
    ws.accept(6);
  });
  const client = createWispClient({
    servers: [slowUrl, fastUrl],
    WebSocketImpl: MockWebSocket,
    retryDelayMs: 0,
  });
  t.after(() => client.close());

  const { opened } = connect(client);
  await opened;
  assert.equal(client.server, fastUrl);
  await tick(10);
  assert.equal(MockWebSocket.sockets(slowUrl)[0].readyState, 3, "失败的竞争者应该被关掉");
});

test("全部服务器不可用：流以 ECONNREFUSED 关闭（不是挂住）", async (t) => {
  const urlA = `${URL}a`;
  const urlB = `${URL}b`;
  MockWebSocket.install(urlA, (ws) => ws.drop());
  MockWebSocket.install(urlB, (ws) => ws.drop());
  const client = createWispClient({
    servers: [urlA, urlB],
    WebSocketImpl: MockWebSocket,
    retryDelayMs: 0,
  });
  t.after(() => client.close());

  const { closed, state } = connect(client);
  await closed;
  assert.equal(state.closeError?.code, "ECONNREFUSED");
  assert.match(state.closeError?.message ?? "", /all wisp servers are unavailable/u);
});

test("握手超时：流以 ETIMEDOUT 关闭", async (t) => {
  const client = createClient({ handshakeTimeoutMs: 30 });
  t.after(() => client.close());

  const { closed, state } = connect(client);
  await closed;
  assert.equal(state.closeError?.code, "ETIMEDOUT");
  assert.match(state.closeError?.message ?? "", /handshake timed out/u);
});

test("失败退避：retryDelayMs 内再次 connect 直接失败，不建 WebSocket", async (t) => {
  const url = `${URL}down`;
  // 装一个"永不 accept"的服务端：socket 会被创建但握手超时。
  MockWebSocket.install(url, () => {});
  const client = createWispClient({
    servers: [url],
    WebSocketImpl: MockWebSocket,
    handshakeTimeoutMs: 15,
    retryDelayMs: 60_000,
  });
  t.after(() => client.close());

  const first = connect(client);
  await first.closed;
  assert.equal(first.state.closeError?.code, "ETIMEDOUT");
  assert.equal(MockWebSocket.sockets(url).length, 1);

  const second = connect(client);
  await second.closed;
  assert.equal(second.state.closeError?.code, "ECONNREFUSED");
  assert.match(second.state.closeError?.message ?? "", /retry window/u);
  assert.equal(MockWebSocket.sockets(url).length, 1, "退避期内不应该再建 WebSocket");
});

test("headers 透传：host 的 WebSocket 实现能从 constructor init 收到 Origin", async (t) => {
  const entry = MockWebSocket.install(URL, (ws) => ws.accept(2));
  const client = createClient({ headers: { Origin: "http://localhost:5173" } });
  t.after(() => client.close());

  const { opened } = connect(client);
  await opened;
  assert.deepEqual(entry.sockets[0].init, { headers: { Origin: "http://localhost:5173" } });
});

test("WebSocket 实现不接受 headers（浏览器语义）：回退到无 init 并打日志", async (t) => {
  class RejectingHeadersWebSocket extends MockWebSocket {
    constructor(url, init) {
      if (init !== undefined)
        throw new TypeError("The provided value is not of type 'sequence<DOMString>'");
      super(url);
    }
  }
  MockWebSocket.install(URL, (ws) => ws.accept(2));
  const logs = [];
  const client = createWispClient({
    servers: [URL],
    WebSocketImpl: RejectingHeadersWebSocket,
    retryDelayMs: 0,
    headers: { Origin: "http://localhost:5173" },
    log: (message) => logs.push(message),
  });
  t.after(() => client.close());

  const { opened } = connect(client);
  await opened;
  assert.equal(MockWebSocket.last(URL).init, undefined);
  assert.equal(
    logs.some((message) => /rejects headers/u.test(message)),
    true,
    `日志里应说明 headers 被忽略，实际：${JSON.stringify(logs)}`,
  );
});

test("参数校验：非法目标/服务器/关闭后建流都抛可读错误", async (t) => {
  const client = createClient();
  t.after(() => client.close());

  assert.throws(
    () => client.connect("", 80, observe().observer),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () => client.connect("example.com", 70000, observe().observer),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () => client.connect("a".repeat(256), 80, observe().observer),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () => createWispClient({ servers: [], WebSocketImpl: MockWebSocket }),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () => createWispClient({ servers: "http://not-wisp/", WebSocketImpl: MockWebSocket }),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () => createWispClient({ servers: [URL], WebSocketImpl: MockWebSocket, maxPacketBytes: 0 }),
    (error) => error.code === "EINVAL",
  );

  client.close();
  assert.throws(
    () => client.connect("example.com", 80, observe().observer),
    (error) => error.code === "ERR_TRANSPORT_CLOSED",
  );
});

test("CONTINUE 先于 DATA 到达也能正确放行（credit 是绝对值）", async (t) => {
  MockWebSocket.install(URL, (ws) => ws.accept(1));
  const client = createClient();
  t.after(() => client.close());

  const { stream, opened } = connect(client);
  await opened;
  const ws = MockWebSocket.last(URL);
  ws.sendContinue(stream.id, 3); // 直接给 3 个包的额度
  stream.write(new Uint8Array(200 * 1024)); // 需要 4 个包
  await until(() => ws.dataPackets().length === 3, { label: "3 个包的 credit 用尽" });
  await tick(5);
  assert.equal(ws.dataPackets().length, 3);
  assert.equal(stream.buffered, 200 * 1024 - 3 * 65536);
});
