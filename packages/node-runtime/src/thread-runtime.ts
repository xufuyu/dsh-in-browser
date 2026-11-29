/**
 * 线程侧运行时入口的公共部分：等 init 帧 → 建 `parentPort` → 跑线程入口 → 回报退出。
 *
 * 这一层不加载 Node 运行时（装配方负责：`node-thread-worker.ts` 会先把 `process`/
 * `require`/全局装好，再调这里）；因此线程生命周期、消息路由、退出码/错误传播都能
 * 在 Node 单测里用真 Worker 验证。
 *
 * 帧协议见 `thread-message-codec.ts`；`parentPort` 的 Node 语义见 `node-message-port.ts`。
 */
import {
  decodeThreadFrame,
  encodeThreadError,
  encodeThreadExit,
  encodeThreadMessage,
  encodeThreadStdout,
  encodeThreadReady,
  type ThreadEnvironment,
} from "./thread-message-codec.ts";
import { ThreadExitSignal } from "./thread-environment.ts";
import { createNodeMessagePort, type NodeMessagePort } from "./node-message-port.ts";

/** 线程侧端点：浏览器是 `self`（WorkerGlobalScope），Node 是 `parentPort`。 */
export interface ThreadSelfEndpoint {
  postMessage(message: unknown, transfer?: readonly unknown[]): void;
  /** 入站消息 + 随消息转移过来的端口（`onmessage` 的 `ports`）。 */
  onMessage(listener: (message: unknown, ports?: readonly unknown[]) => void): void;
  close(): void;
}

export interface ThreadRunContext {
  readonly threadId: number;
  readonly filename: string;
  /** `eval: true`：`filename` 是源码而不是入口路径（Node 的 Worker eval 语义）。 */
  readonly eval?: boolean;
  readonly workerData: unknown;
  readonly environment: ThreadEnvironment;
  readonly parentPort: NodeMessagePort;
  /** init 帧里带来的启动载荷（资产 SAB/树容器），由线程入口解释。 */
  readonly boot?: unknown;
  /** 随 init 帧转移过来的原生端口（通常是 capability transport）。 */
  readonly initPorts: readonly unknown[];
  /** 写线程 stdout（默认发 thread-stdout 帧给宿主）。 */
  readonly writeStdout: (chunk: string | Uint8Array) => void;
  /** 写线程 stderr（默认发 thread-stdout 帧给宿主）。 */
  readonly writeStderr: (chunk: string | Uint8Array) => void;
}

export type ThreadScriptMain = (context: ThreadRunContext) => void | Promise<void>;

export interface CreateThreadRuntimeOptions {
  readonly endpoint: ThreadSelfEndpoint;
  readonly main: ThreadScriptMain;
  readonly onLog?: (message: string) => void;
  /** 覆盖 stdout/stderr 落点（默认发帧给宿主）；装配方一般不需要改。 */
  readonly writeStdout?: (chunk: string | Uint8Array) => void;
  readonly writeStderr?: (chunk: string | Uint8Array) => void;
  /**
   * 把入站的原生端口包成 `NodeMessagePort`（浏览器/Node 适配器各自提供）。
   * 不传时收到转移端口即报 `ERR_MESSAGE_PORT_TRANSFER_UNSUPPORTED`，不静默丢弃。
   */
  readonly wrapPort?: (native: unknown) => NodeMessagePort;
}

