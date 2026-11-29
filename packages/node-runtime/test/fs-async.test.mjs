/**
 * 真异步 fs：`fs.promises` / 异步回调走 async lane，并按 tick 聚合批量。
 * 覆盖四层：公开 API 语义；并发读期间事件循环不被饿死；同 tick 批量只打一次 statv/readv；
 * `assembleRuntime` 在有异步 fetch 的传输上装配异步宿主，本地只读树路由不绕 capd。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as hostFs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  asyncFsStatsSnapshot,
  benchFsLane,
  capabilityStats,
  createAsyncCapdFsHost,
  createCapdFsHost,
  createNodeRuntime,
  resetCapabilityStats,
} from "../src/index.ts";
import { createFakeCapdTransport } from "./lib/fake-capd.mjs";
import { createLocalFsHost, tempDir } from "./lib/local-fs-host.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

const rmrf = (path) => hostFs.rmSync(path, { recursive: true, force: true });

const createRuntime = (fsHost, asyncFs) =>
  createNodeRuntime({
    parts: { index, bytes },
    // 平台固定 linux：guest/capd 是 linux，fs binding 的常量（O_CREAT=64 等）与
    // 真实 run 一致；宿主 Windows 的数值 flags 会让假 capd 的 flags 解码错位。
    process: { version: index.version, cwd: () => process.cwd(), platform: "linux" },
    fs: fsHost,
    ...(asyncFs === undefined ? {} : { asyncFs }),
  });

/**
 * 建一个"同步 lane + 异步 lane"都齐的运行时。
 *
 * 同步宿主（`createCapdFsHost`）走假 capd 的 `sync`；异步宿主（`createAsyncCapdFsHost`）
 * 走它的 `fetch`。两个宿主共用一个假 capd 的 fd 表 —— 与生产里 capd 同时服务两条
 * lane 的关系一致。
 */
function createAsyncRuntime(options = {}) {
  const transport = createFakeCapdTransport({
    asyncLatencyMs: options.asyncLatencyMs ?? 0,
    syncLatencyMs: options.syncLatencyMs ?? 0,
    failFetch: options.failFetch === true,
  });
  const syncHost = createCapdFsHost(transport);
  const asyncHost = createAsyncCapdFsHost(transport, options.asyncHostOptions ?? {});
  const runtime = createRuntime(syncHost, asyncHost);
  return { transport, runtime, asyncHost, fs: runtime.require("node:fs") };
}

/** 用宿主 `node:fs` 预置文件（避开被测路径，统计干净）。 */
function seedFiles(dir, count, bytesPerFile) {
  const paths = [];
  const payload = "y".repeat(bytesPerFile);
  for (let index = 0; index < count; index += 1) {
    const file = join(dir, `${String(index).padStart(3, "0")}.txt`);
    hostFs.writeFileSync(file, payload);
    paths.push(file);
  }
  return paths;
}

