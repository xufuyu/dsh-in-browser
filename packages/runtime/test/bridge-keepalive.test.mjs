/**
 * `bridge.ts` 的 keep-alive 语义：连接池借还、帧边界归还、失败销毁与重试策略。
 *
 * 为什么用假 vsock 而不是起真 capd：这里要锁的是"什么时候能把连接还回去/必须销毁"，
 * 而真 capd 不会按测试需要提前关连接、截断正文或吞掉响应。假服务端实现 HTTP/1.1 的
 * 读循环（与 `capd/src/http.rs` 的 `Connection` 同构），可以精确构造这些边界。
 *
 * 跑法：node --test packages/runtime/test/bridge-keepalive.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  GuestConnectionPool,
  guestFetch,
  guestFetchSummary,
  isIdempotentMethod,
  guestFetchStats,
} from "../src/bridge.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

const concat = (a, b) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

const findHeadEnd = (buf) => {
  for (let index = 0; index + 3 < buf.length; index += 1) {
    if (
      buf[index] === 13 &&
      buf[index + 1] === 10 &&
      buf[index + 2] === 13 &&
      buf[index + 3] === 10
    )
      return index;
  }
  return -1;
};

/** 响应里最原始的一行（测试抓 "有没有发 Connection: close"）。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 一条假连接：客户端写 → 服务端解析请求；服务端 push → 客户端 readable 流出。
 * `close()` 同时结束读端、让写端报错（与 unkernel `VsockConnection.close()` 的"两向都关"一致）。
 */
class FakeConnection {
  constructor(server, index) {
    this.server = server;
    this.index = index;
    this.requests = [];
    this.buffer = new Uint8Array(0);
    this.closed = false;
    this.clientHalfClosed = false;
    this.readController = null;
    this.writeController = null;
    let resolveClosed;
    this.closedPromise = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    this.resolveClosed = resolveClosed;
    const self = this;
    this.readable = new ReadableStream({
      start(controller) {
        self.readController = controller;
      },
      cancel() {
        self.clientCancelled = true;
      },
    });
    this.writable = new WritableStream({
      write(chunk) {
        if (self.closed) throw new Error("连接已关闭");
        self.onClientData(chunk);
      },
      close() {
        self.clientHalfClosed = true;
        // 半关写端后服务端读到 EOF：capd 的 handle_connection 退出，连接收尾。
        if (!self.closed) self.endFromServer();
      },
    });
  }

  get socket() {
    const self = this;
    return {
      readable: this.readable,
      writable: this.writable,
      closed: this.closedPromise,
      close: () => self.endFromServer(),
    };
  }

  push(bytes) {
    if (this.closed || bytes.length === 0) return;
    this.readController.enqueue(bytes);
  }

  endFromServer() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.readController.close();
    } catch {}
    this.resolveClosed("closed");
  }

  onClientData(chunk) {
    this.buffer = concat(this.buffer, chunk);
    this.parse();
  }

  parse() {
    for (;;) {
      if (this.closed) return;
      const headEnd = findHeadEnd(this.buffer);
      if (headEnd < 0) return;
      const headText = dec.decode(this.buffer.subarray(0, headEnd));
      const lines = headText.split("\r\n");
      const [method, path] = (lines[0] ?? "").split(" ");
      const headers = {};
      for (const line of lines.slice(1)) {
        const at = line.indexOf(":");
        if (at <= 0) continue;
        headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
      }
      const length = Number(headers["content-length"] ?? 0);
      const total = headEnd + 4 + length;
      if (this.buffer.length < total) return;
      const body = this.buffer.slice(headEnd + 4, total);
      this.buffer = this.buffer.slice(total);
      const request = { method, path, headers, body, headText };
      this.requests.push(request);
      this.server.requests.push(request);
      this.server.handle(this, request);
    }
  }
}

/**
 * 假 capd：`handler(request, connection)` 返回响应描述（或 `undefined` = 不回、保持挂着）。
 *
 * 响应描述：
 *   - `body` / `status` / `headers`：默认发 `Content-Length` 的定长响应；
 *   - `chunked`：分块传输（可给 `chunkSize` 拆多块）；
 *   - `closeDelimited`：无 Content-Length，发完正文就关（EOF 划界）；
 *   - `truncate`：Content-Length 按完整 body 给，但只发前 N 字节然后关；
 *   - `connectionClose`：额外发 `Connection: close` 头并关连接；
 *   - `hold`：什么都不发（用于超时/中止用例）；
 *   - `split`：把 head / body 分开 enqueue（测增量读）。
 */
