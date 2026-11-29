/**
 * zstd 支持：`src/zstd-codec.ts`（帧编解码 + XXH64）与 `src/zlib-shim.ts` 的 `node:zlib` 接线。
 * 覆盖 DSH 会话持久化会用到的形态：`zstdCompress(..., { params: { [ZSTD_c_checksumFlag]: 1 } })`、
 * `zstdDecompressSync(单帧)`、`zstdDecompress(残缺帧, { finishFlush: ZSTD_e_flush })`、多帧拼接；
 * 宿主 Node 原生 zstd 可用时再做互操作校验，不可用时这两条 skip。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import * as hostZlib from "node:zlib";
import { createNodeRuntime } from "../src/index.ts";
import { decodeZstdFrame, encodeZstdFrame, xxh64, xxh64Low32 } from "../src/zstd-codec.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bundleBytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));
const runtime = createNodeRuntime({
  parts: { index, bytes: bundleBytes },
  process: { version: index.version, platform: process.platform },
});

const zlib = runtime.require("node:zlib");
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const hasNativeZstd = typeof hostZlib.zstdCompressSync === "function";

/** 校验两个字节序列完全相等（Uint8Array/Buffer 均可）。 */
const assertBytesEqual = (actual, expected, message) => {
  assert.equal(
    actual.length,
    expected.length,
    `${message ?? "字节长度"}：${actual.length} != ${expected.length}`,
  );
  assert.ok(Buffer.from(actual).equals(Buffer.from(expected)), message ?? "字节内容不一致");
};

/** 确定性数据：不是常量块（避免全部命中 RLE），也不是简单周期（避免看起来像压缩）。 */
const variedBytes = (length) => {
  const bytes = new Uint8Array(length);
  let state = 0x9e3779b9;
  for (let offset = 0; offset < length; offset += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[offset] = state >>> 24;
  }
  return bytes;
};

const checksumOptions = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };

/**
 * DSH `scanZstdFrames` 的等价实现（见 dsh-session-persistence-jsonl/src/zstd.ts）。
 * 只做结构扫描，不依赖本运行时的解码：证明我们写出的帧对它是合法的。
 */
const scanZstdFrames = (buffer) => {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    assert.equal(buffer.readUInt32LE(offset), 0xfd2fb528, `magic at ${offset}`);
    offset += 4;
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    assert.equal(descriptor & 0x18, 0, "reserved frame-header bit");
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryBytes = (descriptor & 0x03) === 3 ? 4 : descriptor & 0x03;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    for (;;) {
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      assert.notEqual(blockType, 0x03, "reserved block type");
      offset += blockType === 0x01 ? 1 : blockSize;
      if (lastBlock) break;
    }
    if (checksum) offset += 4;
    frames.push({ start, end: offset });
  }
  return { frames };
};

/*
 * XXH64 已知向量（参考实现的公开测试向量；长串覆盖 4×8 字节 lane 路径）
 */

test("xxh64 已知向量", () => {
  const vectors = [
    ["", 0xef46db3751d8e999n],
    ["a", 0xd24ec4f1a98c6e5bn],
    ["abc", 0x44bc2cf5ad770999n],
    ["abcdefghijklmnopqrstuvwxyz0123456789", 0x64f23ecf1609b766n],
    ["The quick brown fox jumps over the lazy dog", 0x0b242d361fda71bcn],
  ];
  for (const [text, expected] of vectors) {
    assert.equal(xxh64(encoder.encode(text)), expected, `xxh64(${JSON.stringify(text)})`);
  }
  // zstd 帧尾用的是低 32 位：XXH64("abc") 的低位正好是真实 zstd 帧里的 99 09 77 ad。
  assert.equal(xxh64Low32(encoder.encode("abc")), 0xad770999);
  // seed 参数是标准 XXH64 语义（zstd 固定 0，这里只验证 seed 会参与计算）。
  assert.notEqual(xxh64(encoder.encode("abc"), 1n), xxh64(encoder.encode("abc"), 0n));
});

/*
 * 纯 codec：编码/解码
 */