test("fs.promises：读/写/append/stat/readdir/句柄/rename/rm/软链/truncate/utimes/access", async () => {
  const { fs, transport } = createAsyncRuntime();
  const dir = tempDir("dshweb-async-fs-");
  try {
    const file = join(dir, "a.txt");
    await fs.promises.writeFile(file, "hello-async");
    assert.equal(await fs.promises.readFile(file, "utf8"), "hello-async");

    await fs.promises.appendFile(file, "!");
    assert.equal(await fs.promises.readFile(file, "utf8"), "hello-async!");

    const stats = await fs.promises.stat(file);
    assert.equal(stats.isFile(), true);
    assert.equal(stats.size, 12);
    assert.equal((await fs.promises.lstat(file)).isFile(), true);

    assert.deepEqual(await fs.promises.readdir(dir), ["a.txt"]);
    const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    assert.equal(dirents.length, 1);
    assert.equal(dirents[0].isFile(), true);

    // FileHandle：read / write / fstat / close 全走异步 lane（只读打开走 /readv 预取）。
    const handle = await fs.promises.open(file, "r");
    try {
      const buffer = Buffer.alloc(5);
      const { bytesRead } = await handle.read(buffer, 0, 5, 0);
      assert.equal(bytesRead, 5);
      assert.equal(buffer.toString("utf8"), "hello");
      assert.equal((await handle.stat()).size, 12);
    } finally {
      await handle.close();
    }

    const renamed = join(dir, "b.txt");
    await fs.promises.rename(file, renamed);
    assert.equal(hostFs.existsSync(file), false);
    assert.equal(await fs.promises.readFile(renamed, "utf8"), "hello-async!");

    // 目录：递归 mkdir → 递归 rm；非空 rmdir 要 ENOTEMPTY。
    const nested = join(dir, "sub", "deep");
    await fs.promises.mkdir(nested, { recursive: true });
    hostFs.writeFileSync(join(nested, "keep.txt"), "x");
    await fs.promises.rm(join(dir, "sub"), { recursive: true, force: true });
    assert.equal(hostFs.existsSync(join(dir, "sub")), false);
    await fs.promises.mkdir(join(dir, "full"));
    hostFs.writeFileSync(join(dir, "full", "x.txt"), "x");
    await assert.rejects(
      fs.promises.rmdir(join(dir, "full")),
      (error) => error.code === "ENOTEMPTY",
    );
    await fs.promises.rm(join(dir, "full"), { recursive: true, force: true });
    assert.equal(hostFs.existsSync(join(dir, "full")), false);

    // copyFile / truncate / utimes / access / chmod / mkdtemp / statfs。
    const copy = join(dir, "copy.txt");
    await fs.promises.copyFile(renamed, copy);
    assert.equal(await fs.promises.readFile(copy, "utf8"), "hello-async!");
    await fs.promises.truncate(copy, 5);
    assert.equal((await fs.promises.stat(copy)).size, 5);
    await fs.promises.utimes(copy, new Date(), new Date());
    await fs.promises.access(copy);
    await fs.promises.chmod(copy, 0o644);
    const mkdtempPath = await fs.promises.mkdtemp(join(dir, "tmp-"));
    assert.equal(hostFs.statSync(mkdtempPath).isDirectory(), true);
    const statfs = await fs.promises.statfs(dir);
    assert.ok(statfs.blocks > 0);

    // 软链（Windows 非管理员只能建 junction；和 fs-rm 单测同一套跳过策略）。
    const link = join(dir, "linkdir");
    let linked = false;
    try {
      hostFs.symlinkSync(dir, link, process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch (error) {
      const diagnostic = `宿主不能创建符号链接（${error.code}）`;
      void diagnostic;
    }
    if (linked) {
      assert.equal(await fs.promises.readlink(link), dir);
      assert.equal(await fs.promises.realpath(link), await fs.promises.realpath(dir));
      await fs.promises.unlink(link);
    }

    // 异步 lane 真的有请求；同步 lane 只用在同步 API（这里一次都没有）。
    assert.ok(transport.calls.async > 0, "异步 lane 应该有请求");
    assert.equal(transport.calls.sync, 0, "本用例没有调用同步 API");
  } finally {
    rmrf(dir);
  }
});

test("fs.promises：错误码与 throwIfNoEntry 语义（ENOENT/EISDIR/EEXIST/ENOTEMPTY）", async () => {
  const { fs } = createAsyncRuntime();
  const dir = tempDir("dshweb-async-err-");
  try {
    const missing = join(dir, "missing.txt");
    await assert.rejects(fs.promises.readFile(missing), (error) => {
      assert.equal(error.code, "ENOENT");
      assert.equal(error.errno, -2);
      assert.equal(error.syscall, "open");
      assert.equal(error.path, missing);
      return true;
    });
    await assert.rejects(fs.promises.stat(missing), (error) => error.code === "ENOENT");
    assert.equal(await fs.promises.stat(missing, { throwIfNoEntry: false }), undefined);

    // 对目录 readFile：Node 真实语义是 EISDIR。
    await assert.rejects(fs.promises.readFile(dir), (error) => error.code === "EISDIR");
    await assert.rejects(fs.promises.mkdir(dir), (error) => error.code === "EEXIST");
  } finally {
    rmrf(dir);
  }
});

test("fs 回调形态：readFile/open+read+close 也走异步宿主（不阻塞、结果正确）", async () => {
  const { fs, transport } = createAsyncRuntime({ asyncLatencyMs: 1 });
  const dir = tempDir("dshweb-async-cb-");
  try {
    const file = join(dir, "cb.txt");
    hostFs.writeFileSync(file, "callback-form");

    const text = await new Promise((resolve, reject) => {
      fs.readFile(file, "utf8", (error, data) => (error === null ? resolve(data) : reject(error)));
    });
    assert.equal(text, "callback-form");

    const fd = await new Promise((resolve, reject) => {
      fs.open(file, "r", (error, value) => (error === null ? resolve(value) : reject(error)));
    });
    const buffer = Buffer.alloc(8);
    const bytesRead = await new Promise((resolve, reject) => {
      fs.read(fd, buffer, 0, 8, 0, (error, count) =>
        error === null ? resolve(count) : reject(error),
      );
    });
    assert.equal(bytesRead, 8);
    await new Promise((resolve, reject) => {
      fs.close(fd, (error) => (error === null ? resolve() : reject(error)));
    });
    assert.ok(transport.calls.async > 0);
  } finally {
    rmrf(dir);
  }
});

test("fs.promises.opendir / createReadStream 在异步宿主上可用", async () => {
  const { fs } = createAsyncRuntime();
  const dir = tempDir("dshweb-async-dir-");
  try {
    hostFs.writeFileSync(join(dir, "a.txt"), "aaa");
    hostFs.writeFileSync(join(dir, "b.txt"), "bbb");
    const names = [];
    const dirHandle = await fs.promises.opendir(dir);
    for await (const dirent of dirHandle) names.push(dirent.name);
    assert.deepEqual(names.sort(), ["a.txt", "b.txt"]);

    const stream = fs.createReadStream(join(dir, "a.txt"));
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString("utf8"), "aaa");
  } finally {
    rmrf(dir);
  }
});

test("批量：同一 tick 的 100 个 readFile → 1 次 /statv + 1 次 /readv，其余全在内存", async () => {
  const { fs, transport } = createAsyncRuntime();
  const dir = tempDir("dshweb-async-batch-");
  try {
    const files = seedFiles(dir, 100, 4096);
    resetCapabilityStats();
    const before = {
      statv: transport.calls.statv,
      readv: transport.calls.readv,
      async: transport.calls.async,
    };

    const startedAt = performance.now();
    const contents = await Promise.all(files.map((file) => fs.promises.readFile(file, "utf8")));
    const elapsedMs = performance.now() - startedAt;

    assert.equal(contents.length, 100);
    for (const content of contents) assert.equal(content.length, 4096);
    assert.deepEqual(contents[0], "y".repeat(4096));

    const statv = transport.calls.statv - before.statv;
    const readv = transport.calls.readv - before.readv;
    const asyncCalls = transport.calls.async - before.async;
    assert.equal(statv, 1, `100 个 readFile 应该只有 1 次 /statv（实际 ${String(statv)}）`);
    assert.equal(readv, 1, `100 个 readFile 应该只有 1 次 /readv（实际 ${String(readv)}）`);
    // open 走批量；fstat/read/close 全部在预取内容上完成 → 总异步请求数就是 2。
    assert.ok(asyncCalls <= 3, `异步请求总数应该 ≤3（实际 ${String(asyncCalls)}）`);

    const snapshot = asyncFsStatsSnapshot();
    assert.equal(snapshot.readOnlyOpens, 100);
    assert.ok(snapshot.prefetchedOpens >= 100, "100 个只读 open 应该全部预取命中");
    assert.equal(snapshot.prefetchHitRate, 1);
    assert.equal(snapshot.batchStatRequests, 1);
    assert.equal(snapshot.batchStatPaths, 100);
    assert.equal(snapshot.batchReadRequests, 1);
    assert.equal(snapshot.batchReadPaths, 100);
    assert.ok(snapshot.batchReadBytes >= 100 * 4096);
    assert.ok(elapsedMs < 1000, `100 个 readFile 不该超过 1 s（实际 ${elapsedMs.toFixed(1)} ms）`);
  } finally {
    rmrf(dir);
  }
});

test("批量：stat 族合并 /statv；大文件 >8MiB 回退真实 open 仍能读", async () => {
  const { fs, transport } = createAsyncRuntime();
  const dir = tempDir("dshweb-async-statv-");
  try {
    const files = seedFiles(dir, 50, 8);
    resetCapabilityStats();
    const before = transport.calls.statv;
    const stats = await Promise.all(files.map((file) => fs.promises.stat(file)));
    assert.equal(stats.length, 50);
    assert.equal(transport.calls.statv - before, 1, "50 个 stat 应该合并成 1 次 /statv");
    const snapshot = asyncFsStatsSnapshot();
    assert.equal(snapshot.batchStatPaths, 50);

    // 大文件（> 8 MiB /readv 上限）判定后回退逐条 open：语义必须是完整内容。
    const big = join(dir, "big.bin");
    hostFs.writeFileSync(big, Buffer.alloc(9 * 1024 * 1024, 7));
    resetCapabilityStats();
    const data = await fs.promises.readFile(big);
    assert.equal(data.length, 9 * 1024 * 1024);
    assert.equal(data[9 * 1024 * 1024 - 1], 7);
    const afterBig = asyncFsStatsSnapshot();
    assert.equal(afterBig.prefetchedOpens, 0, "大文件不应走预取");
    assert.ok(afterBig.prefetchFallbacks >= 1, "大文件应回退真实 open");
  } finally {
    rmrf(dir);
  }
});

test("心跳：异步 lane 的并发 readFile 不堵事件循环；microtask 包同步会饿死定时器", async () => {
  const { fs } = createAsyncRuntime({ asyncLatencyMs: 5, syncLatencyMs: 4 });
  const dir = tempDir("dshweb-async-beat-");
  try {
    const files = seedFiles(dir, 100, 1024);

    // fs.promises.readFile → 异步 lane。等待期间 setInterval 必须继续触发。
    let beats = 0;
    const timer = setInterval(() => {
      beats += 1;
    }, 2);
    const startedAt = performance.now();
    const asyncData = await Promise.all(files.map((file) => fs.promises.readFile(file, "utf8")));
    const asyncMs = performance.now() - startedAt;
    clearInterval(timer);
    assert.equal(asyncData.length, 100);
    assert.ok(beats > 0, `异步 lane 等待期间事件循环应该继续跑（心跳 ${String(beats)} 次）`);

    // 对照（microtask 包同步）：queueMicrotask 里的 readFileSync 会把定时器饿死。
    let legacyBeats = 0;
    const legacyTimer = setInterval(() => {
      legacyBeats += 1;
    }, 2);
    await Promise.all(
      files.map(
        (file) =>
          new Promise((resolve, reject) => {
            queueMicrotask(() => {
              try {
                resolve(fs.readFileSync(file, "utf8"));
              } catch (error) {
                reject(error);
              }
            });
          }),
      ),
    );
    clearInterval(legacyTimer);
    assert.equal(
      legacyBeats,
      0,
      `同步包 Promise 的路径应该把心跳饿死（实际 ${String(legacyBeats)} 次）`,
    );

    // p50 对照：异步 lane 的单请求 p50 用 `access`（单请求端点，不进批量）来量；
    // 批量 stat 的 p50 走 batchLatency。同步 lane 用 statSync 量。
    // 注意：宿主 Windows 的 setTimeout 粒度 ~15.6ms，所以异步 p50 不能按模拟的 5ms
    // 精确断言（浏览器里是真实 ~2ms）；这里只验证两条 lane 都可测、且异步聚合更快。
    resetCapabilityStats();
    for (const file of files.slice(0, 20)) await fs.promises.access(file);
    const asyncSnapshot = asyncFsStatsSnapshot();
    assert.ok(asyncSnapshot.asyncP50Ms > 0, "异步 lane 单请求 p50 应该可测");
    assert.equal(asyncSnapshot.asyncCalls, 20);
    resetCapabilityStats();
    for (const file of files.slice(0, 20)) fs.statSync(file);
    const syncP50 = asyncFsStatsSnapshot().syncP50Ms;
    assert.ok(syncP50 > 0, "同步 lane p50 应该可测");
    // 同步调用包成 Promise 时总耗时 ≈ 同步 p50 × N（串行），异步 lane 则是并发 + 批量。
    assert.ok(
      asyncMs < (syncP50 * files.length) / 4,
      "异步 lane 的 100 次 readFile 应远快于同步串行",
    );
  } finally {
    rmrf(dir);
  }
});

test("benchFsLane：async 与 legacy 的耗时/心跳/批量命中对比", async () => {
  const { fs } = createAsyncRuntime({ asyncLatencyMs: 2, syncLatencyMs: 4 });
  const dir = tempDir("dshweb-async-bench-");
  try {
    resetCapabilityStats();
    const legacy = await benchFsLane(fs, {
      files: 60,
      bytes: 512,
      heartbeatMs: 5,
      mode: "legacy",
      dir: join(dir, "legacy-"),
    });
    assert.equal(legacy.heartbeats, 0, "legacy（sync lane）应该把定时器饿死");
    assert.ok(legacy.maxHeartbeatGapMs >= legacy.elapsedMs * 0.8);

    resetCapabilityStats();
    const modern = await benchFsLane(fs, {
      files: 60,
      bytes: 512,
      heartbeatMs: 5,
      mode: "async",
      dir: join(dir, "async-"),
    });
    assert.ok(
      modern.heartbeats > 0,
      `异步 lane 期间心跳应该继续（实际 ${String(modern.heartbeats)} 次）`,
    );
    assert.ok(
      modern.elapsedMs < legacy.elapsedMs / 5,
      `异步 ${modern.elapsedMs.toFixed(1)}ms 应远小于同步 ${legacy.elapsedMs.toFixed(1)}ms`,
    );

    // 批量命中：60 个 readFile 只需 1 次 statv + 1 次 readv。
    const delta = {
      statv: modern.statsAfter.batchStatRequests - modern.statsBefore.batchStatRequests,
      readv: modern.statsAfter.batchReadRequests - modern.statsBefore.batchReadRequests,
      prefetched: modern.statsAfter.prefetchedOpens - modern.statsBefore.prefetchedOpens,
      opens: modern.statsAfter.readOnlyOpens - modern.statsBefore.readOnlyOpens,
    };
    assert.equal(delta.statv, 1);
    assert.equal(delta.readv, 1);
    assert.equal(delta.opens, 60);
    assert.equal(delta.prefetched, 60);
  } finally {
    rmrf(dir);
  }
});

test("异步宿主：本地只读树路径（含 fd 归属）不绕 capd", async () => {
  const localRoot = tempDir("dshweb-async-local-");
  const capdRoot = tempDir("dshweb-async-capd-");
  try {
    hostFs.writeFileSync(join(localRoot, "local.txt"), "local-content");
    hostFs.writeFileSync(join(capdRoot, "capd.txt"), "capd-content");

    // 记录本地宿主的每一次方法调用，证明请求真的被本地回答。
    const base = createLocalFsHost();
    const seen = [];
    const localHost = new Proxy(base, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return (...args) => {
          seen.push(String(key));
          return value.apply(target, args);
        };
      },
    });
    const transport = createFakeCapdTransport();
    const asyncHost = createAsyncCapdFsHost(transport, {
      local: (path) => (path.startsWith(localRoot) ? { host: localHost, path } : null),
    });

    const stats = await asyncHost.stat(join(localRoot, "local.txt"), true);
    assert.equal(stats.mode & 0o170000, 0o100000);
    assert.equal(transport.calls.async, 0, "本地路径不该打 capd");

    // 本地 fd：open/read/fstat/close 必须全部回到同一个本地宿主。
    const fd = await asyncHost.open(join(localRoot, "local.txt"), 0, 0o666);
    const buffer = Buffer.alloc(7);
    const count = await asyncHost.read(fd, buffer, 0, 7, null);
    assert.equal(count, 7);
    assert.equal(buffer.toString("utf8"), "local-c");
    assert.equal((await asyncHost.fstat(fd)).size, 13);
    await asyncHost.close(fd);
    assert.equal(transport.calls.async, 0);
    assert.ok(seen.includes("open") && seen.includes("read") && seen.includes("close"));

    // 非本地路径走异步 lane（capd）。
    const capdFd = await asyncHost.open(join(capdRoot, "capd.txt"), 0, 0o666);
    const capdBuffer = Buffer.alloc(4);
    assert.equal(await asyncHost.read(capdFd, capdBuffer, 0, 4, null), 4);
    assert.equal(capdBuffer.toString("utf8"), "capd");
    await asyncHost.close(capdFd);
    assert.ok(transport.calls.async > 0);
  } finally {
    rmrf(localRoot);
    rmrf(capdRoot);
  }
});

