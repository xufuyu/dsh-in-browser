/**
 * Wisp v1 客户端（协议层）：一条 WebSocket 上多路复用明文 TCP。包 = `[type u8][stream id u32 LE]
 * [payload]`（小端）：0x01 CONNECT、0x02 DATA、0x03 CONTINUE（payload 为 credit，单位是包）、
 * 0x04 CLOSE；握手 = 服务端在 stream 0 先发 CONTINUE，其 payload 是每条新流的初始 credit。
 * 本模块不做 DNS（host 原样进 CONNECT；假 IP ↔ 主机名映射在 `wisp-transport.ts` 注入）。
 * 派生自 unkernel `js/core/net-wisp.ts`（Copyright (C) 2026 Pooya Parsa，MIT License）。
 */

import { isTransportError, transportError } from "./transport.ts";
import { toBytesOrNull } from "../bytes.ts";
import type { NetErrorCode, NetErrno, TransportError } from "./transport.ts";

// ---------------------------------------------------------------------------
// 协议常量
// ---------------------------------------------------------------------------

export const WISP_PACKET = {
  CONNECT: 0x01,
  DATA: 0x02,
  CONTINUE: 0x03,
  CLOSE: 0x04,
} as const;

/** CONNECT payload 的第一字节：stream type。Wisp v1 目前只有 TCP。 */
export const WISP_STREAM_TYPE = {
  TCP: 0x01,
} as const;

export const WISP_CLOSE_REASON = {
  UNSPECIFIED: 0x01,
  /** 主动/正常关闭（对端在收到 CLOSE 时按正常 EOF 处理）。 */
  VOLUNTARY: 0x02,
  NETWORK_ERROR: 0x03,
  INVALID_INFO: 0x41,
  HOST_UNREACHABLE: 0x42,
  CONNECT_TIMEOUT: 0x43,
  CONNECTION_REFUSED: 0x44,
  TRANSFER_TIMEOUT: 0x47,
  BLOCKED_BY_PROXY: 0x48,
  THROTTLED: 0x49,
} as const;

/** 包头长度：[type u8][stream id u32]。 */
export const WISP_HEADER_BYTES = 5;

/** 默认 DATA 包上限：合并小写入，也把大块拆开。 */
export const WISP_DEFAULT_MAX_PACKET_BYTES = 64 * 1024;

/** 默认握手超时：服务端连不上时不能让调用方永远挂着。 */
export const WISP_DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;

/** 默认失败退避：避免每个新建连接都重试一遍死服务器。 */
export const WISP_DEFAULT_RETRY_DELAY_MS = 5_000;

/** CONNECT 里主机名的实际上限（DNS 名字最长 253，留点余量；再长直接拒绝，别让服务端拒绝）。 */
const MAX_HOSTNAME_BYTES = 255;

/** 关闭原因 → errno。0x02 是正常关闭，单独处理；未知原因按 ECONNRESET。 */
const CLOSE_REASON_ERRNO: Readonly<Record<number, { code: NetErrno; text: string }>> = {
  [WISP_CLOSE_REASON.UNSPECIFIED]: { code: "ECONNRESET", text: "unspecified error" },
  [WISP_CLOSE_REASON.NETWORK_ERROR]: { code: "ECONNRESET", text: "network error" },
  [WISP_CLOSE_REASON.INVALID_INFO]: { code: "EINVAL", text: "invalid info" },
  [WISP_CLOSE_REASON.HOST_UNREACHABLE]: { code: "EHOSTUNREACH", text: "host unreachable" },
  [WISP_CLOSE_REASON.CONNECT_TIMEOUT]: { code: "ETIMEDOUT", text: "connect timed out" },
  [WISP_CLOSE_REASON.CONNECTION_REFUSED]: { code: "ECONNREFUSED", text: "connection refused" },
  [WISP_CLOSE_REASON.TRANSFER_TIMEOUT]: { code: "ETIMEDOUT", text: "transfer timed out" },
  [WISP_CLOSE_REASON.BLOCKED_BY_PROXY]: { code: "EACCES", text: "blocked by the proxy" },
  [WISP_CLOSE_REASON.THROTTLED]: { code: "EBUSY", text: "throttled by the server" },
};

