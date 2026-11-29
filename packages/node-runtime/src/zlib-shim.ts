/**
 * `node:zlib` 的浏览器实现（同步 + 回调 + 流）：`fflate` 实现 gzip/deflate。
 * zstd 解码用 `fzstd`（真实帧/多帧/校验和），编码由 `zstd-codec.ts` 产出合法 store 帧（有效
 * 但不压缩）；brotli 只有解码器（registry 的 `content-encoding: br`），编码诚实报不可用。
 * 异步 one-shot 签名必须是 `fn(input[, options], callback)`：callback 一定在最后、options 可
 * 省略（`util.promisify` 依赖它），不能把 options 当回调吞掉。
 */
import {
  gunzipSync as fflateGunzip,
  gzipSync as fflateGzip,
  inflateSync as fflateInflate,
  deflateSync as fflateDeflate,
} from "fflate";
import { BrotliDecompressBuffer as brotliDecompressBytes } from "./brotli-decoder.ts";
import { Decompress as FzstdDecompress, decompress as fzstdDecompress } from "fzstd";
import { encodeZstdFrame } from "./zstd-codec.ts";
import { toBytes as toBytesView, utf8Encode } from "./bytes.ts";

type Bytes = Uint8Array;

/** 运行时 `node:buffer` 的 `Buffer` 构造器上真正用到的面（避免引入 Node 类型）。 */
interface NodeBuffer {
  isBuffer(value: unknown): boolean;
  from(value: ArrayBufferView): Uint8Array;
}

export interface ZlibShimOptions {
  /** 取 Node 的 `node:stream`（流式 API 需要 Transform）。 */
  readonly require: (id: string) => unknown;
}

const toBytes = (value: unknown): Bytes => {
  if (typeof value === "string") return utf8Encode(value);
  try {
    return toBytesView(value);
  } catch {
    throw Object.assign(new TypeError("zlib: accepts only string / ArrayBuffer / TypedArray"), {
      code: "ERR_INVALID_ARG_TYPE",
    });
  }
};

/** CRC-32（Node 24 的 `zlib.crc32`）。表驱动，够快也够小。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Bytes, previous = 0): number => {
  let crc = (previous ^ 0xffffffff) >>> 0;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

const CONSTANTS = {
  Z_NO_FLUSH: 0,
  Z_SYNC_FLUSH: 2,
  Z_FULL_FLUSH: 3,
  Z_FINISH: 4,
  Z_DEFAULT_COMPRESSION: -1,
  Z_BEST_SPEED: 1,
  Z_BEST_COMPRESSION: 9,
  Z_NO_COMPRESSION: 0,
  Z_DEFAULT_STRATEGY: 0,
  Z_FILTERED: 1,
  Z_HUFFMAN_ONLY: 2,
  Z_RLE: 3,
  Z_FIXED: 4,
  Z_MIN_WINDOWBITS: 8,
  Z_MAX_WINDOWBITS: 15,
  Z_DEFAULT_WINDOWBITS: 15,
  Z_MIN_CHUNK: 64,
  Z_MAX_CHUNK: Infinity,
  Z_MIN_LEVEL: -1,
  Z_MAX_LEVEL: 9,
  Z_OK: 0,
  Z_STREAM_END: 1,
  Z_NEED_DICT: 2,
  Z_ERRNO: -1,
  Z_STREAM_ERROR: -2,
  Z_DATA_ERROR: -3,
  Z_BUF_ERROR: -5,
  BROTLI_OPERATION_PROCESS: 0,
  BROTLI_OPERATION_FLUSH: 1,
  BROTLI_OPERATION_FINISH: 2,
  BROTLI_PARAM_MODE: 0,
  BROTLI_PARAM_QUALITY: 1,
  // zstd：数值必须与 Node 24（libzstd）一致。DSH 把 `constants.ZSTD_c_checksumFlag` 当作
  // `params` 的键传回来（201），我们用同一个值去读，才不会两边对不上。
  ZSTD_e_continue: 0,
  ZSTD_e_flush: 1,
  ZSTD_e_end: 2,
  ZSTD_CLEVEL_DEFAULT: 3,
  ZSTD_c_compressionLevel: 100,
  ZSTD_c_contentSizeFlag: 200,
  ZSTD_c_checksumFlag: 201,
  ZSTD_c_dictIDFlag: 202,
  ZSTD_c_nbWorkers: 400,
};

/** Node `ZstdOptions` 里我们真正会读的字段（DSH 只用 params 与 finishFlush）。 */
interface ZstdOptionsLike {
  readonly params?: Readonly<Record<number, number>>;
  readonly finishFlush?: number;
}

