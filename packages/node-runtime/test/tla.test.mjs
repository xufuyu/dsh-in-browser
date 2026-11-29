/**
 * TLA（顶层 await / 异步模块）支持：只在动态 import 边上允许，同步边按 Node 抛
 * `ERR_REQUIRE_ASYNC_MODULE`。
 * 覆盖真实宿主 fs 的 .mjs/.cjs/歧义 .js、容器 v2 索引里标 esm 但未预降级的 TLA 与
 * `.dsh-chunks` 场景，以及循环动态 import（`ERR_TLA_CYCLE`，不挂死）。
 */
import assert from "node:assert/strict";
import * as hostFs from "node:fs";
import { dirname, join, posix } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { gzipSync } from "node:zlib";
import { createAmbientStore, createFrameSlot } from "../src/als.ts";
import { createCapdFsHost } from "../src/fs-capd.ts";
import { createTreeFsHost, encodeTreeBlob, parseTreeBlob } from "../src/fs-tree.ts";
import { TRANSFORM_VERSION } from "../src/transform.ts";
import { createNodeRuntime } from "../src/index.ts";
import { ModuleLoader, toFileUrl } from "../src/module-loader.ts";
import { createHostTransport } from "./host-fs.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(hostFs.readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(hostFs.readFileSync(join(vendor, "node-lib.bundle")));

const fsHost = createCapdFsHost(createHostTransport());
const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform, cwd: () => process.cwd() },
  fs: fsHost,
});

const createLoader = (als = runtime.als) =>
  new ModuleLoader({
    fs: fsHost,
    path: runtime.require("node:path"),
    als,
    builtinRequire: runtime.require,
    process: runtime.process,
  });

const files = {
  // 基础：动态 import 一个 TLA 模块
  "tla-basic.mjs": [
    `import { dep } from "./plain-dep.mjs";`,
    `export const order = ["start"];`,
    `const value = await Promise.resolve(41);`,
    `order.push(dep);`,
    `export const answer = value + 1;`,
    `export default "tla-default";`,
  ].join("\n"),
  "plain-dep.mjs": `export const dep = "after-await";\n`,
  // 并发 import 的求值次数用全局计数器数（每次求值 +1）。
  "tla-count.mjs": [
    `globalThis.__tlaEvalCount = (globalThis.__tlaEvalCount ?? 0) + 1;`,
    `const n = globalThis.__tlaEvalCount;`,
    `await Promise.resolve();`,
    `export const count = n;`,
  ].join("\n"),

  // 同步边：require / 静态 import 命中 TLA
  "require-tla.cjs": `module.exports = require("./tla-basic.mjs");\n`,
  "static-importer.mjs": `import { answer } from "./tla-basic.mjs";\nexport const got = answer;\n`,
  // 没有 type 的目录里的歧义 .js：Node 22+ 的 syntax detection 会把它认成 ESM。
  "ambiguous.js": `export const x = await Promise.resolve(1);\nexport const y = x + 1;\n`,

  // TLA 内的 await 恢复（ALS 帧）
  "tla-als.mjs": [
    `globalThis.__tlaAlsLog.push(["before", globalThis.__tlaAlsFrame()]);`,
    // 在 await **期间**把帧改脏（不能放在 Promise 执行器里：那发生在 __als.aw 捕获
    // 之前）。恢复后必须是发起 await 时的帧，才说明 __als.aw 注入生效。
    `const pollutant = Promise.resolve().then(() => { globalThis.__tlaAlsSetFrame("polluted"); });`,
    `await pollutant;`,
    `globalThis.__tlaAlsLog.push(["after", globalThis.__tlaAlsFrame()]);`,
    `export const done = true;`,
  ].join("\n"),

  // TLA 与 CJS 的混用
  "cjs-marker.cjs": `module.exports = { marker: 7, extra: "cjs" };\n`,
  "tla-uses-cjs.mjs": [
    `import { marker } from "./cjs-marker.cjs";`, // 静态 import → 同步 require（CJS interop）
    `const ns = await import("./cjs-marker.cjs");`, // 动态 import → 走 loadAsync（同步模块）
    `export const before = marker;`,
    `export const dynamicNamed = ns.marker;`,
    `export const dynamicDefault = ns.default.marker;`,
    `export const stamp = await Promise.resolve("awaited");`,
  ].join("\n"),

  // 循环动态 import（TLA）
  "cycle-a.mjs": `export const a = await import("./cycle-b.mjs");\n`,
  "cycle-b.mjs": `export const b = await import("./cycle-a.mjs");\n`,
  "self-import.mjs": `export const self = await import("./self-import.mjs");\n`,

  // import.meta.main（Node 24，loadEntry）
  "main-entry.mjs": [
    `export const main = import.meta.main;`,
    `const nested = await import("./main-nested.mjs");`,
    `export const nestedMain = nested.main;`,
  ].join("\n"),
  "main-nested.mjs": `export const main = import.meta.main;\n`,
  // 非 TLA 入口：同步模块也可以用 loadEntry 加载。
  "sync-entry.mjs": `export const main = import.meta.main;\nexport const value = 1;\n`,
};

