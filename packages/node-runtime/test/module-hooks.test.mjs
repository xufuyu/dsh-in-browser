/**
 * `module.registerHooks`：Node 24 的同步 resolve/load 钩子链。
 * 覆盖注册逆序执行、上下文合并、shortCircuit、require/import 两条边、deregister 幂等，
 * 以及 PTC 的用法（自定义 scheme + data: URL 短路、带 query 的 parentURL），
 * 语义以 pinned Node 24.22.3 的实测行为为准。
 */
import assert from "node:assert/strict";
import * as hostFs from "node:fs";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createCapdFsHost } from "../src/fs-capd.ts";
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
const moduleShim = runtime.require("node:module");

function createLoader() {
  return new ModuleLoader({
    fs: fsHost,
    path: runtime.require("node:path"),
    als: runtime.als,
    builtinRequire: runtime.require,
    process: runtime.process,
  });
}

const root = mkdtempSync(join(tmpdir(), "dshweb-hooks-"));
after(() => rmSync(root, { recursive: true, force: true }));

function write(name, content) {
  const file = join(root, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

const entry = write("entry.cjs", "module.exports = 0;\n");
const plainCjs = write("plain.cjs", "module.exports = 'plain';\n");
const plainEsm = write("plain.mjs", "export const value = 'plain-esm';\n");
const tlaModule = write("tla.mjs", "export const value = await Promise.resolve('tla');\n");

test("两个钩子按注册逆序执行，上下文在链上合并，conditions/parentURL 与 Node 一致", () => {
  const loader = createLoader();
  const calls = [];
  const first = loader.registerHooks({
    resolve(specifier, context, nextResolve) {
      calls.push(["first.resolve", specifier]);
      // 后注册的钩子（second）把 merged 写进上下文，链上合并后这里必须看得到。
      assert.equal(context.merged, "second", "上下文必须在钩子链上合并");
      return nextResolve(specifier, context);
    },
  });
  const second = loader.registerHooks({
    resolve(specifier, context, nextResolve) {
      calls.push(["second.resolve", specifier, context.parentURL, [...context.conditions]]);
      assert.equal(context.merged, undefined, "最后注册的钩子最先执行，此时还没有 merged");
      return nextResolve(specifier, { ...context, merged: "second" });
    },
  });
  try {
    assert.equal(loader.requireFrom(entry, "./plain.cjs"), "plain");
    assert.equal(calls[0][0], "second.resolve", "最后注册的钩子最先执行");
    assert.equal(calls[1][0], "first.resolve", "注册顺序在前，执行顺序在后");
    assert.equal(calls[0][2], toFileUrl(entry), "parentURL 是发起方文件的 file URL");
    assert.deepEqual(
      calls[0][3],
      ["require", "node", "node-addons", "module-sync"],
      "CJS conditions",
    );
  } finally {
    first.deregister();
    second.deregister();
  }
  // 注销后不被调用。
  const before = calls.length;
  assert.equal(loader.requireFrom(entry, "./plain.cjs"), "plain");
  assert.equal(calls.length, before, "deregister 之后不能继续调用钩子");
});

test("ESM 边（动态 import）：conditions 是 import 条件，parentURL 是 import.meta.url", () => {
  const loader = createLoader();
  const seen = [];
  const hooks = loader.registerHooks({
    resolve(specifier, context, nextResolve) {
      seen.push({ specifier, parentURL: context.parentURL, conditions: [...context.conditions] });
      return nextResolve(specifier, context);
    },
  });
  try {
    const ns = loader.loadFromUrl("./plain.mjs", toFileUrl(entry));
    assert.equal(ns.value, "plain-esm");
    assert.deepEqual(
      seen[0].conditions,
      ["node", "import", "module-sync", "node-addons"],
      "ESM conditions",
    );
    assert.equal(seen[0].parentURL, toFileUrl(entry));
  } finally {
    hooks.deregister();
  }
});

test("shortCircuit：resolve 给自定义 scheme URL + load 给源码（动态 import 与 require 两条边）", () => {
  const loader = createLoader();
  const hooks = loader.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "dsh-ptc-module:1/1")
        return { url: specifier, format: "module", shortCircuit: true };
      if (specifier === "dsh-ptc-cjs:1")
        return { url: specifier, format: "commonjs", shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "dsh-ptc-module:1/1") {
        return { format: "module", source: "export const answer = 42;", shortCircuit: true };
      }
      if (url === "dsh-ptc-cjs:1") {
        return {
          format: "commonjs",
          source: "module.exports = { answer: 7 };",
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
  try {
    // ESM 边：ESM 源码
    const ns = loader.loadFromUrl("dsh-ptc-module:1/1", toFileUrl(entry));
    assert.equal(ns.answer, 42);
    // CJS 边：同一套钩子给 CJS 源码（PTC 的 host bindings 桥就是这么注入的）
    assert.deepEqual(loader.requireFrom(entry, "dsh-ptc-cjs:1"), { answer: 7 });
  } finally {
    hooks.deregister();
  }
});

test("resolve 重定向：钩子把说明符换成别的文件（nextResolve 新 specifier）", () => {
  const loader = createLoader();
  const hooks = loader.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "redirected") return nextResolve(plainCjs, context);
      return nextResolve(specifier, context);
    },
  });
  try {
    assert.equal(loader.requireFrom(entry, "redirected"), "plain");
  } finally {
    hooks.deregister();
  }
});

