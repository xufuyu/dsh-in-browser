/**
 * 字节与编码的唯一工具层：视图提取、拼接、字符串 ↔ 字节（utf8/ascii/latin1/ucs2/hex/base64）、
 * 复制边界。所有 binding 假面（crypto/zlib/fs/net/process/string_decoder）都从这里取，
 * 不再各写一份 —— 过去 ascii 编码在三个复制品里有两种写法（`&0xff` vs `&0x7f`）。
 *
 * 约定：
 *  - `toBytes` 只做视图提取（零拷贝），并对非法输入抛 `ERR_INVALID_ARG_TYPE`；
 *  - `toBytesOrNull` 给流回调/热路径用：非法输入返回 `null`，不抛（Node 的 `write()` 语义）；
 *  - `encodeString`/`decodeBytes` 的编码语义对齐 Node 的 `StringBytes`：
 *    `ascii` 编码等价 latin1（取低 8 位），解码才抹最高位；hex 遇首个非法对即停；
 *    base64 忽略非法字符（`atob` 本身会抛，这里先清洗）；
 *  - `concatBytes` 返回新数组（transfer 前必须独立复制，见 AGENTS §4）。
 */

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");

export type Bytes = Uint8Array;

/** UTF-8 编码（复用同一个 `TextEncoder`）。 */
export function utf8Encode(value: string): Uint8Array {
  return utf8Encoder.encode(value);
}

/** UTF-8 解码；非法序列按 WHATWG 规则替换成 U+FFFD（与 Node 的 `toString('utf8')` 一致）。 */
export function utf8Decode(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

/** latin1 解码（字节精确，不走 `TextDecoder("latin1")` 的 windows-1252 映射）。 */
export function latin1Decode(bytes: Uint8Array): string {
  let out = "";
  // 分块拼接：`String.fromCharCode(...bytes)` 在 MB 级会撞参数上限。
  const chunk = 0x2000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    out += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return out;
}

/** `ascii` 解码：Node 的语义是 latin1 之后再抹掉最高位。 */
export function asciiDecode(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += String.fromCharCode(byte & 0x7f);
  return out;
}

/** utf16le/ucs2 解码（非 BMP 靠代理对自然成立）。 */
export function utf16leDecode(bytes: Uint8Array): string {
  const complete = bytes.length - (bytes.length % 2);
  let out = "";
  for (let index = 0; index + 1 < complete; index += 2) {
    out += String.fromCharCode(bytes[index]! | (bytes[index + 1]! << 8));
  }
  return out;
}

/** 独立的字节副本：跨线程 transfer / 长期持有前必须复制（池化 Buffer 的 subarray 别名）。 */
export function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

/**
 * 任意值 → 字节视图（零拷贝）。
 *
 * `undefined`/`null`/其他类型都按 `ERR_INVALID_ARG_TYPE` 抛错；需要"可选输入"的调用方
 * 自己先处理（例如 `process.exec` 的 `input`）。
 */
export function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  throw Object.assign(new TypeError("expects string / Buffer / ArrayBuffer / TypedArray"), {
    code: "ERR_INVALID_ARG_TYPE",
  });
}

/** 流回调/热路径版本：非法输入返回 `null`（不抛）。`ArrayBuffer` 与所有 view 都接受。 */
export function toBytesOrNull(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  return null;
}

/** 多块拼接（总是返回独立的新数组）。 */
export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const HEX_DIGITS = "0123456789abcdef";

/** 字节 → 小写 hex。 */
export function hexFromBytes(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += HEX_DIGITS[byte >> 4]! + HEX_DIGITS[byte & 0x0f]!;
  return out;
}

/**
 * hex → 字节，Node 的宽松语义：遇到第一个非法对就停（`Buffer.from('a-b','hex')` 是空）。
 * 奇数长度按 Node 截断（`Buffer.from('abc','hex')` 得 `<ab>`）。
 */
export function bytesFromHex(text: string): Uint8Array {
  const length = text.length >> 1;
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    const high = hexValue(text.charCodeAt(index * 2));
    const low = hexValue(text.charCodeAt(index * 2 + 1));
    if (high < 0 || low < 0) return out.subarray(0, index);
    out[index] = (high << 4) | low;
  }
  return out;
}

function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  return -1;
}

