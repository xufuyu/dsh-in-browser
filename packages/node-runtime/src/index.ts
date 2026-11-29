/**
 * 浏览器里的 Node 运行时：目标版本 Node 的 `lib/**` 源码 + `primordials` + binding 假面 +
 * CJS 加载器 + 最小 `process`。这一层不实现第二套标准库，只补运行环境。
 */
import { createBindings, type BindingRegistry } from "./bindings.ts";
import { createActivityTracker, type ActivityTracker } from "./activity.ts";
import { LibBundle, type LibParts } from "./bundle.ts";
import { BuiltinLoader, loadPrimordials, type RequireFn } from "./loader.ts";
import { createProcess, type ProcessHost, type ProcessShim } from "./process.ts";
import type { FsHost } from "./fs-host.ts";
import type { AsyncFsHost } from "./fs-capd.ts";
import { createNativeOverrides } from "./native-shims.ts";
import { createAmbientStore, type AmbientStore } from "./als.ts";
import { createCryptoShim } from "./crypto-shim.ts";
import { createModuleShim } from "./module-shim.ts";
import { createNodeAddonShim } from "./addon-shim.ts";
import { createV8Shim } from "./v8-shim.ts";
import { createZlibShim } from "./zlib-shim.ts";
import { createTlsShim } from "./tls-shim.ts";
import { createVmShim } from "./vm-shim.ts";
import { createProcessShim } from "./process-shim.ts";
import { installNodeWebGlobals } from "./web-globals.ts";
import { installNodeFetchGlobals, hostFetchOf } from "./fetch-globals.ts";
import { installHttpFetchFallback } from "./net/http-fetch.ts";
import type { ProcessHost as ChildProcessHost } from "./process-capd.ts";
import type { ModuleLoader } from "./module-loader.ts";
import { toFileUrl } from "./module-loader.ts";

/**
 * 随 Node 24.22.3 一起 vendored 的 amaro 版本（`process.versions.amaro` 的真实值）。
 * `internal/util` 只看这个字段是否存在来决定 TypeScript 能力是否可用。
 */
const AMARO_VERSION = "1.1.11";

/** 给加载器返回的命名空间对象打 `[object Module]` 标记（vm 的默认 import 结果识别用）。 */
function tagModuleNamespace(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (Object.prototype.toString.call(record) === "[object Module]") return record;
  try {
    Object.defineProperty(record, Symbol.toStringTag, {
      value: "Module",
      configurable: true,
    });
  } catch {
    // 对象不可扩展时保持原样：调用方拿到普通对象，至少内容正确。
  }
  return record;
}

/**
 * 给 `internal/timers` 接上 timer/check 阶段：JS-only 运行时没有 libuv 原生驱动，
 * 不补的话 `timers/promises` 的 `setImmediate()` 返回的 Promise 永远不 settle。
 * 这是 Node 内建模块的通用语义，不属于某个应用的平台差异。
 */
function installTimerPhases(loader: BuiltinLoader, bindings: BindingRegistry): void {
  const diagnostics: { installed: boolean; error?: string } = {
    installed: false,
  };
  try {
    const internalTimers = loader.load("internal/timers") as {
      getTimerCallbacks(runNextTicks: () => void): {
        processImmediate(): void;
        processTimers(now: number): number;
      };
    };
    const taskQueues = loader.load("internal/process/task_queues") as {
      setupTaskQueue(): { runNextTicks(): void };
    };
    // `runNextTicks` 只从 setupTaskQueue 的返回值拿（模块本身只导出函数，不导出它）。
    // 它内部走 JS 的 nextTick 队列；`setTickCallback` 在我们的 binding 里是 no-op，
    // 但 `runNextTicks` 自己会检查 tickInfo 并抽干队列，够用。
    const { runNextTicks } = taskQueues.setupTaskQueue();
    const { processImmediate, processTimers } = internalTimers.getTimerCallbacks(runNextTicks);
    (
      bindings("timers") as {
        setupTimers(immediate: () => void, timer: (now: number) => number): void;
      }
    ).setupTimers(processImmediate, processTimers);
    diagnostics.installed = true;
  } catch (error) {
    diagnostics.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    // 不静默：timers 语义退化会表现成"某些 Promise 永远不 resolve"，留痕便于 e2e/探针断言。
    console.error(
      `[node-runtime] failed to install timer phases (timers/promises setImmediate will hang): ${diagnostics.error}`,
    );
  }
  (globalThis as { __dshwebTimerPhases?: unknown }).__dshwebTimerPhases = diagnostics;
}