test("空输入往返：合法空帧（last Raw block size 0）", () => {
  const frame = encodeZstdFrame(new Uint8Array(0), { checksum: true });
  // 与真实 zstd 对空输入的帧一致：magic + 描述符(0x24) + FCS(0) + 空 raw block + checksum。
  assert.equal(Buffer.from(frame).toString("hex"), "28b52ffd240001000099e9d851");
  assertBytesEqual(decodeZstdFrame(frame), new Uint8Array(0));
});

test("小数据往返（带/不带 checksum）", () => {
  const text = "hello zstd 你好，会话持久化";
  for (const checksum of [false, true]) {
    const frame = encodeZstdFrame(encoder.encode(text), { checksum });
    assert.equal(decoder.decode(decodeZstdFrame(frame)), text);
  }
});

test("RLE block：整块同字节时流里只存 1 字节", () => {
  const uniform = new Uint8Array(200_000).fill(0x41);
  const frame = encodeZstdFrame(uniform, { checksum: true });
  // 200000 = 131072(RLE) + 68928(RLE)：头部 9 字节 + 2×(3+1) + checksum 4 = 21 字节。
  assert.ok(frame.length < 32, `uniform 帧应远小于输入，实际 ${frame.length}`);
  const firstBlockHeader = frame[9] | (frame[10] << 8) | (frame[11] << 16);
  assert.equal((firstBlockHeader >>> 1) & 0x03, 1, "第一个 block 应为 RLE");
  assert.equal(firstBlockHeader >>> 3, 131_072, "RLE Block_Size 是解压后长度");
  assertBytesEqual(decodeZstdFrame(frame), uniform);
});

test(">128 KiB 多块往返：Raw block 每块 ≤ 128 KiB", () => {
  const input = variedBytes(300_000);
  const frame = encodeZstdFrame(input, { checksum: true });
  // 结构：header 13 字节（4 magic + 1 desc + 4 FCS + checksum 不算在头里），3 个 block。
  const blockSizes = [];
  let offset = 9; // magic(4) + descriptor(1) + FCS(4)
  for (;;) {
    const header = frame[offset] | (frame[offset + 1] << 8) | (frame[offset + 2] << 16);
    offset += 3;
    const size = header >>> 3;
    blockSizes.push({ type: (header >>> 1) & 0x03, size });
    offset += size;
    if ((header & 1) !== 0) break;
  }
  assert.equal(blockSizes.length, 3, "300000 字节应切成 3 块");
  assert.deepEqual(
    blockSizes.map((block) => block.size),
    [131_072, 131_072, 37_856],
  );
  assert.ok(blockSizes.every((block) => block.size <= 128 * 1024));
  assertBytesEqual(decodeZstdFrame(frame), input);
});

test("截断帧：默认模式抛错；flush 模式返回已解出的明文前缀", () => {
  const input = variedBytes(200_000); // 两块：131072 + 68928
  const frame = encodeZstdFrame(input, { checksum: true });

  // 截在第二个 block 的 payload 中间：第一块已完整，第二块不完整。
  const cut = 9 + 3 + 131_072 + 3 + 100;
  const truncated = frame.subarray(0, cut);
  assert.throws(
    () => decodeZstdFrame(truncated),
    (error) => error.code === "ZSTD_error_srcSize_wrong",
    "默认（end）语义应拒绝残缺帧",
  );
  const recovered = decodeZstdFrame(truncated, { allowIncompleteFrame: true });
  assert.equal(recovered.length, 131_072, "flush 语义只返回已完整解出的块");
  assertBytesEqual(recovered, input.subarray(0, 131_072));

  // 截在 checksum 中间：块都完整，flush 应返回全部明文（checksum 不校验）。
  const missingChecksum = frame.subarray(0, frame.length - 2);
  assert.throws(
    () => decodeZstdFrame(missingChecksum),
    (error) => error.code === "ZSTD_error_srcSize_wrong",
  );
  assertBytesEqual(decodeZstdFrame(missingChecksum, { allowIncompleteFrame: true }), input);

  // 只给到帧头：flush 返回空（没有完整块可恢复）。
  assert.equal(decodeZstdFrame(frame.subarray(0, 6), { allowIncompleteFrame: true }).length, 0);
});

