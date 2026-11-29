/**
 * `node:tls` 的宿主 WASM 实现（rustls，`assets/rustls.wasm`：rustls + rustls-rustcrypto +
 * webpki-roots），每条连接一个独立 `WebAssembly.Instance`。只支持客户端 TLS，`createServer`
 * 诚实报不可用。不能补原生 `tls_wrap`：Node 的 `internal/tls/wrap` 直接
 * `assert(handle.isStreamBase)`，而我们的 TCP 句柄必须是 `isStreamBase=false`；这里替换
 * `node:tls` 公开模块，`https`/undici 走的 `tls.connect` 拿到一个标准 Duplex。
 */
interface DuplexLike {
  readonly destroyed: boolean;
  write(chunk: Uint8Array | string): boolean;
  end(): void;
  destroy(error?: Error): void;
  push(chunk: Uint8Array | null): boolean;
  emit(event: string, ...args: unknown[]): boolean;
  once(event: string, listener: (...args: never[]) => void): DuplexLike;
  on(event: string, listener: (...args: never[]) => void): DuplexLike;
}

type WasmExports = {
  readonly memory: { readonly buffer: ArrayBuffer };
  probe_alloc(len: number): number;
  probe_free(ptr: number, len: number): void;
  probe_new(
    hostPtr: number,
    hostLen: number,
    alpnPtr: number,
    alpnLen: number,
    verify: number,
  ): number;
  probe_feed(ptr: number, len: number): number;
  probe_flush(outPtr: number, cap: number): number;
  probe_write(ptr: number, len: number): number;
  probe_read(outPtr: number, cap: number): number;
  probe_pending_write(): number;
  probe_pending_read(): number;
  probe_handshaking(): number;
  probe_error(outPtr: number, cap: number): number;
  probe_alpn(outPtr: number, cap: number): number;
  probe_peer_cert(outPtr: number, cap: number): number;
};

const encoder = new TextEncoder();

/** 第一个参数是流（而不是 options）的判定：`new TLSSocket(stream)` 形态。 */
function isStreamLike(value: unknown): value is DuplexLike {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as { read?: unknown; write?: unknown; push?: unknown };
  return (
    typeof candidate.read === "function" &&
    typeof candidate.write === "function" &&
    typeof candidate.push === "function"
  );
}

/**
 * `_handle._parentWrap.constructor` 的占位（Node 里是内部 `JSStreamSocket`）。
 *
 * http2-wrapper 用它包 CONNECT 代理隧道；构造时如实报"不支持"，而不是在 import 期就把
 * 整个插件拖死（真 Node 这里能拿到原生句柄）。
 */
