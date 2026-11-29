'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-util-inspect.js（symbol 键部分）(Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: 只保留 symbol 作为属性键/属性值的 inspect 断言。
//
// 与上游的偏差（逐条在 Node v24.22.3 上核对过）：Node 24 对**可枚举** symbol 键不加方括号
// （`{ Symbol(s): 1 }`），只有非枚举/隐藏 symbol 才包成 `[Symbol(s)]`；Node 22 的输出是
// `{ [Symbol(s)]: 1 }`，本文件早先按 Node 22 写错了。另外补一条数组额外 symbol 键的断言：
// 数组 inspect 走 `internalBinding('util').getOwnNonIndexProperties` 取键，旧假面只返回
// 字符串键时该属性会被静默丢掉 —— 这是这条用例真正覆盖的 binding 语义。

const assert = require('node:assert');
const common = require('../common');
const util = require('node:util');

// 可枚举 symbol 键：Node 24 不加方括号。
assert.strictEqual(util.inspect({ [Symbol('s')]: 1 }), '{ Symbol(s): 1 }');
assert.strictEqual(util.inspect({ a: Symbol('x') }), '{ a: Symbol(x) }');
assert.strictEqual(util.inspect([Symbol('y')]), '[ Symbol(y) ]');

// 隐藏（非枚举）symbol 键：showHidden 下仍按 `[Symbol(s)]` 打印。
{
  const hidden = {};
  Object.defineProperty(hidden, Symbol('s'), { value: 1, enumerable: false });
  assert.strictEqual(util.inspect(hidden, { showHidden: true }), '{ [Symbol(s)]: 1 }');
}

// 数组/类型化数组的自有 symbol 键：formatArray 用 getOwnNonIndexProperties 取非下标键。
{
  const array = Object.assign([1], { [Symbol('s')]: 2 });
  assert.strictEqual(util.inspect(array), '[ 1, Symbol(s): 2 ]');
  const typed = new Uint8Array([1, 2]);
  typed[Symbol('t')] = 4;
  assert.strictEqual(util.inspect(typed), 'Uint8Array(2) [ 1, 2, Symbol(t): 4 ]');
}