test("checksum 校验：帧尾被改即报 checksum 错误", () => {
  const frame = encodeZstdFrame(encoder.encode("checksum-protected"), { checksum: true });
  const corrupted = Uint8Array.from(frame);
  corrupted[corrupted.length - 1] ^= 0xff;
  assert.throws(
    () => decodeZstdFrame(corrupted),
    (error) => error.code === "ZSTD_error_checksum_wrong" && /checksum/u.test(error.message),
  );
  // contentSize 与 checksum 都不对时也应在解码阶段被发现（这里只改字节，不重算 checksum）。
  const plaintextCorrupted = Uint8Array.from(frame);
  plaintextCorrupted[frame.length - 6] ^= 0x01;
  assert.throws(
    () => decodeZstdFrame(plaintextCorrupted),
    (error) => error.code === "ZSTD_error_checksum_wrong",
  );
});

test("contentSize 与输入不符时报帧损坏", () => {
  const frame = Uint8Array.from(encodeZstdFrame(encoder.encode("abc")));
  assert.equal(frame[5], 3, "单字节 FCS 里存的就是明文长度");
  frame[5] = 4;
  assert.throws(
    () => decodeZstdFrame(frame),
    (error) => error.code === "ZSTD_error_corruption_detected",
  );
});

test("真实 zstd 压缩块（blockType=2）给出明确错误，不返回乱码", () => {
  const frame = new Uint8Array(4 + 1 + 1 + 3 + 5);
  frame.set([0x28, 0xb5, 0x2f, 0xfd], 0); // magic
  frame[4] = 0x20; // singleSegment=1，无 checksum，FCS flag=0
  frame[5] = 3; // contentSize = 3
  const blockHeader = 1 | (2 << 1) | (5 << 3); // last=1, type=2(Compressed), size=5
  frame[6] = blockHeader & 0xff;
  frame[7] = (blockHeader >>> 8) & 0xff;
  frame[8] = (blockHeader >>> 16) & 0xff;
  assert.throws(
    () => decodeZstdFrame(frame),
    (error) =>
      error.code === "ZSTD_error_frameParameter_unsupported" &&
      /compressed block .* not supported/u.test(error.message),
  );
});

test("坏 magic / 保留 block type / 帧尾之后的多余字节", () => {
  const frame = encodeZstdFrame(encoder.encode("abc"));
  const badMagic = Uint8Array.from(frame);
  badMagic[0] = 0;
  assert.throws(
    () => decodeZstdFrame(badMagic),
    (error) => error.code === "ZSTD_error_prefix_unknown",
  );

  const reservedBlock = new Uint8Array(4 + 1 + 1 + 3);
  reservedBlock.set([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0], 0);
  reservedBlock[6] = (1 | (3 << 1)) & 0xff; // last=1, type=3(reserved)
  assert.throws(
    () => decodeZstdFrame(reservedBlock),
    (error) => error.code === "ZSTD_error_corruption_detected",
  );

  // one-shot 只解第一帧（与真实 Node 一致）：帧尾之后的多余字节忽略。
  const withTrailing = new Uint8Array(frame.length + 3);
  withTrailing.set(frame, 0);
  withTrailing.set([1, 2, 3], frame.length);
  assert.equal(
    decoder.decode(decodeZstdFrame(withTrailing, { allowIncompleteFrame: true })),
    "abc",
  );
  assert.equal(decoder.decode(decodeZstdFrame(withTrailing)), "abc");
});

