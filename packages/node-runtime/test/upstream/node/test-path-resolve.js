'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-path-resolve.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept; fixtures/CLI parts dropped.

const assert = require('node:assert');
const common = require('../common');
const path = require('node:path');

if (!common.isWindows) assert.strictEqual(path, path.posix);

const posix = path.posix;
const win32 = path.win32;

// ── POSIX ────────────────────────────────────────────────────────────────────
assert.strictEqual(posix.resolve('/foo/bar', './baz'), '/foo/bar/baz');
assert.strictEqual(posix.resolve('/foo/bar', '../baz'), '/foo/baz');
assert.strictEqual(posix.resolve('/foo/bar', '/baz'), '/baz');
assert.strictEqual(posix.resolve('/foo/bar', '../../baz'), '/baz');
assert.strictEqual(posix.resolve('/'), '/');
assert.strictEqual(posix.resolve('/', '..'), '/');
assert.strictEqual(posix.resolve('/foo', '.', 'bar'), '/foo/bar');
assert.strictEqual(posix.resolve('/foo', '', 'bar'), '/foo/bar');
assert.strictEqual(posix.resolve('/foo/bar', './baz', '/baz'), '/baz');
assert.strictEqual(posix.resolve('/foo/bar', 'baz', '..'), '/foo/bar');
assert.strictEqual(posix.resolve('', ''), posix.resolve('.'));
// 相对输入按 process.cwd() 解析（与 Node 一致）。cwd 的形态在平台间不同，只在运行时
// 的 linux 语义下断言（宿主 sanity check 在 Windows 上跳过这两条）。
if (!common.isWindows) {
  assert.strictEqual(posix.resolve('foo', 'bar'), posix.join(process.cwd(), 'foo', 'bar'));
  assert.strictEqual(posix.resolve('..', 'foo'), posix.join(process.cwd(), '..', 'foo'));
}

// ── Windows ──────────────────────────────────────────────────────────────────
assert.strictEqual(win32.resolve('C:\\foo\\bar', '..\\baz'), 'C:\\foo\\baz');
assert.strictEqual(win32.resolve('C:\\foo\\bar', 'D:\\x'), 'D:\\x');
assert.strictEqual(win32.resolve('C:\\'), 'C:\\');
assert.strictEqual(win32.resolve('C:\\foo', 'bar'), 'C:\\foo\\bar');
assert.strictEqual(win32.resolve('C:\\foo\\bar', '\\baz'), 'C:\\baz');
assert.strictEqual(win32.resolve('C:\\foo\\..\\bar'), 'C:\\bar');
assert.strictEqual(win32.resolve('\\\\server\\share\\a', '..\\b'), '\\\\server\\share\\b');
