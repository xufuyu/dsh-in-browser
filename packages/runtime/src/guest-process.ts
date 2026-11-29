/**
 * guest 进程服务（VM Worker 内）：用 unkernel 的流式进程 API 提供 `child_process` 后端。
 * 只有 VM Worker 持有 `KernelInstance`，所以 `proc-*` op 在这里拦截、不转发 capd（capd 只做 fs）。
 * 采用 poll 而非推送：capability lane 是请求/响应模型；每条流按 64 KiB 块有界缓冲，超过
 * `MAX_STREAM_BYTES` 按 Node `maxBuffer` 语义杀掉并报 ENOBUFS，不静默截断。
 */
import type { KernelInstance, ExecResult, Subprocess } from "unkernel";
import {
  decodeWireHeader,
  decodeWireRequest,
  encodeWireResponse,
  WIRE_HEADER_BYTES,
} from "./capability/wire.ts";

/** 单条流最多缓冲的字节数（Node 的 `maxBuffer` 默认 1 MiB；bash 工具/测试给 8 MiB 余量）。 */
const MAX_STREAM_BYTES = 8 * 1024 * 1024;
/** 已结束的进程记录保留时长（客户端最后几次 poll 还能拿到尾部）。 */
const RETIRED_TTL_MS = 30_000;

interface ProcEntry {
  readonly sub: Subprocess;
  stdout: Uint8Array[];
  stderr: Uint8Array[];
  stdoutBytes: number;
  stderrBytes: number;
  stdoutClosed: boolean;
  stderrClosed: boolean;
  exit: { code: number | null; signal: string | null } | null;
  error: string | null;
  readonly stdin: WritableStreamDefaultWriter<Uint8Array | string>;
  retiredAt: number | null;
  pumpDone: Promise<void>;
}

export interface GuestProcRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: Uint8Array;
}

export interface GuestProcessService {
  /** 命中 `/proc-*` 时返回 Response；不是本服务路径返回 undefined。 */
  handle(vm: KernelInstance, request: GuestProcRequest): Promise<Response | undefined>;
  /** capability 二进制帧入口（VM Worker 拦截 `proc-*` op 时调用）。 */
  handleWire(vm: KernelInstance, requestFrame: Uint8Array): Promise<Uint8Array>;
  /** 机器重开：收掉残留进程，但服务本身继续可用。 */
  reset(): void;
  disposeAll(): void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const jsonResponse = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
const textResponse = (value: string, status = 200): Response => new Response(value, { status });
const errorResponse = (code: string, message: string, status = 500): Response =>
  // 同步 lane 用 `{code,message}` 平铺形状（Broker parseError 直接把它写回 SAB）。
  jsonResponse({ code, message }, status);

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
};
const fromBase64 = (value: string): Uint8Array => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

const splitNul = (value: string | null): string[] =>
  value === null || value === "" ? [] : value.split("\0").filter((item) => item !== "");
const parseEnv = (value: string | null): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const pair of splitNul(value)) {
    const equals = pair.indexOf("=");
    if (equals > 0) env[pair.slice(0, equals)] = pair.slice(equals + 1);
  }
  return env;
};

function createEntry(sub: Subprocess, log: (message: string) => void): ProcEntry {
  const entry: ProcEntry = {
    sub,
    stdout: [],
    stderr: [],
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutClosed: false,
    stderrClosed: false,
    exit: null,
    error: null,
    stdin: sub.stdin.getWriter(),
    retiredAt: null,
    pumpDone: Promise.resolve(),
  };
  const pump = async (
    stream: ReadableStream<Uint8Array>,
    kind: "stdout" | "stderr",
  ): Promise<void> => {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done === true) break;
        if (value === undefined || value.byteLength === 0) continue;
        const bytes = entry[`${kind}Bytes`] + value.byteLength;
        if (bytes > MAX_STREAM_BYTES) {
          entry.error = `output exceeded ${String(MAX_STREAM_BYTES)} bytes (ENOBUFS)`;
          entry.sub.kill("SIGKILL");
          break;
        }
        entry[kind].push(value.slice());
        entry[`${kind}Bytes`] = bytes;
      }
    } catch (error) {
      entry.error ??= error instanceof Error ? error.message : String(error);
    } finally {
      entry[kind === "stdout" ? "stdoutClosed" : "stderrClosed"] = true;
      try {
        reader.releaseLock();
      } catch {
        // 已释放。
      }
    }
  };
  entry.pumpDone = Promise.all([pump(sub.stdout, "stdout"), pump(sub.stderr, "stderr")]).then(
    () => undefined,
  );
  void sub.ended.then(
    (end) => {
      entry.exit =
        end.type === "exit"
          ? { code: end.code, signal: null }
          : end.type === "signal"
            ? { code: null, signal: String(end.signal) }
            : { code: null, signal: null };
      // ended 只在两条流读到 EXIT 后 settle；再 pumpDone 兜底一下，确保尾部数据进 ring。
      void entry.pumpDone.then(() => {
        entry.retiredAt = Date.now();
        log(`[proc] pid=${String(sub.pid)} exited code=${String(entry.exit?.code ?? "null")}`);
      });
    },
    (error: unknown) => {
      entry.error ??= error instanceof Error ? error.message : String(error);
      entry.retiredAt = Date.now();
    },
  );
  return entry;
}

