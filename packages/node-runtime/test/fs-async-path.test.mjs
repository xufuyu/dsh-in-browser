/**
 * 异步 fs 的路径解析规则（与同步链同一套）：
 *  - 相对路径按 `process.cwd()` 展开（不能按 capd 的根解析成 `/rel.txt`）；
 *  - `/proc/self` 重写到 guest pid 后再进虚拟视图（不能读到 capd 自己的 stat）；
 *  - `/proc` 前缀交给 /proc 虚拟视图宿主，其余才走 capd 异步 lane。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createAsyncCapdFsHost } from "../src/fs-capd.ts";
import { FdTable } from "../src/fs/fd-table.ts";

const stats = (patch = {}) => ({
  dev: 0,
  mode: 0o100644,
  nlink: 1,
  uid: 0,
  gid: 0,
  rdev: 0,
  blksize: 4096,
  ino: 0,
  size: 0,
  blocks: 0,
  atimeMs: 0,
  mtimeMs: 0,
  ctimeMs: 0,
  birthtimeMs: 0,
  ...patch,
});

/** 记录请求路径的假传输；statv 单条失败（让调用方不依赖返回内容）。 */
const createRecordingTransport = () => {
  const calls = [];
  const transport = {
    sync() {
      return { value: null, body: new Uint8Array(0) };
    },
    async request(method, params = {}, body = new Uint8Array(0)) {
      calls.push({ method, params, body });
      if (method === "fd-open") {
        return new Response(JSON.stringify({ fd: 9 }), { status: 200 });
      }
      if (method === "statv") {
        const request = JSON.parse(new TextDecoder().decode(body));
        return new Response(
          JSON.stringify({
            items: request.paths.map((path) => ({ path, stat: null, error: "ENOENT" })),
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 204 });
    },
  };
  return { calls, transport };
};

test("相对路径按 process.cwd() 展开后才发给 capd", async () => {
  const { calls, transport } = createRecordingTransport();
  const asyncHost = createAsyncCapdFsHost(transport, {
    fdTable: new FdTable(),
    cwd: () => "/data/work",
  });
  // 非只读 open 直接走 /fd-open（只读会进 /statv 批处理，路径断言同样成立）。
  const fd = await asyncHost.open("rel.txt", 2, 0o666);
  assert.equal(fd > 0, true);
  const openCall = calls.find((call) => call.method === "fd-open");
  assert.equal(openCall?.params.path, "/data/work/rel.txt");
  await asyncHost.close(fd);
});

test("异步 stat 的相对路径也按 cwd 展开（/statv 批处理里是绝对路径）", async () => {
  const { calls, transport } = createRecordingTransport();
  const asyncHost = createAsyncCapdFsHost(transport, {
    fdTable: new FdTable(),
    cwd: () => "/data/work",
  });
  await asyncHost.stat("sub/file.txt", true).catch(() => {});
  const statv = calls.find((call) => call.method === "statv");
  assert.ok(statv, "应当发过一次 /statv");
  const request = JSON.parse(new TextDecoder().decode(statv.body));
  assert.deepEqual(request.paths, ["/data/work/sub/file.txt"]);
});

test("/proc/self 重写到 guest pid 后交给虚拟视图宿主", async () => {
  const seen = [];
  const procHost = {
    stat: (path, follow) => {
      seen.push({ path, follow });
      return stats({ size: 123, mode: 0o100644 });
    },
  };
  const { calls, transport } = createRecordingTransport();
  const asyncHost = createAsyncCapdFsHost(transport, {
    fdTable: new FdTable(),
    procHost,
    selfPid: () => 42,
  });
  const result = await asyncHost.stat("/proc/self/stat", true);
  assert.equal(result.size, 123);
  assert.deepEqual(seen, [{ path: "/proc/42/stat", follow: true }]);
  assert.equal(
    calls.some((call) => call.method === "statv"),
    false,
    "/proc 虚拟视图不能落到 capd 的批量 stat",
  );
});

test("/proc 虚拟视图没有装配时明确报错，不静默读 capd 的 /proc", async () => {
  const { transport } = createRecordingTransport();
  const asyncHost = createAsyncCapdFsHost(transport, { fdTable: new FdTable() });
  await assert.rejects(
    () => asyncHost.stat("/proc/1/stat", true),
    (error) => error.code === "ENOENT",
  );
});
