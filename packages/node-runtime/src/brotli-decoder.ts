/**
 * brotli.js 的解码入口（`brotli/dec/decode.js`，只解压，不拉 Emscripten 编码器）。
 * 该包没有子路径类型声明，Bundler 解析也不认 ambient module，所以用这层单点封装 +
 * `@ts-ignore` 把无类型导入关在一个文件里，zlib-shim 不直接碰它。
 */
// @ts-ignore brotli 1.3.3 不提供子路径 .d.ts
import { BrotliDecompressBuffer } from "brotli/dec/decode.js";

export { BrotliDecompressBuffer };
