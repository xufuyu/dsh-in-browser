/**
 * capd fs 的**同步 transport**：`FsHost` 的 capd 实现，Node 的 fs binding 直接打在这里。
 *
 * 本文件只负责"怎么等"：一次 `transport.sync(op, params, body)`（SAB 同步 lane）、单次
 * body 上限与分片、fd 表的虚拟号 ↔ capd 真实 fd 映射、op → 请求编码 / 响应 → Node 对象。
 * "一个 fs op 是什么意思"（错误形状、`stat`/`statv`/`readv` 载荷、预取句柄）在
 * `semantics.ts`；路径解析在 `path-resolve.ts`（同步 lane 的 cwd/`/proc/self`/树别名改写由
 * 组合层的 `createCwdFsHost`/`mapFsPaths`/`createOverlayFsHost` 在进入本宿主之前完成）。
 */

import type { FsHost } from "../fs-host.ts";
import { attachFdTable, FdTable, type FdEntry } from "./fd-table.ts";
import {
  PATH_KEY_LIMIT,
  capabilityFailure,
  capabilityStats,
  decodeReadvBody,
  fsFailure,
  isCapabilityTimeout,
  isDirectoryMode,
  numberOf,
  recordLatency,
  textEncoder,
  textOf,
  toDirents,
  toStatFs,
  toStats,
  type CapabilitySyncTransport,
  type PrefetchedFile,
  type RawStats,
} from "./semantics.ts";

/** 传输没有声明上限时按 1 MiB 分片：最坏情况也只多几次往返。 */
const DEFAULT_SYNC_BODY_LIMIT = 1024 * 1024;

/**
 * 从请求参数里取"这次打的是哪个路径"（诊断用；fd 类请求没有路径，用 fd 代替）。
 *
 * 只看字符串字段：不 JSON 化整个参数（那会把热路径变成字符串拼接）。
 */
function capabilityPathOf(params: Record<string, unknown> | undefined): string {
  if (params === undefined) return "";
  for (const key of ["path", "from", "existing", "prefix"] as const) {
    const value = params[key];
    if (typeof value === "string") return value;
  }
  const fd = params.fd;
  return typeof fd === "number" ? `#${String(fd)}` : "";
}

/** 记一次往返的分布（端点 + 路径）。 */
function countCapabilityCall(method: string, params: Record<string, unknown> | undefined): void {
  const stats = capabilityStats;
  stats.byMethod[method] = (stats.byMethod[method] ?? 0) + 1;
  const path = capabilityPathOf(params);
  const key = path === "" ? method : `${method} ${path}`;
  const previous = stats.byPath.get(key);
  if (previous !== undefined) {
    stats.byPath.set(key, previous + 1);
    return;
  }
  if (stats.byPath.size >= PATH_KEY_LIMIT) {
    stats.pathKeysTruncated = true;
    return;
  }
  stats.byPath.set(key, 1);
}

