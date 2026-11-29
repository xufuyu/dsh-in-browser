'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-querystring-escape.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept.

const assert = require('node:assert');
const querystring = require('node:querystring');

// querystring.escape 等价于 encodeURIComponent（Node 的实现就是 encodeStr，无额外表）。
assert.strictEqual(querystring.escape('str'), 'str');
assert.strictEqual(querystring.escape('a b'), 'a%20b');
assert.strictEqual(querystring.escape('中'), '%E4%B8%AD');
assert.strictEqual(querystring.escape('!*\'()'), encodeURIComponent('!*\'()'));
assert.strictEqual(querystring.escape('a+b'), 'a%2Bb');

// querystring.unescape 只解 %XX，不把 '+' 变成空格（那是 parse 的事）。
assert.strictEqual(querystring.unescape('str'), 'str');
assert.strictEqual(querystring.unescape('a%20b'), 'a b');
assert.strictEqual(querystring.unescape('a+b'), 'a+b');
assert.strictEqual(querystring.unescape('%E4%B8%AD'), '中');
assert.strictEqual(querystring.unescape('%'), '%');
assert.strictEqual(querystring.unescape('%zz'), '%zz');

// escape → unescape 互逆（含 UTF-8 与保留字符）
for (const value of ['a b', '中', 'a+b&c=d', '~!*\'()']) {
  assert.strictEqual(querystring.unescape(querystring.escape(value)), value, `round-trip: ${value}`);
}
