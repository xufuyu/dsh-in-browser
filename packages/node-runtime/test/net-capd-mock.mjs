/**
 * 单测用的 capd TCP 桥内存替身：控制面（HTTP/JSON）与数据面（第二 vsock 端口 +
 * `token\n → OK\n` 握手 + 双向字节流）。
 * 不 mock `NetTransport`：控制帧/数据帧的形状（token、204、`{"closed":true}`、ERR 帧、半关闭、
 * EOF、RST）本身就是契约，只 mock 传输层会漏掉这些。用法见 net-capd.test.mjs。
 */

import { EventEmitter } from "node:events";
import { Duplex } from "node:stream";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function okResponse(body) {
  return { status: 200, headers: { "content-type": "application/json" }, body };
}

function emptyResponse() {
  return { status: 204 };
}

function errorResponse(code, message, status = 500) {
  return {
    status,
    headers: { "content-type": "application/json", "x-dsh-cap-error": "1" },
    body: { code, message },
  };
}

function byteLengthOf(chunk) {
  return chunk instanceof Uint8Array ? chunk.byteLength : 0;
}

function concatBytes(left, right) {
  if (left.byteLength === 0) return right;
  if (right.byteLength === 0) return left;
  const merged = new Uint8Array(left.byteLength + right.byteLength);
  merged.set(left, 0);
  merged.set(right, left.byteLength);
  return merged;
}

/** 数据通道的"guest 侧端点"：测试用它读/写 guest 进程看到的字节。 */
class MockRemote extends EventEmitter {
  #channel = null;
  #pendingOut = [];
  #pendingEnd = false;
  #ended = false;
  #closed = false;
  /**
   * guest 内核里的"对端 socket"：只有 `/tcp-connect` 连到 capd 自己的 listener 时才有
   * （Node 自己 listen + 自己 connect 的回环）。收到的字节/EOF/RST 要转给对端。
   */
  #loopbackPeer = null;

  chunks = [];
  bytes = new Uint8Array(0);

  setLoopbackPeer(peer) {
    this.#loopbackPeer = peer;
  }

  bindChannel(channel) {
    this.#channel = channel;
    // handshake 之前 guest 已写出的字节：握手期间由 capd 和 OK 一起交付（takePending
    // 消费掉）；这里兜住"握手完成之后、bind 之前"的窗口。
    if (this.#pendingOut.length > 0) {
      const pending = this.#pendingOut;
      this.#pendingOut = [];
      for (const chunk of pending) this.#pushToChannel(chunk);
    }
    if (this.#pendingEnd) {
      this.#pendingEnd = false;
      this.#pushEndToChannel();
    }
  }

  /** 取走"在数据面 attach 之前 guest 已发出"的字节（capd 会把它和 OK 一起发过来）。 */
  takePending() {
    const pending = this.#pendingOut;
    this.#pendingOut = [];
    return pending;
  }

  get ended() {
    return this.#ended;
  }

  get closed() {
    return this.#closed;
  }

