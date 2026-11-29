/**
 * `NetTransport` 的 guest 桥：控制面是 capd vsock 端口上的 HTTP/1.1 + JSON（`/tcp-*`），数据面是
 * 第二个 vsock 端口（首帧 `token\n` → `OK\n` 后即裸字节流）。`requestSync` 必须有：libuv 的
 * bind/listen 是同步语义，拿不到真实端口或 EADDRINUSE 不能假装成功。握手后 `OK\n` 之后的多余
 * 字节必须 `unshift()` 回去（可能是第一个请求头）；返回的流是暂停态，写端 `end()` 表达 FIN。
 */

import { TransportError, isTransportError, transportError } from "./transport.ts";
import { concatBytes as mergeBytes } from "../bytes.ts";
import { CAPD_HANDSHAKE_MAX_BYTES, encodeCapdTokenLine, readCapdHandshake } from "./capd-tcp.ts";
import type { NetConnectOptions, NetErrorCode, NetStream, NetTransport } from "./transport.ts";

// 控制面

/** capd 控制面的一个请求（端点 + query/JSON body；host 适配层负责变成 HTTP）。 */
export interface CapdControlRequest {
  readonly method: "GET" | "POST";
  /** 例如 `"/tcp-connect"`。 */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number>>;
  readonly body?: Readonly<Record<string, unknown>>;
}

/** capd 控制面的响应：非 2xx 或带 `x-dsh-cap-error` 头表示失败，body 为 `{code,message}`。 */
export interface CapdControlResponse {
  readonly status: number;
  /** 头名大小写不敏感（实现里统一小写键比较）。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 已解析的 JSON body（204 时没有）。 */
  readonly body?: unknown;
}

/**
 * 控制面通道。`request` 必须给；`requestSync` 可选 —— 有它才支持 `listen`。
 *
 * 实现方通常是宿主适配器（VM Worker 的 vsock HTTP、DSH Worker 的 Broker SAB lane）；
 * 单测里是内存 mock（`test/net-capd-mock.mjs`）。
 */
export interface CapdControlPlane {
  request(request: CapdControlRequest): Promise<CapdControlResponse> | CapdControlResponse;
  requestSync?(request: CapdControlRequest): CapdControlResponse;
}

// 数据面

/**
 * `openData(token)` 返回的数据面连接。
 *
 * 要求是宿主注入的**真 `Duplex`**（`node:stream`）：需要 `unshift` 把握手后多出来的
 * 字节放回去（`NetStream` 的公共面没有 unshift，所以这里显式扩展）。
 */
export interface CapdDataChannel extends NetStream {
  unshift(chunk: Uint8Array): void;
}

export type CapdDataOpen = (token: string) => Promise<CapdDataChannel>;

// 结果形状（capd 契约里的 JSON）

/** `/tcp-listen` 的监听句柄（供 `tcp_wrap` 的 Server 模式持有）。 */
export interface CapdListener {
  /** capd 的 listener id（不透明数字）。 */
  readonly id: unknown;
  /** 真实绑定端口（`port:0` 时是 guest 内核分配的端口）。 */
  readonly port: number;
  /** 真实绑定地址（guest loopback，通常是 `127.0.0.1`）。 */
  readonly address: string;
  /** 被 unlisten / capd 侧关闭后为 true；`accept` 返回 null 即调用方停止循环。 */
  readonly closed: boolean;
}

/** capd `/tcp-stats` 的形状（字段可能随 capd 演进，透传给诊断即可）。 */
export interface CapdTcpStats {
  readonly dataPort?: number;
  readonly pending?: number;
  readonly listeners?: number;
  readonly liveConnections?: number;
  readonly stats?: Readonly<Record<string, number>>;
  readonly [key: string]: unknown;
}

/** transport 自己的诊断计数（供单测或调试读取；与 capd 的 `/tcp-stats` 无关）。 */
export interface CapdTransportStats {
  connects: number;
  connectFailures: number;
  accepts: number;
  acceptFailures: number;
  handshakes: number;
  handshakeFailures: number;
  listeners: number;
  liveStreams: number;
  closedTokens: number;
}

