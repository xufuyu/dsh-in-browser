'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-path-extname.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept; fixtures/CLI parts dropped.

const assert = require('node:assert');
const common = require('../common');
const path = require('node:path');

if (!common.isWindows) assert.strictEqual(path, path.posix);

const posix = path.posix;
const win32 = path.win32;

// POSIX
assert.strictEqual(posix.extname('index.html'), '.html');
assert.strictEqual(posix.extname('index.coffee.md'), '.md');
assert.strictEqual(posix.extname('index.'), '.');
assert.strictEqual(posix.extname('index'), '');
assert.strictEqual(posix.extname('.index'), '');
assert.strictEqual(posix.extname('.index.md'), '.md');
assert.strictEqual(posix.extname(''), '');
assert.strictEqual(posix.extname('/foo/bar/baz/asdf/quux.html'), '.html');
assert.strictEqual(posix.extname('/foo/bar/baz/asdf/quux'), '');
assert.strictEqual(posix.extname('a/b/c.tar.gz'), '.gz');
assert.strictEqual(posix.extname('a/.b'), '');
assert.strictEqual(posix.extname('a/.b.c'), '.c');
assert.strictEqual(posix.extname('.'), '');
assert.strictEqual(posix.extname('..'), '');
assert.strictEqual(posix.extname('...'), '.');
assert.strictEqual(posix.extname('....'), '.');
assert.strictEqual(posix.extname('a/b/'), '');
assert.strictEqual(posix.extname('a/b.tar/'), '.tar');

// Windows
assert.strictEqual(win32.extname('C:\\foo\\bar.html'), '.html');
assert.strictEqual(win32.extname('C:\\foo\\'), '');
assert.strictEqual(win32.extname('C:\\foo\\bar.'), '.');
assert.strictEqual(win32.extname('C:\\foo\\bar.baz'), '.baz');
assert.strictEqual(win32.extname('C:/foo/bar.html'), '.html');
