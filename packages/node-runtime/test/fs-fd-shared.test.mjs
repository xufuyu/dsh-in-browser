/**
 * 单张 FdTable 的端到端契约：异步 lane 发的号，同步 lane 必须能解析（反之亦然）。
 *
 * 这些用例钉的是真 bug，而不是实现细节：
 *  - `await fsp.open()` 之后 `fs.fstatSync/readSync/closeSync(fd)` 不能 EBADF；
 *  - 预取 fd 的 fstat 在物化后必须报真实大小（不能一直用 statv/readv 时刻的旧 size）；
 *  - 跨运行时的 fd（tag 不同）必须是确定性 EBADF，不能读到别的文件。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createAsyncCapdFsHost, createCapdFsHost } from "../src/fs-capd.ts";
import { FdTable } from "../src/fs/fd-table.ts";
import { createHostTransport } from "./lib/host-transport.ts";

const tempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix));

test("异步 open 的 fd 能被同步 fstat/read/close 解析（同一张表）", async () => {
  const dir = tempDir("dshweb-fd-shared-");
  try {
    const file = join(dir, "data.txt");
    writeFileSync(file, "hello world");
    const transport = createHostTransport();
    const table = new FdTable();
    const syncHost = createCapdFsHost(transport, table);
    const asyncHost = createAsyncCapdFsHost(transport, { fdTable: table });

    // 走真实 /fd-open（非只读预取路径）。
    const fd = await asyncHost.open(file, 2, 0o666);
    assert.notEqual(fd, 0);
    assert.notEqual(fd, 1);
    assert.notEqual(fd, 2);

    const stats = syncHost.fstat(fd);
    assert.equal(stats.size, 11);

    const buffer = Buffer.alloc(5);
    assert.equal(syncHost.read(fd, buffer, 0, 5, 0), 5);
    assert.equal(buffer.toString("utf8"), "hello");

    syncHost.close(fd);
    assert.throws(
      () => syncHost.fstat(fd),
      (error) => error.code === "EBADF",
      "close 之后同步 fstat 必须是 EBADF",
    );
    await asyncHost.close(fd).catch((error) => {
      assert.equal(error.code, "EBADF");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("预取 fd：同步 fstat 在物化前后都一致，read 读的是同一份内容", async () => {
  // 用内存假 transport：Windows 上对只读句柄 fsync 会 EPERM，这里要测的是 fd 路由，
  // 不是宿主 fs 的权限行为。
  const files = new Map([["/data/pre.txt", new TextEncoder().encode("hello")]]);
  const opened = [];
  const statJson = (bytes) => ({
    size: String(bytes.byteLength),
    mode: String(0o100644),
    dev: "0",
    ino: "7",
    nlink: "1",
    mtimeMs: "0",
    ctimeMs: "0",
    atimeMs: "0",
    birthtimeMs: "0",
    file: true,
    directory: false,
    symlink: false,
  });
  const readvBody = (paths) => {
    const chunks = paths.map((path) => files.get(path) ?? new Uint8Array(0));
    const header = 3 + chunks.length * 5;
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, header);
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    out[0] = 1;
    view.setUint16(1, chunks.length, true);
    let offset = header;
    chunks.forEach((chunk, index) => {
      view.setUint32(3 + index * 5, chunk.byteLength, true);
      out[3 + index * 5 + 4] = 0;
      out.set(chunk, offset);
      offset += chunk.byteLength;
    });
    return out;
  };
  const json = (value, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });
  const transport = {
    sync(method, params = {}) {
      if (method === "fd-open") {
        opened.push(params.path);
        return { value: { fd: 100 + opened.length }, body: new Uint8Array(0) };
      }
      if (method === "fd-fstat")
        return { value: statJson(files.get("/data/pre.txt")), body: new Uint8Array(0) };
      if (method === "fd-read") {
        const bytes = files.get("/data/pre.txt").subarray(params.position ?? 0);
        return { value: null, body: bytes.slice(0, params.length) };
      }
      return { value: null, body: new Uint8Array(0) };
    },
    async request(method, params = {}, body = new Uint8Array(0)) {
      if (method === "statv") {
        const request = JSON.parse(new TextDecoder().decode(body));
        return json({
          items: request.paths.map((path) => ({
            path,
            stat: files.has(path) ? statJson(files.get(path)) : null,
            error: files.has(path) ? null : "ENOENT",
          })),
        });
      }
      if (method === "readv") {
        const request = JSON.parse(new TextDecoder().decode(body));
        return new Response(readvBody(request.paths), { status: 200 });
      }
      return this.syncResponse(method, params);
    },
    syncResponse(method, params) {
      const result = this.sync(method, params);
      return json(result.value ?? {}, result.value === null ? 204 : 200);
    },
  };
  const table = new FdTable();
  const syncHost = createCapdFsHost(transport, table);
  const asyncHost = createAsyncCapdFsHost(transport, { fdTable: table });

  // flags=0 → 只读预取（/statv + /readv）；open 在 microtask 批次里 settle。
  const fd = await asyncHost.open("/data/pre.txt", 0, 0o666);
  assert.equal(syncHost.fstat(fd).size, 5, "未物化时用预取时刻的 stats（与 read 一致）");

  const first = Buffer.alloc(5);
  assert.equal(syncHost.read(fd, first, 0, 5, 0), 5);
  assert.equal(first.toString("utf8"), "hello");

  // 文件在预取之后变大：物化（fsync 需要真实 fd）之后 fstat 必须报真实大小。
  files.set("/data/pre.txt", new TextEncoder().encode("helloXYZ"));
  syncHost.fsync(fd);
  assert.equal(syncHost.fstat(fd).size, 8, "物化后 fstat 必须是真实大小");

  const all = Buffer.alloc(8);
  assert.equal(syncHost.read(fd, all, 0, 8, 0), 8);
  assert.equal(all.toString("utf8"), "helloXYZ");
  syncHost.close(fd);
});

test("跨运行时的 fd：tag 不匹配 → 确定性 EBADF", async () => {
  const dir = tempDir("dshweb-fd-tag-");
  try {
    const file = join(dir, "tag.txt");
    writeFileSync(file, "x");
    const transport = createHostTransport();
    const tableA = new FdTable(2);
    const tableB = new FdTable(3);
    const hostA = createCapdFsHost(transport, tableA);
    const hostB = createCapdFsHost(transport, tableB);
    const fdA = hostA.open(file, 0, 0o644);
    assert.throws(
      () => hostB.fstat(fdA),
      (error) => error.code === "EBADF",
      "另一个运行时的 fd 不能被解析（tag 不同）",
    );
    hostA.close(fdA);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("flock：宿主 flock(fd, op) 反查真实 fd 后发 /fd-flock；未知 fd = EBADF", () => {
  const calls = [];
  const transport = {
    sync(method, params = {}) {
      calls.push({ method, params });
      if (method === "fd-open") return { value: { fd: 31 }, body: new Uint8Array(0) };
      return { value: null, body: new Uint8Array(0) };
    },
  };
  const table = new FdTable();
  const host = createCapdFsHost(transport, table);
  const fd = host.open("/data/lock", 2, 0o666);
  host.flock(fd, 2 | 4); // LOCK_EX | LOCK_NB
  const lock = calls.find((call) => call.method === "fd-flock");
  assert.equal(lock?.params.fd, 31, "发给 capd 的必须是真实 fd，不是运行时虚拟号");
  assert.equal(lock?.params.op, 6);
  assert.throws(
    () => host.flock(9999, 6),
    (error) => error.code === "EBADF",
    "未知 fd 必须 EBADF（不能静默成功）",
  );
});
