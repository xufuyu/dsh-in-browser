/**
 * `capd-control.ts`（capability 通道 → CapdControlPlane）与 `capd-message-channel.ts`
 * （MessagePort ↔ Duplex，含信用窗口背压）的接线单测。
 * 这里验的是两端的帧形状/背压/错误契约：任何一端改帧形状，这组用例先红。
 */
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { MessageChannel } from "node:worker_threads";
import test from "node:test";
import { createCapdCapabilityControl } from "../src/net/capd-control.ts";
import { createCapdTransport } from "../src/net/capd-transport.ts";
import { createMessageDataOpen } from "../src/net/capd-message-channel.ts";
import { createMockCapdBridge } from "./net-capd-mock.mjs";

/** 把 mock capd 的控制面包成 capability 客户端（fetch + sync）。 */
function createMockCapabilityClient(bridge) {
  const calls = { request: [], sync: [] };
  return {
    calls,
    async request(op, params = {}, body) {
      calls.request.push({ op, params, body });
      const response = await bridge.control.request({
        method: "POST",
        path: `/${op}`,
        query: params,
        body: undefined,
      });
      const headers = response.headers ?? {};
      const text = response.body === undefined ? "" : JSON.stringify(response.body);
      return {
        status: response.status,
        headers: {
          forEach(callback) {
            for (const [key, value] of Object.entries(headers)) callback(value, key);
          },
        },
        async text() {
          return text;
        },
      };
    },
    sync(method, params = {}) {
      calls.sync.push({ method, params });
      const response = bridge.control.requestSync({
        method: "POST",
        path: `/${method}`,
        body: params,
        query: {},
      });
      if (response.status >= 400 || (response.headers?.["x-dsh-cap-error"] ?? "") !== "") {
        throw Object.assign(new Error(response.body?.message ?? "sync failed"), {
          code: response.body?.code ?? "EIO",
        });
      }
      return { value: response.body };
    },
  };
}

test("capd-control：POST /tcp-connect 走异步 fetch，错误码/头原样回来", async () => {
  const bridge = createMockCapdBridge();
  const client = createMockCapabilityClient(bridge);
  const control = createCapdCapabilityControl(client);
  try {
    const response = await control.request({
      method: "POST",
      path: "/tcp-connect",
      body: { host: "127.0.0.1", port: 9999 },
    });
    assert.equal(response.status, 500);
    assert.equal(response.headers["x-dsh-cap-error"], "1");
    assert.equal(response.body.code, "ECONNREFUSED");
    assert.equal(client.calls.request[0].op, "tcp-connect");
    assert.deepEqual(client.calls.request[0].params, { host: "127.0.0.1", port: "9999" });
  } finally {
    bridge.close();
  }
});

test("capd-control：/tcp-listen 走同步 lane（引用交给 sync，不吞真实端口/错误）", () => {
  const bridge = createMockCapdBridge();
  const client = createMockCapabilityClient(bridge);
  const control = createCapdCapabilityControl(client);
  try {
    const listener = control.requestSync({
      method: "POST",
      path: "/tcp-listen",
      body: { host: "127.0.0.1", port: 0, backlog: 128 },
    });
    assert.equal(listener.status, 200);
    assert.equal(typeof listener.body.port, "number");
    assert.ok(listener.body.port > 0);
    assert.equal(client.calls.sync[0].method, "tcp-listen");
    assert.deepEqual(client.calls.sync[0].params, { host: "127.0.0.1", port: "0", backlog: "128" });

    // 端口冲突：capd 的 EADDRINUSE 必须作为带 code 的异常上抛（capd-transport 再映射）。
    assert.throws(
      () =>
        control.requestSync({
          method: "POST",
          path: "/tcp-listen",
          body: { host: "127.0.0.1", port: listener.body.port },
        }),
      (error) => error.code === "EADDRINUSE",
    );
  } finally {
    bridge.close();
  }
});