export { LibBundle, type LibIndex, type LibParts } from "./bundle.ts";
export { createBindings, type BindingRegistry } from "./bindings.ts";
export { BuiltinLoader, loadPrimordials, type RequireFn } from "./loader.ts";
export {
  lowerModule,
  TRANSFORM_VERSION,
  type TransformOptions,
  type TransformResult,
} from "./transform.ts";
export { stripHashBang } from "./ast.ts";
export {
  ThreadHost,
  browserWorkerThreadEndpoint,
  type BrowserWorkerLike,
  type HostThread,
  type ThreadStdioEvent,
  type ThreadEndpoint,
  type ThreadExit,
  type ThreadHostOptions,
  type ThreadHostStats,
  type ThreadSpawnInit,
  type ThreadSpawner,
} from "./thread-host.ts";
export {
  createNodeWorkerClass,
  type CreateWorkerClassOptions,
  type NodeWorker,
  type NodeWorkerOptions,
  type WorkerThreadSpawner,
} from "./node-worker.ts";
export {
  installRuntimeExtensions,
  type RuntimeExtension,
  type RuntimeExtensionContext,
} from "./runtime-extension.ts";
export {
  createThreadService,
  type ThreadService,
  type ThreadServiceOptions,
  type ThreadServicePortPair,
} from "./thread-service.ts";
export {
  createRemoteThreadHost,
  createRemoteWorkerClass,
  type RemoteThreadChildChannel,
  type RemoteThreadChildMessage,
  type RemoteThreadHandle,
  type RemoteThreadHost,
  type RemoteThreadHostOptions,
  type RemoteThreadParentMessage,
  type RemoteThreadSpawn,
  type RemoteThreadSpawnRequest,
  type RemoteWorker,
  type RemoteWorkerClassOptions,
} from "./remote-threads.ts";
export {
  createWorkerThreadsModule,
  type WorkerThreadsModule,
  type WorkerThreadsRuntime,
} from "./worker-threads.ts";
export {
  bootstrapThreadRuntime,
  parseThreadBootPayload,
  type ThreadBootAssets,
  type ThreadBootPayload,
  type ThreadBootTree,
  type ThreadBootstrap,
  type ThreadBootstrapOptions,
  type ThreadBytes,
  type ParsedThreadBootPayload,
} from "./thread-bootstrap.ts";
export {
  createThreadRuntime,
  browserThreadSelfEndpoint,
  neutralizeWorkerGlobals,
  type BrowserThreadScopeLike,
  type CreateThreadRuntimeOptions,
  type ThreadRunContext,
  type ThreadRuntime,
  type ThreadScriptMain,
  type ThreadSelfEndpoint,
} from "./thread-runtime.ts";
export {
  ThreadExitSignal,
  createThreadProcess,
  serializeThreadEnvironment,
  type ThreadProcess,
  type ThreadProcessOptions,
  type ThreadProcessSource,
} from "./thread-environment.ts";
export {
  browserMessagePortEndpoint,
  type BrowserMessagePortLike,
  createNodeMessageChannel,
  createNodeMessagePort,
  nodeMessagePortEndpoint,
  type MessageListener,
  type MessagePortEndpoint,
  type MessagePortTransfer,
  type NodeMessageChannel,
  type NodeMessagePort,
} from "./node-message-port.ts";
export {
  THREAD_PROTOCOL_VERSION,
  decodeThreadFrame,
  encodeThreadError,
  encodeThreadExit,
  encodeThreadInit,
  encodeThreadMessage,
  encodeThreadReady,
  encodeThreadStdout,
  encodeThreadTerminate,
  type ThreadEnvironment,
  type ThreadFrame,
  type ThreadStdioFrame,
} from "./thread-message-codec.ts";
export { createAmbientStore, createFrameSlot, type AmbientStore, type FrameAccess } from "./als.ts";
export {
  ModuleLoader,
  namespaceOf,
  resolvePackageExports,
  toFileUrl,
  fromFileUrl,
} from "./module-loader.ts";