// 选项

export interface CapdTransportOptions {
  readonly control: CapdControlPlane;
  /** 打开第二 vsock 端口的数据连接（尚未握手）。 */
  readonly openData: CapdDataOpen;
  /** `/tcp-connect` 的建连超时（默认 5000，capd 上限 30000）。 */
  readonly connectTimeoutMs?: number;
  /** 数据面 `token\n → OK\n` 握手的读超时（默认 5000）。 */
  readonly handshakeTimeoutMs?: number;
  /** `/tcp-accept` 长轮询的 waitMs（默认 15000，capd 上限 30000）。 */
  readonly acceptWaitMs?: number;
  /** 宿主 DNS；guest 桥没有 DNS，默认只认 IP 字面量/localhost。 */
  readonly resolveHost?: (host: string) => Promise<string[]>;
  readonly log?: (message: string) => void;
  /** 测试注入的时钟（默认 globalThis.setTimeout；只在握手超时用）。 */
  readonly setTimeout?: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

/** `createCapdTransport` 的返回值：NetTransport + guest 监听侧能力。 */
export interface CapdTransport extends NetTransport {
  readonly stats: CapdTransportStats;
  /** 同步 bind/listen（libuv 语义）；没有同步控制面时抛可读的不可用错误。 */
  listen(options: { host?: string; port: number; backlog?: number }): CapdListener;
  /**
   * 接受一条 guest 连进来的连接（长轮询）。
   * - 返回 `NetStream`：已握手的数据连接（暂停态，调用方挂 data 后 resume）；
   * - 返回 `null`：本次长轮询超时（继续下一轮）或 listener 已关闭（看 `listener.closed`）。
   */
  accept(listener: CapdListener, options?: { signal?: AbortSignal }): Promise<NetStream | null>;
  unlisten(listener: CapdListener): void;
  /** 取消一个尚未被数据面接入的 pending token（例如 accept 后没人消费）。 */
  closeToken(token: string): void;
  tcpStats(): Promise<CapdTcpStats | null>;
}

// 错误映射

/**
 * capd 错误码 → `NetErrorCode`。
 *
 * capd 的错误码本来就是 Node 风格的 errno 名；未知码按 HTTP 状态归类：
 * 5xx = capd 桥本身不可用（ENODEV），其它 = 参数问题（EINVAL）。保留原文 message，
 * 不吞掉 capd 给出的原因。
 */
const PASS_THROUGH_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRINUSE",
  "EADDRNOTAVAIL",
  "ENOBUFS",
  "EMFILE",
  "ENFILE",
  "ENODEV",
  "ENOENT",
  "ENOTCONN",
  "ENOTSUP",
  "EINVAL",
  "EACCES",
  "EPIPE",
  "EBUSY",
]);

const ROUTE_HINT = "capd tcp bridge";

function mapCapdCode(code: unknown, status: number): NetErrorCode {
  if (typeof code === "string" && PASS_THROUGH_CODES.has(code)) return code;
  return status >= 500 ? "ENODEV" : "EINVAL";
}

interface CapdErrorBody {
  code?: unknown;
  message?: unknown;
  error?: unknown;
}

function bodyAsObject(body: unknown): Record<string, unknown> | null {
  if (body === null || body === undefined) return null;
  if (typeof body === "object") return body as Record<string, unknown>;
  if (typeof body === "string") {
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed !== null && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      /* 非 JSON body：交给调用方当 message 用 */
    }
    return { message: body };
  }
  return null;
}

function headerValue(headers: CapdControlResponse["headers"], name: string): string | undefined {
  if (headers === undefined) return undefined;
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return undefined;
}