test("statv/statv 与 readv 的协议解析：单条失败不整批失败（保序）", async () => {
  const { asyncHost } = createAsyncRuntime();
  const dir = tempDir("dshweb-async-proto-");
  try {
    hostFs.writeFileSync(join(dir, "ok.txt"), "ok");
    const results = await Promise.allSettled([
      asyncHost.stat(join(dir, "ok.txt"), true),
      asyncHost.stat(join(dir, "missing.txt"), true),
      asyncHost.stat(join(dir, "ok.txt"), true),
    ]);
    assert.equal(results[0].status, "fulfilled");
    assert.equal(results[1].status, "rejected");
    assert.equal(results[1].reason.code, "ENOENT");
    assert.equal(results[2].status, "fulfilled");
    // 批量响应保序：两次成功的 stat 都是同一个文件，内容一致。
    assert.equal(results[0].value.size, 2);
    assert.equal(results[2].value.size, 2);
  } finally {
    rmrf(dir);
  }
});

test("bootstrap：有异步 fetch 的传输会装配 async host，fs.promises 真走异步 lane", async () => {
  const { assembleRuntime } = await import("../src/index.ts");
  const dir = tempDir("dshweb-async-boot-");
  try {
    const transport = createFakeCapdTransport();
    const boot = assembleRuntime({
      transport,
      assets: { index, bytes },
      cwd: dir,
      env: { DSH_HOME: dir },
      proc: false,
      platform: "linux",
    });
    assert.ok(boot.asyncFs !== undefined, "transport.fetch 存在时应该装配异步宿主");
    const fs = boot.runtime.require("node:fs");
    const file = join(dir, "boot.txt");
    await fs.promises.writeFile(file, "bootstrap-async");
    assert.equal(await fs.promises.readFile(file, "utf8"), "bootstrap-async");
    assert.equal(await fs.promises.stat(file).then((value) => value.size), 15);
    assert.ok(transport.calls.async > 0, "fs.promises 应该走异步 lane");
    // 同步 API 仍然走同步 lane（行为不变）。
    const beforeSync = transport.calls.sync;
    assert.equal(fs.readFileSync(file, "utf8"), "bootstrap-async");
    assert.ok(transport.calls.sync > beforeSync);
    // 诊断入口：p50 / 批量命中率。
    const snapshot = asyncFsStatsSnapshot();
    assert.ok(snapshot.asyncCalls > 0);
    assert.ok(capabilityStats.asyncCalls > 0);
  } finally {
    rmrf(dir);
  }
});
