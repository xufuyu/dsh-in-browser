/**
 * Node 侧装配入口（与浏览器无关，可在 Node 里用宿主 fs 跑测试/探针）：
 * 构造 FsHost、加载内建模块 bundle、建立 `NodeRuntime` 与用户代码 `ModuleLoader`，
 * 并把 `node:module`/PTY/`worker_threads` 接到真实现或诚实失败的假面上。
 *
 * 产品启动**不再**走这里：DSH 只作为 guest 子进程由 `createChildRuntime` 跑
 * （见 `runtime-host.ts`）；这份装配与子运行时共用同一套 fs 栈（capd → 树 overlay →
 * proc → stdio），供测试夹具、宿主 transport 与镜像探针使用。
 */
import type { LibIndex, LibParts } from "./bundle.ts";
import {
  asyncFsStatsSnapshot,
  benchFsLane,
  createAsyncCapdFsHost,
  createCapdFsHost,
  resetCapabilityStats,
} from "./fs-capd.ts";
import { createVmProcessHost } from "./process-vm.ts";
import type { AsyncFsHost, CapabilitySyncTransport } from "./fs-capd.ts";
import { registerPtyShim } from "./native-shims.ts";
import type { NodePtyBackend } from "./pty-shim.ts";

import { createWorkerThreadsModule, type WorkerThreadsRuntime } from "./worker-threads.ts";
import { createProcFsHost, type ProcFsOptions } from "./proc-fs.ts";
import {
  createOverlayFsHost,
  createTreeFsHost,
  normalizeAbsolute,
  type FsAlias,
  type TreeVolume,
} from "./fs-tree.ts";
import { createTreeLocalRoute, type TreeLocalRoute } from "./fs-local-route.ts";
import { FdTable } from "./fs/fd-table.ts";
import { createNodeRuntime, type NodeRuntime } from "./index.ts";
import { ModuleLoader } from "./module-loader.ts";

export interface RuntimeAssets {
  readonly index: LibIndex;
  readonly bytes: Uint8Array;
}

export interface AssembleRuntimeOptions {
  readonly transport: CapabilitySyncTransport;
  readonly assets: RuntimeAssets;
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly argv?: readonly string[];
  readonly platform?: string;
  readonly arch?: string;
  /** 把 `process`/`Buffer` 装到全局（浏览器 Worker 里必需）。 */
  readonly installGlobals?: boolean;
  /**
   * 线程模式：`process.threadId`/`isMainThread` 与 `internalBinding('worker')` 都报告线程身份。
   * 线程 Worker 里 `process.exit()` 只结束线程（由线程入口捕获退出信号）。
   */
  readonly thread?: { readonly threadId: number };
  /**
   * 真线程版 `node:worker_threads`：传了就注册这个模块（线程 Worker / 宿主主机）；
   * 不传保持旧的虚拟实现（测试夹具/探针）。见 `worker-threads.ts`。
   */
  readonly workerThreads?: WorkerThreadsRuntime;
  /** 进程 stdout/stderr 的落点（DSH 的启动日志/launch token 从 stdout 来）。 */
  readonly stdout?: {
    write(chunk: string | Uint8Array): unknown;
    isTTY?: boolean;
    columns?: number;
  };
  readonly stderr?: {
    write(chunk: string | Uint8Array): unknown;
    isTTY?: boolean;
    columns?: number;
  };
  /**
   * `/opt/dsh` 的宿主侧只读树：命中前缀的路径直接读 Worker 内存里的容器，不经过 capd。
   * DSH 启动期的 fs 探测几乎全落在这棵树上，走本地 Map 才不至于被每次往返拖慢。
   * `aliases` 把宿主侧软链路径（`$DSH_HOME/.../node_modules/<官方 scope>`）也归到树里，
   * 否则从 profile 目录出发的模块解析会整条绕过树。
   */
  readonly tree?: {
    readonly mountPath: string;
    readonly volume: TreeVolume;
    readonly aliases?: readonly FsAlias[];
  };
  /**
   * 真 PTY 后端：node-pty 的 `spawn` 转给 VM 的 unkernel Pty。
   * 不传 = 失败（`NodePtyUnavailableError`）。宿主通常用 {@link setDefaultPtyBackend}
   * 注入；这里显式传的优先级更高（探针/测试）。
   */
  readonly ptyBackend?: NodePtyBackend;
  /**
   * `/proc` 虚拟视图：终端 inspector 的高频探测走 capd 批量快照。
   * `false` = 关闭（探针/单测/宿主 fs 后端不需要）。默认开启。
   */
  readonly proc?: false | ProcFsOptions;
}

