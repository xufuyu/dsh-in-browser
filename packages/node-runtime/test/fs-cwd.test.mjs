/**
 * `createCwdFsHost`：子进程 fs 的相对路径解析。
 * FsHost 是纯 JS 假面、`fs-binding.ts` 原样透传，子运行时必须自己按 `process.cwd()` 补这一层。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createCwdFsHost } from "../src/fs-cwd.ts";

const STAT = {
  dev: 0,
  mode: 0o100644,
  nlink: 1,
  uid: 0,
  gid: 0,
  rdev: 0,
  blksize: 4096,
  ino: 1,
  size: 3,
  blocks: 1,
  atimeMs: 0,
  mtimeMs: 0,
  ctimeMs: 0,
  birthtimeMs: 0,
};

function makeHost() {
  const calls = [];
  const record =
    (name) =>
    (...args) => {
      calls.push([name, ...args]);
      if (name === "stat" || name === "realpath") return STAT;
      if (name === "open") return 3;
      if (name === "readdir") return [];
      return undefined;
    };
  return { host: new Proxy({}, { get: (_t, name) => record(String(name)) }), calls };
}

test("相对路径按 cwd 补成绝对路径", () => {
  const { host, calls } = makeHost();
  const fs = createCwdFsHost(host, () => "/workspace");
  fs.stat("a.txt", true);
  fs.stat("./sub/../b.txt", true);
  fs.stat("/opt/dsh/package.json", true);
  assert.deepEqual(calls, [
    ["stat", "/workspace/a.txt", true],
    ["stat", "/workspace/b.txt", true],
    ["stat", "/opt/dsh/package.json", true],
  ]);
});

test("双路径操作两端都解析；符号链接 target 不解析", () => {
  const { host, calls } = makeHost();
  const fs = createCwdFsHost(host, () => "/workspace");
  fs.rename("a.txt", "sub/b.txt");
  fs.link("x", "y");
  fs.symlink("../target.js", "link.js");
  assert.deepEqual(calls.slice(0, 2), [
    ["rename", "/workspace/a.txt", "/workspace/sub/b.txt"],
    ["link", "/workspace/x", "/workspace/y"],
  ]);
  // target 相对链接所在目录解析，不是相对 cwd：不能动。
  assert.deepEqual(calls[2].slice(0, 2), ["symlink", "../target.js"]);
  assert.equal(calls[2][2], "/workspace/link.js");
});

test("cwd 变化后立即生效（process.chdir）", () => {
  const { host, calls } = makeHost();
  let cwd = "/workspace";
  const fs = createCwdFsHost(host, () => cwd);
  fs.readdir(".");
  cwd = "/data";
  fs.readdir("x");
  assert.deepEqual(calls, [
    ["readdir", "/workspace"],
    ["readdir", "/data/x"],
  ]);
});
