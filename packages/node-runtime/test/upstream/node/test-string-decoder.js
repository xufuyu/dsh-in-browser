'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-string-decoder.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept；多字节分片/flush 是这里的重点（绑定层最容易出错）。

const assert = require('node:assert');
const common = require('../common');
const { StringDecoder } = require('node:string_decoder');

// utf8：整块与分片
{
  const decoder = new StringDecoder('utf8');
  assert.strictEqual(decoder.encoding, 'utf8');
  assert.strictEqual(decoder.write(Buffer.from('中')), '中');
  assert.strictEqual(decoder.end(), '');
}

{
  // 一个 3 字节字符被拆成 2 + 1：第一段必须缓存、返回空串，第二段补全。
  const decoder = new StringDecoder('utf8');
  const bytes = Buffer.from('中');
  assert.strictEqual(decoder.write(bytes.subarray(0, 2)), '');
  assert.strictEqual(decoder.write(bytes.subarray(2)), '中');
  assert.strictEqual(decoder.end(), '');
}

{
  // 混合：完整字符 + 半个字符
  const decoder = new StringDecoder('utf8');
  const bytes = Buffer.concat([Buffer.from('a'), Buffer.from('中'), Buffer.from('中')]);
  assert.strictEqual(decoder.write(bytes.subarray(0, 3)), 'a');
  assert.strictEqual(decoder.write(bytes.subarray(3)), '中中');
  assert.strictEqual(decoder.end(), '');
}

{
  // end() 时仍不完整的字节 → U+FFFD 替换字符
  const decoder = new StringDecoder('utf8');
  assert.strictEqual(decoder.write(Buffer.from([0xE4, 0xB8])), '');
  assert.strictEqual(decoder.end(), '\uFFFD');
}

// utf16le：奇数长度分片
{
  const decoder = new StringDecoder('utf16le');
  const bytes = Buffer.from('中', 'utf16le');
  assert.strictEqual(bytes.length, 2);
  assert.strictEqual(decoder.write(bytes.subarray(0, 1)), '');
  assert.strictEqual(decoder.write(bytes.subarray(1)), '中');
  assert.strictEqual(decoder.end(), '');
}

// latin1 / ascii：按字节映射
{
  const decoder = new StringDecoder('latin1');
  assert.strictEqual(decoder.write(Buffer.from([0xE9])), 'é');
  assert.strictEqual(decoder.write(Buffer.from([0xFF])), 'ÿ');
}
{
  const decoder = new StringDecoder('ascii');
  assert.strictEqual(decoder.write(Buffer.from([0x41])), 'A');
  assert.strictEqual(decoder.write(Buffer.from([0xFF])), '\u007F');
}

// base64：StringDecoder('base64') 是把字节流编码成 base64 文本（与直觉相反），
// 以 3 字节为一组输出，不完整的尾巴留到下一次/end()。
{
  const decoder = new StringDecoder('base64');
  assert.strictEqual(decoder.write(Buffer.from('hell')), 'aGVs');
  assert.strictEqual(decoder.write(Buffer.from('o')), '');
  assert.strictEqual(decoder.end(), 'bG8=');
}
{
  const decoder = new StringDecoder('base64');
  assert.strictEqual(decoder.write(Buffer.from('abc')), 'YWJj');
  assert.strictEqual(decoder.end(), '');
}

// write 接受 Buffer/TypedArray
{
  const decoder = new StringDecoder('utf8');
  assert.strictEqual(decoder.write(new Uint8Array([0x41])), 'A');
  assert.strictEqual(decoder.write(Buffer.from([0x42])), 'B');
}

// 非法编码在构造期报错
assert.throws(() => new StringDecoder('not-an-encoding'), { code: 'ERR_UNKNOWN_ENCODING' });
