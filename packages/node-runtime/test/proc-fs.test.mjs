/**
 * `/proc` 虚拟视图（`createProcFsHost`）：两档 capd 快照 + TTL + 未知路径透传。
 * 假 transport 按契约构造响应：`proc-dump?level=stats` → {pids, stats}（TTL 100 ms）、
 * `proc-detail?pids=` → {procs}（TTL 50 ms，按 pid 懒加载）；stats 档不可用时回退 full（TTL 250 ms）。
 * 覆盖 inspector 真正会走的路：readdir('/proc')、readFile stat、readdir task、readFile syscall、readlink/stat fd/0。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createProcFsHost } from "../src/proc-fs.ts";
import { DIRENT_DIR } from "../src/fs-host.ts";

const STAT_101 =
  "101 (sh) S 1 101 101 34816 101 4194560 83 43 0 0 2 0 0 0 20 0 1 0 127 1826816 274 0 0 0";
const STAT_102 =
  "102 (sleep) S 101 101 102 34816 102 0 0 0 0 0 0 0 0 0 20 0 1 0 128 1826816 274 0 0 0";

const enoent = (syscall, path) =>
  Object.assign(new Error(`ENOENT: ${syscall} '${path}'`), {
    code: "ENOENT",
    errno: -2,
    syscall,
    path,
  });

/** base：记录被透传的调用，其它一律 ENOENT（本测试不应依赖真实宿主 fs）。 */
function makeBase() {
  const calls = [];
  const record = (name) => (path) => {
    calls.push([name, path]);
    throw enoent(name, String(path));
  };
  return {
    calls,
    base: {
      readdir: record("readdir"),
      stat: record("stat"),
      lstat: record("lstat"),
      readlink: record("readlink"),
      realpath: record("realpath"),
      open: record("open"),
      access: record("access"),
      statfs: record("statfs"),
    },
  };
}

const FULL_RESPONSE = {
  pids: [101, 102],
  procs: {
    101: {
      stat: STAT_101,
      fd0: { link: "/dev/pts/0", isChar: true, rdev: 34816 },
      threads: { 101: "running", 103: null },
    },
    102: {
      stat: STAT_102,
      fd0: { link: "pipe:[7]", isChar: false, rdev: 0 },
      threads: { 102: "63 0x1 0x2 0x3 0x4 0x5 0x6" },
    },
  },
};

function makeTransport(mode = "tiered") {
  const calls = [];
  const transport = {
    calls,
    sync(method, params = {}) {
      calls.push({ method, params });
      if (method === "proc-dump") {
        if (mode === "missing") throw Object.assign(new Error("404 not found"), { code: "EIO" });
        if (mode === "old-capd") return { value: FULL_RESPONSE };
        if (mode === "fallback" && params.level === "stats") {
          throw Object.assign(new Error("404 not found: /proc-dump?level=stats"), { code: "EIO" });
        }
        if (params.level === "stats") {
          return {
            value: { pids: [101, 102], stats: { 101: STAT_101, 102: STAT_102 } },
            body: new Uint8Array(),
          };
        }
        return { value: FULL_RESPONSE, body: new Uint8Array() };
      }
      if (method === "proc-detail") {
        const pids = String(params.pids).split(",").map(Number);
        const procs = {};
        for (const pid of pids) procs[pid] = FULL_RESPONSE.procs[pid] ?? null;
        return { value: { procs }, body: new Uint8Array() };
      }
      throw new Error(`unsupported sync method: ${method}`);
    },
  };
  return transport;
}

/** 按 Node readFileSync 的形状读一个虚拟文件（open → fstat → read → close）。 */
function readFile(host, path) {
  const fd = host.open(path, 0, 0);
  try {
    const size = host.fstat(fd).size;
    const buffer = new Uint8Array(size + 1);
    const count = host.read(fd, buffer, 0, buffer.byteLength, null);
    return new TextDecoder().decode(buffer.subarray(0, count));
  } finally {
    host.close(fd);
  }
}

const S_IFMT = 0o170000;
const S_IFCHR = 0o020000;
const S_IFLNK = 0o120000;

test("两档：readdir('/proc') 与 readFile(stat) 吃 stats 快照（TTL 内不重复往返）", () => {
  const { base } = makeBase();
  const transport = makeTransport("tiered");
  const host = createProcFsHost(base, transport, { statsTtlMs: 100 });

  const entries = host.readdir("/proc");
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ["101", "102"],
  );
  assert.equal(entries[0].type, DIRENT_DIR);
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].method, "proc-dump");
  assert.equal(transport.calls[0].params.level, "stats");

  assert.equal(readFile(host, "/proc/101/stat"), STAT_101);
  assert.equal(readFile(host, "/proc/102/stat"), STAT_102);
  // 同一个 TTL 窗口里只打了一次 /proc-dump。
  assert.equal(transport.calls.length, 1);
  assert.equal(host.stats.mode, "tiered");
});

test("stats 快照按 TTL 刷新（过期后重新取一次）", async () => {
  const { base } = makeBase();
  const transport = makeTransport("tiered");
  const host = createProcFsHost(base, transport, { statsTtlMs: 5 });
  host.readdir("/proc");
  assert.equal(transport.calls.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 15));
  host.readdir("/proc");
  assert.equal(transport.calls.length, 2);
});

