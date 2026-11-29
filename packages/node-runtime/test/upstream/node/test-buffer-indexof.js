'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-buffer-indexof.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept（只保留纯 JS 可观察语义部分）。

const assert = require('node:assert');
const common = require('../common');

const buf = Buffer.from('this is a buffer');

assert.strictEqual(buf.indexOf('this'), 0);
assert.strictEqual(buf.indexOf('is'), 2);
assert.strictEqual(buf.indexOf('a buffer'), 8);
assert.strictEqual(buf.indexOf('is a buffer'), 5);
assert.strictEqual(buf.indexOf('buffer'), 10);
assert.strictEqual(buf.indexOf('this', 1), -1);
assert.strictEqual(buf.indexOf('is', 3), 5);
assert.strictEqual(buf.indexOf(Buffer.from('this')), 0);
assert.strictEqual(buf.indexOf(Buffer.from('is')), 2);
assert.strictEqual(buf.indexOf(Buffer.from('a buffer')), 8);
assert.strictEqual(buf.indexOf(Buffer.from('this', 'utf8')), 0);
assert.strictEqual(buf.indexOf(97), 8); // 'a'
assert.strictEqual(buf.indexOf(0x62), 10); // 'b'
assert.strictEqual(buf.lastIndexOf('this'), 0);
assert.strictEqual(buf.lastIndexOf('is'), 5);
assert.strictEqual(buf.lastIndexOf('a buffer'), 8);
assert.strictEqual(buf.lastIndexOf(97), 8);
assert.strictEqual(buf.includes('a buffer'), true);
assert.strictEqual(buf.includes('not present'), false);
assert.strictEqual(Buffer.from('abc').includes('bc'), true);
// 非 buf 类型抛 TypeError
assert.throws(() => Buffer.from('abc').indexOf(undefined), { code: 'ERR_INVALID_ARG_TYPE' });
