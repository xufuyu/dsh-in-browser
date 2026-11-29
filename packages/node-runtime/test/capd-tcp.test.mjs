/**
 * `net/capd-tcp.ts`：两处消费者（node 运行时的 capd 传输、VM Worker 的预览连接器）共用的
 * 协议切分规则。这里锁的是最容易退化的三条：行尾之后是载荷、`ERR` 行解析、不够一行时说"还要"。
 *
 * 跑法：node --test packages/node-runtime/test/capd-tcp.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  CAPD_HANDSHAKE_MAX_BYTES,
  encodeCapdTokenLine,
  readCapdHandshake,
} from "../src/net/capd-tcp.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

test("握手：还没有换行时返回 need-more", () => {
  assert.deepEqual(readCapdHandshake(enc.encode("OK")), { kind: "need-more" });
  assert.deepEqual(readCapdHandshake(new Uint8Array(0)), { kind: "need-more" });
});

test("握手：OK 之后同一批的字节原样作为载荷交还", () => {
  const outcome = readCapdHandshake(enc.encode("OK\nHTTP/1.1 200 OK\r\n\r\nbody"));
  assert.equal(outcome.kind, "ok");
  assert.equal(dec.decode(outcome.rest), "HTTP/1.1 200 OK\r\n\r\nbody");
});

test("握手：只有 OK 行时载荷为空", () => {
  const outcome = readCapdHandshake(enc.encode("OK\n"));
  assert.equal(outcome.kind, "ok");
  assert.equal(outcome.rest.byteLength, 0);
});

test("握手：载荷里带二进制（含 0x00 / 0x0a）不被截断", () => {
  const payload = new Uint8Array([0x00, 0x0a, 0xff, 0x0d]);
  const buffer = new Uint8Array(4 + payload.byteLength);
  buffer.set(enc.encode("OK\r\n"), 0);
  buffer.set(payload, 4);
  const outcome = readCapdHandshake(buffer);
  assert.equal(outcome.kind, "ok");
  assert.deepEqual([...outcome.rest], [...payload]);
});

test("握手：ERR 行解析出 code 与 message", () => {
  const outcome = readCapdHandshake(
    enc.encode(
      "ERR ENOENT token not found or expired: abc (pending connections expire after 10s)\n",
    ),
  );
  assert.equal(outcome.kind, "error");
  assert.equal(outcome.code, "ENOENT");
  assert.match(outcome.message, /token not found or expired: abc/u);
});

test("握手：ERR 行没有 message 时给出兜底说明，不伪造 code", () => {
  const outcome = readCapdHandshake(enc.encode("ERR EMFILE\n"));
  assert.equal(outcome.kind, "error");
  assert.equal(outcome.code, "EMFILE");
  assert.equal(outcome.message, "data plane handshake rejected");
});

test("握手：认不出的行 code 为 null（调用方各自决定报哪个 errno）", () => {
  const outcome = readCapdHandshake(enc.encode("something else\n"));
  assert.equal(outcome.kind, "error");
  assert.equal(outcome.code, null);
  assert.match(outcome.message, /unrecognized data plane handshake reply/u);
});

test("token 行：编码成 `token\\n`", () => {
  assert.equal(dec.decode(encodeCapdTokenLine("abc123")), "abc123\n");
});

test("token 行：超长时抛错（capd 会把脏 token 行当断连）", () => {
  assert.throws(
    () => encodeCapdTokenLine("x".repeat(CAPD_HANDSHAKE_MAX_BYTES * 2)),
    /token line is/u,
  );
});
