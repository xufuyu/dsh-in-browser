/**
 * `NetTransport`：出站 TCP 的唯一平台边界（接口 + 错误类型）。
 * 浏览器 Worker 里没有出站 socket，宿主注入能出网的通道（wisp 在一条 WebSocket 上多路复用明文
 * TCP）。DNS 也归 transport：`dns.lookup()` 与 `net.connect()` 必须看到同一份地址映射。
 * 类型是结构化最小面（tsconfig `types: []`，不能依赖 @types/node），实际对象是 `node:stream`
 * 的 `Duplex`（背压、`destroy`、`data`/`drain` 都由它提供）。
 */

/** 网络错误码（与 Node 同名，便于 net/dns 假面原样上抛）。 */
export type NetErrno =
  | "ECONNREFUSED"
  | "ECONNRESET"
  | "ETIMEDOUT"
  | "EHOSTUNREACH"
  | "ENETUNREACH"
  | "EACCES"
  | "EBUSY"
  | "EINVAL"
  | "EPIPE"
  | "ABORT_ERR";

/**
 * 错误码的宽松版本：除了上面的网络 errno，还允许平台错误码
 * （如 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`、`ERR_TRANSPORT_CLOSED`）与将来的自定义码。
 */
export type NetErrorCode = NetErrno | (string & {});

export interface NetErrorDetails {
  /** 目标主机名（不是假 IP）。 */
  host?: string;
  port?: number;
  /** Node 风格的系统调用名：connect / read / write / lookup … */
  syscall?: string;
}

/**
 * transport 抛出的唯一错误类型。带 `code` 与 Node 的 net 错误同形（`code`/`syscall`/
 * `host`/`port`），所以 `node:net` 假面可以直接把它原样交给调用方，`err.code ===
 * "ECONNREFUSED"` 这类判断不用改。
 */
export class TransportError extends Error {
  readonly code: NetErrorCode;
  readonly host: string | undefined;
  readonly port: number | undefined;
  readonly syscall: string | undefined;

  constructor(code: NetErrorCode, message: string, details: NetErrorDetails = {}) {
    super(message);
    this.name = "TransportError";
    this.code = code;
    this.host = details.host;
    this.port = details.port;
    this.syscall = details.syscall;
  }
}

export function transportError(
  code: NetErrorCode,
  message: string,
  details?: NetErrorDetails,
): TransportError {
  return new TransportError(code, message, details);
}

export function isTransportError(value: unknown): value is TransportError {
  return value instanceof TransportError;
}

/** 建流选项。Wisp v1 没有 connect ack，见 `NetTransport.connect` 的说明。 */
export interface NetConnectOptions {
  /**
   * 建流超时（毫秒）。对 Wisp 来说只覆盖到"C = WebSocket 握手完成 + CONNECT 已发出"，
   * 因为协议本身没有连接确认；目标端口拒绝连接会以 CLOSE(0x44) → ECONNREFUSED 的形式
   * 在流上出现。
   */
  timeoutMs?: number;
  /** 取消建流；已成功/已失败的调用会被忽略。 */
  signal?: AbortSignal;
}

/**
 * 出站连接的最小结构化接口。
 *
 * 实际对象是一个**真 `Duplex`**（宿主注入 `node:stream` 的构造器）；这里只列出
 * transport 调用方（`node:net` 假面）真正会用到的面，避免把 @types/node 拖进运行时源码。
 * 读侧 `data`/`end`、写侧 `write`/`drain`、背压（`write` 返回 false）都遵循 Node stream 语义。
 */
export interface NetStream {
  readonly remoteAddress?: string | undefined;
  readonly remotePort?: number | undefined;
  readonly localAddress?: string | undefined;
  readonly localPort?: number | undefined;
  readonly readable: boolean;
  readonly writable: boolean;
  readonly destroyed: boolean;
  readonly readableEnded?: boolean | undefined;
  readonly writableEnded?: boolean | undefined;
  readonly bytesRead?: number | undefined;
  readonly bytesWritten?: number | undefined;

  write(chunk: Uint8Array, callback?: (error?: Error | null) => void): boolean;
  end(callback?: () => void): void;
  destroy(error?: Error): void;
  pause(): unknown;
  resume(): unknown;

  on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
  on(event: "end" | "close" | "drain", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: string, listener: (...args: never[]) => void): unknown;
  once(event: string, listener: (...args: never[]) => void): unknown;
  removeListener(event: string, listener: (...args: never[]) => void): unknown;
}

/**
 * 出站传输。宿主实现一个（如 `createWispTransport`），通过 `installNetTransport`
 * 注册；`node:net` / `node:dns` 假面从注册表取。
 */
export interface NetTransport {
  /**
   * 建一条到 `host:port` 的 TCP 流。
   *
   * 注意（Wisp v1 的语义限制）：协议没有 connect ack，所以
   * "连接被拒绝/主机不可达"不会在这里 reject，而是建流成功后立刻在流上以
   * `error` 事件（ECONNREFUSED / EHOSTUNREACH / ETIMEDOUT）出现；这里 reject 只覆盖
   * transport 自身不可用（没有 Wisp 服务器、握手超时、已 close 等）。
   */
  connect(host: string, port: number, options?: NetConnectOptions): Promise<NetStream>;

  /** 解析主机名。Wisp 的默认实现返回稳定的假地址（198.18.0.0/15），真解析在服务端。 */
  resolve(host: string): Promise<string[]>;

  /** 丢弃底层连接与全部流（幂等）。之后再 `connect` 一律失败。 */
  close(): void;
}