test("DSH 容器形态：拼接帧可被结构扫描 + 逐帧解码", () => {
  const header = Buffer.from(`${JSON.stringify({ v: 1, id: "session-1" })}\n`);
  const body = Buffer.from(
    `${JSON.stringify({ event: "turn/start", payload: variedBytes(1000) })}\n`,
  );
  const frames = [
    zlib.zstdCompressSync(header, checksumOptions),
    zlib.zstdCompressSync(body, checksumOptions),
    zlib.zstdCompressSync(new Uint8Array(0), checksumOptions), // 空帧也允许出现在容器里
  ];
  const container = Buffer.concat(frames.map((frame) => Buffer.from(frame)));

  const { frames: ranges, tornStart } = scanZstdFrames(container);
  assert.equal(tornStart, undefined);
  assert.equal(ranges.length, 3);
  assert.deepEqual(ranges[0], { start: 0, end: frames[0].length });
  const decoded = ranges.map(({ start, end }) =>
    zlib.zstdDecompressSync(container.subarray(start, end)),
  );
  assertBytesEqual(decoded[0], header);
  assertBytesEqual(decoded[1], body);
  assert.equal(decoded[2].length, 0);
});

/*
 * `node:zlib` 假面接线：常量、同步、回调、promisify、流形态
 */

test("constants：zstd 数值与 Node 24 一致", () => {
  assert.equal(zlib.constants.ZSTD_c_checksumFlag, 201);
  assert.equal(zlib.constants.ZSTD_e_flush, 1);
  assert.equal(zlib.constants.ZSTD_e_end, 2);
  assert.equal(zlib.constants.ZSTD_e_continue, 0);
  assert.equal(zlib.constants.ZSTD_c_compressionLevel, 100);
});

test("zlib 同步 API：带 checksum 往返 + 返回 Buffer", () => {
  const { Buffer: RuntimeBuffer } = runtime.require("node:buffer");
  const text = "zlib shim zstd roundtrip";
  const compressed = zlib.zstdCompressSync(encoder.encode(text), checksumOptions);
  // DSH 会直接对压缩/解码结果调 Buffer 方法（subarray/toString），必须是运行时里的真 Buffer。
  assert.ok(RuntimeBuffer.isBuffer(compressed), "压缩结果应是 Buffer");
  assert.equal(decoder.decode(zlib.zstdDecompressSync(compressed)), text);
  assert.ok(RuntimeBuffer.isBuffer(zlib.zstdDecompressSync(compressed)), "解码结果应是 Buffer");
  // 解码时显式传 ZSTD_e_flush 对完整帧同样是完整明文。
  assert.equal(
    decoder.decode(
      zlib.zstdDecompressSync(compressed, { finishFlush: zlib.constants.ZSTD_e_flush }),
    ),
    text,
  );
});

test("zlib 回调形态：zstdCompress(input, [options], callback)", async () => {
  const callbackCompress = (input, options) =>
    new Promise((resolve, reject) => {
      const onDone = (error, result) => (error ? reject(error) : resolve(result));
      if (options === undefined) zlib.zstdCompress(input, onDone);
      else zlib.zstdCompress(input, options, onDone);
    });
  const plain = encoder.encode("callback form");
  const compressed = await callbackCompress(plain, checksumOptions);
  const decodedAsync = await new Promise((resolve, reject) => {
    zlib.zstdDecompress(compressed, (error, result) => (error ? reject(error) : resolve(result)));
  });
  assert.equal(decoder.decode(decodedAsync), "callback form");
  // 传了 options 但漏了 callback 时要立刻抛（Node 语义），而不是把 options 当回调吞掉。
  assert.throws(
    () => zlib.zstdCompress(plain, checksumOptions),
    (error) => error.code === "ERR_INVALID_ARG_TYPE",
  );
  // 解码错误通过 callback 交付，而不是同步抛出（fzstd 的错误码是数字 0=InvalidData）。
  const decodeError = await new Promise((resolve) => {
    zlib.zstdDecompress(encoder.encode("not a frame"), (error) => resolve(error));
  });
  assert.equal(decodeError.code, 0);
  assert.match(String(decodeError.message), /invalid zstd data/iu);
});

