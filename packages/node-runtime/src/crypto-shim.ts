/**
 * `node:crypto` 在浏览器里的实现：哈希/HMAC 用 `@noble/hashes`（纯 JS、同步），随机数与
 * UUID 用 WebCrypto；非对称、证书能力明确报不可用（WebCrypto 是异步的，不在 DSH 启动路径上）。
 * 流式哈希先缓冲，`digest()` 时一次算完：DSH 的哈希对象都很小，先保证语义正确。
 */
import { hmac } from "@noble/hashes/hmac.js";
import { md5, sha1 } from "@noble/hashes/legacy.js";
import { sha224, sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { concatBytes, decodeBytes, encodeString, toBytes as toBytesView } from "./bytes.ts";

type Bytes = Uint8Array;

type Hasher = ((bytes: Bytes) => Bytes) & { create(): unknown };

const HASHERS: Record<string, Hasher> = {
  sha1,
  sha224,
  sha256,
  sha384,
  sha512,
  md5,
  "sha-1": sha1,
  "sha-224": sha224,
  "sha-256": sha256,
  "sha-384": sha384,
  "sha-512": sha512,
};

const HMAC_HASHERS: Record<string, Hasher> = {
  sha1,
  sha224,
  sha256,
  sha384,
  sha512,
};

const unavailable = (name: string): never => {
  throw Object.assign(
    new Error(
      `crypto.${name} is unavailable in the browser runtime (asymmetric/certificate support is not implemented)`,
    ),
    {
      code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
    },
  );
};

function toBytes(data: unknown, encoding?: unknown): Bytes {
  if (typeof data === "string")
    return encodeString(data, typeof encoding === "string" ? encoding : undefined);
  try {
    return toBytesView(data);
  } catch {
    throw Object.assign(new TypeError("crypto: accepts only string / ArrayBuffer / TypedArray"), {
      code: "ERR_INVALID_ARG_TYPE",
    });
  }
}

function concat(chunks: readonly Bytes[]): Bytes {
  return chunks.length === 1 ? chunks[0]! : concatBytes(chunks);
}

function formatOutput(
  bytes: Bytes,
  encoding: unknown,
  BufferImpl: { from(buffer: ArrayBufferView): unknown } | undefined,
): unknown {
  if (typeof encoding === "string") return decodeBytes(bytes, encoding);
  if (BufferImpl !== undefined) return BufferImpl.from(bytes);
  return bytes;
}

export interface CryptoShimOptions {
  /** 取 Node 的 `buffer`（`digest()` 默认返回 Buffer）。 */
  readonly require: (id: string) => unknown;
}

export function createCryptoShim(options: CryptoShimOptions): Record<string, unknown> {
  const webcrypto = (
    globalThis as {
      crypto?: {
        getRandomValues<T extends ArrayBufferView>(buffer: T): T;
        randomUUID(): string;
      };
    }
  ).crypto;
  if (webcrypto === undefined) throw new Error("node runtime: the host provides no WebCrypto");
  let BufferImpl: { from(buffer: ArrayBufferView): unknown } | undefined;
  try {
    const bufferModule = options.require("node:buffer") as {
      Buffer?: { from(buffer: ArrayBufferView): unknown };
    };
    BufferImpl = bufferModule.Buffer;
  } catch {
    BufferImpl = undefined;
  }

  const createHash = (algorithm: string) => {
    const key = String(algorithm).toLowerCase();
    const hash = HASHERS[key];
    if (hash === undefined) {
      throw Object.assign(new Error(`crypto: unsupported hash algorithm ${algorithm}`), {
        code: "ERR_CRYPTO_HASH_UNKNOWN",
      });
    }
    const chunks: Bytes[] = [];
    const api = {
      update(data: unknown, encoding?: unknown) {
        chunks.push(toBytes(data, encoding));
        return api;
      },
      digest(encoding?: unknown) {
        const out = hash(chunks.length === 0 ? new Uint8Array(0) : concat(chunks));
        chunks.length = 0;
        return formatOutput(
          out,
          typeof encoding === "object" && encoding !== null
            ? (encoding as { encoding?: unknown }).encoding
            : encoding,
          BufferImpl,
        );
      },
      copy() {
        const copy = createHash(algorithm);
        for (const chunk of chunks) copy.update(chunk);
        return copy;
      },
    };
    return api;
  };

  const createHmac = (algorithm: string, key: unknown) => {
    const name = String(algorithm).toLowerCase();
    const hash = HMAC_HASHERS[name];
    if (hash === undefined) {
      throw Object.assign(new Error(`crypto: unsupported HMAC algorithm ${algorithm}`), {
        code: "ERR_CRYPTO_HASH_UNKNOWN",
      });
    }
    const keyBytes = toBytes(key);
    const chunks: Bytes[] = [];
    const api = {
      update(data: unknown, encoding?: unknown) {
        chunks.push(toBytes(data, encoding));
        return api;
      },
      digest(encoding?: unknown) {
        // noble 的 hmac 是"哈希工厂 + key + 消息"的形态，这里用统一的 HMAC 定义。
        const out = hmac(
          hash as never,
          keyBytes,
          chunks.length === 0 ? new Uint8Array(0) : concat(chunks),
        );
        chunks.length = 0;
        return formatOutput(
          out,
          typeof encoding === "object" && encoding !== null
            ? (encoding as { encoding?: unknown }).encoding
            : encoding,
          BufferImpl,
        );
      },
    };
    return api;
  };

  const randomBytes = (
    size: number,
    callback?: (error: Error | null, buffer?: unknown) => void,
  ): unknown => {
    const bytes = new Uint8Array(size);
    webcrypto.getRandomValues(bytes);
    const out = BufferImpl !== undefined ? BufferImpl.from(bytes as never) : bytes;
    if (typeof callback === "function") {
      queueMicrotask(() => callback(null, out));
      return undefined;
    }
    return out;
  };

  return {
    createHash,
    createHmac,
    randomBytes,
    randomFillSync: (buffer: Uint8Array) => {
      webcrypto.getRandomValues(buffer as never);
      return buffer;
    },
    randomUUID: () => webcrypto.randomUUID(),
    getRandomValues: (buffer: Uint8Array) => webcrypto.getRandomValues(buffer as never),
    timingSafeEqual: (left: Uint8Array, right: Uint8Array) => {
      if (left.length !== right.length) {
        throw Object.assign(new RangeError("crypto.timingSafeEqual: buffer lengths must match"), {
          code: "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH",
        });
      }
      let diff = 0;
      for (let index = 0; index < left.length; index += 1) diff |= left[index] ^ right[index];
      return diff === 0;
    },
    getHashes: () => Object.keys(HASHERS),
    webcrypto,
    createPrivateKey: () => unavailable("createPrivateKey"),
    createPublicKey: () => unavailable("createPublicKey"),
    sign: () => unavailable("sign"),
    verify: () => unavailable("verify"),
    randomInt: (min: number, max?: number) => {
      const low = max === undefined ? 0 : min;
      const high = max === undefined ? min : max;
      const range = high - low;
      if (range <= 0)
        throw Object.assign(new RangeError("crypto.randomInt: invalid range"), {
          code: "ERR_OUT_OF_RANGE",
        });
      const bytes = new Uint32Array(1);
      webcrypto.getRandomValues(bytes);
      return low + (bytes[0] % range);
    },
  };
}