class FakeCapd {
  constructor(options = {}) {
    this.handler = options.handler ?? ((_request, connection) => connection.defaultReply());
    this.connectHook = options.connectHook ?? (() => undefined);
    this.connections = [];
    this.requests = [];
    this.connectCalls = 0;
  }

  connect = async (port, options = {}) => {
    this.connectCalls += 1;
    const connection = new FakeConnection(this, this.connections.length);
    this.connections.push(connection);
    this.connectOptions.push(options.fresh === true);
    this.connectHook(connection);
    return connection.socket;
  };

  connectOptions = [];

  handle(connection, request) {
    this.handler(request, connection);
  }

  /** 已建立的连接数（= 真正建连次数）。 */
  get openConnections() {
    return this.connections.filter((connection) => !connection.closed).length;
  }
}

/** 给 FakeConnection 补默认响应（echo 路径 + 请求体长度）。 */
FakeConnection.prototype.defaultReply = function defaultReply() {
  const body = enc.encode(JSON.stringify({ ok: true }));
  const head = `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`;
  this.push(enc.encode(head));
  this.push(body);
};

function reply(connection, spec = {}) {
  const body =
    spec.body === undefined
      ? new Uint8Array(0)
      : typeof spec.body === "string"
        ? enc.encode(spec.body)
        : spec.body;
  const headers = { ...(spec.headers ?? {}) };
  let head = `HTTP/1.1 ${String(spec.status ?? 200)} ${spec.statusText ?? "OK"}\r\ncontent-type: application/octet-stream\r\n`;
  if (spec.chunked === true) {
    head += "transfer-encoding: chunked\r\n";
  } else if (spec.closeDelimited === true) {
    head += "connection: close\r\n";
  } else {
    // Content-Length 永远按完整 body 报（truncate 模拟"对端少发"的坏响应）。
    head += `content-length: ${String(body.length)}\r\n`;
  }
  if (spec.connectionClose === true) head += "connection: close\r\n";
  for (const [name, value] of Object.entries(headers)) head += `${name}: ${value}\r\n`;
  head += "\r\n";
  if (spec.hold === true) return;
  if (spec.chunked === true) {
    connection.push(enc.encode(head));
    const chunkSize = spec.chunkSize ?? Math.max(1, body.length);
    let offset = 0;
    while (offset < body.length) {
      const piece = body.subarray(offset, offset + chunkSize);
      connection.push(enc.encode(`${piece.length.toString(16)}\r\n`));
      connection.push(piece);
      connection.push(enc.encode("\r\n"));
      offset += piece.length;
    }
    connection.push(enc.encode("0\r\n\r\n"));
    return;
  }
  if (spec.split === true) {
    connection.push(enc.encode(head));
    if (body.length > 0) connection.push(body);
  } else {
    connection.push(concat(enc.encode(head), body.subarray(0, spec.truncate ?? body.length)));
  }
  if (spec.truncate !== undefined) connection.endFromServer();
  if (spec.closeDelimited === true || spec.connectionClose === true) connection.endFromServer();
}

const GET = (path = "/ping") => ({ method: "GET", path });

async function text(response) {
  return dec.decode(new Uint8Array(await response.arrayBuffer()));
}

/** 每个用例独立一个池 + 假 capd；返回常用统计。 */
function setup(options = {}) {
  const server = new FakeCapd(options);
  const pool = new GuestConnectionPool({
    connect: server.connect,
    maxPerPort: 4,
    idleMs: 10_000,
    ...options.pool,
  });
  return { server, pool, connect: (port, opts) => pool.connect(port, opts) };
}

