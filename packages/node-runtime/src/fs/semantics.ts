/**
 * capd fs 的**共用语义**：两条 lane（同步 `FsHost` / 异步 `AsyncFsHost`）对同一个 fs op 的
 * 解释只此一份 —— capd 的 JSON/二进制响应怎么变成 `FsStats`/`FsDirent`/Node 错误对象、
 * `statv`/`readv` 批量体怎么编解码、预取句柄长什么样、诊断计数怎么记。
 *
 * 这里**没有等待**，也不认识任何 transport：两条 lane 各自只负责"怎么发请求、怎么等"。
 * 依赖方向是 transports → semantics（sync/async transport 都 import 本模块，反之不成立）。
 */

import { DIRENT_DIR, DIRENT_FILE, DIRENT_LINK, type FsDirent, type FsStats } from "../fs-host.ts";
import { errnoFromCode, READV_ERRORS } from "../errno.ts";

/** 批量原语的 JSON 体编解码（与异步 lane 共用一份）。 */
export const textEncoder = new TextEncoder();

export interface CapabilitySyncTransport {
  sync(
    method: string,
    params?: Record<string, unknown>,
    body?: Uint8Array,
  ): { value: unknown; body: Uint8Array };
  /** 异步 capability：二进制帧请求（op + 标量 params + body），返回 Fetch 形状响应。 */
  request(op: string, params?: Record<string, unknown>, body?: Uint8Array): Promise<Response>;
  /**
   * 同步 lane 单次能带的 body 上限（字节）。
   */
  readonly syncBodyLimit?: number;
}

/**
 * capability 调用计数与分布（诊断口径，不参与任何控制流）。
 * 分布（`byMethod`/`byPath`）用于定位"往返为什么还在"：是哪个端点、打了哪些路径。
 */
export interface CapabilityStats {
  syncCalls: number;
  syncMs: number;
  /** 按端点（`stat`/`readdir`/`fd-open`…）分组的次数。 */
  byMethod: Record<string, number>;
  /** `方法 路径` → 次数。封顶见 {@link PATH_KEY_LIMIT}，只用于诊断。 */
  byPath: Map<string, number>;
  /** `byPath` 是否已封顶（为真时分布不完整，总数仍准）。 */
  pathKeysTruncated: boolean;
  /** 异步 lane 上的批量请求次数/耗时（`/statv`、`/readv`；预取用，不算同步往返）。 */
  batchCalls: number;
  batchMs: number;
  /**
   * 最近一批同步 lane 单次往返耗时（ms，诊断 p50 用；只保留尾部，见 {@link LATENCY_SAMPLES}）。
   * 留样本而不是只留总数：`syncMs / syncCalls` 会被启动期的冷路径拉偏。
   */
  syncLatency: number[];
  /** 同步 lane 超时次数（客户端在 30 s 内等不到响应）。 */
  syncTimeouts: number;
  /** 异步 lane（`transport.fetch`）上的单请求次数/耗时（不含批量请求）。 */
  asyncCalls: number;
  asyncMs: number;
  asyncLatency: number[];
  /** 异步 lane 超时次数（客户端在 30 s 内等不到响应）。 */
  asyncTimeouts: number;
  asyncByMethod: Record<string, number>;
  /** 已发出但还没 settle 的单请求数（诊断：能区分"请求在飞"与"根本没发"）。 */
  asyncPending: number;
  /** 已发出但还没 settle 的批量请求数（同 {@link asyncPending}，针对 `/statv`+`/readv`）。 */
  batchPending: number;
  /** 命中本地只读树（`/opt/dsh` + 别名）、根本没走 capd 的异步调用次数。 */
  asyncLocalCalls: number;
  /** 只读 `open`（flags=O_RDONLY）的总数；分母是"批量命中率"。 */
  readOnlyOpens: number;
  /** 由 `/readv` 预取直接答复的 `open` 次数（批量命中）。 */
  prefetchedOpens: number;
  /** 预取链路回退到逐条 `/fd-open` 的次数（大文件/目录/非常规文件/readv 失败）。 */
  prefetchFallbacks: number;
  /** `/statv` 请求数与覆盖的路径数。 */
  batchStatRequests: number;
  batchStatPaths: number;
  /** `/readv` 请求数、路径数与字节数。 */
  batchReadRequests: number;
  batchReadPaths: number;
  batchReadBytes: number;
  /** 最近一批批量请求耗时（ms）。 */
  batchLatency: number[];
}

