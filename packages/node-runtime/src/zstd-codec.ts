/**
 * Zstandard 帧的纯 JS 编解码（"store" 路径：Raw / RLE block）：写侧每帧独立可解、可选 content
 * checksum，读侧一次解一帧并能对残缺尾帧做前缀恢复；真实压缩器写的 Compressed block 明确报
 * 不支持，绝不返回半截/乱码数据。content checksum 是 XXH64(明文, seed=0) 的低 32 位、小端写
 * 4 字节，不是 CRC32。本文件不依赖 `node:zlib` 假面，单独可测。
 */
import { concatBytes as mergeBytes } from "./bytes.ts";

/** Zstandard 帧魔数 `0xFD2FB528`；小端写进流后是 `28 B5 2F FD`。 */
export const ZSTD_MAGIC = 0xfd2fb528;

/** 单个 block 的明文上限（zstd 规范：Block_Maximum_Size = min(Window_Size, 128 KiB)）。 */
const MAX_BLOCK_SIZE = 128 * 1024;

/**
 * 解码结果的硬上限。真实帧由多块拼成，理论上限很大；RLE 块更危险（1 字节 → 128 KiB）。
 * 会话持久化的单帧是事件批次（几 MB 量级），256 MiB 足够宽松，同时挡住内存炸弹。
 */
const MAX_DECODED_BYTES = 256 * 1024 * 1024;

const BLOCK_TYPE_RAW = 0;
const BLOCK_TYPE_RLE = 1;
const BLOCK_TYPE_COMPRESSED = 2;
const BLOCK_TYPE_RESERVED = 3;

/** 帧头描述符里的位；命名对应 RFC 8878 的 Frame_Header_Descriptor。 */
const FRAME_CONTENT_SIZE_FLAG_SHIFT = 6;
const SINGLE_SEGMENT_FLAG = 0x20;
const CONTENT_CHECKSUM_FLAG = 0x04;
const RESERVED_BITS_MASK = 0x18; // bit3 reserved + bit4 unused，两者都必须为 0
const DICTIONARY_ID_FLAG_MASK = 0x03;

/** 与 Node 的 zstd 错误码对齐：`ZSTD_error_*` 的 errno 数值来自 libzstd。 */
const ZSTD_ERROR_CORRUPTION = { code: "ZSTD_error_corruption_detected", errno: 20 } as const;
const ZSTD_ERROR_CHECKSUM = { code: "ZSTD_error_checksum_wrong", errno: 22 } as const;
const ZSTD_ERROR_PREFIX_UNKNOWN = { code: "ZSTD_error_prefix_unknown", errno: 10 } as const;
const ZSTD_ERROR_FRAME_PARAMETER = {
  code: "ZSTD_error_frameParameter_unsupported",
  errno: 14,
} as const;
const ZSTD_ERROR_DST_TOO_SMALL = { code: "ZSTD_error_dstSize_tooSmall", errno: 70 } as const;
const ZSTD_ERROR_SRC_SIZE = { code: "ZSTD_error_srcSize_wrong", errno: 72 } as const;

interface ZstdErrorShape {
  readonly code: string;
  readonly errno: number;
}

const zstdError = (message: string, shape: ZstdErrorShape): Error =>
  Object.assign(new Error(`zstd: ${message}`), { code: shape.code, errno: shape.errno });

// XXH64：Zstandard content checksum 的算法。用 BigInt 实现（会话帧很小，可读性优先）。
// 常量与轮函数来自 xxHash 参考实现；`xxh64Low32` 才是 zstd 帧尾实际写的东西。

const XXH_PRIME64_1 = 11400714785074694791n;
const XXH_PRIME64_2 = 14029467366897019727n;
const XXH_PRIME64_3 = 1609587929392839161n;
const XXH_PRIME64_4 = 9650029242287828579n;
const XXH_PRIME64_5 = 2870177450012600261n;
const MASK64 = 0xffffffffffffffffn;

const rotl64 = (value: bigint, bits: bigint): bigint =>
  ((value << bits) | (value >> (64n - bits))) & MASK64;

const xxh64Round = (accumulator: bigint, lane: bigint): bigint => {
  let next = (accumulator + lane * XXH_PRIME64_2) & MASK64;
  next = rotl64(next, 31n);
  return (next * XXH_PRIME64_1) & MASK64;
};

