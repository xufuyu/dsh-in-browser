/**
 * 走 capd 的 TCP 数据面连 guest 里的 `127.0.0.1:<port>`。
 *
 * **为什么不 `vm.connect`**：那条路是 unkernel 的 kwtty，guest 里为每条连接 fork 一个 relay
 * 进程（见 `vm-worker.ts` 里 `handlePreviewFetch` 上的注释）。capd 是本来就在跑的 guest 守护
 * 进程，由它自己 `connect(2)` 再 splice，只有线程、没有进程 —— 预览路由（HTTP + WebSocket）
 * 和 node 运行时的 `net.connect` 最终都该走这一条。
 *
 * 流程与 `node-runtime/net/capd-transport.ts` 一致：
 *   1. 控制面发 `tcp-connect`（走 capability 连接池，一次往返）→ JSON `{token, ...}`；
 *   2. 数据面 vsock 写 `token\n`，capd 回一行 `OK\n`（失败回 `ERR <code> <message>\n`）；
 *   3. 之后是裸字节流。**`OK\n` 同一批读到的剩余字节属于载荷**，必须原样交给调用方 ——
 *      vsock 一次读完全可能把握手行和响应头拼在一起。
 *
 * capd 侧 pending token 的 TTL 是 10 s（`tcp.rs`），所以「发控制请求 → 开数据面」必须紧接着做；
 * 这里两步之间没有 await 之外的等待。
 */
import {
  CAPD_HANDSHAKE_MAX_BYTES,
  encodeCapdTokenLine,
  readCapdHandshake,
} from "@dshweb/node-runtime/net/capd-tcp";
import type { GuestSocket } from "./bridge.ts";
import {
  WIRE_HEADER_BYTES,
  decodeWireHeader,
  decodeWireResponse,
  encodeWireRequest,
} from "./capability/wire.ts";

export interface CapdConnectDeps {
  /** 发一条 capability 帧并读回响应帧（VM Worker 的 `capabilityWireCall`）。 */
  readonly control: (frame: ArrayBuffer, timeoutMs: number) => Promise<Uint8Array>;
  /** 打开数据面 vsock（VM Worker 的 `vsockConnect(tcpDataPort)`）。 */
  readonly openData: () => Promise<GuestSocket>;
  /** `tcp-connect` 的等待上限。默认 30 s（capd 自己的 connect 超时上限也是 30 s）。 */
  readonly controlTimeoutMs?: number;
  /** 数据面 `token\n → OK\n` 的等待上限。默认 5 s。 */
  readonly handshakeTimeoutMs?: number;
}

const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;

const decoder = new TextDecoder();

/**
 * 连 guest 里 `127.0.0.1:<port>`，返回一个可直接交给 `GuestConnectionPool` 的 socket。
 *
 * 失败一律抛带真实原因的错误（capd 的 errno 代码 + message、或握手的 `ERR` 行）；
 * 绝不返回一条"看起来接上了"的连接。
 */
export async function capdConnect(deps: CapdConnectDeps, port: number): Promise<GuestSocket> {
  const request = encodeWireRequest({ id: 0, op: "tcp-connect", params: { port } });
  const frame = await deps.control(
    toArrayBuffer(request),
    deps.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS,
  );
  const token = await requestToken(frame, port);
  const data = await deps.openData();
  try {
    return await handshake(
      data,
      token,
      port,
      deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    );
  } catch (error) {
    // 握手失败：把这条数据面连接收掉，别留一条半死的 vsock 占着 capd 的 splice 线程。
    try {
      data.close();
    } catch {
      // 已经关了。
    }
    throw error;
  }
}

