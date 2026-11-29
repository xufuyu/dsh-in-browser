/**
 * 用户代码的模块加载器：Node 的解析规则 + ESM lowering + CJS 包装。
 *
 * 文件都真的落在磁盘上（经 FsHost → transport → 宿主 fs），断言的是解析/加载语义。
 */
import assert from "node:assert/strict";
import * as hostFs from "node:fs";
import { dirname, join, posix } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { gzipSync } from "node:zlib";
import { createCapdFsHost } from "../src/fs-capd.ts";
import {
  createOverlayFsHost,
  createTreeFsHost,
  encodeTreeBlob,
  parseTreeBlob,
} from "../src/fs-tree.ts";
import { createNodeRuntime } from "../src/index.ts";
import { createNodeAddonShim } from "../src/addon-shim.ts";
import { ModuleLoader, toFileUrl } from "../src/module-loader.ts";
import { lowerModule, TRANSFORM_VERSION } from "../src/transform.ts";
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

const createLoader = () =>
  new ModuleLoader({
    fs: fsHost,
    path: runtime.require("node:path"),
    als: runtime.als,
    builtinRequire: runtime.require,
    process: runtime.process,
  });

function writeTree(root) {
  const files = {
    "cjs-a.cjs": `module.exports = { value: 1 };\n`,
    "data.json": `{ "n": 41 }\n`,
    "cjs-b.cjs": `const a = require("./cjs-a.cjs");\nconst data = require("./data.json");\nmodule.exports = { sum: a.value + data.n };\n`,
    // `.` / `..` 是相对说明符，要按**目录**解析（不是去 node_modules 找叫 `.` 的包）。
    // `@sigstore/tuf/dist/client.js` 的 `require('.')` 就是这条。
    "sub/index.js": `module.exports = { fromDir: "index" };\n`,
    "sub/use.cjs": `module.exports = require(".");\n`,
    "sub/deep/use.cjs": `module.exports = require("..");\n`,
    "esm-a.mjs": `import { value } from "./cjs-a.cjs";\nexport const doubled = value * 2;\nexport default "esm";\n`,
    "use.mjs": `import esm, { doubled } from "./esm-a.mjs";\nimport * as ns from "./cjs-a.cjs";\nexport const out = [esm, doubled, ns.value];\n`,
    "use-exp.mjs": `import value from "exp";\nexport const got = value;\n`,
    "cycle-a.cjs": `exports.early = "a";\nconst b = require("./cycle-b.cjs");\nexports.late = b.fromB;\n`,
    "cycle-b.cjs": `const a = require("./cycle-a.cjs");\nexports.fromB = "b:" + a.early;\n`,
    // 循环 + `module.exports` **重新赋值**：对方必须看到当前值（不是加载开始时的 `{}`）。
    // pacote 的 fetcher.js 就是先 `module.exports = FetcherBase` 再 require 各子类，
    // 快照式对象会让子类 `class X extends {}` 直接 TypeError。
    "cycle-base.cjs": `class Base { hello () { return "base"; } }\nmodule.exports = Base;\nconst Child = require("./cycle-child.cjs");\nmodule.exports.Child = Child;\n`,
    "cycle-child.cjs": `const Base = require("./cycle-base.cjs");\nclass Child extends Base {}\nmodule.exports = Child;\n`,
    // Node 在编译前会剥掉 hashbang；`new Function` 不会。镜像树里的 CLI 入口都带它。
    "hashbang.cjs": `#!/usr/bin/env node\nmodule.exports = { ok: 1, line: 2 };\n`,
    // CJS 里的动态 import()：必须经 `__dynamicImport` 走我们的加载器。原生 import() 在
    // 浏览器里按页面 origin 解析，npm 的 `lib/utils/display.js` 里 `import('chalk')` 就是
    // 这样炸成 "Failed to resolve module specifier 'chalk'"（npm 因此静默 exit 1）。
    "dynamic-cjs.cjs": `exports.load = async () => { const ns = await import("./esm-a.mjs"); return [ns.doubled, ns.default]; };\n`,
    // JSDoc 里的 import(...)：pnpm 的 7.7 MB bundle 里有 5 处，不能因此付 acorn 的代价。
    "jsdoc-import.cjs": `/** @type {import("./types").Thing} */\nmodule.exports = { ok: 1 };\n`,
    // 原生 addon 是二进制：绝不能被当成 JS 编译（否则报误导性的 Invalid or unexpected token）。
    "native.node": `\u007fELF\u0002\u0001\u0001\u0000garbage`,
    "broken.cjs": `const = ;\n`,
    "node_modules/plain/package.json": `{ "name": "plain", "main": "main.cjs" }\n`,
    "node_modules/plain/main.cjs": `module.exports = "plain-main";\n`,
    "node_modules/exp/package.json": `{ "name": "exp", "exports": { ".": { "import": "./esm.mjs", "require": "./cjs.cjs" } } }\n`,
    "node_modules/exp/esm.mjs": `export default "exp-esm";\n`,
    "node_modules/exp/cjs.cjs": `module.exports = "exp-cjs";\n`,
    // 通配子路径：DSH 的客户端包就是这样把 `assets/…` 映到 `lib/assets/…` 的。
    "node_modules/wild/package.json": `{ "name": "wild", "exports": { ".": "./index.js", "./assets/*": "./lib/assets/*", "./sub/*": "./lib/*.js" } }\n`,
    // 包内 `#` 说明符（package.json 的 imports）：chalk 5（npm 的 display 层用）就是这样
    // 引 `#ansi-styles` / `#supports-color` 的，没有它整个 npm CLI 静默 exit 1。
    "node_modules/hash/package.json": `{ "name": "hash", "type": "module", "exports": "./index.js", "imports": { "#sub": "./lib/sub.js", "#cond": { "node": "./lib/node.js", "default": "./lib/browser.js" }, "#map/*": "./lib/*.js" } }\n`,
    "node_modules/hash/index.js": `import { value } from "#sub";\nimport { kind } from "#cond";\nimport { util } from "#map/util";\nexport const got = [value, kind, util];\n`,
    "node_modules/hash/lib/sub.js": `export const value = "sub";\n`,
    "node_modules/hash/lib/node.js": `export const kind = "node";\n`,
    "node_modules/hash/lib/browser.js": `export const kind = "browser";\n`,
    "node_modules/hash/lib/util.js": `export const util = "mapped";\n`,
    "node_modules/wild/index.js": `module.exports = "wild";\n`,
    "node_modules/wild/lib/util.js": `module.exports = { answer: 42 };\n`,
    "node_modules/wild/lib/assets/logo@2x-1234.png": `png-bytes`,
    // 虚拟模块（koffi 平台替身这类）要被 require 与动态 import 两个边同时命中。
    "virtual-esm.mjs": `const ns = await import("koffi");\nexport const got = ns.default.load("koffi");\n`,
    "virtual-cjs.cjs": `module.exports = require("koffi").load("koffi");\n`,
    // 超过旧版 512 KiB 上限、但在当前单文件上限（7 MiB）内的样本：必须走 readv 预取。
    "big.cjs": `const pad = "${"x".repeat(600 * 1024)}";\nmodule.exports = { marker: "big", pad: pad.length };\n`,
  };
  for (const [name, content] of Object.entries(files)) {
    const file = join(root, name);
    hostFs.mkdirSync(dirname(file), { recursive: true });
    hostFs.writeFileSync(file, content);
  }
}

