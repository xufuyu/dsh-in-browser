/**
 * `NetTransport` 的 Wisp 实现：把 `wisp.ts` 的协议流包成真 `Duplex`（`node:stream` 由宿主注入，
 * 运行时源码不能静态 import `node:*`）。DNS 用假 IP：`resolve()` 分配稳定的 198.18.0.0/15 地址，
 * `connect()` 反查回主机名放进 CONNECT（真解析在服务端），于是 `dns.lookup()` 与 `net.connect()`
 * 看到同一份映射。写方向由 credit 驱动（队列没排空就不回调 Writable），读方向 Wisp v1 没有服务端
 * 流控，只能计数。派生自 unkernel `js/core/net-wisp.ts`（Copyright (C) 2026 Pooya Parsa，MIT License）。
 */

import { TransportError, transportError } from "./transport.ts";
import { toBytesOrNull } from "../bytes.ts";
import type { NetConnectOptions, NetStream, NetTransport } from "./transport.ts";
import { createWispClient } from "./wisp.ts";
import type {
  WispClient,
  WispStream,
  WispStreamObserver,
  WispWebSocketConstructor,
} from "./wisp.ts";

// 假 IP 解析器

/** 198.18.0.0/15（RFC 2544 基准测试段，不会被公网路由，适合当假地址）。 */
const FAKE_BASE = ((198 << 24) | (18 << 16)) >>> 0;
const FAKE_SIZE = 1 << 17;

/** 结构化最小面；将来换 DoH 只换 `resolve`，`wisp.ts` 不用动。 */
export interface NetResolver {
  /** 主机名 → 地址列表。IP 字面量原样返回（与 Node dns.lookup 的"不查 DNS"一致）。 */
  resolve(host: string): Promise<string[]>;
  /** 反查：`resolve` 分配出去的地址还原成主机名；不是假地址返回 undefined。 */
  reverse(address: string): string | undefined;
  /** 是否只是路由用的假地址（诊断/上层决定可信度）。 */
  readonly fake: boolean;
}

function isIPv4Literal(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return false;
    if (Number(part) > 255) return false;
  }
  return true;
}

function ipv4ToUint32(address: string): number {
  const parts = address.split(".");
  return (
    ((Number(parts[0]) << 24) |
      (Number(parts[1]) << 16) |
      (Number(parts[2]) << 8) |
      Number(parts[3])) >>>
    0
  );
}

function uint32ToIPv4(value: number): string {
  return `${value >>> 24}.${(value >>> 16) & 0xff}.${(value >>> 8) & 0xff}.${value & 0xff}`;
}

/** 是否是本模块 fake resolver 会发出的地址段。 */
export function isWispFakeAddress(address: string): boolean {
  if (!isIPv4Literal(address)) return false;
  const value = ipv4ToUint32(address);
  return value >= FAKE_BASE && value < FAKE_BASE + FAKE_SIZE;
}

/**
 * 默认解析器：每个主机名拿一个稳定的假地址，`reverse` 能还原。
 *
 * 浏览器 Worker 里没有 c-ares，而 Wisp 的 CONNECT 本来就把主机名交给服务端解析，客户端只需要
 * 一个地址让 dns/net 两边对得上。坏域名不会在 resolve 阶段失败，真正的失败发生在 Wisp CLOSE
 * （ECONNREFUSED/EHOSTUNREACH）。
 */
export function createFakeIpResolver(): NetResolver {
  const hostToAddress = new Map<string, string>();
  const addressToHost = new Map<string, string>();
  let cursor = 1 % FAKE_SIZE;

  const nextAddress = (): string => {
    for (let attempt = 0; attempt < FAKE_SIZE; attempt += 1) {
      const value = (FAKE_BASE + cursor) >>> 0;
      cursor = (cursor + 1) % FAKE_SIZE;
      if (value === FAKE_BASE) continue; // 198.18.0.0 是网段基址，别分配
      const address = uint32ToIPv4(value);
      if (!addressToHost.has(address)) return address;
    }
    throw transportError(
      "EBUSY",
      "fake DNS address pool exhausted (all of 198.18.0.0/15 allocated)",
      {
        syscall: "lookup",
      },
    );
  };

  return {
    fake: true,
    async resolve(host: string): Promise<string[]> {
      if (typeof host !== "string" || host.length === 0) {
        throw transportError("EINVAL", "dns lookup: host must be a non-empty string", {
          syscall: "lookup",
        });
      }
      if (isIPv4Literal(host)) return [host];
      const cached = hostToAddress.get(host);
      if (cached !== undefined) return [cached];
      const address = nextAddress();
      hostToAddress.set(host, address);
      addressToHost.set(address, host);
      return [address];
    },
    reverse(address: string): string | undefined {
      if (!isIPv4Literal(address)) return undefined;
      return addressToHost.get(address);
    },
  };
}

