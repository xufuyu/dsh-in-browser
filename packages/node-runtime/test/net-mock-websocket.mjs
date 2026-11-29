/**
 * Wisp 单测用的 mock WebSocket：把"服务端"行为暴露成显式方法，不引入 ws 依赖
 * （node-runtime 的依赖里没有 ws，也不该为协议单测加一个）。
 * 传输一律走真实异步（queueMicrotask），能暴露同步时序错误；用法见 net-wisp.test.mjs。
 */

export const CONNECT = 0x01;
export const DATA = 0x02;
export const CONTINUE = 0x03;
export const CLOSE = 0x04;

/** CONNECT 里的 stream type（Wisp v1：1 = TCP）。 */
export const TCP = 0x01;

export function copyBytes(data) {
  if (data instanceof Uint8Array) return new Uint8Array(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError(`copyBytes：不认识的类型 ${Object.prototype.toString.call(data)}`);
}

export function u32(value) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

export function u16(value) {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

/** 组一个 Wisp 包：[type][stream id u32 LE][payload?]。 */
export function frame(type, id, payload) {
  const length = payload === undefined ? 0 : payload.length;
  const bytes = new Uint8Array(5 + length);
  bytes[0] = type;
  new DataView(bytes.buffer).setUint32(1, id, true);
  if (payload !== undefined) bytes.set(payload, 5);
  return bytes;
}

/** 解出客户端发出的所有包（本 mock 一条 WebSocket 消息就是一个包）。 */
export function decodePackets(frames) {
  return frames.map((bytes) => {
    if (bytes.length < 5) throw new Error(`bad packet: only ${bytes.length} bytes`);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      type: bytes[0],
      id: view.getUint32(1, true),
      payload: bytes.subarray(5),
      raw: bytes,
    };
  });
}

/** 解析 CONNECT 包的 payload。 */
export function decodeConnect(payload) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    streamType: payload[0],
    port: view.getUint16(1, true),
    host: new TextDecoder().decode(payload.subarray(3)),
  };
}

export function utf8(text) {
  return new TextEncoder().encode(text);
}

export function textOf(bytes) {
  return new TextDecoder().decode(bytes);
}

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询等一个（可能异步的）条件；超时抛可读错误，避免测试挂住。 */
export async function until(predicate, { timeout = 2000, label = "条件" } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timeout after ${timeout} ms: ${label}`);
    await tick(1);
  }
}

/** 等 stream 的一个事件；非 error 事件同时把 error 转成 reject，失败信息更直接。 */
export function onceEvent(stream, event) {
  return new Promise((resolve, reject) => {
    const onEvent = (...args) => {
      if (event !== "error") stream.removeListener("error", onError);
      resolve(args);
    };
    const onError = (error) => {
      stream.removeListener(event, onEvent);
      reject(error);
    };
    stream.once(event, onEvent);
    if (event !== "error") stream.once("error", onError);
  });
}

/**
 * mock WebSocket。静态 registry 按 URL 挂"服务端 handler"：
 * handler 在连接 open 后（异步）拿到 socket，自行 accept / drop / 丢包。
 */
export class MockWebSocket {
  static registry = new Map();

  static reset() {
    MockWebSocket.registry = new Map();
  }

  /** 注册某个 URL 的服务端行为；返回 entry（含 sockets 数组便于断言）。 */
  static install(url, handler) {
    const entry = { url, handler, sockets: [] };
    MockWebSocket.registry.set(url, entry);
    return entry;
  }

  static entry(url) {
    return MockWebSocket.registry.get(url);
  }

  static sockets(url) {
    return MockWebSocket.registry.get(url)?.sockets ?? [];
  }

  static last(url) {
    return MockWebSocket.sockets(url).at(-1);
  }

  constructor(url, init) {
    this.url = url;
    this.init = init;
    this.binaryType = "blob";
    this.readyState = 0; // CONNECTING
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.sent = [];
    this.closedByClient = false;
    this.server = MockWebSocket.entry(url) ?? null;
    this.server?.sockets.push(this);
    // 浏览器 WebSocket 的 open 是异步的：handler 也放到微任务，覆盖真实时序。
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.server?.handler?.(this, init);
    });
  }

  send(data) {
    if (this.readyState !== 1) {
      throw new Error(`MockWebSocket.send: socket is not open (readyState=${this.readyState})`);
    }
    this.sent.push(copyBytes(data));
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedByClient = true;
    queueMicrotask(() => this.onclose?.({ code: 1000 }));
  }

  // 服务端动作

  /** 握手：在 stream 0 上发 CONTINUE，payload = 初始 credit（单位：包）。 */
  accept(credit = 1024) {
    this._deliver(frame(CONTINUE, 0, u32(credit)));
  }

  sendData(streamId, payload) {
    this._deliver(frame(DATA, streamId, copyBytes(payload)));
  }

  sendContinue(streamId, credit) {
    this._deliver(frame(CONTINUE, streamId, u32(credit)));
  }

  sendClose(streamId, reason) {
    this._deliver(frame(CLOSE, streamId, Uint8Array.of(reason)));
  }

  /** 服务端/网络异常断开（不发 CLOSE）。 */
  drop() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.({ code: 1006 }));
  }

  _deliver(bytes) {
    if (this.readyState === 0) this.readyState = 1;
    const copy = copyBytes(bytes);
    const data = copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
    queueMicrotask(() => this.onmessage?.({ data }));
  }

  packets() {
    return decodePackets(this.sent);
  }

  connectPackets() {
    return this.packets().filter((packet) => packet.type === CONNECT);
  }

  dataPackets() {
    return this.packets().filter((packet) => packet.type === DATA);
  }
}
