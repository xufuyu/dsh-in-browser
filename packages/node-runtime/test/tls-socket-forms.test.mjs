/**
 * `tls.TLSSocket` 的两种构造形态 + 自省形态（http2-wrapper 的
 * `new TLSSocket(new PassThrough)._handle._parentWrap.constructor`）。
 *
 * 关键回归：把流当 options 会得出"没有 host/port"的假连接 —— 之前正是它让 http2-wrapper
 * 在 import 期就抛 `TLS session creation failed`，后来又变成 `Port ... NaN` / 连
 * 127.0.0.1:443。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createCapdFsHost } from "../src/fs-capd.ts";
import { createNodeRuntime } from "../src/index.ts";
import { createHostTransport } from "./host-fs.mjs";

const root = join(import.meta.dirname, "..");
const index = JSON.parse(readFileSync(join(root, "vendor", "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(root, "vendor", "node-lib.bundle")));
const tlsWasm = new Uint8Array(readFileSync(join(root, "assets", "rustls.wasm")));

const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: {
    version: `v${String(index.version)}`,
    platform: process.platform,
    cwd: () => process.cwd(),
  },
  fs: createCapdFsHost(createHostTransport()),
  tlsWasm,
});

const { TLSSocket } = runtime.require("node:tls");
const { PassThrough } = runtime.require("node:stream");

/**
 * 只写入、不回灌的假流。
 *
 * `TLSSocket` 判定"第一个参数是流"要求 `read`/`write`/`push` 齐全（`isStreamLike`），
 * 所以不能用 `Writable`；而普通 `PassThrough` 会把写进去的 ClientHello 顺着 `data`
 * 回灌给 `#feed`，rustls 报 `InappropriateHandshakeMessage`。把 `push` 变成丢弃即可
 * （`read` 不够：flowing 模式下 `push` 会直接 emit）。
 */
const sink = (inform) => {
  const stream = new PassThrough();
  stream.push = () => true;
  if (inform !== undefined) {
    const write = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => {
      inform(Buffer.from(chunk));
      return write(chunk, ...rest);
    };
  }
  return stream;
};

test("new TLSSocket(stream)：自省形态不抛错、也不自己连端口", () => {
  const socket = new TLSSocket(sink());
  // 没有 server name 就没有会话：真用它收发数据才由 `_write` 如实报错。
  assert.equal(socket.servername, "");
  assert.equal(typeof socket._handle._parentWrap.constructor, "function");
  socket.destroy();
});

test("new TLSSocket(stream, options) 从 options 取 servername（不是从流上猜）", () => {
  const socket = new TLSSocket(sink(), {
    host: "example.com",
    servername: "example.com",
  });
  assert.equal(socket.servername, "example.com");
  socket.destroy();
});

test("connect 阶段就发 ClientHello：undici 的 connector 要等 secureConnect 才写请求头", () => {
  // 回归：握手推迟到第一次 `_write` 时，`socket.once("secureConnect")` 永远不触发 ——
  // undici 的 fetch 对 https 目标就是"等到 secureConnect 再发请求"，两边互等，所有 HTTPS 挂死。
  const chunks = [];
  const socket = new TLSSocket(
    sink((chunk) => chunks.push(chunk)),
    {
      host: "example.com",
      servername: "example.com",
    },
  );
  const hello = Buffer.concat(chunks);
  assert.ok(hello.length > 0, "构造完就该发出 ClientHello");
  assert.equal(hello[0], 0x16, "TLS record: handshake");
  assert.equal(hello[1], 0x03, "TLS record: major version 3");
  socket.destroy();
});

test("握手完成前的写会排队：不再触发 rustls 的 writer returned 0", async () => {
  // 回归：`_write` 曾把整个 chunk 直接交给 rustls。握手期它只缓冲 64 KiB，超出返回 Ok(0)，
  // wasm 侧报 "writer returned 0" —— 一个 256 KiB 的 HTTPS 请求体会整条失败，上层只剩
  // undici 的 "fetch failed"，DSH 再裹成 "DeepSeek Messages transport failed"。
  const socket = new TLSSocket(sink(), { host: "example.com", servername: "example.com" });
  const errors = [];
  socket.on("error", (error) => errors.push(error.message));
  socket.write(new Uint8Array(256 * 1024).fill(0x78));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(errors, [], "握手前的写必须排队，不能直接打到 rustls");
  assert.equal(socket.destroyed, false);
  socket.destroy();
});

test("没有 server name 的 TLS socket：写数据时把错误交给回调（不假装写成功）", () => {
  const socket = new TLSSocket(new PassThrough());
  let reported;
  socket._write(new Uint8Array([1, 2, 3]), "buffer", (error) => {
    reported = error;
  });
  assert.ok(reported instanceof Error, "错误必须交回 writable 的回调");
  assert.match(reported.message, /no server name/u);
  socket.destroy();
});

test("TLSSocket._handle.getAsyncId：_http_client 的 responseKeepAlive 无条件调用", () => {
  // 回归：Node 24 的 `_http_client.responseKeepAlive()` 在 keep-alive 响应结束时直接
  // `socket._handle.getAsyncId()`，不检查方法是否存在。TLS socket 的假句柄缺了它就是
  // "Uncaught TypeError: socket._handle.getAsyncId is not a function"（npm view 的
  // registry 请求正好走这条路），进程随后在收尾阶段崩掉。
  const standalone = new TLSSocket(new PassThrough());
  assert.equal(typeof standalone._handle.getAsyncId, "function");
  const first = standalone._handle.getAsyncId();
  assert.equal(typeof first, "number");
  assert.equal(standalone._handle.getAsyncId(), first, "同一个 socket 的 async id 必须稳定");
  // _http_agent 的 free-socket 守卫：installFreeSocketDataGuard 会置 reading 并调 readStart；
  // 复用路径（removeFreeSocketDataGuard）把 onread 设回 onStreamRead，必须复位 reading。
  assert.equal(typeof standalone._handle.readStart, "function");
  assert.equal(standalone._handle.readStart(), 0);
  assert.equal(standalone._handle.reading, true);
  standalone._handle.onread = () => {};
  assert.equal(standalone._handle.reading, false, "复用时 reading 必须复位，否则首帧会被误杀");
  assert.equal(standalone._handle.readStop(), 0);
  standalone.destroy();

  // 有底层 TCP 句柄时委托给它（与 Node 的 TLSSocket/TLSWrap 语义一致）。
  const underlying = new PassThrough();
  underlying._handle = { getAsyncId: () => 4242 };
  const wrapped = new TLSSocket(underlying);
  assert.equal(wrapped._handle.getAsyncId(), 4242);
  wrapped.destroy();
});