/** 解析 `tcp-connect` 的响应帧，取出 token。 */
async function requestToken(frame: Uint8Array, port: number): Promise<string> {
  if (frame.byteLength < WIRE_HEADER_BYTES) {
    throw new Error(
      `capd tcp-connect to 127.0.0.1:${String(port)} returned a truncated frame ` +
        `(${String(frame.byteLength)} B < ${String(WIRE_HEADER_BYTES)} B header)`,
    );
  }
  const header = decodeWireHeader(frame.subarray(0, WIRE_HEADER_BYTES));
  const response = decodeWireResponse(header, frame.subarray(WIRE_HEADER_BYTES));
  const text = decoder.decode(response.body);
  if (response.error || response.status < 200 || response.status >= 300) {
    throw new Error(
      `capd tcp-connect to 127.0.0.1:${String(port)} failed: ${describeErrorBody(text, response.status)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error(
      `capd tcp-connect to 127.0.0.1:${String(port)} returned unparseable JSON: ${truncate(text)}`,
    );
  }
  const token = (parsed as { token?: unknown } | null)?.token;
  if (typeof token !== "string" || token === "") {
    throw new Error(
      `capd tcp-connect to 127.0.0.1:${String(port)} returned no token: ${truncate(text)}`,
    );
  }
  return token;
}

/** 写 token 行、读 `OK` 行，把剩下的字节接回读端。 */
async function handshake(
  data: GuestSocket,
  token: string,
  port: number,
  timeoutMs: number,
): Promise<GuestSocket> {
  const target = `127.0.0.1:${String(port)}`;
  const writer = data.writable.getWriter();
  try {
    await withDeadline(
      writer.write(encodeCapdTokenLine(token)),
      timeoutMs,
      `writing the data-plane token for ${target}`,
    );
  } finally {
    try {
      writer.releaseLock();
    } catch {
      // 已经被关闭。
    }
  }
  const reader = data.readable.getReader();
  try {
    const rest = await readHandshakeResult(reader, timeoutMs, target);
    return {
      readable: streamFrom(rest, reader, target),
      writable: data.writable,
      closed: data.closed,
      close: () => data.close(),
    };
  } catch (error) {
    // 握手被拒绝/超时：这条 reader 没人要了，取消它，否则 vsock 那头一直等着我们消费。
    void reader.cancel().catch(() => {});
    throw error;
  }
}

/**
 * 从 token 行之后的字节流读握手结果。
 *
 * 切分规则本身在 `@dshweb/node-runtime/net/capd-tcp`：capd 的 `OK\n` 常与第一条业务数据同批
 * 到达，行尾之后的字节必须原样交还给调用方。
 */
async function readHandshakeResult(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  target: string,
): Promise<Uint8Array> {
  let buffered = new Uint8Array(0);
  for (;;) {
    const result = await withDeadline(
      reader.read(),
      timeoutMs,
      `waiting for the data-plane handshake of ${target}`,
    );
    if (result.done === true) {
      throw new Error(
        `capd data plane for ${target} closed before the handshake ` +
          `(${String(buffered.byteLength)} B received)`,
      );
    }
    if (result.value !== undefined && result.value.byteLength > 0) {
      buffered = concat(buffered, result.value);
    }
    const outcome = readCapdHandshake(buffered);
    if (outcome.kind === "ok") return outcome.rest;
    if (outcome.kind === "error") {
      throw new Error(
        `capd data plane for ${target} refused the token: ${outcome.code}: ${outcome.message}`,
      );
    }
    if (buffered.byteLength > CAPD_HANDSHAKE_MAX_BYTES) {
      throw new Error(
        `capd data plane for ${target} sent a handshake line longer than ` +
          `${String(CAPD_HANDSHAKE_MAX_BYTES)} B (protocol desync)`,
      );
    }
  }
}

/**
 * 把"同一批里多读到的剩余字节"接回读端。
 *
 * 两个坑：`pull` 里**不能空手返回**（ReadableStream 在没有 enqueue 的情况下不会再 pull 下一次，
 * 流会永久挂住），所以读到空块要继续读；`cancel` 必须把底层 reader 一起取消，否则 vsock 那头
 * 会一直挂着等我们消费。
 */
function streamFrom(
  leftover: Uint8Array,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  target: string,
): ReadableStream<Uint8Array> {
  let pending: Uint8Array = leftover;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (pending.byteLength > 0) {
          const chunk = pending;
          pending = new Uint8Array(0);
          controller.enqueue(chunk);
          return;
        }
        for (;;) {
          const { done, value } = await reader.read();
          if (done === true) {
            controller.close();
            return;
          }
          if (value !== undefined && value.byteLength > 0) {
            controller.enqueue(value);
            return;
          }
        }
      } catch (error) {
        controller.error(
          new Error(
            `capd data plane for ${target} failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    },
    cancel() {
      return reader.cancel().catch(() => undefined);
    },
  });
}

/** 让一个可能永不 settle 的 promise 有期限；超时抛带上下文的错误。 */
async function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${String(ms)} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function truncate(text: string): string {
  const flat = text.replace(/[\r\n]+/gu, " ");
  return flat.length <= 200 ? flat : `${flat.slice(0, 200)}…`;
}

/** capd 的错误体是 `{"code":"ENOENT","message":"…"}`；解析不了就原样带出来。 */
function describeErrorBody(text: string, status: number): string {
  try {
    const parsed = JSON.parse(text) as { code?: unknown; message?: unknown } | null;
    const code = typeof parsed?.code === "string" ? parsed.code : null;
    const message = typeof parsed?.message === "string" ? parsed.message : null;
    if (message !== null) return `${code ?? `HTTP ${String(status)}`}: ${message}`;
  } catch {
    // 不是 JSON：下面原样带出来。
  }
  return truncate(text) === "" ? `HTTP ${String(status)} (empty body)` : truncate(text);
}
