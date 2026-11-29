/**
 * `CapdDataOpen` 的消息端口实现：把一条 `MessageChannel` 端点包成 capd 数据面要求的真 `Duplex`
 * （写/读/背压）。帧形状与 `@dshweb/runtime` 的 `NetDataFrame` 同形 —— 这里不 import 它，
 * node-runtime 不能反向依赖 runtime 包。握手（`token\n → OK\n`）由 `capd-transport.ts` 做，
 * 本文件只搬字节：两个方向都靠 credit 窗口把压力传回 capd 的 guest socket 发送缓冲。
 */

import { isTransportError, transportError } from "./transport.ts";
import { toBytesOrNull } from "../bytes.ts";
import type { NetStream } from "./transport.ts";
import type { CapdDataChannel, CapdDataOpen } from "./capd-transport.ts";

/** 与 runtime/protocol.ts 的 `NetDataFrame` 同形（依赖方向不允许 import）。 */
export type MessageDataFrame =
  | { readonly t: "open-ok" }
  | { readonly t: "open-error"; readonly code?: string; readonly message: string }
  | { readonly t: "data"; readonly data: ArrayBuffer; readonly seq?: number; readonly len?: number }
  | { readonly t: "credit"; readonly bytes: number }
  | { readonly t: "end" }
  | { readonly t: "close" }
  | { readonly t: "error"; readonly code?: string; readonly message: string };

/** 只用到的最小 MessagePort 面（浏览器 MessagePort 是它的超集；单测用假端口）。 */
export interface MessagePortLike {
  postMessage(message: unknown, transfer?: readonly object[]): void;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  start?(): void;
  close?(): void;
}

/** 交给宿主 `node:stream` 构造 `Duplex` 的四个钩子（Node 的 DuplexOptions 同形）。 */
export interface MessageDuplexHandlers {
  read(size?: number): void;
  /** Node 的 `_write(chunk, encoding, callback)` 三参形态（encoding 在字节模式下恒 `"buffer"`）。 */
  write(chunk: Uint8Array, encoding: string, callback: (error?: Error | null) => void): void;
  final(callback: (error?: Error | null) => void): void;
  destroy(error: Error | null, callback: (error: Error | null) => void): void;
}

/** 宿主注入的 Duplex（真实对象是 `node:stream` 的 Duplex）。 */
export interface MessageDuplex extends NetStream {
  push(chunk: Uint8Array | null): boolean;
  unshift(chunk: Uint8Array): void;
  readableEnded?: boolean;
  /** `null` = 还没决定流模式；false = 暂停态；true = flowing。 */
  readonly readableFlowing?: boolean | null;
}

export interface MessageDataOpenOptions {
  /** 用 token 建一条数据面端口（宿主实现：capability 客户端 `openData(token)`）。 */
  readonly open: (token: string) => MessagePortLike;
  /** 用宿主 `node:stream` 的 `Duplex` 构造器建流。 */
  readonly createDuplex: (handlers: MessageDuplexHandlers) => MessageDuplex;
  /** 信用窗口（字节）；默认 256 KiB（与 `NET_DATA_WINDOW` 一致）。 */
  readonly window?: number;
  /** 等 `open-ok` 的超时（默认 5000 ms；不能让它 60 s 挂着）。 */
  readonly openTimeoutMs?: number;
  readonly setTimeout?: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
  readonly log?: (message: string) => void;
}

const DEFAULT_WINDOW = 256 * 1024;
const DEFAULT_OPEN_TIMEOUT_MS = 5_000;

function toBytes(value: unknown): Uint8Array | null {
  return toBytesOrNull(value);
}