/** 把 capd 的错误响应变成 `TransportError`（code 已按 Node errno 名归一）。 */
function capdResponseError(
  request: CapdControlRequest,
  response: CapdControlResponse,
  details: { host?: string; port?: number; syscall?: string },
): TransportError | null {
  const isError =
    response.status >= 400 ||
    headerValue(response.headers, "x-dsh-cap-error") !== undefined ||
    headerValue(response.headers, "x-dsh-cap-error-code") !== undefined;
  if (!isError) return null;
  const body = bodyAsObject(response.body);
  const rawCode =
    (typeof body?.code === "string" ? body.code : undefined) ??
    headerValue(response.headers, "x-dsh-cap-error-code");
  const code = mapCapdCode(rawCode, response.status);
  const rawMessage =
    (typeof body?.message === "string" ? body.message : undefined) ??
    (typeof body?.error === "string" ? body.error : undefined) ??
    `HTTP ${String(response.status)}`;
  const prefix = rawCode !== undefined && rawCode !== code ? `capd ${rawCode}: ` : "";
  return transportError(
    code,
    `${ROUTE_HINT}: ${request.path} failed: ${prefix}${rawMessage}`,
    details,
  );
}

/** 控制面请求本身抛错（宿主断开/JSON 坏）→ 可读的 TransportError。 */
function controlRequestFailure(request: CapdControlRequest, error: unknown): TransportError {
  if (isTransportError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code: unknown = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && PASS_THROUGH_CODES.has(code)) {
    return transportError(
      code,
      `${ROUTE_HINT}: control request failed (${request.path}): ${message}`,
      {
        syscall: "connect",
      },
    );
  }
  return transportError(
    "ENODEV",
    `${ROUTE_HINT}: control plane unavailable (${request.path} request failed): ${message}; ` +
      "next: check the capd vsock control channel and the injected dataPort in the VM Worker",
    { syscall: "connect" },
  );
}

// 地址归一

function stripBrackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) return host.slice(1, -1);
  return host;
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

/**
 * `connect` 的目标地址：capd 的 `Params::host` 直接接受 `localhost` 与 IPv4 字面量，所以不要
 * 把 `localhost` 改写成 `127.0.0.1`（改写会改变调用方观察到的 remoteAddress）。
 * 非 loopback / IPv6 在路由层就不该走到这里，明确报错而不是把怪 host 发给 capd。
 */
function normalizeConnectHost(host: string, port: number): string {
  const lowered = stripBrackets(host.toLowerCase());
  if (lowered === "localhost" || lowered === "localhost.") return host;
  if (isIPv4Literal(lowered)) return lowered;
  if (lowered === "::1" || lowered === "0:0:0:0:0:0:0:1") {
    throw transportError(
      "ENETUNREACH",
      `${ROUTE_HINT}: IPv6 target ${host}:${String(port)} is not supported; the guest bridge binds IPv4 loopback only`,
      { host, port, syscall: "connect" },
    );
  }
  throw transportError(
    "EINVAL",
    `${ROUTE_HINT}: only guest loopback addresses (127.0.0.1/localhost) are accepted, got ${host}:${String(port)};` +
      " non-loopback targets are routed by NetworkRouter to the external transport",
    { host, port, syscall: "connect" },
  );
}

/**
 * 监听地址校验：capd 自己会 bind `0.0.0.0`/`localhost`/IPv4 字面量（`Params::host`），
 * 所以**不改写**地址，只拒绝非 loopback 与 IPv6（capd 桥只做 IPv4）。
 * 返回 `undefined` 表示交给 capd 的默认值（127.0.0.1）。
 */
