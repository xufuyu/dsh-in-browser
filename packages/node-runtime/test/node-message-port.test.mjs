/**
 * 线程间 MessagePort（Node 语义）：on 自动 start、start 前排队、close 之后不再投递。
 *
 * 端点用 Node 原生 `worker_threads` 的 MessageChannel 适配——与浏览器里"另一个 Worker
 * 的 MessagePort"在端口语义上一致（只是环境适配器不同）。
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { MessageChannel as NodeMessageChannel } from "node:worker_threads";

import {
  createNodeMessageChannel,
  createNodeMessagePort,
  nodeMessagePortEndpoint,
} from "../src/node-message-port.ts";

/** 转移钩子：入站原生端口按同一种适配器包成 NodeMessagePort（递归）。 */
const transfer = {
  wrap: (native) => createNodeMessagePort(nodeMessagePortEndpoint(native), transfer),
};

/** 所有测试端口都登记下来，文件结束统一关掉（否则测试进程被端口句柄挂住）。 */
const natives = [];
after(() => {
  for (const native of natives) {
    native.port1.close();
    native.port2.close();
  }
});

const pair = () => {
  const native = new NodeMessageChannel();
  natives.push(native);
  const channel = createNodeMessageChannel(
    nodeMessagePortEndpoint(native.port1),
    nodeMessagePortEndpoint(native.port2),
  );
  return { channel, close: () => native.port1.close() };
};

const waitFor = async (predicate) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("condition not reached");
};

test("消息往返：port1.postMessage → port2.on('message')", async () => {
  const { channel } = pair();
  const received = [];
  channel.port2.on("message", (value) => received.push(value));
  channel.port1.postMessage({ hello: 1 });
  channel.port1.postMessage("text");
  await waitFor(() => received.length === 2);
  assert.deepEqual(received, [{ hello: 1 }, "text"]);
});

test("on() 自动 start；start() 之前的消息排队后补发", async () => {
  const native = new NodeMessageChannel();
  natives.push(native);
  const receiver = createNodeMessagePort(nodeMessagePortEndpoint(native.port2));
  const sender = createNodeMessagePort(nodeMessagePortEndpoint(native.port1));
  // 先发再 start：Node 语义要求 start 之前不投递，start 之后补发。
  sender.postMessage("early");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const received = [];
  receiver.on("message", (value) => received.push(value));
  await waitFor(() => received.length === 1);
  assert.deepEqual(received, ["early"]);
});

test("once 只收一次；off 之后不再收", async () => {
  const { channel } = pair();
  const received = [];
  const listener = (value) => received.push(value);
  channel.port2.once("message", () => received.push("once"));
  channel.port2.on("message", listener);
  channel.port1.postMessage("a");
  await waitFor(() => received.length === 2);
  channel.port2.off("message", listener);
  channel.port1.postMessage("b");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(received, ["once", "a"]);
});

test("close 之后不再投递，再 postMessage 抛 ERR_MESSAGE_PORT_CLOSED", async () => {
  const { channel } = pair();
  const received = [];
  channel.port2.on("message", (value) => received.push(value));
  channel.port1.postMessage("before");
  await waitFor(() => received.length === 1);
  channel.port2.close();
  assert.equal(channel.port2.closed, true);
  channel.port1.postMessage("after");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(received, ["before"]);
  assert.throws(
    () => channel.port2.postMessage("again"),
    (error) => error.code === "ERR_MESSAGE_PORT_CLOSED",
  );
});

test("转移 MessagePort：接收方拿到包装端口，可双向通信", async () => {
  // outer 通道负责"送端口"；inner 是被转移的那一对。
  const outerNative = new NodeMessageChannel();
  natives.push(outerNative);
  const outer = createNodeMessageChannel(
    nodeMessagePortEndpoint(outerNative.port1),
    nodeMessagePortEndpoint(outerNative.port2),
    transfer,
  );
  const innerNative = new NodeMessageChannel();
  natives.push(innerNative);
  const inner = createNodeMessageChannel(
    nodeMessagePortEndpoint(innerNative.port1),
    nodeMessagePortEndpoint(innerNative.port2),
    transfer,
  );

  const receivedPorts = [];
  outer.port2.on("message", (value, ports) => {
    assert.deepEqual(value, { go: 1 });
    assert.equal(ports?.length, 1, "接收方应拿到一个转移端口");
    const port = ports[0];
    receivedPorts.push(port);
    port.on("message", (message) => port.postMessage({ pong: message }));
  });
  // 把 inner.port2 转移出去（transferList 里放我们的包装端口）。
  outer.port1.postMessage({ go: 1 }, [inner.port2]);
  await waitFor(() => receivedPorts.length === 1, "transferred port");

  const replies = [];
  inner.port1.on("message", (value) => replies.push(value));
  inner.port1.postMessage("ping");
  await waitFor(() => replies.length === 1, "pong");
  assert.deepEqual(replies, [{ pong: "ping" }]);
});
