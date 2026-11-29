/**
 * `node:fs` 在运行时上跑起来（宿主 = 宿主自己的 `node:fs`）。
 * 验证 binding 契约：同步返回、异步 `FSReqCallback`、stat buffer 布局、readdir 的 `[names, types]`。
 */
import assert from "node:assert/strict";
import {
  mkdtempSync as hostMkdtempSync,
  readFileSync as hostReadFileSync,
  writeFileSync as hostWriteFileSync,
} from "node:fs";
import * as hostFs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createNodeRuntime } from "../src/index.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(hostReadFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(hostReadFileSync(join(vendor, "node-lib.bundle")));

const DIRENT = { FILE: 1, DIR: 2, LINK: 3, FIFO: 4, SOCKET: 5, CHAR: 6, BLOCK: 7 };

const stats = (value) => ({
  dev: value.dev,
  mode: value.mode,
  nlink: value.nlink,
  uid: value.uid,
  gid: value.gid,
  rdev: value.rdev,
  blksize: value.blksize,
  ino: value.ino,
  size: value.size,
  blocks: value.blocks,
  atimeMs: value.atimeMs,
  mtimeMs: value.mtimeMs,
  ctimeMs: value.ctimeMs,
  birthtimeMs: value.birthtimeMs,
});

const host = {
  open: (path, flags, mode) => hostFs.openSync(path, flags, mode),
  close: (fd) => hostFs.closeSync(fd),
  read: (fd, buffer, offset, length, position) =>
    hostFs.readSync(fd, buffer, offset, length, position),
  write: (fd, buffer, offset, length, position) =>
    hostFs.writeSync(fd, buffer, offset, length, position),
  fstat: (fd) => stats(hostFs.fstatSync(fd)),
  stat: (path, follow) => stats(follow ? hostFs.statSync(path) : hostFs.lstatSync(path)),
  fchmod: (fd, mode) => hostFs.fchmodSync(fd, mode),
  fchown: (fd, uid, gid) => hostFs.fchownSync(fd, uid, gid),
  ftruncate: (fd, length) => hostFs.ftruncateSync(fd, length),
  fsync: (fd) => hostFs.fsyncSync(fd),
  fdatasync: (fd) => hostFs.fdatasyncSync(fd),
  mkdir: (path, mode) => hostFs.mkdirSync(path, mode),
  rmdir: (path) => hostFs.rmdirSync(path),
  unlink: (path) => hostFs.unlinkSync(path),
  rename: (from, to) => hostFs.renameSync(from, to),
  readdir: (path) =>
    hostFs.readdirSync(path, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      type: entry.isFile()
        ? DIRENT.FILE
        : entry.isDirectory()
          ? DIRENT.DIR
          : entry.isSymbolicLink()
            ? DIRENT.LINK
            : DIRENT.FILE,
    })),
  realpath: (path) => hostFs.realpathSync(path),
  readlink: (path) => hostFs.readlinkSync(path),
  symlink: (target, path) => hostFs.symlinkSync(target, path),
  link: (existing, next) => hostFs.linkSync(existing, next),
  chmod: (path, mode) => hostFs.chmodSync(path, mode),
  chown: (path, uid, gid) => hostFs.chownSync(path, uid, gid),
  utimes: (path, atime, mtime) => hostFs.utimesSync(path, atime, mtime),
  futimes: (fd, atime, mtime) => hostFs.futimesSync(fd, atime, mtime),
  access: (path, mode) => hostFs.accessSync(path, mode),
  truncate: (path, length) => hostFs.truncateSync(path, length),
  copyFile: (from, to, mode) => hostFs.copyFileSync(from, to, mode),
  mkdtemp: (prefix) => hostFs.mkdtempSync(prefix),
  statfs: () => ({
    dev: 0,
    mode: 0,
    nlink: 0,
    uid: 0,
    gid: 0,
    rdev: 0,
    blksize: 4096,
    ino: 0,
    size: 0,
    blocks: 1024,
    atimeMs: 0,
    mtimeMs: 0,
    ctimeMs: 0,
    birthtimeMs: 0,
  }),
};

const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, cwd: () => process.cwd(), platform: process.platform },
  fs: host,
});

test("node:fs 的同步 API", () => {
  const fs = runtime.require("node:fs");
  const dir = hostMkdtempSync(join(tmpdir(), "dshweb-fs-"));
  const file = join(dir, "hello.txt");
  fs.writeFileSync(file, "hello");
  assert.equal(fs.readFileSync(file, "utf8"), "hello");
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.statSync(file).isFile(), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["hello.txt"]);
  const dirents = fs.readdirSync(dir, { withFileTypes: true });
  assert.equal(dirents[0].isFile(), true);
  fs.appendFileSync(file, "!");
  assert.equal(fs.readFileSync(file, "utf8"), "hello!");
  fs.unlinkSync(file);
  assert.equal(fs.existsSync(file), false);
  fs.rmdirSync(dir);
});

test("依赖 fs 的内建模块也能加载", () => {
  const { EventEmitter } = runtime.require("node:events");
  const util = runtime.require("node:util");
  const assertModule = runtime.require("node:assert");
  const emitter = new EventEmitter();
  const seen = [];
  emitter.on("x", (value) => seen.push(value));
  emitter.emit("x", 1);
  assert.deepEqual(seen, [1]);
  assert.match(util.inspect({ a: 1 }), /a: 1/);
  assertModule.strictEqual(1, 1);
  assert.throws(
    () => assertModule.strictEqual(1, "1"),
    (error) => error.code === "ERR_ASSERTION",
  );
});

test("node:fs 的 promise API", async () => {
  const fs = runtime.require("node:fs");
  const origWrite = fs.promises.writeFile;
  const dir = hostMkdtempSync(join(tmpdir(), "dshweb-fs-"));
  const file = join(dir, "async.txt");
  await fs.promises.writeFile(file, "async");
  assert.equal(await fs.promises.readFile(file, "utf8"), "async");
  assert.equal((await fs.promises.stat(file)).isFile(), true);
  const handle = await fs.promises.open(file, "r");
  try {
    const buffer = Buffer.alloc(5);
    const { bytesRead } = await handle.read(buffer, 0, 5, 0);
    assert.equal(bytesRead, 5);
    assert.equal(buffer.toString("utf8"), "async");
  } finally {
    await handle.close();
  }
  hostFs.rmSync(dir, { recursive: true, force: true });
});

test("fs.promises.rm（rimraf 路径）", async () => {
  const fs = runtime.require("node:fs");
  const dir = hostMkdtempSync(join(tmpdir(), "dshweb-fs-rm-"));
  hostFs.mkdirSync(join(dir, "nested"));
  hostWriteFileSync(join(dir, "nested", "a.txt"), "x");
  await fs.promises.rm(dir, { recursive: true, force: true });
  assert.equal(fs.existsSync(dir), false);
});