/** `byPath` 的键上限：长会话里路径空间可能很大，诊断不能把内存吃穿。 */
export const PATH_KEY_LIMIT = 6000;
/** 延迟样本上限：诊断只要 p50/p95，留太多会把内存吃穿（超限丢前一半）。 */
const LATENCY_SAMPLES = 4096;

export const capabilityStats: CapabilityStats = {
  syncCalls: 0,
  syncMs: 0,
  byMethod: {},
  byPath: new Map(),
  pathKeysTruncated: false,
  batchCalls: 0,
  batchMs: 0,
  syncLatency: [],
  syncTimeouts: 0,
  asyncCalls: 0,
  asyncMs: 0,
  asyncLatency: [],
  asyncTimeouts: 0,
  asyncByMethod: {},
  asyncPending: 0,
  batchPending: 0,
  asyncLocalCalls: 0,
  readOnlyOpens: 0,
  prefetchedOpens: 0,
  prefetchFallbacks: 0,
  batchStatRequests: 0,
  batchStatPaths: 0,
  batchReadRequests: 0,
  batchReadPaths: 0,
  batchReadBytes: 0,
  batchLatency: [],
};

/** 记一个延迟样本（超限丢前一半：诊断口径，不需要完整历史）。 */
export function recordLatency(samples: number[], startedAt: number): number {
  const elapsed = performance.now() - startedAt;
  samples.push(elapsed);
  if (samples.length > LATENCY_SAMPLES) samples.splice(0, samples.length - LATENCY_SAMPLES / 2);
  return elapsed;
}

/** 分位数（`p` ∈ [0,1]；空样本返回 0）。诊断用，排序是就地不修改原数组。 */
export function percentileOf(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? 0;
}

/**
 * 超时判定：capability 客户端（同步/异步）超时都会抛带 code 的错误；测试后端可能只给
 * 文案。只用于诊断计数，不改变错误本身。
 */
export function isCapabilityTimeout(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ERR_DSH_CAP_SYNC_TIMEOUT" || code === "ERR_DSH_CAP_TIMEOUT") return true;
  return error instanceof Error && /timed out/i.test(error.message);
}

/**
 * 清零诊断计数（**只用于诊断/基准**，不改变任何 fs 行为）。
 *
 * lane 对比要先 reset 再跑基准，否则 p50 会被启动期的同步探测污染；单测也靠它把
 * "异步 lane 的 p50"和"同步 lane 的 p50"分开量。
 */
export function resetCapabilityStats(): void {
  const stats = capabilityStats;
  stats.syncCalls = 0;
  stats.syncMs = 0;
  stats.byMethod = {};
  stats.byPath = new Map();
  stats.pathKeysTruncated = false;
  stats.batchCalls = 0;
  stats.batchMs = 0;
  stats.syncLatency = [];
  stats.syncTimeouts = 0;
  stats.asyncCalls = 0;
  stats.asyncMs = 0;
  stats.asyncLatency = [];
  stats.asyncTimeouts = 0;
  stats.asyncByMethod = {};
  stats.asyncPending = 0;
  stats.batchPending = 0;
  stats.asyncLocalCalls = 0;
  stats.readOnlyOpens = 0;
  stats.prefetchedOpens = 0;
  stats.prefetchFallbacks = 0;
  stats.batchStatRequests = 0;
  stats.batchStatPaths = 0;
  stats.batchReadRequests = 0;
  stats.batchReadPaths = 0;
  stats.batchReadBytes = 0;
  stats.batchLatency = [];
}

/**
 * 诊断快照：单测/调试从 DSH Worker 里直接读（见 bootstrap 的 `__dshwebAsyncFsStats`）。
 * 只读、不重置计数 —— 调用方要增量就自己前后相减。
 */
