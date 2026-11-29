/**
 * `internalBinding` 语义补丁的回归：types/util 判断族与 `util.getCallSites`、
 * `errors.getErrorSourcePositions` 的源位置、`getOwnNonIndexProperties` 的 symbol 键、
 * `string_decoder` base64 的 3 字节分组与 buffered/missing 状态。
 * 这些是 Node lib 的 C++ 假面契约；直接测 binding 更能钉住形状，公开 API 另有覆盖。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createCapdFsHost, createBindings, createNodeRuntime } from "../src/index.ts";
import { createHostTransport } from "./host-fs.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

/**
 * 干净运行时（模块缓存互不污染）；两个用例共用一个，只读不写全局。
 * 带一个宿主 fs：`node:assert` 的消息路径会加载 `internal/errors/error_source` →
 * `internal/source_map/source_map_cache`，后者在**加载期**就 `require('node:fs')`。
 */
const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform },
  fs: createCapdFsHost(createHostTransport()),
});

/** binding 级用例：util/errors/string_decoder 都不 `require` 别的内建模块。 */
function binding(name) {
  const bindings = createBindings({
    require: (id) => {
      throw new Error(`unexpected require(${id})`);
    },
  });
  return bindings(name);
}

test("types/util 判断族：生成器函数、Map/Set 迭代器、weak 集合", () => {
  const types = runtime.require("node:util").types;
  assert.equal(types.isMapIterator(new Map().entries()), true);
  assert.equal(types.isMapIterator(new Map().keys()), true);
  assert.equal(types.isMapIterator(new Map()), false);
  assert.equal(types.isSetIterator(new Set().values()), true);
  assert.equal(types.isSetIterator([].values()), false);
  assert.equal(
    types.isGeneratorFunction(function* g() {}),
    true,
  );
  // Node 的 types 判断对 async generator 同时返回 generator/async 两类 true（宿主 V8 实测）。
  assert.equal(
    types.isGeneratorFunction(async function* ag() {}),
    true,
  );
  assert.equal(
    types.isGeneratorFunction(() => {}),
    false,
  );
  assert.equal(
    types.isAsyncFunction(async function asyncFn() {}),
    true,
  );
  assert.equal(
    types.isAsyncFunction(function* g() {}),
    false,
  );
  assert.equal(
    types.isGeneratorObject(
      (function* g() {
        yield 1;
      })(),
    ),
    true,
  );
  assert.equal(
    types.isGeneratorObject(
      (async function* ag() {
        yield 1;
      })(),
    ),
    true,
  );
  assert.equal(types.isWeakMap(new WeakMap()), true);
  assert.equal(types.isWeakSet(new WeakSet()), true);

  // util binding 也带这批判断（`internal/util/inspect` 之外还有调用方）。
  const util = binding("util");
  assert.equal(util.isMapIterator(new Map().entries()), true);
  assert.equal(util.isSetIterator(new Set().values()), true);
  assert.equal(
    util.isGeneratorFunction(function* g() {}),
    true,
  );
  assert.equal(
    util.isAsyncFunction(async () => {}),
    true,
  );
});

test("util.getCallSites：null 原型、字段形状、首帧是调用点（跳过 util 包装帧）", () => {
  const util = runtime.require("node:util");
  function inner() {
    return util.getCallSites(3);
  }
  function outer() {
    return inner();
  }
  const sites = outer();
  assert.ok(Array.isArray(sites) && sites.length >= 2);
  const first = sites[0];
  assert.equal(Object.getPrototypeOf(first), null);
  assert.deepEqual(Object.keys(first), [
    "functionName",
    "scriptId",
    "scriptName",
    "lineNumber",
    "columnNumber",
    "column",
  ]);
  assert.equal(first.functionName, "inner");
  assert.equal(typeof first.scriptId, "string");
  assert.equal(typeof first.scriptName, "string");
  assert.ok(first.scriptName.endsWith("bindings-semantics.test.mjs"));
  assert.equal(typeof first.lineNumber, "number");
  assert.equal(first.column, first.columnNumber);
  // 第二帧是 outer 的调用点；两帧应在同一脚本。
  assert.equal(sites[1].functionName, "outer");
  assert.equal(sites[1].scriptName, first.scriptName);
});