const root = hostFs.mkdtempSync(join(tmpdir(), "dshweb-modules-"));
writeTree(root);
after(() => hostFs.rmSync(root, { recursive: true, force: true }));

test("CJS：相对路径、JSON、缓存", () => {
  const loader = createLoader();
  const entry = join(root, "cjs-b.cjs");
  const first = loader.requireFrom(entry, "./cjs-b.cjs");
  assert.deepEqual(first, { sum: 42 });
  const second = loader.requireFrom(entry, "./cjs-b.cjs");
  assert.equal(first, second, "同一文件必须命中缓存");
});

test("CJS 循环 + module.exports 重新赋值：对方看到的是当前值（不是 `{}`）", () => {
  const loader = createLoader();
  const Base = loader.requireFrom(join(root, "entry.cjs"), "./cycle-base.cjs");
  assert.equal(typeof Base, "function");
  assert.equal(new Base().hello(), "base");
  assert.equal(new Base.Child() instanceof Base, true, "子类必须真的继承到 Base");
});

test("ESM：相对导入 + CJS interop + 活绑定", () => {
  const loader = createLoader();
  const exports = loader.requireFrom(join(root, "entry.cjs"), "./use.mjs");
  assert.deepEqual(exports.out, ["esm", 2, 1]);
});

test("CJS 里的动态 import()：走 __dynamicImport（不是浏览器原生解析）", async () => {
  const loader = createLoader();
  const mod = loader.requireFrom(join(root, "entry.cjs"), "./dynamic-cjs.cjs");
  assert.equal(typeof mod.load, "function");
  assert.deepEqual(await mod.load(), [2, "esm"]);
});