  /** guest 进程写 → Node 侧读到（走通道 read 侧）。 */
  write(data) {
    const bytes = typeof data === "string" ? textEncoder.encode(data) : new Uint8Array(data);
    if (this.#closed) return;
    if (this.#channel === null || !this.#channel.handshaked) {
      this.#pendingOut.push(bytes);
      return;
    }
    this.#pushToChannel(bytes);
  }

  end() {
    if (this.#closed) return;
    if (this.#channel === null || !this.#channel.handshaked) {
      this.#pendingEnd = true;
      return;
    }
    this.#pushEndToChannel();
  }

  /** guest 侧 RST：Node 侧应收到 ECONNRESET。 */
  reset() {
    if (this.#closed) return;
    this.#closed = true;
    const channel = this.#channel;
    if (channel !== null && !channel.destroyed) {
      // 句柄已 detach（socket 已关）的收尾路径没有 error 监听者，静默 destroy 即可，
      // 否则会变成 uncaughtException（mock 基础设施问题，不是被测语义）。
      if (channel.listenerCount("error") > 0) {
        channel.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
      } else {
        channel.destroy();
      }
    }
    this.emit("close", true);
  }

  #pushToChannel(bytes) {
    if (this.#closed || this.#channel === null) return;
    this.#channel.push(Buffer.from(bytes));
  }

  #pushEndToChannel() {
    if (this.#closed || this.#channel === null) return;
    this.#channel.push(null);
  }

  #deliver(bytes) {
    if (this.#closed) return;
    this.chunks.push(Buffer.from(bytes));
    this.bytes = concatBytes(this.bytes, bytes);
    this.emit("data", Buffer.from(bytes));
  }

  /** Node 侧写入 → guest 收到（追加到测试可断言的字节里）。 */
  receive(bytes) {
    if (this.#ended || this.#closed) return;
    this.#deliver(bytes);
    // 回环：对端 socket 的读侧应该看到同样的字节（capd 在 guest 里 splice 的等价物）。
    this.#loopbackPeer?.#acceptFromPeer(bytes);
  }

  /** Node 侧 FIN（半关闭）。 */
  receiveEnd() {
    if (this.#ended) return;
    this.#ended = true;
    this.emit("end");
    this.#loopbackPeer?.receivePeerEnd();
  }

  receiveClose(reset) {
    if (this.#closed) return;
    this.#closed = true;
    this.emit("close", reset);
    this.#loopbackPeer?.receivePeerClose(reset);
  }

  /** 对端（guest 内核的另一条 socket）送来的数据/EOF/RST。 */
  #acceptFromPeer(bytes) {
    if (this.#closed || this.#ended) return;
    if (this.#channel === null || !this.#channel.handshaked) {
      this.#pendingOut.push(bytes);
      return;
    }
    this.#pushToChannel(bytes);
  }

  receivePeerEnd() {
    if (this.#closed || this.#ended) return;
    if (this.#channel === null || !this.#channel.handshaked) {
      this.#pendingEnd = true;
      return;
    }
    this.#pushEndToChannel();
  }

  receivePeerClose(reset) {
    if (this.#closed) return;
    this.#closed = true;
    if (reset) {
      const channel = this.#channel;
      if (channel !== null && !channel.destroyed) {
        // 没有 error 监听者时静默关（见 reset() 的说明）。
        if (channel.listenerCount("error") > 0) {
          channel.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
        } else {
          channel.destroy();
        }
      }
      return;
    }
    this.#pushEndToChannel();
  }

  /** 等到累计收到 `count` 字节（或超时抛错）。 */
  waitForBytes(count, timeoutMs = 2000) {
    if (this.bytes.byteLength >= count) return Promise.resolve(this.bytes);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeListener("data", onData);
        reject(
          new Error(
            `mock remote: timeout waiting for ${count} bytes (got ${this.bytes.byteLength})`,
          ),
        );
      }, timeoutMs);
      const onData = () => {
        if (this.bytes.byteLength < count) return;
        clearTimeout(timer);
        this.removeListener("data", onData);
        resolve(this.bytes);
      };
      this.on("data", onData);
      this.once("end", onData);
    });
  }

  /** 等到所有收到的字节匹配 `predicate(bytes)`。 */
  waitFor(predicate, timeoutMs = 2000) {
    if (predicate(this.bytes)) return Promise.resolve(this.bytes);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeListener("data", onData);
        reject(
          new Error(
            `mock remote: timeout waiting for condition (received ${this.bytes.byteLength} B)`,
          ),
        );
      }, timeoutMs);
      const onData = () => {
        if (!predicate(this.bytes)) return;
        clearTimeout(timer);
        this.removeListener("data", onData);
        resolve(this.bytes);
      };
      this.on("data", onData);
    });
  }
}

/**
 * 数据面连接：`capd-transport` 拿到的 Duplex。
 *
 * 首帧是 `<token>\n`；校验通过后回 `OK\n`（若 guest 在 attach 前已发字节，则把
 * `OK\n + 首批载荷` 放进**同一次 push**，覆盖 capd "token 行与载荷同一个 vsock 包"的契约）。
 */
class MockDataChannel extends Duplex {
  #token;
  #remote;
  #pending = new Uint8Array(0);
  handshaked = false;
  attached = false;

  constructor(token, remote, { corruptHandshake = false } = {}) {
    super({ allowHalfOpen: true, autoDestroy: false });
    this.#token = token;
    this.#remote = remote;
    this.corruptHandshake = corruptHandshake;
    // 兜底监听：RST 会在收尾阶段投递（句柄可能已 detach），没有监听者就是
    // uncaughtException。真实消费者（tcp-wrap）仍然会收到同一个 'error' 事件。
    this.on("error", () => {});
  }

  _read() {
    /* 数据由 mock 主动 push */
  }

