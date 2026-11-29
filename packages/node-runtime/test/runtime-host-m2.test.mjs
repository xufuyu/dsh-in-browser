/**
 * runtime-host 的加固单测：`createCapdFsHost` 的 fd 虚拟化（capd 真实 fd 与 stdio 撞车）、
 * 事件循环存活（timer 保活、unref 不保活）、子运行时 stdout 输出信用（64 KiB 窗口）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import test from "node:test";

import { createRuntimeHost, createStdioFsHost, startRuntimeChild } from "../src/runtime-host.ts";
import { createCapdFsHost } from "../src/fs-capd.ts";
import { encodeTreeBlob } from "../src/fs-tree.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const libBytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));
const toShared = (bytes) => {
  const sab = new SharedArrayBuffer(bytes.byteLength);
  new Uint8Array(sab).set(bytes);
  return sab;
};
const TREE_PROBE = "#!/bin/sh\necho fake-dsh\n";
const treeBlob = encodeTreeBlob([
  { path: "dshweb", type: "d", mode: 0o755, size: 0, mtimeMs: 0 },
  {
    path: "dshweb/boot.sh",
    type: "f",
    mode: 0o644,
    size: Buffer.byteLength(TREE_PROBE),
    mtimeMs: 0,
    compressed: gzipSync(Buffer.from(TREE_PROBE)),
  },
]);
const assets = { index, nodeLib: toShared(libBytes), tree: toShared(treeBlob) };

/** 进程内假管道（与 runtime-host.test.mjs 同一套思路的最小版）。 */
function createInProcessEndpoint(onChildScope) {
  const parentListeners = new Set();
  const childListeners = new Set();
  const endpoint = {
    postMessage(message) {
      queueMicrotask(() => {
        for (const listener of childListeners) listener({ data: message });
      });
    },
    addEventListener(type, listener) {
      if (type === "message") parentListeners.add(listener);
    },
    terminate() {},
  };
  const childScope = {
    postMessage(message) {
      queueMicrotask(() => {
        for (const listener of parentListeners) listener({ data: message });
      });
    },
    addEventListener(type, listener) {
      if (type === "message") childListeners.add(listener);
    },
  };
  onChildScope(childScope);
  return endpoint;
}

const fakeTransport = {
  sync() {
    return { value: null, body: new Uint8Array(0) };
  },
};