test("虚拟扩展名：load 钩子给源码覆盖磁盘内容（.ts.txt）", () => {
  const virtual = write("virtual.ts.txt", "THIS FILE MUST NOT BE READ AS JS (invalid)");
  const loader = createLoader();
  const hooks = loader.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "virtual:ts") return { url: toFileUrl(virtual), shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === toFileUrl(virtual)) {
        return {
          format: "module",
          source: "export const virtual = 'from-hook';",
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
  try {
    assert.equal(loader.loadFromUrl("virtual:ts", toFileUrl(entry)).virtual, "from-hook");
    // CJS 边：require 同一个 URL 也要拿到钩子源码（format 为 module 时按 ESM 求值）。
    assert.equal(loader.requireFrom(entry, toFileUrl(virtual)).virtual, "from-hook");
  } finally {
    hooks.deregister();
  }
});

test("load 钩子里的 typescript 格式：剥类型后按 module/commonjs 求值（load hook 接 TS 源码）", () => {
  const loader = createLoader();
  const hooks = loader.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "ts-module") return { url: "dsh-ts:module", shortCircuit: true };
      if (specifier === "ts-commonjs") return { url: "dsh-ts:commonjs", shortCircuit: true };
      if (specifier === "ts-ambiguous") return { url: "dsh-ts:typescript", shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "dsh-ts:module") {
        return {
          format: "module-typescript",
          source: "export const value: number = 1;",
          shortCircuit: true,
        };
      }
      if (url === "dsh-ts:commonjs") {
        return {
          format: "commonjs-typescript",
          source: "module.exports = { value: 2 as number };",
          shortCircuit: true,
        };
      }
      if (url === "dsh-ts:typescript") {
        return {
          format: "typescript",
          source: "export const value: number = 3;",
          shortCircuit: true,
        };
      }
      console.log("UNMATCHED-LOAD", JSON.stringify(url), context.format);
      return nextLoad(url, context);
    },
  });
  try {
    assert.equal(loader.loadFromUrl("dsh-ts:module", toFileUrl(entry)).value, 1);
    assert.equal(loader.loadFromUrl("dsh-ts:commonjs", toFileUrl(entry)).value, 2);
    // `typescript` 是歧义格式：剥类型后按语法探测（这里是 ESM）
    assert.equal(loader.loadFromUrl("ts-ambiguous", toFileUrl(entry)).value, 3);
  } finally {
    hooks.deregister();
  }
});