test("注释里的 import() 不触发 lowering（pnpm 的大 bundle 里很多）", () => {
  const loader = createLoader();
  const lowerBefore = loader.stats.lowerCalls;
  const compileBefore = loader.stats.cjsCompiles;
  assert.deepEqual(loader.requireFrom(join(root, "entry.cjs"), "./jsdoc-import.cjs"), { ok: 1 });
  assert.equal(loader.stats.lowerCalls, lowerBefore, "JSDoc 里的 import() 不该付 acorn 的代价");
  assert.equal(loader.stats.cjsCompiles, compileBefore + 1, "应该走编译优先");
});

test("相对说明符 `.` / `..`：按目录解析（不是裸包名）", () => {
  const loader = createLoader();
  const entry = join(root, "entry.cjs");
  assert.deepEqual(loader.requireFrom(entry, "./sub/use.cjs"), { fromDir: "index" });
  assert.deepEqual(loader.requireFrom(entry, "./sub/deep/use.cjs"), { fromDir: "index" });
});

test("裸说明符：node_modules 的 main 与 exports 条件", () => {
  const cjsLoader = createLoader();
  assert.equal(cjsLoader.requireFrom(join(root, "entry.cjs"), "plain"), "plain-main");
  assert.equal(cjsLoader.requireFrom(join(root, "entry.cjs"), "exp"), "exp-cjs");

  const esmLoader = createLoader();
  const exports = esmLoader.requireFrom(join(root, "entry.cjs"), "./use-exp.mjs");
  assert.equal(exports.got, "exp-esm", "ESM 导入者必须命中 import 条件");
});

test("包内 #imports：精确键 / 条件对象（node 优先）/ 通配", () => {
  const loader = createLoader();
  const exports = loader.requireFrom(join(root, "entry.cjs"), "hash");
  assert.deepEqual(exports.got, ["sub", "node", "mapped"]);
});

test("exports 通配子路径：资源文件与 JS 子路径都解析得到", () => {
  const loader = createLoader();
  const entry = join(root, "entry.cjs");
  assert.equal(
    loader.resolveFrom(entry, "wild/assets/logo@2x-1234.png"),
    join(root, "node_modules/wild/lib/assets/logo@2x-1234.png"),
    "`./assets/*` 必须把 `*` 原样替换进目标，而不是只看精确键",
  );
  assert.deepEqual(loader.requireFrom(entry, "wild/sub/util"), { answer: 42 });
  assert.throws(() => loader.resolveFrom(entry, "wild/assets/absent.png"), {
    code: "MODULE_NOT_FOUND",
  });
});

test("file: URL 说明符：DSH 的 typert loader 就是 `import(pathToFileURL(path).href)`", () => {
  const loader = createLoader();
  const entry = join(root, "entry.cjs");
  const file = join(root, "node_modules/wild/lib/util.js");
  const url = `file:///${file.replaceAll("\\", "/")}`;
  assert.equal(loader.resolveFrom(entry, url), file);
  assert.deepEqual(loader.requireFrom(entry, url), { answer: 42 });
});

test("hashbang：编译前等长剥掉，模块正常求值", () => {
  const loader = createLoader();
  const mod = loader.requireFrom(join(root, "entry.cjs"), "./hashbang.cjs");
  assert.deepEqual(mod, { ok: 1, line: 2 });
});

test("原生 addon：.node 按 Node 语义报 ERR_DLOPEN_FAILED，不做二进制→JS 编译", () => {
  const loader = createLoader();
  assert.throws(
    () => loader.requireFrom(join(root, "entry.cjs"), "./native.node"),
    (error) => {
      assert.equal(error.code, "ERR_DLOPEN_FAILED");
      assert.match(error.message, /native addon/u);
      return true;
    },
  );
});