// Duplex 抽象（node:stream.Duplex 由宿主注入）

/** 本模块会用到的 Duplex 面（读侧 push / 写侧回调 / 状态位）。 */
export interface WispDuplex extends NetStream {
  push(chunk: Uint8Array | null): boolean;
}

/** `node:stream` 的 Duplex 构造器；测试直接传 `import { Duplex } from "node:stream"`。 */
export type WispDuplexConstructor = new (options: Record<string, unknown>) => WispDuplex;

// createWispTransport

export interface WispTransportOptions {
  /** 一个或多个 Wisp 服务端；多个时并发握手，最快者胜出（故障转移）。 */
  servers: string | readonly string[];
  /** 握手附加头（Origin 等），浏览器里会被 WebSocket 忽略（浏览器自己带 Origin）。 */
  headers?: Record<string, string>;
  /** WebSocket 实现；默认 globalThis.WebSocket。 */
  WebSocketImpl?: WispWebSocketConstructor;
  /** `node:stream` 的 Duplex 构造器。浏览器 Worker 里从运行时 require("node:stream") 注入。 */
  Duplex: WispDuplexConstructor;
  /** DNS 解析器；默认 `createFakeIpResolver()`。 */
  resolver?: NetResolver;
  /** 单个 DATA 包上限（默认 64 KiB）。 */
  maxPacketBytes?: number;
  /** WebSocket 握手超时（默认 10 s）。 */
  handshakeTimeoutMs?: number;
  /** 全部服务器失败后的退避窗口（默认 5 s）。 */
  retryDelayMs?: number;
  /** 诊断日志。 */
  log?: (message: string) => void;
}

/** transport 的诊断计数（供单测或调试读取）。 */
export interface WispTransportStats {
  /** 读侧 `push()` 返回 false 的次数（Wisp v1 无法把背压传回服务端，只能计数）。 */
  readBackpressure: number;
  /** 成功建立的流数。 */
  streams: number;
  /** 建流失败数（握手失败/参数非法等）。 */
  connectFailures: number;
}

/** `createWispTransport` 的返回值：NetTransport + 诊断计数。 */
export interface WispTransport extends NetTransport {
  readonly stats: WispTransportStats;
}

function toBytesChunk(chunk: unknown): Uint8Array | null {
  return toBytesOrNull(chunk);
}

/**
 * 把一个 Wisp 客户端包成 `NetTransport`。
 *
 * 失败语义（与真 socket 不同，必须知道）：
 *   - `connect()` 在 Wisp 握手完成 + CONNECT 已发出后就 resolve；Wisp v1 没有 connect ack，
 *     目标拒绝连接不会 reject 这里，而是在返回的流上以 `error`（ECONNREFUSED）出现；
 *   - 对端正常关闭（CLOSE 0x02）→ 读端 EOF（`end`）、写端结束，Duplex 收尾（`close`）。
 */
