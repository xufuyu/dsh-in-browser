/**
 * capability 异步 lane 的 `Response` 构造回归：204 是 null-body status，不能带 body。
 * 0 字节 body 会让构造抛 TypeError，异步调用永远不 resolve。
 *
 * v2 起客户端自己编码/解码 wire 帧、Broker 只做透明转发，所以这里的假 Broker
 * 也按真实链路收发帧：解 request 帧 → 回一条响应帧。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { attachDshCapabilityClient } from "../../runtime/src/capability/dsh-client.ts";
import {
  WIRE_HEADER_BYTES,
  decodeWireHeader,
  decodeWireRequest,
  encodeWireResponse,
} from "../../runtime/src/capability/wire.ts";

/** 建一条"客户端 ↔ 假 Broker"的 MessageChannel；假 Broker 按 reply 决定回什么响应帧。 */
function connectFakeBroker(reply) {
  const channel = new MessageChannel();
  const client = attachDshCapabilityClient(channel.port1);
  const seen = [];
  channel.port2.onmessage = (event) => {
    const message = event.data;
    if (message?.type !== "cap-call") return;
    const bytes = new Uint8Array(message.frame);
    const header = decodeWireHeader(bytes.subarray(0, WIRE_HEADER_BYTES));
    const request = decodeWireRequest(header, bytes.subarray(WIRE_HEADER_BYTES));
    seen.push(request);
    const response = reply(request);
    if (response === null) return;
    const frame = encodeWireResponse(response);
    channel.port2.postMessage({
      type: "cap-response",
      id: message.id,
      frame: frame.buffer,
    });
  };
  return { client, seen, close: () => channel.port1.close() };
}

test("capability 异步 lane：204 空响应 → Response body 必须是 null（不抛 null-body 错）", async () => {
  const { client, seen, close } = connectFakeBroker(() => ({
    id: 0,
    status: 204,
    error: false,
    kind: "empty",
    // 关键：真实链路里空响应也可能带 0 字节 body；客户端必须按规范把它变成 null。
    body: new Uint8Array(0),
  }));
  try {
    const response = await client.request("fd-close", { fd: 1 });
    assert.equal(response.status, 204);
    assert.equal(response.body, null, "204 的 Response 不能有 ReadableStream body");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].op, "fd-close");
    assert.equal(seen[0].realm, 0, "客户端编码的帧头带 realm（缺省 0）");
  } finally {
    close();
  }
});

test("capability 异步 lane：200 JSON 响应仍然正常解析", async () => {
  const { client, close } = connectFakeBroker(() => ({
    id: 0,
    status: 200,
    error: false,
    kind: "json",
    body: new TextEncoder().encode(JSON.stringify({ fd: 7 })),
  }));
  try {
    const response = await client.request("fd-open", { path: "/tmp/x", flags: 0, mode: 438 });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { fd: 7 });
  } finally {
    close();
  }
});
