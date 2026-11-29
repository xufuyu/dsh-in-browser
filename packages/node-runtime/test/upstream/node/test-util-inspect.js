'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-util-inspect.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: 保留基本类型/容器/函数 inspect 断言；自定义 inspect、颜色、多行等部分去掉。

const assert = require('node:assert');
const common = require('../common');
const util = require('node:util');

assert.strictEqual(util.inspect('123'), "'123'");
assert.strictEqual(util.inspect(123), '123');
assert.strictEqual(util.inspect(true), 'true');
assert.strictEqual(util.inspect(false), 'false');
assert.strictEqual(util.inspect(null), 'null');
assert.strictEqual(util.inspect(undefined), 'undefined');
assert.strictEqual(util.inspect({ a: 1 }), '{ a: 1 }');
assert.strictEqual(util.inspect([1, 2]), '[ 1, 2 ]');
assert.strictEqual(util.inspect(new Map([['a', 1]])), "Map(1) { 'a' => 1 }");
assert.strictEqual(util.inspect(new Set([1, 2])), 'Set(2) { 1, 2 }');
assert.strictEqual(util.inspect(function plainFn() {}), '[Function: plainFn]');
assert.strictEqual(util.inspect(function* generator() {}), '[GeneratorFunction: generator]');
assert.strictEqual(util.inspect(async function asyncFn() {}), '[AsyncFunction: asyncFn]');
