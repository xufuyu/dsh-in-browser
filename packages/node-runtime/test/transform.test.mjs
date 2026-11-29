/**
 * ESM → CJS lowering 的语义测试：用真实的 acorn 转换，再把结果当函数体执行。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { lowerModule } from "../src/transform.ts";

const WRAPPER_PARAMS = [
  "__dshweb_exports",
  "__dshweb_require",
  "__dshweb_module",
  "__dshweb_filename",
  "__dshweb_dirname",
  "__als",
  "__importMeta",
  "__dynamicImport",
];

function runModule(source, { modules = {}, als = null, filename = "/app/mod.mjs" } = {}) {
  const lowered = lowerModule({ source, filename });
  const factory = new Function(...WRAPPER_PARAMS, lowered.code);
  const module = { exports: {} };
  const requireImpl = (id) => {
    if (!(id in modules))
      throw Object.assign(new Error(`Cannot find module '${id}'`), { code: "MODULE_NOT_FOUND" });
    return modules[id];
  };
  const importMeta = { url: `file://${filename}`, filename, dirname: "/app", resolve: (id) => id };
  const dynamicImport = (id) => Promise.resolve(requireImpl(id));
  const alsShim = als ?? {
    aw: async (value) => await value,
    awIter: async function* (iterable) {
      yield* iterable;
    },
  };
  factory(
    module.exports,
    requireImpl,
    module,
    filename,
    "/app",
    alsShim,
    importMeta,
    dynamicImport,
  );
  return { exports: module.exports, lowered };
}

test("import：default / named / namespace", () => {
  const dep = { __esModule: true, default: "D", a: 1, b: 2 };
  const { exports } = runModule(
    `
    import d from "./dep.mjs";
    import { a, b as bee } from "./dep.mjs";
    import * as ns from "./dep.mjs";
    export const result = [d, a, bee, ns.a];
    `,
    { modules: { "./dep.mjs": dep } },
  );
  assert.deepEqual(exports.result, ["D", 1, 2, 1]);
});

test("合法 ESM 顶层声明 module/require/exports 不与注入参数撞名（pnpm bin 的写法）", () => {
  // pnpm 的 bin/pnpm.mjs 就是 `import * as module from 'module'`；dist/pnpm.mjs 里还有
  // `const require = createRequire(import.meta.url)` 这类合法 ESM。注入参数带
  // `__dshweb_` 前缀就是为了不和这些声明撞名（撞名即 `Identifier '…' has already been declared`）。
  const { exports } = runModule(
    `
    import * as module from "./dep.mjs";
    const require = (id) => "local:" + id;
    const exports = "local-exports";
    export const result = [module.value, require("x"), exports];
    `,
    { modules: { "./dep.mjs": { value: "dep" } } },
  );
  assert.deepEqual(exports.result, ["dep", "local:x", "local-exports"]);
});

test("import：CJS 默认导入走 interop", () => {
  const { exports } = runModule(
    `
    import value from "./cjs.cjs";
    export const got = value;
    `,
    { modules: { "./cjs.cjs": { hello: "world" } } },
  );
  assert.deepEqual(exports.got, { hello: "world" });
});

test("export：const / function / default / 活绑定", () => {
  const { exports } = runModule(`
    export let counter = 0;
    export function bump() { counter += 1; }
    export default "the-default";
  `);
  assert.equal(exports.counter, 0);
  exports.bump();
  // getter 导出：外部读到的永远是当前值（ESM 的活绑定）
  assert.equal(exports.counter, 1);
  assert.equal(exports.default, "the-default");
});

test("export … from / export *", () => {
  const dep = { x: 1, y: 2 };
  const { exports } = runModule(
    `
    export { x as ex } from "./dep.mjs";
    export * from "./dep.mjs";
    `,
    { modules: { "./dep.mjs": dep } },
  );
  assert.equal(exports.ex, 1);
  assert.equal(exports.x, 1);
  assert.equal(exports.y, 2);
});

test("import.meta 被替换成注入对象", () => {
  const { exports } = runModule(
    `
    export const meta = import.meta;
    export const url = import.meta.url;
  `,
    { filename: "/app/x.mjs" },
  );
  assert.equal(exports.url, "file:///app/x.mjs");
  assert.equal(exports.meta.filename, "/app/x.mjs");
});

test("await 被包成 __als.aw（ALS 恢复点）", async () => {
  const calls = [];
  const als = {
    aw: async (value) => {
      calls.push("aw");
      return await value;
    },
    awIter: async function* (iterable) {
      yield* iterable;
    },
  };
  const { exports } = runModule(
    `
    export async function run() {
      const value = await Promise.resolve(41);
      return value + 1;
    }
    `,
    { als },
  );
  assert.equal(await exports.run(), 42);
  assert.deepEqual(calls, ["aw"]);
});

test("顶层 await 明确报错", () => {
  assert.throws(
    () => lowerModule({ source: "await Promise.resolve(1);\n", filename: "/app/tla.mjs" }),
    (error) => error.code === "ERR_TLA_NOT_SUPPORTED",
  );
});

/** 把 async 函数体真正跑起来（模拟加载器的 AsyncFunction 求值）。 */
async function runAsyncModule(source, { filename = "/app/tla.mjs", frame = "frame" } = {}) {
  const lowered = lowerModule({ source, filename, allowTopLevelAwait: true });
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const module = { exports: {} };
  const frames = [];
  const als = {
    aw: async (value) => {
      const captured = frame;
      try {
        return await value;
      } finally {
        frame = captured;
      }
    },
    awIter: async function* (iterable) {
      for await (const item of iterable) yield item;
    },
  };
  const factory = new AsyncFunction(...WRAPPER_PARAMS, lowered.code);
  await factory.call(
    module.exports,
    module.exports,
    () => {
      throw new Error("unexpected require");
    },
    module,
    filename,
    "/app",
    als,
    { url: `file://${filename}`, filename, dirname: "/app", resolve: (id) => id },
    (id) => {
      frames.push(id);
      return Promise.resolve({ default: id });
    },
  );
  return { exports: module.exports, lowered, frames };
}