  _write(chunk, _encoding, callback) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (!this.handshaked) {
      this.#pending = concatBytes(this.#pending, bytes);
      const offset = this.#pending.indexOf(0x0a);
      if (offset < 0) {
        callback();
        return;
      }
      const line = textDecoder.decode(this.#pending.subarray(0, offset)).trim();
      const leftover = this.#pending.subarray(offset + 1);
      this.#pending = new Uint8Array(0);
      if (this.corruptHandshake) {
        this.push(Buffer.from("GARBAGE-FRAME\n"));
        this.push(null);
        callback();
        return;
      }
      if (line !== this.#token) {
        this.push(Buffer.from("ERR ENOENT token 不存在或已过期\n"));
        this.push(null);
        callback();
        return;
      }
      this.handshaked = true;
      const pending = this.#remote.takePending();
      if (pending.length > 0) {
        this.push(
          Buffer.concat([Buffer.from("OK\n"), ...pending.map((chunk) => Buffer.from(chunk))]),
        );
      } else {
        this.push(Buffer.from("OK\n"));
      }
      this.#remote.bindChannel(this);
      if (leftover.byteLength > 0) this.#remote.receive(leftover);
      callback();
      return;
    }
    this.#remote.receive(bytes);
    callback();
  }

  _final(callback) {
    this.#remote.receiveEnd();
    callback();
  }

  _destroy(error, callback) {
    // Node 侧 destroy：真 TCP 里没走完 FIN 就 destroy 是 RST（对端读侧 ECONNRESET）；
    // 已经 `end()` 过的再 destroy 只是收尾。guest 侧据此拿到 close/RST。
    const reset = (error !== undefined && error !== null) || !this.writableEnded;
    this.#remote.receiveClose(reset);
    // 带 error 销毁（RST）要让它变成 Duplex 的 'error' 事件，Node 的 net 读侧才会
    // 走 ECONNRESET 分支。没有监听者时（句柄已 detach 的收尾路径）吞掉，否则会变成
    // uncaughtException —— 那是 mock 的基础设施问题，不是被测语义。
    const deliverable = error !== undefined && error !== null && this.listenerCount("error") > 0;
    callback(deliverable ? error : null);
  }
}

/** 一个连接：Node 侧 token + guest 侧端点。 */
let connectionSerial = 0;

