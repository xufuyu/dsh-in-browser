'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-querystring.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept; 依赖 child_process/streams 的部分去掉。
// 注意：querystring.parse 返回 null 原型的对象（Node 故意这样防原型污染），所以比较前
// 先 spread 成普通对象 —— 与上游用例处理方式一致。

const assert = require('node:assert');
const querystring = require('node:querystring');

/** null 原型对象 → 普通对象，便于 deepStrictEqual。 */
const plain = (value) => ({ ...value });

// ── parse ────────────────────────────────────────────────────────────────────
assert.deepStrictEqual(plain(querystring.parse('a=1&b=2')), { a: '1', b: '2' });
assert.deepStrictEqual(plain(querystring.parse('a=1&a=2')), { a: ['1', '2'] });
assert.deepStrictEqual(plain(querystring.parse('a=1&b=2&a=3')), { a: ['1', '3'], b: '2' });
assert.deepStrictEqual(plain(querystring.parse('')), {});
assert.deepStrictEqual(plain(querystring.parse('a')), { a: '' });
assert.deepStrictEqual(plain(querystring.parse('a=')), { a: '' });
assert.deepStrictEqual(plain(querystring.parse('a=1&b')), { a: '1', b: '' });
assert.deepStrictEqual(plain(querystring.parse('a=1&b=2&')), { a: '1', b: '2' });
assert.deepStrictEqual(plain(querystring.parse('a=1&&b=2')), { a: '1', b: '2' });
assert.deepStrictEqual(plain(querystring.parse('=1')), { '': '1' });
assert.deepStrictEqual(plain(querystring.parse('a=1=2')), { a: '1=2' });
// 百分号解码与 '+' → 空格
assert.deepStrictEqual(plain(querystring.parse('a=%E4%B8%AD')), { a: '中' });
assert.deepStrictEqual(plain(querystring.parse('a=1+2')), { a: '1 2' });
assert.deepStrictEqual(plain(querystring.parse('a=%20')), { a: ' ' });
// 自定义分隔符/等号符
assert.deepStrictEqual(plain(querystring.parse('a:1;b:2', ';', ':')), { a: '1', b: '2' });
// maxKeys
assert.deepStrictEqual(plain(querystring.parse('a=1&b=2&c=3', '&', '=', { maxKeys: 2 })), { a: '1', b: '2' });
// 结果必须是 null 原型，避免 '__proto__=x' 污染原型链
{
  const parsed = querystring.parse('__proto__=x');
  assert.strictEqual(Object.getPrototypeOf(parsed), null);
  assert.strictEqual(Object.getOwnPropertyDescriptor(parsed, '__proto__').value, 'x');
}

// ── stringify ───────────────────────────────────────────────────────────────
assert.strictEqual(querystring.stringify({ a: 1, b: '2' }), 'a=1&b=2');
assert.strictEqual(querystring.stringify({ a: [1, 2] }), 'a=1&a=2');
assert.strictEqual(querystring.stringify({}), '');
assert.strictEqual(querystring.stringify({ a: ' ' }), 'a=%20');
assert.strictEqual(querystring.stringify({ a: '+' }), 'a=%2B');
assert.strictEqual(querystring.stringify({ a: '/' }), 'a=%2F');
assert.strictEqual(querystring.stringify({ a: '中' }), 'a=%E4%B8%AD');
assert.strictEqual(querystring.stringify({ a: '1', b: ['2', '3'] }), 'a=1&b=2&b=3');
assert.strictEqual(querystring.stringify({ a: '1' }, ';', ':'), 'a:1');
assert.strictEqual(querystring.stringify({ a: 'x y' }), 'a=x%20y');
// undefined / null 值被序列化成空字符串（不是跳过）
assert.strictEqual(querystring.stringify({ a: undefined, b: null, c: 1 }), 'a=&b=&c=1');

// ── 互逆 ────────────────────────────────────────────────────────────────────
const roundTrip = { a: '1', b: 'two words', c: '中', d: '' };
assert.deepStrictEqual(plain(querystring.parse(querystring.stringify(roundTrip))), roundTrip);