const asZstdOptions = (value: unknown): ZstdOptionsLike | undefined =>
  typeof value === "object" && value !== null ? (value as ZstdOptionsLike) : undefined;

export function createZlibShim(options: ZlibShimOptions): Record<string, unknown> {
  const { Transform } = options.require("node:stream") as {
    Transform: new (options?: Record<string, unknown>) => {
      push(chunk: unknown): boolean;
      on(event: string, listener: (...args: unknown[]) => void): unknown;
    };
  };

  // Node 的 zlib API 返回/回调的都是 **Buffer**（`Buffer.isBuffer` 为 true、`toString(enc)`
  // 按编码解）而不是 Uint8Array：fflate 给的是 Uint8Array，必须在这里统一转。
  // 提前 require 因为 one-shot、回调、流三条路径都要用；拿不到 Buffer 时退化为 Uint8Array
  // （引导早期可能还没有 node:buffer）。
  let BufferImpl: NodeBuffer | undefined;
  try {
    BufferImpl = (options.require("node:buffer") as { Buffer?: NodeBuffer }).Buffer;
  } catch {
    BufferImpl = undefined;
  }
  const toNodeBytes = (bytes: Bytes): Bytes => {
    if (BufferImpl === undefined) return bytes;
    // Buffer.from(Uint8Array) 会复制；fflate 每次返回新数组，复制成本可接受，换来真 Buffer。
    return BufferImpl.isBuffer(bytes) ? bytes : (BufferImpl.from(bytes) as Bytes);
  };

  /** 用"攒齐再压"实现 Node 的 Transform 流：DSH 的持久化文件都很小，先保证语义。 */
  const createTransform = (
    compress: (bytes: Bytes) => Bytes,
    options?: { flush?: number },
  ): unknown => {
    const chunks: Bytes[] = [];
    const stream = new Transform({
      transform(chunk: unknown, _encoding: unknown, callback: () => void) {
        chunks.push(toBytes(chunk));
        callback();
      },
      flush(callback: () => void) {
        const joined = chunks.reduce((total, chunk) => total + chunk.length, 0);
        const merged = new Uint8Array(joined);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.length;
        }
        // 流输出也必须是 Buffer：下游常见 `chunk.toString('hex')`、`Buffer.concat(chunks)`。
        (this as unknown as { push(chunk: unknown): unknown }).push(toNodeBytes(compress(merged)));
        callback();
      },
    });
    if (options?.flush !== undefined) void options.flush;
    // ── minizlib 兼容（npm 的 tar / minipass-fetch 用它解 HTTP `content-encoding: gzip`）──
    // minizlib 直接插 node:zlib 的内部：取 `stream._handle` 并临时 no-op 它的 `close`，
    // 然后调 `stream._processChunk(chunk, flushFlag)`，自己把每次返回的 Buffer 拼起来。
    // 我们的 zlib 是纯 JS、没有原生 handle —— 给一个空 handle + 同步 `_processChunk`：
    // 攒到能解开就把结果返回（并清空），还解不开就返回空 Buffer 继续攒。
    // 没有这两样，npm 一解 gzip 响应就抛 "Cannot read properties of undefined (reading 'close')"。
    const compat = stream as unknown as {
      _handle?: { close?: () => void };
      _processChunk?: (chunk: unknown, flushFlag?: number) => unknown;
      close?: () => void;
      reset?: () => void;
    };
    compat._handle = { close: () => {} };
    compat.reset = () => {};
    if (typeof compat.close !== "function") compat.close = () => {};
    const pending: Bytes[] = [];
    compat._processChunk = (chunk: unknown): Bytes => {
      const bytes = toBytes(chunk ?? new Uint8Array(0));
      if (bytes.length > 0) pending.push(bytes);
      const joined = pending.reduce((total, item) => total + item.length, 0);
      if (joined === 0) return toNodeBytes(new Uint8Array(0));
      const merged = new Uint8Array(joined);
      let offset = 0;
      for (const item of pending) {
        merged.set(item, offset);
        offset += item.length;
      }
      try {
        const out = toNodeBytes(compress(merged));
        pending.length = 0;
        return out;
      } catch {
        // 还没攒齐（HTTP 分块到达）：返回空，等下一块再试。
        return toNodeBytes(new Uint8Array(0));
      }
    };
    return stream;
  };

  const syncOnly = (name: string, run: (bytes: Bytes) => Bytes) => {
    const sync = (value: unknown) => toNodeBytes(run(toBytes(value)));
    const async = (value: unknown, callbackOrOptions?: unknown, maybeCallback?: unknown): void => {
      const callback = typeof callbackOrOptions === "function" ? callbackOrOptions : maybeCallback;
      if (typeof callback !== "function") throw new TypeError(`zlib.${name}: callback is required`);
      try {
        (callback as (error: null, result: Bytes) => void)(null, sync(value));
      } catch (error) {
        (callback as (error: unknown) => void)(error);
      }
    };
    return { sync, async };
  };

  const gzip = syncOnly("gzip", (bytes) => fflateGzip(bytes));
  const gunzip = syncOnly("gunzip", (bytes) => fflateGunzip(bytes));
  const deflate = syncOnly("deflate", (bytes) => fflateDeflate(bytes));
  const inflate = syncOnly("inflate", (bytes) => fflateInflate(bytes));
  /**
   * brotli **解压**用 `brotli/dec/decode`（registry 的 `content-encoding: br` 只解压）。
   * 压缩不引入：`brotli` 的编码器是 Emscripten 产物，浏览器构建里会走 `Browser.T`
   * 内存初始化路径（`Browser is not defined`），而 Node 的 zlib API 是同步的、没法等
   * wasm 初始化。DSH/pnpm 都不需要写 brotli；这里诚实报不可用，不返回假数据。
   */
  const brotliCompressUnavailable = (): never => {
    throw Object.assign(
      new Error(
        "zlib.brotliCompress: the browser runtime has no synchronous brotli encoder (decompression is available, compression is not implemented)",
      ),
      { code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" },
    );
  };

  const brotliCompress = syncOnly("brotliCompress", brotliCompressUnavailable);
  const brotliDecompress = syncOnly("brotliDecompress", (bytes) => brotliDecompressBytes(bytes));

  const zstdChecksumRequested = (value: unknown): boolean =>
    asZstdOptions(value)?.params?.[CONSTANTS.ZSTD_c_checksumFlag] === 1;

  /** `finishFlush: ZSTD_e_flush` 时允许残缺帧，返回已解出的明文前缀（DSH 恢复被强杀会话的尾帧）。 */
  const zstdIncompleteAllowed = (value: unknown): boolean =>
    asZstdOptions(value)?.finishFlush === CONSTANTS.ZSTD_e_flush;

  const zstdCompressSync = (value: unknown, options?: unknown): unknown =>
    toNodeBytes(encodeZstdFrame(toBytes(value), { checksum: zstdChecksumRequested(options) }));

  const zstdDecompressSync = (value: unknown, options?: unknown): unknown => {
    const bytes = toBytes(value);
    try {
      return toNodeBytes(fzstdDecompress(bytes));
    } catch (error) {
      // `finishFlush: ZSTD_e_flush`：允许被强杀留下的残缺尾帧，返回已解出的明文前缀。
      if (!zstdIncompleteAllowed(options)) throw error;
      const chunks: Uint8Array[] = [];
      const decoder = new FzstdDecompress((chunk) => {
        if (chunk.length > 0) chunks.push(chunk);
      });
      try {
        decoder.push(bytes, true);
      } catch {
        // 尾帧坏掉时保留前面已经解出的部分（DSH 会话恢复的语义）。
      }
      const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      return toNodeBytes(merged);
    }
  };

  /**
   * Node 的异步 one-shot 签名是 `fn(input[, options], callback)`；`util.promisify(fn)` 会在参数
   * 末尾补 callback（DSH 正是 `promisify(zstdCompress)` → `zstdCompressAsync(input, opts)`），
   * 所以第二/第三个参数要同时认 options 与 callback。回调同步触发，与上面的 gzip 路径一致；
   * await/promisify 不要求宏任务边界。
   */
  const zstdOneShotAsync = (
    name: string,
    run: (value: unknown, options: unknown) => unknown,
  ): ((value: unknown, optionsOrCallback?: unknown, maybeCallback?: unknown) => void) => {
    return (value, optionsOrCallback, maybeCallback) => {
      const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
      const options = typeof optionsOrCallback === "function" ? undefined : optionsOrCallback;
      if (typeof callback !== "function") {
        throw Object.assign(
          new TypeError(
            `zlib.${name}: the last argument must be a callback (util.promisify appends it)`,
          ),
          {
            code: "ERR_INVALID_ARG_TYPE",
          },
        );
      }
      try {
        (callback as (error: null, result: unknown) => void)(null, run(value, options));
      } catch (error) {
        (callback as (error: unknown) => void)(error);
      }
    };
  };

  /** 流式 zstd 压缩：沿用"攒齐再压"的 Transform（DSH 一次写一个 artifact，内存可接受）。 */
  const createZstdCompress = (options?: unknown): unknown =>
    createTransform((bytes) =>
      encodeZstdFrame(bytes, { checksum: zstdChecksumRequested(options) }),
    );

  /**
   * `createZstdDecompress` 主要是为了 Node 形状存在：DSH 的
   * `NodePrivateZstdFrameDecoder.create()` 会 `createZstdDecompress({ chunkSize })` 探测 zlib
   * 流的私有 `_handle`，探测失败后调 `stream.close()` 退回公共 one-shot 解码器。我们返回的是
   * 普通 Transform（没有 `_handle`，探测必然失败），所以必须补上 `close()`，否则那一行会抛
   * "stream.close is not a function"，读会话日志直接失败。
   * 真正的流式解压**没有实现**，被写入就明确报错：静默只解第一帧会让拼帧容器悄悄丢数据。
   */
  const createZstdDecompress = (options?: unknown): unknown => {
    void options;
    const stream = new Transform({
      transform(_chunk: unknown, _encoding: unknown, callback: (error?: Error) => void) {
        callback(
          Object.assign(
            new Error(
              "zlib.createZstdDecompress: streaming zstd decompression is not implemented (split frames with scanZstdFrames and call zstdDecompressSync / zstdDecompress)",
            ),
            { code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" },
          ),
        );
      },
      flush(callback: () => void) {
        callback();
      },
    }) as unknown as { close?: () => void; destroy?: () => void };
    if (typeof stream.close !== "function")
      stream.close = () => {
        stream.destroy?.();
      };
    return stream;
  };

  /**
   * Node 的 zlib 模块把 `Gzip`/`Gunzip`/… 作为**类**导出：`new` 与 `instanceof` 都有人用
   * （`on-finished` 用 `stream instanceof Zlib.Gzip` 判断，rhs 不是函数会抛 TypeError）。
   * 实现：函数构造器返回真实 Transform 流，并把原型链接到新建的类原型上（它继承
   * Transform.prototype）——`new zlib.Gzip()` 拿到可用流，`instanceof` 也成立。
   */
  const streamClass = (name: string, compress: (bytes: Bytes) => Bytes): unknown => {
    const template = createTransform(compress) as object;
    const Klass = function (this: unknown, options?: { flush?: number }): unknown {
      const stream = createTransform(compress, options);
      try {
        Object.setPrototypeOf(stream as object, Klass.prototype);
      } catch {
        // 原型链改不了也不影响"能用"；instanceof 会退化为 false。
      }
      return stream;
    } as unknown as { new (options?: { flush?: number }): unknown; prototype: object };
    Klass.prototype = Object.create(Object.getPrototypeOf(template));
    Object.defineProperty(Klass, "name", { value: name, configurable: true });
    return Klass;
  };

  return {
    constants: CONSTANTS,
    gzipSync: gzip.sync,
    gunzipSync: gunzip.sync,
    deflateSync: deflate.sync,
    inflateSync: inflate.sync,
    deflateRawSync: deflate.sync,
    inflateRawSync: inflate.sync,
    gzip: gzip.async,
    gunzip: gunzip.async,
    deflate: deflate.async,
    inflate: inflate.async,
    deflateRaw: deflate.async,
    inflateRaw: inflate.async,
    createGzip: (options?: { flush?: number }) =>
      createTransform((bytes) => fflateGzip(bytes), options),
    createGunzip: (options?: { flush?: number }) =>
      createTransform((bytes) => fflateGunzip(bytes), options),
    createDeflate: (options?: { flush?: number }) =>
      createTransform((bytes) => fflateDeflate(bytes), options),
    createInflate: (options?: { flush?: number }) =>
      createTransform((bytes) => fflateInflate(bytes), options),
    createDeflateRaw: (options?: { flush?: number }) =>
      createTransform((bytes) => fflateDeflate(bytes), options),
    createInflateRaw: (options?: { flush?: number }) =>
      createTransform((bytes) => fflateInflate(bytes), options),
    // zlib 的流类（`new`/`instanceof` 都要是真函数；见 streamClass 的注释）。
    Gzip: streamClass("Gzip", (bytes) => fflateGzip(bytes)),
    Gunzip: streamClass("Gunzip", (bytes) => fflateGunzip(bytes)),
    Deflate: streamClass("Deflate", (bytes) => fflateDeflate(bytes)),
    DeflateRaw: streamClass("DeflateRaw", (bytes) => fflateDeflate(bytes)),
    Inflate: streamClass("Inflate", (bytes) => fflateInflate(bytes)),
    InflateRaw: streamClass("InflateRaw", (bytes) => fflateInflate(bytes)),
    Unzip: streamClass("Unzip", (bytes) => fflateGunzip(bytes)),
    BrotliCompress: streamClass("BrotliCompress", () => brotliCompressUnavailable()),
    BrotliDecompress: streamClass("BrotliDecompress", (bytes) => brotliDecompressBytes(bytes)),
    crc32: (value: unknown, previous?: number) => crc32(toBytes(value), previous ?? 0),
    brotliCompressSync: brotliCompress.sync,
    brotliDecompressSync: brotliDecompress.sync,
    brotliCompress: brotliCompress.async,
    brotliDecompress: brotliDecompress.async,
    createBrotliCompress: (options?: { flush?: number }) =>
      createTransform(() => brotliCompressUnavailable(), options),
    createBrotliDecompress: (options?: { flush?: number }) =>
      createTransform((bytes) => brotliDecompressBytes(bytes), options),
    zstdCompressSync,
    zstdDecompressSync,
    zstdCompress: zstdOneShotAsync("zstdCompress", (value, options) =>
      zstdCompressSync(value, options),
    ),
    zstdDecompress: zstdOneShotAsync("zstdDecompress", (value, options) =>
      zstdDecompressSync(value, options),
    ),
    createZstdCompress,
    createZstdDecompress,
  };
}
