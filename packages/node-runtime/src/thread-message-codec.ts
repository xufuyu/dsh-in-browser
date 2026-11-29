/**
 * 线程帧编解码（`ThreadHost` ↔ `node-thread-worker` 的线上格式）。
 *
 * 这里只有**结构化克隆安全**的值：跨 Worker 的消息不能带函数/类实例/MessagePort
 * 以外的东西，所以信封是一层显式的小协议，而不是把内部对象直接 postMessage。
 * 端口（MessagePort）单独放在 `ports` 里随 `postMessage(message, transfer)` 转移，
 * 不参与 JSON 化。
 */

/** 线程协议版本：不匹配直接拒绝（不做兼容猜测）。 */
export const THREAD_PROTOCOL_VERSION = 1;

export interface ThreadEnvironment {
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly execArgv: readonly string[];
  /** 线程继承的 guest pid（与主运行时相同：线程不是进程）。 */
  readonly pid: number;
  /** 创建它的 host-worker 标识（诊断用）。 */
  readonly hostId: string;
}

/** 线程 stdout/stderr 帧：宿主决定写到哪里（浏览器里就是 host-worker 自己的输出）。 */
export interface ThreadStdioFrame {
  readonly t: "thread-stdout";
  readonly v: number;
  readonly threadId: number;
  readonly stream: "stdout" | "stderr";
  readonly text: string;
}

export type ThreadFrame =
  | ThreadStdioFrame
  | {
      readonly t: "thread-init";
      readonly v: number;
      readonly threadId: number;
      readonly filename: string;
      readonly workerData: unknown;
      readonly environment: ThreadEnvironment;
      /** `eval: true`：`filename` 是源码而不是入口路径（Node 的 Worker eval 语义）。 */
      readonly eval?: boolean;
    }
  | { readonly t: "thread-ready"; readonly v: number; readonly threadId: number }
  | {
      readonly t: "thread-message";
      readonly v: number;
      readonly threadId: number;
      readonly data: unknown;
    }
  | {
      readonly t: "thread-exit";
      readonly v: number;
      readonly threadId: number;
      readonly code: number;
    }
  | {
      readonly t: "thread-error";
      readonly v: number;
      readonly threadId: number;
      readonly message: string;
      readonly stack?: string;
    }
  | {
      readonly t: "thread-terminate";
      readonly v: number;
      readonly threadId: number;
      readonly code: number;
    };

const invalid = (detail: string): Error =>
  Object.assign(new Error(`invalid thread frame: ${detail}`), { code: "EINVAL" });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 入口帧：由 host 发给刚建好的线程 Worker。 */
export function encodeThreadInit(input: {
  readonly threadId: number;
  readonly filename: string;
  readonly workerData: unknown;
  readonly environment: ThreadEnvironment;
  /** `eval: true`：`filename` 是源码而不是入口路径。 */
  readonly eval?: boolean;
  /** 启动载荷（资产 SAB、树容器、TLS wasm 等）；结构化克隆安全的值，端口走 transfer list。 */
  readonly boot?: unknown;
}): ThreadFrame {
  if (!Number.isInteger(input.threadId) || input.threadId <= 0) {
    throw invalid(`threadId must be a positive integer (got ${String(input.threadId)})`);
  }
  if (typeof input.filename !== "string" || input.filename === "") {
    throw invalid("filename must be a non-empty string");
  }
  return {
    t: "thread-init",
    v: THREAD_PROTOCOL_VERSION,
    threadId: input.threadId,
    filename: input.filename,
    workerData: input.workerData,
    environment: input.environment,
    ...(input.eval === true ? { eval: true } : {}),
    ...(input.boot === undefined ? {} : { boot: input.boot }),
  };
}

export function encodeThreadReady(threadId: number): ThreadFrame {
  return { t: "thread-ready", v: THREAD_PROTOCOL_VERSION, threadId };
}

export function encodeThreadMessage(threadId: number, data: unknown): ThreadFrame {
  return { t: "thread-message", v: THREAD_PROTOCOL_VERSION, threadId, data };
}

export function encodeThreadExit(threadId: number, code: number): ThreadFrame {
  return {
    t: "thread-exit",
    v: THREAD_PROTOCOL_VERSION,
    threadId,
    code: Number.isInteger(code) ? code : 0,
  };
}

export function encodeThreadStdout(
  threadId: number,
  stream: "stdout" | "stderr",
  text: string,
): ThreadStdioFrame {
  return { t: "thread-stdout", v: THREAD_PROTOCOL_VERSION, threadId, stream, text };
}

export function encodeThreadError(threadId: number, error: unknown): ThreadFrame {
  const detail =
    error instanceof Error
      ? { message: error.message, ...(error.stack === undefined ? {} : { stack: error.stack }) }
      : { message: String(error) };
  return { t: "thread-error", v: THREAD_PROTOCOL_VERSION, threadId, ...detail };
}

export function encodeThreadTerminate(threadId: number, code = 1): ThreadFrame {
  return { t: "thread-terminate", v: THREAD_PROTOCOL_VERSION, threadId, code };
}

/** 解析任意入站消息；非法/未知帧返回 null（调用方按协议错处理，不猜测）。 */
export function decodeThreadFrame(value: unknown): ThreadFrame | null {
  if (!isRecord(value)) return null;
  const t = value.t;
  if (typeof t !== "string") return null;
  if (value.v !== THREAD_PROTOCOL_VERSION) return null;
  const threadId = value.threadId;
  if (typeof threadId !== "number" || !Number.isInteger(threadId) || threadId <= 0) return null;
  switch (t) {
    case "thread-init": {
      if (typeof value.filename !== "string" || value.filename === "") return null;
      if (!isRecord(value.environment)) return null;
      const environment = value.environment;
      if (typeof environment.cwd !== "string" || typeof environment.pid !== "number") return null;
      if (!Array.isArray(environment.execArgv) || !isRecord(environment.env)) return null;
      return {
        t,
        v: THREAD_PROTOCOL_VERSION,
        threadId,
        filename: value.filename,
        workerData: value.workerData,
        environment: environment as unknown as ThreadEnvironment,
        ...(value.eval === true ? { eval: true } : {}),
        ...(value.boot === undefined ? {} : { boot: value.boot }),
      };
    }
    case "thread-ready":
      return { t, v: THREAD_PROTOCOL_VERSION, threadId };
    case "thread-message":
      return { t, v: THREAD_PROTOCOL_VERSION, threadId, data: value.data };
    case "thread-stdout": {
      if (value.stream !== "stdout" && value.stream !== "stderr") return null;
      if (typeof value.text !== "string") return null;
      return {
        t,
        v: THREAD_PROTOCOL_VERSION,
        threadId,
        stream: value.stream,
        text: value.text,
      };
    }
    case "thread-exit": {
      if (typeof value.code !== "number" || !Number.isInteger(value.code)) return null;
      return { t, v: THREAD_PROTOCOL_VERSION, threadId, code: value.code };
    }
    case "thread-error": {
      if (typeof value.message !== "string") return null;
      return {
        t,
        v: THREAD_PROTOCOL_VERSION,
        threadId,
        message: value.message,
        ...(typeof value.stack === "string" ? { stack: value.stack } : {}),
      };
    }
    case "thread-terminate": {
      if (typeof value.code !== "number" || !Number.isInteger(value.code)) return null;
      return { t, v: THREAD_PROTOCOL_VERSION, threadId, code: value.code };
    }
    default:
      return null;
  }
}
