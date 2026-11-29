/**
 * 跨进程边界的 Worker 代理：父侧（host-worker）手里有真线程，子运行时只看得到端口。
 *
 * 为什么需要这一层：DSH 运行在 `node-host-worker` 子 Worker 里，而**只有它的父 Worker**
 * 才有能力建新线程（拿到 boot 资产、在 Broker 注册新 lane、把端口转移给线程）。所以：
 *  - 子运行时发 `thread-spawn` 请求给父侧；
 *  - 父侧用 `ThreadHost` 建真线程 + 新 capability lane + 一条 user lane（普通消息面），
 *    把 user lane 的一端转移回子运行时；
 *  - 之后 Worker 的 `postMessage`/`on("message")` 直接走这条 user lane（不经过父侧转发），
 *    父侧只负责生命周期（spawn/exit/terminate/错误）。
 *
 * 本文件两边都在 node-runtime 里：父侧 `createRemoteThreadHost`，子侧
 * `createRemoteWorkerClass`。Node 单测用内存假端口把两端接起来。
 */
import type { ActivityTracker } from "./activity.ts";
import type { NodeMessagePort } from "./node-message-port.ts";
import type { ThreadEnvironment } from "./thread-message-codec.ts";

/** 子 → 父：起一个线程。 */
export interface RemoteThreadSpawnRequest {
  readonly t: "thread-spawn";
  readonly reqId: number;
  /** 入口路径；`eval: true` 时这里是源码。 */
  readonly filename: string;
  /** `eval: true`：`filename` 是源码而不是入口路径（Node 的 Worker eval 语义）。 */
  readonly eval?: boolean;
  readonly workerData: unknown;
  readonly name?: string;
  /** 发起线程的运行时的环境（cwd/env/pid）：线程应继承它，而不是宿主的。 */
  readonly environment?: ThreadEnvironment;
}

/** 子 → 父：停一个线程。 */
export interface RemoteThreadTerminateRequest {
  readonly t: "thread-terminate";
  readonly threadId: number;
  readonly code: number;
}

/** 父 → 子：线程已起好，`port` 是 user lane 的一端（随消息转移）。 */
export interface RemoteThreadSpawnOk {
  readonly t: "thread-spawn-ok";
  readonly reqId: number;
  readonly threadId: number;
}

export interface RemoteThreadSpawnError {
  readonly t: "thread-spawn-error";
  readonly reqId: number;
  readonly message: string;
}

/** 父 → 子：线程退出（普通消息面已由 user lane 关闭感知，这里补退出码）。 */
export interface RemoteThreadExit {
  readonly t: "thread-exit";
  readonly threadId: number;
  readonly code: number;
}

/** 父 → 子：线程内的未捕获错误。 */
export interface RemoteThreadError {
  readonly t: "thread-error";
  readonly threadId: number;
  readonly message: string;
}

export type RemoteThreadChildMessage = RemoteThreadSpawnRequest | RemoteThreadTerminateRequest;
export type RemoteThreadParentMessage =
  RemoteThreadSpawnOk | RemoteThreadSpawnError | RemoteThreadExit | RemoteThreadError;

export interface RemoteThreadSpawn {
  readonly filename: string;
  /** `eval: true`：`filename` 是源码而不是入口路径。 */
  readonly eval?: boolean;
  readonly workerData: unknown;
  readonly name?: string;
  readonly environment?: ThreadEnvironment;
}

/** 父侧起出来的真线程句柄（由宿主用 ThreadHost 实现）。 */
export interface RemoteThreadHandle {
  readonly threadId: number;
  /** user lane 的一端（会随 ok 帧转移给子运行时）。 */
  readonly port: unknown;
  onExit(listener: (code: number) => void): void;
  onError(listener: (message: string) => void): void;
  terminate(code?: number): void;
}

export interface RemoteThreadHostOptions {
  readonly spawnThread: (request: RemoteThreadSpawn) => RemoteThreadHandle;
  /** 往子运行时的 boot 端口发消息（支持 transfer）。 */
  readonly postToChild: (message: unknown, transfer?: readonly unknown[]) => void;
  readonly onLog?: (message: string) => void;
}