function normalizeListenHost(host: string | undefined, port: number): string | undefined {
  const lowered = host === undefined ? "" : stripBrackets(host.toLowerCase());
  if (
    lowered === "" ||
    lowered === "0.0.0.0" ||
    lowered === "localhost" ||
    lowered === "localhost."
  ) {
    return host === undefined || host === "" ? undefined : host;
  }
  if (isIPv4Literal(lowered)) {
    if (lowered.startsWith("127.")) return lowered;
    throw transportError(
      "EADDRNOTAVAIL",
      `${ROUTE_HINT}: cannot listen on ${lowered}:${String(port)}; only guest loopback is allowed` +
        " (non-loopback listeners would need guest-side port mapping)",
      { host: lowered, port, syscall: "listen" },
    );
  }
  if (lowered === "::" || lowered === "::1" || lowered === "0:0:0:0:0:0:0:1") {
    throw transportError(
      "ENOTSUP",
      `${ROUTE_HINT}: IPv6 listen (${lowered}) is not supported; the guest bridge binds IPv4 loopback only,` +
        " and net.Server falls back to 0.0.0.0 when IPv6 fails",
      { host: lowered, port, syscall: "listen" },
    );
  }
  throw transportError(
    "EADDRNOTAVAIL",
    `${ROUTE_HINT}: cannot listen on non-loopback address ${lowered}:${String(port)}`,
    { host: lowered, port, syscall: "listen" },
  );
}

// 握手
//
// 协议细节（token 行、`OK` / `ERR` 行、"行尾之后都是载荷"）在 `net/capd-tcp.ts`：
// VM Worker 的预览连接器（`runtime/src/capd-connect.ts`）用的是同一份，改一次两边都变。

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  return mergeBytes([left, right]);
}

interface HandshakeContext {
  readonly host?: string;
  readonly port?: number;
  readonly syscall: "connect" | "accept";
  readonly timeoutMs: number;
  readonly setTimeoutFn: (callback: () => void, ms: number) => unknown;
  readonly clearTimeoutFn: (handle: unknown) => void;
}

/**
 * 在数据连接上做 `token\n → OK\n` 握手，成功时把 `OK\n` 之后的字节 `unshift` 回去。
 *
 * 完成后流处于暂停态（见文件头）。失败时由调用方负责 destroy。
 */
function handshake(
  channel: CapdDataChannel,
  token: string,
  context: HandshakeContext,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let pending: Uint8Array = new Uint8Array(0);
    let settled = false;
    let timer: unknown = null;

    const cleanup = (): void => {
      if (timer !== null) {
        context.clearTimeoutFn(timer);
        timer = null;
      }
      channel.removeListener("data", onData);
      channel.removeListener("error", onError);
      channel.removeListener("end", onEnd);
    };

    const fail = (error: TransportError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    /** 握手行本身超长（还没读到换行）：脏 token 行或协议错位，不能继续缓冲。 */
    const handshakeTooLong = (): TransportError =>
      transportError(
        "EINVAL",
        `data plane handshake line exceeds ${String(CAPD_HANDSHAKE_MAX_BYTES)} B (token line is dirty)`,
        { host: context.host, port: context.port, syscall: context.syscall },
      );

    const onData = (chunk: Uint8Array): void => {
      if (settled) return;
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBufferLike);
      pending = concatBytes(pending, bytes);
      // 先找行尾再判上限：见 `capd-tcp.ts` 的说明（`OK\n` 常与第一条业务数据同批到达，
      // 整块大小检查会误杀合法 ack 或丢数据）。
      const outcome = readCapdHandshake(pending);
      if (outcome.kind === "need-more") {
        if (pending.byteLength > CAPD_HANDSHAKE_MAX_BYTES) {
          fail(handshakeTooLong());
        }
        return;
      }
      if (outcome.kind === "ok") {
        settled = true;
        cleanup();
        // 先暂停再摘监听：只剩这一条事件路径在跑，之后的字节留在 Readable 缓冲里。
        channel.pause();
        if (outcome.rest.byteLength > 0) channel.unshift(outcome.rest.slice());
        resolve();
        return;
      }
      if (outcome.kind === "error") {
        fail(
          transportError(
            // 认不出这一行（`code === null`）时按 EINVAL 报：这是"对端说了句我们不懂的话"，
            // 不是某个具体 errno，别把它映射成 ENODEV 之类的假原因。
            outcome.code === null ? "EINVAL" : mapCapdCode(outcome.code, 500),
            `${ROUTE_HINT}: data plane handshake failed: ${outcome.message}`,
            {
              host: context.host,
              port: context.port,
              syscall: context.syscall,
            },
          ),
        );
      }
    };

    const onError = (error: Error): void => {
      fail(
        transportError(
          "ECONNRESET",
          `${ROUTE_HINT}: data plane connection failed during handshake: ${error.message}`,
          {
            host: context.host,
            port: context.port,
            syscall: context.syscall,
          },
        ),
      );
    };

    const onEnd = (): void => {
      fail(
        transportError(
          "ECONNRESET",
          `${ROUTE_HINT}: data plane connection closed by peer before the handshake completed`,
          {
            host: context.host,
            port: context.port,
            syscall: context.syscall,
          },
        ),
      );
    };

    channel.on("data", onData);
    channel.on("error", onError);
    channel.on("end", onEnd);
    timer = context.setTimeoutFn(() => {
      fail(
        transportError(
          "ETIMEDOUT",
          `${ROUTE_HINT}: data plane handshake timed out after ${String(context.timeoutMs)} ms`,
          {
            host: context.host,
            port: context.port,
            syscall: context.syscall,
          },
        ),
      );
    }, context.timeoutMs);

    try {
      channel.write(encodeCapdTokenLine(token));
    } catch (error) {
      fail(
        transportError(
          "ECONNRESET",
          `${ROUTE_HINT}: failed to write the data plane token: ${error instanceof Error ? error.message : String(error)}`,
          { host: context.host, port: context.port, syscall: context.syscall },
        ),
      );
    }
  });
}