const root = hostFs.mkdtempSync(join(tmpdir(), "dshweb-tla-"));
for (const [name, content] of Object.entries(files)) {
  const file = join(root, name);
  hostFs.mkdirSync(dirname(file), { recursive: true });
  hostFs.writeFileSync(file, content);
}
after(() => hostFs.rmSync(root, { recursive: true, force: true }));

const file = (name) => join(root, name);

test("动态 import 命中 TLA：包成 async 函数求值，await 之后的导出可见", async () => {
  const loader = createLoader();
  const exports = await loader.loadAsync(file("tla-basic.mjs"));
  assert.equal(exports.answer, 42);
  assert.equal(exports.default, "tla-default");
  assert.deepEqual(exports.order, ["start", "after-await"]);
  // 动态命名空间（__dynamicImport 的返回）与 Node 一致：带 default。
  const ns = await loader.loadAsync(file("tla-basic.mjs")).then((value) => value);
  assert.equal(ns.answer, 42);
  assert.equal(loader.stats.tlaModules, 1);
  assert.equal(loader.stats.asyncEvaluations, 1);
});

test("动态 import 边的解析条件用 ESM（不受 importer 格式影响）", async () => {
  const loader = createLoader();
  // 从 CJS 上下文直接 loadAsync（模拟动态 import 边）：相对路径解析与 require 无关。
  const exports = await loader.loadAsync(file("tla-uses-cjs.mjs"));
  assert.equal(exports.before, 7);
  assert.equal(exports.dynamicNamed, 7, "CJS 的具名导出经命名空间展开后可见");
  assert.equal(exports.dynamicDefault, 7, "CJS 默认导出即 module.exports");
  assert.equal(exports.stamp, "awaited");
});

test("loadFromUrl 命中 TLA 返回 Promise（ESM import 语义）", async () => {
  const loader = createLoader();
  const entryUrl = toFileUrl(file("entry.cjs"));
  const pending = loader.loadFromUrl("./tla-basic.mjs", entryUrl);
  assert.ok(pending instanceof Promise, "TLA 必须返回 Promise 而不是半成品");
  const exports = await pending;
  assert.equal(exports.answer, 42);
  // 非 TLA 仍然同步返回（既有调用方语义不变）。
  const sync = loader.loadFromUrl("./plain-dep.mjs", entryUrl);
  assert.equal(sync.dep, "after-await");
});