export function createMessageDataOpen(options: MessageDataOpenOptions): CapdDataOpen {
  if (options === null || typeof options !== "object") {
    throw new TypeError("createMessageDataOpen(options): an object is required");
  }
  if (typeof options.open !== "function") {
    throw new TypeError("createMessageDataOpen: open(token) must be a function");
  }
  if (typeof options.createDuplex !== "function") {
    throw new TypeError("createMessageDataOpen: createDuplex(handlers) must be a function");
  }
  const window = options.window ?? DEFAULT_WINDOW;
  const openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
  const log = options.log ?? ((): void => {});
  const setTimeoutFn =
    options.setTimeout ??
    ((callback: () => void, ms: number): unknown => globalThis.setTimeout(callback, ms));
  const clearTimeoutFn =
    options.clearTimeout ??
    ((handle: unknown): void => {
      globalThis.clearTimeout(handle as number);
    });

  return (token: string): Promise<CapdDataChannel> =>
    new Promise<CapdDataChannel>((resolve, reject) => {
      let port: MessagePortLike;
      try {
        port = options.open(token);
      } catch (error) {
        reject(openFailure(error));
        return;
      }

      let settled = false;
      let closed = false;
      let timer: unknown = null;
      let duplex: MessageDuplex | null = null;
      /** 下游在途字节（VM 已发、本端还没回 credit）。 */
      let downstreamInFlight = 0;
      /** 已经 push 进 Duplex、但还没回 credit 的字节（等 `read()` 或 push 成功）。 */
      let downstreamUncredited = 0;
      /** 上游在途字节（本端已写、VM 还没回 credit）。 */
      let upstreamInFlight = 0;
      /** 上行帧序号（诊断：VM 端据此发现丢帧，不静默错位）。 */
      let txSeq = 0;
      let pendingWriteCallback: ((error?: Error | null) => void) | null = null;

      const post = (frame: MessageDataFrame, transfer?: readonly object[]): void => {
        if (closed) {
          // 连接已经结束：把 transfer 的字节释放掉即可（没有接收方）。
          return;
        }
        try {
          port.postMessage(frame, transfer);
        } catch (error) {
          // 端口对端已经关了：按连接结束处理，不把异常抛进 net.js 的回调栈。
          finish(
            transportError("ECONNRESET", `capd data plane port is closed: ${errorText(error)}`, {
              syscall: "write",
            }),
          );
        }
      };

      const flushCredits = (): void => {
        if (downstreamUncredited <= 0) return;
        const bytes = downstreamUncredited;
        downstreamUncredited = 0;
        downstreamInFlight = Math.max(0, downstreamInFlight - bytes);
        post({ t: "credit", bytes });
      };

      const flushWriteCallback = (): void => {
        if (pendingWriteCallback === null || upstreamInFlight > window) return;
        const callback = pendingWriteCallback;
        pendingWriteCallback = null;
        callback(null);
      };

      const detach = (): void => {
        if (timer !== null) {
          clearTimeoutFn(timer);
          timer = null;
        }
        port.onmessage = null;
        closed = true;
      };

      const fail = (error: Error): void => {
        if (settled) {
          // open-ok 之后才失败：错误交给 Duplex 的 destroy 路径（'error' + 'close' 事件）。
          duplex?.destroy(error);
          return;
        }
        settled = true;
        detach();
        try {
          port.close?.();
        } catch {
          /* 已经关了 */
        }
        reject(error);
      };

      const finish = (error?: Error): void => {
        if (error !== undefined) {
          fail(error);
          return;
        }
        if (closed) return;
        detach();
        if (settled) {
          const stream = duplex;
          // 对端正常关闭：先让读侧 EOF（readable 'end'），再销毁释放句柄。
          if (stream !== null && stream.readableEnded !== true) {
            try {
              stream.push(null);
            } catch {
              /* 已关闭 */
            }
          }
          try {
            stream?.destroy();
          } catch {
            /* 已经关了 */
          }
        }
        try {
          port.close?.();
        } catch {
          /* 已经关了 */
        }
      };

      // 构造 Duplex 时宿主会立即读 options，回调也可能已经被调用，所以 handlers 用闭包，
      // 不依赖 duplex 已赋值。
      duplex = options.createDuplex({
        read(): void {
          // 消费者要更多数据：把"等 read 才回"的 credit 放出去。
          flushCredits();
        },
        write(
          chunk: Uint8Array,
          _encoding: string,
          callback: (error?: Error | null) => void,
        ): void {
          const bytes = toBytes(chunk);
          if (bytes === null) {
            callback(transportError("EINVAL", "capd data plane: write payload is not bytes"));
            return;
          }
          // 必须复制出独立 buffer：Node 的 `Buffer` 常是 64 KiB 内存池里的视图，
          // `bytes.slice()` 在 Buffer 上是 subarray 语义（仍指向同一池），transfer
          // `copy.buffer` 会把整块池写进 guest socket，业务流里凭空多出 65536 B、WS 大消息错位。
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          upstreamInFlight += copy.byteLength;
          post({ t: "data", data: copy.buffer, seq: txSeq++, len: copy.byteLength }, [copy.buffer]);
          if (upstreamInFlight <= window) {
            callback(null);
            return;
          }
          // 在途超窗：先挂起 callback，VM 的 credit 回来后再放行（背压在这里生效）。
          pendingWriteCallback = callback;
        },
        final(callback: (error?: Error | null) => void): void {
          post({ t: "end" });
          callback(null);
        },
        destroy(error: Error | null, callback: (error: Error | null) => void): void {
          detach();
          // 主动关闭也要告诉 VM 收掉 vsock（否则 guest 侧 socket 会一直挂着）。
          try {
            port.postMessage({ t: "close" } satisfies MessageDataFrame);
          } catch {
            /* 对端已经关了 */
          }
          try {
            port.close?.();
          } catch {
            /* 已经关了 */
          }
          callback(error);
        },
      });

      const onFrame = (frame: MessageDataFrame): void => {
        if (!settled) {
          if (frame.t === "open-ok") {
            settled = true;
            if (timer !== null) {
              clearTimeoutFn(timer);
              timer = null;
            }
            resolve(duplex as CapdDataChannel);
            return;
          }
          if (frame.t === "open-error") {
            settled = true;
            detach();
            try {
              port.close?.();
            } catch {
              /* 已经关了 */
            }
            reject(
              transportError(
                typeof frame.code === "string" ? frame.code : "ENODEV",
                `capd data plane open failed: ${frame.message}`,
                { syscall: "connect" },
              ),
            );
            return;
          }
          log(`[net] data plane received frame ${frame.t} before open-ok; ignoring`);
          return;
        }
        switch (frame.t) {
          case "data": {
            const bytes = toBytes(frame.data);
            if (bytes === null || bytes.byteLength === 0) return;
            downstreamInFlight += bytes.byteLength;
            downstreamUncredited += bytes.byteLength;
            const stream = duplex;
            if (stream === null) return;
            const accepted = stream.push(bytes);
            // 低于 highWaterMark 就放行下一块；到 HWM 时等 read() 再回 credit（真背压）。
            if (accepted && stream.readableFlowing !== false) flushCredits();
            return;
          }
          case "credit": {
            const bytes = typeof frame.bytes === "number" && frame.bytes > 0 ? frame.bytes : 0;
            upstreamInFlight = Math.max(0, upstreamInFlight - bytes);
            flushWriteCallback();
            return;
          }
          case "end": {
            const stream = duplex;
            if (stream !== null && stream.readableEnded !== true) {
              try {
                stream.push(null);
              } catch {
                /* 已关闭 */
              }
            }
            return;
          }
          case "error": {
            fail(
              transportError(
                typeof frame.code === "string" ? frame.code : "ECONNRESET",
                `capd data plane stream error: ${frame.message}`,
                { syscall: "read" },
              ),
            );
            return;
          }
          case "close": {
            finish();
            return;
          }
          default:
            return;
        }
      };

      port.onmessage = (event): void => {
        const frame = event.data as MessageDataFrame;
        if (frame === null || typeof frame !== "object") return;
        try {
          onFrame(frame);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      };
      port.start?.();

      timer = setTimeoutFn(() => {
        const error = transportError(
          "ETIMEDOUT",
          `capd data plane received no open-ok within ${String(openTimeoutMs)} ms (VM Worker not attached to the vsock data port?)`,
          { syscall: "connect" },
        );
        settled = true;
        detach();
        try {
          port.close?.();
        } catch {
          /* 已经关了 */
        }
        reject(error);
      }, openTimeoutMs);
    });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function openFailure(error: unknown): Error {
  if (isTransportError(error)) return error;
  return transportError(
    "ENODEV",
    `capd data plane port request failed: ${errorText(error)}; next: check the Broker→VM net-open handoff and capd --data-port`,
    { syscall: "connect" },
  );
}
