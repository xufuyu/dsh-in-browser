/**
 * `node:crypto` 的同步面：哈希/HMAC 走 @noble/hashes，随机数走 WebCrypto。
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

test("createHash：SHA-256 已知向量与流式更新", () => {
  const crypto = runtime.require("node:crypto");
  const expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  assert.equal(crypto.createHash("sha256").update("abc").digest("hex"), expected);
  const streaming = crypto.createHash("sha256");
  streaming.update("a");
  streaming.update("bc");
  assert.equal(streaming.digest("hex"), expected);
});

test("createHash：base64 输出与不同算法", () => {
  const crypto = runtime.require("node:crypto");
  const base64 = crypto.createHash("sha256").update("abc").digest("base64");
  assert.equal(
    Buffer.from(base64, "base64").toString("hex"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.equal(crypto.createHash("sha512").update("abc").digest("hex").length, 128);
  assert.equal(
    crypto.createHash("sha1").update("abc").digest("hex"),
    "a9993e364706816aba3e25717850c26c9cd0d89d",
  );
});

test("createHmac：SHA-256 已知向量", () => {
  const crypto = runtime.require("node:crypto");
  const mac = crypto.createHmac("sha256", "key").update("abc").digest("hex");
  assert.equal(mac, "9c196e32dc0175f86f4b1cb89289d6619de6bee699e4c378e68309ed97a1a6ab");
});

test("randomBytes / randomUUID / timingSafeEqual", () => {
  const crypto = runtime.require("node:crypto");
  assert.equal(crypto.randomBytes(16).length, 16);
  assert.match(
    crypto.randomUUID(),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  assert.equal(crypto.timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true);
  assert.equal(crypto.timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])), false);
  assert.throws(
    () => crypto.timingSafeEqual(new Uint8Array([1]), new Uint8Array([1, 2])),
    /lengths must match/,
  );
});

test("非对称能力明确不可用", () => {
  const crypto = runtime.require("node:crypto");
  assert.throws(
    () => crypto.createPrivateKey("pem"),
    (error) => error.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  );
  assert.throws(
    () => crypto.sign("sha256", "key", "data"),
    (error) => error.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  );
});
