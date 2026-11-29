/**
 * `worker_threads.Worker` 的宿主侧实现：真线程 + ThreadHost。
 *
 * 只实现 DSH 真正会用到的面（与旧 `VirtualWorker` 相同的公开形状），
 * 不支持的能力**显式报错**，不静默降级：
 *  - `data:` / `http:` 入口：`ERR_WORKER_UNSUPPORTED`；
 *  - 转移 `MessagePort`：目前只支持 `ArrayBuffer` 转移，端口转移报
 *    `ERR_MESSAGE_PORT_TRANSFER_UNSUPPORTED`（线程间端口已由 `node-message-port.ts` 提供，
 *    接线留给 shim 层）；
 *  - `ref/unref`、stdio 管道、resourceLimits：宿主不模拟（browser Worker 没有这些语义）。
 */
import type { HostThread, ThreadExit } from "./thread-host.ts";

type Listener = (...args: unknown[]) => void;

/** 极小的 EventEmitter（与 shim 的语义一致；不引入第二套标准库）。 */
class WorkerEmitter {
  readonly #events = new Map<string, Listener[]>();
  on(event: string, listener: Listener): this {
    const listeners = this.#events.get(event);
    if (listeners === undefined) this.#events.set(event, [listener]);
    else listeners.push(listener);
    return this;
  }
  once(event: string, listener: Listener): this {
    const wrapper: Listener = (...args) => {
      this.off(event, wrapper);
      listener(...args);
    };
    return this.on(event, wrapper);
  }
  off(event: string, listener: Listener): this {
    const listeners = this.#events.get(event);
    if (listeners === undefined) return this;
    const index = listeners.lastIndexOf(listener);
    if (index !== -1) listeners.splice(index, 1);
    if (listeners.length === 0) this.#events.delete(event);
    return this;
  }
  removeListener(event: string, listener: Listener): this {
    return this.off(event, listener);
  }
  removeAllListeners(event?: string): this {
    if (event === undefined) this.#events.clear();
    else this.#events.delete(event);
    return this;
  }
  emit(event: string, ...args: unknown[]): boolean {
    const listeners = this.#events.get(event);
    if (listeners === undefined || listeners.length === 0) return false;
    for (const listener of [...listeners]) listener(...args);
    return true;
  }
}

const unsupported = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });

export interface NodeWorkerOptions {
  readonly name?: string;
  /**
   * `true` 时第一个参数是**源码**而不是入口路径（Node 的 `new Worker(code, {eval:true})`）。
   * 只支持字符串源码；`data:`/`http:` 入口仍诚实报错。
   */
  readonly eval?: boolean;
  readonly workerData?: unknown;
  readonly env?: Record<string, string | undefined>;
  readonly execArgv?: readonly string[];
  readonly argv?: readonly string[];
  readonly resourceLimits?: unknown;
  readonly stdin?: boolean;
  readonly stdout?: boolean;
  readonly stderr?: boolean;
}

/** Worker 只需要 host 的 spawn（便于单测/替换）。 */
export interface WorkerThreadSpawner {
  spawn(input: {
    /** 入口路径；`eval: true` 时这里是源码。 */
    readonly filename: string;
    readonly eval?: boolean;
    readonly workerData?: unknown;
    readonly name?: string;
  }): HostThread;
}

export interface CreateWorkerClassOptions {
  readonly spawner: WorkerThreadSpawner;
  /** 把 `string | URL` 入口解析成线程入口路径（缺省：URL → pathname，字符串原样）。 */
  readonly resolveFilename?: (filename: string | URL) => string;
  /**
   * 把随消息转移过来的原生端口包成 `MessagePort` 形状（浏览器/Node 适配器各自提供）。
   * 不传时收到转移端口会触发 `error` 事件，不静默丢弃。
   */
  readonly wrapPort?: (native: unknown) => unknown;
  readonly onLog?: (message: string) => void;
}

const defaultResolveFilename = (filename: string | URL): string => {
  if (filename instanceof URL) {
    if (filename.protocol !== "file:") {
      throw unsupported(
        "ERR_WORKER_UNSUPPORTED",
        `unsupported worker entry URL: ${filename.protocol}// (only file: entries can run in a thread)`,
      );
    }
    return decodeURIComponent(filename.pathname);
  }
  if (
    filename.startsWith("data:") ||
    filename.startsWith("http:") ||
    filename.startsWith("https:")
  ) {
    throw unsupported(
      "ERR_WORKER_UNSUPPORTED",
      `unsupported worker entry: ${filename.slice(0, 32)}… (only file paths / file: URLs run in a thread)`,
    );
  }
  return filename;
};

export interface NodeWorker {
  on(event: string, listener: Listener): this;
  once(event: string, listener: Listener): this;
  off(event: string, listener: Listener): this;
  removeListener(event: string, listener: Listener): this;
  removeAllListeners(event?: string): this;
  readonly threadId: number;
  readonly threadName: string;
  readonly stdin: null;
  readonly stdout: null;
  readonly stderr: null;
  readonly resourceLimits: Readonly<Record<string, unknown>>;
  postMessage(value: unknown, transferList?: readonly unknown[]): void;
  terminate(): Promise<number>;
  ref(): this;
  unref(): this;
  readonly exited: Promise<ThreadExit>;
}

