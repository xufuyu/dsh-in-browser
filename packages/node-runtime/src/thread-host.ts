/**
 * 真线程的宿主侧（`ThreadHost`）：把"线程"抽象成一个注入的 `ThreadSpawner`。
 *
 * 浏览器里 spawner 是 `new Worker(new URL("./node-thread-worker.ts", import.meta.url))`，
 * Node 单测里是 `node:worker_threads` 的 `Worker`——host 本身不碰环境 API，因此线程表、
 * 生命周期、消息路由、退出码/错误传播都能在 Node 里单测。
 *
 * 与旧的 `VirtualWorker` 的本质区别：线程是真的并行执行（各自一个 Worker），host 只做
 * 帧编解码与状态管理，**不执行**用户代码，也不持有任何 Node 运行时状态。
 */
import {
  THREAD_PROTOCOL_VERSION,
  decodeThreadFrame,
  encodeThreadInit,
  encodeThreadMessage,
  encodeThreadTerminate,
  type ThreadEnvironment,
} from "./thread-message-codec.ts";

/** 一个刚建好的线程端点（浏览器 `Worker` / Node `Worker` 的最小公共面）。 */
export interface ThreadEndpoint {
  postMessage(message: unknown, transfer?: readonly unknown[]): void;
  /** 入站消息 + 随消息转移过来的端口（`onmessage` 的 `ports`；一律走事件形态）。 */
  onMessage(listener: (message: unknown, ports?: readonly unknown[]) => void): void;
  onExit(listener: (code: number) => void): void;
  onError(listener: (error: Error) => void): void;
  terminate(): void;
}

export interface ThreadSpawnInit {
  readonly filename: string;
  /** `eval: true`：`filename` 是源码而不是入口路径（Node 的 Worker eval 语义）。 */
  readonly eval?: boolean;
  readonly name: string;
  readonly workerData: unknown;
  /** 线程的浏览器 Worker 名（Emscripten pthread 用 `globalThis.name` 判身份）。 */
  readonly workerName?: string;
  /** 启动载荷（资产 SAB/树容器）；结构化克隆安全的值，端口走 {@link ports}。 */
  readonly boot?: unknown;
  /** 随 init 帧一起转移给线程的端口（通常是 capability transport）。 */
  readonly ports?: readonly unknown[];
}

export type ThreadSpawner = (init: ThreadSpawnInit) => ThreadEndpoint;

export interface ThreadStdioEvent {
  readonly threadId: number;
  readonly stream: "stdout" | "stderr";
  readonly text: string;
}

export interface ThreadHostOptions {
  readonly spawn: ThreadSpawner;
  /** 给线程继承的环境（cwd/env/execArgv/pid）；每次 spawn 时取最新值。 */
  readonly environment: () => ThreadEnvironment;
  /** host 标识（诊断用，写进 init 帧）。 */
  readonly hostId?: string;
  /** 同时存活的线程上限（Node 默认没有硬上限，这里防失控；默认 64）。 */
  readonly maxThreads?: number;
  readonly onLog?: (message: string) => void;
}

export interface ThreadExit {
  readonly threadId: number;
  readonly code: number;
  /** `terminate()` 主动终止 vs 线程自己退出。 */
  readonly terminated: boolean;
}

export interface ThreadHostStats {
  readonly spawned: number;
  readonly live: number;
  readonly exits: number;
  readonly errors: number;
  readonly maxLive: number;
}

