/**
 * capd fs 的**异步 transport**：`fs.promises` 的真异步 lane（Broker → VM Worker → AF_VSOCK → capd）。
 *
 * 本文件只负责"怎么等"：批量合批的时机、预取流水线、并发闸门、fd → backing 路由、异步
 * close/物化。语义（错误形状、载荷解码、预取句柄）在 `semantics.ts`，路径解析在
 * `path-resolve.ts`。
 */

import type { FsDirent, FsHost, FsStats } from "../fs-host.ts";
import { attachFdTable, FdTable, fdTableOf, type FdEntry } from "./fd-table.ts";
import {
  createPathResolver,
  type AsyncFsLocalRoute,
  type PathResolverOptions,
} from "./path-resolve.ts";
import {
  asCapabilityError,
  capabilityFailure,
  capabilityStats,
  decodeReadvBody,
  errorFromResponse,
  errorTextOf,
  fsFailure,
  isCapabilityTimeout,
  isDirectoryMode,
  isRegularMode,
  numberOf,
  recordLatency,
  textOf,
  toDirents,
  toStatFs,
  toStats,
  type CapabilitySyncTransport,
  type PrefetchedFile,
  type RawStats,
  type ReadvItem,
} from "./semantics.ts";

// 异步 FsHost：fs.promises 的真异步 lane（Broker → VM Worker → AF_VSOCK → capd）。
// 同一 tick 的 stat 族合批 `/statv`；只读 open 用 `/readv` 预取（open/fstat/read/close 全在
// 内存完成），目录、非常规文件、超 8 MiB 或单条失败的条目回退真实 `/fd-open`；其余逐条走异步
// lane，并发上限 16。预取把"open 之后外部改写"的观察窗口放大到一次批量往返（Node 也不承诺
// open 后的 read 一定看到打开时刻的内容）；预取 fd 用独立区间 {@link PREFETCH_FD_BASE}，
// 需要真实 fd 的操作（fchmod 等）先物化成真正的 `/fd-open`，不会凭空成功。