/** 一个够用的"VM 端"模拟：按 NetDataFrame 语义与适配器对拍。 */
function createFakeVmPeer(peer, remote) {
  /** 运行时写过来的字节（VM 应该转给 guest 的）。 */
  const upstream = [];
  let upstreamBytes = 0;
  peer.onmessage = (event) => {
    const frame = event.data;
    switch (frame.t) {
      case "data": {
        const bytes = new Uint8Array(frame.data);
        upstream.push(Buffer.from(bytes).toString("latin1"));
        upstreamBytes += bytes.byteLength;
        // VM 写进 vsock 成功 → 回 credit（这里立刻回，代表"vsock 不背压"）。
        peer.postMessage({ t: "credit", bytes: bytes.byteLength });
        return;
      }
      case "end":
        remote.end();
        return;
      case "close":
        remote.destroy();
        return;
      default:
        return;
    }
  };
  remote.write = (chunk) =>
    peer.postMessage({ t: "data", data: Uint8Array.from(Buffer.from(chunk)).buffer });
  remote.end = () => peer.postMessage({ t: "end" });
  remote.destroy = () => peer.postMessage({ t: "close" });
  return {
    upstream,
    get upstreamText() {
      return upstream.join("");
    },
    get upstreamBytes() {
      return upstreamBytes;
    },
  };
}

