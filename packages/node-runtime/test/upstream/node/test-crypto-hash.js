'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-crypto-hash.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: 保留已知摘要断言；依赖 OpenSSL 非对称能力的部分去掉。
//
// tier=shim：浏览器运行时的 crypto hash 走 @noble/hashes 替身。已知摘要（SHA-256/
// SHA-1/MD5/HMAC）是跨实现的硬标准，所以这几条是真正的语义验证，不只是 shape。

const assert = require('node:assert');
const common = require('../common');
const crypto = require('node:crypto');

// 已知摘要（可用 `printf 'dshweb' | sha256sum` 复核）。
assert.strictEqual(crypto.createHash('sha256').update('dshweb').digest('hex'),
  '5b39ef0d12d27bee5422cf578f3044ab510e5bc0fbd9601c5bdf4d7d76192ba2');
assert.strictEqual(crypto.createHash('md5').update('dshweb').digest('hex'),
  'a2ca769e355bcdb0c3ebe897cee1601f');
assert.strictEqual(crypto.createHash('sha1').update('abc').digest('hex'),
  'a9993e364706816aba3e25717850c26c9cd0d89d');
assert.strictEqual(crypto.createHash('sha256').update('abc').digest('hex'),
  'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

// 分多次 update 与一次 update 等价
{
  const chunks = crypto.createHash('sha256');
  chunks.update('abc');
  chunks.update('def');
  chunks.update('g');
  assert.strictEqual(chunks.digest('hex'), crypto.createHash('sha256').update('abcdefg').digest('hex'));
}

// digest 默认返回 Buffer，指定 hex 返回字符串
{
  const digest = crypto.createHash('sha256').update('x').digest();
  assert.ok(Buffer.isBuffer(digest));
  assert.strictEqual(digest.length, 32);
  assert.strictEqual(crypto.createHash('sha256').update('x').digest('hex'), digest.toString('hex'));
}

// HMAC（RFC 4231 的公开测试向量）
assert.strictEqual(
  crypto.createHmac('sha256', 'key').update('The quick brown fox jumps over the lazy dog').digest('hex'),
  'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8',
);

// 未知算法要抛错，不能静默返回假摘要
assert.throws(() => crypto.createHash('not-a-real-algorithm'), (error) => error.code === 'ERR_OSSL_EVP_UNSUPPORTED' || error.code === 'ERR_CRYPTO_HASH_UNKNOWN' || error instanceof Error);

// randomBytes 形状
{
  const bytes = crypto.randomBytes(16);
  assert.ok(Buffer.isBuffer(bytes));
  assert.strictEqual(bytes.length, 16);
}