test("并发动态 import 同一 TLA 模块：只求值一次（Promise 缓存）", async () => {
  const loader = createLoader();
  globalThis.__tlaEvalCount = 0;
  try {
    const results = await Promise.all([
      loader.loadAsync(file("tla-count.mjs")),
      loader.loadAsync(file("tla-count.mjs")),
      loader.loadAsync(file("tla-count.mjs")),
    ]);
    assert.deepEqual(
      results.map((item) => item.count),
      [1, 1, 1],
    );
    assert.equal(globalThis.__tlaEvalCount, 1, "模块体只能执行一次");
    assert.equal(loader.stats.asyncEvaluations, 1);
    assert.equal(loader.stats.asyncCacheHits, 2);
    // 求值完成后的 import 仍然命中缓存，不执行模块体。
    const again = await loader.loadAsync(file("tla-count.mjs"));
    assert.equal(again.count, 1);
    assert.equal(globalThis.__tlaEvalCount, 1);
  } finally {
    delete globalThis.__tlaEvalCount;
  }
});

test("loadAsync 对同步模块与 load() 同语义（不重复求值、命中同一缓存）", async () => {
  const loader = createLoader();
  globalThis.__syncEvalCount = 0;
  try {
    hostFs.writeFileSync(
      file("counted.cjs"),
      "globalThis.__syncEvalCount = (globalThis.__syncEvalCount ?? 0) + 1;\nmodule.exports = { n: globalThis.__syncEvalCount };\n",
    );
    const sync = loader.loadAsync(file("counted.cjs"));
    const [first, second] = await Promise.all([sync, loader.loadAsync(file("counted.cjs"))]);
    assert.equal(first.n, 1);
    assert.equal(second, first, "异步边复用同一个模块实例");
    assert.equal(globalThis.__syncEvalCount, 1);
    assert.equal(loader.load(file("counted.cjs")), first, "之后 require 命中同一缓存");
  } finally {
    delete globalThis.__syncEvalCount;
  }
});

test("require() 命中 TLA：Node 同款 ERR_REQUIRE_ASYNC_MODULE（CJS 链路）", () => {
  const loader = createLoader();
  assert.throws(
    () => loader.requireFrom(file("entry.cjs"), "./require-tla.cjs"),
    (error) => {
      assert.equal(error.code, "ERR_REQUIRE_ASYNC_MODULE");
      assert.match(error.message, /top-level await/u);
      assert.match(error.message, /Required module: .*tla-basic\.mjs/u);
      return true;
    },
  );
});

test("require() 直接命中 TLA 文件：同样 ERR_REQUIRE_ASYNC_MODULE", () => {
  const loader = createLoader();
  assert.throws(() => loader.requireFrom(file("entry.cjs"), "./tla-basic.mjs"), {
    code: "ERR_REQUIRE_ASYNC_MODULE",
  });
});

test("静态 import 命中 TLA：ERR_REQUIRE_ASYNC_MODULE（不静默降级）", () => {
  const loader = createLoader();
  assert.throws(
    () => loader.requireFrom(file("entry.cjs"), "./static-importer.mjs"),
    (error) => {
      assert.equal(error.code, "ERR_REQUIRE_ASYNC_MODULE");
      assert.match(error.message, /tla-basic\.mjs/u);
      return true;
    },
  );
});

test("loadAsync 命中「静态 import 到 TLA」的模块：rejected Promise（不是同步抛出）", async () => {
  const loader = createLoader();
  const pending = loader.loadAsync(file("static-importer.mjs"));
  assert.ok(pending instanceof Promise, "异步 API 必须始终返回 Promise");
  await assert.rejects(pending, { code: "ERR_REQUIRE_ASYNC_MODULE" });
});

test("loadFromUrl 只对目标自身是 TLA 的情况升级 Promise；静态依赖是 TLA 仍按同步边报错", () => {
  const loader = createLoader();
  const entryUrl = toFileUrl(file("entry.cjs"));
  assert.throws(() => loader.loadFromUrl("./static-importer.mjs", entryUrl), {
    code: "ERR_REQUIRE_ASYNC_MODULE",
  });
});