const xxh64MergeRound = (accumulator: bigint, lane: bigint): bigint => {
  const merged = (accumulator ^ xxh64Round(0n, lane)) & MASK64;
  return (merged * XXH_PRIME64_1 + XXH_PRIME64_4) & MASK64;
};

const readUint64LE = (bytes: Uint8Array, offset: number): bigint => {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + index] as number);
  }
  return value;
};

const readUint32LE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] as number) |
    ((bytes[offset + 1] as number) << 8) |
    ((bytes[offset + 2] as number) << 16) |
    ((bytes[offset + 3] as number) << 24)) >>>
  0;

/**
 * XXH64 摘要（zstd content checksum 用 seed 0）。
 */
export function xxh64(bytes: Uint8Array, seed = 0n): bigint {
  const length = bytes.length;
  let offset = 0;
  let hash: bigint;

  if (length >= 32) {
    // 四条 8 字节 lane 并行滚动；这是 xxHash 的标准结构，不能改成顺序累加。
    let lane1 = (seed + XXH_PRIME64_1 + XXH_PRIME64_2) & MASK64;
    let lane2 = (seed + XXH_PRIME64_2) & MASK64;
    let lane3 = seed & MASK64;
    let lane4 = (seed - XXH_PRIME64_1) & MASK64;
    const laneLimit = length - 32;
    while (offset <= laneLimit) {
      lane1 = xxh64Round(lane1, readUint64LE(bytes, offset));
      offset += 8;
      lane2 = xxh64Round(lane2, readUint64LE(bytes, offset));
      offset += 8;
      lane3 = xxh64Round(lane3, readUint64LE(bytes, offset));
      offset += 8;
      lane4 = xxh64Round(lane4, readUint64LE(bytes, offset));
      offset += 8;
    }
    hash =
      (rotl64(lane1, 1n) + rotl64(lane2, 7n) + rotl64(lane3, 12n) + rotl64(lane4, 18n)) & MASK64;
    hash = xxh64MergeRound(hash, lane1);
    hash = xxh64MergeRound(hash, lane2);
    hash = xxh64MergeRound(hash, lane3);
    hash = xxh64MergeRound(hash, lane4);
  } else {
    hash = (seed + XXH_PRIME64_5) & MASK64;
  }

  hash = (hash + BigInt(length)) & MASK64;

  // 尾巴：先 8 字节、再 4 字节、最后逐字节（与参考实现的顺序一致）。
  while (offset + 8 <= length) {
    hash ^= xxh64Round(0n, readUint64LE(bytes, offset));
    hash = (rotl64(hash, 27n) * XXH_PRIME64_1 + XXH_PRIME64_4) & MASK64;
    offset += 8;
  }
  if (offset + 4 <= length) {
    hash ^= (BigInt(readUint32LE(bytes, offset)) * XXH_PRIME64_1) & MASK64;
    hash = (rotl64(hash, 23n) * XXH_PRIME64_2 + XXH_PRIME64_3) & MASK64;
    offset += 4;
  }
  while (offset < length) {
    hash ^= (BigInt(bytes[offset] as number) * XXH_PRIME64_5) & MASK64;
    hash = (rotl64(hash, 11n) * XXH_PRIME64_1) & MASK64;
    offset += 1;
  }

  // 雪崩：保证高位也参与，输出即最终摘要。
  hash ^= hash >> 33n;
  hash = (hash * XXH_PRIME64_2) & MASK64;
  hash ^= hash >> 29n;
  hash = (hash * XXH_PRIME64_3) & MASK64;
  hash ^= hash >> 32n;
  return hash;
}

/** zstd 帧尾的 checksum：XXH64 的低 32 位。 */
export function xxh64Low32(bytes: Uint8Array): number {
  return Number(xxh64(bytes) & 0xffffffffn) >>> 0;
}

// 编码

/** 编码选项。 */
export interface ZstdFrameEncodeOptions {
  /** 是否在帧尾附 4 字节 content checksum（DSH 的会话帧固定要 true）。 */
  readonly checksum?: boolean;
}

const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => mergeBytes(parts);

const writeUint32LE = (target: Uint8Array, offset: number, value: number): void => {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
};

