/**
 * capability 帧协议 v2：24 字节固定头（新增 realm u32）。
 *
 * 这个用例钉布局本身：任何一侧（`wire.ts` / `capd/src/wire.rs`）改字段顺序或宽度都会
 * 在这里失败，而不是等到页面上出现玄学的 fd 串号。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  WIRE_HEADER_BYTES,
  decodeResponseFrame,
  WIRE_MAGIC,
  WIRE_TYPE_REQUEST,
  WIRE_TYPE_RESPONSE,
  WIRE_VERSION,
  decodeWireHeader,
  decodeWireRequest,
  decodeWireResponse,
  encodeWireRequest,
  encodeWireResponse,
} from "../src/capability/wire.ts";

test("帧头布局：24 字节，magic/version/type/flags/id/opLen/status/metaLen/bodyLen/realm", () => {
  assert.equal(WIRE_HEADER_BYTES, 24);
  assert.equal(WIRE_VERSION, 2);
  const frame = encodeWireRequest({
    id: 7,
    op: "stat",
    params: { path: "/data/x" },
    realm: 9,
  });
  assert.equal(frame[0], WIRE_MAGIC);
  assert.equal(frame[1], 2);
  assert.equal(frame[2], WIRE_TYPE_REQUEST);
  assert.equal(frame[3], 0);
  const view = new DataView(frame.buffer);
  assert.equal(view.getUint32(4, true), 7);
  assert.equal(view.getUint16(8, true), 4); // "stat"
  assert.equal(view.getUint16(10, true), 0);
  assert.equal(view.getUint32(12, true) > 0, true); // meta JSON
  assert.equal(view.getUint32(16, true), 0); // body 为空
  assert.equal(view.getUint32(20, true), 9, "realm 写在偏移 20");
  // payload 从偏移 24 开始。
  assert.equal(new TextDecoder().decode(frame.subarray(24, 28)), "stat");
});

test("request 往返：realm 默认 0，可显式携带", () => {
  const plain = encodeWireRequest({ id: 1, op: "stat", params: {} });
  const header = decodeWireHeader(plain.subarray(0, WIRE_HEADER_BYTES));
  assert.equal(header.realm, 0);
  const request = decodeWireRequest(header, plain.subarray(WIRE_HEADER_BYTES));
  assert.equal(request.op, "stat");
  assert.equal(request.realm, 0);

  const tagged = encodeWireRequest({ id: 2, op: "read", params: { fd: 3 }, realm: 42 });
  const taggedHeader = decodeWireHeader(tagged.subarray(0, WIRE_HEADER_BYTES));
  assert.equal(taggedHeader.realm, 42);
  assert.equal(decodeWireRequest(taggedHeader, tagged.subarray(24)).realm, 42);
});

test("response 回显 realm；状态/flags 语义不变", () => {
  const frame = encodeWireResponse({
    id: 5,
    status: 200,
    error: false,
    kind: "json",
    body: new TextEncoder().encode('{"ok":true}'),
    realm: 42,
  });
  assert.equal(frame[2], WIRE_TYPE_RESPONSE);
  const header = decodeWireHeader(frame.subarray(0, WIRE_HEADER_BYTES));
  assert.equal(header.realm, 42);
  assert.equal(header.status, 200);
  const response = decodeWireResponse(header, frame.subarray(WIRE_HEADER_BYTES));
  assert.equal(response.kind, "json");
  assert.equal(response.realm, 42);
  assert.equal(new TextDecoder().decode(response.body), '{"ok":true}');
});

test("版本不匹配（v1 头）直接 EINVAL，不做兼容猜测", () => {
  const frame = encodeWireRequest({ id: 1, op: "stat", params: {} });
  const v1 = frame.slice();
  v1[1] = 1;
  assert.throws(
    () => decodeWireHeader(v1),
    (error) => error.code === "EINVAL",
  );
});

test("客户端解码：响应帧 → status/headers/body（json / binary / 空）", () => {
  const json = encodeWireResponse({
    id: 1,
    status: 200,
    error: false,
    kind: "json",
    body: new TextEncoder().encode('{"ok":true}'),
  });
  const jsonView = decodeResponseFrame(json.buffer);
  assert.equal(jsonView.status, 200);
  assert.deepEqual(jsonView.headers, { "content-type": "application/json" });
  assert.equal(new TextDecoder().decode(jsonView.body), '{"ok":true}');
  assert.equal(jsonView.error, false);

  const binary = encodeWireResponse({
    id: 2,
    status: 200,
    error: false,
    kind: "binary",
    body: new Uint8Array([1, 2, 3]),
  });
  assert.deepEqual(decodeResponseFrame(binary).headers, {
    "content-type": "application/octet-stream",
  });

  const empty = encodeWireResponse({
    id: 3,
    status: 204,
    error: false,
    kind: "empty",
    body: new Uint8Array(0),
  });
  const emptyView = decodeResponseFrame(empty);
  assert.equal(emptyView.status, 204);
  assert.equal(emptyView.body.byteLength, 0);
  assert.deepEqual(emptyView.headers, {});
});

test("客户端解码：错误响应保留 status/body（capd 的 JSON 错误体不被吞）", () => {
  const failure = encodeWireResponse({
    id: 9,
    status: 404,
    error: true,
    kind: "json",
    body: new TextEncoder().encode('{"code":"ENOENT","message":"x"}'),
  });
  const view = decodeResponseFrame(failure);
  assert.equal(view.status, 404);
  assert.equal(view.error, true);
  assert.equal(new TextDecoder().decode(view.body), '{"code":"ENOENT","message":"x"}');
});