/**
 * 造一个 `Worker` 类（绑定到某个 spawner/日志出口）。
 *
 * 类的形状与 `node:worker_threads.Worker` 对齐；单测可以注入 Node 原生 worker 的
 * spawner，真浏览器里注入的是 `new Worker(new URL("./node-thread-worker.ts", ...))`。
 */
export function createNodeWorkerClass(
  options: CreateWorkerClassOptions,
): new (filename: string | URL, workerOptions?: NodeWorkerOptions) => NodeWorker {
  const resolveFilename = options.resolveFilename ?? defaultResolveFilename;
  const onLog = options.onLog ?? (() => {});

  return class Worker extends WorkerEmitter implements NodeWorker {
    readonly #thread: HostThread;
    readonly #pendingMessages: Array<{ data: unknown; ports: readonly unknown[] }> = [];
    #messageListenerAttached = false;

    constructor(filename: string | URL, workerOptions: NodeWorkerOptions = {}) {
      super();
      if (workerOptions.stdin || workerOptions.stdout || workerOptions.stderr) {
        throw unsupported(
          "ERR_WORKER_UNSUPPORTED",
          "worker stdio pipes are not available in a browser thread (worker.stdin/stdout/stderr would be null anyway)",
        );
      }
      // `eval: true`：第一个参数是源码，不能再当路径解析（Node 语义）。
      const isEval = workerOptions.eval === true;
      if (isEval && typeof filename !== "string") {
        throw unsupported(
          "ERR_INVALID_ARG_TYPE",
          "Worker eval mode requires the source code as a string as the first argument",
        );
      }
      const resolved = isEval ? (filename as string) : resolveFilename(filename);
      if (isEval && resolved === "") {
        throw unsupported(
          "ERR_WORKER_UNSUPPORTED",
          "Worker eval mode requires non-empty source code",
        );
      }
      this.#thread = options.spawner.spawn({
        filename: resolved,
        ...(isEval ? { eval: true } : {}),
        workerData: workerOptions.workerData,
        ...(workerOptions.name === undefined ? {} : { name: workerOptions.name }),
      });
      this.#thread.ready.then(
        () => {
          this.emit("online");
          this.#flushPendingMessages();
        },
        (error: unknown) => {
          this.emit("error", error instanceof Error ? error : new Error(String(error)));
        },
      );
      this.#thread.onMessage((data, ports = []) => {
        let wrapped: readonly unknown[] = [];
        if (ports.length > 0) {
          if (options.wrapPort === undefined) {
            this.emit(
              "error",
              unsupported(
                "ERR_MESSAGE_PORT_TRANSFER_UNSUPPORTED",
                "received a transferred MessagePort but this Worker has no port adapter",
              ),
            );
          } else {
            wrapped = ports.map((port) => (options.wrapPort as (native: unknown) => unknown)(port));
          }
        }
        if (this.#messageListenerAttached) this.emit("message", data, wrapped);
        else this.#pendingMessages.push({ data, ports: wrapped });
      });
      this.#thread.onError((error) => {
        this.emit("error", error);
      });
      void this.#thread.exited.then((exit) => {
        this.emit("exit", exit.code);
      });
    }

    // Node 的 Worker 在挂上第一个 message 监听之前不会丢消息：这里同样先缓存，
    // 第一个监听挂上后按到达顺序补投。
    override on(event: string, listener: Listener): this {
      const result = super.on(event, listener);
      if (event === "message") {
        this.#messageListenerAttached = true;
        this.#flushPendingMessages();
      }
      return result;
    }

    #flushPendingMessages(): void {
      if (!this.#messageListenerAttached) return;
      for (const item of this.#pendingMessages.splice(0)) {
        this.emit("message", item.data, item.ports);
      }
    }

    get threadId(): number {
      return this.#thread.threadId;
    }

    get threadName(): string {
      return `node-thread-${String(this.#thread.threadId)}`;
    }

    get stdin(): null {
      return null;
    }

    get stdout(): null {
      return null;
    }

    get stderr(): null {
      return null;
    }

    get resourceLimits(): Readonly<Record<string, unknown>> {
      return {};
    }

    get exited(): Promise<ThreadExit> {
      return this.#thread.exited;
    }

    postMessage(value: unknown, transferList: readonly unknown[] = []): void {
      const native = transferList.map((item) => {
        const candidate = item as Partial<{ transferHandle: () => unknown }>;
        if (typeof candidate?.transferHandle === "function") return candidate.transferHandle();
        if (item instanceof ArrayBuffer) return item;
        throw unsupported(
          "ERR_MESSAGE_PORT_TRANSFER_UNSUPPORTED",
          "only ArrayBuffers and MessagePorts (from this runtime) can be transferred to a thread",
        );
      });
      try {
        this.#thread.postMessage(value, native);
      } catch (error) {
        onLog(
          `[node-worker] failed to post to thread ${String(this.#thread.threadId)}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        throw error;
      }
    }

    terminate(): Promise<number> {
      this.#thread.terminate(1);
      return this.#thread.exited.then((exit) => exit.code);
    }

    ref(): this {
      this.#thread.ref?.();
      return this;
    }

    unref(): this {
      this.#thread.unref?.();
      return this;
    }
  };
}