/** Frame_Content_Size_flag：0 → 1 字节(<256)、1 → 2 字节(256~65791)、2 → 4 字节、3 → 8 字节。 */
const contentSizeFlag = (size: number): number => {
  if (size < 256) return 0;
  if (size < 65_792) return 1; // 缓冲上界是 255 + 65536
  if (size <= 0xffff_ffff) return 2;
  return 3;
};

/**
 * 组装 frame header。我们固定 Single_Segment_flag=1：既省掉 Window_Descriptor 字节，也把
 * content size 写进头里（DSH 的 scanZstdFrames 只做结构扫描，两种形态都认）。空输入的
 * content size 是 0，仍用 1 字节字段表示。
 */
const encodeFrameHeader = (size: number, checksum: boolean): Uint8Array => {
  const flag = contentSizeFlag(size);
  const contentSizeBytes = flag === 0 ? 1 : flag === 1 ? 2 : flag === 2 ? 4 : 8;
  const header = new Uint8Array(4 + 1 + contentSizeBytes);
  writeUint32LE(header, 0, ZSTD_MAGIC);
  let offset = 4;
  header[offset] =
    (flag << FRAME_CONTENT_SIZE_FLAG_SHIFT) |
    SINGLE_SEGMENT_FLAG |
    (checksum ? CONTENT_CHECKSUM_FLAG : 0);
  offset += 1;
  switch (flag) {
    case 0:
      header[offset] = size;
      break;
    case 1: {
      // 2 字节字段存的是 size-256。
      const stored = size - 256;
      header[offset] = stored & 0xff;
      header[offset + 1] = (stored >>> 8) & 0xff;
      break;
    }
    case 2:
      writeUint32LE(header, offset, size);
      break;
    default: {
      let remaining = BigInt(size);
      for (let index = 0; index < 8; index += 1) {
        header[offset + index] = Number(remaining & 0xffn);
        remaining >>= 8n;
      }
      break;
    }
  }
  return header;
};

/** Block_Header 是 3 字节小端：bit0=Last_Block、bit1-2=Block_Type、bit3..23=Block_Size。 */
const encodeBlockHeader = (last: boolean, type: number, size: number): Uint8Array => {
  const value = (last ? 1 : 0) | (type << 1) | (size << 3);
  return new Uint8Array([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff]);
};

const isUniform = (bytes: Uint8Array): boolean => {
  const first = bytes[0] as number;
  for (let index = 1; index < bytes.length; index += 1) {
    if (bytes[index] !== first) return false;
  }
  return true;
};

/**
 * 把明文编码成一个独立可解的 Zstandard 帧。
 *
 * 不压缩：Raw block 每块 ≤ 128 KiB；整块是同一个字节时用 RLE block（流里只存 1 字节）。
 * 可选 content checksum。输入为空时也写一个 size 0 的 last Raw block，帧才完整。
 */
export function encodeZstdFrame(
  input: Uint8Array,
  options: ZstdFrameEncodeOptions = {},
): Uint8Array {
  const checksum = options.checksum === true;
  const parts: Uint8Array[] = [encodeFrameHeader(input.length, checksum)];

  if (input.length === 0) {
    // 空明文也要有一个 last Raw block（size 0），帧才是完整的。真实 zstd 对空输入同样输出
    // `01 00 00` 这个 block header。
    parts.push(encodeBlockHeader(true, BLOCK_TYPE_RAW, 0));
  } else {
    let offset = 0;
    while (offset < input.length) {
      const size = Math.min(MAX_BLOCK_SIZE, input.length - offset);
      const chunk = input.subarray(offset, offset + size);
      const last = offset + size >= input.length;
      offset += size;
      if (isUniform(chunk)) {
        // RLE：payload 只有 1 字节，Block_Size 写解压后的长度（不能按它读输入）。
        parts.push(encodeBlockHeader(last, BLOCK_TYPE_RLE, size), chunk.subarray(0, 1));
      } else {
        parts.push(encodeBlockHeader(last, BLOCK_TYPE_RAW, size), chunk);
      }
    }
  }

  if (checksum) {
    const footer = new Uint8Array(4);
    writeUint32LE(footer, 0, xxh64Low32(input));
    parts.push(footer);
  }
  return concatBytes(parts);
}

// 解码

