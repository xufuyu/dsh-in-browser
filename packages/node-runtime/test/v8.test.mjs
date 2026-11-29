/**
 * `node:v8` 假面：serialize/deserialize 往返（带类型标签的 JSON）。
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

test("v8.serialize / deserialize：对象、字节、Map、Date、BigInt 往返", () => {
  const v8 = runtime.require("node:v8");
  const value = {
    text: "hello",
    count: 3,
    bytes: new Uint8Array([1, 2, 3]),
    map: new Map([["key", { nested: true }]]),
    when: new Date(0),
    big: 12345678901234567890n,
    list: [1, "two", null],
  };
  const copy = v8.deserialize(v8.serialize(value));
  assert.deepEqual(copy, value);
  assert.equal(copy.big, 12345678901234567890n);
  assert.equal(copy.when.getTime(), 0);
});

test("v8 堆统计返回零值而不是抛错", () => {
  const v8 = runtime.require("node:v8");
  const heap = v8.getHeapStatistics();
  assert.equal(heap.used_heap_size, 0);
  assert.equal(typeof v8.cachedDataVersionTag(), "number");
  assert.throws(
    () => v8.writeHeapSnapshot("/tmp/x"),
    (error) => error.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  );
});
