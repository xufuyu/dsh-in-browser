/**
 * 单测用的"直接宿主" `FsHost`：方法体就是宿主 `node:fs` 的同步调用。
 * 与 `host-transport` 的区别是这里忠实映射（unlink 只删文件、rmdir 只删空目录）；
 * 测 fs binding 的真语义（EISDIR/ENOTEMPTY/错误码）必须用这一份。只被单测引用。
 */
import * as hostFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

export function createLocalFsHost() {
  return {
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
    mkdir: (path, mode, recursive) =>
      hostFs.mkdirSync(path, recursive === true ? { recursive: true } : mode),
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
}

/** 建一个临时目录（真实路径，避免 Windows 8.3 短名影响断言）。 */
export const tempDir = (prefix) => hostFs.mkdtempSync(join(tmpdir(), prefix));