export type { ModuleLoaderOptions, ModuleLoaderStats, PathModule } from "./module-loader.ts";
export type {
  ModuleHooks,
  ModuleHooksRegistration,
  ModuleLoadContext,
  ModuleLoadHook,
  ModuleLoadResult,
  ModuleResolveContext,
  ModuleResolveHook,
  ModuleResolveResult,
  NextLoad,
  NextResolve,
} from "./module-loader.ts";
export { createProcess, type ProcessHost, type ProcessShim } from "./process.ts";
export { createFsBinding, FSReqCallback, K_USE_PROMISES } from "./fs-binding.ts";
export {
  asyncFsStatsSnapshot,
  benchFsLane,
  capabilityStats,
  createAsyncCapdFsHost,
  createCapdFsHost,
  percentileOf,
  resetCapabilityStats,
  type AsyncCapdFsHostOptions,
  type AsyncFsHost,
  type AsyncFsLocalRoute,
  type AsyncFsStatsSnapshot,
  type CapabilitySyncTransport,
  type FsLaneBenchFsModule,
  type FsLaneBenchOptions,
  type FsLaneBenchResult,
} from "./fs-capd.ts";
export { createCwdFsHost } from "./fs-cwd.ts";
export {
  createProcFsHost,
  type ProcFsHost,
  type ProcFsOptions,
  type ProcFsStats,
} from "./proc-fs.ts";
export {
  createNodePtyBackend,
  createNodePtyShim,
  NODE_PTY_UNAVAILABLE_CODE,
  NodePtyUnavailableError,
  type NodePtyBackend,
  type NodePtyBackendOptions,
  type NodePtyBackendRuntime,
  type NodePtyDisposable,
  type NodePtyExitEvent,
  type NodePtyInboundFrame,
  type NodePtyModule,
  type NodePtyOpenRequest,
  type NodePtyOutboundFrame,
  type NodePtyShimOptions,
  type NodePtySpawnOptions,
  type NodePtyTerminal,
} from "./pty-shim.ts";

export {
  createOverlayFsHost,
  createTreeFsHost,
  encodeTreeBlob,
  isUnderMount,
  normalizeAbsolute,
  parseTreeBlob,
  relativeToMount,
  treeModuleHint,
  TREE_MAGIC,
  TREE_VERSION,
  TREE_VERSION_V1,
  type FsAlias,
  type TreeBlobRecord,
  type TreeEntry,
  type TreeEntryFormat,
  type TreeModuleHint,
  type TreeVolume,
} from "./fs-tree.ts";

export {
  assembleRuntime,
  assembleThreadRuntime,
  setDefaultPtyBackend,
  type RuntimeAssets,
  type AssembledRuntime,
  type AssembleRuntimeOptions,
  type RuntimeSmoke,
} from "./assemble.ts";
export {
  createRuntimeHost,
  decodeRuntimeFrame,
  encodeRuntimeFrame,
  RuntimeFrameError,
  RUNTIME_HOST_VERSION,
  startRuntimeChild,
  type EncodedRuntimeFrame,
  type ChildSpawnOptions,
  type RuntimeBootFailFrame,
  type RuntimeBootFrame,
  type RuntimeChild,
  type RuntimeChildFrame,
  type RuntimeChildOptions,
  type RuntimeChildScope,
  type RuntimeChannelFactory,
  type RuntimeCreditFrame,
  type RuntimeExit,
  type RuntimeExitFrame,
  type RuntimeFrame,
  type RuntimeHello,
  type RuntimeHelloFrame,
  type RuntimeHost,
  type RuntimeHostAssets,
  type RuntimeHostOptions,
  type RuntimeHostTransport,
  type RuntimeMessageEndpoint,
  type RuntimeMessagePort,
  type RuntimeNetworkConfig,
  type RuntimeParentFrame,
  type RuntimeRunResult,
  type RuntimeSignalFrame,
  type RuntimeStartFrame,
  type RuntimeStartOkFrame,
  type RuntimeStartOptions,
  type RuntimeStderrFrame,
  type RuntimeStdinEofFrame,
  type RuntimeStdinFrame,
  type RuntimeStdoutFrame,
  type RuntimeTerminateFrame,
} from "./runtime-host.ts";
// 通用启动原语（无具体应用逻辑）：进程输出适配、启动 URL 捕获、cookie jar。
// 浏览器壳的 launcher 与探针共用；不属于"某个应用"的实现。
export {
  captureServerUrl,
  captureServerUrls,
  createLaunchedProcess,
  createServerUrlCapture,
  CookieJar,
  DEFAULT_OUTPUT_LIMIT_CHARS,
  type CookieJarOptions,
  type CookieRecord,
  type CookieRequestOptions,
  type CreateLaunchedProcessOptions,
  type LaunchedProcess,
  type LaunchedProcessSource,
  type OutputStream,
  type ProcessExit,
  type ServerUrl,
  type ServerUrlCapture,
  type ServerUrlCaptureOptions,
} from "./app-launcher.ts";
export { createNodeWebGlobals, installNodeWebGlobals, type NodeWebGlobals } from "./web-globals.ts";
export {
  encodeWebSocketFrame,
  parseWebSocketFrames,
  WS_OPCODE,
  type WebSocketFrame,
} from "./ws-codec.ts";
export type { FsHost, FsStats, FsDirent } from "./fs-host.ts";

