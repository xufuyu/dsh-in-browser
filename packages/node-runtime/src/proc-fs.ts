/**
 * `/proc` 的虚拟视图：把终端 inspector 的高频探测从"每个 pid 多次同步 capability"
 * 变成"一次批量快照 + TTL 缓存"（stats 档 100 ms，detail 档 50 ms 且按 pid 懒加载）。
 * 只接管已知的 /proc 路径，其余透传 base；capd 没有 `/proc-dump` 时抛明确错误，不回退成
 * 空进程表。只支持 `level=full` 的 capd 走 250 ms 的整份快照缓存。
 */
import type { CapabilitySyncTransport } from "./fs-capd.ts";
import { errnoFromCode } from "./errno.ts";
import { attachFdTable, FdTable, type FdEntry } from "./fs/fd-table.ts";
import {
  DIRENT_DIR,
  errnoOf,
  fillReadBatch,
  fillStatBatch,
  readWholeFile,
  type FsBatchSlot,
  type FsDirent,
  type FsHost,
  type FsReadBatchItem,
  type FsStatBatchItem,
  type FsStats,
} from "./fs-host.ts";

const DEFAULT_STATS_TTL_MS = 100;
const DEFAULT_DETAIL_TTL_MS = 50;
/** 只支持 full 档的 capd：整份快照更贵，TTL 放长一点。 */
const DEFAULT_FALLBACK_TTL_MS = 250;
/** 一次 `/proc-detail` 最多请求多少个 pid：单次目标 ≤3 ms @5 pid，别拼成大规模扫描。 */
const DETAIL_BATCH_PIDS = 8;

export interface ProcFsOptions {
  readonly statsTtlMs?: number;
  readonly detailTtlMs?: number;
  readonly fallbackTtlMs?: number;
  /** 诊断日志（回退到 full 档、capd 不支持的说明）。 */
  readonly onLog?: (message: string) => void;
}

export interface ProcFsStats {
  /** 同步 capability 调用次数 / 耗时（诊断）。 */
  syncCalls: number;
  syncMs: number;
  /** stats / detail / full 快照的抓取次数。 */
  statsFetches: number;
  detailFetches: number;
  fullFetches: number;
  /** 命中缓存的 stats/detail 查询次数（不区分，仅作比例参考）。 */
  cacheHits: number;
  /** 走虚拟视图的 fs 操作计数（readdir/stat/readlink/open/read）。 */
  readdirCalls: number;
  statCalls: number;
  readlinkCalls: number;
  openCalls: number;
  readCalls: number;
  /** 当前档位：`unknown` 还没探测，`tiered` 两档，`full` 单档 capd 回退。 */
  mode: "unknown" | "tiered" | "full";
}

export interface ProcFsHost extends FsHost {
  /** 丢弃所有快照缓存（TTL 之外的手动失效；正常不需要调）。 */
  invalidate(): void;
  readonly stats: ProcFsStats;
}

interface ProcDetail {
  readonly fd0: {
    readonly link: string | null;
    readonly isChar: boolean;
    readonly rdev: number;
  } | null;
  /** tid → syscall 原文；null = 读不到（例如 unkernel 的内核没导出 syscall 文件）。 */
  readonly threads: ReadonlyMap<number, string | null>;
}

interface StatsSnapshot {
  readonly at: number;
  readonly pids: readonly number[];
  readonly stats: ReadonlyMap<number, string>;
}

interface FullSnapshot {
  readonly at: number;
  readonly pids: readonly number[];
  readonly procs: ReadonlyMap<number, { readonly stat: string; readonly detail: ProcDetail }>;
}

const fsError = (code: string, syscall: string, path: string, message?: string): Error =>
  Object.assign(new Error(message ?? `${code}: ${syscall} '${path}'`), {
    code,
    errno: errnoFromCode(code),
    syscall,
    path,
  });