test("求值失败日志带 [module-error] 与文件名（否则只剩 New Function 的 SyntaxError）", () => {
  const lines = [];
  const loader = createLoader();
  loader.setLog((message) => lines.push(message));
  assert.throws(() => loader.requireFrom(join(root, "entry.cjs"), "./broken.cjs"), SyntaxError);
  const failure = lines.find((line) => line.startsWith("[module-error]"));
  assert.ok(failure, `没有 module-error 日志：${JSON.stringify(lines)}`);
  assert.match(failure, /broken\.cjs/u);
  assert.match(failure, /SyntaxError/u);
  // Node 语义：失败不留在缓存里（下次 require 重新求值）。
  assert.throws(() => loader.requireFrom(join(root, "entry.cjs"), "./broken.cjs"), SyntaxError);
});

test("内建模块交给运行时", () => {
  const loader = createLoader();
  const path = loader.requireFrom(join(root, "entry.cjs"), "node:path");
  assert.equal(typeof path.join, "function");
});

test("循环依赖：先拿到半成品", () => {
  const loader = createLoader();
  const exports = loader.requireFrom(join(root, "entry.cjs"), "./cycle-a.cjs");
  assert.equal(exports.early, "a");
  assert.equal(exports.late, "b:a");
});

test("loadFromUrl：按 file URL 的目录语义解析", () => {
  const loader = createLoader();
  const entryUrl = toFileUrl(join(root, "entry.cjs"));
  const viaFile = loader.loadFromUrl("./use.mjs", entryUrl);
  assert.deepEqual(viaFile.out, ["esm", 2, 1]);
  const dirUrl = entryUrl.slice(0, entryUrl.length - "entry.cjs".length);
  const viaDir = loader.loadFromUrl("./cjs-b.cjs", dirUrl);
  assert.equal(viaDir.sum, 42);
});

test("虚拟模块：require() 与动态 import() 都命中替身（koffi 平台 shim 的消费者是两个 win32-only worker）", async () => {
  const loader = createLoader();
  const shim = { load: (name) => `shim:${name}` };
  loader.registerVirtual("koffi", shim);
  // 入口的 requireFrom / 模块内部 require()（loadFrom）都要命中替身。
  assert.equal(loader.requireFrom(join(root, "entry.cjs"), "koffi"), shim);
  assert.equal(loader.requireFrom(join(root, "entry.cjs"), "./virtual-cjs.cjs"), "shim:koffi");
  // 动态 import 边同样先查虚拟表：koffi-fix 报的就是 `await import("koffi")` 绕过了替身。
  const esm = await loader.loadAsync(join(root, "virtual-esm.mjs"));
  assert.equal(esm.got, "shim:koffi");
  // loadFromUrl（ESM 语义）也走同一条纪律。
  assert.equal(loader.loadFromUrl("koffi", toFileUrl(join(root, "entry.cjs"))), shim);
});

test("node-addon-require-builtin：cascaded loader 指向我们的加载器", async () => {
  const loader = createLoader();
  loader.registerVirtual("node-addon-require-builtin", createNodeAddonShim(loader));
  const addon = loader.requireFrom(join(root, "entry.cjs"), "node-addon-require-builtin");
  const esm = addon.requireBuiltin("internal/modules/esm/loader");
  const cascaded = esm.getOrInitializeCascadedLoader();
  const { url } = cascaded.resolveSync(toFileUrl(join(root, "entry.cjs")), {
    specifier: "./use.mjs",
  });
  assert.match(url, /use\.mjs$/u);
  const ns = await cascaded.import("./use.mjs", toFileUrl(join(root, "entry.cjs")));
  assert.deepEqual(ns.out, ["esm", 2, 1]);
  const cjs = addon.requireBuiltin("internal/modules/cjs/loader");
  assert.equal(typeof cjs.Module._resolveFilename, "function");
  assert.ok(cjs.Module._nodeModulePaths(root).length > 0);
  assert.throws(
    () => addon.requireBuiltin("internal/not-provided"),
    (error) => error.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  );
});

/**
 * 用**真的容器字节**搭加载器：编码 → 解析 → 只读树 FsHost → ModuleLoader。
 * 这样测的是"构建期写进索引的东西，运行期真的会照它执行"。
 */