export interface RemoteThreadHost {
  /** 处理子运行时来的控制消息；认领的返回 true。 */
  handleMessage(message: unknown): boolean;
  /** 断开所有线程（子运行时结束/宿主关停）。 */
  dispose(): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** 父侧：把子运行时的 `thread-spawn` 请求变成真线程。 */
export function createRemoteThreadHost(options: RemoteThreadHostOptions): RemoteThreadHost {
  const onLog = options.onLog ?? (() => {});
  const threads = new Map<number, RemoteThreadHandle>();

  return {
    handleMessage(message) {
      if (!isRecord(message)) return false;
      switch (message.t) {
        case "thread-spawn": {
          const reqId = message.reqId;
          if (typeof reqId !== "number" || typeof message.filename !== "string") {
            onLog(`[remote-thread] invalid thread-spawn request: ${JSON.stringify(message)}`);
            return true;
          }
          let handle: RemoteThreadHandle;
          try {
            handle = options.spawnThread({
              filename: message.filename,
              ...(message.eval === true ? { eval: true } : {}),
              workerData: message.workerData,
              ...(typeof message.name === "string" ? { name: message.name } : {}),
              ...(isRecord(message.environment)
                ? { environment: message.environment as unknown as ThreadEnvironment }
                : {}),
            });
          } catch (error) {
            options.postToChild({
              t: "thread-spawn-error",
              reqId,
              message: errorText(error),
            } satisfies RemoteThreadSpawnError);
            return true;
          }
          threads.set(handle.threadId, handle);
          handle.onExit((code) => {
            threads.delete(handle.threadId);
            options.postToChild({
              t: "thread-exit",
              threadId: handle.threadId,
              code,
            } satisfies RemoteThreadExit);
          });
          handle.onError((message) => {
            if (!threads.has(handle.threadId)) return;
            options.postToChild({
              t: "thread-error",
              threadId: handle.threadId,
              message,
            } satisfies RemoteThreadError);
          });
          // ok 帧与 user lane 端口一起过去（端口必须转移，否则不是同一条通道）。
          options.postToChild(
            {
              t: "thread-spawn-ok",
              reqId,
              threadId: handle.threadId,
            } satisfies RemoteThreadSpawnOk,
            [handle.port],
          );
          return true;
        }
        case "thread-terminate": {
          const threadId = message.threadId;
          if (typeof threadId !== "number") return true;
          const handle = threads.get(threadId);
          threads.delete(threadId);
          if (handle !== undefined) {
            handle.terminate(typeof message.code === "number" ? message.code : 1);
          }
          return true;
        }
        default:
          return false;
      }
    },
    dispose() {
      threads.clear();
    },
  };
}

/** 子侧：往父侧发控制消息的端口（boot 端口的消息面）。 */
export interface RemoteThreadChildChannel {
  postToParent(message: unknown, transfer?: readonly unknown[]): void;
  onMessage(listener: (message: unknown, ports: readonly unknown[]) => void): void;
}

export interface RemoteWorker {
  readonly threadId: number;
  readonly threadName: string;
  readonly exited: Promise<number>;
  on(event: "online" | "message" | "error" | "exit", listener: (...args: unknown[]) => void): this;
  once(
    event: "online" | "message" | "error" | "exit",
    listener: (...args: unknown[]) => void,
  ): this;
  off(event: "online" | "message" | "error" | "exit", listener: (...args: unknown[]) => void): this;
  postMessage(value: unknown, transfer?: readonly unknown[]): void;
  terminate(): Promise<number>;
  /**
   * Node 语义：Worker 默认让事件循环保持存活；`unref()` 之后进程可以退出（线程还活着），
   * `ref()` 重新计数。真线程有独立事件循环，父运行时靠 activity 计数保持存活。
   */
  ref(): this;
  unref(): this;
}

export interface RemoteWorkerClassOptions {
  readonly channel: RemoteThreadChildChannel;
  /** 把 user lane 的原生端口包成 NodeMessagePort（浏览器/Node 适配器）。 */
  readonly wrapPort: (native: unknown) => NodeMessagePort;
  /** 本运行时的环境：随每个 spawn 请求带给父侧（线程继承它）。 */
  readonly environment?: ThreadEnvironment;
  /** 本运行时的 activity 计数：ref 的 Worker 要能顶住进程退出（Node 语义）。 */
  readonly activity?: ActivityTracker;
}

class RemoteWorkerImpl implements RemoteWorker {
  readonly #channel: RemoteThreadChildChannel;
  readonly #listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  readonly #pendingMessages: unknown[] = [];
  readonly #pendingOutbound: Array<{ value: unknown; transfer: readonly unknown[] }> = [];
  /** 构造阶段就失败（spawn 被拒）时，error/exit 事件要等监听挂上再补发。 */
  readonly #pendingErrors: unknown[] = [];
  #pendingExit: number | null = null;
  readonly #exited: Promise<number>;
  #resolveExit: (code: number) => void = () => {};
  #threadId = 0;
  #port: NodeMessagePort | null = null;
  #settled = false;
  /** activity 记账的释放函数（null = 当前 unref/已退出）。 */
  #activityRelease: (() => void) | null;
  readonly #activity: ActivityTracker | undefined;

