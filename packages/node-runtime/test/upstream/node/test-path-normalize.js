'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-path-normalize.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept; fixtures/CLI parts dropped.

const assert = require('node:assert');
const common = require('../common');
const path = require('node:path');

if (!common.isWindows) assert.strictEqual(path, path.posix);

const posix = path.posix;
const win32 = path.win32;

// POSIX
assert.strictEqual(posix.normalize(''), '.');
assert.strictEqual(posix.normalize('.'), '.');
assert.strictEqual(posix.normalize('..'), '..');
assert.strictEqual(posix.normalize('./'), './');
assert.strictEqual(posix.normalize('/'), '/');
assert.strictEqual(posix.normalize('//'), '/');
assert.strictEqual(posix.normalize('///'), '/');
assert.strictEqual(posix.normalize('/foo/bar//baz'), '/foo/bar/baz');
assert.strictEqual(posix.normalize('/foo/../bar'), '/bar');
assert.strictEqual(posix.normalize('/foo/./bar'), '/foo/bar');
assert.strictEqual(posix.normalize('/foo/bar/..'), '/foo');
assert.strictEqual(posix.normalize('/foo/bar/../..'), '/');
assert.strictEqual(posix.normalize('/..'), '/');
assert.strictEqual(posix.normalize('/../..'), '/');
assert.strictEqual(posix.normalize('a/b/../../../c'), '../c');
assert.strictEqual(posix.normalize('./foo'), 'foo');
assert.strictEqual(posix.normalize('foo/../../bar'), '../bar');
assert.strictEqual(posix.normalize('/foo/bar/'), '/foo/bar/');
assert.strictEqual(posix.normalize('/foo/bar//'), '/foo/bar/');
assert.strictEqual(posix.normalize('foo/bar/'), 'foo/bar/');
assert.strictEqual(posix.normalize('a//b'), 'a/b');

// Windows
assert.strictEqual(win32.normalize(''), '.');
assert.strictEqual(win32.normalize('.'), '.');
assert.strictEqual(win32.normalize('C:\\'), 'C:\\');
assert.strictEqual(win32.normalize('C:\\foo\\..\\bar'), 'C:\\bar');
assert.strictEqual(win32.normalize('C:/foo/../bar'), 'C:\\bar');
assert.strictEqual(win32.normalize('C:\\..\\..'), 'C:\\');
assert.strictEqual(win32.normalize('C:\\foo\\bar\\baz\\..\\'), 'C:\\foo\\bar\\');
