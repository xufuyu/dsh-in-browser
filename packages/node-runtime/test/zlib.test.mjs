/**
 * `node:zlib` 假面：同步/回调/流三条路径都用 fflate 实现；brotli 明确不可用。
 * 关键契约（与 Node 一致）：所有 public 返回点都是真 Buffer（`Buffer.isBuffer` 为 true、
 * `toString('utf8')` 按编码解），流 `data` 事件的 chunk 也是 Buffer。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createNodeRuntime } from "../src/index.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));
const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform },
});
const RuntimeBuffer = runtime.require("node:buffer").Buffer;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

test("gzip/deflate 同步往返，且返回真 Buffer", () => {
  const zlib = runtime.require("node:zlib");
  const text = "hello hello hello hello 你好";
  const gzipped = zlib.gzipSync(encoder.encode(text));
  const deflated = zlib.deflateSync(encoder.encode(text));
  const raw = zlib.deflateRawSync(encoder.encode(text));
  assert.ok(RuntimeBuffer.isBuffer(gzipped), "gzipSync 应返回 Buffer");
  assert.ok(RuntimeBuffer.isBuffer(deflated), "deflateSync 应返回 Buffer");
  assert.ok(RuntimeBuffer.isBuffer(raw), "deflateRawSync 应返回 Buffer");
  assert.equal(decoder.decode(zlib.gunzipSync(gzipped)), text);
  assert.equal(decoder.decode(zlib.inflateSync(deflated)), text);
  assert.equal(decoder.decode(zlib.inflateRawSync(raw)), text);
  // Buffer 的 toString(encoding) 必须按编码解码（Uint8Array.toString() 是逗号数字）。
  assert.equal(zlib.gunzipSync(gzipped).toString("utf8"), text);
});

test("gzip 回调形式，回调结果也是 Buffer", async () => {
  const zlib = runtime.require("node:zlib");
  const compressed = await new Promise((resolve, reject) => {
    zlib.gzip(encoder.encode("callback"), (error, result) =>
      error ? reject(error) : resolve(result),
    );
  });
  assert.ok(RuntimeBuffer.isBuffer(compressed), "gzip 回调结果应是 Buffer");
  assert.equal(decoder.decode(zlib.gunzipSync(compressed)), "callback");
});

test("createGunzip 兼容 minizlib 的私有 `_handle` / `_processChunk`（npm 解 gzip 响应）", () => {
  const zlib = runtime.require("node:zlib");
  const stream = zlib.createGunzip({});
  // minizlib 直接摸这两样：`stream._handle.close`（临时 no-op）与 `stream._processChunk`。
  assert.equal(typeof stream._processChunk, "function");
  assert.equal(typeof stream._handle, "object");
  assert.equal(typeof stream._handle.close, "function");
  assert.equal(typeof stream.close, "function");
  const gz = zlib.gzipSync(encoder.encode("hello minizlib"));
  // 分两块喂：第一块解不开（返回空，继续攒），第二块齐了才出结果。
  const half = Math.floor(gz.length / 2);
  const first = stream._processChunk(gz.subarray(0, half), 2);
  assert.equal(first.length, 0, "半截数据解不开时应返回空 Buffer");
  const second = stream._processChunk(gz.subarray(half), 2);
  assert.equal(decoder.decode(second), "hello minizlib");
});

test("crc32 已知向量", () => {
  const zlib = runtime.require("node:zlib");
  assert.equal(zlib.crc32(encoder.encode("abc")), 0x352441c2);
  assert.equal(zlib.crc32(new Uint8Array(0)), 0);
});

test("createGzip 流：chunk 是 Buffer，写进去的数据能被 gunzipSync 解回", async () => {
  const zlib = runtime.require("node:zlib");
  const stream = zlib.createGzip();
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(chunk));
  const done = new Promise((resolve) => stream.on("end", resolve));
  stream.write(encoder.encode("stream-"));
  stream.write(encoder.encode("data"));
  stream.end();
  await done;
  assert.ok(chunks.length > 0);
  for (const chunk of chunks) assert.ok(RuntimeBuffer.isBuffer(chunk), "流 data chunk 应是 Buffer");
  const compressed = RuntimeBuffer.concat(chunks);
  assert.ok(RuntimeBuffer.isBuffer(compressed), "Buffer.concat 结果应是 Buffer");
  assert.equal(decoder.decode(zlib.gunzipSync(compressed)), "stream-data");
});

test("brotli：解压真实 br 数据（纯 JS brotli 解码器）", async () => {
  const zlib = runtime.require("node:zlib");
  const { brotliCompressSync: hostCompress } = await import("node:zlib");
  const text = "hello brotli ".repeat(64);
  assert.equal(decoder.decode(zlib.brotliDecompressSync(hostCompress(encoder.encode(text)))), text);
  // 浏览器运行时没有同步 brotli 编码器；诚实报不可用，不返回假数据。
  assert.throws(
    () => zlib.brotliCompressSync(text),
    (error) => error.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  );
  const stream = zlib.createBrotliDecompress();
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  const done = new Promise((resolve) => stream.on("end", resolve));
  stream.write(hostCompress(encoder.encode(text)));
  stream.end();
  await done;
  assert.equal(decoder.decode(Buffer.concat(chunks)), text);
});