/** 进程内父+子运行时（子运行时用假 capability 传输；脚本不碰外部 fs 时够用）。 */
function createInProcessHost() {
  return createRuntimeHost({
    spawnWorker: () =>
      createInProcessEndpoint((childScope) => {
        startRuntimeChild({ scope: childScope, capability: fakeTransport, installConsole: false });
      }),
    assets,
    onLog: () => {},
  });
}
test("fd 虚拟化：capd 的真实 fd 1/2/3 不暴露给 Node（写文件不会泄漏到 stdout）", () => {
  const written = new Map();
  const closed = [];
  const transport = {
    sync(method, params = {}, body = new Uint8Array(0)) {
      if (method === "fd-open") {
        // capd 从来发它自己的小整数 fd（1/2/3…）：正好和 stdio 的 0/1/2 撞车。
        const real = params.path === "/data/x" ? 1 : params.path === "/data/y" ? 2 : 3;
        return { value: { fd: real }, body: new Uint8Array(0) };
      }
      if (method === "fd-write") {
        written.set(`fd:${String(params.fd)}`, body.slice());
        return { value: { bytesWritten: body.byteLength }, body: new Uint8Array(0) };
      }
      if (method === "fd-close") {
        closed.push(params.fd);
        return { value: null, body: new Uint8Array(0) };
      }
      return { value: null, body: new Uint8Array(0) };
    },
  };
  const stdout = [];
  const stderr = [];
  const stdio = {
    write: (fd, chunk) => {
      (fd === 1 ? stdout : stderr).push(new TextDecoder().decode(chunk));
      return chunk.byteLength;
    },
    read: () => 0,
    fstat: () => ({
      dev: 0,
      mode: 0o020000,
      nlink: 1,
      uid: 0,
      gid: 0,
      rdev: 0,
      blksize: 0,
      ino: 0,
      size: 0,
      blocks: 0,
      atimeMs: 0,
      mtimeMs: 0,
      ctimeMs: 0,
      birthtimeMs: 0,
    }),
  };
  const host = createStdioFsHost(createCapdFsHost(transport), stdio);
  const fd1 = host.open("/data/x", 577, 0o644);
  const fd2 = host.open("/data/y", 577, 0o644);
  const fd3 = host.open("/data/z", 577, 0o644);
  for (const fd of [fd1, fd2, fd3]) {
    assert.ok(fd !== 1 && fd !== 2 && fd !== 3, `虚拟 fd 不能落在 0/1/2（实际 ${String(fd)}）`);
  }
  assert.equal(new Set([fd1, fd2, fd3]).size, 3, "每次 open 的虚拟 fd 必须不同");
  const bytes = new TextEncoder().encode("hello");
  host.write(fd1, bytes, 0, bytes.byteLength, null);
  assert.equal(
    new TextDecoder().decode(written.get("fd:1")),
    "hello",
    "写入必须落到 capd 的真实 fd 1",
  );
  assert.deepEqual(stdout, [], "写文件不能泄漏到 stdout 帧");
  host.write(1, new TextEncoder().encode("out"), 0, 3, null);
  assert.deepEqual(stdout, ["out"], "fd 1 仍然是 stdout");
  host.close(fd1);
  assert.deepEqual(closed, [1], "close 只关一次 capd 的真实 fd");
  assert.throws(
    () => host.close(fd1),
    (error) => error.code === "EBADF",
    "重复 close 必须是 EBADF，不能静默成功",
  );
});

test("事件循环存活：setTimeout 让进程活到触发，触发后才退出", async () => {
  const host = createInProcessHost();
  const child = await host.spawn();
  const started = Date.now();
  await child.start({
    eval: { source: "setTimeout(() => process.stdout.write('tick\\n'), 120);" },
    cwd: "/",
    argv: ["/usr/bin/node"],
  });
  let output = "";
  child.onStdout((chunk) => {
    output += new TextDecoder().decode(chunk);
  });
  const exit = await child.exited;
  assert.equal(exit.code, 0);
  assert.match(output, /tick/u, `timer 必须真的触发（实际 ${JSON.stringify(output)}）`);
  assert.ok(
    Date.now() - started >= 100,
    `不能在 timer 到点前退出（${String(Date.now() - started)} ms）`,
  );
  host.dispose();
});

test("事件循环存活：unref 的 interval 不保活，脚本立刻退出", async () => {
  const host = createInProcessHost();
  const child = await host.spawn();
  const started = Date.now();
  await child.start({
    eval: {
      source:
        'process.stdout.write("before\\n"); const timer = setInterval(() => {}, 10); timer.unref();',
    },
    cwd: "/",
    argv: ["/usr/bin/node"],
  });
  const exit = await child.exited;
  assert.equal(exit.code, 0);
  assert.ok(
    Date.now() - started < 1_000,
    `unref 的 interval 不应保活（${String(Date.now() - started)} ms）`,
  );
  host.dispose();
});

test("输出信用：父侧逐帧 grantCredit 时大输出（128 KiB > 64 KiB 窗口）不卡死", async () => {
  const host = createInProcessHost();
  const child = await host.spawn();
  let total = 0;
  child.onStdout((chunk) => {
    total += chunk.byteLength;
    child.grantCredit("stdout", chunk.byteLength);
  });
  await child.start({
    eval: {
      source:
        'const chunk = "x".repeat(16384); for (let i = 0; i < 8; i += 1) process.stdout.write(chunk);',
    },
    cwd: "/",
    argv: ["/usr/bin/node"],
  });
  const exit = await child.exited;
  assert.equal(exit.code, 0);
  assert.equal(total, 8 * 16384);
  host.dispose();
});