test("errors.getErrorSourcePositions：返回可用位置且不吞 assert 的真实消息", () => {
  const errors = binding("errors");
  const positions = errors.getErrorSourcePositions({});
  assert.equal(Object.getPrototypeOf(positions), null);
  assert.equal(typeof positions.sourceLine, "string"); // 关键：不是 undefined（否则 String.slice 抛 TypeError）
  assert.equal(typeof positions.scriptResourceName, "string");
  assert.equal(typeof positions.lineNumber, "number");
  assert.equal(typeof positions.startColumn, "number");

  const assertModule = runtime.require("node:assert");
  // 无自定义 message 的 assert.ok(false) 必须直接给出断言消息；源位置缺失会让
  // `String.prototype.slice` 抛 TypeError，把真实断言消息吃掉。
  assert.throws(
    () => assertModule.ok(false),
    (error) => {
      assert.equal(error.code, "ERR_ASSERTION");
      assert.doesNotMatch(error.message, /String\.prototype\.slice/u);
      assert.match(error.message, /false == true/u);
      return true;
    },
  );
  // 自定义 message 的路径不受影响。
  assert.throws(() => assertModule.ok(false, "custom message"), { message: "custom message" });
});

test("getOwnNonIndexProperties：symbol 键与 filter 语义（对齐 node::FilterProperty）", () => {
  const util = binding("util");
  const symbol = Symbol("s");
  const value = { 0: "zero", a: 1, [symbol]: 2 };
  Object.defineProperty(value, "hidden", { value: 3, enumerable: false });

  assert.deepEqual(util.getOwnNonIndexProperties(value, 0), ["a", "hidden", symbol]);
  assert.deepEqual(util.getOwnNonIndexProperties(value, 2), ["a", symbol]); // ONLY_ENUMERABLE
  assert.deepEqual(util.getOwnNonIndexProperties(value, 8), [symbol]); // SKIP_STRINGS
  assert.deepEqual(util.getOwnNonIndexProperties(value, 16), ["a", "hidden"]); // SKIP_SYMBOLS
  assert.deepEqual(util.getOwnNonIndexProperties(value, 24), []); // SKIP_STRINGS | SKIP_SYMBOLS

  // 数组的"非下标键"= length + 额外属性（inspect 的 formatArray 就靠这个列表）。
  const array = Object.assign([1], { extra: 2, [symbol]: 3 });
  assert.deepEqual(util.getOwnNonIndexProperties(array, 0), ["length", "extra", symbol]);
});

test("previewEntries：Map/Set 与迭代器形状（util.inspect 的输入契约）", () => {
  const util = binding("util");
  // 容器：Map 是扁平 k/v 数组，Set 是值数组（formatWeakMap 直接吃）。
  assert.deepEqual(
    util.previewEntries(
      new Map([
        ["a", 1],
        ["b", 2],
      ]),
    ),
    ["a", 1, "b", 2],
  );
  assert.deepEqual(util.previewEntries(new Set([1, 2])), [1, 2]);
  // 迭代器：[entries, isKeyValue]；entries 形式会被 formatIterator 标成 "[Map Entries]"。
  // 已知偏差：宿主 V8 不暴露迭代器游标，预览只能消费迭代器（Node 的 C++ 不消费）。
  assert.deepEqual(util.previewEntries(new Map([["a", 1]]).entries(), true), [["a", 1], true]);
  assert.deepEqual(util.previewEntries(new Map([["a", 1]]).keys(), true), [["a"], false]);
  assert.deepEqual(util.previewEntries(new Set([1, 2]).values(), true), [[1, 2], false]);
});