/** 解码选项。 */
export interface ZstdFrameDecodeOptions {
  /**
   * true 对应 Node 的 `finishFlush: constants.ZSTD_e_flush`：帧允许残缺，返回已经完整解出的
   * 明文前缀（DSH 恢复被强杀的会话尾帧就用这个）；false（默认）要求帧完整、size 与
   * checksum 都对得上。
   */
  readonly allowIncompleteFrame?: boolean;
}

/** 内部哨兵：输入在帧结束前用完。用 throw 是因为解析点多，但只在本文件内部流转。 */
const TRUNCATED_FRAME = Symbol("zstd truncated frame");

/** 读到一半的帧（抛出 TRUNCATED_FRAME）在 flush 语义下要能取回已解出的块。 */
const concatDecoded = (chunks: readonly Uint8Array[], produced: number): Uint8Array => {
  if (chunks.length === 1 && (chunks[0] as Uint8Array).length === produced)
    return chunks[0] as Uint8Array;
  const output = new Uint8Array(produced);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
};

const checkOutputBudget = (produced: number, blockSize: number, blockType: number): void => {
  if (produced + blockSize <= MAX_DECODED_BYTES) return;
  throw zstdError(
    `decoded output exceeds the ${MAX_DECODED_BYTES}-byte limit (${blockType === BLOCK_TYPE_RLE ? "RLE" : "Raw"} block declares ${blockSize} bytes); refusing to allocate more`,
    ZSTD_ERROR_DST_TOO_SMALL,
  );
};

/**
 * 解一个完整的帧，返回明文；`chunks` 用于 flush 语义下截断时取回前缀。
 * 帧尾之后的字节忽略（对齐 Node one-shot 的"一次一帧"契约）。
 */