/** `FsStats` 的最小合成器（mode/rdev 是 inspector 唯一关心的字段）。 */
const makeStats = (mode: number, partial: Partial<FsStats> = {}): FsStats => ({
  dev: 0,
  mode,
  nlink: 1,
  uid: 0,
  gid: 0,
  rdev: 0,
  blksize: 4096,
  ino: 1,
  size: 0,
  blocks: 0,
  atimeMs: 0,
  mtimeMs: 0,
  ctimeMs: 0,
  birthtimeMs: 0,
  ...partial,
});

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFIFO = 0o010000;
const S_IFSOCK = 0o140000;
const S_IFCHR = 0o020000;

const DIR_STATS = makeStats(S_IFDIR | 0o555, { nlink: 2, size: 0, ino: 1 });

const isProcPath = (path: string): boolean => path === "/proc" || path.startsWith("/proc/");

const normalizeProcPath = (path: string): string => {
  let value = path;
  while (value.length > 1 && value.endsWith("/")) value = value.slice(0, -1);
  return value;
};

const parsePid = (value: string): number | null => {
  if (!/^\d+$/u.test(value)) return null;
  const pid = Number(value);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
};

type ProcRoute =
  | { readonly kind: "proc-root" }
  | { readonly kind: "pid-dir"; readonly pid: number }
  | { readonly kind: "pid-task-dir"; readonly pid: number }
  | { readonly kind: "pid-task-tid-dir"; readonly pid: number; readonly tid: number }
  | { readonly kind: "pid-stat"; readonly pid: number }
  | { readonly kind: "pid-task-tid-syscall"; readonly pid: number; readonly tid: number }
  | { readonly kind: "pid-fd0"; readonly pid: number; readonly tid: number | null };

/**
 * 把路径归到"已知的 /proc 结构"，不认识返回 null（调用方透传 base）。
 *
 * 只认 inspector/DSH 会读的那几个；/proc/self、/proc/mounts 这类仍然透传。
 */
function routeProcPath(rawPath: string): ProcRoute | null {
  const path = normalizeProcPath(rawPath);
  if (path === "/proc") return { kind: "proc-root" };
  if (!path.startsWith("/proc/")) return null;
  const parts = path.slice("/proc/".length).split("/");
  const pid = parsePid(parts[0] as string);
  if (pid === null) return null;
  if (parts.length === 1) return { kind: "pid-dir", pid };
  if (parts.length === 2) {
    if (parts[1] === "task") return { kind: "pid-task-dir", pid };
    if (parts[1] === "stat") return { kind: "pid-stat", pid };
    return null;
  }
  // `/proc/<pid>/fd/0`（进程级 stdin）必须在任何 "task" 分支之前认出来。
  if (parts.length === 3 && parts[1] === "fd" && parts[2] === "0")
    return { kind: "pid-fd0", pid, tid: null };
  if (parts.length === 3) {
    if (parts[1] !== "task") return null;
    const tid = parsePid(parts[2] as string);
    if (tid === null) return null;
    return { kind: "pid-task-tid-dir", pid, tid };
  }
  if (parts[1] === "task") {
    const tid = parsePid(parts[2] as string);
    if (tid === null) return null;
    const rest = parts.slice(3);
    if (rest.length === 1 && rest[0] === "syscall")
      return { kind: "pid-task-tid-syscall", pid, tid };
    if (rest.length === 2 && rest[0] === "fd" && rest[1] === "0")
      return { kind: "pid-fd0", pid, tid };
    return null;
  }
  return null;
}

/** 一份"没有 detail 数据"的占位（pid 刚退出/读不到），同样带 TTL。 */
const EMPTY_DETAIL: ProcDetail = { fd0: null, threads: new Map() };

interface ProcFdState {
  readonly path: string;
  readonly content: Uint8Array;
}

/**
 * 建 `/proc` 虚拟视图。
 *
 * @param base 真实 FsHost（树 overlay + capd）。
 * @param transport 同步 capability 传输（`sync(method, params)`）。
 * @param table 运行时的单张 fd 表（不传则自建一张，单测/探针用）。
 */
