'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-util-inspect.js（迭代器部分）+ test-whatwg-* 的容器面
// (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: 只保留 Map/Set 迭代器的 inspect 断言。

const assert = require('node:assert');
const common = require('../common');
const util = require('node:util');

// 容器本体先确认（这两条在假面里是好的）
assert.strictEqual(util.inspect(new Map([['a', 1]])), "Map(1) { 'a' => 1 }");
assert.strictEqual(util.inspect(new Set([1, 2])), 'Set(2) { 1, 2 }');

// 迭代器：Node 的 inspect 用内部绑定识别 Map/Set iterator。
assert.strictEqual(util.inspect(new Map([['a', 1]]).entries()), "[Map Entries] { [ 'a', 1 ] }");
assert.strictEqual(util.inspect(new Map([['a', 1]]).keys()), "[Map Iterator] { 'a' }");
assert.strictEqual(util.inspect(new Set([1, 2]).values()), '[Set Iterator] { 1, 2 }');