export function createCapdFsHost(transport: CapabilitySyncTransport, table?: FdTable): FsHost {
  const sync = (method: string, params: Record<string, unknown>, body?: Uint8Array) => {
    // 计数放最外层：async fetch 路径不计（它不属于同步 lane 的往返成本）。
    const started = performance.now();
    capabilityStats.syncCalls += 1;
    countCapabilityCall(method, params);
    try {
      return transport.sync(method, params, body);
    } catch (error) {
      if (isCapabilityTimeout(error)) capabilityStats.syncTimeouts += 1;
      throw error;
    } finally {
      capabilityStats.syncMs += recordLatency(capabilityStats.syncLatency, started);
    }
  };

  // 单次同步调用的 body 上限：请求（write）和响应（read）共用同一块共享内存。
  const syncBodyLimit = Math.max(
    4096,
    Math.min(transport.syncBodyLimit ?? DEFAULT_SYNC_BODY_LIMIT, 8 * 1024 * 1024),
  );

  // fd 真相：capd 只发它自己的小整数 fd（1/2/3…），直接暴露给 Node 会和 stdio 的
  // 0/1/2 撞车（写文件的内容会漏进 stdout）。这里把每个 capd fd 登记进运行时的单张
  // `FdTable`，返回带属主 tag 的虚拟号；所有 fd 操作先反查真实 fd 再发给 capd。
  //
  // 异步 lane 的预取 fd 也是这张表里的表项（kind "prefetch"）：同步的
  // fstatSync/readSync/closeSync 必须能解析同一个号 —— 这就是"同步/异步混用 fd"的修复点。
  let fdTable = table ?? new FdTable();
  const fdEntryOf = (fd: number, syscall: string): FdEntry => {
    const entry = fdTable.get(fd);
    if (entry === undefined || (entry.kind !== "capd" && entry.kind !== "prefetch")) {
      throw capabilityFailure("EBADF", syscall, String(fd));
    }
    return entry;
  };
  const prefetchStateOf = (entry: FdEntry): PrefetchedFile | undefined =>
    entry.kind === "prefetch" ? (entry.handle as PrefetchedFile) : undefined;
  /** 需要真实 capd fd 的同步操作：预取 fd 先物化（同步 `/fd-open`）。 */
  const materializeSync = (entry: FdEntry): number => {
    if (entry.kind === "capd") return entry.handle as number;
    const state = entry.handle as PrefetchedFile;
    if (state.realFd === undefined) {
      state.realFd = numberOf(
        sync("fd-open", { path: state.path, flags: state.flags, mode: state.mode }).value,
        "fd",
      );
    }
    return state.realFd;
  };
  const realFdOf = (fd: number, syscall: string): number => materializeSync(fdEntryOf(fd, syscall));

  const host: FsHost = {
    open(path, flags, mode) {
      const real = numberOf(sync("fd-open", { path, flags, mode }).value, "fd");
      return fdTable.alloc("capd", real);
    },
    close(fd) {
      const entry = fdEntryOf(fd, "close");
      const state = prefetchStateOf(entry);
      const real = state === undefined ? (entry.handle as number) : state.realFd;
      if (real !== undefined) sync("fd-close", { fd: real });
      fdTable.close(fd);
    },
    read(fd, buffer, offset, length, position) {
      const entry = fdEntryOf(fd, "read");
      const state = prefetchStateOf(entry);
      // 未物化的预取 fd 直接读预取内容（与异步 lane 同一份字节、同一个位置）。
      if (state !== undefined && state.realFd === undefined) {
        const start = position === null ? state.position : position;
        const end = Math.min(state.content.byteLength, start + length);
        const count = Math.max(0, end - start);
        if (count > 0) buffer.set(state.content.subarray(start, end), offset);
        if (position === null) state.position = start + count;
        return count;
      }
      // 单次读不超过共享内存：返回的 body 也放在同一块 lane 里，读多了同样整条失败。
      // 短读是合法语义，Node 的调用方会继续读。
      const want = Math.min(length, syncBodyLimit);
      const result = sync("fd-read", {
        fd: materializeSync(entry),
        length: want,
        position: position ?? -1,
      });
      const bytes = result.body;
      const count = Math.min(bytes.length, want);
      buffer.set(bytes.subarray(0, count), offset);
      return count;
    },
    write(fd, buffer, offset, length, position) {
      const entry = fdEntryOf(fd, "write");
      const state = prefetchStateOf(entry);
      if (state !== undefined) throw capabilityFailure("EBADF", "write", state.path);
      // 大 write 必须分片：同步 lane 的请求体有固定上限（见 `syncBodyLimit`），
      // 一次性把 2.7 MB 的 tarball 塞进 1 MiB 的共享内存会整条失败
      // （pnpm: `ERR_DSH_CAP_SYNC_TOO_LARGE` → tarball 进不了 store）。
      const limit = syncBodyLimit;
      const real = entry.handle as number;
      let written = 0;
      while (written < length) {
        const chunk = Math.min(limit, length - written);
        const body = buffer.slice(offset + written, offset + written + chunk);
        const at =
          position === undefined || position === null || position < 0 ? -1 : position + written;
        const result = sync("fd-write", { fd: real, position: at }, body);
        const count = numberOf(result.value, "bytesWritten");
        if (count <= 0) break;
        written += Math.min(count, chunk);
      }
      return written;
    },
    fstat(fd) {
      const entry = fdEntryOf(fd, "fstat");
      const state = prefetchStateOf(entry);
      // 物化过的预取 fd 报真实 fstat；未物化时报预取时刻的 stats（与 read 一致）。
      if (state !== undefined && state.realFd === undefined) return state.stats;
      return toStats(sync("fd-fstat", { fd: materializeSync(entry) }).value as RawStats);
    },
    stat(path, follow) {
      return toStats(sync(follow ? "stat" : "lstat", { path }).value as RawStats);
    },
    /**
     * 批量 stat（capd `/statv`）：一次往返问 N 个路径。
     *
     * 单项失败只落到该项的 `error`（capd 的契约），所以调用方可以照旧"按顺序取第一个
     * 命中"。整单失败（协议错误、响应被同步 lane 的共享缓冲截断）直接抛，调用方退回
     * 逐条 `stat` —— 语义不变，只是多几次往返。
     */
    statv(paths, follow) {
      if (paths.length === 0) return [];
      const result = sync("statv", {}, textEncoder.encode(JSON.stringify({ paths, follow })));
      const items = (result.value as { items?: unknown } | null | undefined)?.items;
      if (!Array.isArray(items) || items.length !== paths.length) {
        throw Object.assign(new Error("capd statv response is missing its items array"), {
          code: "EIO",
        });
      }
      return items.map((entry) => {
        const item = entry as { stat?: unknown; error?: unknown } | null | undefined;
        const error = item?.error;
        if (typeof error === "string" && error !== "") return { code: error };
        // stat=null 且 error=null 是 capd 不该产出的形状：当作 EIO，别伪造成"成功"。
        if (item?.stat === null || typeof item?.stat !== "object") return { code: "EIO" };
        return { stats: toStats(item.stat as RawStats) };
      });
    },
    /**
     * 批量读整文件（capd `/readv`）：响应是紧凑二进制 v1（见 `decodeReadvBody`）。
     *
     * 只用于**已知小文件**：整批内容要放进同步 lane 的共享缓冲，超了当场抛
     * `ERR_DSH_CAP_SYNC_TOO_LARGE`，调用方退回 `open`/`read` 分片。
     */
    readv(paths) {
      if (paths.length === 0) return [];
      const result = sync("readv", {}, textEncoder.encode(JSON.stringify({ paths })));
      return decodeReadvBody(paths, result.body).map((item) =>
        item.content === undefined ? { code: item.code ?? "EIO" } : { content: item.content },
      );
    },
    fchmod(fd, mode) {
      sync("fd-chmod", { fd: realFdOf(fd, "fchmod"), mode });
    },
    fchown(fd, uid, gid) {
      sync("fd-chown", { fd: realFdOf(fd, "fchown"), uid, gid });
    },
    ftruncate(fd, length) {
      sync("fd-truncate", { fd: realFdOf(fd, "ftruncate"), length });
    },
    fsync(fd) {
      sync("fd-sync", { fd: realFdOf(fd, "fsync") });
    },
    fdatasync(fd) {
      sync("fd-datasync", { fd: realFdOf(fd, "fdatasync") });
    },
    flock(fd, op) {
      const entry = fdEntryOf(fd, "flock");
      if (prefetchStateOf(entry) !== undefined) {
        // 预取 fd 是只读快照，没有真实文件句柄可锁。
        throw capabilityFailure("EBADF", "flock", (entry.handle as PrefetchedFile).path);
      }
      sync("fd-flock", { fd: entry.handle as number, op });
    },
    mkdir(path, mode, recursive) {
      sync("mkdir", { path, mode, recursive: recursive === true ? 1 : 0 });
    },
    /**
     * capd 没有 `/rmdir`：`/rm` 只有 remove_file（目录 EISDIR）与 remove_dir_all（连非空目录
     * 整棵删）两条分支，都不是 `fs.rmdir` 的语义。所以在这层组合：lstat 判"目录且非软链"、
     * readdir 判空（非空 ENOTEMPTY，不能静默递归删）、最后 `/rm recursive` 删已确认的空目录。
     * 每次 3 次同步往返；TOCTOU 窗口内新塞入的文件会被 remove_dir_all 一起删掉。
     */
    rmdir(path) {
      const stats = toStats(sync("lstat", { path }).value as RawStats);
      if (!isDirectoryMode(stats.mode)) {
        throw fsFailure("ENOTDIR", "rmdir", path, "not a directory");
      }
      const entries = toDirents(sync("readdir", { path }).value);
      if (entries.length > 0) throw fsFailure("ENOTEMPTY", "rmdir", path, "directory not empty");
      sync("rm", { path, recursive: 1, force: 0 });
    },
    unlink(path) {
      // 显式 recursive=0 → capd 走 remove_file（unlink 语义：文件/软链本身，目录 EISDIR）；
      // force=0：ENOENT 要如实抛给 Node（force 是 fs.rm 的选项，不属于 unlink）。
      sync("rm", { path, recursive: 0, force: 0 });
    },
    rename(from, to) {
      sync("rename", { from, to });
    },
    readdir(path) {
      return toDirents(sync("readdir", { path }).value);
    },
    realpath(path) {
      return textOf(sync("realpath", { path }).value, "path");
    },
    readlink(path) {
      return textOf(sync("readlink", { path }).value, "target");
    },
    symlink(target, path) {
      sync("symlink", { path, target });
    },
    link(existing, next) {
      sync("link", { existing, next });
    },
    chmod(path, mode) {
      sync("chmod", { path, mode });
    },
    chown(path, uid, gid) {
      sync("chown", { path, uid, gid });
    },
    utimes(path, atime, mtime) {
      sync("utimes", { path, atime, mtime });
    },
    futimes(fd, atime, mtime) {
      sync("fd-futimes", { fd: realFdOf(fd, "futimes"), atime, mtime });
    },
    access(path, mode) {
      sync("access", { path, mode });
    },
    truncate(path, length) {
      sync("truncate", { path, length });
    },
    copyFile(from, to, mode) {
      sync("copy-file", { from, to, mode });
    },
    mkdtemp(prefix) {
      return textOf(sync("mkdtemp", { prefix }).value, "path");
    },
    statfs(path) {
      // 完整 8 元组（Node 的 StatFs）：type/bsize/frsize/blocks/bfree/bavail/files/ffree。
      return toStatFs(sync("statfs", { path }).value as RawStats);
    },
  };
  // 组合器（overlay/stdio/异步宿主）靠这个访问器把同一张表共享给所有 backing；
  // 不共享时就是本宿主私有的一张表（单测/探针路径）。
  attachFdTable(host, {
    get: () => fdTable,
    set: (next) => {
      fdTable = next;
    },
  });
  return host;
}
