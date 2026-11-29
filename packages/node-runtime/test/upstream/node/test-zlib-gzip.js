'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-zlib.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: 保留同步往返语义；异步流/子进程部分去掉。
//
// tier=shim：浏览器运行时的 zlib 走 fflate 替身。压缩字节不要求与 zlib 一致
//（默认参数/块划分可以不同），所以断言的是**解压回来的语义**与错误行为。

const assert = require('node:assert');
const common = require('../common');
const zlib = require('node:zlib');

const payloads = [
  '',
  'hello',
  'a'.repeat(100000),
  '中文 UTF-8 内容',
  JSON.stringify({ nested: { list: [1, 2, 3] }, text: 'x'.repeat(1000) }),
];

for (const payload of payloads) {
  const source = Buffer.from(payload);
  // gzip
  const gzipped = zlib.gzipSync(source);
  assert.ok(Buffer.isBuffer(gzipped));
  assert.strictEqual(zlib.gunzipSync(gzipped).toString(), payload, `gzip round-trip: ${payload.length} bytes`);
  // deflate
  const deflated = zlib.deflateSync(source);
  assert.strictEqual(zlib.inflateSync(deflated).toString(), payload, `deflate round-trip: ${payload.length} bytes`);
  // deflateRaw
  const raw = zlib.deflateRawSync(source);
  assert.strictEqual(zlib.inflateRawSync(raw).toString(), payload, `deflateRaw round-trip: ${payload.length} bytes`);
}

// gzip 有标准文件头（1f 8b），不是随便的压缩流
{
  const gzipped = zlib.gzipSync(Buffer.from('hello'));
  assert.strictEqual(gzipped[0], 0x1f);
  assert.strictEqual(gzipped[1], 0x8b);
  assert.strictEqual(zlib.gunzipSync(gzipped).toString(), 'hello');
}

// 损坏的输入要如实报错，不能静默返回空数据
{
  assert.throws(() => zlib.gunzipSync(Buffer.from('definitely not gzip')), (error) => error instanceof Error);
}
