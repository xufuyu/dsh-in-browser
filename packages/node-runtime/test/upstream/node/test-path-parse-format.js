'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-path-parse-format.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept; fixtures/CLI parts dropped.

const assert = require('node:assert');
const common = require('../common');
const path = require('node:path');

if (!common.isWindows) assert.strictEqual(path, path.posix);

const posix = path.posix;
const win32 = path.win32;

// ── POSIX parse ──────────────────────────────────────────────────────────────
assert.deepStrictEqual(posix.parse('/home/user/dir/file.txt'), {
  root: '/',
  dir: '/home/user/dir',
  base: 'file.txt',
  ext: '.txt',
  name: 'file',
});
assert.deepStrictEqual(posix.parse('file.txt'), {
  root: '',
  dir: '',
  base: 'file.txt',
  ext: '.txt',
  name: 'file',
});
assert.deepStrictEqual(posix.parse('/home/user/dir/'), {
  root: '/',
  dir: '/home/user',
  base: 'dir',
  ext: '',
  name: 'dir',
});
assert.deepStrictEqual(posix.parse('/'), {
  root: '/',
  dir: '/',
  base: '',
  ext: '',
  name: '',
});
assert.deepStrictEqual(posix.parse(''), {
  root: '',
  dir: '',
  base: '',
  ext: '',
  name: '',
});

// parse/format 必须互逆（覆盖有代表性的形态；注意尾斜杠目录不是互逆的：
// parse('/a/dir/') 的格式信息里没有"尾斜杠"这一位，与上游语义一致）
const posixRoundTrip = [
  '/home/user/dir/file.txt',
  '/',
  'file.txt',
  'dir/file.txt',
  '/home/user/.hidden',
  '/home/user/dir.tar.gz',
];
for (const value of posixRoundTrip) {
  assert.strictEqual(posix.format(posix.parse(value)), value, `round-trip: ${value}`);
}

// ── POSIX format ─────────────────────────────────────────────────────────────
assert.strictEqual(posix.format({ root: '/', name: 'file', ext: '.txt' }), '/file.txt');
assert.strictEqual(posix.format({ dir: '/home/user/dir', base: 'file.txt' }), '/home/user/dir/file.txt');
assert.strictEqual(posix.format({ root: '/ignored', dir: '/home/user/dir', base: 'file.txt' }), '/home/user/dir/file.txt');
assert.strictEqual(posix.format({ root: '/', base: 'file.txt', ext: 'ignored' }), '/file.txt');
assert.strictEqual(posix.format({ name: 'file', ext: '.txt' }), 'file.txt');
assert.strictEqual(posix.format({ root: '/', name: 'file' }), '/file');
assert.strictEqual(posix.format({}), '');
// format 只做字符串拼接，不规范化分隔符
assert.strictEqual(posix.format({ dir: '/a/', base: 'b' }), '/a//b');

// ── Windows parse ────────────────────────────────────────────────────────────
assert.deepStrictEqual(win32.parse('C:\\path\\dir\\file.txt'), {
  root: 'C:\\',
  dir: 'C:\\path\\dir',
  base: 'file.txt',
  ext: '.txt',
  name: 'file',
});
assert.deepStrictEqual(win32.parse('C:\\'), {
  root: 'C:\\',
  dir: 'C:\\',
  base: '',
  ext: '',
  name: '',
});
assert.deepStrictEqual(win32.parse('C:file.txt'), {
  root: 'C:',
  dir: 'C:',
  base: 'file.txt',
  ext: '.txt',
  name: 'file',
});
for (const value of ['C:\\path\\dir\\file.txt', 'C:\\', 'C:file.txt', 'file.txt', 'dir\\file.txt']) {
  assert.strictEqual(win32.format(win32.parse(value)), value, `win32 round-trip: ${value}`);
}
assert.strictEqual(posix.format(posix.parse('/home/user/dir/')), '/home/user/dir');
assert.strictEqual(win32.format(win32.parse('C:\\path\\dir\\')), 'C:\\path\\dir');

// ── Windows format ───────────────────────────────────────────────────────────
assert.strictEqual(win32.format({ root: 'C:\\', name: 'file', ext: '.txt' }), 'C:\\file.txt');
assert.strictEqual(win32.format({ dir: 'C:\\path\\dir', base: 'file.txt' }), 'C:\\path\\dir\\file.txt');
assert.strictEqual(win32.format({ root: 'C:\\', base: 'file.txt', ext: 'ignored' }), 'C:\\file.txt');
assert.strictEqual(win32.format({ root: 'C:', name: 'file' }), 'C:file');
