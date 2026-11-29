/**
 * `tcp_wrap` 的 JS 实现：让 Node 自带的 `lib/net.js` 直接跑在 `NetworkRouter` 上（覆盖 node:net
 * 等于重写一整套标准库）。原生面只是一组同步方法 + 回调：`connect`/`bind`/`listen`/`readStart`/
 * `write*`/`shutdown`/`close`，读侧把 nread 放进 `stream_wrap.streamBaseState`（EOF = -4095）。
 * 与真 libuv 的差异：`fd` 恒为 -1（`open()` 报 EBADF）；没有 vsock credit 窗口，`writeQueueSize`
 * 恒 0，背压由 transport 的 Duplex 自己缓冲。
 */

import { isTransportError, transportError } from "./transport.ts";
import type { NetStream } from "./transport.ts";
import type { NetworkRouter } from "./router.ts";
import { UV, uvErrnoFromNetCode } from "../errno.ts";
import { concatBytes, encodeString, toBytesOrNull } from "../bytes.ts";
import type { CapdListener } from "./capd-transport.ts";

/** `stream_wrap` binding 里读侧/写侧共用的 Int32 状态数组与索引（Node 24 真值）。 */
export interface StreamBaseState {
  readonly state: Int32Array;
  readonly kReadBytesOrError: number;
  readonly kArrayBufferOffset: number;
  readonly kBytesWritten: number;
  readonly kLastWriteErr: number;
}

/** 绑定层交给 tcp_wrap 的宿主面（避免 tcp-wrap 反向依赖 bindings）。 */
export interface TcpWrapProvider {
  /** 当前活动路由；未安装时返回 null（构造句柄会抛可读的不可用错误）。 */
  getRouter(): NetworkRouter | null;
  readonly streamState: StreamBaseState;
  /** 没有路由/路由没有监听能力时的可读错误（bindings 的 featureUnavailable 措辞）。 */
  unavailable(mode: "socket" | "server"): Error;
  /** 活动句柄计数（事件循环存活语义）：已 listen 的 server 保持进程存活。 */
  readonly activity?: import("../activity.ts").ActivityTracker;
}

/** `tcp_wrap.constants`（Node 24 真值）。 */
const TCP_CONSTANTS = {
  SOCKET: 0,
  SERVER: 1,
  UV_TCP_IPV6ONLY: 1,
  UV_TCP_REUSEPORT: 2,
} as const;

const MODE_SOCKET = 0;
const MODE_SERVER = 1;

/** `TCPConnectWrap`：net.js 只当数据容器用（`oncomplete` 由 native 回调）。 */
class TCPConnectWrap {
  oncomplete: unknown = null;
  address?: string;
  port?: number;
  localAddress?: string;
  localPort?: number;
  addressType?: number;
}

type PendingRead =
  | { readonly kind: "data"; readonly bytes: Uint8Array }
  | { readonly kind: "eof" }
  | { readonly kind: "error"; readonly errno: number };

interface InternalInit {
  readonly router: NetworkRouter | null;
  readonly stream: NetStream;
  readonly remoteAddress?: string;
  readonly remotePort?: number;
}

function errnoFromThrown(error: unknown): number {
  if (isTransportError(error)) return uvErrnoFromNetCode(error.code);
  const code: unknown =
    error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? uvErrnoFromNetCode(code) : UV.EINVAL;
}

function destroyQuietly(stream: NetStream | null | undefined): void {
  try {
    stream?.destroy();
  } catch {
    /* 清理路径 best-effort */
  }
}

function addressFamilyOf(address: string | undefined): "IPv4" | "IPv6" {
  return address !== undefined && address.includes(":") ? "IPv6" : "IPv4";
}

/**
 * 创建 `tcp_wrap` binding。
 *
 * `provider.getRouter()` 在**每个句柄构造时**取一次：运行时先建好、路由后安装的时序是
 * 常态（页面/VM 启动早于 capd dataPort 下发）。未安装时构造即抛可读错误，不是 TypeError。
 */
