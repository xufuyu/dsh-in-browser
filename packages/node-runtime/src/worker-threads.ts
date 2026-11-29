/**
 * `node:worker_threads` 的**真线程**实现（替代旧 `worker-threads-shim.ts` 的虚拟线程）。
 *
 * 设计：模块本身只管"标准面"，环境能力全部注入：
 * - 线程创建：`spawnWorker`（浏览器里是 `new Worker(node-thread-worker)` + ThreadHost 的
 *   一层适配；单测里就是 ThreadHost 本身）；
 * - 端口：`createMessageChannel` / `wrapPort` / `unwrapPort`（浏览器与 Node 的 MessagePort
 *   适配器各一份，见 `node-message-port.ts`）；
 * - 线程身份与 `parentPort`：主线程与线程 Worker 各自注入。
 *
 * 线程 Worker 里"再起线程"需要宿主给它一条新的 capability lane：这属于宿主接线，未注入
 * 时诚实报 `ERR_THREAD_SPAWN_UNSUPPORTED`，不伪装成同步虚拟执行。
 */
import {
  createNodeWorkerClass,
  type NodeWorker,
  type NodeWorkerOptions,
  type WorkerThreadSpawner,
} from "./node-worker.ts";
import type { NodeMessageChannel, NodeMessagePort } from "./node-message-port.ts";

const errno = (message: string, code: string): Error => Object.assign(new Error(message), { code });

/** 宿主注入的线程环境能力。 */
export interface WorkerThreadsRuntime {
  readonly isMainThread: boolean;
  readonly threadId: number;
  readonly threadName: string;
  readonly workerData: unknown;
  readonly parentPort: NodeMessagePort | null;
  /** 起线程（主线程通常有；线程 Worker 里需要宿主接线后才给）。 */
  readonly spawnWorker?: WorkerThreadSpawner;
  /** 造一对已连通的端口（浏览器 `new MessageChannel()` / Node 适配）。 */
  readonly createMessageChannel?: () => NodeMessageChannel;
  readonly wrapPort?: (native: unknown) => NodeMessagePort;
  readonly environmentData?: Map<unknown, unknown>;
}

export interface WorkerThreadsModule {
  readonly isMainThread: boolean;
  readonly isInternalThread: boolean;
  readonly threadId: number;
  readonly threadName: string;
  readonly parentPort: NodeMessagePort | null;
  readonly workerData: unknown;
  readonly Worker: new (filename: string | URL, options?: NodeWorkerOptions) => NodeWorker;
  readonly MessagePort: new () => never;
  readonly MessageChannel: new () => NodeMessageChannel;
  receiveMessageOnPort(port: NodeMessagePort): { readonly message: unknown } | undefined;
  markAsUncloneable(value: unknown): void;
  markAsUntransferable(value: unknown): void;
  isMarkedAsUntransferable(value: unknown): boolean;
  moveMessagePortToContext(port: NodeMessagePort): NodeMessagePort;
  readonly resourceLimits: Readonly<Record<string, unknown>>;
  readonly SHARE_ENV: symbol;
  setEnvironmentData(key: unknown, value: unknown): void;
  getEnvironmentData(key: unknown): unknown;
  readonly BroadcastChannel: new (name: string) => { close(): void };
  postMessageToThread(threadId: number, value: unknown, transferList?: readonly unknown[]): never;
  readonly locks: Readonly<Record<string, unknown>>;
}

/**
 * 造 `node:worker_threads` 模块对象。
 *
 * 注意：`Worker` 是**按宿主注入的 spawner**生成的类；没有 spawner 时构造即抛
 * `ERR_THREAD_SPAWN_UNSUPPORTED`（例如线程里的线程还没接宿主 lane）。
 */
export function createWorkerThreadsModule(runtime: WorkerThreadsRuntime): WorkerThreadsModule {
  const environmentData = runtime.environmentData ?? new Map<unknown, unknown>();
  const uncloneable = new WeakSet<object>();
  const untransferable = new WeakSet<object>();

  let WorkerClass: new (filename: string | URL, options?: NodeWorkerOptions) => NodeWorker;
  if (runtime.spawnWorker !== undefined) {
    WorkerClass = createNodeWorkerClass({
      spawner: runtime.spawnWorker,
      ...(runtime.wrapPort === undefined ? {} : { wrapPort: runtime.wrapPort }),
    });
  } else {
    WorkerClass = class UnsupportedWorker {
      constructor() {
        throw errno(
          "starting a thread from inside a thread is not wired yet: the host must give this thread a capability lane",
          "ERR_THREAD_SPAWN_UNSUPPORTED",
        );
      }
    } as unknown as new (filename: string | URL, options?: NodeWorkerOptions) => NodeWorker;
  }

  const MessageChannelClass = class MessageChannel {
    readonly port1: NodeMessagePort;
    readonly port2: NodeMessagePort;
    constructor() {
      if (runtime.createMessageChannel === undefined) {
        throw errno(
          "MessageChannel is not wired in this runtime (host must provide a port factory)",
          "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
        );
      }
      const channel = runtime.createMessageChannel();
      this.port1 = channel.port1;
      this.port2 = channel.port2;
    }
  };

  const MessagePortClass = class MessagePort {
    constructor() {
      throw errno(
        "new MessagePort() is not supported: ports come from MessageChannel or are transferred by messages",
        "ERR_NOT_IMPLEMENTED",
      );
    }
  } as unknown as new () => never;

  const resourceLimits: Readonly<Record<string, unknown>> = {};

  return {
    isMainThread: runtime.isMainThread,
    isInternalThread: false,
    threadId: runtime.threadId,
    threadName: runtime.threadName,
    parentPort: runtime.parentPort,
    workerData: runtime.workerData,
    Worker: WorkerClass,
    MessagePort: MessagePortClass,
    MessageChannel: MessageChannelClass as unknown as new () => NodeMessageChannel,
    receiveMessageOnPort: () => {
      throw errno(
        "worker_threads.receiveMessageOnPort is not supported by the browser thread transport",
        "ERR_NOT_IMPLEMENTED",
      );
    },
    markAsUncloneable: (value: unknown) => {
      if (typeof value === "object" && value !== null) uncloneable.add(value);
    },
    markAsUntransferable: (value: unknown) => {
      if (typeof value === "object" && value !== null) untransferable.add(value);
    },
    isMarkedAsUntransferable: (value: unknown) =>
      typeof value === "object" && value !== null && untransferable.has(value),
    moveMessagePortToContext: (port) => port,
    resourceLimits,
    SHARE_ENV: Symbol.for("dshweb.worker_threads.SHARE_ENV"),
    setEnvironmentData: (key: unknown, value: unknown) => {
      environmentData.set(key, value);
    },
    getEnvironmentData: (key: unknown) => environmentData.get(key),
    BroadcastChannel: class BroadcastChannel {
      constructor(name: string) {
        void name;
        throw errno(
          "worker_threads.BroadcastChannel is not available in this runtime",
          "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
        );
      }
      close(): void {}
    },
    postMessageToThread: (): never => {
      throw errno(
        "worker_threads.postMessageToThread is not available in this runtime",
        "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
      );
    },
    locks: {},
  };
}
