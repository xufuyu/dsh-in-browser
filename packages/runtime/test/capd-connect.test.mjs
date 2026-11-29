/**
 * `capd-connect.ts`：`tcp-connect` 控制帧 → 数据面 `token\n`/`OK\n` 握手。
 *
 * 用假的 control/data 依赖锁三件容易错的事：
 *   1. token 行写成 `token\n`；
 *   2. **`OK\n` 同一批读到的剩余字节属于载荷**（vsock 一次读可能把响应头拼在握手行后面）；
 *   3. 握手之后读到空 chunk 时不能空手返回（ReadableStream 不会自己再 pull，流会永久挂住）。
 *
 * 跑法：node --test packages/runtime/test/capd-connect.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

import { capdConnect } from "../src/capd-connect.ts";
import { encodeWireResponse } from "../src/capability/wire.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 把一次 `tcp-connect` 的响应编成 wire 帧。 */
function controlFrame(body, { status = 200, error = false } = {}) {
  return encodeWireResponse({
    id: 0,
    status,
    error,
    kind: "json",
    body: encoder.encode(typeof body === "string" ? body : JSON.stringify(body)),
  });
}

/** 一次性的 control：返回给定的帧（或抛错）。 */
function fakeControl(frame) {
  const calls = [];
  return {
    calls,
    control: async (request, timeoutMs) => {
      calls.push({ request, timeoutMs });
      if (frame instanceof Error) throw frame;
      return frame;
    },
  };
}

/**
 * 假数据面：按顺序吐出 `chunks`（每 pull 一块），记录调用方写进来的字节。
 *
 * `enqueue(new Uint8Array(0))` 用来测"空 chunk"分支——真实 vsock 也可能给空块。
 */
function fakeData(chunks) {
  const written = [];
  let index = 0;
  const readable = new ReadableStream({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const chunk = chunks[index];
      index += 1;
      controller.enqueue(chunk instanceof Uint8Array ? chunk : encoder.encode(chunk));
    },
  });
  const writable = new WritableStream({
    write(chunk) {
      written.push(decoder.decode(chunk));
    },
  });
  let closed = false;
  return {
    written,
    socket: {
      readable,
      writable,
      closed: Promise.resolve("closed"),
      close() {
        closed = true;
      },
    },
    get closed() {
      return closed;
    },
  };
}

/** 读完一整条流（把空块过滤掉）。 */
async function readAll(stream) {
  const reader = stream.getReader();
  const parts = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done === true) break;
    if (value !== undefined && value.byteLength > 0) parts.push(value);
  }
  return decoder.decode(new Uint8Array(Buffer.concat(parts.map((part) => Buffer.from(part)))));
}

test("capd-connect：写 token 行、读 OK，并把同包的剩余字节当载荷交出去", async () => {
  const { control, calls } = fakeControl(controlFrame({ token: "tok-1", localPort: 5000 }));
  const data = fakeData(["OK\nHTTP/1.1 200 OK\r\n\r\n"]);
  const socket = await capdConnect({ control, openData: async () => data.socket }, 3080);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].timeoutMs, 30_000);
  assert.deepEqual([...data.written], ["tok-1\n"], "token 行必须是 `token\\n`");
  assert.equal(await readAll(socket.readable), "HTTP/1.1 200 OK\r\n\r\n");
});

test("capd-connect：握手行与载荷分块到达时也能正确拼接", async () => {
  const { control } = fakeControl(controlFrame({ token: "t2" }));
  const data = fakeData(["OK\nfir", "st-", "second"]);
  const socket = await capdConnect({ control, openData: async () => data.socket }, 3080);
  assert.equal(await readAll(socket.readable), "first-second");
});

test("capd-connect：握手后的空 chunk 不会把流挂住", async () => {
  const { control } = fakeControl(controlFrame({ token: "t3" }));
  const data = fakeData(["OK\n", new Uint8Array(0), "payload"]);
  const socket = await capdConnect({ control, openData: async () => data.socket }, 3080);
  assert.equal(await readAll(socket.readable), "payload");
});

test("capd-connect：数据面回 ERR 行时如实报错，并关掉那条连接", async () => {
  const { control } = fakeControl(controlFrame({ token: "t4" }));
  const data = fakeData([
    "ERR ENOENT token not found or expired: t4 (pending connections expire after 10s)\n",
  ]);
  await assert.rejects(
    capdConnect({ control, openData: async () => data.socket }, 3080),
    /ENOENT: token not found or expired/u,
  );
  assert.equal(data.closed, true, "握手失败必须收掉数据面连接");
});

test("capd-connect：tcp-connect 返回错误状态时带出 capd 的 errno 与 message", async () => {
  const { control } = fakeControl(
    controlFrame(
      { code: "ECONNREFUSED", message: "connect to 127.0.0.1:3080 failed: Connection refused" },
      { status: 502, error: true },
    ),
  );
  await assert.rejects(
    capdConnect({ control, openData: async () => fakeData([]).socket }, 3080),
    /ECONNREFUSED: connect to 127\.0\.0\.1:3080 failed/u,
  );
});

test("capd-connect：响应里没有 token 时不能当成连上了", async () => {
  const { control } = fakeControl(controlFrame({ localPort: 5000 }));
  await assert.rejects(
    capdConnect({ control, openData: async () => fakeData(["OK\n"]).socket }, 3080),
    /returned no token/u,
  );
});

test("capd-connect：control 抛错时原样上抛（不伪装成连上了）", async () => {
  const { control } = fakeControl(new Error("capability channel is not connected"));
  await assert.rejects(
    capdConnect({ control, openData: async () => fakeData([]).socket }, 3080),
    /capability channel is not connected/u,
  );
});

test("capd-connect：握手超时会报超时而不是永远挂着", async () => {
  const { control } = fakeControl(controlFrame({ token: "t5" }));
  // 永远不吐数据的 readable：`pull` 只在被拉时调用，这里连 pull 都不给数据。
  const socket = {
    readable: new ReadableStream({ pull() {} }),
    writable: new WritableStream({ write() {} }),
    closed: new Promise(() => {}),
    close() {},
  };
  await assert.rejects(
    capdConnect({ control, openData: async () => socket, handshakeTimeoutMs: 20 }, 3080),
    /timed out after 20 ms/u,
  );
});