export interface HostThread {
  readonly threadId: number;
  readonly filename: string;
  readonly state: "starting" | "running" | "exited";
  /** init 帧被线程确认（`thread-ready`）；线程 boot 失败/提前退出则 reject。 */
  readonly ready: Promise<void>;
  readonly exited: Promise<ThreadExit>;
  postMessage(data: unknown, transfer?: readonly unknown[]): void;
  onMessage(listener: (data: unknown, ports?: readonly unknown[]) => void): () => void;
  onExit(listener: (exit: ThreadExit) => void): () => void;
  /** 线程内的未捕获错误（`thread-error` 帧）；与退出是两种事件。 */
  onError(listener: (error: Error) => void): () => void;
  /**
   * 事件循环引用计数（可选）：Node 的 Worker 默认让进程保持存活，`unref()` 后不保持。
   * 真线程有独立事件循环，宿主必须靠 activity 记账体现这件事；不支持的实现可以不提供。
   */
  ref?(): void;
  unref?(): void;
  terminate(code?: number): void;
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class ThreadHost {
  readonly #spawn: ThreadSpawner;
  readonly #environment: () => ThreadEnvironment;
  readonly #hostId: string;
  readonly #maxThreads: number;
  readonly #onLog: (message: string) => void;
  readonly #threads = new Map<number, HostThread>();
  #nextThreadId = 1;
  #spawned = 0;
  #exits = 0;
  #errors = 0;
  #maxLive = 0;
  readonly #stdioListeners = new Set<(event: ThreadStdioEvent) => void>();

  constructor(options: ThreadHostOptions) {
    this.#spawn = options.spawn;
    this.#environment = options.environment;
    this.#hostId = options.hostId ?? "host";
    this.#maxThreads = options.maxThreads ?? 64;
    this.#onLog = options.onLog ?? (() => {});
  }

  /** 线程表快照（诊断；不含内部对象）。 */
  get stats(): ThreadHostStats {
    return {
      spawned: this.#spawned,
      live: this.#threads.size,
      exits: this.#exits,
      errors: this.#errors,
      maxLive: this.#maxLive,
    };
  }

  /** 当前存活线程 id（升序）。 */
  list(): readonly number[] {
    return [...this.#threads.keys()].sort((left, right) => left - right);
  }

  /** 订阅线程 stdout/stderr（`thread-stdout` 帧；写到哪儿由宿主决定）。 */
  onStdio(listener: (event: ThreadStdioEvent) => void): () => void {
    this.#stdioListeners.add(listener);
    return () => this.#stdioListeners.delete(listener);
  }

  /**
   * 起一个线程并把 init 帧发过去。
   *
   * 线程 boot 失败（`thread-error` / 未 ready 就退出）不会抛在 spawn 上：错误通过
   * `ready`/`exited` 反映，调用方（shim 的 Worker 构造）自己决定同步抛还是异步报。
   */
  spawn(input: {
    readonly filename: string;
    /** `eval: true`：`filename` 是源码而不是入口路径（Node 的 Worker eval 语义）。 */
    readonly eval?: boolean;
    readonly workerData?: unknown;
    readonly boot?: unknown;
    readonly ports?: readonly unknown[];
    /** 线程名（浏览器 Worker 的 `name` 选项；Emscripten pthread 会用）。 */
    readonly name?: string;
    /** 每个线程自己的环境（缺省用 host 的 environment()）。 */
    readonly environment?: ThreadEnvironment;
  }): HostThread {
    if (this.#threads.size >= this.#maxThreads) {
      throw Object.assign(
        new Error(`thread limit reached (${String(this.#maxThreads)} live threads)`),
        { code: "ERR_THREAD_LIMIT" },
      );
    }
    const threadId = this.#nextThreadId++;
    const filename = input.filename;
    const endpoint = this.#spawn({
      filename,
      name: `node-thread-${String(threadId)}`,
      ...(input.name === undefined ? {} : { workerName: input.name }),
      workerData: input.workerData,
    });

    const messageListeners = new Set<(data: unknown, ports: readonly unknown[]) => void>();
    const exitListeners = new Set<(exit: ThreadExit) => void>();
    const errorListeners = new Set<(error: Error) => void>();
    let state: HostThread["state"] = "starting";
    let terminateRequested = false;
    let settled = false;
    let resolveReady: () => void = () => {};
    let rejectReady: (error: Error) => void = () => {};
    let resolveExit: (exit: ThreadExit) => void = () => {};
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    ready.catch(() => {});
    const exited = new Promise<ThreadExit>((resolve) => {
      resolveExit = resolve;
    });

    const settle = (exit: ThreadExit, failure?: unknown): void => {
      if (settled) return;
      settled = true;
      state = "exited";
      this.#threads.delete(threadId);
      this.#exits += 1;
      if (!exit.terminated) {
        rejectReady(
          failure instanceof Error
            ? failure
            : new Error(
                `thread ${String(threadId)} exited before ready (code ${String(exit.code)})`,
              ),
        );
      }
      resolveExit(exit);
      for (const listener of exitListeners) listener(exit);
      exitListeners.clear();
      messageListeners.clear();
      errorListeners.clear();
    };

    const thread: HostThread = {
      threadId,
      filename,
      get state() {
        return state;
      },
      ready,
      exited,
      postMessage(data, transfer = []) {
        if (state === "exited") {
          throw Object.assign(new Error(`thread ${String(threadId)} has already exited`), {
            code: "ERR_THREAD_EXITED",
          });
        }
        endpoint.postMessage(encodeThreadMessage(threadId, data), transfer);
      },
      onMessage(listener) {
        messageListeners.add(listener);
        return () => messageListeners.delete(listener);
      },
      onExit(listener) {
        if (settled) {
          listener({ threadId, code: 0, terminated: terminateRequested });
          return () => {};
        }
        exitListeners.add(listener);
        return () => exitListeners.delete(listener);
      },
      onError(listener) {
        errorListeners.add(listener);
        return () => errorListeners.delete(listener);
      },
      terminate(code = 1) {
        if (settled) return;
        terminateRequested = true;
        try {
          endpoint.postMessage(encodeThreadTerminate(threadId, code));
        } catch {
          // 端点已经关闭：terminate 本来的目的已达成。
        }
        endpoint.terminate();
        settle({ threadId, code, terminated: true });
      },
    };

    endpoint.onMessage((value, ports) => {
      const frame = decodeThreadFrame(value);
      if (frame === null) {
        this.#errors += 1;
        this.#onLog(
          `[thread-host] thread ${String(threadId)} sent an invalid frame (protocol v${String(THREAD_PROTOCOL_VERSION)})`,
        );
        return;
      }
      if (frame.threadId !== threadId) {
        this.#errors += 1;
        this.#onLog(
          `[thread-host] thread ${String(threadId)} sent a frame for thread ${String(frame.threadId)}; dropped`,
        );
        return;
      }
      switch (frame.t) {
        case "thread-ready":
          if (state === "starting") {
            state = "running";
            resolveReady();
          }
          return;
        case "thread-message":
          for (const listener of messageListeners) listener(frame.data, ports ?? []);
          return;
        case "thread-exit":
          // 线程宣布退出：宿主侧同时收掉端点，避免底下的 Worker 因为还有消息监听而
          // 在事件循环里多活一会儿（浏览器里就是泄漏一个 Worker）。
          settle({ threadId, code: frame.code, terminated: terminateRequested });
          try {
            endpoint.terminate();
          } catch {
            // 已经关了。
          }
          return;
        case "thread-stdout":
          for (const listener of this.#stdioListeners) {
            listener({ threadId, stream: frame.stream, text: frame.text });
          }
          return;
        case "thread-error":
          this.#errors += 1;
          this.#onLog(
            `[thread-host] thread ${String(threadId)} error: ${frame.message}${
              frame.stack === undefined ? "" : `\n${frame.stack}`
            }`,
          );
          if (state === "starting") {
            rejectReady(new Error(frame.message));
          }
          {
            const failure = new Error(frame.message);
            if (frame.stack !== undefined) failure.stack = frame.stack;
            for (const listener of errorListeners) listener(failure);
          }
          return;
        default:
          return;
      }
    });
    endpoint.onExit((code) => {
      settle({ threadId, code, terminated: terminateRequested });
    });
    endpoint.onError((error) => {
      this.#errors += 1;
      this.#onLog(`[thread-host] thread ${String(threadId)} crashed: ${errorText(error)}`);
      settle({ threadId, code: 1, terminated: terminateRequested }, error);
    });

    this.#threads.set(threadId, thread);
    this.#spawned += 1;
    this.#maxLive = Math.max(this.#maxLive, this.#threads.size);
    try {
      endpoint.postMessage(
        encodeThreadInit({
          threadId,
          filename: input.filename,
          workerData: input.workerData ?? null,
          environment: input.environment ?? this.#environment(),
          ...(input.eval === true ? { eval: true } : {}),
          ...(input.boot === undefined ? {} : { boot: input.boot }),
        }),
        input.ports ?? [],
      );
    } catch (error) {
      // 端点建好了却发不出 init：当场回收，别留一个半死的线程。
      this.#errors += 1;
      this.#onLog(
        `[thread-host] failed to send init frame to thread ${String(threadId)}: ${errorText(error)}`,
      );
      thread.terminate(1);
    }
    return thread;
  }

  /** 停掉所有线程（host 关闭/模块卸载时用）。 */
  dispose(): void {
    for (const thread of [...this.#threads.values()]) thread.terminate(1);
  }
}

/**
 * 浏览器 `Worker` 的结构面（node-runtime 的 tsconfig 不含 DOM lib）。
 *
 * 线程的"退出"在浏览器 Worker 上没有事件：以线程发来的 `thread-exit` 帧为准，
 * 所以这里 `onExit` 永远不触发（只要中止/错误走 `thread-error` 或 `onerror`）。
 */
export interface BrowserWorkerLike {
  postMessage(value: unknown, transfer?: readonly unknown[]): void;
  onmessage:
    ((event: { readonly data: unknown; readonly ports?: readonly unknown[] }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  terminate(): void;
}

/** 浏览器 `Worker` → {@link ThreadEndpoint}（`onmessage` 事件带 `ports`）。 */
export function browserWorkerThreadEndpoint(worker: BrowserWorkerLike): ThreadEndpoint {
  return {
    postMessage: (message, transfer = []) => worker.postMessage(message, transfer),
    onMessage: (listener) => {
      worker.onmessage = (event) => listener(event.data, event.ports ?? []);
    },
    onExit: () => {
      // 浏览器 Worker 没有 exit 事件：退出以线程帧为准。
    },
    onError: (listener) => {
      worker.onerror = (event) => {
        const message =
          typeof event === "object" && event !== null && "message" in event
            ? String((event as { message?: unknown }).message)
            : String(event);
        listener(new Error(message));
      };
    },
    terminate: () => worker.terminate(),
  };
}