/**
 * base64/base64url 解码（宽松）：先清洗非字母表字符、补 padding，再 `atob`。
 *
 * Node 的 `Buffer.from(s, 'base64')` 会忽略非法字符并尽量凑整组；直接 `atob` 会抛
 * `InvalidCharacterError`，两者行为不同（`buf.write(s,'base64')` 用过这条路）。
 */
export function bytesFromBase64(text: string, urlSafe = false): Uint8Array {
  let cleaned = text.replace(/[^A-Za-z0-9+/=_-]/gu, "");
  if (urlSafe || cleaned.includes("-") || cleaned.includes("_")) {
    cleaned = cleaned.replaceAll("-", "+").replaceAll("_", "/");
  }
  const padding = cleaned.length % 4;
  if (padding === 1) return new Uint8Array(0);
  if (padding > 0) cleaned += "=".repeat(4 - padding);
  const atobFn = (globalThis as { atob?: (value: string) => string }).atob;
  if (typeof atobFn === "function") {
    const binary = atobFn(cleaned);
    const out = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
    return out;
  }
  // 引导早期（还没有全局 atob）退回 Node 的 Buffer；浏览器里不会走到。
  const BufferCtor = (
    globalThis as { Buffer?: { from(input: string, encoding: string): Uint8Array } }
  ).Buffer;
  if (BufferCtor === undefined)
    throw new Error("cannot decode base64: neither atob nor Buffer is available");
  return BufferCtor.from(cleaned, "base64");
}

/** 字节 → base64（urlSafe 时去 padding）；分块避免展开参数上限。 */
export function base64FromBytes(bytes: Uint8Array, urlSafe = false): string {
  let binary = "";
  const chunk = 0x2000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  const encoded = btoa(binary);
  return urlSafe ? encoded.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "") : encoded;
}

/** Node 的编码名归一（含别名）。未知编码返回 `undefined`。 */
export function normalizeEncoding(
  encoding: string | undefined,
): "utf8" | "ascii" | "latin1" | "ucs2" | "hex" | "base64" | "base64url" | undefined {
  switch (encoding) {
    case undefined:
    case "utf8":
    case "utf-8":
      return "utf8";
    case "ascii":
      return "ascii";
    case "latin1":
    case "binary":
      return "latin1";
    case "ucs2":
    case "ucs-2":
    case "utf16le":
    case "utf-16le":
      return "ucs2";
    case "hex":
      return "hex";
    case "base64":
      return "base64";
    case "base64url":
      return "base64url";
    default:
      return undefined;
  }
}

/**
 * 字符串 → 字节（Node `StringBytes` 语义）。
 *
 * 未知编码按 utf8 处理（Node 的 `Buffer.from` 会抛 ERR_UNKNOWN_ENCODING；调用方自己校验，
 * 这里只负责已有分支）。`ascii` 编码与 latin1 相同（取低 8 位）。
 */
export function encodeString(value: string, encoding?: string): Uint8Array {
  switch (normalizeEncoding(encoding)) {
    case "ascii":
    case "latin1": {
      const bytes = new Uint8Array(value.length);
      for (let index = 0; index < value.length; index += 1)
        bytes[index] = value.charCodeAt(index) & 0xff;
      return bytes;
    }
    case "ucs2": {
      const bytes = new Uint8Array(value.length * 2);
      for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        bytes[index * 2] = code & 0xff;
        bytes[index * 2 + 1] = code >> 8;
      }
      return bytes;
    }
    case "hex":
      return bytesFromHex(value);
    case "base64":
      return bytesFromBase64(value, false);
    case "base64url":
      return bytesFromBase64(value, true);
    case "utf8":
    default:
      return utf8Encode(value);
  }
}

/** 字节 → 字符串（Node `StringBytes` 语义；`ascii` 解码抹最高位）。 */
export function decodeBytes(bytes: Uint8Array, encoding?: string): string {
  switch (normalizeEncoding(encoding)) {
    case "ascii":
      return asciiDecode(bytes);
    case "latin1":
      return latin1Decode(bytes);
    case "ucs2":
      return utf16leDecode(bytes);
    case "hex":
      return hexFromBytes(bytes);
    case "base64":
      return base64FromBytes(bytes, false);
    case "base64url":
      return base64FromBytes(bytes, true);
    case "utf8":
    default:
      return utf8Decode(bytes);
  }
}