test("allowTopLevelAwait：顶层 await 包进 __als.aw，返回 tla 标记与 async 函数体", async () => {
  const source = `
    export const log = [];
    const value = await Promise.resolve(41);
    log.push(value + 1);
    export const answer = value + 1;
  `;
  const { exports, lowered } = await runAsyncModule(source);
  assert.equal(lowered.tla, true);
  assert.equal(lowered.esm, true);
  assert.match(lowered.code, /await\s+__als\.aw\(Promise\.resolve\(41\)\)/u);
  assert.equal(exports.answer, 42);
  assert.deepEqual(exports.log, [42]);
});

test("allowTopLevelAwait：只有顶层 await、没有 import/export 的文件也要改写（不原样返回）", async () => {
  const { lowered } = await runAsyncModule(`await Promise.resolve(1);\n`);
  assert.equal(lowered.tla, true);
  assert.equal(lowered.esm, false);
  assert.match(lowered.code, /await\s+__als\.aw\(Promise\.resolve\(1\)\)/u);
});

test("顶层 for await 也算 TLA：默认拒绝，allowTopLevelAwait 时包 __als.awIter", async () => {
  const source = `export const seen = [];\nfor await (const item of [1, 2]) seen.push(item);\n`;
  assert.throws(() => lowerModule({ source, filename: "/app/for-await.mjs" }), {
    code: "ERR_TLA_NOT_SUPPORTED",
  });
  const { exports, lowered } = await runAsyncModule(source);
  assert.equal(lowered.tla, true);
  assert.match(lowered.code, /for await \(const item of\s+__als\.awIter\(\[1, 2\]\)\)/u);
  assert.deepEqual(exports.seen, [1, 2]);
});

test("默认（不带 allowTopLevelAwait）不产生 tla 标记：非 TLA 输出与显式关闭时一致", () => {
  const lowered = lowerModule({ source: `export const a = 1;\n`, filename: "/app/plain.mjs" });
  assert.equal(lowered.esm, true);
  assert.equal(lowered.tla, false);
  assert.doesNotMatch(lowered.code, /__als\.aw/u);
});

test("纯 CJS 源码原样返回", () => {
  const source = "module.exports = { a: 1 };";
  const lowered = lowerModule({ source, filename: "/app/cjs.cjs" });
  assert.equal(lowered.esm, false);
  assert.equal(lowered.code, source);
});

test("纯 CJS 里的 await 也包 __als.aw：ALS 帧要在挂起点恢复", () => {
  const lowered = lowerModule({
    source:
      "module.exports = async function run(p) {\n" +
      "  const value = await p;\n" +
      "  return value;\n" +
      "};\n",
    filename: "/app/async.cjs",
  });
  assert.equal(lowered.esm, false);
  assert.equal(lowered.tla, false);
  assert.match(lowered.code, /await\s+__als\.aw\(p\)/u);
  // 纯 CJS 不进 ESM 形态：不注入 PRELUDE（`__dshweb_exports` 在 CJS 工厂里不存在）。
  assert.doesNotMatch(lowered.code, /__dshweb_exports/u);
});

test("纯 CJS 里的 for await 也包 __als.awIter", () => {
  const lowered = lowerModule({
    source: "module.exports = async (it) => { for await (const x of it) void x; };\n",
    filename: "/app/for-await.cjs",
  });
  assert.match(lowered.code, /__als\.awIter\(it\)/u);
});

test("await import(x)：ALS 与动态导入的改写不能互相踩", () => {
  const lowered = lowerModule({
    source: "export async function load(u) { return await import(u); }\n",
    filename: "/app/dyn.mjs",
  });
  assert.match(lowered.code, /await\s+__als\.aw\(__dynamicImport\(u\)\)/u);
  assert.doesNotMatch(lowered.code, /(?<![\w.$])import\s*\(/u);
});