export interface ThreadRuntime {
  /** 开始等 init 帧（幂等：重复调用只生效一次）。 */
  start(): void;
  /** 关闭端点（异常路径/宿主 teardown）。 */
  dispose(): void;
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function createThreadRuntime(options: CreateThreadRuntimeOptions): ThreadRuntime {
  const { endpoint } = options;
  const onLog = options.onLog ?? (() => {});
  let closed = false;
  let finished = false;
  let threadId = 0;
  /** 已建好 parentPort 后接收入站消息的监听集合。 */
  const inbound = new Set<(value: unknown, ports: readonly unknown[]) => void>();
  /** init 之前到达的数据帧：先排着，parentPort 建好后按顺序补投。 */
  let earlyMessages: Array<{ value: unknown; ports: readonly unknown[] }> = [];

  const close = (): void => {
    if (closed) return;
    closed = true;
    try {
      endpoint.close();
    } catch {
      // 端点已经关了：关闭语义已经达成。
    }
  };

  /** 正常收尾：只发退出帧（ThreadHost 看到 thread-exit 即 settled）。 */
  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    try {
      endpoint.postMessage(encodeThreadExit(threadId, code));
    } catch (error) {
      onLog(`[thread] failed to report exit code ${String(code)}: ${errorText(error)}`);
    }
    close();
  };

  /** 异常收尾：先发诊断帧（thread-error），再以 1 退出。 */
  const fail = (error: unknown): void => {
    if (finished) return;
    try {
      endpoint.postMessage(encodeThreadError(threadId, error));
    } catch (reportError) {
      onLog(`[thread] failed to report error: ${errorText(reportError)}`);
    }
    finish(1);
  };

  const runInit = (
    frame: {
      readonly threadId: number;
      readonly filename: string;
      /** `eval: true`：`filename` 是源码而不是入口路径。 */
      readonly eval?: boolean;
      readonly workerData: unknown;
      readonly environment: ThreadEnvironment;
      readonly boot?: unknown;
    },
    initPorts: readonly unknown[],
  ): void => {
    if (threadId !== 0) {
      onLog("[thread] duplicate thread-init frame ignored");
      return;
    }
    threadId = frame.threadId;
    // 运行时已就绪：宿主据此把 ready 交出去（之后才保证 parentPort 可用）。
    try {
      endpoint.postMessage(encodeThreadReady(threadId));
    } catch (error) {
      onLog(`[thread] failed to report ready: ${errorText(error)}`);
    }
    const parentPort: NodeMessagePort = createNodeMessagePort(
      {
        postMessage: (value, transfer = []) => {
          endpoint.postMessage(encodeThreadMessage(threadId, value), transfer);
        },
        onMessage: (listener) => {
          inbound.add(listener);
          const pending = earlyMessages;
          earlyMessages = [];
          for (const item of pending) listener(item.value, item.ports);
        },
        start: () => {},
        close,
      },
      {
        ...(options.wrapPort === undefined ? {} : { wrap: options.wrapPort }),
      },
    );
    const encodeChunk = (chunk: string | Uint8Array): string =>
      typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    const writeStdout =
      options.writeStdout ??
      ((chunk: string | Uint8Array) => {
        endpoint.postMessage(encodeThreadStdout(threadId, "stdout", encodeChunk(chunk)));
      });
    const writeStderr =
      options.writeStderr ??
      ((chunk: string | Uint8Array) => {
        endpoint.postMessage(encodeThreadStdout(threadId, "stderr", encodeChunk(chunk)));
      });
    const context: ThreadRunContext = {
      threadId,
      filename: frame.filename,
      ...(frame.eval === true ? { eval: true } : {}),
      workerData: frame.workerData,
      environment: frame.environment,
      parentPort,
      ...(frame.boot === undefined ? {} : { boot: frame.boot }),
      initPorts,
      writeStdout,
      writeStderr,
    };
    // 线程的寿命由**事件循环**决定（Node 语义）：入口模块执行完不等于线程结束，
    // 消息监听/定时器等句柄继续让线程活着；宿主用 terminate 或脚本用 process.exit
    // （ThreadExitSignal）结束线程。
    const running = options.main;
    void (async () => {
      try {
        await running(context);
      } catch (error) {
        if (error instanceof ThreadExitSignal) {
          finish(error.code);
          return;
        }
        fail(error);
      }
    })();
  };