test("capd-message-channel：open-ok → 双向 data/credit/end/close，Duplex 语义可用", async () => {
  const channel = new MessageChannel();
  const local = channel.port1;
  const peer = channel.port2;
  const vm = createFakeVmPeer(peer, {});
  const openData = createMessageDataOpen({
    open: () => local,
    createDuplex: (handlers) =>
      new Duplex({
        read: handlers.read,
        write: handlers.write,
        final: handlers.final,
        destroy: handlers.destroy,
      }),
    openTimeoutMs: 500,
  });
  try {
    const pending = openData("c0ffee");
    peer.postMessage({ t: "open-ok" });
    const stream = await pending;

    const received = [];
    stream.on("data", (chunk) => received.push(Buffer.from(chunk).toString("latin1")));
    // 下游：VM → 运行时（guest 写回来的字节）
    peer.postMessage({ t: "data", data: Uint8Array.from(Buffer.from("guest->run")).buffer });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(received, ["guest->run"]);

    // 上游：运行时 → VM（runtime 写出去的字节 + 通过写回调确认）
    await new Promise((resolve, reject) => {
      stream.write(Uint8Array.from(Buffer.from("run->guest")), (error) =>
        error ? reject(error) : resolve(),
      );
    });
    // MessagePort 投递是宏任务：write 回调只代表"已交给端口"，字节到达 VM 端要再等一拍。
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(vm.upstreamText, "run->guest");

    // 半关闭：end() → VM 收到 end；反向仍可收。
    stream.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(received.length, 1);
    stream.destroy();
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
});

test("capd-message-channel：池化 Buffer 视图只发送自己的字节（不夹带底层 64 KiB 池）", async () => {
  const channel = new MessageChannel();
  const local = channel.port1;
  const peer = channel.port2;
  const upstream = [];
  peer.onmessage = (event) => {
    const frame = event.data;
    if (frame?.t !== "data") return;
    upstream.push(new Uint8Array(frame.data));
    peer.postMessage({ t: "credit", bytes: frame.data.byteLength });
  };
  const openData = createMessageDataOpen({
    open: () => local,
    createDuplex: (handlers) =>
      new Duplex({
        read: handlers.read,
        write: handlers.write,
        final: handlers.final,
        destroy: handlers.destroy,
      }),
    openTimeoutMs: 500,
  });
  try {
    const pending = openData("pool");
    peer.postMessage({ t: "open-ok" });
    const stream = await pending;
    // Node 的 Buffer 常是小块内存池的视图：`.buffer` 是整块池（宿主机 8 KiB / 浏览器 64 KiB）。
    // 适配器必须复制出独立 buffer，否则 transfer 会把池里的残留字节一起写进 guest。
    const pooled = Buffer.from("ab");
    assert.ok(pooled.buffer.byteLength > pooled.byteLength, "测试前提：Buffer 来自池");
    stream.write(pooled);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(upstream.length, 1);
    assert.equal(
      upstream[0].byteLength,
      2,
      `VM 应只收到 2 B（实际 ${String(upstream[0].byteLength)}）`,
    );
    assert.deepEqual([...upstream[0]], [0x61, 0x62]);
    stream.destroy();
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
});

test("capd-transport：`OK\\n` 与首块业务数据同帧到达 → 首块完整入业务流", async () => {
  const channel = new MessageChannel();
  const childPort = channel.port1;
  const vmPort = channel.port2;
  const business = new Uint8Array(64 * 1024 + 10);
  business.set([0x81, 0x7f, 0, 0, 0, 0, 0, 0, 1, 0], 0);
  for (let index = 10; index < business.byteLength; index += 1)
    business[index] = (index * 31) & 0xff;
  const received = [];
  vmPort.onmessage = (event) => {
    const frame = event.data;
    if (frame?.t === "data") {
      const bytes = new Uint8Array(frame.data);
      const text = Buffer.from(bytes).toString("latin1");
      if (text.startsWith("token-")) {
        // capd 行为：`OK\n` 与第一条业务数据在同一个数据帧里回来。
        const combined = new Uint8Array(3 + business.byteLength);
        combined.set([0x4f, 0x4b, 0x0a], 0); // "OK\n"
        combined.set(business, 3);
        vmPort.postMessage({ t: "data", data: combined.buffer }, [combined.buffer]);
      } else if (text === "OK" || text.includes("OK")) {
        // 忽略
      } else {
        received.push(bytes);
      }
      vmPort.postMessage({ t: "credit", bytes: bytes.byteLength });
      return;
    }
    if (frame?.t === "credit") return;
    vmPort.postMessage({ t: "open-ok" });
  };
  const transport = createCapdTransport({
    control: {
      request: async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: { token: "token-1" },
      }),
    },
    openData: createMessageDataOpen({
      open: () => {
        queueMicrotask(() => vmPort.postMessage({ t: "open-ok" }));
        return childPort;
      },
      createDuplex: (handlers) =>
        new Duplex({
          read: handlers.read,
          write: handlers.write,
          final: handlers.final,
          destroy: handlers.destroy,
        }),
      openTimeoutMs: 1000,
      window: 1 << 20,
    }),
    handshakeTimeoutMs: 1000,
  });
  try {
    const stream = await transport.connect("127.0.0.1", 1234);
    stream.on("data", (chunk) => received.push(new Uint8Array(chunk)));
    stream.resume();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const merged = new Uint8Array(received.reduce((total, chunk) => total + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of received) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    assert.equal(
      merged.byteLength,
      business.byteLength,
      `首块应完整（收到 ${String(merged.byteLength)}）`,
    );
    assert.deepEqual([...merged.subarray(0, 10)], [0x81, 0x7f, 0, 0, 0, 0, 0, 0, 1, 0]);
    transport.close();
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
});

test("capd-message-channel：open-error / 超时都是可读 TransportError（不永久挂）", async () => {
  {
    const channel = new MessageChannel();
    const openData = createMessageDataOpen({
      open: () => channel.port1,
      createDuplex: (handlers) =>
        new Duplex({
          read: handlers.read,
          write: handlers.write,
          final: handlers.final,
          destroy: handlers.destroy,
        }),
      openTimeoutMs: 500,
    });
    const pending = openData("deadbeef");
    channel.port2.postMessage({ t: "open-error", code: "ECONNREFUSED", message: "no listener" });
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, "ECONNREFUSED");
      assert.match(error.message, /no listener/u);
      return true;
    });
    channel.port1.close();
    channel.port2.close();
  }
  {
    const channel = new MessageChannel();
    const openData = createMessageDataOpen({
      open: () => channel.port1,
      createDuplex: (handlers) =>
        new Duplex({
          read: handlers.read,
          write: handlers.write,
          final: handlers.final,
          destroy: handlers.destroy,
        }),
      openTimeoutMs: 50,
    });
    await assert.rejects(openData("cafebabe"), (error) => {
      assert.equal(error.code, "ETIMEDOUT");
      assert.match(error.message, /open-ok/u);
      return true;
    });
    channel.port1.close();
    channel.port2.close();
  }
});

test("capd-message-channel：上游在途超窗时挂起 write 回调（真背压）", async () => {
  const channel = new MessageChannel();
  const local = channel.port1;
  const peer = channel.port2;
  const upstream = [];
  peer.onmessage = (event) => {
    if (event.data?.t === "data") upstream.push(new Uint8Array(event.data.data));
  };
  const openData = createMessageDataOpen({
    open: () => local,
    createDuplex: (handlers) =>
      new Duplex({
        read: handlers.read,
        write: handlers.write,
        final: handlers.final,
        destroy: handlers.destroy,
      }),
    window: 8,
    openTimeoutMs: 500,
  });
  try {
    const pending = openData("aa");
    peer.postMessage({ t: "open-ok" });
    const stream = await pending;
    const callbacks = [];
    // 每块 10 B > 8 B 窗口：第一块的回调必须等到 credit 回来。
    stream.write(new Uint8Array(10), () => callbacks.push("first"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(callbacks, []);
    assert.equal(upstream.length, 1);
    peer.postMessage({ t: "credit", bytes: 10 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(callbacks, ["first"]);
    stream.destroy();
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
});