test("util.inspect：函数/迭代器/symbol 键（Node 24 的输出文案）", () => {
  const util = runtime.require("node:util");
  assert.equal(
    util.inspect(function plainFn() {}),
    "[Function: plainFn]",
  );
  assert.equal(
    util.inspect(function* generator() {}),
    "[GeneratorFunction: generator]",
  );
  assert.equal(
    util.inspect(async function asyncFn() {}),
    "[AsyncFunction: asyncFn]",
  );
  assert.equal(util.inspect(new Map([["a", 1]]).entries()), "[Map Entries] { [ 'a', 1 ] }");
  assert.equal(util.inspect(new Map([["a", 1]]).keys()), "[Map Iterator] { 'a' }");
  assert.equal(util.inspect(new Set([1, 2]).values()), "[Set Iterator] { 1, 2 }");
  // Node 24 对可枚举 symbol 键不加方括号（Node 22 会加；上游 runner 的用例已按 24 校准）。
  assert.equal(util.inspect({ [Symbol("s")]: 1 }), "{ Symbol(s): 1 }");
  assert.equal(util.inspect(Object.assign([1], { [Symbol("s")]: 2 })), "[ 1, Symbol(s): 2 ]");
  // showHidden 下数组用 getOwnNonIndexProperties(ALL_PROPERTIES) 取 length 与隐藏 symbol。
  const hiddenArray = Object.assign([1], {});
  Object.defineProperty(hiddenArray, Symbol("s"), { value: 3, enumerable: false });
  assert.equal(
    util.inspect(hiddenArray, { showHidden: true }),
    "[ 1, [length]: 1, [Symbol(s)]: 3 ]",
  );
});

test("string_decoder binding：base64 三字节分组 + buffered/missing 状态", () => {
  const sd = binding("string_decoder");
  const encodings = sd.encodings;
  assert.equal(sd.kSize, 7); // Node 24：4 个不完整字符 + missing + buffered + encoding

  const state = new Uint8Array(sd.kSize);
  state[sd.kEncodingField] = encodings.indexOf("base64");
  // 4 字节 → 只输出前 3 字节的 base64，第 4 个字节缓存在 state[0]。
  assert.equal(sd.decode(state, Buffer.from("hell")), "aGVs");
  assert.equal(state[sd.kBufferedBytes], 1);
  assert.equal(state[sd.kMissingBytes], 2); // 还差 2 字节凑成一组
  assert.deepEqual(Array.from(state.slice(0, 4)), [0x6c, 0, 0, 0]);
  // 再来 1 字节：凑出 2 字节尾组，仍不到 3 字节 → 继续缓冲。
  assert.equal(sd.decode(state, Buffer.from("o")), "");
  assert.equal(state[sd.kBufferedBytes], 2);
  assert.equal(state[sd.kMissingBytes], 1);
  // end() 走 flush：尾组补 padding。
  assert.equal(sd.flush(state), "bG8=");
  assert.equal(state[sd.kBufferedBytes], 0);
  assert.equal(state[sd.kMissingBytes], 0);

  // base64url：同样的分组，输出 url-safe 且去掉 padding。
  const urlState = new Uint8Array(sd.kSize);
  urlState[sd.kEncodingField] = encodings.indexOf("base64url");
  assert.equal(sd.decode(urlState, Buffer.from("hell")), "aGVs");
  assert.equal(sd.flush(urlState), "bA");

  // utf8 半个字符：buffered/missing 对应 StringDecoder#lastTotal/lastNeed。
  const utf8State = new Uint8Array(sd.kSize);
  utf8State[sd.kEncodingField] = encodings.indexOf("utf8");
  assert.equal(sd.decode(utf8State, Buffer.from([0xe4, 0xb8])), "");
  assert.equal(utf8State[sd.kBufferedBytes], 2);
  assert.equal(utf8State[sd.kMissingBytes], 1);
  assert.equal(sd.flush(utf8State), "\uFFFD");
});