const decodeOneFrame = (input: Uint8Array, chunks: Uint8Array[]): Uint8Array => {
  let offset = 0;
  let produced = 0;
  const need = (count: number): void => {
    if (input.length - offset < count) throw TRUNCATED_FRAME;
  };

  need(4);
  if (readUint32LE(input, offset) !== ZSTD_MAGIC) {
    throw zstdError(
      `not a Zstandard frame: magic 0x${readUint32LE(input, offset).toString(16)} does not match 0x${ZSTD_MAGIC.toString(16)}`,
      ZSTD_ERROR_PREFIX_UNKNOWN,
    );
  }
  offset += 4;

  need(1);
  const descriptor = input[offset] as number;
  offset += 1;
  if ((descriptor & RESERVED_BITS_MASK) !== 0) {
    throw zstdError(
      "frame header descriptor has reserved bits set (corrupt frame or not zstd)",
      ZSTD_ERROR_CORRUPTION,
    );
  }

  const contentSizeFlag = descriptor >>> FRAME_CONTENT_SIZE_FLAG_SHIFT;
  const singleSegment = (descriptor & SINGLE_SEGMENT_FLAG) !== 0;
  const hasChecksum = (descriptor & CONTENT_CHECKSUM_FLAG) !== 0;
  const dictionaryFlag = descriptor & DICTIONARY_ID_FLAG_MASK;

  // 非 single-segment 帧还有 Window_Descriptor；Raw/RLE 解压用不到窗口大小，跳过即可。
  if (!singleSegment) {
    need(1);
    offset += 1;
  }

  // Dictionary_ID 长度：0/1/2/4 字节（flag=3 表示 4 字节）。Raw/RLE block 不依赖字典内容。
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
  need(dictionaryBytes);
  offset += dictionaryBytes;

  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
  need(contentSizeBytes);
  let declaredContentSize: number | undefined;
  if (contentSizeBytes === 1) {
    declaredContentSize = input[offset] as number;
  } else if (contentSizeBytes === 2) {
    // 2 字节 FCS 存的是 size-256。
    declaredContentSize = ((input[offset] as number) | ((input[offset + 1] as number) << 8)) + 256;
  } else if (contentSizeBytes === 4) {
    declaredContentSize = readUint32LE(input, offset);
  } else if (contentSizeBytes === 8) {
    let value = 0n;
    for (let index = 7; index >= 0; index -= 1)
      value = (value << 8n) | BigInt(input[offset + index] as number);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw zstdError(
        "frame declares a content size beyond the JS safe integer range",
        ZSTD_ERROR_FRAME_PARAMETER,
      );
    }
    declaredContentSize = Number(value);
  }
  offset += contentSizeBytes;

  for (;;) {
    need(3);
    const blockHeader =
      (input[offset] as number) |
      ((input[offset + 1] as number) << 8) |
      ((input[offset + 2] as number) << 16);
    offset += 3;
    const lastBlock = (blockHeader & 1) !== 0;
    const blockType = (blockHeader >>> 1) & 0x03;
    const blockSize = blockHeader >>> 3;

    if (blockType === BLOCK_TYPE_RESERVED) {
      throw zstdError(
        "reserved block type (3) encountered; frame is corrupt",
        ZSTD_ERROR_CORRUPTION,
      );
    }
    if (blockType === BLOCK_TYPE_COMPRESSED) {
      // 真实 zstd 压缩器（包括 Node 原生实现）默认输出这种块；我们没有熵解码器，只能明确说
      // 不支持。会话帧全是本运行时写的 Raw/RLE，日常路径不会走到这里。
      throw zstdError(
        `zstd compressed block (blockType=2, blockSize=${blockSize}) is not supported: this runtime decodes only Raw/RLE store blocks, so frames written by a native compressor cannot be read`,
        ZSTD_ERROR_FRAME_PARAMETER,
      );
    }

    if (blockType === BLOCK_TYPE_RLE) {
      if (blockSize > MAX_BLOCK_SIZE) {
        throw zstdError(
          `RLE block declares ${blockSize} bytes, exceeding the ${MAX_BLOCK_SIZE}-byte block limit`,
          ZSTD_ERROR_CORRUPTION,
        );
      }
      need(1);
      const byte = input[offset] as number;
      offset += 1;
      checkOutputBudget(produced, blockSize, blockType);
      const expanded = new Uint8Array(blockSize);
      expanded.fill(byte);
      chunks.push(expanded);
      produced += blockSize;
    } else {
      if (blockSize > MAX_BLOCK_SIZE) {
        throw zstdError(
          `Raw block declares ${blockSize} bytes, exceeding the ${MAX_BLOCK_SIZE}-byte block limit`,
          ZSTD_ERROR_CORRUPTION,
        );
      }
      need(blockSize);
      checkOutputBudget(produced, blockSize, blockType);
      // 直接引用输入切片，最终统一 copy 一次。
      chunks.push(input.subarray(offset, offset + blockSize));
      offset += blockSize;
      produced += blockSize;
    }

    if (lastBlock) break;
  }

  if (declaredContentSize !== undefined && declaredContentSize !== produced) {
    throw zstdError(
      `frame declares ${declaredContentSize} content bytes but ${produced} were decoded`,
      ZSTD_ERROR_CORRUPTION,
    );
  }

  const plaintext = concatDecoded(chunks, produced);

  if (hasChecksum) {
    need(4);
    const expected = readUint32LE(input, offset);
    offset += 4;
    const actual = xxh64Low32(plaintext);
    if (actual !== expected) {
      throw zstdError(
        `content checksum mismatch (frame footer 0x${expected.toString(16)}, computed 0x${actual.toString(16)})`,
        ZSTD_ERROR_CHECKSUM,
      );
    }
  }

  return plaintext;
};

/**
 * 解一个 Zstandard 帧。
 *
 * 空输入返回空结果（与真实 Node 的 `zstdDecompress` 一致）。帧不完整时默认抛
 * `ZSTD_error_srcSize_wrong`；`allowIncompleteFrame: true` 则返回已解出的明文前缀（对应
 * `finishFlush: ZSTD_e_flush`）。帧尾之后的多余字节忽略。
 */
export function decodeZstdFrame(
  input: Uint8Array,
  options: ZstdFrameDecodeOptions = {},
): Uint8Array {
  const allowIncomplete = options.allowIncompleteFrame === true;
  if (input.length === 0) return new Uint8Array(0);

  const chunks: Uint8Array[] = [];
  try {
    return decodeOneFrame(input, chunks);
  } catch (error) {
    if (error !== TRUNCATED_FRAME) throw error;
    if (!allowIncomplete) {
      throw zstdError(
        "input truncated before the frame ended (a complete frame is required by default; use ZSTD_e_flush to recover a partial trailing frame)",
        ZSTD_ERROR_SRC_SIZE,
      );
    }
    // flush 语义：把已经完整解出的块拼起来交回去；残缺块被丢弃，checksum / contentSize 不校验。
    return concatDecoded(
      chunks,
      chunks.reduce((total, chunk) => total + chunk.length, 0),
    );
  }
}