test("歧义 .js（无 type 包）含 TLA：detect-module 认成 ESM，require 抛 ERR_REQUIRE_ASYNC_MODULE", async () => {
  const loader = createLoader();
  assert.throws(() => loader.requireFrom(file("entry.cjs"), "./ambiguous.js"), {
    code: "ERR_REQUIRE_ASYNC_MODULE",
  });
  // 同一个文件走动态 import 边就能正常求值。
  const exports = await loader.loadAsync(file("ambiguous.js"));
  assert.equal(exports.y, 2);
});

test("先 require 失败（已标记 TLA）后动态 import 仍能正常求值", async () => {
  const loader = createLoader();
  assert.throws(() => loader.requireFrom(file("entry.cjs"), "./tla-basic.mjs"), {
    code: "ERR_REQUIRE_ASYNC_MODULE",
  });
  const exports = await loader.loadAsync(file("tla-basic.mjs"));
  assert.equal(exports.answer, 42);
});

test("先动态 import 成功后，require 仍抛 ERR_REQUIRE_ASYNC_MODULE（不返回半成品）", async () => {
  const loader = createLoader();
  await loader.loadAsync(file("tla-basic.mjs"));
  assert.throws(() => loader.requireFrom(file("entry.cjs"), "./tla-basic.mjs"), {
    code: "ERR_REQUIRE_ASYNC_MODULE",
  });
});

test("TLA 内的 await 走 __als.aw：恢复发起 await 时的帧", async () => {
  const slot = createFrameSlot();
  const als = createAmbientStore(slot);
  const loader = createLoader(als);
  globalThis.__tlaAlsLog = [];
  globalThis.__tlaAlsFrame = () => slot.value;
  globalThis.__tlaAlsSetFrame = (value) => {
    slot.value = value;
  };
  try {
    slot.value = "frame-A";
    const exports = await loader.loadAsync(file("tla-als.mjs"));
    assert.equal(exports.done, true);
    assert.deepEqual(globalThis.__tlaAlsLog, [
      ["before", "frame-A"],
      ["after", "frame-A"],
    ]);
  } finally {
    delete globalThis.__tlaAlsLog;
    delete globalThis.__tlaAlsFrame;
    delete globalThis.__tlaAlsSetFrame;
  }
});

test("TLA 双模块循环动态 import：ERR_TLA_CYCLE（Node 会 unsettled，退出码 13）", async () => {
  const loader = createLoader();
  await assert.rejects(loader.loadAsync(file("cycle-a.mjs")), (error) => {
    assert.equal(error.code, "ERR_TLA_CYCLE");
    assert.match(error.message, /cycle-b\.mjs/u);
    assert.match(error.message, /cycle-a\.mjs/u);
    return true;
  });
});

test("TLA 自引用动态 import：ERR_TLA_CYCLE", async () => {
  const loader = createLoader();
  await assert.rejects(loader.loadAsync(file("self-import.mjs")), { code: "ERR_TLA_CYCLE" });
});

test("loadEntry：import.meta.main 只对进程入口为 true", async () => {
  const loader = createLoader();
  const exports = await loader.loadEntry(file("main-entry.mjs"));
  assert.equal(exports.main, true, "入口模块 import.meta.main 必须为 true");
  assert.equal(exports.nestedMain, false, "被 import 的模块 import.meta.main 为 false");
});

test("loadEntry：非 TLA 的同步 ESM 入口也走异步边（main 同样为 true）", async () => {
  const loader = createLoader();
  const exports = await loader.loadEntry(file("sync-entry.mjs"));
  assert.equal(exports.main, true);
  assert.equal(exports.value, 1);
});