function createContainerLoader(files) {
  const encoder = new TextEncoder();
  const records = Object.entries(files).map(([path, file], index) => ({
    path,
    type: "f",
    mode: 0o644,
    size: encoder.encode(file.content).byteLength,
    mtimeMs: 1_700_000_000_000 + index,
    compressed: gzipSync(encoder.encode(file.content)),
    ...(file.format === undefined ? {} : { format: file.format }),
    ...(file.lowered === undefined ? {} : { lowered: file.lowered }),
  }));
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

test("容器 v2：命中构建期 format/预降级 → 运行期零 acorn", () => {
  const ESM_SOURCE = `import { value } from "./base.cjs";\nexport const doubled = value * 2;\n`;
  const lowered = lowerModule({ source: ESM_SOURCE, filename: "/mod.js" });
  assert.equal(lowered.esm, true, "测试前提：mod.js 确实是 ESM");
  const { loader } = createContainerLoader({
    "base.cjs": { content: `module.exports = { value: 21 };`, format: "cjs" },
    // 内容就是构建期产物：function body（不是原始 ESM 源码）。
    "mod.js": { content: lowered.code, format: "esm", lowered: TRANSFORM_VERSION },
    "data.json": { content: `{ "n": 1 }`, format: "json" },
    "helper.js": { content: `module.exports = "helper";`, format: "cjs" },
  });
  assert.deepEqual(loader.requireFrom("/entry.cjs", "./mod.js"), { doubled: 42 });
  assert.equal(loader.requireFrom("/entry.cjs", "./helper.js"), "helper");
  assert.deepEqual(loader.requireFrom("/entry.cjs", "./data.json"), { n: 1 });
  assert.equal(loader.stats.sniffCalls, 0, `索引命中后不该再嗅探：${JSON.stringify(loader.stats)}`);
  assert.equal(loader.stats.sniffTreeCalls, 0);
  assert.equal(loader.stats.lowerCalls, 0, "预降级结果应直接复用");
  assert.equal(loader.stats.aotHits, 1);
});

test("容器 v2：TRANSFORM_VERSION 漂移 → 丢弃预降级结果，运行期重新降级（语义不变）", () => {
  const ESM_SOURCE = `export const answer = 42;\n`;
  const { loader } = createContainerLoader({
    // 故意存**原始源码** + 一个过期的 lv：运行期必须发现版本不匹配并自己降级。
    "stale.js": { content: ESM_SOURCE, format: "esm", lowered: TRANSFORM_VERSION + 1 },
  });
  assert.equal(loader.requireFrom("/entry.cjs", "./stale.js").answer, 42);
  assert.equal(loader.stats.aotHits, 0, "版本不匹配不能复用构建期结果");
  assert.equal(loader.stats.lowerCalls, 1, "必须回退到运行期降级");
});

function writeLoose(loaderFiles) {
  const dir = hostFs.mkdtempSync(join(tmpdir(), "dshweb-loose-"));
  for (const [name, content] of Object.entries(loaderFiles)) {
    const file = join(dir, name);
    hostFs.mkdirSync(dirname(file), { recursive: true });
    hostFs.writeFileSync(file, content);
  }
  return dir;
}

test("索引外的 CJS：编译优先命中，不跑 acorn（且工厂只编译一次）", () => {
  const dir = writeLoose({
    "plain.cjs": `module.exports = { big: 1 };\n`,
    "plain.js": `module.exports = require("./plain.cjs").big + 1;\n`,
  });
  try {
    const loader = createLoader();
    assert.equal(loader.requireFrom(join(dir, "entry.cjs"), "./plain.js"), 2);
    assert.equal(loader.stats.sniffCalls, 0, `CJS 不该嗅探：${JSON.stringify(loader.stats)}`);
    assert.equal(loader.stats.cjsCompiles, 2, "两个文件各命中一次编译优先");
    assert.ok(loader.stats.cjsCompileMs >= 0);
  } finally {
    hostFs.rmSync(dir, { recursive: true, force: true });
  }
});

test("索引外的 .js 其实是 ESM：编译失败 → 回退 acorn，语义不变", () => {
  const dir = writeLoose({
    // 没有 package.json 的 `type`：Node 默认 CJS，但打包产物里这种 .js 常是 ESM。
    "hidden-esm.js": `export const answer = 42;\n`,
  });
  try {
    const loader = createLoader();
    assert.equal(loader.requireFrom(join(dir, "entry.cjs"), "./hidden-esm.js").answer, 42);
    assert.equal(loader.stats.cjsCompiles, 0, "编译失败不计入命中");
    assert.equal(loader.stats.sniffCalls, 1, "必须回退到 acorn 嗅探");
    // 嗅探与降级是同一次 `lowerModule`（嗅探结果直接当降级结果复用），所以不计 lowerCalls。
    assert.equal(loader.stats.lowerCalls, 0, "嗅探顺手拿到的降级结果不重复解析");
  } finally {
    hostFs.rmSync(dir, { recursive: true, force: true });
  }
});

test("索引外的 .js 有顶层 await：异步边仍然提前识别（不被当 CJS 抛 ERR_REQUIRE_ASYNC_MODULE）", async () => {
  const dir = writeLoose({
    "tla.js": `const value = await Promise.resolve(7);\nexport const got = value;\n`,
  });
  try {
    const loader = createLoader();
    const exports = await loader.loadAsync(join(dir, "tla.js"));
    assert.equal(exports.got, 7);
    assert.equal(loader.stats.lowerCalls, 1, "含 await 的源码直接走降级（CJS 也要包 __als.aw）");
    assert.equal(loader.stats.cjsCompiles, 0);
  } finally {
    hostFs.rmSync(dir, { recursive: true, force: true });
  }
});

test("纯 CJS 的 await 之后 ALS 帧仍然正确（runExclusive/getStore 类守卫）", async () => {
  // DSH 的 `HmrService.runExclusive()` = `als.run(true, op)`，`reconcileProfile()` 检查
  // `getStore() === true`。我们的 `async_context_frame` 是一个全局槽，只有 `await __als.aw(x)`
  // 会在挂起点把帧放回去；纯 CJS 少了这一步就会出现
  // "HMR profile reconciliation must run inside runExclusive" 这种假失败。
  const dir = writeLoose({
    "als.cjs":
      "const { AsyncLocalStorage } = require('node:async_hooks');\n" +
      "const storage = new AsyncLocalStorage();\n" +
      "module.exports = async function run(gate) {\n" +
      "  await gate;\n" +
      "  return storage.getStore();\n" +
      "};\n" +
      "module.exports.storage = storage;\n",
  });
  try {
    const loader = createLoader();
    const mod = loader.requireFrom(join(dir, "entry.cjs"), "./als.cjs");
    const gate = Promise.withResolvers();
    const pending = mod.storage.run("store-value", () => mod(gate.promise));
    gate.resolve();
    assert.equal(await pending, "store-value", "await 之后 getStore() 必须还是进来时的值");
  } finally {
    hostFs.rmSync(dir, { recursive: true, force: true });
  }
});

test("入口（loadEntry → 异步边）的 CJS 也走编译优先：不整文件 acorn", async () => {
  // 真实的 pnpm：`node /usr/local/lib/node_modules/pnpm/dist/pnpm.cjs`，入口走异步边
  // （loadEntry → loadAsync）：先编译，不先跑 acorn（~10 MB）。
  const dir = writeLoose({
    "cli.cjs": `module.exports = { main: "cli" };\n`,
  });
  try {
    const loader = createLoader();
    const exports = await loader.loadAsync(join(dir, "cli.cjs"));
    assert.deepEqual(exports, { main: "cli" });
    assert.equal(
      loader.stats.sniffCalls,
      0,
      `异步边的 CJS 也不该嗅探：${JSON.stringify(loader.stats)}`,
    );
    assert.equal(loader.stats.cjsCompiles, 1);
  } finally {
    hostFs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 页面链路的 profile 软链：`/data/dshhome/profiles/web/node_modules/@deepseek-ai` 是指到
 * `/opt/dsh/node_modules/@deepseek-ai` 的软链（叠加层还有词法别名）。
 * 模块身份与 `import.meta.*` 的父目录必须是 realpath：否则 `import.meta.resolve("open")`
 * 会从 `/data/...` 出发走搜索链，找不到镜像根依赖，required 插件导入失败。
 */
test("profile 软链别名：模块身份用 realpath，import.meta.resolve 找得到镜像根依赖", () => {
  const encoder = new TextEncoder();
  const mount = "/opt/dsh";
  const dir = (path) => ({ path, type: "d", mode: 0o755, size: 0, mtimeMs: 1_700_000_000_000 });
  const file = (path, content, mtimeMs) => ({
    path,
    type: "f",
    mode: 0o644,
    size: encoder.encode(content).byteLength,
    mtimeMs,
    compressed: gzipSync(encoder.encode(content)),
  });
  const records = [
    dir("node_modules"),
    dir("node_modules/open"),
    file("node_modules/open/package.json", `{"name":"open","main":"index.js"}`, 1),
    file("node_modules/open/index.js", `module.exports = function open() {};\n`, 2),
    dir("node_modules/@deepseek-ai"),
    dir("node_modules/@deepseek-ai/dsh-web-app"),
    dir("node_modules/@deepseek-ai/dsh-web-app/lib"),
    // 与真实 index.js 一样：**模块求值期**就调用 import.meta.resolve("open")。
    file(
      "node_modules/@deepseek-ai/dsh-web-app/package.json",
      `{"name":"@deepseek-ai/dsh-web-app","type":"module","main":"lib/index.js"}`,
      3,
    ),
    file(
      "node_modules/@deepseek-ai/dsh-web-app/lib/index.js",
      `export const opener = import.meta.resolve("open");\n`,
      4,
    ),
  ];
  const volume = parseTreeBlob(encodeTreeBlob(records));
  const treeFs = createTreeFsHost(volume, mount);
  const overlay = createOverlayFsHost(mount, treeFs, fsHost, [
    {
      from: "/data/dshhome/profiles/web/node_modules/@deepseek-ai",
      to: `${mount}/node_modules/@deepseek-ai`,
    },
  ]);
  const loader = new ModuleLoader({
    fs: overlay,
    path: posix,
    als: runtime.als,
    builtinRequire: runtime.require,
    process: { cwd: () => "/" },
    tree: { mountPath: mount, volume },
  });
  const aliasEntry =
    "/data/dshhome/profiles/web/node_modules/@deepseek-ai/dsh-web-app/lib/index.js";
  const exports = loader.loadFromUrl(
    toFileUrl(aliasEntry),
    toFileUrl("/data/dshhome/profiles/web/node_modules/@deepseek-ai/dsh-web-app/lib/parent.mjs"),
  );
  assert.equal(
    exports.opener,
    toFileUrl(`${mount}/node_modules/open/index.js`),
    "import.meta.resolve 必须从 realpath（/opt/dsh）出发，而不是软链路径（/data/...）",
  );
  // 同一个模块从真实路径 anchor 出发的相对解析也必须正常。
  assert.equal(
    loader.resolveFrom(`${mount}/node_modules/@deepseek-ai/dsh-web-app/lib/index.js`, "open"),
    `${mount}/node_modules/open/index.js`,
  );
});

// ---------------------------------------------------------------------------
// 同步批量化：一次往返问 N 个候选
// ---------------------------------------------------------------------------

/** 记下宿主往返的方法名；`sync()` 是唯一会过 capability lane 的入口。 */
function countingTransport() {
  const calls = [];
  const base = createHostTransport();
  const transport = {
    sync(method, params, body) {
      calls.push(method);
      return base.sync(method, params, body);
    },
  };
  return { calls, transport };
}

/** 关掉批量原语的同一份宿主：走逐条回退路径（用来对照语义与往返次数）。 */
function withoutBatches(host) {
  const plain = { ...host };
  delete plain.statv;
  delete plain.readv;
  return plain;
}

test("批量原语：statv/readv 一次往返拿回 N 条结果（含错误项）", () => {
  const host = createCapdFsHost(createHostTransport());
  const existing = join(root, "cjs-a.cjs");
  const missing = join(root, "definitely-missing.cjs");
  const directory = join(root, "sub");

  const stats = host.statv([existing, missing, directory], true);
  assert.equal(stats.length, 3, "结果必须与入参等长同序");
  assert.equal(stats[0].stats.mode & 0o170000, 0o100000, "文件");
  assert.deepEqual(stats[1], { code: "ENOENT" }, "单项失败只落在这一项");
  assert.equal(stats[2].stats.mode & 0o170000, 0o040000, "目录");

  const reads = host.readv([existing, missing]);
  assert.equal(reads.length, 2);
  assert.equal(new TextDecoder().decode(reads[0].content), hostFs.readFileSync(existing, "utf8"));
  assert.deepEqual(reads[1], { code: "ENOENT" });
});

test("解析批量化：结果与逐条一致，往返次数明显下降", () => {
  const count = (batched) => {
    const { calls, transport } = countingTransport();
    const host = createCapdFsHost(transport);
    const loader = new ModuleLoader({
      fs: batched ? host : withoutBatches(host),
      path: runtime.require("node:path"),
      als: runtime.als,
      builtinRequire: runtime.require,
      process: runtime.process,
    });
    // 带 exports 的包 + 目录入口：正好走一遍"祖先链 → 包内候选 → manifest → exports"。
    const resolved = loader.resolveFrom(join(root, "entry.cjs"), "exp");
    // 再真的加载一次：源码读取也该走 `readv`（不再有 open/fstat/read/close）。
    const loaded = loader.requireFrom(join(root, "entry.cjs"), "exp");
    const statCalls = calls.filter((method) => method === "stat" || method === "lstat").length;
    const batchCalls = calls.filter((method) => method === "statv" || method === "readv").length;
    const fdOpens = calls.filter((method) => method === "fd-open").length;
    return { resolved, loaded, statCalls, batchCalls, fdOpens, calls };
  };

  const batched = count(true);
  const plain = count(false);

  assert.equal(batched.resolved, plain.resolved, "批量只影响往返次数，不影响解析结果");
  assert.equal(batched.resolved, join(root, "node_modules/exp/cjs.cjs"));
  assert.equal(batched.loaded, plain.loaded, "加载结果也一致");
  assert.equal(batched.loaded, "exp-cjs", "require 条件命中 cjs.cjs");
  assert.ok(batched.batchCalls > 0, "批量宿主必须真的用上 statv/readv");
  // manifest 与源码都走 readv：批量路径上一次 fd-open 都不该有。
  assert.equal(batched.fdOpens, 0, "源码/manifest 读取应全部命中 readv");
  assert.ok(
    plain.fdOpens >= 2,
    `逐条路径要 open 两次（manifest + 源码）：${String(plain.fdOpens)}`,
  );
  assert.ok(
    batched.statCalls < plain.statCalls,
    `批量后的逐条 stat 应更少：batched=${String(batched.statCalls)} plain=${String(plain.statCalls)}`,
  );
  assert.ok(
    plain.statCalls >= batched.statCalls * 2,
    `逐条路径的 stat 至少应是批量的两倍：batched=${String(batched.statCalls)} plain=${String(plain.statCalls)}`,
  );
  assert.ok(
    batched.calls.length < plain.calls.length,
    `总往返数应下降：batched=${String(batched.calls.length)} plain=${String(plain.calls.length)}`,
  );
});

test("600 KiB 未超 readv 单文件上限：一次 readv 预取，内容仍然完整", () => {
  const { calls, transport } = countingTransport();
  const host = createCapdFsHost(transport);
  const loader = new ModuleLoader({
    fs: host,
    path: runtime.require("node:path"),
    als: runtime.als,
    builtinRequire: runtime.require,
    process: runtime.process,
  });
  const exports = loader.requireFrom(join(root, "entry.cjs"), "./big.cjs");
  assert.equal(exports.marker, "big");
  assert.equal(exports.pad, 600 * 1024, "大文件内容必须完整读回");
  const kinds = calls.reduce((all, method) => ({ ...all, [method]: (all[method] ?? 0) + 1 }), {});
  assert.equal(kinds["readv"], 1, `600 KiB 应走一次 readv：${JSON.stringify(kinds)}`);
  assert.equal(kinds["fd-read"], undefined, "readv 命中后不该再逐条 fd-read");
});

test("超过 readv 单文件上限（7 MiB）：退回 fd-open + fd-read 分片，内容仍然完整", () => {
  // 上限在 fs-capd 的 MAX_READV_BATCH_BYTES（7 MiB）；这里写一个 8 MiB 的模块，
  // 断言预取被拒绝后真的退化成 open/read 循环，而不是静默截断。
  const bigPath = join(root, "huge.cjs");
  const padBytes = 8 * 1024 * 1024;
  hostFs.writeFileSync(
    bigPath,
    Buffer.concat([
      Buffer.from('const pad = "'),
      Buffer.alloc(padBytes, 0x79),
      Buffer.from('";\nmodule.exports = { marker: "huge", pad: pad.length };\n'),
    ]),
  );
  const { calls, transport } = countingTransport();
  const host = createCapdFsHost(transport);
  const loader = new ModuleLoader({
    fs: host,
    path: runtime.require("node:path"),
    als: runtime.als,
    builtinRequire: runtime.require,
    process: runtime.process,
  });
  const exports = loader.requireFrom(join(root, "entry.cjs"), "./huge.cjs");
  assert.equal(exports.marker, "huge");
  assert.equal(exports.pad, padBytes, "大文件内容必须完整读回");
  const kinds = calls.reduce((all, method) => ({ ...all, [method]: (all[method] ?? 0) + 1 }), {});
  assert.equal(kinds["readv"], undefined, "超过单文件上限不该尝试 readv");
  assert.ok(kinds["fd-read"] >= 2, `8 MiB 要分片读：${JSON.stringify(kinds)}`);
});