test("detail 档按 pid 懒加载：task 列表、syscall、fd/0 共用一个缓存", () => {
  const { base } = makeBase();
  const transport = makeTransport("tiered");
  const host = createProcFsHost(base, transport, { detailTtlMs: 100 });

  const tids = host.readdir("/proc/101/task");
  assert.deepEqual(
    tids.map((entry) => entry.name),
    ["101", "103"],
  );
  const detailCalls = transport.calls.filter((call) => call.method === "proc-detail");
  assert.equal(detailCalls.length, 1);
  assert.equal(detailCalls[0].params.pids, "101");

  // task 目录 + syscall + fd/0 都命中同一个 detail 缓存。
  assert.equal(readFile(host, "/proc/101/task/101/syscall"), "running");
  assert.throws(
    () => readFile(host, "/proc/101/task/103/syscall"),
    (error) => error.code === "ENOENT",
    "threads 里值为 null 的 syscall 应如实 ENOENT",
  );
  assert.equal(host.readlink("/proc/101/fd/0"), "/dev/pts/0");
  assert.equal(transport.calls.filter((call) => call.method === "proc-detail").length, 1);

  const followed = host.stat("/proc/101/fd/0", true);
  assert.equal(followed.mode & S_IFMT, S_IFCHR);
  assert.equal(followed.rdev, 34816);
  const link = host.stat("/proc/101/fd/0", false);
  assert.equal(link.mode & S_IFMT, S_IFLNK);

  // 管道 stdin：不是字符设备（inspector 靠 isCharacterDevice 区分）。
  const pipeStats = host.stat("/proc/102/fd/0", true);
  assert.notEqual(pipeStats.mode & S_IFMT, S_IFCHR);
  assert.equal(host.readlink("/proc/102/fd/0"), "pipe:[7]");
});

test("目录存在性：不存在的 pid 的 /proc/<pid> 与 stat 都是 ENOENT", () => {
  const { base } = makeBase();
  const host = createProcFsHost(base, makeTransport("tiered"));
  assert.throws(
    () => host.stat("/proc/999", true),
    (error) => error.code === "ENOENT",
  );
  assert.throws(
    () => readFile(host, "/proc/999/stat"),
    (error) => error.code === "ENOENT",
  );
});

test("未知 /proc 路径透传 base（/proc/mounts 之类不在虚拟视图里）", () => {
  const { base, calls } = makeBase();
  const host = createProcFsHost(base, makeTransport("tiered"));
  assert.throws(
    () => host.readdir("/proc/mounts"),
    (error) => error.code === "ENOENT",
  );
  assert.deepEqual(calls, [["readdir", "/proc/mounts"]]);
  assert.throws(
    () => host.stat("/proc/self/status", true),
    (error) => error.code === "ENOENT",
  );
  assert.deepEqual(calls.at(-1), ["stat", "/proc/self/status"]);
});

test("capd 忽略 level 参数：直接从 full 响应切到回退档，不多打一次往返", () => {
  const { base } = makeBase();
  const transport = makeTransport("old-capd");
  const host = createProcFsHost(base, transport, { fallbackTtlMs: 250 });
  assert.deepEqual(
    host.readdir("/proc").map((entry) => entry.name),
    ["101", "102"],
  );
  assert.equal(host.stats.mode, "full");
  // 只有第一次 stats 探测（capd 返回了 full 形状）。
  assert.equal(transport.calls.length, 1);
  assert.equal(readFile(host, "/proc/101/stat"), STAT_101);
  assert.equal(host.readlink("/proc/101/fd/0"), "/dev/pts/0");
  assert.equal(host.stat("/proc/101/fd/0", true).rdev, 34816);
  assert.equal(transport.calls.length, 1, "full 快照在 fallbackTtl 内不应重复取");
});

test("回退路径：stats 档 404 → 显式 level=full，之后按 250 ms TTL 复用", () => {
  const { base } = makeBase();
  const transport = makeTransport("fallback");
  const host = createProcFsHost(base, transport, { fallbackTtlMs: 250 });
  host.readdir("/proc");
  assert.equal(host.stats.mode, "full");
  const dumps = transport.calls.filter((call) => call.method === "proc-dump");
  assert.equal(dumps.length, 2);
  assert.equal(dumps[0].params.level, "stats");
  assert.equal(dumps[1].params.level, "full");
  // 第二次 stats 探测失败后显式重试了 level=full；之后没有更多往返。
  assert.equal(readFile(host, "/proc/102/stat"), STAT_102);
  assert.equal(transport.calls.length, 2);
});

test("capd 完全没有 /proc-dump：错误说真话（带两条具体原因），不返回空进程表", () => {
  const { base } = makeBase();
  const host = createProcFsHost(base, makeTransport("missing"));
  assert.throws(
    () => host.readdir("/proc"),
    (error) =>
      /\/proc-dump/u.test(error.message) &&
      /level=stats/u.test(error.message) &&
      /level=full/u.test(error.message),
  );
});

test("invalidate() 丢掉快照（手动失效，正常只靠 TTL）", () => {
  const { base } = makeBase();
  const transport = makeTransport("tiered");
  const host = createProcFsHost(base, transport, { statsTtlMs: 10_000, detailTtlMs: 10_000 });
  host.readdir("/proc");
  host.readlink("/proc/101/fd/0");
  const before = transport.calls.length;
  host.invalidate();
  host.readdir("/proc");
  host.readlink("/proc/101/fd/0");
  assert.ok(transport.calls.length >= before + 2);
});
