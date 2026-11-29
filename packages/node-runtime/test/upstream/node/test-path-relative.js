'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-path-relative.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept; fixtures/CLI parts dropped.

const assert = require('node:assert');
const common = require('../common');
const path = require('node:path');

if (!common.isWindows) assert.strictEqual(path, path.posix);

const posix = path.posix;
const win32 = path.win32;

// ── POSIX ────────────────────────────────────────────────────────────────────
assert.strictEqual(posix.relative('/var/lib', '/var/www'), '../www');
assert.strictEqual(posix.relative('/var/lib', '/var/lib'), '');
assert.strictEqual(posix.relative('/data/orandea/test/aaa', '/data/orandea/impl/bbb'), '../../impl/bbb');
assert.strictEqual(posix.relative('/foo/bar', '/foo/bar/baz'), 'baz');
assert.strictEqual(posix.relative('/foo/bar/baz', '/foo/bar'), '..');
assert.strictEqual(posix.relative('/', '/foo'), 'foo');
assert.strictEqual(posix.relative('/foo', '/'), '..');
assert.strictEqual(posix.relative('', ''), '');
assert.strictEqual(posix.relative('/foo/bar/', '/foo/baz/'), '../baz');
// 相对输入按 cwd 解析
assert.strictEqual(posix.relative('a/b', 'a/c'), '../c');

// ── Windows ──────────────────────────────────────────────────────────────────
assert.strictEqual(win32.relative('C:\\orandea\\test\\aaa', 'C:\\orandea\\impl\\bbb'), '..\\..\\impl\\bbb');
assert.strictEqual(win32.relative('C:\\orandea\\test\\aaa', 'C:\\orandea\\test\\aaa'), '');
assert.strictEqual(win32.relative('C:\\foo\\bar', 'C:\\foo\\baz'), '..\\baz');
assert.strictEqual(win32.relative('C:\\foo', 'C:\\'), '..');
assert.strictEqual(win32.relative('C:\\foo', 'D:\\bar'), 'D:\\bar');