/** `fs.promises` 实际会走到的宿主方法（全部返回真 Promise）。 */
export interface AsyncFsHost {
  open(path: string, flags: number, mode: number): Promise<number>;
  close(fd: number): Promise<void>;
  read(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<number>;
  write(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<number>;
  fstat(fd: number): Promise<FsStats>;
  stat(path: string, follow: boolean): Promise<FsStats>;
  fchmod(fd: number, mode: number): Promise<void>;
  fchown(fd: number, uid: number, gid: number): Promise<void>;
  ftruncate(fd: number, length: number): Promise<void>;
  fsync(fd: number): Promise<void>;
  fdatasync(fd: number): Promise<void>;
  mkdir(path: string, mode: number, recursive?: boolean): Promise<void>;
  rmdir(path: string): Promise<void>;
  unlink(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  readdir(path: string): Promise<FsDirent[]>;
  realpath(path: string): Promise<string>;
  readlink(path: string): Promise<string>;
  symlink(target: string, path: string, type?: string): Promise<void>;
  link(existing: string, next: string): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  chown(path: string, uid: number, gid: number): Promise<void>;
  utimes(path: string, atime: number, mtime: number): Promise<void>;
  futimes(fd: number, atime: number, mtime: number): Promise<void>;
  access(path: string, mode: number): Promise<void>;
  truncate(path: string, length: number): Promise<void>;
  copyFile(from: string, to: string, mode: number): Promise<void>;
  mkdtemp(prefix: string): Promise<string>;
  statfs(path: string): Promise<FsStats>;
}

export interface AsyncCapdFsHostOptions extends PathResolverOptions {
  /**
   * 运行时的单张 fd 表：异步 open 也在这张表里发号，同步 fstatSync/readSync 才能解析
   * 同一个 fd。不传时自建一张（单测/探针）。
   */
  readonly fdTable?: FdTable;
  /** 本地只读树宿主（树 fd 的读/关由它执行；必须与 `fdTable` 共用一张表）。 */
  readonly treeHost?: FsHost;
  /** `/proc` 虚拟视图宿主（异步路径上对 /proc 的 fd 操作由它执行）。 */
  readonly procHost?: FsHost;
  /** stdio 宿主（fd 0/1/2 的异步读写）。 */
  readonly stdioHost?: FsHost;
}

/** 非批量异步请求的并发上限（capd 侧连接池 4 条，16 足够填满且不打爆队列）。 */
const ASYNC_CONCURRENCY = 16;
/** 一次 `/statv` 最多带多少个路径（与 capd 的 JSON 解析成本折中；1000 文件拆 2 次）。 */
const MAX_STATV_BATCH_PATHS = 512;
/** 一次 `/readv` 最多带多少个路径（capd 硬上限 1024，这里留余量）。 */
const MAX_READV_BATCH_PATHS = 512;
/**
 * 一次 `/readv` 的 payload 预算：capd 的硬上限是 8 MiB（单文件与整单各一档），
 * 这里留 1 MiB 余量给"stat 之后文件又变大"的竞态。
 */
const MAX_READV_BATCH_BYTES = 7 * 1024 * 1024;

/** 简单信号量：非批量异步请求的并发上限。 */
class AsyncGate {
  #active = 0;
  readonly #waiting: Array<() => void> = [];
  readonly #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#active >= this.#limit) {
      await new Promise<void>((resolve) => {
        this.#waiting.push(resolve);
      });
    }
    this.#active += 1;
    try {
      return await task();
    } finally {
      this.#active -= 1;
      const next = this.#waiting.shift();
      if (next !== undefined) next();
    }
  }
}

interface PendingStat {
  readonly path: string;
  readonly follow: boolean;
  readonly resolve: (stats: FsStats) => void;
  readonly reject: (error: Error) => void;
}

interface PendingOpen {
  readonly path: string;
  readonly flags: number;
  readonly mode: number;
  readonly resolve: (fd: number) => void;
  readonly reject: (error: Error) => void;
}

interface RawStatvItem {
  readonly stat?: RawStats;
  readonly error?: string;
}

export function createAsyncCapdFsHost(
  transport: CapabilitySyncTransport,
  options: AsyncCapdFsHostOptions = {},
): AsyncFsHost {
  if (typeof transport.request !== "function") {
    throw Object.assign(
      new Error(
        "async fs requires the capability async channel (transport.request); the current backend only has a sync lane",
      ),
      { code: "ENOTSUP" },
    );
  }
  const fetchTransport = transport.request.bind(transport);
  const gate = new AsyncGate(ASYNC_CONCURRENCY);
  const encoder = new TextEncoder();
  // 异步 lane 与同步 lane 共用同一张 fd 表：异步 open 发的号，同步 fstatSync/readSync
  // 必须能解析（反之亦然）。预取句柄也是表项（kind "prefetch"）。
  let fdTable =
    options.fdTable ??
    (options.treeHost ? fdTableOf(options.treeHost) : undefined) ??
    new FdTable();
  const prefetchedStateOf = (fd: number): PrefetchedFile | undefined => {
    const entry = fdTable.get(fd);
    return entry !== undefined && entry.kind === "prefetch"
      ? (entry.handle as PrefetchedFile)
      : undefined;
  };
  /** 同一 tick 内积累的 stat 族请求；microtask 里合成一次 `/statv`。 */
  let pendingStats: PendingStat[] = [];
  /** 同一 tick 内积累的只读 open；microtask 里合成一次 `/statv` + `/readv` 预取。 */
  let pendingOpens: PendingOpen[] = [];
  let flushScheduled = false;
  let flushBroken = false;

  /** 一条异步单请求：计数、计时、错误规范化。 */
  const request = async (
    method: string,
    params: Record<string, unknown>,
    detail: { readonly body?: Uint8Array; readonly syscall?: string; readonly path?: string } = {},
  ): Promise<Response> => {
    capabilityStats.asyncCalls += 1;
    capabilityStats.asyncPending += 1;
    capabilityStats.asyncByMethod[method] = (capabilityStats.asyncByMethod[method] ?? 0) + 1;
    const startedAt = performance.now();
    try {
      const response = await fetchTransport(method, params, detail.body);
      if (!response.ok)
        throw await errorFromResponse(response, detail.syscall ?? method, detail.path ?? "");
      return response;
    } catch (error) {
      if (isCapabilityTimeout(error)) capabilityStats.asyncTimeouts += 1;
      throw error;
    } finally {
      capabilityStats.asyncPending -= 1;
      capabilityStats.asyncMs += recordLatency(capabilityStats.asyncLatency, startedAt);
    }
  };

  // 批量 /statv

  const chunked = <T>(items: readonly T[], size: number): T[][] => {
    const chunks: T[][] = [];
    for (let index = 0; index < items.length; index += size)
      chunks.push(items.slice(index, index + size));
    return chunks;
  };

  /**
   * 一次（或分块多次）`POST /statv`；顺序与 `paths` 一致。
   *
   * 单条失败只体现在返回项的 `error` 上（capd 的契约）；整批网络失败则全部项按
   * EIO 处理 —— 调用方会把它变成对应条目的拒绝。
   */
  const fetchStatv = async (paths: readonly string[], follow: boolean): Promise<RawStatvItem[]> => {
    const out: RawStatvItem[] = [];
    for (const chunk of chunked(paths, MAX_STATV_BATCH_PATHS)) {
      if (chunk.length === 0) continue;
      capabilityStats.batchStatRequests += 1;
      capabilityStats.batchStatPaths += chunk.length;
      capabilityStats.batchCalls += 1;
      capabilityStats.batchPending += 1;
      const startedAt = performance.now();
      try {
        const response = await fetchTransport(
          "statv",
          {},
          encoder.encode(JSON.stringify({ paths: chunk, follow })),
        );
        if (!response.ok) {
          throw await errorFromResponse(response, follow ? "stat" : "lstat", "");
        }
        const value = (await response.json()) as { items?: unknown };
        const items = Array.isArray(value.items)
          ? (value.items as Array<{ stat?: unknown; error?: unknown }>)
          : [];
        chunk.forEach((_path, index) => {
          const item = items[index];
          if (item === undefined) {
            out.push({ error: "EIO" });
            return;
          }
          const error = item.error;
          if (typeof error === "string" && error !== "") {
            out.push({ error });
            return;
          }
          if (item.stat === null || typeof item.stat !== "object") {
            // stat=null 且 error=null 是 capd 不该产出的形状：当作 EIO，别伪造成"成功"。
            out.push({ error: "EIO" });
            return;
          }
          out.push({ stat: item.stat as RawStats });
        });
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const fallback = typeof code === "string" ? code : "EIO";
        for (let index = 0; index < chunk.length; index += 1) out.push({ error: fallback });
      } finally {
        capabilityStats.batchPending -= 1;
        capabilityStats.batchMs += recordLatency(capabilityStats.batchLatency, startedAt);
      }
    }
    return out;
  };

  // 批量 /readv（只读 open 预取）

  /**
   * 一个分块（总大小已控制在 8 MiB 内）的 `POST /readv`，返回与 `paths` 等长的结果。
   *
   * 响应是紧凑二进制 v1（见 `decodeReadvBody`）。
   */
  const fetchReadvChunk = async (paths: readonly string[]): Promise<ReadvItem[]> => {
    capabilityStats.batchReadRequests += 1;
    capabilityStats.batchReadPaths += paths.length;
    capabilityStats.batchCalls += 1;
    capabilityStats.batchPending += 1;
    const startedAt = performance.now();
    try {
      const response = await fetchTransport("readv", {}, encoder.encode(JSON.stringify({ paths })));
      if (!response.ok) {
        const error = await errorFromResponse(response, "read", "");
        const code = (error as { code?: unknown }).code;
        const fallback = typeof code === "string" ? code : "EIO";
        return paths.map(() => ({ code: fallback }));
      }
      const body = new Uint8Array(await response.arrayBuffer());
      const results = decodeReadvBody(paths, body);
      for (const item of results) capabilityStats.batchReadBytes += item.content?.byteLength ?? 0;
      return results;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const fallback = typeof code === "string" ? code : "EIO";
      return paths.map(() => ({ code: fallback }));
    } finally {
      capabilityStats.batchPending -= 1;
      capabilityStats.batchMs += recordLatency(capabilityStats.batchLatency, startedAt);
    }
  };

  // 批量 flush

  const scheduleFlush = (): void => {
    if (flushScheduled) return;
    flushScheduled = true;
    // microtask：同一同步 tick 里产生的请求全部入队后再发；不会把单个请求拖到下一个
    // macrotask（那会白加 1–4 ms 延迟）。
    queueMicrotask(() => {
      flushScheduled = false;
      flushBatches();
    });
  };

  const flushStatv = async (): Promise<void> => {
    const batch = pendingStats;
    pendingStats = [];
    const byFollow = new Map<boolean, PendingStat[]>();
    for (const entry of batch) {
      const list = byFollow.get(entry.follow);
      if (list === undefined) byFollow.set(entry.follow, [entry]);
      else list.push(entry);
    }
    await Promise.all(
      [...byFollow.entries()].map(async ([follow, items]) => {
        const results = await fetchStatv(
          items.map((item) => item.path),
          follow,
        );
        items.forEach((item, index) => {
          const result = results[index];
          if (result?.stat !== undefined) {
            item.resolve(toStats(result.stat));
            return;
          }
          item.reject(
            asCapabilityError(
              capabilityFailure(result?.error ?? "EIO", follow ? "stat" : "lstat", item.path),
              follow ? "stat" : "lstat",
              item.path,
            ),
          );
        });
      }),
    );
  };

  /** 真实 `/fd-open`（经并发闸门）：预取回退、非只读 open、预取 fd 物化都走它。 */
  const realOpen = (path: string, flags: number, mode: number): Promise<number> =>
    gate.run(async () => {
      const response = await request("fd-open", { path, flags, mode }, { syscall: "open", path });
      const value = (await response.json()) as { fd?: unknown };
      const fd = typeof value.fd === "number" ? value.fd : Number(value.fd);
      if (!Number.isInteger(fd) || fd < 0) {
        throw capabilityFailure("EIO", "open", path, "capd fd-open response is missing a valid fd");
      }
      return fd;
    });

  /** 把预取 fd 物化成真实 capd fd（重复调用返回同一个）。 */
  const materialize = async (fd: number): Promise<number> => {
    const state = prefetchedStateOf(fd);
    if (state === undefined) {
      const entry = fdTable.get(fd);
      if (entry !== undefined && entry.kind === "capd") return entry.handle as number;
      throw capabilityFailure("EBADF", "fd", String(fd));
    }
    if (state.realFd !== undefined) return state.realFd;
    if (state.realFdPending !== undefined) return state.realFdPending;
    const pending = realOpen(state.path, state.flags, state.mode)
      .then((realFd) => {
        state.realFd = realFd;
        return realFd;
      })
      .finally(() => {
        state.realFdPending = undefined;
      });
    state.realFdPending = pending;
    return pending;
  };

  /** capd fd → 运行时可见 fd（同一条 lane 内只发一次号）。 */
  const registerCapdFd = (realFd: number): number => fdTable.alloc("capd", realFd);

  /** 按 capd 的整单字节预算把候选文件分块（多块并发发送）。 */
  const planReadvChunks = (
    candidates: ReadonlyArray<{ readonly path: string; readonly size: number }>,
  ): Array<Array<{ readonly path: string; readonly size: number }>> => {
    const chunks: Array<Array<{ readonly path: string; readonly size: number }>> = [];
    let current: Array<{ readonly path: string; readonly size: number }> = [];
    let bytes = 0;
    for (const candidate of candidates) {
      if (
        current.length >= MAX_READV_BATCH_PATHS ||
        (current.length > 0 && bytes + candidate.size > MAX_READV_BATCH_BYTES)
      ) {
        chunks.push(current);
        current = [];
        bytes = 0;
      }
      current.push(candidate);
      bytes += candidate.size;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
  };

  const flushOpens = async (): Promise<void> => {
    const batch = pendingOpens;
    pendingOpens = [];
    if (batch.length === 0) return;
    // 同一路径可能被多个 open 命中（例如并发 readFile 同一个文件）：一次预取就够了。
    const byPath = new Map<string, PendingOpen[]>();
    for (const entry of batch) {
      const list = byPath.get(entry.path);
      if (list === undefined) byPath.set(entry.path, [entry]);
      else list.push(entry);
    }
    const paths = [...byPath.keys()];
    let statItems: RawStatvItem[];
    try {
      statItems = await fetchStatv(paths, true);
    } catch (error) {
      const failure = asCapabilityError(error, "open", "");
      for (const entry of batch) entry.reject(failure);
      return;
    }

    const candidates: Array<{ path: string; size: number }> = [];
    const fallback: string[] = [];
    paths.forEach((path, index) => {
      const item = statItems[index];
      if (item?.stat === undefined) {
        // statv 已经给出真实 errno（ENOENT/EACCES…）：open 要报同一个错误，而不是回退。
        const error = asCapabilityError(
          capabilityFailure(item?.error ?? "EIO", "open", path),
          "open",
          path,
        );
        for (const entry of byPath.get(path) ?? []) entry.reject(error);
        return;
      }
      const stats = toStats(item.stat);
      // 目录 / FIFO / socket / 设备文件不预取：真实 open 的行为（例如目录的 fstat+read
      // 返回 EISDIR）不能被"内存内容"替换掉。
      if (!isRegularMode(stats.mode) || stats.size > MAX_READV_BATCH_BYTES) {
        fallback.push(path);
        return;
      }
      candidates.push({ path, size: stats.size });
    });

    // 回退真实 open：不 await（让预取命中的 open 先 resolve），错误逐条落到自己的 promise。
    for (const path of fallback) {
      for (const entry of byPath.get(path) ?? []) {
        capabilityStats.prefetchFallbacks += 1;
        void realOpen(path, entry.flags, entry.mode).then(
          (realFd) => entry.resolve(registerCapdFd(realFd)),
          (error: unknown) => {
            entry.reject(asCapabilityError(error, "open", path));
          },
        );
      }
    }

    if (candidates.length === 0) return;
    await Promise.all(
      planReadvChunks(candidates).map(async (chunk) => {
        const results = await fetchReadvChunk(chunk.map((candidate) => candidate.path));
        chunk.forEach((candidate, index) => {
          const result = results[index];
          const entries = byPath.get(candidate.path) ?? [];
          if (result?.content === undefined) {
            // `/readv` 单条失败（EFBIG/ENOBUFS/EACCES/目录竞态…）：回退成真实 open，
            // 由它给出权威结果（大文件照样能读，只是多一次往返）。
            for (const entry of entries) {
              capabilityStats.prefetchFallbacks += 1;
              void realOpen(candidate.path, entry.flags, entry.mode).then(
                (realFd) => entry.resolve(registerCapdFd(realFd)),
                (error: unknown) => {
                  entry.reject(asCapabilityError(error, "open", candidate.path));
                },
              );
            }
            return;
          }
          const statEntry = statItems[paths.indexOf(candidate.path)];
          const stats = statEntry?.stat === undefined ? undefined : toStats(statEntry.stat);
          if (stats === undefined) {
            for (const entry of entries)
              entry.reject(capabilityFailure("EIO", "open", candidate.path));
            return;
          }
          // size 用**实际读到的字节数**：statv 与 readv 之间文件可能变化，fstat 报告
          // 的内容长度必须与 read 能读到的内容一致（否则 readFile 的 size 循环会空转）。
          const prefetchedStats: FsStats = {
            ...stats,
            size: result.content.byteLength,
            blocks: Math.ceil(result.content.byteLength / 512),
          };
          for (const entry of entries) {
            const fd = fdTable.alloc("prefetch", {
              path: candidate.path,
              flags: entry.flags,
              mode: entry.mode,
              stats: prefetchedStats,
              content: result.content,
              position: 0,
            } satisfies PrefetchedFile);
            capabilityStats.prefetchedOpens += 1;
            entry.resolve(fd);
          }
        });
      }),
    );
  };

  const flushBatches = (): void => {
    const runs: Array<Promise<void>> = [];
    if (pendingStats.length > 0) runs.push(flushStatv());
    if (pendingOpens.length > 0) runs.push(flushOpens());
    if (runs.length === 0) return;
    // 每个条目都已经 settle；走到 catch 说明是批量层自身的缺陷。只报一次，别刷屏，
    // 也别让 microtask 的异常变成 unhandledrejection（那会被 DSH Worker 当成崩溃）。
    void Promise.all(runs).catch((error: unknown) => {
      if (flushBroken) return;
      flushBroken = true;
      console.error(`[fs-async] batch flush failed: ${errorTextOf(error)}`);
    });
  };

  // 本地只读树路由：与同步 lane 同一套规则（normalize → cwd → /proc/self 改写 → 树别名/
  // 挂载链祖先），流水线本身只此一份，见 `path-resolve.ts`。
  const resolver = createPathResolver(options);
  const resolvePath = resolver.resolve;
  const localOf = resolver.localOf;

  const requireProcHost = (syscall: string): FsHost => {
    const host = options.procHost;
    if (host === undefined) {
      throw capabilityFailure("ENOENT", syscall, "/proc", "runtime has no /proc virtual view");
    }
    return host;
  };

  /** 本地宿主调用包成 Promise（同步抛错 → 拒绝；绝不让它冒出同步异常）。 */
  const localRun = <T>(run: () => T): Promise<T> => {
    capabilityStats.asyncLocalCalls += 1;
    try {
      return Promise.resolve(run());
    } catch (error) {
      return Promise.reject(error);
    }
  };

  /**
   * 异步 stat：命中本地树就地回答，否则进同一 tick 的 `/statv` 批次。
   *
   * 单独提出来（而不是匿在返回对象里）是因为 `rmdir` 的组合语义要用它。
   */
  const statAsync = (path: string, follow: boolean): Promise<FsStats> => {
    const target = resolvePath(path);
    if (target.kind === "proc") {
      return localRun(() => requireProcHost("stat").stat(target.path, follow));
    }
    const local = localOf(target.path);
    if (local !== null) return localRun(() => local.host.stat(local.path, follow));
    return new Promise<FsStats>((resolve, reject) => {
      pendingStats.push({ path: target.path, follow, resolve, reject });
      scheduleFlush();
    });
  };

  const readdirAsync = (path: string): Promise<FsDirent[]> => {
    const target = resolvePath(path);
    if (target.kind === "proc") {
      return localRun(() => requireProcHost("readdir").readdir(target.path));
    }
    const local = localOf(target.path);
    if (local !== null) return localRun(() => local.host.readdir(local.path));
    return gate.run(async () =>
      toDirents(
        (await (
          await request("readdir", { path: target.path }, { syscall: "readdir", path: target.path })
        ).json()) as unknown,
      ),
    );
  };

  // fd 读取：预取 / 本地树 / 真实 fd

  const readPrefetched = async (
    state: PrefetchedFile,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<number> => {
    const start = position === null ? state.position : position;
    if (state.realFd === undefined) {
      const end = Math.min(state.content.byteLength, start + length);
      const count = Math.max(0, end - start);
      if (count > 0) buffer.set(state.content.subarray(start, end), offset);
      if (position === null) state.position = start + count;
      return count;
    }
    const response = await gate.run(() =>
      request(
        "fd-read",
        { fd: state.realFd as number, length, position: start },
        { syscall: "read", path: state.path },
      ),
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    const count = Math.min(bytes.byteLength, length);
    if (count > 0) buffer.set(bytes.subarray(0, count), offset);
    if (position === null) state.position = start + count;
    return count;
  };

  /** fd → 对应的同步宿主（树/proc/stdio 的内存 backing）；capd/prefetch 返回 null。 */
  const hostOfEntry = (entry: FdEntry): FsHost | null => {
    if (entry.kind === "tree") return options.treeHost ?? null;
    if (entry.kind === "proc") return options.procHost ?? null;
    if (entry.kind === "stdio") return options.stdioHost ?? null;
    return null;
  };
  const hostOfEntryByFd = (fd: number): FsHost | null => {
    const entry = fdTable.get(fd);
    if (entry === undefined) return null;
    if (entry.kind === "tree" || entry.kind === "proc") {
      return options[entry.kind === "tree" ? "treeHost" : "procHost"] ?? localHosts.get(fd) ?? null;
    }
    return hostOfEntry(entry);
  };
  /** 仅用于路由缓存：本地宿主打开过的 fd（fd 号本身仍来自共享表）。 */
  const localHosts = new Map<number, FsHost>();
  const isStdioFd = (fd: number): boolean => fd === 0 || fd === 1 || fd === 2;

  /** fd 对应的 capd 真实 fd（prefetch 会物化）；内存 backing 返回 null。 */
  const capdFdOf = async (fd: number, syscall: string): Promise<number | null> => {
    const entry = fdTable.get(fd);
    if (entry === undefined) throw capabilityFailure("EBADF", syscall, String(fd));
    if (entry.kind === "capd") return entry.handle as number;
    if (entry.kind === "prefetch") return materialize(fd);
    return null;
  };

  const readFd = async (
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<number> => {
    const local = localHosts.get(fd);
    if (local !== undefined)
      return localRun(() => local.read(fd, buffer, offset, length, position));
    const entry = fdTable.get(fd);
    if (entry === undefined) throw capabilityFailure("EBADF", "read", String(fd));
    if (entry.kind === "prefetch") {
      return readPrefetched(entry.handle as PrefetchedFile, buffer, offset, length, position);
    }
    const host = hostOfEntryByFd(fd);
    if (host !== null) return localRun(() => host.read(fd, buffer, offset, length, position));
    const response = await gate.run(() =>
      request(
        "fd-read",
        { fd: entry.handle as number, length, position: position ?? -1 },
        { syscall: "read", path: "" },
      ),
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    const count = Math.min(bytes.byteLength, length);
    if (count > 0) buffer.set(bytes.subarray(0, count), offset);
    return count;
  };

  // 返回对象

  const asyncHost: AsyncFsHost = {
    open(path, flags, mode) {
      const target = resolvePath(path);
      path = target.path;
      if (target.kind === "proc") {
        return localRun(() => requireProcHost("open").open(path, flags, mode));
      }
      const local = localOf(path);
      if (local !== null) {
        // 本地只读树：直接让树宿主发号（与同步 lane 共用同一张 FdTable）。
        // 顺序读位置在表项上，所以之后同步/异步 read 都能接着读。
        capabilityStats.asyncLocalCalls += 1;
        return localRun(() => {
          const fd = local.host.open(local.path, flags, mode);
          localHosts.set(fd, local.host);
          return fd;
        });
      }
      if (flags === 0) {
        // 只读打开进批处理：同一 tick 的 N 个 readFile 用一次 /statv + 至多几次 /readv
        // 应答，而不是 N×(open+fstat+read+close) 次往返。
        capabilityStats.readOnlyOpens += 1;
        return new Promise<number>((resolve, reject) => {
          pendingOpens.push({ path, flags, mode, resolve, reject });
          scheduleFlush();
        });
      }
      return realOpen(path, flags, mode).then(registerCapdFd);
    },
    async close(fd) {
      if (isStdioFd(fd)) return; // stdio 由 runtime 管理
      const local = localHosts.get(fd);
      if (local !== undefined) {
        localHosts.delete(fd);
        // 顺序是硬性的：本地宿主的 close 要从同一张 FdTable 里查这条 fd（`kind` 校验），
        // 先 `fdTable.close(fd)` 会让它看到"查不到"而抛 EBADF（真实调用方读到的是
        // "EBADF: close '<fd>'"）。清理仍要放在 finally 里，异常时也别把表项留在那儿。
        try {
          await localRun(() => local.close(fd));
        } finally {
          fdTable.close(fd);
        }
        return;
      }
      const entry = fdTable.get(fd);
      if (entry === undefined) throw capabilityFailure("EBADF", "close", String(fd));
      if (entry.kind === "prefetch") {
        const state = entry.handle as PrefetchedFile;
        fdTable.close(fd);
        const realFd = state.realFd;
        if (realFd !== undefined) {
          await gate.run(async () => {
            await request("fd-close", { fd: realFd }, { syscall: "close", path: state.path });
          });
        }
        return;
      }
      const host = hostOfEntryByFd(fd);
      if (host !== null) {
        await localRun(() => host.close(fd));
        localHosts.delete(fd);
        return;
      }
      await gate.run(async () => {
        await request("fd-close", { fd: entry.handle as number }, { syscall: "close", path: "" });
      });
      fdTable.close(fd);
    },
    read(fd, buffer, offset, length, position) {
      if (isStdioFd(fd)) {
        const host = options.stdioHost;
        if (host === undefined) throw capabilityFailure("EBADF", "read", String(fd));
        return localRun(() => host.read(fd, buffer, offset, length, position));
      }
      return readFd(fd, buffer, offset, length, position);
    },
    async write(fd, buffer, offset, length, position) {
      if (isStdioFd(fd)) {
        const stdio = options.stdioHost;
        if (stdio === undefined) throw capabilityFailure("EBADF", "write", String(fd));
        return localRun(() => stdio.write(fd, buffer, offset, length, position));
      }
      const local = localHosts.get(fd);
      if (local !== undefined)
        return localRun(() => local.write(fd, buffer, offset, length, position));
      const entry = fdTable.get(fd);
      if (entry === undefined) throw capabilityFailure("EBADF", "write", String(fd));
      if (entry.kind === "prefetch") {
        // 只读 fd 上的 write：Node 真实语义是 EBADF，不物化、不伪造。
        throw capabilityFailure("EBADF", "write", (entry.handle as PrefetchedFile).path);
      }
      const host = hostOfEntryByFd(fd);
      if (host !== null) return localRun(() => host.write(fd, buffer, offset, length, position));
      return gate.run(async () => {
        const response = await request(
          "fd-write",
          { fd: entry.handle as number, position: position ?? -1 },
          { body: buffer.subarray(offset, offset + length), syscall: "write", path: "" },
        );
        return numberOf((await response.json()) as Record<string, unknown>, "bytesWritten");
      });
    },
    async fstat(fd) {
      if (isStdioFd(fd)) {
        const stdio = options.stdioHost;
        if (stdio === undefined) throw capabilityFailure("EBADF", "fstat", String(fd));
        return localRun(() => stdio.fstat(fd));
      }
      const local = localHosts.get(fd);
      if (local !== undefined) return localRun(() => local.fstat(fd));
      const entry = fdTable.get(fd);
      if (entry === undefined) throw capabilityFailure("EBADF", "fstat", String(fd));
      if (entry.kind === "prefetch") {
        const state = entry.handle as PrefetchedFile;
        // 物化过的预取 fd 必须报真实 fstat（文件在 statv/readv 之间可能变大）；
        // 未物化时用预取时的 stats —— 两者与 read 能看到的内容保持一致。
        if (state.realFd === undefined) return state.stats;
        const response = await gate.run(() =>
          request(
            "fd-fstat",
            { fd: state.realFd as number },
            { syscall: "fstat", path: state.path },
          ),
        );
        return toStats((await response.json()) as RawStats);
      }
      const host = hostOfEntryByFd(fd);
      if (host !== null) return localRun(() => host.fstat(fd));
      const response = await gate.run(() =>
        request("fd-fstat", { fd: entry.handle as number }, { syscall: "fstat", path: "" }),
      );
      return toStats((await response.json()) as RawStats);
    },
    stat: statAsync,
    async fchmod(fd, mode) {
      const host = hostOfEntryByFd(fd);
      if (host !== null) return localRun(() => host.fchmod(fd, mode));
      const realFd = await capdFdOf(fd, "fchmod");
      await gate.run(async () => {
        await request("fd-chmod", { fd: realFd, mode }, { syscall: "fchmod", path: "" });
      });
    },
    async fchown(fd, uid, gid) {
      const host = hostOfEntryByFd(fd);
      if (host !== null) return localRun(() => host.fchown(fd, uid, gid));
      const realFd = await capdFdOf(fd, "fchown");
      await gate.run(async () => {
        await request("fd-chown", { fd: realFd, uid, gid }, { syscall: "fchown", path: "" });
      });
    },
    async ftruncate(fd, length) {
      const host = hostOfEntryByFd(fd);
      if (host !== null) return localRun(() => host.ftruncate(fd, length));
      const realFd = await capdFdOf(fd, "ftruncate");
      await gate.run(async () => {
        await request("fd-truncate", { fd: realFd, length }, { syscall: "ftruncate", path: "" });
      });
    },
    async fsync(fd) {
      if (isStdioFd(fd)) return;
      const entry = fdTable.get(fd);
      if (entry === undefined) throw capabilityFailure("EBADF", "fsync", String(fd));
      if (entry.kind === "prefetch") {
        const state = entry.handle as PrefetchedFile;
        if (state.realFd === undefined) return;
        await gate.run(async () => {
          await request(
            "fd-sync",
            { fd: state.realFd as number },
            { syscall: "fsync", path: state.path },
          );
        });
        return;
      }
      const host = hostOfEntryByFd(fd);
      if (host !== null) return localRun(() => host.fsync(fd));
      await gate.run(async () => {
        await request("fd-sync", { fd: entry.handle as number }, { syscall: "fsync", path: "" });
      });
    },
    async fdatasync(fd) {
      if (isStdioFd(fd)) return;
      const entry = fdTable.get(fd);
      if (entry === undefined) throw capabilityFailure("EBADF", "fdatasync", String(fd));
      if (entry.kind === "prefetch") {
        const state = entry.handle as PrefetchedFile;
        if (state.realFd === undefined) return;
        await gate.run(async () => {
          await request(
            "fd-datasync",
            { fd: state.realFd as number },
            { syscall: "fdatasync", path: state.path },
          );
        });
        return;
      }
      const host = hostOfEntryByFd(fd);
      if (host !== null) return localRun(() => host.fdatasync(fd));
      await gate.run(async () => {
        await request(
          "fd-datasync",
          { fd: entry.handle as number },
          { syscall: "fdatasync", path: "" },
        );
      });
    },
    mkdir(path, mode, recursive) {
      const routed = resolvePath(path);
      path = routed.path;
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.mkdir(local.path, mode, recursive));
      return gate.run(async () => {
        await request(
          "mkdir",
          { path, mode, recursive: recursive === true ? 1 : 0 },
          { syscall: "mkdir", path },
        );
      });
    },
    async rmdir(path) {
      const routed = resolvePath(path);
      path = routed.path;
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.rmdir(local.path));
      // 与同步宿主同一套组合语义（capd 没有 /rmdir）：lstat 判目录 → readdir 判空 →
      // /rm 删空目录；软链必须 ENOTDIR，非空必须 ENOTEMPTY。
      const stats = await statAsync(path, true);
      if (!isDirectoryMode(stats.mode))
        throw fsFailure("ENOTDIR", "rmdir", path, "not a directory");
      const entries = await readdirAsync(path);
      if (entries.length > 0) throw fsFailure("ENOTEMPTY", "rmdir", path, "directory not empty");
      await gate.run(async () => {
        await request("rm", { path, recursive: 1, force: 0 }, { syscall: "rmdir", path });
      });
    },
    unlink(path) {
      const routed = resolvePath(path);
      path = routed.path;
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.unlink(local.path));
      return gate.run(async () => {
        await request("rm", { path, recursive: 0, force: 0 }, { syscall: "unlink", path });
      });
    },
    rename(from, to) {
      from = resolvePath(from).path;
      to = resolvePath(to).path;
      const source = localOf(from);
      const destination = localOf(to);
      if (source !== null || destination !== null) {
        // 任一端在只读树里：交给树宿主按 EROFS 失败（叠加宿主的语义），不能只写另一端。
        const host = destination ?? source;
        return localRun(() =>
          (host as AsyncFsLocalRoute).host.rename(source?.path ?? from, destination?.path ?? to),
        );
      }
      return gate.run(async () => {
        await request("rename", { from, to }, { syscall: "rename", path: from });
      });
    },
    readdir: readdirAsync,
    realpath(path) {
      const target = resolvePath(path);
      path = target.path;
      if (target.kind === "proc") {
        return localRun(() => requireProcHost("realpath").realpath(path));
      }
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.realpath(local.path));
      return gate.run(async () => {
        const value = await (
          await request("realpath", { path }, { syscall: "realpath", path })
        ).json();
        return textOf(value, "path");
      });
    },
    readlink(path) {
      const aliasTarget = resolver.localLink(path);
      if (aliasTarget !== null) return Promise.resolve(aliasTarget);
      const routed = resolvePath(path);
      path = routed.path;
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.readlink(local.path));
      return gate.run(async () => {
        const value = await (
          await request("readlink", { path }, { syscall: "readlink", path })
        ).json();
        return textOf(value, "target");
      });
    },
    symlink(target, path, type) {
      const routed = resolvePath(path);
      path = routed.path;
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.symlink(target, local.path, type));
      return gate.run(async () => {
        await request("symlink", { path, target }, { syscall: "symlink", path });
      });
    },
    link(existing, next) {
      existing = resolvePath(existing).path;
      next = resolvePath(next).path;
      const source = localOf(existing);
      const destination = localOf(next);
      if (source !== null || destination !== null) {
        const host = destination ?? source;
        return localRun(() =>
          (host as AsyncFsLocalRoute).host.link(
            source?.path ?? existing,
            destination?.path ?? next,
          ),
        );
      }
      return gate.run(async () => {
        await request("link", { existing, next }, { syscall: "link", path: existing });
      });
    },
    chmod(path, mode) {
      const routed = resolvePath(path);
      path = routed.path;
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.chmod(local.path, mode));
      return gate.run(async () => {
        await request("chmod", { path, mode }, { syscall: "chmod", path });
      });
    },
    chown(path, uid, gid) {
      const routed = resolvePath(path);
      path = routed.path;
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.chown(local.path, uid, gid));
      return gate.run(async () => {
        await request("chown", { path, uid, gid }, { syscall: "chown", path });
      });
    },
    utimes(path, atime, mtime) {
      const routed = resolvePath(path);
      path = routed.path;
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.utimes(local.path, atime, mtime));
      return gate.run(async () => {
        await request("utimes", { path, atime, mtime }, { syscall: "utimes", path });
      });
    },
    async futimes(fd, atime, mtime) {
      const host = hostOfEntryByFd(fd);
      if (host !== null) return localRun(() => host.futimes(fd, atime, mtime));
      const realFd = await capdFdOf(fd, "futimes");
      await gate.run(async () => {
        await request("fd-futimes", { fd: realFd, atime, mtime }, { syscall: "futimes", path: "" });
      });
    },
    access(path, mode) {
      const target = resolvePath(path);
      path = target.path;
      if (target.kind === "proc") {
        return localRun(() => requireProcHost("access").access(path, mode));
      }
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.access(local.path, mode));
      return gate.run(async () => {
        await request("access", { path, mode }, { syscall: "access", path });
      });
    },
    truncate(path, length) {
      const routed = resolvePath(path);
      path = routed.path;
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.truncate(local.path, length));
      return gate.run(async () => {
        await request("truncate", { path, length }, { syscall: "truncate", path });
      });
    },
    copyFile(from, to, mode) {
      from = resolvePath(from).path;
      to = resolvePath(to).path;
      const source = localOf(from);
      const destination = localOf(to);
      if (source !== null || destination !== null) {
        const host = destination ?? source;
        return localRun(() =>
          (host as AsyncFsLocalRoute).host.copyFile(
            source?.path ?? from,
            destination?.path ?? to,
            mode,
          ),
        );
      }
      return gate.run(async () => {
        await request("copy-file", { from, to, mode }, { syscall: "copyfile", path: from });
      });
    },
    mkdtemp(prefix) {
      const local = localOf(prefix);
      if (local !== null) return localRun(() => local.host.mkdtemp(local.path));
      return gate.run(async () => {
        const value = await (
          await request("mkdtemp", { prefix }, { syscall: "mkdtemp", path: prefix })
        ).json();
        return textOf(value, "path");
      });
    },
    statfs(path) {
      const routed = resolvePath(path);
      path = routed.path;
      const local = localOf(path);
      if (local !== null) return localRun(() => local.host.statfs(local.path));
      return gate.run(async () =>
        toStatFs(
          (await (
            await request("statfs", { path }, { syscall: "statfs", path })
          ).json()) as RawStats,
        ),
      );
    },
  };
  attachFdTable(asyncHost, {
    get: () => fdTable,
    set: (next) => {
      fdTable = next;
    },
  });
  return asyncHost;
}