test("池化：连续请求复用同一条连接，请求头不再带 Connection: close", async () => {
  const { server, pool, connect } = setup({
    handler: (request, connection) => reply(connection, { body: request.path }),
  });
  try {
    for (let index = 0; index < 6; index += 1) {
      assert.equal(
        await text(await guestFetch(connect, 43110, GET(`/stat?i=${String(index)}`))),
        `/stat?i=${String(index)}`,
      );
    }
    assert.equal(server.connectCalls, 1, "6 次顺序请求应该只建 1 条连接");
    assert.equal(server.requests.length, 6);
    for (const request of server.requests) {
      assert.doesNotMatch(
        request.headText,
        /connection:\s*close/iu,
        "keep-alive 请求不应再发 Connection: close",
      );
      assert.match(request.headText, /HTTP\/1\.1/u);
    }
    assert.equal(pool.stats.reused, 5);
    assert.ok(pool.stats.released >= 5);
  } finally {
    pool.stop();
  }
});

test("池化：按端口隔离，不同端口各用各的连接", async () => {
  const { server, pool, connect } = setup({
    handler: (request, connection) => reply(connection, { body: `${request.path}` }),
  });
  try {
    await guestFetch(connect, 43110, GET("/a"));
    await guestFetch(connect, 43111, GET("/b"));
    await guestFetch(connect, 43110, GET("/c"));
    assert.equal(server.connectCalls, 2);
    assert.deepEqual(
      server.connections.map((connection) => connection.requests.length),
      [2, 1],
    );
  } finally {
    pool.stop();
  }
});

test("池化：每个端口最多 4 条连接，第 5 条等待归还后复用", async () => {
  const { server, pool } = setup({
    handler: (request, connection) => reply(connection, { body: request.path }),
  });
  const leases = [];
  try {
    for (let index = 0; index < 4; index += 1) leases.push(await pool.connect(43110));
    assert.equal(server.connectCalls, 4);
    let fifth = null;
    const waiting = pool.connect(43110).then((lease) => {
      fifth = lease;
    });
    await sleep(20);
    assert.equal(fifth, null, "4 条都被借出时，第 5 条必须等");
    leases[0].release();
    await waiting;
    assert.notEqual(fifth, null);
    assert.equal(server.connectCalls, 4, "等到的是归还的空闲连接，不是新建");
    assert.equal(pool.stats.waitTimeouts, 0);
  } finally {
    for (const lease of leases) lease.discard();
    pool.stop();
  }
});

test("池化：池满等待超时会报错（waitMs）", async () => {
  const { pool } = setup({ pool: { waitMs: 30 } });
  const leases = [];
  try {
    for (let index = 0; index < 4; index += 1) leases.push(await pool.connect(43110));
    await assert.rejects(pool.connect(43110), /connection pool exhausted on guest port 43110/u);
    assert.equal(pool.stats.waitTimeouts, 1);
  } finally {
    for (const lease of leases) lease.discard();
    pool.stop();
  }
});

test("池化：空闲超过 idleMs 自动关闭，下次请求重新建连", async () => {
  const { server, pool, connect } = setup({ pool: { idleMs: 25 } });
  try {
    await guestFetch(connect, 43110, GET("/one"));
    assert.equal(server.connectCalls, 1);
    assert.equal(server.openConnections, 1);
    await sleep(80);
    assert.equal(pool.stats.idleClosed, 1);
    assert.equal(server.openConnections, 0, "空闲超时后连接必须被关掉");
    await guestFetch(connect, 43110, GET("/two"));
    assert.equal(server.connectCalls, 2);
  } finally {
    pool.stop();
  }
});

test("池化：空闲期被对端关掉，连接从池里移除而不是借出", async () => {
  const { server, pool } = setup();
  try {
    const lease = await pool.connect(43110);
    lease.release();
    assert.equal(server.openConnections, 1);
    server.connections[0].endFromServer();
    await sleep(10);
    assert.equal(pool.stats.idleClosed, 1);
    const next = await pool.connect(43110);
    assert.equal(server.connectCalls, 2, "死连接不能被借出");
    next.discard();
  } finally {
    pool.stop();
  }
});

