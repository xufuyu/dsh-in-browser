'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-util-types.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: 保留不依赖宿主能力的 util.types 判断；Promise hook / AbortSignal 等去掉。

const assert = require('node:assert');
const common = require('../common');
const util = require('node:util');

assert.strictEqual(util.types.isPromise(Promise.resolve(1)), true);
assert.strictEqual(util.types.isPromise({ then() {} }), false);
assert.strictEqual(util.types.isMap(new Map()), true);
assert.strictEqual(util.types.isMap([]), false);
assert.strictEqual(util.types.isSet(new Set()), true);
assert.strictEqual(util.types.isSet([]), false);
assert.strictEqual(util.types.isDate(new Date()), true);
assert.strictEqual(util.types.isRegExp(/x/u), true);
assert.strictEqual(util.types.isTypedArray(new Uint8Array(1)), true);
assert.strictEqual(util.types.isTypedArray(new DataView(new ArrayBuffer(1))), false);
assert.strictEqual(util.types.isArrayBuffer(new ArrayBuffer(1)), true);
assert.strictEqual(util.types.isNativeError(new Error('x')), true);

// 迭代器/生成器函数：Node 的 types binding 直接暴露这些判断
assert.strictEqual(util.types.isMapIterator(new Map().entries()), true);
assert.strictEqual(util.types.isMapIterator([].values()), false);
assert.strictEqual(util.types.isSetIterator(new Set().values()), true);
assert.strictEqual(util.types.isGeneratorObject((function* g() { yield 1; })()), true);
assert.strictEqual(util.types.isGeneratorFunction(function* g() {}), true);