  constructor(channel: RemoteThreadChildChannel, activity?: ActivityTracker) {
    this.#channel = channel;
    this.#activity = activity;
    this.#activityRelease = activity?.ref("worker") ?? null;
    this.#exited = new Promise((resolve) => {
      this.#resolveExit = resolve;
    });
  }

  ref(): this {
    this.#activityRelease ??= this.#activity?.ref("worker") ?? null;
    return this;
  }

  unref(): this {
    this.#activityRelease?.();
    this.#activityRelease = null;
    return this;
  }

  get threadId(): number {
    return this.#threadId;
  }

  get threadName(): string {
    return `node-thread-${String(this.#threadId)}`;
  }

  get exited(): Promise<number> {
    return this.#exited;
  }

  /** 父侧 ok 帧：接上 user lane，之后消息直连。 */
  adopt(threadId: number, port: NodeMessagePort): void {
    this.#threadId = threadId;
    this.#port = port;
    port.on("message", (value) => this.#deliver("message", value));
    queueMicrotask(() => this.#emit("online"));
    for (const item of this.#pendingOutbound.splice(0)) port.postMessage(item.value, item.transfer);
  }

  settle(code: number): void {
    if (this.#settled) return;
    this.#settled = true;
    // 线程退出就不再顶住事件循环（Node 里 worker 退出后进程可以正常结束）。
    this.#activityRelease?.();
    this.#activityRelease = null;
    if (this.#hasListener("exit")) this.#emit("exit", code);
    else this.#pendingExit = code;
    this.#resolveExit(code);
    this.#port?.close();
  }

  fail(message: string): void {
    const error = new Error(message);
    if (this.#hasListener("error")) this.#emit("error", error);
    else this.#pendingErrors.push(error);
  }

  postMessage(value: unknown, transfer: readonly unknown[] = []): void {
    if (this.#settled) {
      throw Object.assign(new Error("Worker has exited"), { code: "ERR_WORKER_EXITED" });
    }
    if (this.#port === null) {
      this.#pendingOutbound.push({ value, transfer });
      return;
    }
    this.#port.postMessage(value, transfer);
  }

  terminate(): Promise<number> {
    if (this.#settled) return this.#exited;
    this.#channel.postToParent({ t: "thread-terminate", threadId: this.#threadId, code: 1 });
    return this.#exited;
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    const listeners = this.#listeners.get(event);
    if (listeners === undefined) this.#listeners.set(event, new Set([listener]));
    else listeners.add(listener);
    if (event === "message" && this.#pendingMessages.length > 0) {
      for (const value of this.#pendingMessages.splice(0)) this.#emit("message", value);
    }
    if (event === "error" && this.#pendingErrors.length > 0) {
      for (const error of this.#pendingErrors.splice(0)) this.#emit("error", error);
    }
    if (event === "exit" && this.#pendingExit !== null) {
      const code = this.#pendingExit;
      this.#pendingExit = null;
      this.#emit("exit", code);
    }
    return this;
  }

  once(event: string, listener: (...args: unknown[]) => void): this {
    const wrapper = (...args: unknown[]): void => {
      this.off(event, wrapper);
      listener(...args);
    };
    return this.on(event, wrapper);
  }

  off(event: string, listener: (...args: unknown[]) => void): this {
    this.#listeners.get(event)?.delete(listener);
    return this;
  }

  #deliver(event: string, ...args: unknown[]): void {
    if (this.#settled) return;
    if (event === "message" && !this.#hasListener("message")) {
      this.#pendingMessages.push(args[0]);
      return;
    }
    this.#emit(event, ...args);
  }

  #hasListener(event: string): boolean {
    return (this.#listeners.get(event)?.size ?? 0) > 0;
  }

  #emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.#listeners.get(event) ?? [])]) listener(...args);
  }
}

/**
 * 子侧：Worker 代理类。
 *
 * 构造同步返回（与 Node 一致）；`online` 在父侧 ok 帧后触发；这之前的 `postMessage` 先缓冲。
 */
export function createRemoteWorkerClass(
  options: RemoteWorkerClassOptions,
): new (
  filename: string | URL,
  workerOptions?: { workerData?: unknown; name?: string },
) => RemoteWorker {
  const { channel } = options;
  let nextReqId = 1;
  const byRequest = new Map<number, RemoteWorkerImpl>();
  const byThread = new Map<number, RemoteWorkerImpl>();

  channel.onMessage((message, ports) => {
    if (!isRecord(message)) return;
    switch (message.t) {
      case "thread-spawn-ok": {
        const { reqId, threadId } = message;
        if (typeof reqId !== "number" || typeof threadId !== "number") return;
        const worker = byRequest.get(reqId);
        if (worker === undefined) return;
        byRequest.delete(reqId);
        const nativePort = ports[0];
        if (nativePort === undefined) {
          worker.fail("thread-spawn-ok is missing the user lane port");
          worker.settle(1);
          return;
        }
        byThread.set(threadId, worker);
        worker.adopt(threadId, options.wrapPort(nativePort));
        return;
      }
      case "thread-spawn-error": {
        const reqId = message.reqId;
        if (typeof reqId !== "number") return;
        const worker = byRequest.get(reqId);
        if (worker === undefined) return;
        byRequest.delete(reqId);
        worker.fail(typeof message.message === "string" ? message.message : "thread spawn failed");
        worker.settle(1);
        return;
      }
      case "thread-exit": {
        const threadId = message.threadId;
        if (typeof threadId !== "number") return;
        byThread.get(threadId)?.settle(typeof message.code === "number" ? message.code : 1);
        byThread.delete(threadId);
        return;
      }
      case "thread-error": {
        const threadId = message.threadId;
        if (typeof threadId !== "number") return;
        byThread
          .get(threadId)
          ?.fail(typeof message.message === "string" ? message.message : "thread error");
        return;
      }
      default:
        return;
    }
  });

  return class RemoteWorkerConstructor {
    constructor(
      filename: string | URL,
      workerOptions: { workerData?: unknown; name?: string; eval?: boolean } = {},
    ) {
      const worker = new RemoteWorkerImpl(channel, options.activity);
      const reqId = nextReqId++;
      byRequest.set(reqId, worker);
      const isEval = workerOptions.eval === true;
      channel.postToParent({
        t: "thread-spawn",
        reqId,
        filename: typeof filename === "string" ? filename : filename.pathname,
        ...(isEval ? { eval: true } : {}),
        workerData: workerOptions.workerData,
        ...(workerOptions.name === undefined ? {} : { name: workerOptions.name }),
        ...(options.environment === undefined ? {} : { environment: options.environment }),
      } satisfies RemoteThreadSpawnRequest);
      // 构造函数显式返回代理实例：`new Worker(...) instanceof Worker` 才成立。
      return worker;
    }
  } as unknown as new (
    filename: string | URL,
    workerOptions?: { workerData?: unknown; name?: string; eval?: boolean },
  ) => RemoteWorker;
}
