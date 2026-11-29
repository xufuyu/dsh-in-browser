'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-path-basename.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept; fixtures/CLI parts dropped so the file runs unchanged here.

const assert = require('node:assert');
const common = require('../common');
const path = require('node:path');

// 浏览器里的运行时按 linux 语义工作：`require('node:path')` 必须是 posix 实现。
if (!common.isWindows) assert.strictEqual(path, path.posix);

const posix = path.posix;
const win32 = path.win32;

// POSIX
assert.strictEqual(posix.basename('/foo/bar/baz/asdf/quux.html'), 'quux.html');
assert.strictEqual(posix.basename('/foo/bar/baz/asdf/quux.html', '.html'), 'quux');
assert.strictEqual(posix.basename('/foo/bar/baz/asdf/quux.html', '.htmlx'), 'quux.html');
assert.strictEqual(posix.basename('/foo/bar/baz/asdf/quux.html', '.html.html'), 'quux.html');
assert.strictEqual(posix.basename('/foo/bar/baz/asdf/quux.html', 'quux.html'), 'quux.html');
assert.strictEqual(posix.basename('/foo/bar/baz/asdf/quux.html', ''), 'quux.html');
assert.strictEqual(posix.basename(''), '');
assert.strictEqual(posix.basename('/'), '');
assert.strictEqual(posix.basename('//'), '');
assert.strictEqual(posix.basename('///'), '');
assert.strictEqual(posix.basename('/foo/'), 'foo');
assert.strictEqual(posix.basename('/foo/bar'), 'bar');
assert.strictEqual(posix.basename('/foo/bar/'), 'bar');
assert.strictEqual(posix.basename('/foo/bar//'), 'bar');
assert.strictEqual(posix.basename('foo/bar'), 'bar');
assert.strictEqual(posix.basename('foo/bar/'), 'bar');
assert.strictEqual(posix.basename('foo'), 'foo');
assert.strictEqual(posix.basename('.'), '.');
assert.strictEqual(posix.basename('..'), '..');
assert.strictEqual(posix.basename('/foo/bar/.'), '.');
assert.strictEqual(posix.basename('/foo/bar/..'), '..');
assert.strictEqual(posix.basename('a/b/c/'), 'c');
assert.strictEqual(posix.basename('a', 'a'), '');

// Windows 语义与平台无关，可跨平台验证（上游在 Windows CI 上跑的那部分）。
assert.strictEqual(win32.basename('C:\\foo\\bar.html'), 'bar.html');
assert.strictEqual(win32.basename('C:\\foo\\bar.html', '.html'), 'bar');
assert.strictEqual(win32.basename('C:\\foo\\bar\\'), 'bar');
assert.strictEqual(win32.basename('C:\\foo\\bar'), 'bar');
assert.strictEqual(win32.basename('C:\\'), '');
assert.strictEqual(win32.basename('C:/foo/bar'), 'bar');
assert.strictEqual(win32.basename('C:/foo/bar/'), 'bar');
assert.strictEqual(win32.basename(''), '');
assert.strictEqual(win32.basename('\\foo\\'), 'foo');