  endpoint.onMessage((message, ports) => {
    if (closed || finished) return;
    const incomingPorts = ports ?? [];
    const frame = decodeThreadFrame(message);
    if (frame === null) {
      onLog("[thread] dropped an invalid frame");
      return;
    }
    switch (frame.t) {
      case "thread-init":
        runInit(frame, incomingPorts);
        return;
      case "thread-message":
        if (threadId === 0) {
          earlyMessages.push({ value: frame.data, ports: incomingPorts });
          return;
        }
        // 监听里抛 ThreadExitSignal = 脚本要求结束线程（process.exit 语义）；
        // 其它异常按线程错误上报。
        try {
          for (const listener of inbound) listener(frame.data, incomingPorts);
        } catch (error) {
          if (error instanceof ThreadExitSignal) finish(error.code);
          else fail(error);
        }
        return;
      case "thread-terminate":
        finish(frame.code);
        return;
      default:
        return;
    }
  });

  return {
    start() {
      // 监听已经在构造时注册；start 只作为装配方的显式标记（幂等）。
    },
    dispose() {
      closed = true;
      close();
    },
  };
}

/** 浏览器线程 Worker 的 `self` 结构面（tsconfig 不含 DOM lib，这里只描述用到的形状）。 */
export interface BrowserThreadScopeLike {
  postMessage(value: unknown, transfer?: readonly unknown[]): void;
  onmessage:
    ((event: { readonly data: unknown; readonly ports?: readonly unknown[] }) => void) | null;
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown; readonly ports?: readonly unknown[] }) => void,
  ): void;
  close(): void;
}

/**
 * 浏览器线程 Worker 的 `self` → {@link ThreadSelfEndpoint}。
 *
 * 用 `addEventListener` 而不是 `self.onmessage`：用户脚本（如 Emscripten 的 pthread glue）
 * 会改写 `globalThis.onmessage`，帧通道不能因此丢失。`postMessage` 也先绑定成函数引用，
 * 之后把 `globalThis.postMessage` 让给用户代码（见 {@link neutralizeWorkerGlobals}）。
 */
export function browserThreadSelfEndpoint(scope: BrowserThreadScopeLike): ThreadSelfEndpoint {
  const postMessage = scope.postMessage.bind(scope);
  return {
    postMessage: (message, transfer = []) => postMessage(message, transfer),
    onMessage: (listener) => {
      scope.addEventListener("message", (event) => listener(event.data, event.ports ?? []));
    },
    close: () => scope.close(),
  };
}

/**
 * 把线程 Worker 的**浏览器通道全局**让给用户脚本。
 *
 * 为什么需要：Emscripten 在 Node 环境下用 `worker_threads.parentPort` 通信，判断条件之一是
 * `!globalThis.postMessage`；浏览器线程 Worker 天生有 `globalThis.postMessage`，不隐藏它的话
 * pthread glue 会绕过 parentPort 直接发原始 worker 消息，帧协议被冲掉（表现为线程挂死）。
 * 我们的帧通道已经换成 `addEventListener`，所以这里可以安全地把这两个全局让出去。
 */
export function neutralizeWorkerGlobals(scope: BrowserThreadScopeLike): void {
  // onmessage：允许用户脚本重新赋值（Emscripten 会设 globalThis.onmessage）。
  try {
    Object.defineProperty(scope, "onmessage", {
      configurable: true,
      writable: true,
      value: null,
    });
  } catch {
    // 某些环境把 onmessage 定义成访问器：置空失败时保持原样（帧通道不依赖它）。
  }
  // postMessage：定义成可写 undefined，Emscripten 看到"没有"就会改用 parentPort。
  try {
    Object.defineProperty(scope, "postMessage", {
      configurable: true,
      writable: true,
      value: undefined,
    });
  } catch {
    // 同上：让不出去时不影响协议（只是 pthread glue 需要宿主的父端口绑定）。
  }
}