export function createWispTransport(options: WispTransportOptions): WispTransport {
  if (options === null || typeof options !== "object") {
    throw new TypeError("createWispTransport(options): an object is required");
  }
  if (typeof options.Duplex !== "function") {
    throw transportError(
      "ERR_INVALID_ARG_VALUE",
      'createWispTransport requires a Duplex constructor: pass { Duplex: require("node:stream").Duplex }' +
        " (runtime sources cannot import node:stream statically, the host must inject it)",
    );
  }
  const log = options.log ?? ((): void => {});
  const resolver = options.resolver ?? createFakeIpResolver();
  const stats: WispTransportStats = { readBackpressure: 0, streams: 0, connectFailures: 0 };
  const client: WispClient = createWispClient({
    servers: options.servers,
    headers: options.headers,
    WebSocketImpl: options.WebSocketImpl,
    maxPacketBytes: options.maxPacketBytes,
    handshakeTimeoutMs: options.handshakeTimeoutMs,
    retryDelayMs: options.retryDelayMs,
    log,
  });
  let closed = false;

  const closedError = (): TransportError =>
    transportError(
      "ERR_TRANSPORT_CLOSED",
      "WispTransport is closed (cannot open streams after close())",
      {
        syscall: "connect",
      },
    );

  const transport: WispTransport = {
    stats,
    async connect(
      host: string,
      port: number,
      connectOptions: NetConnectOptions = {},
    ): Promise<NetStream> {
      if (closed) throw closedError();
      if (typeof host !== "string" || host.length === 0) {
        throw transportError("EINVAL", "net.connect: host must be a non-empty string", {
          port,
          syscall: "connect",
        });
      }
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw transportError(
          "EINVAL",
          `net.connect: port must be an integer in 0-65535, got ${String(port)}`,
          {
            host,
            syscall: "connect",
          },
        );
      }
      if (connectOptions.signal?.aborted === true) {
        throw transportError("ABORT_ERR", "net.connect was aborted", {
          host,
          port,
          syscall: "connect",
        });
      }
      // 假 IP → 主机名；IP 字面量/主机名原样交给 Wisp（服务端再解析）。
      const target = resolver.reverse(host) ?? host;

      let wisp: WispStream | null = null;
      let openedOk = false;
      let failed = false;
      let destroyed = false;
      let pendingWrite: ((error?: Error | null) => void) | null = null;
      let openResolve: (() => void) | null = null;
      let openReject: ((error: Error) => void) | null = null;
      const opened = new Promise<void>((resolve, reject) => {
        openResolve = resolve;
        openReject = reject;
      });
      // connect() 自己会 await；这里兜住"等待方先超时、opened 之后才 reject"的时序。
      void opened.catch((): void => {});

      const flushWrite = (): void => {
        if (pendingWrite === null) return;
        const callback = pendingWrite;
        pendingWrite = null;
        callback();
      };

      // 顺序很关键：Duplex 的回调闭包先引用 wisp 变量，协议流在下面创建。
      const duplex = new options.Duplex({
        read(): void {
          // 数据由 Wisp DATA 主动 push；Duplex 的读缓冲自己管水位。
        },
        write(
          chunk: Uint8Array,
          _encoding: string,
          callback: (error?: Error | null) => void,
        ): void {
          const bytes = toBytesChunk(chunk);
          if (bytes === null) {
            callback(new TypeError("WispTransport writes accept only Uint8Array/Buffer"));
            return;
          }
          if (destroyed || wisp === null) {
            callback(
              transportError("EPIPE", "WispTransport stream is closed and cannot be written", {
                host,
                port,
                syscall: "write",
              }),
            );
            return;
          }
          try {
            wisp.write(bytes);
          } catch (error) {
            callback(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          // credit 背压：队列没排空就扣住 Writable 的 callback，等 onDrain 放行。
          if (wisp.buffered > 0) pendingWrite = callback;
          else callback();
        },
        final(callback: (error?: Error | null) => void): void {
          // Wisp v1 没有半关：客户端 FIN 不转发，服务端仍可继续发数据。
          callback();
        },
        destroy(error: Error | null, callback: (error?: Error | null) => void): void {
          destroyed = true;
          pendingWrite = null;
          const current = wisp;
          wisp = null;
          try {
            current?.close();
          } catch {
            /* 协议层关闭失败不影响 Duplex 收尾 */
          }
          callback(error);
        },
      });

      const observer: WispStreamObserver = {
        onOpen(): void {
          if (failed || destroyed) {
            // 超时/取消之后握手才成功：立刻把半成品关掉，别让调用方拿到。
            try {
              wisp?.close();
            } catch {
              /* ignore */
            }
            return;
          }
          openedOk = true;
          const resolve = openResolve;
          openResolve = null;
          openReject = null;
          resolve?.();
        },
        onData(chunk: Uint8Array): void {
          if (destroyed) return;
          if (!duplex.push(chunk)) stats.readBackpressure += 1;
        },
        onDrain(): void {
          // 只有队列真的排空才放行 Writable 的 callback：onDrain 在"有进展"时就会来，
          // credit 只补了一部分时必须继续扣着，背压才是 credit 驱动的。
          if (wisp !== null && wisp.buffered === 0) flushWrite();
        },
        onClose(error: TransportError | null): void {
          if (failed) return;
          if (!openedOk) {
            const reject = openReject;
            openResolve = null;
            openReject = null;
            reject?.(
              error ??
                transportError("ECONNRESET", "wisp stream closed before open", {
                  host,
                  port,
                  syscall: "connect",
                }),
            );
            return;
          }
          if (error !== null) {
            duplex.destroy(error);
            return;
          }
          // 正常关闭：读端 EOF + 写端结束，autoDestroy 负责发 'close'。
          if (!duplex.readableEnded) duplex.push(null);
          if (pendingWrite !== null) {
            // 还有数据卡在 credit 上没发出去：如实报 EPIPE（不能假装写成），
            // 回调带错误会让 Writable 自己进入 error/destroy，不需要再 end()。
            const callback = pendingWrite;
            pendingWrite = null;
            callback(
              transportError("EPIPE", "wisp peer closed with unsent data", {
                host,
                port,
                syscall: "write",
              }),
            );
            return;
          }
          if (!duplex.writableEnded) duplex.end();
        },
      };

      try {
        wisp = client.connect(target, port, observer);
        stats.streams += 1;
      } catch (error) {
        stats.connectFailures += 1;
        destroyed = true;
        try {
          duplex.destroy();
        } catch {
          /* 还没返回给调用方，收掉半成品即可 */
        }
        throw error instanceof Error ? error : new Error(String(error));
      }

      // connect 的 timeout/abort 只覆盖到 CONNECT 发出（Wisp 没有 ack）。
      const timeoutMs = connectOptions.timeoutMs;
      const signal = connectOptions.signal;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let abortListener: (() => void) | null = null;
      try {
        if (timeoutMs !== undefined || signal !== undefined) {
          const waiters: Promise<unknown>[] = [opened];
          if (timeoutMs !== undefined) {
            const timeout = new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                reject(
                  transportError(
                    "ETIMEDOUT",
                    `net.connect timed out after ${timeoutMs} ms: ${host}:${port}`,
                    {
                      host,
                      port,
                      syscall: "connect",
                    },
                  ),
                );
              }, timeoutMs);
            });
            void timeout.catch((): void => {});
            waiters.push(timeout);
          }
          if (signal !== undefined) {
            const aborted = new Promise<never>((_resolve, reject) => {
              abortListener = (): void => {
                reject(
                  transportError("ABORT_ERR", `net.connect was aborted: ${host}:${port}`, {
                    host,
                    port,
                    syscall: "connect",
                  }),
                );
              };
              signal.addEventListener("abort", abortListener, { once: true });
              if (signal.aborted) abortListener();
            });
            void aborted.catch((): void => {});
            waiters.push(aborted);
          }
          await Promise.race(waiters);
        } else {
          await opened;
        }
      } catch (error) {
        failed = true;
        stats.connectFailures += 1;
        try {
          wisp?.close();
        } catch {
          /* ignore */
        }
        wisp = null;
        destroyed = true;
        try {
          duplex.destroy();
        } catch {
          /* ignore */
        }
        throw error instanceof Error ? error : new Error(String(error));
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (signal !== undefined && abortListener !== null)
          signal.removeEventListener("abort", abortListener);
      }

      // 报给 net.Socket 的身份信息：remoteAddress 保持调用方传进来的地址（可能是假 IP），
      // 另挂一个 non-standard 的 remoteHost 让上层/诊断能看到真正的主机名。
      const surface = duplex as unknown as Record<string, unknown>;
      surface.remoteAddress = host;
      surface.remotePort = port;
      surface.remoteHost = target;
      return duplex;
    },

    async resolve(host: string): Promise<string[]> {
      if (closed) throw closedError();
      const addresses = await resolver.resolve(host);
      return addresses;
    },

    close(): void {
      if (closed) return;
      closed = true;
      log("[net] WispTransport closed");
      client.close();
    },
  };

  return transport;
}