export interface RuntimeSmoke {
  readonly path: string;
  readonly hash: string;
  readonly packageJsonBytes: number;
}

export interface AssembledRuntime {
  readonly runtime: NodeRuntime;
  readonly loader: ModuleLoader;
  /**
   * 真异步 fs 宿主（`fs.promises` 走它）；`undefined` = 当前传输没有异步 lane，
   * promise 形态退回"microtask 包同步"的实现（探针 / 宿主 fs 单测）。
   */
  readonly asyncFs?: AsyncFsHost;
  smoke(): RuntimeSmoke;
}

/**
 * 进程级的默认 PTY 后端（单例）：宿主在创建 bootstrap 之前注入一次，node-runtime
 * 不需要知道"当前是哪个应用"。`AssembleRuntimeOptions.ptyBackend` 仍然优先。
 * 不设置 = 失败（`NodePtyUnavailableError`）。
 */
let defaultPtyBackend: NodePtyBackend | undefined;

/** 设置/清除默认 PTY 后端（宿主在创建 bootstrap 之前调用）。 */
export function setDefaultPtyBackend(backend: NodePtyBackend | undefined): void {
  defaultPtyBackend = backend;
}

/**
 * `process.kill` 的 capd 实现：`sync("kill", {pid, signal})` → VM → capd `/kill`。
 * 失败抛出真实错误（ESRCH/EPERM/EINVAL），不把"杀不掉"伪装成布尔；`pid` 可为负（进程组）。
 * capd 的 `/kill` 按 `parse_signal` 解析 1..64，signal 0 返回 EINVAL——这里不伪造成功。
 * 本进程自己的 pid 直接返回 true，不把数字转发给 guest。
 */
function createCapdKillHost(
  transport: CapabilitySyncTransport,
  selfPid: () => number,
): (pid: number, signal?: number | string) => boolean {
  return (pid, signal) => {
    if (pid === selfPid()) return true;
    const params: Record<string, unknown> = { pid };
    // capd 的 /kill 同时接受信号名（SIGINT）与数字（2）；数字 0 也原样透传，由 capd 决定语义。
    if (signal !== undefined) params.signal = typeof signal === "number" ? String(signal) : signal;
    transport.sync("kill", params);
    return true;
  };
}

/**
 * 异步 fs 宿主的本地只读树路由：与同步 lane 的 `createOverlayFsHost` 同一套规则
 * （挂载点下、别名前缀、挂载链祖先都归树），否则 `fs.promises` 会绕回 capd，比同步路径更慢。
 * 这里另建一个 tree host 实例：共享同一个 `TreeVolume`，只有 fd 表独立，不额外占内存。
 */
function createAsyncLocalRoute(tree: AssembleRuntimeOptions["tree"]): TreeLocalRoute | undefined {
  if (tree === undefined) return undefined;
  return createTreeLocalRoute({
    mountPath: tree.mountPath,
    host: createTreeFsHost(tree.volume, normalizeAbsolute(tree.mountPath)),
    ...(tree.aliases === undefined ? {} : { aliases: tree.aliases }),
  });
}