function drain(
  chunks: Uint8Array[],
  bytes: number,
): { chunks: Uint8Array[]; bytes: number; data: Uint8Array } {
  if (bytes === 0) return { chunks, bytes: 0, data: new Uint8Array(0) };
  const data = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { chunks: [], bytes: 0, data };
}

/** 创建 guest 进程服务。 */
export function createGuestProcessService(
  log: (message: string) => void = () => {},
): GuestProcessService {
  const entries = new Map<number, ProcEntry>();
  let disposed = false;

  const sweep = (): void => {
    const cutoff = Date.now() - RETIRED_TTL_MS;
    for (const [pid, entry] of entries) {
      if (entry.retiredAt !== null && entry.retiredAt < cutoff) entries.delete(pid);
    }
  };

  const getEntry = (url: URL): ProcEntry | undefined => {
    const pid = Number(url.searchParams.get("id"));
    return Number.isInteger(pid) ? entries.get(pid) : undefined;
  };

  const spawn = async (vm: KernelInstance, url: URL): Promise<Response> => {
    const cmd = url.searchParams.get("cmd");
    if (cmd === null || cmd === "")
      return errorResponse("EINVAL", "proc-spawn: cmd is required", 400);
    const args = splitNul(url.searchParams.get("args"));
    const cwd = url.searchParams.get("cwd") ?? undefined;
    const env = parseEnv(url.searchParams.get("env"));
    const uidText = url.searchParams.get("uid");
    const user = uidText === null ? undefined : Number(uidText);
    try {
      const sub = await vm.spawn(cmd, args, {
        pty: false,
        ...(cwd === undefined ? {} : { cwd }),
        ...(Object.keys(env).length === 0 ? {} : { env }),
        ...(user === undefined || !Number.isInteger(user) ? {} : { user }),
      });
      entries.set(sub.pid, createEntry(sub, log));
      return jsonResponse({ pid: sub.pid });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResponse("ESPAWN", message, 500);
    }
  };

  const poll = (url: URL): Response => {
    sweep();
    const entry = getEntry(url);
    if (entry === undefined) return errorResponse("ESRCH", "proc-poll: no such process", 404);
    const out = drain(entry.stdout, entry.stdoutBytes);
    entry.stdout = out.chunks;
    entry.stdoutBytes = out.bytes;
    const err = drain(entry.stderr, entry.stderrBytes);
    entry.stderr = err.chunks;
    entry.stderrBytes = err.bytes;
    return jsonResponse({
      pid: entry.sub.pid,
      stdout: toBase64(out.data),
      stderr: toBase64(err.data),
      stdoutClosed: entry.stdoutClosed,
      stderrClosed: entry.stderrClosed,
      exited: entry.exit !== null,
      code: entry.exit?.code ?? null,
      signal: entry.exit?.signal ?? null,
      error: entry.error,
    });
  };

  const run = async (
    vm: KernelInstance,
    url: URL,
    body: Uint8Array | undefined,
  ): Promise<Response> => {
    const cmd = url.searchParams.get("cmd");
    if (cmd === null || cmd === "")
      return errorResponse("EINVAL", "proc-run: cmd is required", 400);
    const args = splitNul(url.searchParams.get("args"));
    const cwd = url.searchParams.get("cwd") ?? undefined;
    const env = parseEnv(url.searchParams.get("env"));
    const input = body === undefined || body.byteLength === 0 ? undefined : body;
    const maxBufferText = url.searchParams.get("maxBuffer");
    const maxBuffer = maxBufferText === null ? MAX_STREAM_BYTES : Number(maxBufferText);
    const uidText = url.searchParams.get("uid");
    const user = uidText === null ? undefined : Number(uidText);
    try {
      const result: ExecResult<Uint8Array> = await vm.exec(cmd, args, {
        encoding: "buffer",
        maxBuffer: Number.isInteger(maxBuffer) && maxBuffer > 0 ? maxBuffer : MAX_STREAM_BYTES,
        ...(input === undefined ? {} : { input }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(Object.keys(env).length === 0 ? {} : { env }),
        ...(user === undefined || !Number.isInteger(user) ? {} : { user }),
      });
      return jsonResponse({
        pid: "pid" in result ? ((result as { pid?: number }).pid ?? null) : null,
        code: result.exitCode,
        signal: result.signal,
        stdout: toBase64(result.stdout),
        stderr: toBase64(result.stderr),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResponse("ERUN", `proc-run failed: ${message}`, 500);
    }
  };

  return {
    async handle(vm, request) {
      if (!request.path.startsWith("/proc-")) return undefined;
      if (disposed) return errorResponse("ESHUTDOWN", "VM is shutting down", 503);
      const url = new URL(`http://vm${request.path}`);
      switch (url.pathname) {
        case "/proc-spawn":
          // 异步 fetch 用 POST；同步 lane（spawn 的 pid 握手）走 GET（Broker 的 bodyMethods
          // 不含 spawn，没有请求体）。
          return request.method === "POST" || request.method === "GET"
            ? spawn(vm, url)
            : textResponse("method not allowed", 405);
        case "/proc-poll":
          return poll(url);
        case "/proc-run":
          return request.method === "POST"
            ? run(vm, url, request.body)
            : textResponse("method not allowed", 405);
        case "/proc-stdin":
        case "/proc-stdin-eof":
        case "/proc-kill": {
          const entry = getEntry(url);
          if (entry === undefined) return errorResponse("ESRCH", "no such process", 404);
          if (url.pathname === "/proc-kill") {
            const signal = url.searchParams.get("signal") ?? "SIGTERM";
            try {
              entry.sub.kill(signal);
              return jsonResponse({ ok: true });
            } catch (error) {
              return errorResponse(
                "ESRCH",
                error instanceof Error ? error.message : String(error),
                500,
              );
            }
          }
          if (url.pathname === "/proc-stdin-eof") {
            try {
              await entry.stdin.close();
              return jsonResponse({ ok: true });
            } catch (error) {
              return errorResponse(
                "EPIPE",
                error instanceof Error ? error.message : String(error),
                500,
              );
            }
          }
          try {
            await entry.stdin.write(request.body ?? new Uint8Array(0));
            return jsonResponse({ ok: true });
          } catch (error) {
            return errorResponse(
              "EPIPE",
              error instanceof Error ? error.message : String(error),
              500,
            );
          }
        }
        default:
          return errorResponse("ENOENT", `unknown proc endpoint: ${url.pathname}`, 404);
      }
    },
    async handleWire(vm, requestFrame) {
      const header = decodeWireHeader(requestFrame);
      const request = decodeWireRequest(header, requestFrame.subarray(WIRE_HEADER_BYTES));
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(request.params)) {
        if (value !== undefined && value !== null) query.set(key, String(value));
      }
      const bodyOp = request.op === "proc-run" || request.op === "proc-stdin";
      const response = await this.handle(vm, {
        method:
          bodyOp || (request.body !== undefined && request.body.byteLength > 0) ? "POST" : "GET",
        path: `/${request.op}${query.size === 0 ? "" : `?${query.toString()}`}`,
        ...(request.body === undefined ? {} : { body: request.body }),
      });
      if (response === undefined) {
        return encodeWireResponse({
          id: request.id,
          status: 404,
          error: true,
          kind: "json",
          body: new TextEncoder().encode(
            JSON.stringify({ code: "ENOENT", message: "unknown proc op" }),
          ),
        });
      }
      const body = new Uint8Array(await response.arrayBuffer());
      return encodeWireResponse({
        id: request.id,
        status: response.status,
        error: response.status >= 400,
        kind: (response.headers.get("content-type") ?? "").includes("json")
          ? "json"
          : body.byteLength > 0
            ? "binary"
            : "empty",
        body,
      });
    },
    reset() {
      for (const entry of entries.values()) {
        try {
          entry.sub.kill("SIGKILL");
        } catch {
          // 已经结束。
        }
      }
      entries.clear();
    },
    disposeAll() {
      disposed = true;
      for (const entry of entries.values()) {
        try {
          entry.sub.kill("SIGKILL");
        } catch {
          // 已经结束。
        }
      }
      entries.clear();
    },
  };
}

export { fromBase64 as decodeProcBase64 };
