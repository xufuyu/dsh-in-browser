/**
 * `internalBinding('buffer')` 的 indexOf* 原语（read/edit/覆盖写依赖）与 node:sea。
 * 同一组调用分别跑在本运行时与宿主 Node 的 `Buffer` 上逐条比对；绑定函数另直接断言精确签名。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createNodeRuntime } from "../src/index.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const libBytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

const runtime = createNodeRuntime({
  parts: { index, bytes: libBytes },
  process: { version: index.version, platform: "linux", cwd: () => "/" },
});
const ours = runtime.require("node:buffer").Buffer;
const HostBuffer = Buffer;

/** C++ `enum encoding` 的真实下标（src/node.h），indexOfString/indexOfBuffer 用它选编码。 */
const ENC = {
  ascii: 0,
  utf8: 1,
  base64: 2,
  utf16le: 3,
  latin1: 4,
  hex: 5,
  buffer: 6,
  base64url: 7,
};

const HAYSTACKS = [
  ["空", () => ""],
  ["abcabc", () => "abcabc"],
  ["aaa", () => "aaa"],
  ["aéb-latin1", () => ["a\u00e9b", "latin1"]],
  ["éé-utf8", () => ["\u00e9\u00e9", "utf8"]],
  ["abab-utf16le", () => ["abab", "utf16le"]],
  ["aabb-utf16le", () => ["aabb", "utf16le"]],
  ["hex", () => ["01020304", "hex"]],
  ["a\\0b", () => ["a\u0000b", "latin1"]],
];
const RAW_HAYSTACKS = [
  ["raw-utf16-odd", [0x00, 0x61, 0x00]],
  ["raw-abab", [0x61, 0x62, 0x61, 0x62]],
  ["raw-ff", [0xff, 0x61, 0xff]],
];

const STRING_NEEDLES = [
  ["", "utf8"],
  ["a", "utf8"],
  ["b", "utf8"],
  ["ab", "utf8"],
  ["bc", "utf8"],
  ["abc", "utf8"],
  ["\u00e9", "utf8"],
  ["", "latin1"],
  ["a", "latin1"],
  ["ab", "latin1"],
  ["\u00e9", "latin1"],
  ["\u00e9", "ascii"],
  ["b", "ascii"],
  ["", "utf16le"],
  ["a", "utf16le"],
  ["ab", "utf16le"],
  ["", "ucs2"],
  ["a", "ucs2"],
  ["", "hex"],
  ["62", "hex"],
  ["6869", "hex"],
  ["", "base64"],
  ["Yg==", "base64"],
  ["YWI=", "base64"],
  ["YWJj", "base64"],
  ["", "base64url"],
  ["YWJj", "base64url"],
  ["b", "binary"],
];
const NUMBER_NEEDLES = [0, 0x61, 0x62, 0x63, 0x162, 0x100, -1, Number.NaN];
const BUFFER_NEEDLES = [[], [0x61], [0x62], [0x62, 0x63], [0x61, 0x62], [0x00], [0xff]];

const OFFSETS = [
  undefined,
  -2147483649,
  -2147483648,
  -10,
  -7,
  -6,
  -3,
  -2,
  -1,
  -0.5,
  0,
  0.5,
  1,
  1.7,
  2,
  3,
  4,
  5,
  6,
  7,
  8,
  100,
  2147483647,
];
const ENDS = [undefined, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 100, 1.9, 2.9, 5.9];

/** 用同一组参数分别调用两个实现的 Buffer，返回两边结果的差异（空数组 = 完全一致）。 */
function diffAgainstHost() {
  const mismatches = [];
  const ret = (label, args) => {
    const hostResult = HostBuffer.prototype[method].apply(
      hostHaystack,
      args.map((value) => (typeof value === "function" ? value(HostBuffer) : value)),
    );
    let oursResult;
    try {
      oursResult = ours.prototype[method].apply(
        ourHaystack,
        args.map((value) => (typeof value === "function" ? value(ours) : value)),
      );
    } catch (error) {
      oursResult = `THROW ${error?.name}: ${error?.message}`;
    }
    if (!Object.is(hostResult, oursResult)) {
      mismatches.push(`${label} => host=${String(hostResult)} ours=${String(oursResult)}`);
    }
  };

  let method;
  let hostHaystack;
  let ourHaystack;
  const haystacks = [];
  for (const [label, factory] of HAYSTACKS) {
    haystacks.push([label, hostFactory(factory, HostBuffer), hostFactory(factory, ours)]);
  }
  for (const [label, bytes] of RAW_HAYSTACKS) {
    haystacks.push([label, HostBuffer.from(bytes), ours.from(bytes)]);
  }
  const needles = [];
  for (const value of NUMBER_NEEDLES) needles.push([`num(${String(value)})`, value, true]);
  for (const [text, encoding] of STRING_NEEDLES)
    needles.push([`str(${JSON.stringify(text)},${encoding})`, [text, encoding], false]);
  for (const bytes of BUFFER_NEEDLES) needles.push([`buf(${bytes.join(",")})`, [bytes], false]);

  for (const [hayLabel, hostBuffer, ourBuffer] of haystacks) {
    hostHaystack = hostBuffer;
    ourHaystack = ourBuffer;
    for (const methodName of ["indexOf", "lastIndexOf", "includes"]) {
      method = methodName;
      for (const [needleLabel, needleSpec, isNumber] of needles) {
        const argsFor = (B) => {
          let needle;
          let encoding;
          if (isNumber) needle = needleSpec;
          else if (needleSpec.length === 2) {
            needle = needleSpec[0];
            encoding = needleSpec[1];
          } else {
            needle = B.from(needleSpec[0]);
          }
          return [needle, undefined === encoding ? encoding : encoding];
        };
        for (const offset of OFFSETS) {
          for (const end of ENDS) {
            const label = `${method} ${hayLabel} ${needleLabel} off=${String(offset)} end=${String(end)}`;
            const hostArgs = argsFor(HostBuffer);
            const ourArgs = argsFor(ours);
            const call = (haystack, args, impl) => {
              const [needle, encoding] = args;
              const finalArgs =
                encoding === undefined ? [needle, offset, end] : [needle, offset, end, encoding];
              try {
                return impl.prototype[method].apply(haystack, finalArgs);
              } catch (error) {
                return `THROW ${error?.name}`;
              }
            };
            const hostResult = call(hostHaystack, hostArgs, HostBuffer);
            const ourResult = call(ourHaystack, ourArgs, ours);
            if (!Object.is(hostResult, ourResult)) {
              mismatches.push(`${label} => host=${String(hostResult)} ours=${String(ourResult)}`);
              if (mismatches.length > 30) return mismatches;
            }
          }
        }
      }
    }
  }
  return mismatches;
}

