/**
 * 字节层语义：与宿主 Node 的 `Buffer` 逐条对照（编码/解码/宽松 hex/base64），
 * 以及大 buffer 的分块解码（`String.fromCharCode(...)` 的参数上限）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  base64FromBytes,
  concatBytes,
  decodeBytes,
  encodeString,
  hexFromBytes,
  latin1Decode,
  toBytes,
  toBytesOrNull,
} from "../src/bytes.ts";

const SAMPLES = ["", "abc", "é", "日本語", "😀", "\u0000\u00ff", "a#b?c d", "x".repeat(1000)];
const ENCODINGS = ["utf8", "ascii", "latin1", "ucs2", "hex", "base64"];

test("encodeString 与 Buffer.from 逐条一致（含 ascii=取低 8 位、hex 宽松截断）", () => {
  for (const text of SAMPLES) {
    for (const encoding of ENCODINGS) {
      assert.deepEqual(
        [...encodeString(text, encoding)],
        [...Buffer.from(text, encoding)],
        `encodeString(${JSON.stringify(text)}, ${encoding})`,
      );
    }
  }
});

test("decodeBytes 与 Buffer#toString 逐条一致（含 ascii 抹最高位）", () => {
  const bytes = Uint8Array.from([0x00, 0x41, 0x7f, 0x80, 0xe9, 0xff]);
  for (const encoding of ENCODINGS) {
    assert.equal(
      decodeBytes(bytes, encoding),
      Buffer.from(bytes).toString(encoding),
      `decodeBytes(..., ${encoding})`,
    );
  }
});

test("hex / base64 的宽松语义与 Node 一致（非法字符、缺 padding、base64url）", () => {
  assert.deepEqual([...encodeString("a-b", "hex")], [...Buffer.from("a-b", "hex")]);
  assert.deepEqual([...encodeString("0g", "hex")], [...Buffer.from("0g", "hex")]);
  assert.deepEqual([...encodeString("a!b=", "base64")], [...Buffer.from("a!b=", "base64")]);
  assert.deepEqual([...encodeString("gA==", "base64url")], [...Buffer.from("gA==", "base64url")]);
  assert.equal(encodeString("A", "base64").length, 0);
  assert.equal(hexFromBytes(Uint8Array.from([0x0f, 0xff])), "0fff");
});

test("toBytes 零拷贝、toBytesOrNull 不抛（ArrayBuffer / DataView 都接受）", () => {
  const bytes = Uint8Array.from([1, 2, 3]);
  assert.equal(toBytes(bytes), bytes);
  assert.deepEqual([...toBytes(bytes.buffer)], [1, 2, 3]);
  assert.deepEqual([...toBytes(new DataView(bytes.buffer))], [1, 2, 3]);
  assert.equal(toBytesOrNull("text"), null);
  assert.equal(toBytesOrNull(null), null);
  assert.deepEqual([...toBytesOrNull(new DataView(bytes.buffer))], [1, 2, 3]);
  assert.throws(() => toBytes("text"), { code: "ERR_INVALID_ARG_TYPE" });
});

test("concatBytes 总是返回独立副本（transfer 前不能共享池），空输入给空数组", () => {
  const left = Uint8Array.from([1, 2]);
  const right = Uint8Array.from([3]);
  const merged = concatBytes([left, right]);
  assert.deepEqual([...merged], [1, 2, 3]);
  merged[0] = 9;
  assert.equal(left[0], 1, "拼接不能与输入共享内存");
  assert.equal(concatBytes([]).length, 0);
  const single = concatBytes([left]);
  assert.notEqual(single, left);
});

test("大 buffer 的分块解码不撞参数上限", () => {
  const big = new Uint8Array(300_000).fill(0x41);
  const text = latin1Decode(big);
  assert.equal(text.length, big.length);
  assert.equal(text.slice(0, 3), "AAA");
  const encoded = base64FromBytes(big);
  assert.equal(encoded.length, Math.ceil(big.length / 3) * 4);
  assert.equal(decodeBytes(big, "base64"), Buffer.from(big).toString("base64"));
  assert.equal(decodeBytes(big, "base64url"), Buffer.from(big).toString("base64url"));
});