export function createTcpWrap(provider: TcpWrapProvider): {
  TCP: new (mode?: unknown, internal?: unknown) => object;
  TCPConnectWrap: typeof TCPConnectWrap;
  constants: typeof TCP_CONSTANTS;
} {
  let asyncIdCounter = 0;
  const streamState = provider.streamState;

  class TCPHandle {
    // net.js 直接读写的字段（Node 24 的 TCPWrap 面）。
    reading = false;
    onread: ((arrayBuffer: ArrayBufferLike | undefined) => void) | null = null;
    onconnection: ((error: number | null, clientHandle: TCPHandle) => void) | null = null;
    bytesRead = 0;
    bytesWritten = 0;
    writeQueueSize = 0;

    readonly #mode: number;
    /** Node 的句柄 async id 在句柄生命周期内是稳定的（`getAsyncId()` 不是计数器）。 */
    readonly #asyncId: number;
    #router: NetworkRouter | null;
    #closed = false;
    #connecting = false;
    #stream: NetStream | null = null;
    #listener: CapdListener | null = null;
    #accepting = false;
    #pendingReads: PendingRead[] = [];
    #eofQueued = false;
    #errorQueued = false;
    #userBuffer: Uint8Array | null = null;
    #noDelay = false;
    #keepAlive = false;
    #remoteAddress: string | undefined;
    #remotePort: number | undefined;
    #localAddress: string | undefined;
    #localPort: number | undefined;
    /** 已 listen 的 server 持有的活动句柄 token（事件循环存活语义）。 */
    #activityRelease: (() => void) | null = null;

    constructor(mode?: unknown, internal?: InternalInit) {
      this.#mode = mode === TCP_CONSTANTS.SERVER ? MODE_SERVER : MODE_SOCKET;
      asyncIdCounter += 1;
      this.#asyncId = asyncIdCounter;
      if (internal !== undefined) {
        this.#router = internal.router;
        this.#remoteAddress = internal.remoteAddress;
        this.#remotePort = internal.remotePort;
        this.#attachStream(internal.stream);
        return;
      }
      const router = provider.getRouter();
      if (router === null)
        throw provider.unavailable(this.#mode === MODE_SERVER ? "server" : "socket");
      if (this.#mode === MODE_SERVER && !canListen(router)) throw provider.unavailable("server");
      this.#router = router;
    }

    // HandleWrap 面
    get fd(): number {
      return -1;
    }

    get isStreamBase(): boolean {
      // **必须为 false**：`_http_server` 见到 `_handle.isStreamBase` 就会走
      // `parser.consume(handle)` 的原生路径（把 llhttp 挂到 C++ StreamBase 读循环上），我们
      // 没有 C++ 半边，第一条连接就抛不可用。报 false 后它走公开的
      // `socket.on('data') → parser.execute()`，HTTP/1.1 解析全在 JS 里完成。
      return false;
    }

    get _externalStream(): null {
      return null;
    }

    getAsyncId(): number {
      return this.#asyncId;
    }

    ref(): TCPHandle {
      if (this.#activityRelease === null && this.#accepting) {
        this.#activityRelease = provider.activity?.ref("tcp-server") ?? null;
      }
      return this;
    }

    unref(): TCPHandle {
      this.#activityRelease?.();
      this.#activityRelease = null;
      return this;
    }

    hasRef(): boolean {
      return this.#activityRelease !== null;
    }

    asyncReset(): void {
      /* 外部 async context 在本运行时是近似的，句柄不需要额外登记 */
    }

    getProviderType(): string {
      return "tcp";
    }

    setBlocking(): number {
      return 0;
    }

    /** fd 路径不可用（浏览器 Worker 没有真实 fd）。 */
    open(): number {
      return UV.EBADF;
    }

    // 读侧 StreamBase
    useUserBuffer(buffer: Uint8Array): void {
      this.#userBuffer = buffer;
    }

    hasPendingRead(): boolean {
      return this.#pendingReads.length > 0;
    }

    readStart(): number {
      if (this.#closed) return UV.EBADF;
      this.reading = true;
      this.#flushReads();
      return 0;
    }

    readStop(): number {
      this.reading = false;
      return 0;
    }

    // 写侧 StreamBase
    writeBuffer(_req: unknown, data: unknown): number {
      const bytes = toBytesOrNull(data);
      if (bytes === null) return UV.EINVAL;
      return this.#writeBytes(bytes);
    }

    writev(_req: unknown, chunks: unknown, allBuffers: unknown): number {
      const parts = this.#flattenWritev(chunks, allBuffers === true);
      if (parts === null) return UV.EINVAL;
      return this.#writeBytes(concatBytes(parts));
    }

    writeAsciiString(_req: unknown, data: string): number {
      return this.#writeBytes(encodeString(String(data), "ascii"));
    }

    writeUtf8String(_req: unknown, data: string): number {
      return this.#writeBytes(encodeString(String(data), "utf8"));
    }

    writeUcs2String(_req: unknown, data: string): number {
      return this.#writeBytes(encodeString(String(data), "ucs2"));
    }

    writeLatin1String(_req: unknown, data: string): number {
      return this.#writeBytes(encodeString(String(data), "latin1"));
    }

    /** 半关闭：返回 1 = net 的 `_final` 同步收尾（FIN 由 transport 的 `end()` 发出）。 */
    shutdown(_req: unknown): number {
      if (this.#closed) return UV.ENOTCONN;
      const stream = this.#stream;
      if (stream === null) return 1;
      try {
        stream.end();
      } catch (error) {
        return errnoFromThrown(error);
      }
      return 1;
    }

    // 关闭/重置
    close(callback?: () => void): void {
      if (this.#closed) {
        scheduleAfter(callback);
        return;
      }
      this.#closed = true;
      this.reading = false;
      this.#connecting = false;
      this.#pendingReads = [];
      this.#activityRelease?.();
      this.#activityRelease = null;
      const stream = this.#stream;
      this.#stream = null;
      if (stream !== null) {
        this.#detachStream(stream);
        destroyQuietly(stream);
      }
      const listener = this.#listener;
      this.#listener = null;
      this.#accepting = false;
      if (listener !== null) {
        try {
          this.#router?.unlisten(listener);
        } catch {
          /* 关闭路径 best-effort */
        }
      }
      scheduleAfter(callback);
    }

    reset(callback?: () => void): number {
      if (this.#closed) {
        scheduleAfter(callback);
        return 0;
      }
      this.#closed = true;
      this.reading = false;
      this.#connecting = false;
      this.#pendingReads = [];
      this.#activityRelease?.();
      this.#activityRelease = null;
      const stream = this.#stream;
      this.#stream = null;
      if (stream !== null) {
        this.#detachStream(stream);
        try {
          stream.destroy(transportError("ECONNRESET", "socket was reset", { syscall: "reset" }));
        } catch {
          /* ignore */
        }
      }
      scheduleAfter(callback);
      return 0;
    }

    // 出站
    connect(req: unknown, address: unknown, port: unknown): number {
      return this.#connect(req, address, port);
    }

    connect6(req: unknown, address: unknown, port: unknown): number {
      return this.#connect(req, address, port);
    }

    #connect(req: unknown, address: unknown, port: unknown): number {
      if (this.#closed) return UV.EBADF;
      if (this.#mode !== MODE_SOCKET) return UV.EINVAL;
      const router = this.#router;
      if (router === null) return UV.ENODEV;
      const host = String(address);
      const portNumber = Number(port);
      /** 是否是外网（wisp）路由：决定 connect 阶段失败要不要原样上抛（见下面的错误分支）。 */
      const externalRoute = router.classify(host) === "external";
      this.#connecting = true;
      void router.connect(host, portNumber).then(
        (stream) => {
          if (this.#closed) {
            destroyQuietly(stream);
            return;
          }
          this.#remoteAddress =
            typeof stream.remoteAddress === "string" ? stream.remoteAddress : host;
          this.#remotePort = typeof stream.remotePort === "number" ? stream.remotePort : portNumber;
          this.#localAddress =
            typeof stream.localAddress === "string" ? stream.localAddress : undefined;
          this.#localPort = typeof stream.localPort === "number" ? stream.localPort : undefined;
          this.#attachStream(stream);
          this.#connecting = false;
          completeConnect(req, 0, this, true, true);
        },
        (error: unknown) => {
          if (this.#closed) return;
          this.#connecting = false;
          // **平台能力缺失**（例如外网地址没配 wisp）：net.js 的 afterConnect 只有
          // libuv errno，会把 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` 压成一句泛化的
          // "connect ENOTSUP"，可读的"下一步"全丢。这里直接 destroy 真 Socket，
          // 让错误对象（`code` + `message`）原样到达调用方的 'error' 处理器。
          //
          // 外网（wisp）还多一种情况：wisp 的"目标拒绝"发生在流上（CLOSE 0x44），
          // `connect()` 自己 reject 只可能是**代理不可用**（全部服务器连不上、握手超时、
          // 退避窗口内直接失败）。那些错误是 `ECONNREFUSED`/`ETIMEDOUT`，走 libuv 会被
          // 改写成假的 "connect ECONNREFUSED <假IP>:<port>"，上层（fetch 回退、用户代码）
          // 再也分不清"代理挂了"和"目标拒绝"。所以同样原样上抛。
          if (isTransportError(error) && (error.code.startsWith("ERR_") || externalRoute)) {
            const owner = (
              this as unknown as {
                owner?: { connecting: boolean; destroy(error?: Error): void };
              }
            ).owner;
            if (owner !== undefined && typeof owner.destroy === "function") {
              owner.connecting = false;
              owner.destroy(error);
              return;
            }
          }
          completeConnect(req, errnoFromThrown(error), this, false, false);
        },
      );
      return 0;
    }

    // 入站
    bind(address: unknown, port: unknown): number {
      if (this.#closed) return UV.EBADF;
      if (this.#mode !== MODE_SERVER) {
        // 客户端指定 localAddress/localPort：guest 桥不支持 bind 指定源地址。
        return UV.ENOTSUP;
      }
      const router = this.#router;
      if (router === null) return UV.ENODEV;
      try {
        this.#listener = router.listen({
          host: address === undefined || address === null ? undefined : String(address),
          port: Number(port),
          backlog: 511,
        });
        return 0;
      } catch (error) {
        return errnoFromThrown(error);
      }
    }

    bind6(): number {
      // capd 桥只 bind IPv4 loopback；返回 errno 让 net.js 走它的 IPv4 回退路径
      // （`setupListenHandle` 先试 ::，失败后回退 0.0.0.0）。
      return UV.ENOTSUP;
    }

    listen(backlog: unknown): number {
      if (this.#closed) return UV.EBADF;
      if (this.#mode !== MODE_SERVER) return UV.EINVAL;
      if (this.#listener === null) return UV.EINVAL;
      this.#accepting = true;
      // 已 listen 的 server 是一个活动句柄：`loadEntry()` 返回后不能把进程退出掉。
      this.#activityRelease ??= provider.activity?.ref("tcp-server") ?? null;
      void this.#acceptLoop(Number(backlog) || 511);
      return 0;
    }

    getsockname(out: Record<string, unknown>): number {
      if (this.#mode === MODE_SERVER && this.#listener !== null) {
        out.address = this.#listener.address;
        out.family = addressFamilyOf(this.#listener.address);
        out.port = this.#listener.port;
        return 0;
      }
      if (this.#localAddress !== undefined) {
        out.address = this.#localAddress;
        out.family = addressFamilyOf(this.#localAddress);
        out.port = this.#localPort ?? 0;
        return 0;
      }
      return UV.EBADF;
    }

    getpeername(out: Record<string, unknown>): number {
      if (this.#remoteAddress !== undefined) {
        out.address = this.#remoteAddress;
        out.family = addressFamilyOf(this.#remoteAddress);
        out.port = this.#remotePort ?? 0;
        return 0;
      }
      return UV.ENOTCONN;
    }

    // socket 选项（全部 no-op：capd 桥默认开 TCP_NODELAY）
    setNoDelay(enable: unknown): number {
      this.#noDelay = Boolean(enable);
      return 0;
    }

    setKeepAlive(enable: unknown): number {
      this.#keepAlive = Boolean(enable);
      return 0;
    }

    setTypeOfService(): number {
      return 0;
    }

    getTypeOfService(): number {
      return 0;
    }

    setSimultaneousAccepts(): void {
      /* Windows-only；no-op */
    }

    // 内部：数据管道
    #attachStream(stream: NetStream): void {
      this.#stream = stream;
      this.#localAddress ??=
        typeof stream.localAddress === "string" ? stream.localAddress : undefined;
      this.#localPort ??= typeof stream.localPort === "number" ? stream.localPort : undefined;
      stream.on("data", this.#onDataBound);
      stream.on("end", this.#onEndBound);
      stream.on("error", this.#onStreamErrorBound);
      // capd transport 返回的是**暂停态**流（见 capd-transport.ts 文件头）；挂完监听后
      // 主动 resume 让数据开始流动。对本来就 flowing 的 transport（wisp）无害。
      stream.resume();
    }

    #detachStream(stream: NetStream): void {
      try {
        stream.removeListener("data", this.#onDataBound);
        stream.removeListener("end", this.#onEndBound);
        stream.removeListener("error", this.#onStreamErrorBound);
      } catch {
        /* detach 失败不影响 destroy */
      }
    }

    // 事件监听器必须是稳定引用才能 removeListener：用箭头函数字段固定引用。
    readonly #onDataBound = (chunk: Uint8Array): void => this.#onData(chunk);
    readonly #onEndBound = (): void => this.#onEnd();
    readonly #onStreamErrorBound = (error: Error): void => this.#onStreamError(error);

    #onData(chunk: Uint8Array): void {
      if (this.#closed) return;
      const bytes = toBytesOrNull(chunk);
      if (bytes === null || bytes.byteLength === 0) return;
      this.bytesRead += bytes.byteLength;
      this.#enqueueRead({ kind: "data", bytes });
    }

    #onEnd(): void {
      if (this.#closed || this.#eofQueued) return;
      this.#eofQueued = true;
      this.#enqueueRead({ kind: "eof" });
    }

    #onStreamError(error: Error): void {
      if (this.#closed || this.#errorQueued) return;
      this.#errorQueued = true;
      this.#enqueueRead({ kind: "error", errno: errnoFromThrown(error) });
    }

    #enqueueRead(entry: PendingRead): void {
      if (this.reading && this.#pendingReads.length === 0) {
        this.#emitRead(entry);
        return;
      }
      this.#pendingReads.push(entry);
    }

    #flushReads(): void {
      while (!this.#closed && this.reading && this.#pendingReads.length > 0) {
        const entry = this.#pendingReads.shift();
        if (entry === undefined) break;
        this.#emitRead(entry);
      }
    }

    #emitRead(entry: PendingRead): void {
      const onread = this.onread;
      if (typeof onread !== "function") {
        this.#pendingReads.unshift(entry);
        this.reading = false;
        return;
      }
      if (entry.kind === "data") {
        const bytes = entry.bytes;
        let buffer = bytes.buffer as ArrayBufferLike;
        let offset = bytes.byteOffset;
        if (typeof SharedArrayBuffer !== "undefined" && buffer instanceof SharedArrayBuffer) {
          // FastBuffer 不能直接包共享缓冲（浏览器规范），拷一份再交付。
          const copy = new Uint8Array(bytes);
          buffer = copy.buffer;
          offset = 0;
        }
        streamState.state[streamState.kReadBytesOrError] = bytes.byteLength;
        streamState.state[streamState.kArrayBufferOffset] = offset;
        onread.call(this, buffer);
        return;
      }
      if (entry.kind === "eof") {
        streamState.state[streamState.kReadBytesOrError] = UV.EOF;
        streamState.state[streamState.kArrayBufferOffset] = 0;
        onread.call(this, undefined);
        return;
      }
      streamState.state[streamState.kReadBytesOrError] = entry.errno;
      streamState.state[streamState.kArrayBufferOffset] = 0;
      onread.call(this, undefined);
    }

    #writeBytes(bytes: Uint8Array): number {
      const stream = this.#stream;
      if (this.#closed || stream === null) return UV.EPIPE;
      try {
        stream.write(bytes);
      } catch (error) {
        return errnoFromThrown(error);
      }
      this.bytesWritten += bytes.byteLength;
      streamState.state[streamState.kBytesWritten] = bytes.byteLength;
      streamState.state[streamState.kLastWriteErr] = 0;
      return 0;
    }

    #flattenWritev(chunks: unknown, allBuffers: boolean): Uint8Array[] | null {
      if (!Array.isArray(chunks)) return null;
      const parts: Uint8Array[] = [];
      if (allBuffers) {
        for (const chunk of chunks) {
          const bytes = toBytesOrNull(chunk);
          if (bytes === null) return null;
          parts.push(bytes);
        }
        return parts;
      }
      for (let index = 0; index < chunks.length; index += 2) {
        const chunk = chunks[index];
        const encoding = chunks[index + 1];
        const bytes =
          typeof chunk === "string"
            ? encodeString(
                chunk,
                encoding === "latin1" || encoding === "binary"
                  ? "latin1"
                  : encoding === "ascii"
                    ? "ascii"
                    : encoding === "ucs2" ||
                        encoding === "ucs-2" ||
                        encoding === "utf16le" ||
                        encoding === "utf-16le"
                      ? "ucs2"
                      : "utf8",
              )
            : toBytesOrNull(chunk);
        if (bytes === null) return null;
        parts.push(bytes);
      }
      return parts;
    }

    async #acceptLoop(backlog: number): Promise<void> {
      void backlog;
      while (!this.#closed && this.#accepting) {
        const listener = this.#listener;
        const router = this.#router;
        if (listener === null || router === null) return;
        let stream: NetStream | null;
        try {
          stream = await router.accept(listener);
        } catch (error) {
          if (this.#closed || !this.#accepting || this.#listener !== listener) return;
          this.#accepting = false;
          this.#deliverAcceptError(errnoFromThrown(error));
          return;
        }
        if (this.#closed || !this.#accepting || this.#listener !== listener) {
          destroyQuietly(stream);
          return;
        }
        if (listener.closed) {
          this.#accepting = false;
          return;
        }
        if (stream === null) continue;
        const client = new TCPHandle(MODE_SOCKET, {
          router,
          stream,
          remoteAddress:
            typeof stream.remoteAddress === "string" ? stream.remoteAddress : "127.0.0.1",
          remotePort: typeof stream.remotePort === "number" ? stream.remotePort : undefined,
        });
        const onconnection = this.onconnection;
        if (typeof onconnection !== "function") {
          destroyQuietly(stream);
          continue;
        }
        try {
          onconnection.call(this, null, client);
        } catch (error) {
          destroyQuietly(stream);
          scheduleThrow(error);
          return;
        }
      }
    }

    #deliverAcceptError(errno: number): void {
      const onconnection = this.onconnection;
      if (typeof onconnection !== "function") return;
      try {
        onconnection.call(this, errno, null as unknown as TCPHandle);
      } catch (error) {
        scheduleThrow(error);
      }
    }
  }

  // `handle[owner_symbol]` 是 net.js 在回调里找 socket 的握手点：它自己往句柄对象上赋值，
  // 我们的句柄是普通可扩展对象，不需要预先声明。
  return {
    TCP: TCPHandle as unknown as new (mode?: unknown, internal?: unknown) => object,
    TCPConnectWrap,
    constants: TCP_CONSTANTS,
  };
}

/** 路由层是否有入站能力（`listen`/`accept`/`unlisten` 三件套）。 */
function canListen(router: NetworkRouter): boolean {
  const guest = router.guest as Partial<NetworkRouter["guest"]> | undefined;
  return (
    guest !== undefined &&
    typeof (guest as { listen?: unknown }).listen === "function" &&
    typeof (guest as { accept?: unknown }).accept === "function" &&
    typeof (guest as { unlisten?: unknown }).unlisten === "function"
  );
}

/** 调用 `req.oncomplete(status, handle, req, readable, writable)`（net 的 afterConnect）。 */
function completeConnect(
  req: unknown,
  status: number,
  handle: unknown,
  readable: boolean,
  writable: boolean,
): void {
  const target = req as { oncomplete?: ((...args: unknown[]) => void) | null } | null;
  const oncomplete = target?.oncomplete;
  if (typeof oncomplete === "function") {
    oncomplete.call(target, status, handle, req, readable, writable);
  }
}

/**
 * net.js 的 close 回调期待"异步完成后"才发 'close'：真 libuv 的 uv_close 回调在下一轮
 * 事件循环，所以用 macrotask（setTimeout 0）而不是微任务 —— 否则 `destroy(err)` 的
 * 'error' 和 'close' 会挤在同一轮微任务里，调用方在 error 回调里挂的 close 监听就丢了。
 */
function scheduleAfter(callback?: () => void): void {
  if (typeof callback !== "function") return;
  setTimeout(callback, 0);
}

function scheduleThrow(error: unknown): void {
  queueMicrotask(() => {
    throw error instanceof Error ? error : new Error(String(error));
  });
}

export { TCP_CONSTANTS };