function hostFactory(factory, B) {
  const value = factory();
  if (typeof value === "string") return B.from(value);
  return B.from(value[0], value[1]);
}

test("Buffer.indexOf/lastIndexOf/includes 与宿主 Node 逐条一致（编码 × 边界 × 方向）", () => {
  const mismatches = diffAgainstHost();
  if (mismatches.length > 0) console.error(mismatches.slice(0, 12));
  assert.deepEqual(mismatches.slice(0, 20), [], `共 ${String(mismatches.length)} 条差异`);
});

test("indexOfNumber：精确签名（dir/end/负 offset/越界/低 8 位）", () => {
  const binding = runtime.bindings("buffer");
  const buf = new Uint8Array([0x61, 0x62, 0x63, 0x62]);
  // forward / backward（backward 的起点是 offset 本身，所以 offset=0 时只能看第 0 字节）
  assert.equal(binding.indexOfNumber(buf, 0x62, 0, true, 4), 1);
  assert.equal(binding.indexOfNumber(buf, 0x62, 2, false, 4), 1);
  assert.equal(binding.indexOfNumber(buf, 0x62, 4, false, 4), 3);
  assert.equal(binding.indexOfNumber(buf, 0x62, 0, false, 4), -1);
  // 负 offset：从末尾倒数
  assert.equal(binding.indexOfNumber(buf, 0x62, -1, true, 4), 3);
  assert.equal(binding.indexOfNumber(buf, 0x62, -2, true, 4), 3);
  assert.equal(binding.indexOfNumber(buf, 0x62, -100, true, 4), 1);
  assert.equal(binding.indexOfNumber(buf, 0x62, -100, false, 4), -1);
  // end 夹在 [0, length]
  assert.equal(binding.indexOfNumber(buf, 0x62, 0, true, 2), 1);
  assert.equal(binding.indexOfNumber(buf, 0x62, 2, true, 6), 3);
  assert.equal(binding.indexOfNumber(buf, 0x62, 0, false, 2), -1);
  assert.equal(binding.indexOfNumber(buf, 0x62, 3, false, 2), 1);
  assert.equal(binding.indexOfNumber(buf, 0x62, 0, true, -1), -1);
  // 越界 offset
  assert.equal(binding.indexOfNumber(buf, 0x62, 100, true, 4), -1);
  assert.equal(binding.indexOfNumber(buf, 0x62, 100, false, 4), 3);
  // val >>> 0 后只比较低 8 位；空缓冲/没找到都是 -1
  assert.equal(binding.indexOfNumber(buf, 0x162, 0, true, 4), 1);
  assert.equal(binding.indexOfNumber(buf, 0x100, 0, true, 4), -1);
  assert.equal(binding.indexOfNumber(new Uint8Array(0), 0, 0, true, 0), -1);
});

