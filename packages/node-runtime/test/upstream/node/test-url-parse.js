'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-url-parse.js + test-whatwg-url-custom-searchparams.js 的常用面
// (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: 只保留浏览器运行时里 shim 覆盖的部分。
//
// tier=shim：node:url 在浏览器运行时里被 native-shims 换成了原生 URL/URLSearchParams。
// 这里验证的是"我们的 url 符合 Node 的可观察语义"，不是与 Node 的 Ada 解析器逐字节一致。

const assert = require('node:assert');
const common = require('../common');
const url = require('node:url');

// ── WHATWG URL ──────────────────────────────────────────────────────────────
{
  const parsed = new url.URL('https://user:pass@example.com:8080/path?q=1#hash');
  assert.strictEqual(parsed.protocol, 'https:');
  assert.strictEqual(parsed.username, 'user');
  assert.strictEqual(parsed.password, 'pass');
  assert.strictEqual(parsed.hostname, 'example.com');
  assert.strictEqual(parsed.port, '8080');
  assert.strictEqual(parsed.pathname, '/path');
  assert.strictEqual(parsed.search, '?q=1');
  assert.strictEqual(parsed.hash, '#hash');
  assert.strictEqual(parsed.href, 'https://user:pass@example.com:8080/path?q=1#hash');
  assert.strictEqual(parsed.origin, 'https://example.com:8080');
  assert.strictEqual(parsed.searchParams.get('q'), '1');
}

{
  const relative = new url.URL('/a/b?x=1', 'https://example.com/base');
  assert.strictEqual(relative.href, 'https://example.com/a/b?x=1');
}

// ── URLSearchParams ─────────────────────────────────────────────────────────
{
  const params = new url.URLSearchParams('a=1&b=2&a=3');
  assert.strictEqual(params.get('a'), '1');
  assert.deepStrictEqual(params.getAll('a'), ['1', '3']);
  assert.strictEqual(params.has('b'), true);
  assert.strictEqual(params.toString(), 'a=1&b=2&a=3');
  params.append('c', '4');
  params.set('b', 'x');
  assert.strictEqual(params.get('b'), 'x');
  assert.strictEqual(params.toString(), 'a=1&b=2&a=3&c=4'.replace('b=2', 'b=x'));
  params.delete('a');
  assert.strictEqual(params.has('a'), false);
}

// ── 旧式 API / file URL 转换 ────────────────────────────────────────────────
{
  const legacy = url.parse('http://example.com/path?x=1#h');
  assert.strictEqual(legacy.protocol, 'http:');
  assert.strictEqual(legacy.hostname, 'example.com');
  assert.strictEqual(legacy.pathname, '/path');
  assert.strictEqual(legacy.query, 'x=1');
  assert.strictEqual(legacy.hash, '#h');
}

// file: URL 语义是平台相关的（Windows 宿主用 win32 规则）；这条只在运行时
// 的 linux 语义下断言，宿主 sanity check 在 Windows 上跳过。
if (!common.isWindows) {
  const filePath = url.fileURLToPath('file:///tmp/dshweb/a.txt');
  assert.strictEqual(filePath.replaceAll('\\', '/'), '/tmp/dshweb/a.txt');
  const back = url.pathToFileURL('/tmp/dshweb/a.txt');
  assert.strictEqual(back.href, 'file:///tmp/dshweb/a.txt');
  // 非 file: 协议必须抛 ERR_INVALID_URL_SCHEME
  assert.throws(() => url.fileURLToPath('https://example.com/'), { code: 'ERR_INVALID_URL_SCHEME' });
}