test("帧边界：content-length 响应分块到达，读完才归还", async () => {
  const payload = enc.encode("x".repeat(1000));
  const { server, pool, connect } = setup({
    handler: (request, connection) => {
      if (request.path === "/big") {
        // 1000 字节正文拆成 3 次 enqueue：客户端必须按 content-length 数够，不能等 EOF。
        const body = payload;
        const head = enc.encode(`HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\n\r\n`);
        connection.push(head);
        connection.push(body.subarray(0, 100));
        connection.push(body.subarray(100, 500));
        connection.push(body.subarray(500));
        return;
      }
      reply(connection, { body: "small" });
    },
  });
  try {
    for (let index = 0; index < 3; index += 1) {
      const bytes = new Uint8Array(
        await (await guestFetch(connect, 43110, GET("/big"))).arrayBuffer(),
      );
      assert.equal(bytes.length, 1000);
      assert.match(dec.decode(bytes), /^x+$/u);
    }
    assert.equal(server.connectCalls, 1, "content-length 读完即归还，后续请求复用");
    assert.equal(await text(await guestFetch(connect, 43110, GET("/small"))), "small");
    assert.equal(server.connectCalls, 1);
  } finally {
    pool.stop();
  }
});

test("帧边界：chunked 响应解到终止块才归还", async () => {
  const { server, pool, connect } = setup({
    handler: (request, connection) => {
      if (request.path === "/chunked")
        return reply(connection, { chunked: true, chunkSize: 7, body: "hello-chunked-world" });
      reply(connection, { body: "plain" });
    },
  });
  try {
    assert.equal(
      await text(await guestFetch(connect, 43110, GET("/chunked"))),
      "hello-chunked-world",
    );
    assert.equal(await text(await guestFetch(connect, 43110, GET("/plain"))), "plain");
    assert.equal(server.connectCalls, 1, "chunked 终止块即帧边界，连接可复用");
  } finally {
    pool.stop();
  }
});

test("帧边界：content-length 不足就断开 → 销毁连接、报错、后续请求新建", async () => {
  const { server, pool, connect } = setup({
    handler: (request, connection) => {
      if (request.path === "/short") return reply(connection, { body: "0123456789", truncate: 4 });
      reply(connection, { body: "ok" });
    },
  });
  try {
    const response = await guestFetch(connect, 43110, GET("/short"));
    await assert.rejects(response.arrayBuffer(), /body ended before content-length/u);
    assert.equal(server.openConnections, 0);
    assert.equal(pool.stats.released, 0);
    assert.ok(pool.stats.discarded >= 1);
    assert.equal(await text(await guestFetch(connect, 43110, GET("/ok"))), "ok");
    assert.equal(server.connectCalls, 2);
  } finally {
    pool.stop();
  }
});

test("帧边界：无 content-length 的关闭式响应 → 读完销毁，不归还", async () => {
  const { server, pool, connect } = setup({
    handler: (request, connection) => {
      if (request.path === "/eof")
        return reply(connection, { closeDelimited: true, body: "eof-delimited" });
      reply(connection, { body: "alive" });
    },
  });
  try {
    assert.equal(await text(await guestFetch(connect, 43110, GET("/eof"))), "eof-delimited");
    assert.equal(pool.stats.reused, 0);
    assert.equal(server.openConnections, 0);
    assert.equal(await text(await guestFetch(connect, 43110, GET("/next"))), "alive");
    assert.equal(server.connectCalls, 2);
  } finally {
    pool.stop();
  }
});

test("帧边界：响应带 Connection: close → 不归还", async () => {
  const { server, pool, connect } = setup({
    handler: (request, connection) => {
      if (request.path === "/closing")
        return reply(connection, { body: "bye", connectionClose: true });
      reply(connection, { body: "hi" });
    },
  });
  try {
    assert.equal(await text(await guestFetch(connect, 43110, GET("/closing"))), "bye");
    assert.equal(await text(await guestFetch(connect, 43110, GET("/again"))), "hi");
    assert.equal(server.connectCalls, 2, "对端说要关，就别把这条连接借给下一条请求");
  } finally {
    pool.stop();
  }
});

test("无体响应：HEAD / 204 在 header 之后即归还", async () => {
  const { server, pool, connect } = setup({
    handler: (request, connection) => {
      if (request.path === "/head") {
        const head = `HTTP/1.1 200 OK\r\ncontent-length: 42\r\n\r\n`;
        connection.push(enc.encode(head));
        return;
      }
      if (request.path === "/204") {
        connection.push(enc.encode("HTTP/1.1 204 No Content\r\ncontent-length: 0\r\n\r\n"));
        return;
      }
      reply(connection, { body: "after" });
    },
  });
  try {
    const headResponse = await guestFetch(connect, 43110, { method: "HEAD", path: "/head" });
    assert.equal(headResponse.status, 200);
    assert.equal(
      await text(await guestFetch(connect, 43110, { method: "HEAD", path: "/head" })),
      "",
    );
    assert.equal((await guestFetch(connect, 43110, GET("/204"))).status, 204);
    assert.equal(await text(await guestFetch(connect, 43110, GET("/after"))), "after");
    assert.equal(server.connectCalls, 1);
  } finally {
    pool.stop();
  }
});