test("indexOfString：utf8/latin1/ascii/utf16le、dir、end、空 needle、未知编码", () => {
  const binding = runtime.bindings("buffer");
  const buf = new Uint8Array([0x61, 0x62, 0x63, 0x61, 0x62, 0x63]);
  assert.equal(binding.indexOfString(buf, "bc", 0, ENC.utf8, true, 6), 1);
  assert.equal(binding.indexOfString(buf, "bc", 2, ENC.utf8, true, 6), 4);
  assert.equal(binding.indexOfString(buf, "bc", 5, ENC.utf8, false, 6), 4);
  assert.equal(binding.indexOfString(buf, "bc", 0, ENC.utf8, false, 6), -1);
  assert.equal(binding.indexOfString(buf, "bc", 0, ENC.utf8, true, 2), -1);
  // 空 needle：min(归一化 offset, end)
  assert.equal(binding.indexOfString(buf, "", 5, ENC.utf8, true, 6), 5);
  assert.equal(binding.indexOfString(buf, "", 5, ENC.utf8, true, 2), 2);
  assert.equal(binding.indexOfString(buf, "", 7, ENC.utf8, false, 6), 6);
  // latin1 / ascii 按单字节写（低位截断，不剥高位）
  const latin1 = new Uint8Array([0x61, 0xe9]);
  assert.equal(binding.indexOfString(latin1, "\u00e9", 0, ENC.latin1, true, 2), 1);
  assert.equal(binding.indexOfString(latin1, "\u00e9", 0, ENC.ascii, true, 2), 1);
  // utf16le：offset/end 按 2 字节对齐（C++ 的 &~1 与 /2）
  const u16 = new Uint8Array([0x61, 0x00, 0x62, 0x00, 0x61, 0x00, 0x62, 0x00]);
  assert.equal(binding.indexOfString(u16, "b", 0, ENC.utf16le, true, 8), 2);
  assert.equal(binding.indexOfString(u16, "b", 1, ENC.utf16le, true, 8), 2);
  assert.equal(binding.indexOfString(u16, "b", 3, ENC.utf16le, true, 4), -1);
  assert.equal(binding.indexOfString(u16, "b", 5, ENC.utf16le, false, 8), 2);
  // 不认识的 encoding：C++ 不检索 → -1
  assert.equal(binding.indexOfString(buf, "b", 0, ENC.hex, true, 6), -1);
});

test("indexOfBuffer：字节 needle、dir、end、空 needle、UCS2 分支", () => {
  const binding = runtime.bindings("buffer");
  const buf = new Uint8Array([0x61, 0x62, 0x63, 0x61, 0x62, 0x63]);
  assert.equal(binding.indexOfBuffer(buf, new Uint8Array([0x62, 0x63]), 0, ENC.ascii, true, 6), 1);
  assert.equal(binding.indexOfBuffer(buf, new Uint8Array([0x62, 0x63]), 5, ENC.ascii, false, 6), 4);
  assert.equal(binding.indexOfBuffer(buf, new Uint8Array([0x62, 0x63]), 3, ENC.ascii, false, 6), 1);
  assert.equal(binding.indexOfBuffer(buf, new Uint8Array([0x62, 0x63]), 0, ENC.ascii, true, 2), -1);
  assert.equal(binding.indexOfBuffer(buf, new Uint8Array(0), 3, ENC.ascii, true, 6), 3);
  assert.equal(binding.indexOfBuffer(buf, new Uint8Array(0), 3, ENC.ascii, true, 2), 2);
  // UCS2：结果按码元位置 ×2 换算回字节；needle 为偶数字节
  const u16 = new Uint8Array([0x61, 0x00, 0x62, 0x00]);
  assert.equal(
    binding.indexOfBuffer(u16, new Uint8Array([0x62, 0x00]), 0, ENC.utf16le, true, 4),
    2,
  );
  assert.equal(binding.indexOfBuffer(u16, new Uint8Array([0x62]), 0, ENC.utf16le, true, 4), -1);
});

test("Buffer.from(str,'ascii') 取低 8 位（修复前按 7 位掩码）", () => {
  assert.deepEqual([...ours.from("\u00e9", "ascii")], [0xe9]);
  assert.deepEqual([...ours.from("ABC", "ascii")], [0x41, 0x42, 0x43]);
});

test("node:sea：模块可加载、isSea()===false、资产接口抛 Node 语义错误", () => {
  const sea = runtime.require("node:sea");
  assert.equal(sea.isSea(), false);
  assert.throws(() => sea.getAsset("x"), { code: "ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION" });
  assert.throws(() => sea.getAssetKeys(), { code: "ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION" });
  const viaGetBuiltinModule = runtime.process.getBuiltinModule("node:sea");
  assert.equal(viaGetBuiltinModule.isSea(), false);
});

test("perf_hooks.performance 带 markResourceTiming（undici fetch 收尾依赖）", () => {
  const perfHooks = runtime.require("node:perf_hooks");
  assert.equal(typeof perfHooks.performance.markResourceTiming, "function");
});

test("string_decoder.encodings 下标 = C++ enum encoding（utf16le=3、latin1=4、hex=5）", () => {
  const encodings = runtime.bindings("string_decoder").encodings;
  assert.equal(encodings[ENC.ascii], "ascii");
  assert.equal(encodings[ENC.utf8], "utf8");
  assert.equal(encodings[ENC.base64], "base64");
  assert.equal(encodings[ENC.utf16le], "utf16le");
  assert.equal(encodings[ENC.latin1], "latin1");
  assert.equal(encodings[ENC.hex], "hex");
  assert.equal(encodings[ENC.buffer], "buffer");
  assert.equal(encodings[ENC.base64url], "base64url");
});