test("zlib promisify 形态：DSH 的 zstdCompressAsync / zstdDecompressAsync / 残缺帧前缀恢复", async () => {
  const { promisify } = runtime.require("node:util");
  const compressAsync = promisify(zlib.zstdCompress);
  const decompressAsync = promisify(zlib.zstdDecompress);

  const plain = variedBytes(256 * 1024);
  const frame = await compressAsync(plain, checksumOptions);
  assertBytesEqual(await decompressAsync(frame), plain);

  // 模拟被强杀的会话尾帧：截掉 500 字节后，ZSTD_e_flush 应返回完整块前缀。
  const torn = frame.subarray(0, frame.length - 500);
  const recovered = await decompressAsync(torn, { finishFlush: zlib.constants.ZSTD_e_flush });
  assert.ok(recovered.length > 0 && recovered.length < plain.length);
  assertBytesEqual(recovered, plain.subarray(0, recovered.length));
  await assert.rejects(decompressAsync(torn), (error) => {
    // fzstd 用数字 code（ZstdErrorCode），不是手写实现的自定义 code 字符串。
    return (
      error.code === 5 ||
      /UnexpectedEOF|unexpected EOF|srcSize|truncated/iu.test(String(error.message))
    );
  });
});

test("createZstdDecompress 满足 DSH 私有解码器的探测/回退形状", async () => {
  // 探测用的流：DSH 的 NodePrivateZstdFrameDecoder 读 `_handle` 失败后必须能调 close() 退回
  // 公共 one-shot 解码器，所以 close 必须存在。
  const probeStream = zlib.createZstdDecompress({ chunkSize: 1024 * 1024 });
  assert.equal(probeStream._handle, undefined);
  assert.equal(typeof probeStream.on, "function");
  assert.equal(typeof probeStream.close, "function");
  probeStream.close();

  // 真实使用时诚实报错（不静默只解第一帧，拼帧容器那样会丢数据）。
  const usedStream = zlib.createZstdDecompress({ chunkSize: 1024 * 1024 });
  const streamError = await new Promise((resolve) => {
    usedStream.on("error", resolve);
    usedStream.write(encoder.encode("x"));
  });
  assert.equal(streamError.code, "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
});

test("createZstdCompress 流：攒齐后输出一个可解帧", async () => {
  const stream = zlib.createZstdCompress(checksumOptions);
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  const done = new Promise((resolve) => stream.on("end", resolve));
  stream.write(encoder.encode("stream-"));
  stream.write(encoder.encode("zstd"));
  stream.end();
  await done;
  const merged = Buffer.concat(chunks);
  assert.equal(decoder.decode(zlib.zstdDecompressSync(merged)), "stream-zstd");
});

test("brotli 与 zstd 共存：zlib 模块同时暴露两个原生解码", async () => {
  const payload = "brotli-and-zstd ".repeat(32);
  const { brotliCompressSync: hostBrotliCompress } = await import("node:zlib");
  assert.equal(
    decoder.decode(zlib.brotliDecompressSync(hostBrotliCompress(encoder.encode(payload)))),
    payload,
  );
  const zstd = zlib.zstdCompressSync(payload);
  assert.equal(decoder.decode(zlib.zstdDecompressSync(zstd)), payload);
});

/*
 * 互操作：宿主 Node 的 libzstd 作为"真实实现"参照（不可用则 skip）
 */

test(
  "真实 libzstd 能读我们写的帧（Raw + RLE + checksum）",
  { skip: !hasNativeZstd && "宿主 Node 没有原生 zstd" },
  () => {
    const cases = [
      new Uint8Array(0),
      encoder.encode("interop"),
      variedBytes(300_000),
      new Uint8Array(200_000).fill(0x5a), // RLE 路径
    ];
    for (const input of cases) {
      const frame = encodeZstdFrame(input, { checksum: true });
      assertBytesEqual(
        hostZlib.zstdDecompressSync(Buffer.from(frame)),
        input,
        "真实 libzstd 解码我们的帧",
      );
    }
    // 反过来：真实 zstd 对短输入也会写 Raw block，我们的解码器应能读。
    const nativeFrame = hostZlib.zstdCompressSync(Buffer.from("native abc"), {
      params: { [hostZlib.constants.ZSTD_c_checksumFlag]: 1 },
    });
    assert.equal(decoder.decode(decodeZstdFrame(Buffer.from(nativeFrame))), "native abc");
  },
);