class UnsupportedProxySocket {
  constructor() {
    throw Object.assign(
      new Error("proxied TLS (CONNECT tunnels) is not available in this runtime"),
      { code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" },
    );
  }
}

/** TLS 假句柄的最小面：`_http_client` 收尾与 `_http_agent` 的 free-socket 守卫会用到。 */
interface TlsSocketHandle {
  readonly _parentWrap: { readonly constructor: typeof UnsupportedProxySocket };
  reading: boolean;
  onread: unknown;
  getAsyncId(): number;
  readStart(): number;
  readStop(): number;
}

/**
 * `tls.connect` 的参数归一化（对应 Node 的 `net._normalizeArgs` + tls 的 servername 回退）。
 *
 * 形态：`(options[, cb])`、`(port[, host][, options][, cb])`、`(path[, options][, cb])`。
 * 只认 options 形态会踩到 http2-wrapper：它用 `tls.connect(port, hostname, options)` 三参
 * 形式，host 在位置参数上，丢了就变成 `servername` 为空 → rustls 建不出会话
 * （`TLS session creation failed`，`dsh-otel` 经 http2-wrapper 建连接时就挂在这里）。
 */
export function normalizeConnectArgs(input: readonly unknown[]): {
  options: Record<string, unknown>;
  callback?: () => void;
} {
  const args = [...input];
  const options: Record<string, unknown> = {};
  let callback: (() => void) | undefined;
  if (typeof args[args.length - 1] === "function") callback = args.pop() as () => void;
  const head = args.shift();
  if (typeof head === "object" && head !== null) {
    Object.assign(options, head as Record<string, unknown>);
  } else if (typeof head === "number" || (typeof head === "string" && /^\d+$/u.test(head))) {
    options.port = Number(head);
    // `(port, host, …)`：host 只在字面字符串时才是 host（否则是 options 或 callback）。
    if (typeof args[0] === "string") options.host = args.shift() as string;
  } else if (typeof head === "string") {
    // Unix socket 路径：guest 里没有 unix socket 服务端，留给后续报"连不上"而不是假装成功。
    options.path = head;
  }
  const tail = args.shift();
  if (typeof tail === "object" && tail !== null) {
    Object.assign(options, tail as Record<string, unknown>);
  }
  // Node 的语义：没显式给 servername 就用连接的 host（SNI 与证书校验都按它）。
  if (options.servername === undefined && typeof options.host === "string") {
    options.servername = options.host;
  }
  return { options, callback };
}
const trace =
  (globalThis as { __dshwebTlsTrace?: boolean }).__dshwebTlsTrace === true
    ? (...args: unknown[]): void => console.error("[tls-trace]", ...args)
    : (): void => {};

/** 没有底层 TCP 句柄的 TLS socket 用的合成 async id（每个 socket 一个，稳定）。 */
let syntheticAsyncId = 0;
const nextSyntheticAsyncId = (): number => {
  syntheticAsyncId += 1;
  return syntheticAsyncId;
};

interface Session {
  readonly instance: unknown;
  readonly exports: WasmExports;
}

/**
 * 单次交给 rustls 的明文上限（最大 TLS 记录大小）。
 *
 * rustls 的 `writer()` 一次只接受 64 KiB（`DEFAULT_BUFFER_LIMIT`），超出部分返回 `Ok(0)`，
 * wasm 侧报 "writer returned 0"；而 Node 的 `socket.write()` 经常一次交出整个请求体。
 * 16 KiB 留出握手期可能残留的缓冲余量，分片后每片都 flush，代价只是多几次 wasm 调用。
 */
const WRITE_SLICE_BYTES = 16 * 1024;

const allocWrite = (
  session: Session,
  bytes: Uint8Array,
): { ptr: number; len: number; free(): void } => {
  const ptr = session.exports.probe_alloc(bytes.byteLength);
  new Uint8Array(session.exports.memory.buffer, ptr, bytes.byteLength).set(bytes);
  return {
    ptr,
    len: bytes.byteLength,
    free: () => session.exports.probe_free(ptr, bytes.byteLength),
  };
};

const readOut = (session: Session, fill: (ptr: number, cap: number) => number): Uint8Array => {
  const cap = 64 * 1024;
  const ptr = session.exports.probe_alloc(cap);
  try {
    const length = fill(ptr, cap);
    return new Uint8Array(session.exports.memory.buffer, ptr, length).slice();
  } finally {
    session.exports.probe_free(ptr, cap);
  }
};

const createSession = (compiled: unknown, host: string, alpn: string, verify: boolean): Session => {
  const imports: { env: Record<string, (...args: number[]) => unknown> } = {
    env: {
      __js_random_fill(ptr: number, len: number): void {
        const memory = (imports as unknown as { __memory?: { readonly buffer: ArrayBuffer } })
          .__memory;
        if (memory === undefined) throw new Error("tls wasm memory is not initialized");
        const random = crypto.getRandomValues(new Uint8Array(len));
        new Uint8Array(memory.buffer, ptr, len).set(random);
      },
      __js_now_millis: () => Date.now(),
    },
  };
  const wasm = (
    globalThis as unknown as {
      WebAssembly: {
        Instance: new (mod: unknown, imports: unknown) => { exports: unknown };
      };
    }
  ).WebAssembly;
  const instance = new wasm.Instance(compiled, imports);
  const exports = instance.exports as unknown as WasmExports;
  (imports as unknown as { __memory?: { readonly buffer: ArrayBuffer } }).__memory = exports.memory;
  const hostBytes = encoder.encode(host);
  const hostPtr = exports.probe_alloc(hostBytes.byteLength);
  new Uint8Array(exports.memory.buffer, hostPtr, hostBytes.byteLength).set(hostBytes);
  const alpnBytes = encoder.encode(alpn);
  const alpnPtr = exports.probe_alloc(alpnBytes.byteLength);
  if (alpnBytes.byteLength > 0)
    new Uint8Array(exports.memory.buffer, alpnPtr, alpnBytes.byteLength).set(alpnBytes);
  const ok = exports.probe_new(
    hostPtr,
    hostBytes.byteLength,
    alpnPtr,
    alpnBytes.byteLength,
    verify ? 1 : 0,
  );
  exports.probe_free(hostPtr, hostBytes.byteLength);
  exports.probe_free(alpnPtr, alpnBytes.byteLength);
  if (ok === 0)
    throw new Error(
      host === ""
        ? "TLS session creation failed: no host/servername in the connect options (tls.connect needs one to verify the certificate)"
        : `TLS session creation failed for ${JSON.stringify(host)}: rustls could not build a client config`,
    );
  return { instance, exports };
};

export interface TlsShimOptions {
  readonly wasm: Uint8Array;
  readonly require: (id: string) => unknown;
  /** TLS 客户端连接计入活动句柄：HTTP(S) 请求在飞时进程不能提前退出。 */
  readonly activity?: import("./activity.ts").ActivityTracker;
}

/**
 * 创建 `node:tls` 替身（只支持客户端 TLS）。
 */
export function createTlsShim(options: TlsShimOptions): Record<string, unknown> {
  const wasmApi = (
    globalThis as unknown as {
      WebAssembly: { Module: new (bytes: Uint8Array) => unknown };
    }
  ).WebAssembly;
  const compiled = new wasmApi.Module(options.wasm);
  const real = options.require("tls") as Record<string, unknown>;
  const net = options.require("net") as {
    connect: (options: Record<string, unknown>, callback?: () => void) => DuplexLike;
  };
  const stream = options.require("stream") as {
    Duplex: new (options: Record<string, unknown>) => DuplexLike;
  };

  class TLSSocket extends (stream.Duplex as unknown as {
    new (options: Record<string, unknown>): DuplexLike;
  }) {
    readonly encrypted = true;
    /**
     * Node 的 `TLSSocket#_handle._parentWrap`：http2-wrapper 在 import 期做
     * `new TLSSocket(new PassThrough)._handle._parentWrap.constructor`（官方注释是
     * "Really awesome hack"），拿 Node 内部的 `JSStreamSocket` 当 CONNECT 代理 socket 的基类。
     * 我们没有原生 JSStream 句柄，这里给一个**用到才报错**的占位：import 不再失败，真走
     * 代理时才如实说不可用。
     *
     * 这个假句柄还要满足 `_http_agent` 的 free-socket 守卫：
     * - `getAsyncId()`：`responseKeepAlive()` 无条件调用，缺了就 TypeError；
     * - `reading` / `onread` / `readStart()` / `readStop()`：`installFreeSocketDataGuard()`
     *   在 keep-alive 响应收尾时给空闲 socket 装读守卫，缺了 `readStart` 一样 TypeError。
     *
     * 真 Node 的 TLSWrap 是 native StreamBase；我们的 TLS 数据从底层 TCP socket 的 `data`
     * 事件来，所以守卫这样落地：`readStart` 只置 `reading`，`#feed` 在空闲态收到字节时
     * 直接销毁连接（等价于 native 的 freeSocketOnReadGuard）。`onread` 的 setter 识别
     * 复用路径（`removeFreeSocketDataGuard` 在 `reading=true` 时把 onread 设回
     * `onStreamRead`），把 `reading` 复位，否则第一条真正的响应会被误杀。
     */
    readonly _handle: TlsSocketHandle = (() => {
      let reading = false;
      let onread: unknown = null;
      return {
        _parentWrap: { constructor: UnsupportedProxySocket },
        get reading(): boolean {
          return reading;
        },
        set reading(value: boolean) {
          reading = value;
        },
        get onread(): unknown {
          return onread;
        },
        set onread(value: unknown) {
          // 复用空闲 socket：reading 仍为 true 时 onread 被换回 onStreamRead。
          if (reading && onread !== value) reading = false;
          onread = value;
        },
        getAsyncId: (): number => {
          const handle = (this.#socket as { readonly _handle?: { getAsyncId?: () => number } })
            ._handle;
          if (handle !== undefined && typeof handle.getAsyncId === "function") {
            return handle.getAsyncId();
          }
          this.#syntheticAsyncId ??= nextSyntheticAsyncId();
          return this.#syntheticAsyncId;
        },
        readStart(): number {
          reading = true;
          return 0;
        },
        readStop(): number {
          reading = false;
          return 0;
        },
      };
    })();
    authorized = true;
    authorizationError: Error | null = null;
    alpnProtocol: string | false = false;
    servername: string;
    #session: Session | undefined;
    #syntheticAsyncId: number | undefined;
    #sessionName: string;
    #alpnSpec: string;
    #verify: boolean;
    #socket: DuplexLike;
    #secure = false;
    /** 握手完成前排队的写（真 Node 的 TLSSocket 也这么缓冲；见 `_write` 的注释）。 */
    #pendingWrites: { chunk: Uint8Array; callback: (error?: Error | null) => void }[] = [];
    #flushed = false;
    #reading = false;
    #activityRelease: (() => void) | null;
    #activityTracker: import("./activity.ts").ActivityTracker | undefined;

    /**
     * Node 的 `new TLSSocket(socket[, options])` 与 `new TLSSocket(options)` 两种形态。
     *
     * 第一个参数是**流**时（`read`/`write`/`push` 齐全）它就是底层 socket，不是 options ——
     * http2-wrapper 的 `new TLSSocket(new PassThrough)` 正是这种用法，把它当 options 会得出
     * "没有 host/port" 的假连接（`Port ... NaN`，甚至真的去连 127.0.0.1:443）。
     */
    constructor(
      socketOrOptions?: DuplexLike | Record<string, unknown>,
      maybeOptions?: Record<string, unknown>,
    ) {
      const givenStream = isStreamLike(socketOrOptions) ? socketOrOptions : undefined;
      const opts: Record<string, unknown> =
        givenStream !== undefined
          ? { ...(maybeOptions ?? {}), socket: givenStream }
          : { ...((socketOrOptions as Record<string, unknown> | undefined) ?? {}) };
      super({
        ...opts,
        readableHighWaterMark: 64 * 1024,
        writableHighWaterMark: 64 * 1024,
        // 由底层 socket 控制生命周期。
        autoDestroy: false,
      });
      const dialHost =
        typeof opts.host === "string"
          ? opts.host
          : typeof opts.hostname === "string"
            ? opts.hostname
            : undefined;
      const host = typeof opts.servername === "string" ? opts.servername : (dialHost ?? "");
      this.servername = host;
      this.#sessionName = host;
      this.#alpnSpec = Array.isArray(opts.ALPNProtocols)
        ? (opts.ALPNProtocols as unknown[]).map(String).join(",")
        : "";
      this.#verify = opts.rejectUnauthorized !== false;
      // 会话**延迟**创建：没有 server name 的 `TLSSocket(stream)` 只可能是自省（见 `_handle`），
      // 真被用来收发数据时 `#requireSession()` 会如实报错，而不是在建对象时就炸。
      this.#activityRelease = options.activity?.ref("tls") ?? null;
      this.#activityTracker = options.activity;
      const provided = opts.socket as DuplexLike | undefined;
      trace(
        "new",
        host,
        "socket=",
        provided !== undefined ? "given" : "own",
        "opts=",
        Object.keys(opts).join(","),
      );
      if (provided !== undefined) {
        this.#socket = provided;
        this.#attach();
        // 调用方可能已经在 socket 上等到 connect，也可能还在连。自省形态（没有 server
        // name、socket 是普通流）`#start()` 直接返回，不会去握手。
        if ((provided as unknown as { connecting?: boolean }).connecting !== true) this.#start();
      } else {
        this.#socket = net.connect({
          host: dialHost ?? host,
          port: Number(opts.port),
          ...(opts.localAddress === undefined ? {} : { localAddress: opts.localAddress }),
        });
        this.#attach();
        this.#socket.once("connect", () => this.#start());
      }
      this.#socket.on("error", (error: Error) => this.destroy(error));
      this.#socket.on("close", () => {
        this.#activityRelease?.();
        this.#activityRelease = null;
        if (!this.destroyed) this.push(null);
      });
    }

    #attach(): void {
      this.#socket.on("data", (chunk: Uint8Array) => this.#feed(chunk));
    }

    /** Agent.keepSocketAlive 会调 `socket.unref()`；TLS 流本身没有句柄，转发给底层 socket。 */
    unref(): this {
      // 空闲 keep-alive 连接必须释放活动计数，否则连接池里的 socket 会把进程吊住。
      this.#activityRelease?.();
      this.#activityRelease = null;
      (this.#socket as unknown as { unref?: () => void }).unref?.();
      return this;
    }

    ref(): this {
      if (this.#activityRelease === null) {
        this.#activityRelease = this.#activityTracker?.ref("tls") ?? null;
      }
      (this.#socket as unknown as { ref?: () => void }).ref?.();
      return this;
    }

    /**
     * 真正的 TLS 会话（延迟创建）。
     *
     * 没有 server name 时如实报错：rustls 建不出客户端配置，而"假装连上了"只会在更远的地方炸。
     */
    #requireSession(): Session {
      if (this.#session !== undefined) return this.#session;
      if (this.#sessionName === "") {
        throw Object.assign(
          new Error(
            "TLS socket has no server name: TLS needs options.host (or servername) to verify the certificate",
          ),
          { code: "ERR_TLS_INVALID_STATE" },
        );
      }
      this.#session = createSession(compiled, this.#sessionName, this.#alpnSpec, this.#verify);
      this.alpnProtocol = this.#alpn() || false;
      trace("session", this.#sessionName, "alpn=", this.alpnProtocol);
      return this.#session;
    }

    #start(): void {
      // 没有 server name 的 `new TLSSocket(stream)` 只可能是自省（http2-wrapper 用
      // `new TLSSocket(new PassThrough)._handle._parentWrap` 拿代理基类）：真 Node 这时也
      // 不会握手，我们就别建会话、别去连端口。
      if (this.#sessionName === "") return;
      // Node 在 TCP 连上时立刻开始握手（ClientHello 不等调用方先写）：undici 的 connector
      // 就是"等 `secureConnect` 再写请求头"，握手不在 connect 阶段发起就会双方互等。
      try {
        this.#requireSession();
      } catch (error) {
        // 构造期也可能走到这里（`socket` 已连上的形态），同步 destroy 会在调用方挂上
        // `error` 监听之前就 emit；推到微任务里，监听已就位。
        const failure = error instanceof Error ? error : new Error(String(error));
        queueMicrotask(() => this.destroy(failure));
        return;
      }
      this.#flushOut();
      this.#afterHandshake();
      trace("start", this.#sessionName, "secure=", this.#secure);
    }

    #alpn(): string | null {
      const session = this.#session;
      if (session === undefined) return null;
      const bytes = readOut(session, (ptr, cap) => session.exports.probe_alpn(ptr, cap));
      return bytes.byteLength === 0 ? null : new TextDecoder().decode(bytes);
    }

    #errorText(): string {
      const session = this.#session;
      if (session === undefined) return "TLS error";
      const bytes = readOut(session, (ptr, cap) => session.exports.probe_error(ptr, cap));
      return bytes.byteLength === 0 ? "TLS error" : new TextDecoder().decode(bytes);
    }

    #flushOut(): void {
      const session = this.#session;
      if (session === undefined) return;
      let total = 0;
      for (;;) {
        const bytes = readOut(session, (ptr, cap) => session.exports.probe_flush(ptr, cap));
        if (bytes.byteLength === 0) break;
        total += bytes.byteLength;
        this.#socket.write(bytes);
      }
      if (total > 0) trace("flush", this.#sessionName, total);
    }

    #feed(chunk: Uint8Array): void {
      trace("feed", this.#sessionName, chunk.byteLength);
      // 空闲池里的 socket 收到数据 = 连接被污染：真 Node 的 freeSocketOnReadGuard 会
      // destroy。必须在解密/推入可读缓冲之前收掉，否则复用时会读到上一条响应的残留字节。
      if (this._handle.reading && this._handle.onread !== null) {
        this.destroy();
        return;
      }
      let session: Session;
      try {
        session = this.#requireSession();
      } catch (error) {
        this.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const allocated = allocWrite(session, chunk);
      let status: number;
      try {
        status = session.exports.probe_feed(allocated.ptr, allocated.len);
      } finally {
        allocated.free();
      }
      this.#flushOut();
      this.#pumpPlain();
      if (status === -1) {
        this.authorized = false;
        this.authorizationError = new Error(this.#errorText());
        this.destroy(this.authorizationError);
        return;
      }
      this.#afterHandshake();
      if (status === -2) this.push(null);
    }

    #pumpPlain(): void {
      const session = this.#session;
      if (session === undefined) return;
      for (;;) {
        const bytes = readOut(session, (ptr, cap) => session.exports.probe_read(ptr, cap));
        if (bytes.byteLength === 0) break;
        if (!this.push(bytes)) break;
      }
    }

    #afterHandshake(): void {
      if (this.#secure) return;
      const session = this.#session;
      if (session === undefined) return;
      if (session.exports.probe_handshaking() !== 0) return;
      this.#secure = true;
      // 顺序与 Node 一致：先发出握手期排队的写，再通知 `secureConnect`（监听器里的写
      // 自然排在它们后面）。
      this.#flushPendingWrites();
      const alpn = this.#alpn();
      if (alpn !== null) this.alpnProtocol = alpn;
      this.emit("secureConnect");
    }

    _read(): void {
      if (this.#reading) return;
      this.#reading = true;
      this.#pumpPlain();
      this.#reading = false;
    }

    _write(chunk: Uint8Array, _encoding: string, callback: (error?: Error | null) => void): void {
      // Node 语义：握手完成前的写要**排队**，`secureConnect` 后再按序发出。
      //
      // rustls 在握手期间不接受应用数据：`write` 返回 `Ok(0)`，wasm 侧报
      // "writer returned 0"。只在块很小（能塞进握手期的缓冲）时才"看起来正常"，
      // 一旦请求体稍大就整条请求失败——undici 那边只剩 `fetch failed`，
      // DSH 再裹成 "DeepSeek Messages transport failed"。
      if (!this.#secure) {
        // 先确认会话能建：没有 server name 的形态（自省/`TLSSocket(stream)`）必须**立刻**
        // 把错误交回回调，而不是把写默默排队到永远不会到来的握手。
        try {
          this.#requireSession();
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        // 调用方可能复用同一块 Buffer，必须复制。
        this.#pendingWrites.push({ chunk: Uint8Array.prototype.slice.call(chunk), callback });
        return;
      }
      this.#writePlain(chunk, callback);
    }

    /** 已握手的写入：交给 rustls，再把加密后的记录刷到底层 socket。 */
    #writePlain(chunk: Uint8Array, callback: (error?: Error | null) => void): void {
      let session: Session;
      try {
        session = this.#requireSession();
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      // rustls 的 writer 一次只接受 64 KiB（`DEFAULT_BUFFER_LIMIT`），超出部分返回 `Ok(0)`，
      // wasm 侧直接报 "writer returned 0" —— 一个 256 KiB 的请求体会整条失败。按 TLS 记录
      // 粒度（16 KiB）分片，每片之后把记录刷到底层 socket。
      for (let offset = 0; offset < chunk.byteLength; offset += WRITE_SLICE_BYTES) {
        const slice = chunk.subarray(
          offset,
          Math.min(offset + WRITE_SLICE_BYTES, chunk.byteLength),
        );
        const allocated = allocWrite(session, slice);
        let status: number;
        try {
          status = session.exports.probe_write(allocated.ptr, allocated.len);
        } finally {
          allocated.free();
        }
        if (status !== 0) {
          callback(new Error(this.#errorText()));
          return;
        }
        this.#flushOut();
      }
      callback();
    }

    /** 握手完成：先放行排队的数据，再发 `secureConnect`（监听器里的写排在它们后面）。 */
    #flushPendingWrites(): void {
      const pending = this.#pendingWrites;
      this.#pendingWrites = [];
      for (const entry of pending) this.#writePlain(entry.chunk, entry.callback);
    }

    _final(callback: (error?: Error | null) => void): void {
      this.#flushOut();
      this.#socket.end();
      callback();
    }

    _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
      // 握手没完成就销毁：排队的写必须拿到错误回调，否则调用方永远等不到结果。
      const pending = this.#pendingWrites;
      this.#pendingWrites = [];
      const failure =
        error ??
        Object.assign(new Error("the TLS socket was destroyed before the handshake completed"), {
          code: "ERR_STREAM_DESTROYED",
        });
      for (const entry of pending) entry.callback(failure);
      this.#activityRelease?.();
      this.#activityRelease = null;
      try {
        this.#socket.destroy();
      } catch {
        // 已关闭。
      }
      void this.#flushed;
      callback(error);
    }

    getPeerCertificate(): { raw: Uint8Array } {
      const session = this.#session;
      if (session === undefined) return { raw: new Uint8Array(0) };
      const bytes = readOut(session, (ptr, cap) => session.exports.probe_peer_cert(ptr, cap));
      return { raw: bytes };
    }

    getProtocol(): string | null {
      return this.alpnProtocol === false ? null : this.alpnProtocol;
    }

    getCipher(): { name: string } {
      return { name: "rustls-wasm" };
    }

    setServername(name: string): void {
      this.servername = name;
    }

    setTimeout(timeout: number, callback?: () => void): this {
      (
        this.#socket as unknown as {
          setTimeout?: (timeout: number, callback?: () => void) => void;
        }
      ).setTimeout?.(timeout, callback);
      return this;
    }

    setNoDelay(noDelay?: boolean): this {
      (this.#socket as unknown as { setNoDelay?: (value?: boolean) => unknown }).setNoDelay?.(
        noDelay,
      );
      return this;
    }

    setKeepAlive(enable?: boolean, initialDelay?: number): this {
      (
        this.#socket as unknown as {
          setKeepAlive?: (enable?: boolean, initialDelay?: number) => void;
        }
      ).setKeepAlive?.(enable, initialDelay);
      return this;
    }
  }

  const connect = (...input: unknown[]): TLSSocket => {
    const { options: opts, callback } = normalizeConnectArgs(input);
    const socket = new TLSSocket(opts);
    if (callback !== undefined) socket.once("secureConnect", callback);
    return socket;
  };

  return {
    ...real,
    connect,
    TLSSocket,
    createSecureContext: () => ({}),
    createServer: () => {
      throw Object.assign(
        new Error(
          "tls requires a TLS implementation: the browser Worker has no OpenSSL or native TLS support",
        ),
        {
          code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
        },
      );
    },
  };
}