/** 用真容器字节搭加载器（与 module-loader.test.mjs 的 helper 同形）。 */
function createContainerLoader(entries) {
  const encoder = new TextEncoder();
  // 容器索引的路径是**挂载点相对路径**（不带前导 `/`），且父目录必须显式存在。
  const normalized = Object.entries(entries).map(([path, entry]) => ({
    path: path.replace(/^\/+/u, ""),
    entry,
  }));
  const directories = new Set();
  for (const { path } of normalized) {
    const parts = path.split("/").filter(Boolean);
    for (let index = 1; index < parts.length; index += 1)
      directories.add(parts.slice(0, index).join("/"));
  }
  const records = [...directories].map((directory, order) => ({
    path: directory,
    type: "d",
    mode: 0o755,
    size: 0,
    mtimeMs: 1_700_000_000_000 + order,
  }));
  for (const [order, { path, entry }] of normalized.entries()) {
    records.push({
      path,
      type: "f",
      mode: 0o644,
      size: encoder.encode(entry.content).byteLength,
      mtimeMs: 1_700_000_001_000 + order,
      compressed: gzipSync(encoder.encode(entry.content)),
      ...(entry.format === undefined ? {} : { format: entry.format }),
      ...(entry.lowered === undefined ? {} : { lowered: entry.lowered }),
    });
  }
  const volume = parseTreeBlob(encodeTreeBlob(records));
  const treeFs = createTreeFsHost(volume, "/");
  const loader = new ModuleLoader({
    fs: treeFs,
    path: posix,
    als: runtime.als,
    builtinRequire: runtime.require,
    process: { cwd: () => "/" },
    tree: { mountPath: "/", volume },
  });
  return { loader, volume };
}

test("容器索引：format=esm 且没有 lv（TLA 文件从不预降级）→ 动态 import 运行期降级成 async", async () => {
  const { loader } = createContainerLoader({
    "/mods/plain.js": { content: `export const base = 1;\n`, format: "esm" },
    "/mods/tla.mjs": {
      content: `import { base } from "./plain.js";\nexport const answer = await Promise.resolve(base + 41);\n`,
      format: "esm",
    },
  });
  const exports = await loader.loadAsync("/mods/tla.mjs");
  assert.equal(exports.answer, 42);
  assert.equal(loader.stats.asyncEvaluations, 1);
  // 同步边命中同一个模块：报 Node 错误（诊断统计里 TLA 已标记）。
  assert.throws(() => loader.requireFrom("/entry.cjs", "/mods/tla.mjs"), {
    code: "ERR_REQUIRE_ASYNC_MODULE",
  });
});

test("容器索引：构建期把 TLA 的 .js 判成 cjs（.dsh-chunks 场景）→ 异步边探测后按 ESM 求值", async () => {
  const { loader } = createContainerLoader({
    // module-index.ts 的 classifyModule 在 lowerModule 抛 TLA 时给 format=cjs、无 lv。
    "/node_modules/.dsh-chunks/chunk.js": {
      content: `const ns = await import("./other.js");\nexport const value = ns.default + 1;\n`,
      format: "cjs",
    },
    "/node_modules/.dsh-chunks/other.js": { content: `export default 41;\n`, format: "esm" },
  });
  const exports = await loader.loadAsync("/node_modules/.dsh-chunks/chunk.js");
  assert.equal(exports.value, 42);
  assert.equal(loader.stats.tlaModules, 1);
  // 同一文件走 require：detect-module 认出 TLA 后给 Node 同款错误，而不是 SyntaxError。
  assert.throws(() => loader.requireFrom("/entry.cjs", "/node_modules/.dsh-chunks/chunk.js"), {
    code: "ERR_REQUIRE_ASYNC_MODULE",
  });
});

test("容器索引：AOT 预降级的普通 ESM 走异步边时零 acorn、照常同步求值", async () => {
  const { loader } = createContainerLoader({
    "/base.cjs": { content: `module.exports = { value: 21 };`, format: "cjs" },
    "/mod.js": {
      content: `"use strict";\nObject.defineProperty(__dshweb_exports, "__esModule", { value: true });\n__dshweb_exports.doubled = 42;\n`,
      format: "esm",
      lowered: TRANSFORM_VERSION,
    },
  });
  const exports = await loader.loadAsync("/mod.js");
  assert.equal(exports.doubled, 42);
  assert.equal(loader.stats.aotHits, 1);
  assert.equal(loader.stats.sniffCalls, 0);
  assert.equal(loader.stats.lowerCalls, 0);
});