export interface AsyncFsStatsSnapshot {
  readonly syncCalls: number;
  readonly syncP50Ms: number;
  readonly syncP95Ms: number;
  /** 同步 lane p99（合并进 host-worker 前后的回归判据）。 */
  readonly syncP99Ms: number;
  /** 同步 lane 超时次数。 */
  readonly syncTimeouts: number;
  readonly asyncCalls: number;
  readonly asyncP50Ms: number;
  readonly asyncP95Ms: number;
  readonly asyncP99Ms: number;
  readonly asyncTimeouts: number;
  readonly asyncMs: number;
  /** 已发出但尚未 settle 的单请求（>0 且不随时间下降 = 请求挂住）。 */
  readonly asyncPending: number;
  /** 已发出但尚未 settle 的批量请求。 */
  readonly batchPending: number;
  /** 异步单请求按方法的累计次数（含尚未 settle 的）。 */
  readonly asyncByMethod: Record<string, number>;
  readonly asyncLocalCalls: number;
  readonly batchStatRequests: number;
  readonly batchStatPaths: number;
  readonly batchReadRequests: number;
  readonly batchReadPaths: number;
  readonly batchReadBytes: number;
  readonly batchP50Ms: number;
  readonly readOnlyOpens: number;
  readonly prefetchedOpens: number;
  readonly prefetchFallbacks: number;
  /** 只读 open 里由 `/readv` 批量预取答复的比例（0..1）。 */
  readonly prefetchHitRate: number;
  /** 每批批量 stat 的平均路径数（>1 说明按 tick 聚合真的生效）。 */
  readonly statPathsPerBatch: number;
  /** 每批批量 read 的平均文件数。 */
  readonly readPathsPerBatch: number;
}

export function asyncFsStatsSnapshot(): AsyncFsStatsSnapshot {
  const stats = capabilityStats;
  return {
    syncCalls: stats.syncCalls,
    syncP50Ms: percentileOf(stats.syncLatency, 0.5),
    syncP95Ms: percentileOf(stats.syncLatency, 0.95),
    syncP99Ms: percentileOf(stats.syncLatency, 0.99),
    syncTimeouts: stats.syncTimeouts,
    asyncCalls: stats.asyncCalls,
    asyncP50Ms: percentileOf(stats.asyncLatency, 0.5),
    asyncP95Ms: percentileOf(stats.asyncLatency, 0.95),
    asyncP99Ms: percentileOf(stats.asyncLatency, 0.99),
    asyncTimeouts: stats.asyncTimeouts,
    asyncMs: stats.asyncMs,
    asyncPending: stats.asyncPending,
    batchPending: stats.batchPending,
    asyncByMethod: { ...stats.asyncByMethod },
    asyncLocalCalls: stats.asyncLocalCalls,
    batchStatRequests: stats.batchStatRequests,
    batchStatPaths: stats.batchStatPaths,
    batchReadRequests: stats.batchReadRequests,
    batchReadPaths: stats.batchReadPaths,
    batchReadBytes: stats.batchReadBytes,
    batchP50Ms: percentileOf(stats.batchLatency, 0.5),
    readOnlyOpens: stats.readOnlyOpens,
    prefetchedOpens: stats.prefetchedOpens,
    prefetchFallbacks: stats.prefetchFallbacks,
    prefetchHitRate: stats.readOnlyOpens === 0 ? 0 : stats.prefetchedOpens / stats.readOnlyOpens,
    statPathsPerBatch:
      stats.batchStatRequests === 0 ? 0 : stats.batchStatPaths / stats.batchStatRequests,
    readPathsPerBatch:
      stats.batchReadRequests === 0 ? 0 : stats.batchReadPaths / stats.batchReadRequests,
  };
}

// 异步 vs 同步 lane 的基准（诊断用）：只有 DSH Worker 里才拿得到真实 fs 与事件循环，
// 所以放在运行时里。仅在显式调用时写 /tmp 临时文件，不参与启动。

/** 基准需要的 fs 面（Node 的 `node:fs` 满足；不需要类型上的完整模块）。 */
export interface FsLaneBenchFsModule {
  readonly promises: {
    readFile(path: string, encoding: "utf8"): Promise<string>;
    writeFile(path: string, data: string): Promise<void>;
    mkdtemp(prefix: string): Promise<string>;
    rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  };
  readFileSync(path: string, encoding: "utf8"): string;
}