export interface NodeRuntimeOptions {
  readonly parts: LibParts;
  readonly process: ProcessHost;
  readonly Buffer?: unknown;
  /** 宿主文件系统；不传时 `node:fs` 会在加载时明确报未实现。 */
  readonly fs?: FsHost;
  /** 把 `process`/`Buffer` 装到全局（浏览器 Worker 里必需；Node 宿主里要关掉，否则会覆盖真 process）。 */
  readonly installGlobals?: boolean;
  /** 把 `node:child_process` 映射到 guest 里的执行（不传时保持 Node 内置实现会直接失败）。 */
  readonly childProcess?: { readonly host: ChildProcessHost };
  /**
   * 活动句柄计数（事件循环存活语义）。不传时每个 runtime 自建一份；runtime-host 会把
   * 它暴露给 `loadEntry()` 之后的退出判定（有 ref 的 timer/TCP/子进程时不要提前退出）。
   */
  readonly activity?: ActivityTracker;
  /** 已编译的 rustls wasm；不传时 node:tls 不可用。 */
  readonly tlsWasm?: Uint8Array;
  /**
   * 真异步 fs 宿主（`fs.promises`/回调形态走它）。不传时退回"microtask 包同步"。
   */
  readonly asyncFs?: AsyncFsHost;
}

export interface NodeRuntime {
  readonly bundle: LibBundle;
  readonly require: RequireFn;
  readonly process: ProcessShim;
  readonly bindings: BindingRegistry;
  readonly primordials: Record<string, unknown>;
  /** ESM lowering 注入的 `__als`：`aw`/`awIter` 在挂起点恢复上下文。 */
  readonly als: AmbientStore;
  /** 活动句柄计数（timer/net/child_process…）：`loadEntry()` 返回后按它决定是否退出。 */
  readonly activity: ActivityTracker;
  /** 把用户模块加载器接到 `node:module` 的 `createRequire`（打包代码大量使用）。 */
  setModuleLoader(loader: ModuleLoader): void;
}

