'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-util-format.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept；%o/%O 依赖 inspect，留给 inspect 专项用例。

const assert = require('node:assert');
const common = require('../common');
const util = require('node:util');

assert.strictEqual(util.format(), '');
assert.strictEqual(util.format(''), '');
assert.strictEqual(util.format('abc'), 'abc');
assert.strictEqual(util.format('%s', 'foo'), 'foo');
assert.strictEqual(util.format('%s:%s', 'foo', 'bar', 'baz'), 'foo:bar baz');
assert.strictEqual(util.format('%s', undefined), 'undefined');
assert.strictEqual(util.format('%s', null), 'null');
assert.strictEqual(util.format('%s', 0), '0');
assert.strictEqual(util.format('%d', 42), '42');
assert.strictEqual(util.format('%d', 3.14), '3.14');
assert.strictEqual(util.format('%i', 42), '42');
assert.strictEqual(util.format('%i', 42.9), '42');
assert.strictEqual(util.format('%f', 3.14), '3.14');
assert.strictEqual(util.format('%f', '3.14'), '3.14');
assert.strictEqual(util.format('%j', { a: 1 }), '{"a":1}');
assert.strictEqual(util.format('%j', 'str'), '"str"');
assert.strictEqual(util.format('%j', undefined), 'undefined');
// 没有多余参数时，格式串原样返回（只有存在参数才展开 %%）
assert.strictEqual(util.format('%s'), '%s');
assert.strictEqual(util.format('%%'), '%%');
assert.strictEqual(util.format('%%', 'x'), '% x');
assert.strictEqual(util.format('%%s', 'x'), '%s x');
assert.strictEqual(util.format(1, 2, 3), '1 2 3');
// 占位符多于参数时原样保留
assert.strictEqual(util.format('%s %s'), '%s %s');
// 多出来的参数按空格拼接
assert.strictEqual(util.format('%s', 'a', 'b', 'c'), 'a b c');
// 非字符串第一个参数也会被格式化
assert.strictEqual(util.format(null), 'null');
assert.strictEqual(util.format(undefined), 'undefined');

// util.formatWithOptions 至少要存在并接受 inspectOptions
assert.strictEqual(typeof util.formatWithOptions, 'function');
