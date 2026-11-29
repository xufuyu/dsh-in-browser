/**
 * 同步 lane（SAB）的帧统一契约：客户端写一条 wire 请求帧，Broker 只按 id 转发，
 * 响应帧原样回填（客户端自己解码）。
 *
 * 这里直接驱动 Broker 的 SAB 循环（模拟客户端写 control/data），因为真正的
 * `DshCapabilityClient.sync()` 会在同一线程上 `Atomics.wait`，测试里没法与 Broker
 * 同线程互等。VM 侧用假端口回帧。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MessageChannel } from "node:worker_threads";

import { CapabilityBroker } from "../../runtime/src/capability/broker.ts";
import {
  WIRE_HEADER_BYTES,
  decodeResponseFrame,
  decodeWireHeader,
  decodeWireRequest,
  encodeWireRequest,
  encodeWireResponse,
} from "../../runtime/src/capability/wire.ts";

const SYNC_CONTROL_WORDS = 16;
const DATA_BYTES = 1024 * 1024;
const JSON_OFFSET = 64 * 1024;

/** 等 control[0] 变成目标状态（Broker 在事件循环里推进，不能让测试线程阻塞）。 */
const waitForState = async (control, state) => {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (Atomics.load(control, 0) === state) return;
    await Atomics.waitAsync(control, 0, Atomics.load(control, 0), 50).value;
  }
  throw new Error(`sync lane did not reach state ${String(state)}`);
};

const createHarness = (reply) => {
  const dsh = new MessageChannel();
  const vm = new MessageChannel();
  const broker = new CapabilityBroker({ vmPort: vm.port1 });
  // lane 由宿主注册（没有"主客户端"特权）：测试里直接把 DSH 侧端口挂上去。
  broker.registerLane("test-lane", dsh.port1);
  const seen = [];
  vm.port2.onmessage = (event) => {
    const message = event.data;
    if (message?.type !== "cap-request") return;
    const bytes = new Uint8Array(message.frame);
    const header = decodeWireHeader(bytes.subarray(0, WIRE_HEADER_BYTES));
    seen.push(decodeWireRequest(header, bytes.subarray(WIRE_HEADER_BYTES)));
    const response = encodeWireResponse(reply(seen.length)).slice();
    vm.port2.postMessage({ type: "cap-response", id: message.id, frame: response.buffer });
  };
  const control = new Int32Array(new SharedArrayBuffer(SYNC_CONTROL_WORDS * 4));
  const data = new Uint8Array(new SharedArrayBuffer(DATA_BYTES));
  const ready = new Promise((resolve) => {
    dsh.port2.onmessage = (event) => {
      if (event.data?.type === "sync-ready") resolve();
    };
  });
  dsh.port2.postMessage({
    type: "sync-init",
    control: control.buffer,
    data: data.buffer,
    realm: 7,
  });
  const send = (frame) => {
    data.set(frame, 0);
    Atomics.store(control, 1, frame.byteLength);
    Atomics.store(control, 2, 0);
    Atomics.store(control, 6, 1);
    Atomics.store(control, 0, 1);
    Atomics.notify(control, 0);
  };
  return {
    broker,
    seen,
    ready,
    control,
    data,
    send,
    close() {
      dsh.port1.close();
      dsh.port2.close();
      vm.port1.close();
      vm.port2.close();
    },
  };
};

test("同步 lane：Broker 转发客户端编码的帧，响应帧原样回填", async () => {
  const harness = createHarness(() => ({
    id: 0,
    status: 200,
    error: false,
    kind: "json",
    body: new TextEncoder().encode(JSON.stringify({ fd: 9 })),
  }));
  try {
    await harness.ready;
    const frame = encodeWireRequest({
      id: 1,
      op: "fd-open",
      params: { path: "/data/x", flags: 0, mode: 438 },
      realm: 7,
    }).slice();
    harness.send(frame);
    await waitForState(harness.control, 2);

    // 请求帧被原样转发：VM 侧看到的 op/params/realm 都在帧里。
    assert.equal(harness.seen.length, 1);
    assert.equal(harness.seen[0].op, "fd-open");
    assert.deepEqual(harness.seen[0].params, { path: "/data/x", flags: 0, mode: 438 });
    assert.equal(harness.seen[0].realm, 7);

    // 响应帧原样回填：客户端按帧解码，control[4] 不再使用。
    const frameLength = Atomics.load(harness.control, 3);
    assert.equal(Atomics.load(harness.control, 4), 0);
    assert.equal(Atomics.load(harness.control, 5), 1);
    const view = decodeResponseFrame(harness.data.slice(0, frameLength));
    assert.equal(view.status, 200);
    assert.equal(view.kind, "json");
    assert.deepEqual(JSON.parse(new TextDecoder().decode(view.body)), { fd: 9 });
  } finally {
    harness.close();
  }
});

test("同步 lane：错误响应帧保留 status/错误体（不是被 Broker 重新编码的 JSON）", async () => {
  const harness = createHarness(() => ({
    id: 0,
    status: 404,
    error: true,
    kind: "json",
    body: new TextEncoder().encode(JSON.stringify({ code: "ENOENT", message: "missing" })),
  }));
  try {
    await harness.ready;
    harness.send(
      encodeWireRequest({ id: 2, op: "stat", params: { path: "/nope" }, realm: 7 }).slice(),
    );
    await waitForState(harness.control, 2);
    const frameLength = Atomics.load(harness.control, 3);
    const view = decodeResponseFrame(harness.data.slice(0, frameLength));
    assert.equal(view.status, 404);
    assert.equal(view.error, true);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(view.body)), {
      code: "ENOENT",
      message: "missing",
    });
  } finally {
    harness.close();
  }
});

test("同步 lane：坏帧（magic/version 不对）回一条固定错误帧，不让 Broker 崩", async () => {
  const harness = createHarness(() => ({
    id: 0,
    status: 200,
    error: false,
    kind: "empty",
    body: new Uint8Array(0),
  }));
  try {
    await harness.ready;
    const garbage = new Uint8Array(48);
    harness.data.set(garbage, 0);
    Atomics.store(harness.control, 1, garbage.byteLength);
    Atomics.store(harness.control, 2, 0);
    Atomics.store(harness.control, 6, 3);
    Atomics.store(harness.control, 0, 1);
    Atomics.notify(harness.control, 0);
    await waitForState(harness.control, 2);
    const frameLength = Atomics.load(harness.control, 3);
    const view = decodeResponseFrame(harness.data.slice(0, frameLength));
    assert.equal(view.error, true);
    assert.equal(JSON.parse(new TextDecoder().decode(view.body)).code, "EINVAL");
    assert.equal(harness.seen.length, 0, "坏帧不能转发给 VM");
  } finally {
    harness.close();
  }
});
