/**
 * capd fs 的组合根（barrel）：同步 `FsHost`、异步 `AsyncFsHost`、共享语义与路径解析的统一出口。
 * 实现按 fs 的模块布局拆在 `src/fs/` 下：
 *
 * - `fs/semantics.ts`：两条 lane 共用的 fs 语义（错误形状、`stat`/`statv`/`readv` 载荷、预取句柄）；
 * - `fs/path-resolve.ts`：唯一的路径解析流水线（cwd → `/proc/self` → 树别名 → backing 判定）；
 * - `fs/sync-transport.ts`：同步 `FsHost`（SAB 同步 lane 的 op → 请求 / 响应 → Node 对象）；
 * - `fs/async-transport.ts`：异步 `AsyncFsHost`（批量 `/statv`+`/readv` 预取、并发闸门）；
 * - `fs/fd-table.ts`：运行时唯一的一张 fd 表。
 *
 * 本文件只做 re-export，公开名字与拆分前一致，外部导入者不用改。数据流仍是：
 * Node 的 fs binding → capability 通道 → guest 里的 capd；同步 lane 用 `sync(op, params, body)`，
 * 异步 lane 用 `request(...)`，测试里可换成任意后端。
 */

export {
  asyncFsStatsSnapshot,
  benchFsLane,
  capabilityStats,
  isCapabilityTimeout,
  percentileOf,
  resetCapabilityStats,
  type AsyncFsStatsSnapshot,
  type CapabilityStats,
  type CapabilitySyncTransport,
  type FsLaneBenchFsModule,
  type FsLaneBenchOptions,
  type FsLaneBenchResult,
  type FsStatFs,
  type FsStatFsExtras,
} from "./fs/semantics.ts";
export { createCapdFsHost } from "./fs/sync-transport.ts";
export {
  createAsyncCapdFsHost,
  type AsyncCapdFsHostOptions,
  type AsyncFsHost,
} from "./fs/async-transport.ts";
export type { AsyncFsLocalRoute } from "./fs/path-resolve.ts";
