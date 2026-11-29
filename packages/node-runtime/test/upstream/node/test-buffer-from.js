'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-buffer-from.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept, 改用 node:test 风格。

const assert = require('node:assert');
const { describe, test } = require('node:test');

describe('Buffer.from', () => {
  test('字符串（默认 utf8）', () => {
    const buf = Buffer.from('hello');
    assert.strictEqual(buf.toString(), 'hello');
    assert.strictEqual(buf.length, 5);
    assert.strictEqual(Buffer.from('hello', 'utf8').toString(), 'hello');
    assert.strictEqual(Buffer.from('中文').length, 6);
  });

  test('指定编码', () => {
    assert.strictEqual(Buffer.from('aGVsbG8=', 'base64').toString(), 'hello');
    assert.strictEqual(Buffer.from('68656c6c6f', 'hex').toString(), 'hello');
    assert.deepStrictEqual([...Buffer.from('abc', 'latin1')], [0x61, 0x62, 0x63]);
    assert.strictEqual(Buffer.from('hé', 'latin1').toString('latin1'), 'hé');
  });

  test('数组与 TypedArray', () => {
    assert.deepStrictEqual([...Buffer.from([1, 2, 3])], [1, 2, 3]);
    assert.deepStrictEqual([...Buffer.from(new Uint8Array([4, 5]))], [4, 5]);
    // Buffer.from(TypedArray) 是逐字节拷贝，不接受 byteOffset/length（那是 ArrayBuffer 的签名）
    assert.deepStrictEqual([...Buffer.from(new Uint8Array([9, 8, 7]))], [9, 8, 7]);
  });

  test('ArrayBuffer 共享底层存储', () => {
    const ab = new ArrayBuffer(3);
    new Uint8Array(ab).set([1, 2, 3]);
    const buf = Buffer.from(ab);
    assert.strictEqual(buf.length, 3);
    assert.strictEqual(buf.buffer, ab);
    assert.strictEqual(buf[0], 1);
    new Uint8Array(ab)[0] = 9;
    assert.strictEqual(buf[0], 9, 'Buffer.from(ArrayBuffer) 必须是视图而不是拷贝');
  });

  test('Buffer 入参是拷贝', () => {
    const source = Buffer.from('abc');
    const copy = Buffer.from(source);
    source[0] = 0x78; // 'x'
    assert.strictEqual(copy.toString(), 'abc');
    assert.notStrictEqual(source, copy);
  });

  test('空值', () => {
    assert.strictEqual(Buffer.from('').length, 0);
    assert.strictEqual(Buffer.from([]).length, 0);
  });

  test('未知编码抛 ERR_UNKNOWN_ENCODING', () => {
    assert.throws(() => Buffer.from('x', 'not-an-encoding'), { code: 'ERR_UNKNOWN_ENCODING' });
  });
});