/**
 * `encoding_binding.encodeInto` 的 Node 契约：真正写 destination + 回填 `{read, written}`。
 *
 * 为什么单独立契约：`internal/encoding` 在**模块加载期**就解构这两个成员，ASCII 源码
 * 走 amaro 的快路径看不出问题；非 ASCII/BOM 源码经 wasm-bindgen 的
 * `util.TextEncoder.encodeInto` 送进 wasm，桩实现会让内容在第一个非 ASCII 字符处截断
 * （BOM 直接变空串）→ `stripTypeScriptTypes` 静默给出错误结果。
 */
test("encoding_binding.encodeInto：写 destination 并回填 {read, written}（含非 ASCII/BOM/部分写）", () => {
  const eb = binding("encoding_binding");
  const source = "const 变量 = 1;";
  const expected = new TextEncoder().encode(source);

  const destination = new Uint8Array(expected.length + 8);
  eb.encodeInto(source, destination);
  assert.equal(eb.encodeIntoResults[1], expected.length, "written 应是真实写入字节数");
  assert.equal(eb.encodeIntoResults[0], source.length, "read 应是消费的 UTF-16 单元数");
  assert.deepEqual(
    Array.from(destination.subarray(0, expected.length)),
    Array.from(expected),
    "destination 必须真的被写满",
  );

  // 部分写：`A`(1 字节) + BOM(3 字节) + `中`(3 字节) 共 7 字节，destination 只有 5 字节。
  // encodeInto 不能拆码点：写完 A+BOM 后只剩 1 字节放不下 `中` → read=2（UTF-16 单元数：
  // A 与 BOM 各 1 个）、written=4（字节数）。read 是"消费的码点数"，不是字节数。
  const partialSource = "A\uFEFF中";
  const partial = new Uint8Array(5);
  eb.encodeInto(partialSource, partial);
  assert.equal(eb.encodeIntoResults[0], 2, "read 应停在整个码点边界（A + BOM 两个 UTF-16 单元）");
  assert.equal(eb.encodeIntoResults[1], 4, "written 应是 A + BOM 的 UTF-8 字节数");
  assert.equal(
    new TextDecoder("utf-8").decode(partial.subarray(0, eb.encodeIntoResults[1])),
    "A\uFEFF",
  );

  // 公开面：`util.TextEncoder.encodeInto` 走同一 binding（加载期解构，别名也必须已修好）。
  const util = runtime.require("node:util");
  const encoder = new util.TextEncoder();
  const publicDestination = new Uint8Array(64);
  const result = encoder.encodeInto("中文 ABC", publicDestination);
  assert.deepEqual(result, {
    read: "中文 ABC".length,
    written: new TextEncoder().encode("中文 ABC").length,
  });
  assert.equal(
    new TextDecoder("utf-8").decode(publicDestination.subarray(0, result.written)),
    "中文 ABC",
  );
});

/**
 * `options.getCLIOptionsValues` 的 binding 契约。
 *
 * 这张表由 `tools/generate-cli-options.mjs` 从 pinned Node 生成，内容/降级项由
 * `options.test.mjs` 断言；这里只钉 binding 层的形状：**每次返回全新对象**（调用方
 * `internal/options` 会缓存整份，不能共享可变引用），以及几个会被 Node 自己读到的抽样值。
 */
test("options.getCLIOptionsValues：每次返回全新对象，抽样值与 Node 24 默认一致", () => {
  const options = binding("options");
  const cli = options.getCLIOptionsValues();
  assert.equal(cli["--strip-types"], true, "Node 24 默认开启 type stripping");
  assert.equal(cli["--enable-source-maps"], false);
  assert.deepEqual(cli["--conditions"], []);
  assert.equal(cli["--require-module"], true, "Node 24 默认开启 require(esm)（module-sync 条件）");
  const again = options.getCLIOptionsValues();
  assert.notEqual(again, cli);
  assert.deepEqual(again, cli);
  assert.equal(typeof options.getCLIOptionsInfo, "function");
});