export function createProcFsHost(
  base: FsHost,
  transport: CapabilitySyncTransport,
  options: ProcFsOptions = {},
  table?: FdTable,
): ProcFsHost {
  const statsTtlMs = Math.max(0, options.statsTtlMs ?? DEFAULT_STATS_TTL_MS);
  const detailTtlMs = Math.max(0, options.detailTtlMs ?? DEFAULT_DETAIL_TTL_MS);
  const fallbackTtlMs = Math.max(0, options.fallbackTtlMs ?? DEFAULT_FALLBACK_TTL_MS);
  const log = options.onLog;
  const now = (): number => Date.now();

  const stats: ProcFsStats = {
    syncCalls: 0,
    syncMs: 0,
    statsFetches: 0,
    detailFetches: 0,
    fullFetches: 0,
    cacheHits: 0,
    readdirCalls: 0,
    statCalls: 0,
    readlinkCalls: 0,
    openCalls: 0,
    readCalls: 0,
    mode: "unknown",
  };

  let mode: "unknown" | "tiered" | "full" = "unknown";
  let statsSnapshot: StatsSnapshot | null = null;
  let fullSnapshot: FullSnapshot | null = null;
  const details = new Map<number, { readonly at: number; readonly detail: ProcDetail }>();
  /** 首次探测失败的错误：按时间缓存，避免每次 /proc 访问都重试两次同步往返。 */
  let modeError: { readonly at: number; readonly error: Error } | null = null;
  // `/proc` 虚拟文件也进运行时的单张 fd 表（kind "proc"）；顺序位置存在表项上，
  // 不再有第二套虚拟 fd 计数器（否则同步/异步会各发各的号）。
  let fdTable = table ?? new FdTable();
  const procEntryOf = (fd: number): FdEntry | undefined => {
    const entry = fdTable.get(fd);
    return entry !== undefined && entry.kind === "proc" ? entry : undefined;
  };
  const procPathOf = (entry: FdEntry): string => (entry.handle as ProcFdState).path;

  const sync = (method: string, params: Record<string, unknown>): unknown => {
    stats.syncCalls += 1;
    const started = performance.now();
    try {
      return transport.sync(method, params).value;
    } finally {
      stats.syncMs += performance.now() - started;
    }
  };

  const parseStatsTier = (value: unknown): StatsSnapshot => {
    if (typeof value !== "object" || value === null)
      throw fsError("EIO", "readdir", "/proc", "capd /proc-dump response is not an object");
    const record = value as { pids?: unknown; stats?: unknown };
    if (!Array.isArray(record.pids)) {
      throw fsError(
        "EIO",
        "readdir",
        "/proc",
        "capd /proc-dump?level=stats response is missing pids",
      );
    }
    const pids = (record.pids as unknown[]).filter(
      (pid): pid is number => typeof pid === "number" && Number.isSafeInteger(pid),
    );
    const statsMap = new Map<number, string>();
    const rawStats = record.stats;
    if (typeof rawStats === "object" && rawStats !== null) {
      for (const [key, text] of Object.entries(rawStats as Record<string, unknown>)) {
        const pid = parsePid(key);
        if (pid !== null && typeof text === "string") statsMap.set(pid, text);
      }
    }
    return { at: now(), pids, stats: statsMap };
  };

  /** 响应里有 stats 档的 `stats` 字段（两档 capd），还是只有 full 档的 `procs`（单档）。 */
  const dumpShape = (value: unknown): "stats" | "full" | "unknown" => {
    if (typeof value !== "object" || value === null) return "unknown";
    const record = value as { stats?: unknown; procs?: unknown };
    if (typeof record.stats === "object" && record.stats !== null) return "stats";
    if (typeof record.procs === "object" && record.procs !== null) return "full";
    return "unknown";
  };

  const parseDetail = (raw: unknown): ProcDetail => {
    if (typeof raw !== "object" || raw === null) return EMPTY_DETAIL;
    const record = raw as { fd0?: unknown; threads?: unknown };
    let fd0: ProcDetail["fd0"] = null;
    const rawFd0 = record.fd0;
    if (typeof rawFd0 === "object" && rawFd0 !== null) {
      const entry = rawFd0 as { link?: unknown; isChar?: unknown; rdev?: unknown };
      fd0 = {
        link: typeof entry.link === "string" ? entry.link : null,
        isChar: entry.isChar === true,
        rdev: typeof entry.rdev === "number" ? entry.rdev : Number(entry.rdev ?? 0),
      };
    }
    const threads = new Map<number, string | null>();
    if (typeof record.threads === "object" && record.threads !== null) {
      for (const [key, text] of Object.entries(record.threads as Record<string, unknown>)) {
        const tid = parsePid(key);
        if (tid === null) continue;
        threads.set(tid, typeof text === "string" ? text : null);
      }
    }
    return { fd0, threads };
  };

  const parseFull = (value: unknown): FullSnapshot => {
    if (typeof value !== "object" || value === null)
      throw fsError("EIO", "readdir", "/proc", "capd /proc-dump response is not an object");
    const record = value as { pids?: unknown; procs?: unknown };
    if (!Array.isArray(record.pids) || typeof record.procs !== "object" || record.procs === null) {
      throw fsError("EIO", "readdir", "/proc", "capd /proc-dump response is missing pids/procs");
    }
    const pids = (record.pids as unknown[]).filter(
      (pid): pid is number => typeof pid === "number" && Number.isSafeInteger(pid),
    );
    const procs = new Map<number, { stat: string; detail: ProcDetail }>();
    for (const [key, raw] of Object.entries(record.procs as Record<string, unknown>)) {
      const pid = parsePid(key);
      if (pid === null || typeof raw !== "object" || raw === null) continue;
      const entry = raw as { stat?: unknown };
      procs.set(pid, {
        stat: typeof entry.stat === "string" ? entry.stat : "",
        detail: parseDetail(raw),
      });
    }
    return { at: now(), pids, procs };
  };

  /**
   * 首次探测档位。
   *
   * 两档 capd：`/proc-dump?level=stats` 返回 `{pids, stats}`。
   * 单档 capd：**忽略 `level` 参数**直接返回 full 档 `{pids, procs}`（不是 404），这时用同一份
   * 响应切到 full 档，不多打一次往返。只有 stats 档**报错**时才显式重试 `level=full`
   * （两档都失败 = capd 没有 /proc-dump）。
   */
  const detectMode = (): void => {
    let statsError: unknown;
    try {
      const value = sync("proc-dump", { level: "stats" });
      const shape = dumpShape(value);
      if (shape === "stats") {
        statsSnapshot = parseStatsTier(value);
        stats.statsFetches += 1;
        mode = "tiered";
        stats.mode = "tiered";
        return;
      }
      if (shape === "full") {
        fullSnapshot = parseFull(value);
        stats.fullFetches += 1;
        mode = "full";
        stats.mode = "full";
        log?.(
          `[proc] capd ignored level=stats and returned level=full; falling back to a single snapshot with TTL ${String(fallbackTtlMs)} ms`,
        );
        return;
      }
      statsError = new Error("response has neither stats nor procs");
    } catch (error) {
      statsError = error;
    }
    try {
      fullSnapshot = parseFull(sync("proc-dump", { level: "full" }));
      stats.fullFetches += 1;
      mode = "full";
      stats.mode = "full";
      const detail = statsError instanceof Error ? statsError.message : String(statsError);
      log?.(
        `[proc] capd level=stats request failed (${detail}); falling back to level=full with TTL ${String(fallbackTtlMs)} ms`,
      );
      return;
    } catch (fullError) {
      const first = statsError instanceof Error ? statsError.message : String(statsError);
      const second = fullError instanceof Error ? fullError.message : String(fullError);
      throw fsError(
        "EIO",
        "readdir",
        "/proc",
        `capd has no usable /proc-dump (level=stats: ${first}; level=full: ${second}); ` +
          "capd must support /proc-dump and the tree container must be rebuilt for the terminal inspector to see processes",
      );
    }
  };

  const ensureMode = (): void => {
    if (mode !== "unknown") return;
    if (modeError !== null && now() - modeError.at < 5_000) throw modeError.error;
    try {
      detectMode();
    } catch (error) {
      const wrapped = error instanceof Error ? error : new Error(String(error));
      modeError = { at: now(), error: wrapped };
      throw wrapped;
    }
  };

  const statsFresh = (): boolean =>
    statsSnapshot !== null && (statsTtlMs === 0 ? false : now() - statsSnapshot.at <= statsTtlMs);

  const ensureStats = (): StatsSnapshot => {
    ensureMode();
    if (mode === "full") {
      ensureFull();
      return fullAsStats();
    }
    if (statsFresh()) {
      stats.cacheHits += 1;
      return statsSnapshot as StatsSnapshot;
    }
    const value = sync("proc-dump", { level: "stats" });
    stats.statsFetches += 1;
    statsSnapshot = parseStatsTier(value);
    return statsSnapshot;
  };

  const fullFresh = (): boolean =>
    fullSnapshot !== null &&
    (fallbackTtlMs === 0 ? false : now() - fullSnapshot.at <= fallbackTtlMs);

  const ensureFull = (): FullSnapshot => {
    ensureMode();
    if (fullFresh()) {
      stats.cacheHits += 1;
      return fullSnapshot as FullSnapshot;
    }
    const value = sync("proc-dump", { level: "full" });
    stats.fullFetches += 1;
    fullSnapshot = parseFull(value);
    return fullSnapshot;
  };

  /** full 档对上层伪装成 stats 档（同一份快照里 stat 原文都在）。 */
  const fullAsStats = (): StatsSnapshot => {
    const full = fullSnapshot as FullSnapshot;
    const map = new Map<number, string>();
    for (const [pid, entry] of full.procs) map.set(pid, entry.stat);
    return { at: full.at, pids: full.pids, stats: map };
  };

  const detailFresh = (pid: number): boolean => {
    const entry = details.get(pid);
    return entry !== undefined && (detailTtlMs === 0 ? false : now() - entry.at <= detailTtlMs);
  };

  /** 批量懒加载 detail：一次 `/proc-detail?pids=…` 拿最多 8 个 pid。 */
  const ensureDetails = (pids: readonly number[]): void => {
    ensureMode();
    if (mode === "full") {
      ensureFull();
      return;
    }
    const stale = [...new Set(pids)].filter((pid) => !detailFresh(pid));
    if (stale.length === 0) {
      stats.cacheHits += 1;
      return;
    }
    for (let index = 0; index < stale.length; index += DETAIL_BATCH_PIDS) {
      const batch = stale.slice(index, index + DETAIL_BATCH_PIDS);
      const value = sync("proc-detail", { pids: batch.join(",") });
      stats.detailFetches += 1;
      const record = (typeof value === "object" && value !== null ? value : {}) as {
        procs?: unknown;
      };
      const rawProcs =
        typeof record.procs === "object" && record.procs !== null
          ? (record.procs as Record<string, unknown>)
          : {};
      const at = now();
      for (const pid of batch) {
        const raw = rawProcs[String(pid)];
        details.set(pid, { at, detail: raw === undefined ? EMPTY_DETAIL : parseDetail(raw) });
      }
    }
  };

  /** detail 查询：保证该 pid 已加载，取不到时给"空 detail"（不是整单失败）。 */
  const detailOf = (pid: number): ProcDetail => {
    ensureDetails([pid]);
    if (mode === "full")
      return (fullSnapshot as FullSnapshot).procs.get(pid)?.detail ?? EMPTY_DETAIL;
    return details.get(pid)?.detail ?? EMPTY_DETAIL;
  };

  const pidStatOf = (pid: number): string => {
    const snapshot = ensureStats();
    const text = snapshot.stats.get(pid);
    if (text === undefined) throw fsError("ENOENT", "readFile", `/proc/${String(pid)}/stat`);
    return text;
  };

  const fd0Of = (pid: number): { link: string | null; isChar: boolean; rdev: number } => {
    const detail = detailOf(pid);
    if (detail.fd0 === null) throw fsError("ENOENT", "readlink", `/proc/${String(pid)}/fd/0`);
    return detail.fd0;
  };

  const taskTidsOf = (pid: number): number[] => {
    const detail = detailOf(pid);
    if (detail.threads.size === 0) {
      // 线程表读不到时不要假装"零线程"：真实 Inspector 会用 readdir 结果继续。
      // 但这里也拿不到"是否存在"的证据，空列表是唯一语义。
      return [];
    }
    return [...detail.threads.keys()].sort((a, b) => a - b);
  };

  const fdStats = (
    fd0: { link: string | null; isChar: boolean; rdev: number },
    follow: boolean,
  ): FsStats => {
    if (!follow) return makeStats(S_IFLNK | 0o777, { ino: fd0.rdev });
    if (fd0.isChar) return makeStats(S_IFCHR | 0o620, { rdev: fd0.rdev, ino: fd0.rdev });
    const link = fd0.link ?? "";
    if (link.startsWith("pipe:[")) return makeStats(S_IFIFO | 0o600);
    if (link.startsWith("socket:[")) return makeStats(S_IFSOCK | 0o600);
    // 其它（anon_inode、/dev/tty 之外的设备文件）：按 FIFO 处理，inspector 只关心
    // isCharacterDevice 为 false；不要伪造字符设备。
    return makeStats(S_IFIFO | 0o600);
  };

  const openVirtual = (path: string, route: ProcRoute, flags: number): number => {
    // 只读虚拟文件；O_WRONLY/O_RDWR/O_CREAT 等写语义交给 base（真实错误更可信）。
    if ((flags & 0b11) !== 0 || (flags & (64 | 512 | 1024)) !== 0) {
      throw fsError(
        "EACCES",
        "open",
        path,
        `EACCES: open '${path}' (/proc virtual view is read-only)`,
      );
    }
    let content: string;
    if (route.kind === "pid-stat") {
      content = pidStatOf(route.pid);
    } else if (route.kind === "pid-task-tid-syscall") {
      const detail = detailOf(route.pid);
      const syscall = detail.threads.get(route.tid);
      if (syscall === undefined) throw fsError("ENOENT", "open", path);
      if (syscall === null) throw fsError("ENOENT", "open", path);
      content = syscall;
    } else {
      throw fsError("ENOENT", "open", path);
    }
    const entry: ProcFdState = {
      path,
      content: new TextEncoder().encode(content),
    };
    return fdTable.alloc("proc", entry);
  };

  const host: ProcFsHost = {
    open(path, flags, mode) {
      const route = isProcPath(path) ? routeProcPath(path) : null;
      if (route !== null && (route.kind === "pid-stat" || route.kind === "pid-task-tid-syscall")) {
        stats.openCalls += 1;
        return openVirtual(normalizeProcPath(path), route, flags);
      }
      return base.open(path, flags, mode);
    },
    close(fd) {
      const entry = procEntryOf(fd);
      if (entry !== undefined) {
        fdTable.close(fd);
        return;
      }
      base.close(fd);
    },
    read(fd, buffer, offset, length, position) {
      const entry = procEntryOf(fd);
      if (entry === undefined) return base.read(fd, buffer, offset, length, position);
      stats.readCalls += 1;
      const state = entry.handle as ProcFdState;
      const start = position === null ? entry.position : position;
      const count = Math.max(0, Math.min(length, state.content.byteLength - start));
      if (count > 0) buffer.set(state.content.subarray(start, start + count), offset);
      entry.position = start + count;
      return count;
    },
    write(fd, buffer, offset, length, position) {
      const entry = procEntryOf(fd);
      if (entry !== undefined) {
        const state = entry.handle as ProcFdState;
        throw fsError(
          "EACCES",
          "write",
          state.path,
          `EACCES: write '${state.path}' (/proc virtual view is read-only)`,
        );
      }
      return base.write(fd, buffer, offset, length, position);
    },
    fstat(fd) {
      const entry = procEntryOf(fd);
      if (entry !== undefined) {
        const state = entry.handle as ProcFdState;
        return makeStats(S_IFREG | 0o444, {
          size: state.content.byteLength,
          blocks: Math.ceil(state.content.byteLength / 512),
          ino: fd,
        });
      }
      return base.fstat(fd);
    },
    stat(path, follow) {
      if (!isProcPath(path)) return base.stat(path, follow);
      const route = routeProcPath(path);
      if (route === null) return base.stat(path, follow);
      stats.statCalls += 1;
      /** 进程目录/进程相关路径先确认 pid 还在快照里（别把退出进程 stat 成存在）。 */
      const requirePid = (pid: number): void => {
        const snapshot = ensureStats();
        if (!snapshot.pids.includes(pid)) throw fsError("ENOENT", "stat", path);
      };
      switch (route.kind) {
        case "proc-root":
          return DIR_STATS;
        case "pid-dir":
        case "pid-task-dir":
          requirePid(route.pid);
          return DIR_STATS;
        case "pid-task-tid-dir": {
          requirePid(route.pid);
          const detail = detailOf(route.pid);
          if (!detail.threads.has(route.tid)) throw fsError("ENOENT", "stat", path);
          return DIR_STATS;
        }
        case "pid-stat": {
          const text = pidStatOf(route.pid);
          return makeStats(S_IFREG | 0o444, { size: text.length, ino: route.pid });
        }
        case "pid-task-tid-syscall": {
          const detail = detailOf(route.pid);
          const syscall = detail.threads.get(route.tid);
          if (syscall === undefined || syscall === null) throw fsError("ENOENT", "stat", path);
          return makeStats(S_IFREG | 0o444, { size: syscall.length, ino: route.tid });
        }
        case "pid-fd0":
          return fdStats(fd0Of(route.pid), follow);
        default:
          return base.stat(path, follow);
      }
    },
    /**
     * 批量 stat：`/proc` 的虚拟路径走自己的 `stat`（capd 不认识这些视图），其余**整批**
     * 交给 base（一次往返）。只让"批量"少几次往返，不改变 /proc 的语义。
     */
    statv(paths, follow) {
      const out: FsStatBatchItem[] = new Array(paths.length);
      const rest: FsBatchSlot[] = [];
      paths.forEach((path, index) => {
        if (isProcPath(path) && routeProcPath(path) !== null) {
          try {
            out[index] = { stats: host.stat(path, follow) };
          } catch (error) {
            out[index] = { code: errnoOf(error) };
          }
          return;
        }
        rest.push({ index, path });
      });
      fillStatBatch(out, base, rest, follow);
      return out;
    },
    /** 批量读整文件：`/proc` 虚拟路径逐条读，其余整批交给 base。 */
    readv(paths) {
      const out: FsReadBatchItem[] = new Array(paths.length);
      const rest: FsBatchSlot[] = [];
      paths.forEach((path, index) => {
        if (isProcPath(path) && routeProcPath(path) !== null) {
          try {
            out[index] = { content: readWholeFile(host, path) };
          } catch (error) {
            out[index] = { code: errnoOf(error) };
          }
          return;
        }
        rest.push({ index, path });
      });
      fillReadBatch(out, base, rest);
      return out;
    },
    fchmod(fd, mode) {
      const entry = procEntryOf(fd);
      if (entry !== undefined) throw fsError("EACCES", "fchmod", procPathOf(entry));
      base.fchmod(fd, mode);
    },
    fchown(fd, uid, gid) {
      const entry = procEntryOf(fd);
      if (entry !== undefined) throw fsError("EACCES", "fchown", procPathOf(entry));
      base.fchown(fd, uid, gid);
    },
    ftruncate(fd, length) {
      const entry = procEntryOf(fd);
      if (entry !== undefined) throw fsError("EACCES", "ftruncate", procPathOf(entry));
      base.ftruncate(fd, length);
    },
    fsync(fd) {
      if (procEntryOf(fd) !== undefined) return;
      base.fsync(fd);
    },
    fdatasync(fd) {
      if (procEntryOf(fd) !== undefined) return;
      base.fdatasync(fd);
    },
    mkdir(path, mode, recursive) {
      base.mkdir(path, mode, recursive);
    },
    rmdir(path) {
      base.rmdir(path);
    },
    unlink(path) {
      base.unlink(path);
    },
    rename(from, to) {
      base.rename(from, to);
    },
    readdir(path) {
      if (!isProcPath(path)) return base.readdir(path);
      const route = routeProcPath(path);
      if (route === null) return base.readdir(path);
      if (route.kind === "proc-root") {
        stats.readdirCalls += 1;
        const snapshot = ensureStats();
        return [...snapshot.pids]
          .sort((a, b) => a - b)
          .map((pid): FsDirent => ({ name: String(pid), type: DIRENT_DIR }));
      }
      if (route.kind === "pid-task-dir") {
        stats.readdirCalls += 1;
        return taskTidsOf(route.pid).map((tid): FsDirent => ({
          name: String(tid),
          type: DIRENT_DIR,
        }));
      }
      return base.readdir(path);
    },
    realpath(path) {
      if (!isProcPath(path)) return base.realpath(path);
      const route = routeProcPath(path);
      if (route === null) return base.realpath(path);
      // 目录/虚拟文件的真实路径就是它自己（fd/0 是符号链接，交给 base 解析）。
      if (route.kind === "pid-fd0") return base.realpath(path);
      return normalizeProcPath(path);
    },
    readlink(path) {
      if (!isProcPath(path)) return base.readlink(path);
      const route = routeProcPath(path);
      if (route === null) return base.readlink(path);
      if (route.kind === "pid-fd0") {
        stats.readlinkCalls += 1;
        const link = fd0Of(route.pid).link;
        if (link === null) throw fsError("ENOENT", "readlink", path);
        return link;
      }
      return base.readlink(path);
    },
    symlink(target, path, type) {
      base.symlink(target, path, type);
    },
    link(existing, next) {
      base.link(existing, next);
    },
    chmod(path, mode) {
      base.chmod(path, mode);
    },
    chown(path, uid, gid) {
      base.chown(path, uid, gid);
    },
    utimes(path, atime, mtime) {
      base.utimes(path, atime, mtime);
    },
    futimes(fd, atime, mtime) {
      const entry = procEntryOf(fd);
      if (entry !== undefined) throw fsError("EACCES", "futimes", procPathOf(entry));
      base.futimes(fd, atime, mtime);
    },
    flock(fd, op) {
      const entry = procEntryOf(fd);
      if (entry !== undefined) throw fsError("EACCES", "flock", procPathOf(entry));
      base.flock?.(fd, op);
      if (base.flock === undefined) {
        throw fsError("ENOTSUP", "flock", String(fd), "flock is not available on this filesystem");
      }
    },
    access(path, mode) {
      if (!isProcPath(path)) return base.access(path, mode);
      const route = routeProcPath(path);
      if (route === null) return base.access(path, mode);
      // W_OK / X_OK：虚拟视图没有写权限、也不是可执行文件。
      if ((mode & 0b10) !== 0 || (mode & 0b01) !== 0) throw fsError("EACCES", "access", path);
      // F_OK：用一次 stat 判存在（错误码与真实 fs 一致）。
      host.stat(path, true);
    },
    truncate(path, length) {
      const route = isProcPath(path) ? routeProcPath(path) : null;
      if (route !== null) throw fsError("EACCES", "truncate", path);
      base.truncate(path, length);
    },
    copyFile(from, to, mode) {
      base.copyFile(from, to, mode);
    },
    mkdtemp(prefix) {
      return base.mkdtemp(prefix);
    },
    statfs(path) {
      return base.statfs(path);
    },
    invalidate() {
      statsSnapshot = null;
      fullSnapshot = null;
      details.clear();
      modeError = null;
      fdTable.closeKind("proc");
      stats.mode = mode;
    },
    get stats() {
      return stats;
    },
  };
  attachFdTable(host, {
    get: () => fdTable,
    set: (next) => {
      fdTable = next;
    },
  });
  return host;
}