export interface FsLaneBenchOptions {
  /** 文件数，默认 100。 */
  readonly files?: number;
  /** 每个文件的字节数，默认 4096。 */
  readonly bytes?: number;
  /** 心跳间隔（ms），默认 5。 */
  readonly heartbeatMs?: number;
  /**
   * `async`：`fs.promises.readFile`（异步 lane）；
   * `legacy`：microtask 里调用 `fs.readFileSync`（同步 lane，阻塞事件循环）——用作对照。
   */
  readonly mode?: "async" | "legacy";
  /** 临时目录前缀，默认 `/tmp/dshweb-asyncfs-`。 */
  readonly dir?: string;
}

export interface FsLaneBenchResult {
  readonly mode: "async" | "legacy";
  readonly files: number;
  readonly fileBytes: number;
  /** N 个 readFile 全部完成的总耗时。 */
  readonly elapsedMs: number;
  /** 读阶段期间的心跳次数；0 = 事件循环整段被堵住。 */
  readonly heartbeats: number;
  /** 相邻心跳的最大间隔（ms）；理想值接近 `heartbeatMs`。 */
  readonly maxHeartbeatGapMs: number;
  readonly statsBefore: AsyncFsStatsSnapshot;
  readonly statsAfter: AsyncFsStatsSnapshot;
}

/**
 * 跑一次"并发 readFile + 心跳"基准，返回耗时、心跳与统计快照。
 * 心跳用 `setInterval`（宏任务，事件循环空闲才触发）：legacy 模式的微任务队列会在定时器
 * 之前被抽干，于是心跳接近 0、最大间隔接近总耗时。
 */