// ---------------------------------------------------------------------------
// WebSocket 抽象（注入；浏览器 Worker 用 globalThis.WebSocket）
// ---------------------------------------------------------------------------

/**
 * WebSocket 握手的额外参数。只有接受 `(url, { headers })` 的实现才会用到
 * （Node 侧的自建实现）；浏览器 `WebSocket` 第二参数是子协议，传对象会抛错，
 * 构造时会自动回退到 `(url)` 并打日志 —— 浏览器自己会带 Origin，服务端按 Origin 放行。
 */
export interface WispWebSocketInit {
  headers?: Record<string, string>;
}

/**
 * 只依赖实际用到的面，避免把 DOM 的 `WebSocket` 类型绑死在协议层
 * （Node 单测里注入 mock，宿主也可以自己包装）。binaryType 固定为 "arraybuffer"。
 */
export interface WispWebSocket {
  binaryType: string;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type WispWebSocketConstructor = new (url: string, init?: WispWebSocketInit) => WispWebSocket;

/** 取默认 WebSocket 实现：浏览器 Worker / Node 22+ 都有 globalThis.WebSocket。 */
function defaultWebSocketImpl(): WispWebSocketConstructor {
  const candidate = (globalThis as { WebSocket?: unknown }).WebSocket;
  if (typeof candidate === "function") return candidate as WispWebSocketConstructor;
  throw transportError(
    "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
    "wisp requires a WebSocket implementation: this environment has no globalThis.WebSocket; " +
      "the host must inject one via WebSocketImpl (a browser Worker has it built in)",
  );
}

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export interface WispClientOptions {
  /** 一个或多个 Wisp 服务端（ws:// 或 wss://）。多个时并发握手，最快的胜出。 */
  servers: string | readonly string[];
  /** 握手附加头（Origin 等）；只有接受 `(url, { headers })` 的 WebSocket 实现会发出去。 */
  headers?: Record<string, string>;
  /** WebSocket 实现；默认 globalThis.WebSocket。单测注入 mock。 */
  WebSocketImpl?: WispWebSocketConstructor;
  /** 单个 DATA 包的上限；队列里的数据按它合并/拆分。默认 64 KiB。 */
  maxPacketBytes?: number;
  /** WebSocket 握手超时（毫秒）。默认 10 s。 */
  handshakeTimeoutMs?: number;
  /** 全部服务器失败后的退避窗口（毫秒）。默认 5 s；测试传 0。 */
  retryDelayMs?: number;
  /** 诊断日志（默认静默）。 */
  log?: (message: string) => void;
}

/** 流事件。注意 Wisp 没有 connect ack：`onOpen` 只表示 CONNECT 已发出。 */
export interface WispStreamObserver {
  /**
   * 服务端 DATA。`chunk` 是本次 WebSocket 消息里的视图，**不能跨消息保留/复用**；
   * 需要留就自己拷贝。
   */
  onData(chunk: Uint8Array): void;
  /** 发送队列有进展（字节数减少）。用来释放写侧背压。 */
  onDrain?(): void;
  /** CONNECT 已发出（协议无 ack，尽快返回，不等待目标 TCP 建立）。 */
  onOpen?(): void;
  /** 流结束。`error === null` 表示对端主动正常关闭（CLOSE reason 0x02）。 */
  onClose(error: TransportError | null): void;
}

/** `WispClient.connect` 返回的流句柄（只做协议层收发，不是 Duplex；Duplex 在 wisp-transport）。 */
export interface WispStream {
  readonly id: number;
  /** 还没发出去的字节数（受 credit 限制）。 */
  readonly buffered: number;
  /** 入队；真正的发送由 credit 驱动（后台 pump）。 */
  write(chunk: Uint8Array): void;
  /** 主动关闭：发 CLOSE(默认 reason 0x02)；不回调 observer.onClose（调用方自己知道）。 */
  close(options?: { reason?: number }): void;
}

export interface WispClient {
  connect(host: string, port: number, observer: WispStreamObserver): WispStream;
  /** 丢弃底层 WebSocket 与全部流（幂等）；之后 connect 一律 ERR_TRANSPORT_CLOSED。 */
  close(): void;
  /** 当前是否有一条已握手的 WebSocket。 */
  readonly connected: boolean;
  /** 当前连接的服务器 URL（诊断用）；未连接为 null。 */
  readonly server: string | null;
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

const nowMs = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toBytes(data: unknown): Uint8Array | null {
  return toBytesOrNull(data);
}

/** 组一个协议包：[type][id u32][payload?]。 */
function makePacket(type: number, id: number, payload?: Uint8Array): Uint8Array {
  const frame = new Uint8Array(WISP_HEADER_BYTES + (payload === undefined ? 0 : payload.length));
  frame[0] = type;
  new DataView(frame.buffer).setUint32(1, id, true);
  if (payload !== undefined) frame.set(payload, WISP_HEADER_BYTES);
  return frame;
}

/** 关闭原因 → 错误（0x02 正常关闭返回 null）。 */
function closeReasonToError(reason: number, host: string, port: number): TransportError | null {
  if (reason === WISP_CLOSE_REASON.VOLUNTARY) return null;
  const known = CLOSE_REASON_ERRNO[reason];
  const text = known === undefined ? `close reason 0x${reason.toString(16)}` : known.text;
  const code = known === undefined ? "ECONNRESET" : known.code;
  return transportError(code as NetErrorCode, `wisp: ${text}`, { host, port, syscall: "connect" });
}

function safeClose(ws: WispWebSocket | null): void {
  if (ws === null) return;
  try {
    ws.close();
  } catch {
    /* 已经关闭/实现抛错都无所谓，调用方走的是"失败清理"路径 */
  }
}

function asTransportError(
  error: unknown,
  host: string,
  port: number,
  syscall = "connect",
): TransportError {
  if (isTransportError(error)) return error;
  return transportError("ECONNRESET", `wisp stream creation failed: ${messageOf(error)}`, {
    host,
    port,
    syscall,
  });
}

function assertPositiveInt(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw transportError("EINVAL", `${name} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

function nonNegativeInt(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw transportError("EINVAL", `${name} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

/** 校验建流目标；返回主机名的 UTF-8 字节。 */
function validateTarget(host: string, port: number): Uint8Array {
  if (typeof host !== "string" || host.length === 0) {
    throw transportError("EINVAL", "wisp connect: host must be a non-empty string", {
      port,
      syscall: "connect",
    });
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw transportError(
      "EINVAL",
      `wisp connect: port must be an integer in 0-65535, got ${String(port)}`,
      {
        host,
        syscall: "connect",
      },
    );
  }
  let hostBytes: Uint8Array;
  try {
    hostBytes = encoder.encode(host);
  } catch (error) {
    throw transportError(
      "EINVAL",
      `wisp connect: hostname cannot be encoded as UTF-8: ${messageOf(error)}`,
      {
        host,
        port,
      },
    );
  }
  if (hostBytes.length > MAX_HOSTNAME_BYTES) {
    throw transportError(
      "EINVAL",
      `wisp connect: hostname exceeds ${MAX_HOSTNAME_BYTES} bytes (${hostBytes.length})`,
      {
        host,
        port,
      },
    );
  }
  return hostBytes;
}

// ---------------------------------------------------------------------------
// 客户端
// ---------------------------------------------------------------------------

interface StreamState {
  readonly id: number;
  readonly host: string;
  readonly port: number;
  readonly observer: WispStreamObserver;
  queue: Uint8Array[];
  queuedBytes: number;
  credit: number;
  opened: boolean;
  done: boolean;
  pumpScheduled: boolean;
}

/**
 * 建一个 Wisp 客户端。一条客户端对应一条 WebSocket（多路复用所有流）；
 * WebSocket 断开后，下一次 `connect` 会重新握手。
 */
export function createWispClient(options: WispClientOptions): WispClient {
  if (options === null || typeof options !== "object") {
    throw new TypeError("createWispClient(options): an object is required");
  }

  const rawServers = typeof options.servers === "string" ? [options.servers] : [...options.servers];
  if (rawServers.length === 0) {
    throw transportError("EINVAL", "createWispClient: at least one wisp server URL is required");
  }
  for (const url of rawServers) {
    if (typeof url !== "string" || !/^wss?:\/\//iu.test(url)) {
      throw transportError(
        "EINVAL",
        `createWispClient: server URL must be ws:// or wss://, got ${String(url)}`,
      );
    }
  }
  const servers: readonly string[] = rawServers;

  const impl = options.WebSocketImpl ?? defaultWebSocketImpl();
  const headers = options.headers;
  const log = options.log ?? ((): void => {});
  const maxPacketBytes = assertPositiveInt(
    options.maxPacketBytes,
    "maxPacketBytes",
    WISP_DEFAULT_MAX_PACKET_BYTES,
  );
  const handshakeTimeoutMs = assertPositiveInt(
    options.handshakeTimeoutMs,
    "handshakeTimeoutMs",
    WISP_DEFAULT_HANDSHAKE_TIMEOUT_MS,
  );
  const retryDelayMs = nonNegativeInt(
    options.retryDelayMs,
    "retryDelayMs",
    WISP_DEFAULT_RETRY_DELAY_MS,
  );

  let socket: WispWebSocket | null = null;
  let serverUrl: string | null = null;
  let initialCredit = 0;
  let handshake: Promise<WispWebSocket> | null = null;
  let handshakeAbort: ((code: NetErrorCode, message: string) => void) | null = null;
  /** 并发握手用的所有 socket（失败时要一起关掉）。 */
  let racing: WispWebSocket[] = [];
  let failedAt = -Infinity;
  let closedByUser = false;
  let nextId = 1;
  const streams = new Map<number, StreamState>();

  function closeAllStreams(error: TransportError): void {
    for (const state of [...streams.values()]) finishStream(state, error);
  }

  function finishStream(state: StreamState, error: TransportError | null): void {
    if (state.done) return;
    state.done = true;
    streams.delete(state.id);
    state.queue.length = 0;
    state.queuedBytes = 0;
    try {
      state.observer.onClose(error);
    } catch (observerError) {
      log(`[net] wisp stream onClose callback threw: ${messageOf(observerError)}`);
    }
  }

  function handleSocketClosed(ws: WispWebSocket): void {
    if (ws !== socket) return;
    socket = null;
    serverUrl = null;
    log("[net] wisp connection closed (underlying WebSocket closed)");
    closeAllStreams(
      transportError("ECONNRESET", "wisp connection closed: underlying WebSocket closed", {
        syscall: "read",
      }),
    );
  }

  /** 握手成功后把 socket 定为当前连接：关掉其余竞争者、记初始 credit。 */
  function acceptHandshake(
    ws: WispWebSocket,
    url: string,
    credit: number,
    startedAt: number,
    settle: { resolve: (ws: WispWebSocket) => void },
  ): void {
    socket = ws;
    serverUrl = url;
    initialCredit = credit;
    failedAt = -Infinity;
    handshake = null;
    handshakeAbort = null;
    const sockets = racing;
    racing = [];
    for (const other of sockets) {
      if (other !== ws) safeClose(other);
    }
    log(
      `[net] wisp connected: ${url} (handshake ${Math.round(nowMs() - startedAt)} ms, initial credit ${credit} packets)`,
    );
    settle.resolve(ws);
  }

  function startHandshake(): Promise<WispWebSocket> {
    if (closedByUser) {
      return Promise.reject(
        transportError(
          "ERR_TRANSPORT_CLOSED",
          "wisp transport is closed; cannot open a new connection",
          {
            syscall: "connect",
          },
        ),
      );
    }
    if (socket !== null) return Promise.resolve(socket);
    if (handshake !== null) return handshake;
    const elapsed = nowMs() - failedAt;
    if (elapsed < retryDelayMs) {
      return Promise.reject(
        transportError(
          "ECONNREFUSED",
          `wisp server unavailable: ${Math.round(elapsed)} ms since the last failure, retry window of ${retryDelayMs} ms has not elapsed`,
          { syscall: "connect" },
        ),
      );
    }

    // 先建 promise、后开 socket：mock/宿主实现可能在构造期就同步回调，先赋值避免竞态。
    let resolveHandshake: (ws: WispWebSocket) => void = (): void => {};
    let rejectHandshake: (error: Error) => void = (): void => {};
    const promise = new Promise<WispWebSocket>((resolve, reject) => {
      resolveHandshake = resolve;
      rejectHandshake = reject;
    });
    handshake = promise;
    void promise.catch((): void => {
      /* 调用方（每个 connect）都会挂 then；这里只是兜住"没人在等"的极端情况 */
    });

    const sockets: WispWebSocket[] = [];
    racing = sockets;
    let settled = false;
    let pending = servers.length;
    const startedAt = nowMs();

    const fail = (code: NetErrorCode, text: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      handshake = null;
      handshakeAbort = null;
      failedAt = nowMs();
      for (const ws of sockets) safeClose(ws);
      racing = [];
      log(`[net] wisp handshake failed: ${text}`);
      rejectHandshake(transportError(code, text, { syscall: "connect" }));
    };
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      fail(
        "ETIMEDOUT",
        `wisp handshake timed out after ${handshakeTimeoutMs} ms: ${servers.map((url) => `"${url}"`).join(", ")}`,
      );
    }, handshakeTimeoutMs);
    handshakeAbort = (code, text): void => fail(code, text);

    for (const url of servers) {
      let ws: WispWebSocket;
      try {
        ws = openWebSocket(impl, url, headers, log);
      } catch (error) {
        log(`[net] wisp server ${url}: cannot establish WebSocket: ${messageOf(error)}`);
        pending -= 1;
        if (pending === 0 && !settled) {
          fail(
            "ECONNREFUSED",
            `all wisp servers are unavailable: ${servers.map((item) => `"${item}"`).join(", ")}`,
          );
        }
        continue;
      }
      sockets.push(ws);
      ws.onerror = (): void => {
        /* 浏览器里 error 之后必有关闭事件；这里只吞掉，避免误报未处理 */
      };
      ws.onclose = (): void => {
        if (ws === socket) {
          handleSocketClosed(ws);
          return;
        }
        if (settled) return;
        pending -= 1;
        if (pending === 0) {
          fail(
            "ECONNREFUSED",
            `all wisp servers are unavailable: ${servers.map((item) => `"${item}"`).join(", ")}`,
          );
        }
      };
      ws.onmessage = (event): void => {
        const bytes = toBytes(event.data);
        if (bytes === null || bytes.length < WISP_HEADER_BYTES) return;
        if (settled) {
          if (ws === socket) onPacket(bytes);
          return;
        }
        // 握手：服务端在 stream 0 上发的第一个 CONTINUE，payload = 初始 credit（单位：包）。
        if (bytes[0] !== WISP_PACKET.CONTINUE || bytes.length < WISP_HEADER_BYTES + 4) return;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (view.getUint32(1, true) !== 0) return;
        settled = true;
        clearTimeout(timer);
        acceptHandshake(ws, url, view.getUint32(WISP_HEADER_BYTES, true), startedAt, {
          resolve: resolveHandshake,
        });
      };
    }

    return promise;
  }

  function pump(state: StreamState): void {
    state.pumpScheduled = false;
    if (state.done || !state.opened) return;
    const ws = socket;
    if (ws === null) return;
    const before = state.queuedBytes;
    while (state.queue.length > 0 && state.credit > 0) {
      const packet = takeDataPacket(state);
      if (packet === null) break;
      try {
        ws.send(packet);
      } catch (error) {
        finishStream(
          state,
          transportError("ECONNRESET", `wisp DATA send failed: ${messageOf(error)}`, {
            host: state.host,
            port: state.port,
            syscall: "write",
          }),
        );
        return;
      }
      state.credit -= 1;
    }
    if (state.queuedBytes < before && state.observer.onDrain !== undefined) {
      try {
        state.observer.onDrain();
      } catch (observerError) {
        log(`[net] wisp stream onDrain callback threw: ${messageOf(observerError)}`);
      }
    }
  }

  /** 从队首取一个 DATA 包：合并小 chunk、拆分超限 chunk，最多 maxPacketBytes。 */
  function takeDataPacket(state: StreamState): Uint8Array | null {
    let budget = maxPacketBytes;
    const parts: Uint8Array[] = [];
    let total = 0;
    while (budget > 0 && state.queue.length > 0) {
      const head = state.queue[0];
      if (head.length <= budget) {
        parts.push(head);
        total += head.length;
        budget -= head.length;
        state.queue.shift();
      } else {
        parts.push(head.subarray(0, budget));
        total += budget;
        state.queue[0] = head.subarray(budget);
        budget = 0;
      }
    }
    if (total === 0) return null;
    const frame = new Uint8Array(WISP_HEADER_BYTES + total);
    frame[0] = WISP_PACKET.DATA;
    new DataView(frame.buffer).setUint32(1, state.id, true);
    let offset = WISP_HEADER_BYTES;
    for (const part of parts) {
      frame.set(part, offset);
      offset += part.length;
    }
    state.queuedBytes -= total;
    return frame;
  }

  function schedulePump(state: StreamState): void {
    if (state.pumpScheduled || state.done) return;
    state.pumpScheduled = true;
    queueMicrotask(() => {
      if (state.done) {
        state.pumpScheduled = false;
        return;
      }
      pump(state);
    });
  }

  function onPacket(bytes: Uint8Array): void {
    if (bytes.length < WISP_HEADER_BYTES) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const id = view.getUint32(1, true);
    const state = streams.get(id);
    if (state === undefined) return;
    switch (bytes[0]) {
      case WISP_PACKET.DATA: {
        if (bytes.length <= WISP_HEADER_BYTES) return;
        try {
          state.observer.onData(bytes.subarray(WISP_HEADER_BYTES));
        } catch (observerError) {
          log(`[net] wisp stream onData callback threw: ${messageOf(observerError)}`);
        }
        return;
      }
      case WISP_PACKET.CONTINUE: {
        if (bytes.length < WISP_HEADER_BYTES + 4) return;
        // CONTINUE 的 payload 是绝对值（收到就覆盖本地 credit），单位是"包"不是字节。
        state.credit = view.getUint32(WISP_HEADER_BYTES, true);
        pump(state);
        return;
      }
      case WISP_PACKET.CLOSE: {
        const reason =
          bytes.length > WISP_HEADER_BYTES
            ? bytes[WISP_HEADER_BYTES]
            : WISP_CLOSE_REASON.UNSPECIFIED;
        finishStream(state, closeReasonToError(reason, state.host, state.port));
        return;
      }
      default:
        return;
    }
  }

  return {
    connect(host: string, port: number, observer: WispStreamObserver): WispStream {
      if (closedByUser) {
        throw transportError(
          "ERR_TRANSPORT_CLOSED",
          "wisp transport is closed; cannot open a new connection",
          {
            host,
            port,
            syscall: "connect",
          },
        );
      }
      const hostBytes = validateTarget(host, port);
      const id = nextId++;
      const state: StreamState = {
        id,
        host,
        port,
        observer,
        queue: [],
        queuedBytes: 0,
        credit: 0,
        opened: false,
        done: false,
        pumpScheduled: false,
      };
      streams.set(id, state);

      startHandshake().then(
        (ws) => {
          if (state.done) return;
          if (closedByUser) {
            finishStream(
              state,
              transportError(
                "ERR_TRANSPORT_CLOSED",
                "wisp transport is closed; CONNECT was not sent",
                {
                  host,
                  port,
                  syscall: "connect",
                },
              ),
            );
            return;
          }
          const payload = new Uint8Array(3 + hostBytes.length);
          payload[0] = WISP_STREAM_TYPE.TCP;
          new DataView(payload.buffer).setUint16(1, port, true);
          payload.set(hostBytes, 3);
          try {
            ws.send(makePacket(WISP_PACKET.CONNECT, id, payload));
          } catch (error) {
            finishStream(
              state,
              transportError("ECONNRESET", `wisp CONNECT send failed: ${messageOf(error)}`, {
                host,
                port,
                syscall: "connect",
              }),
            );
            return;
          }
          state.credit = initialCredit;
          state.opened = true;
          if (observer.onOpen !== undefined) {
            try {
              observer.onOpen();
            } catch (observerError) {
              log(`[net] wisp stream onOpen callback threw: ${messageOf(observerError)}`);
            }
          }
          pump(state);
        },
        (error: unknown) => {
          if (state.done) return;
          finishStream(state, asTransportError(error, host, port));
        },
      );

      return {
        id,
        get buffered(): number {
          return state.queuedBytes;
        },
        write(chunk: Uint8Array): void {
          if (!(chunk instanceof Uint8Array)) {
            throw new TypeError("wisp stream.write(chunk): chunk must be a Uint8Array");
          }
          if (state.done) {
            throw transportError("EPIPE", "wisp stream is closed; cannot write", {
              host,
              port,
              syscall: "write",
            });
          }
          if (chunk.byteLength === 0) return;
          // 拷贝：调用方（Writable 的 chunk）可能在回调后复用底层 buffer。
          state.queue.push(new Uint8Array(chunk));
          state.queuedBytes += chunk.byteLength;
          schedulePump(state);
        },
        close(closeOptions?: { reason?: number }): void {
          if (state.done) return;
          state.done = true;
          streams.delete(id);
          state.queue.length = 0;
          state.queuedBytes = 0;
          const reason = closeOptions?.reason ?? WISP_CLOSE_REASON.VOLUNTARY;
          if (state.opened && socket !== null) {
            try {
              socket.send(makePacket(WISP_PACKET.CLOSE, id, Uint8Array.of(reason)));
            } catch {
              /* 底层已经在断，没发出去也无所谓 */
            }
          }
        },
      };
    },

    close(): void {
      if (closedByUser) return;
      closedByUser = true;
      handshakeAbort?.("ERR_TRANSPORT_CLOSED", "wisp transport is closed; handshake cancelled");
      handshakeAbort = null;
      handshake = null;
      const current = socket;
      socket = null;
      serverUrl = null;
      const sockets = racing;
      racing = [];
      for (const ws of sockets) safeClose(ws);
      safeClose(current);
      closeAllStreams(
        transportError("ERR_TRANSPORT_CLOSED", "wisp transport was closed (close())", {
          syscall: "read",
        }),
      );
    },

    get connected(): boolean {
      return socket !== null;
    },

    get server(): string | null {
      return serverUrl;
    },
  };
}

/**
 * 建 WebSocket。带 headers 时先试 `(url, { headers })`；实现不接受（浏览器把第二参数
 * 当子协议数组，传对象会抛 TypeError）就退回 `(url)`，并说明 headers 被忽略 ——
 * 浏览器会按自己的规则带 Origin，这不是"静默降级成功"，日志里能看见。
 */
function openWebSocket(
  impl: WispWebSocketConstructor,
  url: string,
  headers: Record<string, string> | undefined,
  log: (message: string) => void,
): WispWebSocket {
  let ws: WispWebSocket;
  const hasHeaders = headers !== undefined && Object.keys(headers).length > 0;
  if (hasHeaders) {
    try {
      ws = new impl(url, { headers });
    } catch (error) {
      log(
        `[net] WebSocket implementation rejects headers (browsers send Origin themselves); ignored: ${messageOf(error)}`,
      );
      ws = new impl(url);
    }
  } else {
    ws = new impl(url);
  }
  ws.binaryType = "arraybuffer";
  return ws;
}