export function createMockCapdBridge(options = {}) {
  const log = options.log ?? (() => {});
  const waitStepMs = options.waitStepMs ?? 5;
  const bridge = {
    /** 测试可改：下一次 /tcp-connect 直接返回这个错误。 */
    connectError: null,
    /** 测试可改：下一次 /tcp-listen 直接返回这个错误。 */
    listenError: null,
    /** 测试可改：下一次 openData 用坏握手帧。 */
    corruptHandshakeOnce: false,
    listeners: new Map(),
    /** port → listener id */
    ports: new Map(),
    /** token → { kind, connection, remote, state } */
    tokens: new Map(),
    connections: [],
    requests: [],
    closed: false,
  };
  let nextListenerId = 1;
  let nextPort = 30_000;
  const waiters = new Map(); // listenerId → Set<{resolve}>

  const stopAcceptWaiters = (listener) => {
    const set = waiters.get(listener.id);
    if (set === undefined) return;
    waiters.delete(listener.id);
    for (const waiter of set) waiter.resolve({ status: 200, body: { closed: true } });
  };

  const reminderError = (kind) => (kind === "listen" ? bridge.listenError : bridge.connectError);

  const createConnection = (listener, { remotePort, remoteAddress = "127.0.0.1" } = {}) => {
    connectionSerial += 1;
    const id = connectionSerial;
    const suffix = id.toString(16).padStart(8, "0");
    const clientToken = `c0ffee${suffix}`;
    const serverToken = `5eed${suffix}`;
    const guestServer = new MockRemote(); // 出站场景：测试扮演 guest 服务端
    const guestClient = new MockRemote(); // 入站场景：测试扮演 guest 客户端
    const connection = {
      id,
      listener: listener?.id ?? null,
      clientToken,
      serverToken,
      guestServer,
      guestClient,
      closed: false,
    };
    bridge.connections.push(connection);
    bridge.tokens.set(clientToken, {
      kind: "client",
      connection,
      remote: guestServer,
      state: "pending",
    });
    bridge.tokens.set(serverToken, {
      kind: "server",
      connection,
      remote: guestClient,
      state: "pending",
      remoteAddress,
      remotePort,
      listener,
    });
    if (listener !== undefined && listener !== null) {
      // 这条连接落在 capd 自己的 listener 上：guest 内核里两个 socket 直连（回环）。
      guestServer.setLoopbackPeer(guestClient);
      guestClient.setLoopbackPeer(guestServer);
      listener.pending.push(serverToken);
      wakeWaiter(listener);
    }
    return connection;
  };

  const wakeWaiter = (listener) => {
    if (listener.pending.length === 0) return;
    const set = waiters.get(listener.id);
    if (set === undefined || set.size === 0) return;
    const waiter = set.values().next().value;
    set.delete(waiter);
    if (set.size === 0) waiters.delete(listener.id);
    const token = listener.pending.shift();
    if (token === undefined) return;
    const record = bridge.tokens.get(token);
    waiter.resolve(
      {
        status: 200,
        body: {
          token,
          listener: listener.id,
          remoteAddress: record?.remoteAddress,
          remotePort: record?.remotePort,
        },
      },
      { fromWaiter: true },
    );
  };

  const attachToken = (token) => {
    const record = bridge.tokens.get(token);
    if (record === undefined || record.state === "attached") return null;
    record.state = "attached";
    // 从 listener pending 队列里摘掉（accept 直接拿走的场景）
    if (record.listener !== undefined && record.listener !== null) {
      const index = record.listener.pending.indexOf(token);
      if (index >= 0) record.listener.pending.splice(index, 1);
    }
    return record;
  };

  const handleSync = (request) => {
    bridge.requests.push(request);
    if (request.path === "/tcp-listen") {
      if (bridge.listenError !== null) {
        const error = bridge.listenError;
        bridge.listenError = null;
        return errorResponse(error.code, error.message ?? "listen failed");
      }
      const body = request.body ?? {};
      const port = Number(body.port ?? 0);
      const host = String(body.host ?? "127.0.0.1");
      if (port !== 0 && bridge.ports.has(port)) {
        return errorResponse("EADDRINUSE", `address already in use 127.0.0.1:${port}`);
      }
      let boundPort = port;
      if (boundPort === 0) {
        while (bridge.ports.has(nextPort)) nextPort += 1;
        boundPort = nextPort;
        nextPort += 1;
      }
      const listener = {
        id: nextListenerId,
        host,
        port: boundPort,
        pending: [],
        closed: false,
      };
      nextListenerId += 1;
      bridge.listeners.set(listener.id, listener);
      bridge.ports.set(boundPort, listener.id);
      waiters.set(listener.id, new Set());
      return okResponse({ listener: listener.id, port: boundPort, address: host });
    }
    if (request.path === "/tcp-unlisten") {
      const id = request.body?.listener;
      const listener = bridge.listeners.get(id);
      if (listener === undefined) return errorResponse("ENOENT", "listener not found", 404);
      listener.closed = true;
      bridge.listeners.delete(id);
      bridge.ports.delete(listener.port);
      for (const token of listener.pending) {
        const record = bridge.tokens.get(token);
        if (record !== undefined) record.state = "cancelled";
      }
      listener.pending = [];
      stopAcceptWaiters(listener);
      return emptyResponse();
    }
    if (request.path === "/tcp-close") {
      const token = request.body?.token;
      const record = bridge.tokens.get(token);
      if (record === undefined) return errorResponse("ENOENT", "token not found", 404);
      record.state = "cancelled";
      record.remote.reset();
      return emptyResponse();
    }
    if (request.path === "/tcp-connect") {
      if (bridge.connectError !== null) {
        const error = bridge.connectError;
        bridge.connectError = null;
        return errorResponse(error.code, error.message ?? "connect failed");
      }
      const body = request.body ?? {};
      const port = Number(body.port);
      const listenerId = bridge.ports.get(port);
      const listener = listenerId === undefined ? undefined : bridge.listeners.get(listenerId);
      if (listener === undefined) {
        return errorResponse("ECONNREFUSED", `Connection refused 127.0.0.1:${port}`);
      }
      // capd 的 /tcp-connect 是"在 guest 里真 connect"：连到的正是 capd 自己 bind 的
      // listener 时，这个连接会出现在 listener 的 accept 队列里（Node 自己的
      // server.listen + net.connect 回环就是这条路径）。
      const connection = createConnection(listener);
      return okResponse({
        token: connection.clientToken,
        localPort: 40_000 + connection.id,
        remoteAddress: "127.0.0.1",
        remotePort: port,
      });
    }
    if (request.path === "/tcp-stats") {
      const pending = [...bridge.tokens.values()].filter(
        (record) => record.state === "pending",
      ).length;
      return okResponse({
        dataPort: 43_111,
        pending,
        listeners: bridge.listeners.size,
        liveConnections: [...bridge.tokens.values()].filter((record) => record.state === "attached")
          .length,
        stats: { dropped: 0 },
      });
    }
    throw new Error(`mock capd: requestSync does not support ${request.path}`);
  };

  const handleAsync = (request) => {
    if (request.path === "/tcp-accept") {
      const listenerId = Number(request.query?.listener);
      const listener = bridge.listeners.get(listenerId);
      if (listener === undefined) {
        return Promise.resolve(errorResponse("ENOENT", "listener 不存在", 404));
      }
      if (listener.closed) return Promise.resolve({ status: 200, body: { closed: true } });
      if (listener.pending.length > 0) {
        const token = listener.pending.shift();
        const record = bridge.tokens.get(token);
        return Promise.resolve(
          okResponse({
            token,
            listener: listener.id,
            remoteAddress: record?.remoteAddress,
            remotePort: record?.remotePort,
          }),
        );
      }
      const waitMs = Number(request.query?.waitMs ?? 15_000);
      return new Promise((resolve) => {
        const entry = {
          resolve: (response) => {
            clearTimeout(entry.timer);
            resolve(response);
          },
          timer: null,
        };
        entry.timer = setTimeout(
          () => {
            const set = waiters.get(listener.id);
            set?.delete(entry);
            resolve(emptyResponse());
          },
          Math.min(Math.max(waitMs, 1), waitStepMs),
        );
        const set = waiters.get(listener.id) ?? new Set();
        set.add(entry);
        waiters.set(listener.id, set);
      });
    }
    // 其它端点走同步实现（mock 里没有真实 IO，包一层 resolved promise）
    return Promise.resolve(handleSync(request));
  };

  const control = {
    request(request) {
      bridge.requests.push(request);
      return handleAsync(request);
    },
    requestSync(request) {
      return handleSync(request);
    },
  };

  const openData = async (token) => {
    const corrupt = bridge.corruptHandshakeOnce;
    bridge.corruptHandshakeOnce = false;
    const record = attachToken(token);
    if (record === null) {
      // capd 真实行为：未知/过期 token → ERR ENOENT 后关闭。
      return new MockDataChannel(token, new MockRemote(), { corruptHandshake: corrupt });
    }
    return new MockDataChannel(token, record.remote, { corruptHandshake: corrupt });
  };

  /** 出站/入站测试用：拿某个 token 对应的 guest 侧端点。 */
  bridge.getRemote = (token) => bridge.tokens.get(token)?.remote ?? null;

  // capd-transport 直接消费的两个入口（协议适配层在真实链路里由宿主提供）。
  bridge.control = control;
  bridge.openData = openData;

  /** 模拟 guest 进程 connect 到某个 listener（入站方向）。 */
  bridge.guestConnect = (port, remoteInfo = {}) => {
    const listenerId = bridge.ports.get(port);
    const listener = listenerId === undefined ? undefined : bridge.listeners.get(listenerId);
    if (listener === undefined) {
      throw Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${port}`), {
        code: "ECONNREFUSED",
      });
    }
    const connection = createConnection(listener, {
      remotePort: remoteInfo.remotePort ?? 50_000 + connectionSerial,
      remoteAddress: remoteInfo.remoteAddress ?? "127.0.0.1",
    });
    return {
      token: connection.serverToken,
      connection,
      /** 测试扮演的 guest 客户端端点。 */
      remote: connection.guestClient,
      connectionToken: connection.serverToken,
    };
  };

  /** 出站测试用：guest 侧的 TCP listener 端口（配合 bridge.serveInbound）。 */
  bridge.close = () => {
    bridge.closed = true;
    for (const listener of bridge.listeners.values()) {
      listener.closed = true;
      stopAcceptWaiters(listener);
    }
    for (const record of bridge.tokens.values()) {
      try {
        record.remote.reset?.();
      } catch {
        /* ignore */
      }
    }
    bridge.listeners.clear();
    bridge.ports.clear();
  };

  return bridge;
}

/** 等待 EventEmitter 的某个事件（带超时，失败信息可读）。 */
export function onceEvent(emitter, event, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.removeListener(event, onEvent);
      reject(new Error(`timeout waiting for event '${event}' (${timeoutMs} ms)`));
    }, timeoutMs);
    const onEvent = (...args) => {
      clearTimeout(timer);
      resolve(args);
    };
    emitter.once(event, onEvent);
  });
}

/** 等待 `predicate()` 变真（轮询微任务，带超时）。 */
export function waitUntil(predicate, timeoutMs = 2000, label = "condition") {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch {
        value = false;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timeout waiting for ${label} (${timeoutMs} ms)`));
        return;
      }
      setTimeout(tick, 2);
    };
    tick();
  });
}

export { MockRemote, MockDataChannel };