test("data: URL：默认加载器解码（base64/百分号编码）并能求值", async () => {
  const loader = createLoader();
  // 默认加载器（无 load 钩子）也要支持 data: URL（Node ESM 的默认能力）。
  const ns = await loader.loadFromUrl(
    "data:text/javascript,export%20const%20answer%20%3D%2042%3B",
    toFileUrl(entry),
  );
  assert.equal(ns.answer, 42);
  const base64 = "data:text/javascript;base64,ZXhwb3J0IGNvbnN0IGJhc2U2NCA9ICJvayI7";
  assert.equal((await loader.loadFromUrl(base64, toFileUrl(entry))).base64, "ok");
  // 动态 import 边（模块体里的 import()）同样可用。
  const importer = write(
    "uses-data.mjs",
    `const ns = await import("data:text/javascript,export const v = 5");\nexport const got = ns.v;\n`,
  );
  assert.equal((await loader.loadAsync(importer)).got, 5);
});

test("静态 import 也走钩子链（ESM conditions + load 覆盖源码）", () => {
  const loader = createLoader();
  const calls = [];
  const hooks = loader.registerHooks({
    resolve(specifier, context, nextResolve) {
      calls.push(["resolve", specifier, [...context.conditions]]);
      if (specifier === "runner-local")
        return { url: "dsh-runner:local", format: "module", shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      calls.push(["load", url, context.format]);
      if (url === "dsh-runner:local") {
        return { format: "module", source: "export const local = 'yes';", shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const importer = write(
      "static-import.mjs",
      `import { local } from "runner-local";\nexport const got = local;\n`,
    );
    assert.equal(loader.requireFrom(entry, "./static-import.mjs").got, "yes");
    const resolveCall = calls.find(
      ([kind, specifier]) => kind === "resolve" && specifier === "runner-local",
    );
    assert.ok(resolveCall, "静态 import 的 resolve 钩子必须被调用");
    assert.deepEqual(
      resolveCall[2],
      ["node", "import", "module-sync", "node-addons"],
      "静态 import 用 ESM conditions",
    );
  } finally {
    hooks.deregister();
  }
});

test("错误语义：没调 next 又没 shortCircuit / 非法 url / 返回值 undefined / 非法 source", () => {
  const loader = createLoader();
  // 1) 不调 next 又没 shortCircuit
  {
    const file = write("e1.cjs", "module.exports = 1;\n");
    const hooks = loader.registerHooks({ resolve: () => ({ url: toFileUrl(file) }) });
    assert.throws(
      () => loader.requireFrom(entry, file),
      (error) => {
        assert.equal(error.name, "TypeError");
        assert.equal(error.code, "ERR_INVALID_RETURN_PROPERTY_VALUE");
        assert.match(
          error.message,
          /Expected true to be returned for the "shortCircuit" from the "resolve" hook/u,
        );
        return true;
      },
    );
    hooks.deregister();
  }
  // 2) url 不是字符串
  {
    const file = write("e2.cjs", "module.exports = 2;\n");
    const hooks = loader.registerHooks({ resolve: () => ({ url: 42, shortCircuit: true }) });
    assert.throws(
      () => loader.requireFrom(entry, file),
      (error) => {
        assert.equal(error.code, "ERR_INVALID_RETURN_PROPERTY_VALUE");
        assert.match(
          error.message,
          /Expected a URL string to be returned for the "url" from the "resolve" hook/u,
        );
        return true;
      },
    );
    hooks.deregister();
  }
  // 3) 返回 undefined（Node 是原生 TypeError，不是我们的校验）
  {
    const file = write("e3.cjs", "module.exports = 3;\n");
    const hooks = loader.registerHooks({ resolve: () => undefined });
    assert.throws(
      () => loader.requireFrom(entry, file),
      (error) => {
        assert.equal(error.name, "TypeError");
        assert.match(
          error.message,
          /Cannot read properties of undefined \(reading 'shortCircuit'\)/u,
        );
        return true;
      },
    );
    hooks.deregister();
  }
  // 4) load 返回非法 source
  {
    const hooks = loader.registerHooks({
      load: () => ({ format: "module", source: 42, shortCircuit: true }),
    });
    assert.throws(
      () => loader.loadFromUrl("./plain.mjs", toFileUrl(entry)),
      (error) => {
        assert.equal(error.code, "ERR_INVALID_RETURN_PROPERTY_VALUE");
        assert.match(error.message, /Expected a string, an ArrayBuffer, or a TypedArray/u);
        return true;
      },
    );
    hooks.deregister();
  }
  // 5) 钩子抛错原样传播
  {
    const file = write("e5.cjs", "module.exports = 5;\n");
    const hooks = loader.registerHooks({
      resolve() {
        throw Object.assign(new Error("boom-resolve"), { code: "EBOOM" });
      },
    });
    assert.throws(
      () => loader.requireFrom(entry, file),
      (error) => {
        assert.equal(error.code, "EBOOM");
        assert.equal(error.message, "boom-resolve");
        return true;
      },
    );
    hooks.deregister();
  }
});

test("registerHooks 校验与 Node 一致（非函数 / undefined），deregister 幂等", () => {
  runtime.setModuleLoader(createLoader()); // node:module 的 registerHooks 需要一个已接上的加载器
  assert.throws(
    () => moduleShim.registerHooks({ resolve: 42 }),
    (error) => {
      assert.equal(error.name, "TypeError");
      assert.equal(error.code, "ERR_INVALID_ARG_TYPE");
      assert.match(error.message, /"hooks\.resolve" property must be of type function/u);
      return true;
    },
  );
  assert.throws(
    () => moduleShim.registerHooks(),
    (error) => {
      assert.equal(error.name, "TypeError");
      assert.match(
        error.message,
        /Cannot destructure property 'resolve' of 'hooks' as it is undefined/u,
      );
      return true;
    },
  );
  const hooks = moduleShim.registerHooks({
    resolve: (specifier, context, nextResolve) => nextResolve(specifier, context),
  });
  hooks.deregister();
  hooks.deregister(); // 二次注销不抛
});

test("import.meta.resolve 走 resolve 钩子（PTC 用标记说明符解析真实 URL/格式）", () => {
  const loader = createLoader();
  const captured = [];
  const hooks = loader.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== "dsh-ptc:resolve") return nextResolve(specifier, context);
      const resolved = nextResolve("./plain.mjs", { ...context, parentURL: toFileUrl(root + "/") });
      captured.push(resolved.format);
      return resolved;
    },
  });
  try {
    const importer = write(
      "resolve-import.mjs",
      [
        `const marker = "dsh-ptc:resolve";`,
        `const url = import.meta.resolve(marker);`,
        `export const resolved = url;`,
        `export const builtin = import.meta.resolve("node:path");`,
      ].join("\n"),
    );
    const exports = loader.requireFrom(entry, "./resolve-import.mjs");
    assert.equal(exports.resolved, toFileUrl(plainEsm), "标记说明符被钩子换成真实模块 URL");
    assert.equal(exports.builtin, "node:path", "内建模块的 import.meta.resolve 返回 node: URL");
    assert.deepEqual(
      captured,
      ["module"],
      "钩子 nextResolve 的返回里带 format（PTC 用它决定是否走 VM 加载）",
    );
  } finally {
    hooks.deregister();
  }
});

test("PTC 形态：vm.compileFunction(USE_MAIN_CONTEXT_DEFAULT_LOADER) 的 import() 带 query parentURL 进钩子", async () => {
  const loader = createLoader();
  runtime.setModuleLoader(loader); // vm 的默认加载器全局钩子指向这个 loader
  const programUrl = `${toFileUrl(join(root, "ptc-program.js"))}?identity-1`;
  const programs = new Map([[programUrl, join(root, "ptc-program.js")]]);
  const sources = new Map([
    [
      "dsh-ptc-module:identity-1/1",
      `const bindings = globalThis[Symbol.for("dsh.ptc.imports.identity-1")].get("dsh-ptc-module:identity-1/1");\nexport const value = bindings.value;\n`,
    ],
  ]);
  Object.defineProperty(globalThis, Symbol.for("dsh.ptc.imports.identity-1"), {
    configurable: true,
    value: { get: (url) => ({ value: 42, url }) },
  });
  const seenParentURLs = [];
  const hooks = loader.registerHooks({
    resolve(specifier, context, nextResolve) {
      seenParentURLs.push(context.parentURL);
      if (!programs.has(context.parentURL)) return nextResolve(specifier, context);
      if (specifier === "runner-local") {
        return { url: "dsh-ptc-module:identity-1/1", importAttributes: {}, shortCircuit: true };
      }
      if (specifier === "import-ended") {
        return { url: "data:text/javascript,await new Promise(() => {})", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const source = sources.get(url);
      if (source === undefined) return nextLoad(url, context);
      return { format: "module", source, shortCircuit: true };
    },
  });
  try {
    const vm = runtime.require("node:vm");
    const constants = runtime.require("node:vm").constants;
    const program = vm.compileFunction(
      `return (async () => { const ns = await import("runner-local"); return ns.value; })();`,
      [],
      {
        filename: programUrl,
        importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      },
    );
    assert.equal(
      await program(),
      42,
      "PTC 程序 import() 的自定义 URL 模块能从 load 钩子拿到源码并求值",
    );
    assert.equal(
      seenParentURLs[0],
      programUrl,
      "resolve 钩子必须看到带 ?identity 的 parentURL（vm filename 原样）",
    );
    // "evaluation ended"：data: 模块带 TLA 永不 settle（PTC 用这个让 import 挂起）
    const pending = vm.compileFunction(`return import(${JSON.stringify("import-ended")});`, [], {
      filename: programUrl,
      importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    });
    const settled = await Promise.race([
      pending().then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 100)),
    ]);
    assert.equal(settled, "pending", "data: URL 的 TLA 模块不能立刻 settle");
  } finally {
    hooks.deregister();
    delete globalThis[Symbol.for("dsh.ptc.imports.identity-1")];
  }
});

test("hookStats：无钩子时零开销，注册后统计链/调用次数", () => {
  const loader = createLoader();
  assert.equal(loader.requireFrom(entry, "./plain.cjs"), "plain");
  assert.deepEqual(loader.hookStats, {
    resolveChains: 0,
    resolveCalls: 0,
    loadChains: 0,
    loadCalls: 0,
  });
  // 换一个没被缓存的文件：已缓存的模块不会重新走 load 钩子（Node 语义）。
  const statsFile = write("stats.cjs", "module.exports = 'stats';\n");
  const hooks = loader.registerHooks({
    resolve: (specifier, context, nextResolve) => nextResolve(specifier, context),
    load: (url, context, nextLoad) => nextLoad(url, context),
  });
  try {
    assert.equal(loader.requireFrom(entry, statsFile), "stats");
    assert.ok(loader.hookStats.resolveChains >= 1);
    assert.ok(loader.hookStats.resolveCalls >= 1);
    assert.ok(loader.hookStats.loadChains >= 1);
    assert.ok(loader.hookStats.loadCalls >= 1);
  } finally {
    hooks.deregister();
  }
  assert.deepEqual(loader.hookCounts, { resolve: 0, load: 0 });
});

// 供上面的测试声明 TLA 模块（模块体在 import 时才会执行，这里只建文件）。
void tlaModule;