// createCapdTransport

function defaultResolveHost(host: string): Promise<string[]> {
  const lowered = stripBrackets(host.toLowerCase());
  if (lowered === "localhost" || lowered === "localhost.") return Promise.resolve(["127.0.0.1"]);
  if (isIPv4Literal(lowered)) return Promise.resolve([lowered]);
  if (lowered === "::1" || lowered === "0:0:0:0:0:0:0:1") return Promise.resolve(["::1"]);
  return Promise.reject(
    transportError(
      "ENOTFOUND",
      `${ROUTE_HINT}: the guest bridge has no DNS and can resolve only localhost/IP literals, got ${host}`,
      { syscall: "lookup" },
    ),
  );
}

function requireBody(
  response: CapdControlResponse,
  request: CapdControlRequest,
): Record<string, unknown> {
  const body = bodyAsObject(response.body);
  if (body === null) {
    throw transportError(
      "ENODEV",
      `${ROUTE_HINT}: control response has no JSON body (${request.path}, HTTP ${String(response.status)})`,
      { syscall: request.path.includes("listen") ? "listen" : "connect" },
    );
  }
  return body;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function responseOrThrow(response: CapdControlResponse, request: CapdControlRequest): void {
  const failure = capdResponseError(request, response, {});
  if (failure !== null) throw failure;
}

interface ListenerState {
  closed: boolean;
}

export function createCapdTransport(options: CapdTransportOptions): CapdTransport {
  if (options === null || typeof options !== "object") {
    throw new TypeError("createCapdTransport(options): an object is required");
  }
  const control = options.control;
  if (control === null || typeof control !== "object" || typeof control.request !== "function") {
    throw new TypeError("createCapdTransport: control must be { request, requestSync? }");
  }
  if (typeof options.openData !== "function") {
    throw new TypeError("createCapdTransport: openData must be (token) => Promise<Duplex>");
  }
  const log = options.log ?? ((): void => {});
  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5_000;
  const acceptWaitMs = options.acceptWaitMs ?? 15_000;
  const resolveHost = options.resolveHost ?? defaultResolveHost;
  const setTimeoutFn =
    options.setTimeout ??
    ((callback: () => void, ms: number): unknown => globalThis.setTimeout(callback, ms));
  const clearTimeoutFn =
    options.clearTimeout ??
    ((handle: unknown): void => {
      globalThis.clearTimeout(handle as number);
    });

  const stats: CapdTransportStats = {
    connects: 0,
    connectFailures: 0,
    accepts: 0,
    acceptFailures: 0,
    handshakes: 0,
    handshakeFailures: 0,
    listeners: 0,
    liveStreams: 0,
    closedTokens: 0,
  };
  const liveStreams = new Set<NetStream>();
  const listenerStates = new Map<CapdListener, ListenerState>();
  let closed = false;

  const closedError = (syscall: string): TransportError =>
    transportError("ERR_TRANSPORT_CLOSED", "CapdTransport is closed (unusable after close())", {
      syscall,
    });

  const track = (stream: NetStream): void => {
    liveStreams.add(stream);
    stats.liveStreams = liveStreams.size;
    stream.on("close", () => {
      liveStreams.delete(stream);
      stats.liveStreams = liveStreams.size;
    });
  };

  const destroyQuietly = (stream: NetStream | null | undefined): void => {
    try {
      stream?.destroy();
    } catch {
      /* 清理路径上的异常不能让关闭流程半途而废 */
    }
  };

  const applyConnectionInfo = (
    stream: CapdDataChannel,
    info: {
      remoteAddress?: unknown;
      remotePort?: unknown;
      localAddress?: unknown;
      localPort?: unknown;
    },
  ): void => {
    // NetStream 的身份字段是只读的结构面；宿主 Duplex 是普通可扩展对象，尽力补上。
    // 失败（不可扩展对象）时 tcp_wrap 会退回调用方传入的地址，不是错误。
    try {
      const target = stream as unknown as Record<string, unknown>;
      if (target.remoteAddress === undefined && typeof info.remoteAddress === "string") {
        target.remoteAddress = info.remoteAddress;
      }
      if (target.remotePort === undefined && typeof info.remotePort === "number") {
        target.remotePort = info.remotePort;
      }
      if (target.localAddress === undefined && typeof info.localAddress === "string") {
        target.localAddress = info.localAddress;
      }
      if (target.localPort === undefined && typeof info.localPort === "number") {
        target.localPort = info.localPort;
      }
    } catch {
      /* ignore：身份信息不是控制流依赖 */
    }
  };

  const openHandshaked = async (
    token: string,
    details: { host?: string; port?: number; syscall: "connect" | "accept" },
  ): Promise<CapdDataChannel> => {
    let channel: CapdDataChannel;
    try {
      channel = await options.openData(token);
    } catch (error) {
      stats.handshakeFailures += 1;
      throw controlRequestFailure({ method: "POST", path: "/data-open" }, error);
    }
    stats.handshakes += 1;
    try {
      await handshake(channel, token, {
        host: details.host,
        port: details.port,
        syscall: details.syscall,
        timeoutMs: handshakeTimeoutMs,
        setTimeoutFn,
        clearTimeoutFn,
      });
    } catch (error) {
      stats.handshakeFailures += 1;
      destroyQuietly(channel);
      throw error;
    }
    return channel;
  };

  const transport: CapdTransport = {
    stats,

    async connect(
      host: string,
      port: number,
      connectOptions: NetConnectOptions = {},
    ): Promise<NetStream> {
      if (closed) throw closedError("connect");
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
      const target = normalizeConnectHost(host, port);
      const request: CapdControlRequest = {
        method: "POST",
        path: "/tcp-connect",
        body: {
          host: target,
          port,
          timeoutMs: connectOptions.timeoutMs ?? connectTimeoutMs,
          noDelay: true,
        },
      };
      stats.connects += 1;
      let response: CapdControlResponse;
      try {
        response = await control.request(request);
      } catch (error) {
        stats.connectFailures += 1;
        throw controlRequestFailure(request, error);
      }
      const failure = capdResponseError(request, response, { host, port, syscall: "connect" });
      if (failure !== null) {
        stats.connectFailures += 1;
        throw failure;
      }
      const body = requireBody(response, request);
      const token = body.token;
      if (typeof token !== "string" || token.length === 0) {
        stats.connectFailures += 1;
        throw transportError("ENODEV", `${ROUTE_HINT}: /tcp-connect response has no token`, {
          host,
          port,
          syscall: "connect",
        });
      }
      let channel: CapdDataChannel;
      try {
        channel = await openHandshaked(token, { host, port, syscall: "connect" });
      } catch (error) {
        stats.connectFailures += 1;
        // 握手失败时 token 还留在 capd 的 pending 表里，主动取消（best-effort）。
        transport.closeToken(token);
        throw error;
      }
      applyConnectionInfo(channel, {
        remoteAddress: body.remoteAddress ?? target,
        remotePort: body.remotePort ?? port,
        // capd 只回 localPort（guest 侧 ephemeral 端口是它分配的）；localAddress 恒为
        // guest loopback。补上它是为了让 `socket.localAddress` 与真机语义一致，
        // 不是伪造：capd 契约里 host 默认/仅允许 127.0.0.1。
        localAddress: body.localAddress ?? "127.0.0.1",
        localPort: body.localPort,
      });
      track(channel);
      return channel;
    },

    async resolve(host: string): Promise<string[]> {
      if (closed) throw closedError("lookup");
      if (typeof host !== "string" || host.length === 0) {
        throw transportError("EINVAL", "dns lookup: host must be a non-empty string", {
          syscall: "lookup",
        });
      }
      return resolveHost(host);
    },

    listen(listenOptions: { host?: string; port: number; backlog?: number }): CapdListener {
      if (closed) throw closedError("listen");
      const port = listenOptions.port ?? 0;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw transportError(
          "EINVAL",
          `net.Server.listen: port must be an integer in 0-65535, got ${String(port)}`,
          { syscall: "listen" },
        );
      }
      const requestSync = control.requestSync;
      if (typeof requestSync !== "function") {
        throw transportError(
          "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
          "net.Server.listen requires the capd control plane sync channel (requestSync):" +
            " libuv bind/listen is synchronous and must return the real port or EADDRINUSE;" +
            " the host must forward /tcp-listen over the SAB sync lane",
          { syscall: "listen" },
        );
      }
      const host = normalizeListenHost(listenOptions.host, port);
      const request: CapdControlRequest = {
        method: "POST",
        path: "/tcp-listen",
        body: {
          ...(host === undefined ? {} : { host }),
          port,
          backlog: listenOptions.backlog ?? 128,
        },
      };
      let response: CapdControlResponse;
      try {
        response = requestSync(request);
      } catch (error) {
        throw controlRequestFailure(request, error);
      }
      const failure = capdResponseError(request, response, { host, port, syscall: "listen" });
      if (failure !== null) throw failure;
      const body = requireBody(response, request);
      const boundPort = body.port;
      const listenerId = body.listener;
      if (typeof boundPort !== "number" || listenerId === undefined) {
        throw transportError("ENODEV", `${ROUTE_HINT}: /tcp-listen response has no listener/port`, {
          host,
          port,
          syscall: "listen",
        });
      }
      const address = typeof body.address === "string" ? body.address : "127.0.0.1";
      const state: ListenerState = { closed: false };
      const listener: CapdListener = {
        id: listenerId,
        port: boundPort,
        address,
        get closed(): boolean {
          return state.closed;
        },
      };
      listenerStates.set(listener, state);
      stats.listeners = listenerStates.size;
      log(`[net] capd listen ${address}:${String(boundPort)} (listener ${String(listenerId)})`);
      return listener;
    },

    async accept(
      listener: CapdListener,
      acceptOptions: { signal?: AbortSignal } = {},
    ): Promise<NetStream | null> {
      if (closed || listener.closed) return null;
      if (acceptOptions.signal?.aborted === true) return null;
      const request: CapdControlRequest = {
        method: "GET",
        path: "/tcp-accept",
        query: { listener: String(listener.id), waitMs: acceptWaitMs },
      };
      let response: CapdControlResponse;
      try {
        response = await control.request(request);
      } catch (error) {
        if (closed) return null;
        stats.acceptFailures += 1;
        const failure = controlRequestFailure(request, error);
        // 未知 listener（capd 侧已关）：当成 listener 关闭，不把服务器拖进错误风暴。
        if (failure.code === "ENOENT") return null;
        throw failure;
      }
      if (closed) return null;
      const failure = capdResponseError(request, response, { syscall: "accept" });
      if (failure !== null) {
        stats.acceptFailures += 1;
        if (failure.code === "ENOENT") return null;
        throw failure;
      }
      if (response.status === 204) return null;
      const body = requireBody(response, request);
      if (body.closed === true) return null;
      const token = body.token;
      if (typeof token !== "string" || token.length === 0) {
        stats.acceptFailures += 1;
        throw transportError("ENODEV", `${ROUTE_HINT}: /tcp-accept response has no token`, {
          syscall: "accept",
        });
      }
      let channel: CapdDataChannel;
      try {
        channel = await openHandshaked(token, { syscall: "accept" });
      } catch (error) {
        stats.acceptFailures += 1;
        transport.closeToken(token);
        throw error;
      }
      stats.accepts += 1;
      applyConnectionInfo(channel, {
        remoteAddress: body.remoteAddress ?? "127.0.0.1",
        remotePort: body.remotePort,
        localAddress: listener.address,
        localPort: listener.port,
      });
      track(channel);
      return channel;
    },

    unlisten(listener: CapdListener): void {
      const state = listenerStates.get(listener);
      if (state === undefined || state.closed) return;
      state.closed = true;
      listenerStates.delete(listener);
      stats.listeners = listenerStates.size;
      const request: CapdControlRequest = {
        method: "POST",
        path: "/tcp-unlisten",
        body: { listener: listener.id },
      };
      if (typeof control.requestSync === "function") {
        try {
          responseOrThrow(control.requestSync(request), request);
        } catch (error) {
          log(
            `[net] capd unlisten failed (listener ${String(listener.id)}): ${describeError(error)}`,
          );
        }
        return;
      }
      void Promise.resolve(control.request(request)).then(
        () => {},
        (error: unknown) => {
          log(
            `[net] capd unlisten failed (listener ${String(listener.id)}): ${describeError(error)}`,
          );
        },
      );
    },

    closeToken(token: string): void {
      if (typeof token !== "string" || token.length === 0) return;
      stats.closedTokens += 1;
      const request: CapdControlRequest = { method: "POST", path: "/tcp-close", body: { token } };
      try {
        if (typeof control.requestSync === "function") {
          responseOrThrow(control.requestSync(request), request);
          return;
        }
        void Promise.resolve(control.request(request)).catch(() => {
          /* best-effort：token 可能已经被接走/过期 */
        });
      } catch {
        /* best-effort */
      }
    },

    async tcpStats(): Promise<CapdTcpStats | null> {
      if (closed) return null;
      const request: CapdControlRequest = { method: "GET", path: "/tcp-stats" };
      try {
        const response = await control.request(request);
        if (response.status >= 400) return null;
        return bodyAsObject(response.body) as CapdTcpStats | null;
      } catch {
        return null;
      }
    },

    close(): void {
      if (closed) return;
      closed = true;
      for (const stream of [...liveStreams]) destroyQuietly(stream);
      liveStreams.clear();
      stats.liveStreams = 0;
      // listener 真实资源在 capd 侧：先同步 unlisten（有同步通道时），否则只能等宿主清理。
      for (const [listener, state] of [...listenerStates]) {
        state.closed = true;
        if (typeof control.requestSync === "function") {
          try {
            responseOrThrow(
              control.requestSync({
                method: "POST",
                path: "/tcp-unlisten",
                body: { listener: listener.id },
              }),
              { method: "POST", path: "/tcp-unlisten" },
            );
          } catch {
            /* 关闭路径 best-effort */
          }
        }
      }
      listenerStates.clear();
      stats.listeners = 0;
      log("[net] CapdTransport closed");
    },
  };

  return transport;
}
