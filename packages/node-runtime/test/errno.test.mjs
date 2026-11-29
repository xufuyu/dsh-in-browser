/**
 * errno 单一事实源：Linux errno（正数）、libuv 域（Unix = 负 errno）、反查表覆盖，
 * 以及 `/readv` 协议码表与 Rust 端逐字一致（同一条协议在 TS/Rust 两处，不能靠人工注释保证）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  EAI,
  POSIX_ERRNO,
  READV_ERRORS,
  UV,
  errnoFromCode,
  uvErrorMap,
  uvErrname,
  uvErrnoFromNetCode,
} from "../src/errno.ts";

test("POSIX_ERRNO：Linux aarch64-musl 的关键 errno 值", () => {
  assert.equal(POSIX_ERRNO.ENOENT, 2);
  assert.equal(POSIX_ERRNO.EACCES, 13);
  assert.equal(POSIX_ERRNO.EBUSY, 16);
  assert.equal(POSIX_ERRNO.ENOTDIR, 20);
  assert.equal(POSIX_ERRNO.EISDIR, 21);
  assert.equal(POSIX_ERRNO.ENOTEMPTY, 39);
  assert.equal(POSIX_ERRNO.ELOOP, 40);
  // 别名：libc 用不同宏表达同一值，Node 的 os.constants.errno 两者都有。
  assert.equal(POSIX_ERRNO.EOPNOTSUPP, 95);
  assert.equal(POSIX_ERRNO.ENOTSUP, POSIX_ERRNO.EOPNOTSUPP);
  assert.equal(POSIX_ERRNO.EWOULDBLOCK, POSIX_ERRNO.EAGAIN);
  assert.equal(POSIX_ERRNO.EADDRINUSE, 98);
  assert.equal(POSIX_ERRNO.ENOBUFS, 105);
  assert.equal(POSIX_ERRNO.ECONNREFUSED, 111);
  // 覆盖度：Node 的 os.constants.errno 在 Linux 上是 134 项，这里不能只剩 fs 那十几个。
  assert.ok(Object.keys(POSIX_ERRNO).length >= 130);
});

test("UV：Unix 语义 = 负的 errno；EOF/UNKNOWN 是 libuv 自定义码", () => {
  assert.equal(UV.ENOENT, -2);
  assert.equal(UV.EACCES, -13);
  assert.equal(UV.EBUSY, -16);
  assert.equal(UV.ENOTSUP, -95);
  assert.equal(UV.EADDRINUSE, -98);
  assert.equal(UV.ECONNREFUSED, -111);
  // Linux 上没有对应 errno 的名字保留 libuv 的固定值（与 Windows 上的 UV_E* 一致）。
  assert.equal(UV.EFTYPE, -4028);
  assert.equal(UV.ECHARSET, -4080);
  // EOF/UNKNOWN 不是 errno，两个平台都是这两个值。
  assert.equal(UV.EOF, -4095);
  assert.equal(UV.UNKNOWN, -4094);
  assert.equal(EAI.AGAIN, -3001);
  assert.equal(EAI.NONAME, -3008);
});

test("反查表：fs 的 POSIX 域与 net 的 libuv 域都能翻译（不是 Unknown system error）", () => {
  // 85 项与 Node 24 的 `uv.getErrorMap()` 一致。
  assert.equal(uvErrorMap().size, 85);
  assert.equal(uvErrname(-2), "ENOENT");
  assert.equal(uvErrname(-13), "EACCES");
  assert.equal(uvErrname(-111), "ECONNREFUSED");
  assert.equal(uvErrname(-4028), "EFTYPE");
  assert.deepEqual(uvErrorMap().get(-2), ["ENOENT", "no such file or directory"]);
  assert.equal(uvErrname(-9999), "Unknown system error -9999");
});

test("errnoFromCode：未知/缺失一律 EIO（-5），不再写 0（0 在 Node 里等于成功）", () => {
  assert.equal(errnoFromCode("ENOENT"), -2);
  assert.equal(errnoFromCode("ENOTEMPTY"), -39);
  assert.equal(errnoFromCode("ENOBUFS"), -105);
  assert.equal(errnoFromCode("E404"), -5);
  assert.equal(errnoFromCode(undefined), -5);
});

test("uvErrnoFromNetCode：wisp 限流（EBUSY）不降级成 EINVAL", () => {
  assert.equal(uvErrnoFromNetCode("ECONNREFUSED"), -111);
  assert.equal(uvErrnoFromNetCode("EADDRINUSE"), -98);
  assert.equal(uvErrnoFromNetCode("EBUSY"), -16);
  assert.equal(uvErrnoFromNetCode("ERR_TRANSPORT_CLOSED"), -107);
  assert.equal(uvErrnoFromNetCode("NOPE"), -22);
  assert.equal(uvErrnoFromNetCode(undefined), -22);
});

test("/readv 协议码表与 capd 的 Rust 端逐字一致", () => {
  const rustPath = join(import.meta.dirname, "..", "..", "capd", "src", "fs.rs");
  const rust = readFileSync(rustPath, "utf8");
  const block = /const READV_ERRORS: \[&str; \d+\] = \[([\s\S]*?)\];/u.exec(rust);
  assert.ok(block !== null, "capd/src/fs.rs 里找不到 READV_ERRORS 表");
  const rustCodes = [...block[1].matchAll(/"([A-Z0-9]+)"/gu)].map((match) => match[1]);
  assert.deepEqual([...READV_ERRORS], rustCodes, "TS 与 Rust 的 /readv 错误码表错位");
  // 下表必须与协议里写死的两个下标一致（Rust 侧同样有 READV_EFBIG/READV_ENOBUFS 常量）。
  assert.equal(READV_ERRORS[16], "EFBIG");
  assert.equal(READV_ERRORS[17], "ENOBUFS");
});