export function assembleRuntime(options: AssembleRuntimeOptions): AssembledRuntime {
  // 父侧运行时（探针/宿主 transport/测试）同样只有一张 fd 表；tag 用默认 1。
  const fdTable = new FdTable();
  const capdFs = createCapdFsHost(options.transport, fdTable);
  const treeFs =
    options.tree === undefined
      ? undefined
      : createTreeFsHost(options.tree.volume, options.tree.mountPath, fdTable);
  const rawHost =
    options.tree === undefined || treeFs === undefined
      ? capdFs
      : createOverlayFsHost(options.tree.mountPath, treeFs, capdFs, options.tree.aliases, fdTable);
  // `/proc` 虚拟视图**在最外层**：终端 inspector 的 readdir/stat/readlink 走 capd 的
  // 批量快照（TTL 100/50 ms），缓存独立，数据盘写操作不会影响它。
  const procHost =
    options.proc === false
      ? undefined
      : createProcFsHost(rawHost, options.transport, options.proc ?? {}, fdTable);
  const fsHost = procHost ?? rawHost;
  // 诊断入口（只读计数）：e2e 从 DSH Worker 读终端 inspector 每轮打了多少次 capd、耗时多少，
  // 用来验证 /proc 快照把 N 次往返压成 1 次。
  if (procHost !== undefined) {
    (globalThis as { __dshwebProcStats?: () => unknown }).__dshwebProcStats = () =>
      (procHost as { readonly stats?: unknown }).stats;
  }
  // 真异步 fs（fs.promises）：只有传输层带异步 fetch 时才装，否则 binding 退回
  // "microtask 包同步"（探针/宿主 fs 单测行为不变）。挂到最外层 fsHost 上，
  // binding 由 `createFsBinding(host.fs)` 建，拿到的就是这一个对象；属性不可枚举。
  const localRoute = createAsyncLocalRoute(options.tree);
  let asyncFs: AsyncFsHost | undefined;
  if (typeof options.transport.request === "function") {
    asyncFs = createAsyncCapdFsHost(options.transport, {
      fdTable,
      cwd: () => options.cwd,
      selfPid: () => runtimePid,
      ...(treeFs === undefined ? {} : { treeHost: treeFs }),
      ...(procHost === undefined ? {} : { procHost }),
      ...(localRoute === undefined ? {} : { local: localRoute.route, localLink: localRoute.link }),
    });
  }
  // 诊断入口（等价于 `__dshwebModuleStats`）：e2e 从 DSH Worker 读异步/同步 lane 的 p50、
  // 批量命中率与心跳基准。不参与控制流；没装异步宿主时计数为 0。
  (globalThis as { __dshwebAsyncFsStats?: () => unknown }).__dshwebAsyncFsStats = () => ({
    ...asyncFsStatsSnapshot(),
    asyncLane: asyncFs !== undefined,
  });
  (globalThis as { __dshwebAsyncFsReset?: () => void }).__dshwebAsyncFsReset = () => {
    resetCapabilityStats();
  };
  const parts: LibParts = { index: options.assets.index, bytes: options.assets.bytes };
  /** 运行时建好后才知道自己的合成 pid（`process.pid`）；kill 宿主用它排掉"杀自己"。 */
  let runtimePid = 1;
  const runtime = createNodeRuntime({
    parts,
    process: {
      version: options.assets.index.version,
      platform: options.platform ?? "linux",
      ...(options.arch === undefined ? {} : { arch: options.arch }),
      cwd: () => options.cwd,
      env: options.env,
      ...(options.thread === undefined
        ? {}
        : { threadId: options.thread.threadId, isMainThread: false }),
      ...(options.argv === undefined ? {} : { argv: [...options.argv] }),
      ...(options.stdout === undefined ? {} : { stdout: options.stdout }),
      ...(options.stderr === undefined ? {} : { stderr: options.stderr }),
      // process.kill 映射到 guest（终端 inspector 的前台进程组信号）。
      kill: createCapdKillHost(options.transport, () => runtimePid),
    },
    ...(options.installGlobals === undefined ? {} : { installGlobals: options.installGlobals }),
    ...(options.thread === undefined
      ? {}
      : { worker: { threadId: options.thread.threadId, isMainThread: false } }),
    fs: fsHost,
    ...(asyncFs === undefined ? {} : { asyncFs }),
    childProcess: { host: createVmProcessHost(options.transport) },
  });
  runtimePid = runtime.process.pid;
  // 诊断入口：在 DSH Worker 自己的事件循环里跑一次并发 readFile 基准
  // （异步 lane vs "microtask 包同步"），只在被显式调用时写 /tmp 临时文件，不参与启动。
  (
    globalThis as { __dshwebAsyncFsBench?: (benchOptions?: unknown) => Promise<unknown> }
  ).__dshwebAsyncFsBench = (benchOptions?: unknown) =>
    benchFsLane(runtime.require("node:fs") as never, (benchOptions ?? {}) as never);

  const path = runtime.require("node:path") as {
    join(...segments: string[]): string;
    dirname(value: string): string;
    resolve(...segments: string[]): string;
    isAbsolute(value: string): boolean;
  };

  // 加载器 options 单独存一份（异步边可能再建独立 loader）。
  const loaderOptions = {
    fs: fsHost,
    path,
    als: runtime.als,
    builtinRequire: runtime.require,
    process: runtime.process,
    // 容器索引：树内文件的 format/预降级结果直接可用，免运行期 acorn（见 module-loader 的 stats）。
    ...(options.tree === undefined ? {} : { tree: options.tree }),
  };
  const loader = new ModuleLoader(loaderOptions);
  runtime.setModuleLoader(loader);
  // 诊断入口（只读计数，不改行为）：e2e/Playwright 可以直接从 Worker 里取。
  (globalThis as { __dshwebModuleStats?: () => unknown }).__dshwebModuleStats = () => loader.stats;
  // `node-pty` 是原生模块（pty.node），浏览器里加载不了：装一个纯 JS 假面，把失败
  // 变成可行动的错，而不是 native 加载噪声。传了真后端就转给 VM 的 unkernel Pty，
  // 没传则诚实失败（探针/单测/默认）。
  const ptyBackend = options.ptyBackend ?? defaultPtyBackend;
  registerPtyShim(loader, ptyBackend === undefined ? {} : { backend: ptyBackend });

  // `node:worker_threads`：真线程需要宿主注入 spawner/端口工厂。宿主路径（子运行时）由
  // node-host-worker 注入真模块；assembleRuntime 是测试夹具/探针/宿主 transport 的入口，
  // 没有线程宿主，注册"诚实不可用"的模块（Worker 构造抛 ERR_THREAD_SPAWN_UNSUPPORTED），
  // 不退回同线程虚拟执行。
  const workerThreadsModule =
    options.workerThreads === undefined
      ? createWorkerThreadsModule({
          isMainThread: true,
          threadId: 0,
          threadName: "MainThread",
          workerData: null,
          parentPort: null,
        })
      : createWorkerThreadsModule(options.workerThreads);
  loader.registerVirtual("node:worker_threads", workerThreadsModule);
  loader.registerVirtual("worker_threads", workerThreadsModule);

  return {
    runtime,
    loader,
    ...(asyncFs === undefined ? {} : { asyncFs }),
    smoke(): RuntimeSmoke {
      const crypto = runtime.require("node:crypto") as {
        createHash(name: string): { update(value: string): { digest(encoding: string): string } };
      };
      const fs = runtime.require("node:fs") as { readFileSync(path: string): Uint8Array };
      const target = path.join(options.cwd, "package.json");
      const bytes = fs.readFileSync(target);
      return {
        path: target,
        hash: crypto.createHash("sha256").update("dshweb").digest("hex"),
        packageJsonBytes: bytes.length,
      };
    },
  };
}

/**
 * 线程模式的装配：`assembleRuntime` + 线程身份 + 全局安装。
 *
 * 浏览器里由 `node-thread-worker.ts` 在 init 帧后调用；单测里可以直接在 Node 线程里跑。
 */
export function assembleThreadRuntime(
  options: AssembleRuntimeOptions & { readonly threadId: number },
): AssembledRuntime {
  if (!Number.isInteger(options.threadId) || options.threadId <= 0) {
    throw Object.assign(
      new Error(`invalid thread id: ${String(options.threadId)} (threads start at 1)`),
      { code: "EINVAL" },
    );
  }
  return assembleRuntime({
    ...options,
    installGlobals: options.installGlobals ?? true,
    thread: { threadId: options.threadId },
  });
}
