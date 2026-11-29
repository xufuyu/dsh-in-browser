'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-buffer-alloc.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept, 改用 node:test 风格（同时给 harness 的 node:test 替身提供覆盖）。

const assert = require('node:assert');
const { describe, test } = require('node:test');

describe('Buffer.alloc', () => {
  test('默认填 0，返回 Buffer', () => {
    const buf = Buffer.alloc(5);
    assert.strictEqual(buf.length, 5);
    assert.ok(Buffer.isBuffer(buf));
    assert.ok(buf instanceof Uint8Array);
    for (const byte of buf) assert.strictEqual(byte, 0);
  });

  test('按字符串模式循环填充', () => {
    assert.strictEqual(Buffer.alloc(5, 'ab').toString(), 'ababa');
    assert.strictEqual(Buffer.alloc(5, 'abc').toString(), 'abcab');
    assert.strictEqual(Buffer.alloc(5, '').toString(), '\u0000\u0000\u0000\u0000\u0000');
  });

  test('按数字填充每个字节', () => {
    const buf = Buffer.alloc(4, 0xac);
    assert.deepStrictEqual([...buf], [0xac, 0xac, 0xac, 0xac]);
  });

  test('按编码填充', () => {
    assert.deepStrictEqual([...Buffer.alloc(4, 'ab', 'hex')], [0xab, 0xab, 0xab, 0xab]);
    assert.strictEqual(Buffer.alloc(6, '中文', 'utf8').toString(), '中文');
    assert.strictEqual(Buffer.alloc(12, '中文', 'utf8').toString(), '中文中文');
  });

  test('长度为 0', () => {
    const buf = Buffer.alloc(0);
    assert.strictEqual(buf.length, 0);
    assert.deepStrictEqual([...buf], []);
  });

  test('非法长度抛 RangeError', () => {
    assert.throws(() => Buffer.alloc(-1), RangeError);
  });

  test('allocUnsafe 已知长度', () => {
    assert.strictEqual(Buffer.allocUnsafe(7).length, 7);
  });
});