/** 组装一个 Node 运行时；内建模块按需加载（`require('node:path')` 才解析）。 */
export function createNodeRuntime(options: NodeRuntimeOptions): NodeRuntime {
  const bundle = new LibBundle(options.parts);
  const activity = options.activity ?? createActivityTracker();
  // Node 的内建模块把 `global` 当全局对象用；浏览器里没有这个名字，补一个别名。
  const scope = globalThis as {
    global?: unknown;
    Buffer?: unknown;
    internalBinding?: unknown;
  };
  scope.global ??= globalThis;
  if (options.Buffer !== undefined) scope.Buffer ??= options.Buffer;
  const primordials = loadPrimordials(bundle);
  // createProcess 先于 loader 建；getBuiltinModule 用闭包延迟解析。
  let builtinResolver: ((id: string) => unknown) | undefined;
  const process = createProcess({
    ...options.process,
    getBuiltinModule: (id: string) => {
      if (builtinResolver === undefined) {
        throw Object.assign(
          new Error(`process.getBuiltinModule(${id}) called before the loader is initialized`),
          {
            code: "ERR_UNKNOWN_BUILTIN_MODULE",
          },
        );
      }
      return builtinResolver(id);
    },
  });
  // TypeScript 能力探测面：`internal/util` 在模块加载时读 `process.versions.amaro` 把
  // `noTypeScript` 冻结下来，之后 `assertTypeScript()` 才放行，所以必须在加载
  // internal/util/debuglog 之前设置。只声明 `strip`（pinned Node 无 flag 时的真实值）。
  process.versions.amaro = AMARO_VERSION;
  const capabilityFeatures = (process as unknown as { features?: Record<string, unknown> })
    .features;
  if (capabilityFeatures !== undefined) capabilityFeatures.typescript ??= "strip";
  if (options.installGlobals === true) {
    (scope as { process?: unknown }).process = process;
    // Worker 的 setTimeout/setInterval 返回数字；Node 代码普遍会 `timer.unref()`
    //（api-gateway 的 WS 心跳就直接这么写），所以把定时器包成带 unref/ref 的句柄。
    type NativeSet = (
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => unknown;
    type NativeClear = (handle: unknown) => void;
    /**
     * Node 定时器句柄：带 `unref/ref/hasRef/refresh`，并把"有 ref 的 timer"计入活动句柄：
     * handle 触发/clear/unref 时释放，ref 时重新占用，避免 `loadEntry()` 返回后提前退出。
     */
    const makeTimer = (
      nativeSet: NativeSet,
      nativeClear: NativeClear,
      kind: string,
      repeating: boolean,
    ) => {
      /** 原生 id → 释放活动计数的回调：`clearTimeout(Number(handle))` 也要能释放。 */
      const nativeReleases = new Map<unknown, () => void>();
      return {
        set: (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
          let release: (() => void) | null = activity.ref(kind);
          /** 宿主的原生句柄（Node 宿主是 Timeout，可 unref；浏览器里是数字）。 */
          let native: unknown;
          const releaseActivity = (): void => {
            release?.();
            release = null;
            if (native !== undefined) nativeReleases.delete(native);
          };
          const acquireActivity = (): void => {
            if (release === null) release = activity.ref(kind);
            if (native !== undefined) nativeReleases.set(native, releaseActivity);
          };
          const setNativeRef = (refed: boolean): void => {
            const raw = native as { ref?: () => unknown; unref?: () => unknown } | undefined;
            if (raw === undefined || raw === null || typeof raw !== "object") return;
            if (refed) raw.ref?.();
            else raw.unref?.();
          };
          const handle: {
            id: unknown;
            ref(): typeof handle;
            unref(): typeof handle;
            hasRef(): boolean;
            refresh(): typeof handle;
            [Symbol.toPrimitive](): number;
          } = {
            id: undefined,
            ref: () => {
              acquireActivity();
              setNativeRef(true);
              return handle;
            },
            unref: () => {
              releaseActivity();
              setNativeRef(false);
              return handle;
            },
            hasRef: () => release !== null,
            refresh: () => handle,
            [Symbol.toPrimitive]: () => handle.id as number,
          };
          handle.id = nativeSet(() => {
            // 一次性 timer 触发即释放；setInterval 在 clear/unref 前一直是活动句柄。
            if (!repeating) releaseActivity();
            callback(...args);
          }, ms);
          native = handle.id;
          nativeReleases.set(native, releaseActivity);
          return handle;
        },
        clear: (handle: unknown) => {
          if (typeof handle === "object" && handle !== null) {
            const tracked = handle as { unref?: () => unknown; id?: unknown };
            tracked.unref?.();
            nativeClear(tracked.id);
            return;
          }
          // RxJS 等调用方可能把 handle 强转成数字再 clear；按原生 id 找到活动计数并释放。
          nativeReleases.get(handle)?.();
          nativeReleases.delete(handle);
          nativeClear(handle);
        },
      };
    };
    const timeout = makeTimer(setTimeout as NativeSet, clearTimeout as NativeClear, "timer", false);
    const interval = makeTimer(
      setInterval as NativeSet,
      clearInterval as NativeClear,
      "timer",
      true,
    );
    (scope as { setTimeout?: unknown }).setTimeout = timeout.set;
    (scope as { clearTimeout?: unknown }).clearTimeout = timeout.clear;
    (scope as { setInterval?: unknown }).setInterval = interval.set;
    (scope as { clearInterval?: unknown }).clearInterval = interval.clear;
    // Worker 里没有 Node 的全局 setImmediate；用 setTimeout(0) 实现，保持 clear 语义。
    const immediates = new Set<unknown>();
    (scope as { setImmediate?: unknown }).setImmediate = (
      callback: (...args: unknown[]) => void,
      ...args: unknown[]
    ) => {
      const handle = timeout.set(() => {
        immediates.delete(handle);
        callback(...args);
      }, 0);
      immediates.add(handle);
      return handle;
    };
    (scope as { clearImmediate?: unknown }).clearImmediate = (handle: unknown): void => {
      if (immediates.delete(handle)) timeout.clear(handle);
    };
    // 浏览器原生的 Headers/Request 会按 Fetch 规范丢弃 forbidden headers（Host），
    // Node 不会；DSH 的服务端路由用 `request.headers.get("host")` 做认证，丢了就是 401。
    // 这里按 Node 语义补这两个平台全局（只补服务端路由用到的面，fetch 仍是浏览器的）。
    installNodeWebGlobals(globalThis);
  }
  const bindings = createBindings({
    require: (id: string) => loader.load(id),
    builtinIds: bundle.ids(),
    platform: options.process.platform ?? "linux",
    activity,
    // `internal/bootstrap/realm` 的加载路径：它按 id 要一个已编译好的包装函数。
    compileBuiltin: (id: string) => {
      const source = bundle.source(id);
      if (source === undefined) return undefined;
      return (
        exports: unknown,
        requireFn: unknown,
        moduleObject: unknown,
        proc: unknown,
        internalBindingFn: unknown,
        prim: unknown,
      ) => {
        const factory = new Function(
          "exports",
          "require",
          "module",
          "__filename",
          "__dirname",
          "process",
          "internalBinding",
          "primordials",
          `${source}\n//# sourceURL=node:${id}`,
        );
        factory.call(
          exports,
          exports,
          requireFn,
          moduleObject,
          `node:${id}`,
          "node:",
          proc,
          internalBindingFn,
          prim,
        );
      };
    },
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.asyncFs === undefined ? {} : { asyncFs: options.asyncFs }),
  });
  // `internalBinding` 是全局：有内建模块自己声明同名的局部变量（`internal/util/inspect`），
  // 当包装参数会撞上 "Identifier has already been declared"。
  // `internal/bootstrap/realm` 另外依赖 C++ 注入的 `getInternalBinding`，一起补上。
  scope.internalBinding = bindings;
  (scope as { getInternalBinding?: unknown }).getInternalBinding = bindings;
  const loader = new BuiltinLoader({
    bundle,
    bindings,
    process,
    primordials,
    overrides: createNativeOverrides(),
    ...(options.Buffer === undefined ? {} : { Buffer: options.Buffer }),
  });
  builtinResolver = (id: string) => loader.load(id);
  if (options.installGlobals === true) {
    try {
      const bufferModule = loader.load("buffer") as { Buffer?: unknown };
      if (bufferModule.Buffer !== undefined)
        (scope as { Buffer?: unknown }).Buffer ??= bufferModule.Buffer;
    } catch {
      // buffer 依赖的 binding 缺失时先不装；用到 Buffer 的代码会得到明确的 ReferenceError。
    }
    // Node 的全局 `performance` 是 perf_hooks 的实例，带 undici 需要的
    // `markResourceTiming`；Worker 自带的 `Performance` 没有这些方法，而 undici 在模块
    // 加载期就取它，拿到 undefined 后每次 fetch 收尾都会抛 TypeError。不要给 undici 打补丁：
    // 把 Node 扩展补到现有对象上（保留浏览器 now/timeOrigin 语义），不可扩展时整体替换。
    const installNodePerformance = (): void => {
      const perfHooks = loader.load("perf_hooks") as {
        performance?: { markResourceTiming?: (...args: unknown[]) => unknown };
      };
      const nodePerformance = perfHooks.performance;
      if (typeof nodePerformance?.markResourceTiming !== "function") return;
      const current = (globalThis as { performance?: { markResourceTiming?: unknown } })
        .performance;
      if (current !== undefined && typeof current.markResourceTiming === "function") return;
      const markResourceTiming = nodePerformance.markResourceTiming.bind(nodePerformance);
      try {
        if (current !== undefined) {
          Object.defineProperty(current, "markResourceTiming", {
            value: markResourceTiming,
            writable: true,
            configurable: true,
            enumerable: false,
          });
          return;
        }
      } catch {
        // 宿主 Performance 不可扩展：落到下面的整对象替换。
      }
      Object.defineProperty(globalThis, "performance", {
        value: nodePerformance,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    };
    try {
      installNodePerformance();
    } catch {
      // perf_hooks 加载失败不阻塞启动：只有资源计时观察会退化，业务与工具不受影响。
    }
  }
  let userLoader: ModuleLoader | undefined;
  const publicBuiltins = bundle
    .ids()
    .filter(
      (id) => !id.startsWith("internal/") && !id.startsWith("_") && !id.endsWith("-internal"),
    );
  // Node 的 bootstrap 会调用 `initializeDebugEnv`；我们没有 bootstrap，手动初始化一次，
  // 否则第一次打日志（streams 的 `Readable.on` 就会碰）会拿到 undefined。
  const debuglog = loader.load("internal/util/debuglog") as {
    initializeDebugEnv?: (value?: string) => void;
  };
  debuglog.initializeDebugEnv?.("");
  /**
   * 浏览器 `AbortSignal`/`EventTarget` 与 Node 的 `EventTarget` 不是同一个类。
   *
   * Node 24 的 `events.setMaxListeners(n, ...targets)` 只接受 EventEmitter 或带
   * `Symbol.for("nodejs.event_target")` 的 Node EventTarget；execa 10 在每次 spawn 时都会
   * `setMaxListeners(Infinity, controller.signal)`，而 `AbortController` 是浏览器原生的，
   * 校验直接抛 `ERR_INVALID_ARG_TYPE`（plugin-manager 的 `pnpm view` 检查就是在这里失败的）。
   * 浏览器 EventTarget 自己管理监听器上限，这类 target 作为 no-op 接受；Node 自己的
   * EventEmitter/EventTarget 仍走原校验。
   */
  const patchEventsSetMaxListeners = (events: Record<string, unknown>): void => {
    const original = events.setMaxListeners;
    if (typeof original !== "function") return;
    if ((original as { __dshwebPatched?: boolean }).__dshwebPatched === true) return;
    const nodeTargetSymbol = Symbol.for("nodejs.event_target");
    const patched = function (this: unknown, n?: number, ...targets: unknown[]): unknown {
      const compatible: unknown[] = [];
      let skipped = false;
      for (const target of targets) {
        const candidate = target as Record<PropertyKey, unknown> | null;
        const isBrowserTarget =
          candidate !== null &&
          typeof candidate === "object" &&
          candidate[nodeTargetSymbol] !== true &&
          typeof candidate.addEventListener === "function" &&
          typeof candidate.dispatchEvent === "function";
        if (isBrowserTarget) {
          skipped = true;
          continue;
        }
        compatible.push(target);
      }
      if (compatible.length === 0 && skipped) return undefined;
      return (original as (...args: unknown[]) => unknown).call(this, n, ...compatible);
    };
    (patched as { __dshwebPatched?: boolean }).__dshwebPatched = true;
    events.setMaxListeners = patched;
  };
  try {
    patchEventsSetMaxListeners(loader.load("events") as Record<string, unknown>);
  } catch {
    // events 加载失败不阻塞启动；下游会得到明确的模块错误。
  }
  // 同理：Node 的 `internal/bootstrap/node` 会把 timers 的 processImmediate/processTimers
  // 交给原生驱动；我们没有那段原生驱动，必须自己接（否则 timers/promises 永远不 settle）。
  installTimerPhases(loader, bindings);

  const frame = bindings("async_context_frame") as {
    getContinuationPreservedEmbedderData(): unknown;
    setContinuationPreservedEmbedderData(value: unknown): void;
  };
  loader.setOverride(
    "module",
    createModuleShim({
      getLoader: () => userLoader,
      isBuiltin: (id: string) => id.startsWith("node:") || publicBuiltins.includes(id),
      builtinModules: () => publicBuiltins,
      // `module.stripTypeScriptTypes` 转给 Node 自己的 `internal/modules/typescript`
      // （同一份 vendored lib + amaro）：实现/校验/错误类型都不用重写。
      internalRequire: (id: string) => loader.load(id),
    }),
  );
  // `node:crypto` 在浏览器里没有 OpenSSL：哈希走 @noble/hashes，随机数走 WebCrypto。
  loader.setOverride("v8", createV8Shim());
  loader.setOverride("zlib", createZlibShim({ require: (id: string) => loader.load(id) }));
  if (options.tlsWasm !== undefined) {
    loader.setOverride(
      "tls",
      createTlsShim({
        wasm: options.tlsWasm,
        require: (id: string) => loader.load(id),
        activity,
      }),
    );
  }
  loader.setOverride("vm", createVmShim());
  if ((globalThis as { crypto?: unknown }).crypto !== undefined) {
    loader.setOverride("crypto", createCryptoShim({ require: (id: string) => loader.load(id) }));
  }
  // `child_process` 与网络栈没有依赖：子进程宿主（capd、runtime-host）必须能 fork/exec。
  if (options.childProcess !== undefined) {
    const childProcess = createProcessShim({
      require: (id: string) => loader.load(id),
      host: options.childProcess.host,
      activity,
    });
    loader.setOverride("child_process", childProcess.api);
  }
  // Node 语义的 fetch（树内 undici）→ node:net/node:tls → NetworkRouter → wisp；
  // 没有 wisp 时自动回退到浏览器 fetch。只装在子运行时的全局上（页面/DSH Worker 自己
  // 加载运行时资产的 fetch 必须保持浏览器原生）。
  //
  // **必须放在所有 `setOverride` 之后**：`installHttpFetchFallback` 会加载 `node:https`，而
  // `node:https` 在加载时就 `require("node:tls")` 并缓存结果。早于 tls 覆盖装它，https 拿到
  // 的是真 `node:tls`（内部 `SecureContext` 是诚实报错的桩），于是所有 `https.request` 都报
  // "no TLS implementation"，而同一进程里的 `tls.connect` 却是好的。
  if (options.installGlobals === true) {
    // `hostFetch` 必须在这里取（安装之后 `globalThis.fetch` 就是这个包装），并且绑定到它的
    // 全局——裸引用调用在 Worker 上会抛 `Illegal invocation`，回退一条都走不通。
    const hostFetch = hostFetchOf(globalThis);
    try {
      installNodeFetchGlobals({
        require: (id: string) => loader.load(id),
        scope: globalThis,
        ...(hostFetch === null ? {} : { hostFetch }),
        log: (message: string) => console.log(message),
      });
    } catch {
      // undici 加载失败时保持宿主 fetch：网络会退回浏览器语义，但不阻塞启动。
    }
    if (hostFetch !== null) {
      try {
        // `http.request`/`https.request` 的同一套回退：没有 wisp 时用宿主 fetch 合成响应。
        installHttpFetchFallback({ require: (id: string) => loader.load(id), fetch: hostFetch });
      } catch {
        // 回退装不上只影响"无 wisp 的 http 客户端"，不影响正常路径。
      }
    }
  }
  const als = createAmbientStore({
    get: () => frame.getContinuationPreservedEmbedderData(),
    set: (value: unknown) => frame.setContinuationPreservedEmbedderData(value),
  });
  return {
    bundle,
    require: loader.require,
    process,
    bindings,
    primordials,
    als,
    activity,
    setModuleLoader: (loader: ModuleLoader) => {
      userLoader = loader;
      // DSH 的插件加载器在构造时就会用这个 addon 取 Node 内部模块面。
      const addonShim = createNodeAddonShim(loader);
      loader.registerVirtual("node-addon-require-builtin", addonShim);
      // `requireInternal()` 在带 `--expose-internals` 时**优先**直接 `require` 内部模块：
      // 把它也指到同一个门面，两条路才会都用我们的 job cache（否则 cordis 会拿到 Node 那个
      // 空 loader，HMR 误判"没有模块变化"）。
      loader.registerVirtual("internal/modules/esm/loader", addonShim.loader);
      // vm 的 `USE_MAIN_CONTEXT_DEFAULT_LOADER` → 用户加载器（动态 import 边）。必须是全局：
      // vm-shim 与加载器没有构造依赖；回调带完整 parentURL（含 query），加载器据此跑
      // registerHooks。PTC 的 AsyncFunction 求值器靠 parentURL 里的 `?<identity>` 识别自己。
      (globalThis as { __dshwebVmDefaultImport?: unknown }).__dshwebVmDefaultImport = (
        specifier: string,
        options?: {
          attributes?: Readonly<Record<string, string>>;
          parentURL?: string;
        },
      ) => {
        const parentUrl = options?.parentURL ?? toFileUrl(`${process.cwd()}/[eval]`);
        const loaded = loader.loadFromUrl(specifier, parentUrl);
        return loaded instanceof Promise
          ? loaded.then((value) => tagModuleNamespace(value))
          : tagModuleNamespace(loaded);
      };
    },
  };
}

// 真网络（guest 桥 / wisp）的 node 侧装配面：宿主在 capd 数据端口或 wisp 就绪后调用
// `installNetworkRouter(createNetworkRouter({ guest, external }))`，`node:net` 与
// `dns.lookup` 自动走这条路由；不安装时保持 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`。
export {
  createCapdTransport,
  type CapdControlPlane,
  type CapdControlRequest,
  type CapdControlResponse,
  type CapdDataChannel,
  type CapdDataOpen,
  type CapdListener,
  type CapdTcpStats,
  type CapdTransport,
  type CapdTransportOptions,
  type CapdTransportStats,
} from "./net/capd-transport.ts";
export { createCapdCapabilityControl, type CapdCapabilityClient } from "./net/capd-control.ts";
export {
  createMessageDataOpen,
  type MessageDataFrame,
  type MessageDataOpenOptions,
  type MessageDuplex,
  type MessageDuplexHandlers,
  type MessagePortLike,
} from "./net/capd-message-channel.ts";
export {
  createNetworkRouter,
  getActiveNetworkRouter,
  installNetworkRouter,
  isLoopbackAddress,
  uninstallNetworkRouter,
  type ListenerTransport,
  type NetListenOptions,
  type NetworkRouter,
  type NetworkRouterOptions,
  type RouteKind,
} from "./net/router.ts";
export {
  TransportError,
  isTransportError,
  transportError,
  type NetConnectOptions,
  type NetErrorCode,
  type NetErrorDetails,
  type NetErrno,
  type NetStream,
  type NetTransport,
} from "./net/transport.ts";
export {
  createWispTransport,
  createFakeIpResolver,
  isWispFakeAddress,
} from "./net/wisp-transport.ts";