test("空趟：非幂等 POST 在请求完整写出后 0 B 响应 → 报错，且只写出一次", async () => {
  let served = 0;
  const { server, pool, connect } = setup({
    handler: (request, connection) => {
      served += 1;
      if (served === 1) return reply(connection, { body: "warm" });
      connection.endFromServer();
    },
  });
  try {
    assert.equal(await text(await guestFetch(connect, 43110, GET("/warm"))), "warm");
    await assert.rejects(
      guestFetch(connect, 43110, {
        method: "POST",
        path: "/write?path=/x",
        body: enc.encode("payload"),
      }),
      /a retry could repeat it/u,
    );
    assert.equal(server.connectCalls, 1, "桥不替调用方重试 POST");
    const posts = server.requests.filter((request) => request.method === "POST");
    assert.equal(posts.length, 1, "POST 只能被写出去一次");
  } finally {
    pool.stop();
  }
});

test("空趟：请求没写出去（建连即断）→ 报错说清可安全重试，调用方重试成功", async () => {
  let connects = 0;
  const { server, pool, connect } = setup({
    connectHook: (connection) => {
      connects += 1;
      if (connects === 1) connection.endFromServer();
    },
    handler: (request, connection) => reply(connection, { body: "written" }),
  });
  try {
    await assert.rejects(
      guestFetch(connect, 43110, {
        method: "POST",
        path: "/write?path=/x",
        body: enc.encode("payload"),
      }),
      /did not reach the guest; it can be retried on a fresh connection/u,
    );
    assert.equal(server.connectCalls, 1);
    // 请求根本没到 guest，所以非幂等方法在这里重试也是安全的。
    const response = await guestFetch((p) => pool.connect(p, { fresh: true }), 43110, {
      method: "POST",
      path: "/write?path=/x",
      body: enc.encode("payload"),
    });
    assert.equal(response.status, 200);
    const posts = server.requests.filter((request) => request.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(server.connectCalls, 2);
  } finally {
    pool.stop();
  }
});

test("池化：fresh 强制新建，不复用空闲连接（给调用方重试用）", async () => {
  const { server, pool } = setup({
    handler: (request, connection) => reply(connection, { body: request.path }),
  });
  try {
    const first = await pool.connect(43110);
    first.release();
    assert.equal(server.openConnections, 1, "池里现在有一条空闲连接");
    const fresh = await pool.connect(43110, { fresh: true });
    assert.equal(server.connectCalls, 2, "fresh 不拿空闲连接，直接新建");
    assert.equal(pool.stats.reused, 0);
    fresh.discard();
  } finally {
    pool.stop();
  }
});

test("reset：作废借出中的租约，计数归零，之后仍能建满", async () => {
  const { server, pool } = setup({
    handler: (request, connection) => reply(connection, { body: request.path }),
  });
  const leases = [];
  try {
    for (let index = 0; index < 4; index += 1) leases.push(await pool.connect(43110));
    const releasedBefore = pool.stats.released;
    const discardedBefore = pool.stats.discarded;
    pool.reset();
    // 旧租约在 reset 之后归还：只关 socket，不能把这一代的计数减成负数、也不能回池。
    for (const lease of leases) lease.release();
    assert.equal(pool.stats.released, releasedBefore, "上一代的租约不能归还进新池");
    assert.equal(pool.stats.discarded, discardedBefore + 4);
    assert.equal(server.openConnections, 0, "上一代的连接必须全部关掉");
    assert.equal(server.connectCalls, 4);
    // 计数归零之后池还能重新建满 4 条 —— 这正是"漏 6 次就永久池满、只能硬刷新"的回归点。
    const again = [];
    for (let index = 0; index < 4; index += 1) again.push(await pool.connect(43110));
    assert.equal(server.connectCalls, 8);
    assert.equal(pool.stats.waitTimeouts, 0);
    for (const lease of again) lease.discard();
  } finally {
    for (const lease of leases) lease.discard();
    pool.stop();
  }
});

test("reset：清空空闲列表，之后借到的不是已经关掉的连接", async () => {
  const { server, pool, connect } = setup({
    handler: (request, connection) => reply(connection, { body: request.path }),
  });
  try {
    const lease = await pool.connect(43110);
    lease.release();
    assert.equal(server.openConnections, 1);
    pool.reset();
    assert.equal(server.openConnections, 0, "空闲连接被 reset 关掉");
    // 以前会从 idle 里 pop 出一条已经 close 的连接借出去，这条请求必然空趟。
    assert.equal(await text(await guestFetch(connect, 43110, GET("/after-reset"))), "/after-reset");
    assert.equal(server.connectCalls, 2);
    assert.equal(pool.stats.reused, 0);
  } finally {
    pool.stop();
  }
});

test("中止：AbortSignal 触发时销毁连接，不归还", async () => {
  const { server, pool, connect } = setup({ handler: (_request, _connection) => {} });
  try {
    const controller = new AbortController();
    const pending = guestFetch(connect, 43110, {
      ...GET("/hang"),
      signal: controller.signal,
    });
    await sleep(20);
    controller.abort();
    await assert.rejects(pending, /request aborted/u);
    assert.equal(pool.stats.released, 0);
    assert.ok(pool.stats.discarded >= 1);
    assert.equal(server.openConnections, 0);
  } finally {
    pool.stop();
  }
});

test("取消响应体：销毁连接，不归还", async () => {
  const { server, pool, connect } = setup({
    handler: (request, connection) => {
      // content-length 4096 但只先发 1024：正文没读完就 cancel，连接必须销毁。
      connection.push(enc.encode("HTTP/1.1 200 OK\r\ncontent-length: 4096\r\n\r\n"));
      connection.push(new Uint8Array(1024).fill(120));
    },
  });
  try {
    const response = await guestFetch(connect, 43110, GET("/cancel"));
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    await reader.cancel();
    await sleep(10);
    assert.equal(pool.stats.released, 0);
    assert.ok(pool.stats.discarded >= 1);
    assert.equal(server.openConnections, 0);
  } finally {
    pool.stop();
  }
});

test("超时：响应头超时销毁连接、不归还", async () => {
  const { server, pool, connect } = setup({ handler: (_request, _connection) => {} });
  try {
    await assert.rejects(
      guestFetch(connect, 43110, { ...GET("/hang"), timeoutMs: 30 }),
      /timed out with zero bytes received/u,
    );
    assert.equal(pool.stats.released, 0);
    assert.ok(pool.stats.discarded >= 1);
    assert.equal(server.openConnections, 0);
  } finally {
    pool.stop();
  }
});

test("一次性连接（无 release/discard，image 探针路径）仍能读完并正常关闭", async () => {
  const server = new FakeCapd({
    handler: (request, connection) => reply(connection, { body: request.path }),
  });
  try {
    assert.equal(await text(await guestFetch(server.connect, 43110, GET("/probe"))), "/probe");
    assert.equal(server.openConnections, 0, "一次性连接读完要 close");
    assert.equal(guestFetchStats.closed > 0, true);
  } finally {
    server.connections.forEach((connection) => connection.endFromServer());
  }
});

test("幂等方法表：只对读类/幂等语义的方法重试", () => {
  for (const method of ["GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE", "get", " Head "]) {
    assert.equal(isIdempotentMethod(method), true, method);
  }
  for (const method of ["POST", "PATCH", "CONNECT", ""]) {
    assert.equal(isIdempotentMethod(method), false, method);
  }
});

test("摘要行：包含池计数与向后兼容的 p50 字段", () => {
  const line = guestFetchSummary();
  assert.match(line, /calls=\d+ fresh=\d+ reused=\d+ released=\d+ closed=\d+ discarded=\d+/u);
  assert.match(line, /fresh=\d+ reused=\d+ released=\d+/u);
  assert.match(line, /connect p50=[\d?.]+ write p50=[\d?.]+ head p50=[\d?.]+ ms/u);
});

test.after(() => {
  // 桥的统计是模块级单例；给后续可能同进程跑的用例留一个干净标记即可。
  console.log(`[bridge-keepalive] ${guestFetchSummary()}`);
});
