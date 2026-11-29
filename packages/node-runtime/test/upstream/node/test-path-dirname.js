'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-path-dirname.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept; fixtures/CLI parts dropped.

const assert = require('node:assert');
const common = require('../common');
const path = require('node:path');

if (!common.isWindows) assert.strictEqual(path, path.posix);

const posix = path.posix;
const win32 = path.win32;

// POSIX
assert.strictEqual(posix.dirname('/foo/bar/baz/asdf/quux.html'), '/foo/bar/baz/asdf');
assert.strictEqual(posix.dirname('/foo/bar/baz/asdf'), '/foo/bar/baz');
assert.strictEqual(posix.dirname('/foo/bar/baz/'), '/foo/bar');
assert.strictEqual(posix.dirname('/foo/bar/baz'), '/foo/bar');
assert.strictEqual(posix.dirname('/foo/bar/'), '/foo');
assert.strictEqual(posix.dirname('/foo/bar'), '/foo');
assert.strictEqual(posix.dirname('/foo/'), '/');
assert.strictEqual(posix.dirname('/foo'), '/');
assert.strictEqual(posix.dirname('/'), '/');
assert.strictEqual(posix.dirname(''), '.');
assert.strictEqual(posix.dirname('foo/bar'), 'foo');
assert.strictEqual(posix.dirname('foo'), '.');
assert.strictEqual(posix.dirname('foo/'), '.');
assert.strictEqual(posix.dirname('.'), '.');
assert.strictEqual(posix.dirname('./'), '.');
assert.strictEqual(posix.dirname('..'), '.');
assert.strictEqual(posix.dirname('a/b'), 'a');
assert.strictEqual(posix.dirname('/a/b/../c'), '/a/b/..');

// Windows（与平台无关的 win32 实现，跨平台可验证）
assert.strictEqual(win32.dirname('C:\\foo\\bar\\baz'), 'C:\\foo\\bar');
assert.strictEqual(win32.dirname('C:\\foo\\bar\\baz\\'), 'C:\\foo\\bar');
assert.strictEqual(win32.dirname('C:\\foo\\bar'), 'C:\\foo');
assert.strictEqual(win32.dirname('C:\\foo'), 'C:\\');
assert.strictEqual(win32.dirname('C:\\'), 'C:\\');
assert.strictEqual(win32.dirname('\\foo'), '\\');
assert.strictEqual(win32.dirname('\\'), '\\');
assert.strictEqual(win32.dirname('C:'), 'C:');
assert.strictEqual(win32.dirname(''), '.');