export async function benchFsLane(
  fs: FsLaneBenchFsModule,
  options: FsLaneBenchOptions = {},
): Promise<FsLaneBenchResult> {
  const files = Math.max(1, Math.trunc(options.files ?? 100));
  const bytes = Math.max(0, Math.trunc(options.bytes ?? 4096));
  const heartbeatMs = Math.max(1, Math.trunc(options.heartbeatMs ?? 5));
  const mode = options.mode ?? "async";
  const dir = await fs.promises.mkdtemp(options.dir ?? "/tmp/dshweb-asyncfs-");
  const payload = "x".repeat(bytes);
  const paths: string[] = [];
  for (let index = 0; index < files; index += 1) {
    const file = `${dir}/${String(index)}.txt`;
    paths.push(file);
  }
  try {
    await Promise.all(paths.map((file) => fs.promises.writeFile(file, payload)));
    const statsBefore = asyncFsStatsSnapshot();
    const startedAt = performance.now();
    let heartbeats = 0;
    let maxGapMs = 0;
    let lastBeat = startedAt;
    const timer = setInterval(() => {
      const now = performance.now();
      heartbeats += 1;
      maxGapMs = Math.max(maxGapMs, now - lastBeat);
      lastBeat = now;
    }, heartbeatMs);
    try {
      if (mode === "async") {
        await Promise.all(paths.map((file) => fs.promises.readFile(file, "utf8")));
      } else {
        await Promise.all(
          paths.map(
            (file) =>
              new Promise<string>((resolve, reject) => {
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
      }
    } finally {
      clearInterval(timer);
    }
    const elapsedMs = performance.now() - startedAt;
    // 收尾间隔也算进去：legacy 模式下定时器通常要到读完之后才第一次触发。
    maxGapMs = Math.max(maxGapMs, performance.now() - lastBeat);
    return {
      mode,
      files,
      fileBytes: bytes,
      elapsedMs,
      heartbeats,
      maxHeartbeatGapMs: maxGapMs,
      statsBefore,
      statsAfter: asyncFsStatsSnapshot(),
    };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {
      // 清理失败不影响基准结论（/tmp 会随 VM 生命周期丢弃）。
    });
  }
}

// 诊断入口：单测/调试从 DSH Worker 里直接取（同 `__dshwebModuleStats` 的模式），默认不打印。
(globalThis as { __dshwebCapabilityStats?: CapabilityStats }).__dshwebCapabilityStats =
  capabilityStats;

export type RawStats = Record<string, string | boolean>;
type RawDirent = { name: string; file: boolean; directory: boolean; symlink: boolean };

export const textOf = (value: unknown, field: string): string => {
  const record = value as Record<string, unknown> | null | undefined;
  const field_value = record?.[field];
  if (typeof field_value !== "string") {
    throw Object.assign(new Error(`capd response is missing ${field}`), { code: "EIO" });
  }
  return field_value;
};

const numberField = (raw: RawStats, field: string): number => Number(raw[field] ?? 0);

export const numberOf = (value: unknown, field: string): number => {
  const record = value as Record<string, unknown> | null | undefined;
  const fieldValue = record?.[field];
  if (typeof fieldValue === "number") return fieldValue;
  if (typeof fieldValue === "string") return Number(fieldValue);
  throw Object.assign(new Error(`capd response is missing ${field}`), { code: "EIO" });
};

export function toStats(raw: RawStats): FsStats {
  return {
    dev: numberField(raw, "dev"),
    mode: numberField(raw, "mode"),
    nlink: numberField(raw, "nlink"),
    uid: 0,
    gid: 0,
    rdev: 0,
    blksize: 4096,
    ino: numberField(raw, "ino"),
    size: numberField(raw, "size"),
    blocks: Math.ceil(numberField(raw, "size") / 512),
    atimeMs: numberField(raw, "atimeMs"),
    mtimeMs: numberField(raw, "mtimeMs"),
    ctimeMs: numberField(raw, "ctimeMs"),
    birthtimeMs: numberField(raw, "birthtimeMs"),
  };
}

export const toDirents = (raw: unknown): FsDirent[] => {
  if (!Array.isArray(raw))
    throw Object.assign(new Error("capd readdir response is not an array"), { code: "EIO" });
  return (raw as RawDirent[]).map((entry) => ({
    name: entry.name,
    type: entry.file
      ? DIRENT_FILE
      : entry.directory
        ? DIRENT_DIR
        : entry.symlink
          ? DIRENT_LINK
          : DIRENT_FILE,
  }));
};

/**
 * 造一个 Node 形状的 fs 错误（异步 lane 用）。
 * `message` 用 capd 给的原文；fs 的公开 API 只承诺 `code`/`errno`/`syscall`/`path`，
 * message 不参与控制流。
 */
export const capabilityFailure = (
  code: string,
  syscall: string,
  path: string,
  message?: string,
): Error =>
  Object.assign(new Error(message ?? `${code}: ${syscall} '${path}'`), {
    code,
    errno: errnoFromCode(code),
    syscall,
    ...(path === "" ? {} : { path }),
  });

export const fsFailure = (code: string, syscall: string, path: string, message: string): Error =>
  Object.assign(new Error(`${code}: ${message}, ${syscall} '${path}'`), {
    code,
    errno: errnoFromCode(code),
    syscall,
    path,
  });

export const isDirectoryMode = (mode: number): boolean => (mode & 0o170000) === 0o040000;

/**
 * `statfs` 的完整 8 元组（Node 的 `StatFs` 构造参数）里 FsStats 装不下的字段。
 * `binding.statfs` 必须返回 `[type, bsize, frsize, blocks, bfree, bavail, files, ffree]`
 * 八个数（见 `internal/fs/utils.getStatFsFromBinding`）：少一个会让 `blocks` 落到 `frsize`
 * 位置，`fs.statfsSync().blocks` 恒为 0。
 */
export interface FsStatFsExtras {
  readonly type?: number;
  readonly bsize?: number;
  readonly frsize?: number;
  readonly bfree?: number;
  readonly bavail?: number;
  readonly files?: number;
  readonly ffree?: number;
}

export type FsStatFs = FsStats & FsStatFsExtras;

/** capd `/statfs` 的 JSON → `FsStatFs`（同步/异步宿主共用）。 */
export const toStatFs = (raw: RawStats): FsStatFs => {
  const bsize = numberField(raw, "bsize") || 4096;
  const blocks = numberField(raw, "blocks");
  return {
    dev: 0,
    mode: Number(raw.type ?? 0),
    nlink: numberField(raw, "files"),
    uid: 0,
    gid: 0,
    rdev: 0,
    blksize: bsize,
    ino: 0,
    size: 0,
    blocks,
    atimeMs: 0,
    mtimeMs: 0,
    ctimeMs: 0,
    birthtimeMs: 0,
    type: Number(raw.type ?? 0),
    bsize,
    // statvfs 没有 frsize；Node 的 StatFs 有，按 glibc 的行为用 bsize 兜底。
    frsize: bsize,
    bfree: numberField(raw, "bfree"),
    bavail: numberField(raw, "bavail"),
    files: numberField(raw, "files"),
    ffree: numberField(raw, "ffree"),
  };
};

/**
 * `/readv` 响应体（v1）解码：顺序与 `paths` 一致。
 *
 * `u8 version=1 | u16 count | count×[u32 length, u8 code] | payload`；项数与入参不符、
 * 版本不认识、payload 截断都视作整单坏掉（全 EIO），不猜半个结果。
 * 错误码表（下标即 code）只在 `errno.ts` 定义一份，与 capd 的 `READV_ERRORS` 逐字对应。
 */
export function decodeReadvBody(paths: readonly string[], body: Uint8Array): ReadvItem[] {
  const invalid = (): ReadvItem[] => paths.map(() => ({ code: "EIO" }));
  if (body.byteLength < 3 || body[0] !== 1) return invalid();
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const count = view.getUint16(1, true);
  if (count !== paths.length) return invalid();
  const headerBytes = 3 + count * 5;
  if (body.byteLength < headerBytes) return invalid();
  const payload = body.subarray(headerBytes);
  const results: ReadvItem[] = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const itemStart = 3 + index * 5;
    const length = view.getUint32(itemStart, true);
    const code = body[itemStart + 4] ?? 15;
    if (code !== 0) {
      results.push({ code: READV_ERRORS[code] ?? "EIO" });
      continue;
    }
    if (offset + length > payload.byteLength) return invalid();
    results.push({ content: payload.subarray(offset, offset + length) });
    offset += length;
  }
  return results;
}

export interface ReadvItem {
  readonly content?: Uint8Array;
  readonly code?: string;
}

export const errorTextOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** 把任意错误规范成带 `code`/`errno` 的 fs 错误（capd 的错误体已经有 code）。 */
export const asCapabilityError = (error: unknown, syscall: string, path: string): Error => {
  if (error instanceof Error) {
    const typed = error as Error & { code?: unknown; errno?: unknown };
    if (typeof typed.code === "string") {
      if (typeof typed.errno !== "number") typed.errno = errnoFromCode(typed.code);
      return typed;
    }
    return capabilityFailure("EIO", syscall, path, typed.message);
  }
  return capabilityFailure("EIO", syscall, path, String(error));
};

export const isRegularMode = (mode: number): boolean => (mode & 0o170000) === 0o100000;

export interface PrefetchedFile {
  readonly path: string;
  readonly flags: number;
  readonly mode: number;
  readonly stats: FsStats;
  readonly content: Uint8Array;
  /** 顺序读位置（`position === null` 时用），与真实 fd 的偏移语义一致。 */
  position: number;
  /** 需要真实 fd 的操作（fchmod/fsync…）会先物化成真正的 `/fd-open`。 */
  realFd?: number;
  /**
   * 正在进行的物化（同一条预取 fd 上的并发操作必须共用它）。
   *
   * 没有它时，两个并发 fchmod/fsync 会各发一次 `/fd-open`，后写回的 `realFd` 覆盖先写回的，
   * 先前那个 capd fd 再也没人关 —— 就是"并发物化泄漏 fd"。
   */
  realFdPending?: Promise<number>;
}

/** 从 capd 的错误响应体造 Node 形状错误（错误体是 `{code,message,path,syscall}`）。 */
export const errorFromResponse = async (
  response: Response,
  syscall: string,
  path: string,
): Promise<Error> => {
  let detail: { code?: unknown; message?: unknown; path?: unknown; syscall?: unknown } = {};
  try {
    detail = (await response.json()) as typeof detail;
  } catch {
    // 非 JSON（例如未知端点的 text/plain）：下面按 HTTP 状态给错误码。
  }
  const code = typeof detail.code === "string" ? detail.code : `E${String(response.status)}`;
  return capabilityFailure(
    code,
    typeof detail.syscall === "string" ? detail.syscall : syscall,
    typeof detail.path === "string" ? detail.path : path,
    typeof detail.message === "string"
      ? detail.message
      : `${code}: capd ${syscall === "" ? "request" : syscall} failed (HTTP ${String(response.status)})`,
  );
};
