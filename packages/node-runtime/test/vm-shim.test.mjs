/**
 * `node:vm` 的浏览器实现：realm 近似、Script/compileFunction 的动态 import、以及
 * SourceTextModule/SyntheticModule 最小链接器（含 TLA、循环依赖、活绑定、re-exports）。
 * 直接 import `src/vm-shim.ts`，不经过完整 Node 运行时，所以与其它用例隔离。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createVmShim } from "../src/vm-shim.ts";

const vm = createVmShim();
const hostHas = (key) => Object.hasOwn(globalThis, key);

test("createContext：就地 contextify、返回同一沙箱对象、isContext 认得", () => {
  const sandbox = { n: 21 };
  const context = vm.createContext(sandbox);
  assert.equal(context, sandbox, "Node 的 createContext 返回同一个对象");
  assert.equal(vm.isContext(context), true);
  assert.equal(vm.isContext(sandbox), true, "沙箱本身也被 contextify 了");
  assert.equal(vm.isContext({}), false);
  assert.equal(new vm.Script("n * 2").runInContext(context), 42);
});

test("realm 语义：globalThis 返回沙箱代理、注入可读可写、不泄漏宿主私有全局", () => {
  const sandbox = { injected: 7 };
  const context = vm.createContext(sandbox);
  const realm = new vm.Script("globalThis").runInContext(context);
  assert.equal(typeof realm, "object");
  assert.notEqual(realm, null);
  assert.equal(vm.runInContext("globalThis.injected", context), 7);
  assert.equal(vm.runInContext("injected", context), 7, "注入的 globals 是标识符可见的");
  assert.equal(vm.runInContext("this === globalThis", context), true);

  // 通过 globalThis 写入落在沙箱里，不碰宿主。
  vm.runInContext("globalThis.written = 1; bareWrite = 2;", context);
  assert.equal(sandbox.written, 1);
  assert.equal(sandbox.bareWrite, 2);
  assert.equal(hostHas("written"), false);
  assert.equal(hostHas("bareWrite"), false);

  // 新 realm 只有内建（+console），没有宿主/Node 私有全局。
  assert.equal(vm.runInContext("typeof process", context), "undefined");
  assert.equal(vm.runInContext("typeof globalThis.process", context), "undefined");
  assert.equal(vm.runInContext("typeof setTimeout", context), "undefined");
  assert.equal(vm.runInContext("typeof global", context), "undefined");
  assert.equal(vm.runInContext("typeof Object", context), "function");
  assert.equal(vm.runInContext("typeof Promise", context), "function");
  assert.equal(vm.runInContext("[] instanceof Array", context), true);
  assert.equal(vm.runInContext("({}).constructor === Object", context), true);
});

test("runInThisContext：主上下文语义（宿主全局 + 顶层 this 是 globalThis）", () => {
  assert.equal(vm.runInThisContext("typeof process"), "object");
  assert.equal(vm.runInThisContext("this === globalThis"), true);
  assert.equal(vm.runInThisContext("1 + 2"), 3);
});

test("Script：补全值、沙箱写入、构造期语法错误、静态 import 报错", () => {
  assert.equal(vm.runInNewContext("x + 1", { x: 41 }), 42);
  const sandbox = { y: 1 };
  vm.runInNewContext("y = y + 1; z = 3;", sandbox);
  assert.equal(sandbox.y, 2);
  assert.equal(sandbox.z, 3);

  assert.throws(() => new vm.Script("export const = ;"), SyntaxError);
  assert.throws(
    () => new vm.Script("import x from 'z'"),
    SyntaxError,
    "Script 不支持静态 import（Node 也是）",
  );
  assert.throws(() => new vm.Script("import.meta"), SyntaxError);
  assert.equal(new vm.Script("1 + 1").createCachedData() instanceof Uint8Array, true);
});

test("Script：语法错误带源码行 + caret（cordis 沙箱诊断依赖这个 stack 形态）", () => {
  assert.throws(
    () => new vm.Script("const = 1"),
    (error) => {
      assert.equal(error.name, "SyntaxError");
      assert.match(error.stack ?? "", /^const = 1$/m);
      assert.match(error.stack ?? "", /\^/);
      assert.match(error.stack ?? "", /\nSyntaxError: /);
      return true;
    },
  );
});

test("Script：importModuleDynamically 回调被执行（含 attributes / referrer）", async () => {
  const context = vm.createContext({});
  const dependency = new vm.SyntheticModule(
    ["value"],
    function () {
      this.setExport("value", 7);
    },
    { context },
  );
  await dependency.evaluate();

  const calls = [];
  const script = new vm.Script("import('dep', { with: { type: 'json' } }).then(ns => ns.value)", {
    filename: "/tmp/dyn-script.js",
    importModuleDynamically: async (specifier, referrer, attributes, phase) => {
      calls.push({ specifier, referrer, attributes, phase });
      return dependency;
    },
  });
  assert.equal(await script.runInContext(context), 7);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].specifier, "dep");
  assert.equal(calls[0].referrer, script, "Node 把 Script 本身作为 callbackReferrer");
  assert.equal(calls[0].phase, "evaluation");
  assert.deepEqual({ ...calls[0].attributes }, { type: "json" });
});

test("Script：没有 importModuleDynamically 时动态 import 报 Node 的 code", async () => {
  const script = new vm.Script("import('x').then(ns => ns)");
  await assert.rejects(script.runInContext(vm.createContext({})), (error) => {
    assert.equal(error.code, "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING");
    return true;
  });
});

test("Script：回调返回非 Module 时报 ERR_VM_MODULE_NOT_MODULE（同 Node）", async () => {
  const script = new vm.Script("import('x')", { importModuleDynamically: () => ({ value: 1 }) });
  await assert.rejects(script.runInContext(vm.createContext({})), (error) => {
    assert.equal(error.code, "ERR_VM_MODULE_NOT_MODULE");
    return true;
  });
});

test("compileFunction：参数/返回值、静态 import 报错、sourceURL 进栈", () => {
  const add = vm.compileFunction("return a + b;", ["a", "b"]);
  assert.equal(add(2, 3), 5);
  assert.throws(() => vm.compileFunction("import x from 'z'; return x", []), SyntaxError);

  const boom = vm.compileFunction("throw new Error('boom')", [], {
    filename: "/tmp/ptc-program.js",
  });
  assert.throws(boom, (error) => {
    assert.match(error.stack ?? "", /ptc-program\.js/);
    return true;
  });
});

test("compileFunction：importModuleDynamically 回调注入", async () => {
  const dependency = new vm.SyntheticModule(["v"], function () {
    this.setExport("v", 41);
  });
  await dependency.evaluate();
  const calls = [];
  const fn = vm.compileFunction("return import('y').then(ns => ns.v + 1)", [], {
    filename: "/tmp/cf.js",
    importModuleDynamically: (specifier, referrer) => {
      calls.push([specifier, typeof referrer]);
      return dependency;
    },
  });
  assert.equal(await fn(), 42);
  assert.deepEqual(calls, [["y", "function"]]);
});

test("compileFunction/Script：USE_MAIN_CONTEXT_DEFAULT_LOADER 走原生 URL import 与加载器钩子", async () => {
  const load = vm.compileFunction("return import(url).then(ns => ns.value)", ["url"], {
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  });
  assert.equal(await load("data:text/javascript,export const value = 42"), 42);

  // 运行时可以用全局钩子接真实 module-loader；钩子返回带 Module tag 的命名空间即可。
  const namespace = Object.defineProperty({ value: 9 }, Symbol.toStringTag, { value: "Module" });
  globalThis.__dshwebVmDefaultImport = async (specifier, options) => {
    assert.equal(specifier, "dsh:virtual");
    assert.deepEqual(Object.keys(options.attributes), []);
    return namespace;
  };
  try {
    assert.equal(
      await vm.runInThisContext("import('dsh:virtual').then(ns => ns.value)", {
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      }),
      9,
    );
  } finally {
    delete globalThis.__dshwebVmDefaultImport;
  }

  // 没有钩子时裸说明符给明确错误，不伪造成功。
  await assert.rejects(
    vm.runInThisContext("import('bare-specifier')", {
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    }),
    (error) => {
      assert.equal(error.code, "ERR_VM_DEFAULT_LOADER_UNAVAILABLE");
      return true;
    },
  );
});

test("SourceTextModule：A→B(TLA)→C 的链接、命名空间与求值顺序", async () => {
  const order = [];
  const context = vm.createContext({
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    order,
  });
  const moduleC = new vm.SourceTextModule("order.push('C'); export const c = 'c';", {
    context,
    identifier: "C",
  });
  const moduleB = new vm.SourceTextModule(
    "import { c } from 'C'; order.push('B-start'); await wait(3); order.push('B-end'); export const b = 'b' + c;",
    { context, identifier: "B" },
  );
  const moduleA = new vm.SourceTextModule(
    "import { b } from 'B'; order.push('A'); export const a = 'a' + b;",
    { context, identifier: "A" },
  );
  const byIdentifier = { A: moduleA, B: moduleB, C: moduleC };

  assert.equal(moduleA.status, "unlinked");
  assert.equal(moduleA.identifier, "A");
  assert.equal(moduleA.context, context.sandbox ?? context, "module.context 就是传入的 context");
  assert.deepEqual(
    moduleA.moduleRequests.map((request) => request.specifier),
    ["B"],
  );
  assert.deepEqual([...moduleA.dependencySpecifiers], ["B"]);
  assert.equal(moduleB.hasTopLevelAwait(), true);
  assert.equal(moduleA.hasTopLevelAwait(), false);
  assert.throws(
    () => moduleA.namespace,
    (error) => error.code === "ERR_VM_MODULE_STATUS",
  );

  const linkerCalls = [];
  await moduleA.link((specifier, referrer, extra) => {
    linkerCalls.push([specifier, referrer.identifier, Object.keys(extra)]);
    return byIdentifier[specifier];
  });
  assert.deepEqual(linkerCalls, [
    ["B", "A", ["attributes", "assert"]],
    ["C", "B", ["attributes", "assert"]],
  ]);
  assert.deepEqual(
    [moduleA.status, moduleB.status, moduleC.status],
    ["linked", "linked", "linked"],
  );

  // 链接后、求值前：本地导出处于 TDZ（Node 同样抛 ReferenceError）。
  assert.throws(() => moduleA.namespace.a, ReferenceError);
  assert.throws(() => moduleA.namespace.a.message, ReferenceError);
  assert.deepEqual(Object.keys(moduleA.namespace), ["a"]);

  await moduleA.evaluate();
  assert.equal(moduleA.status, "evaluated");
  assert.equal(moduleB.status, "evaluated");
  assert.equal(moduleA.namespace.a, "abc");
  assert.equal(moduleB.namespace.b, "bc");
  assert.equal(moduleC.namespace.c, "c");
  assert.deepEqual(order, ["C", "B-start", "B-end", "A"], "TLA 依赖先求值完，再求值 importer");
  assert.equal(moduleA.hasAsyncGraph(), true);
  // 重复 evaluate 是 resolved promise。
  await moduleA.evaluate();
});

test("SourceTextModule：循环依赖按 ESM 给 TDZ 错误而不是死锁", async () => {
  const context = vm.createContext({});
  const moduleA = new vm.SourceTextModule(
    "import { b } from 'eb'; export const a = 1; export const fromB = b;",
    { context, identifier: "ea" },
  );
  const moduleB = new vm.SourceTextModule(
    "import { fromB } from 'ea'; export const b = fromB + 1;",
    { context, identifier: "eb" },
  );
  await moduleA.link((specifier) => (specifier === "eb" ? moduleB : moduleA));
  const timeout = new Promise((resolve) => setTimeout(() => resolve("timeout"), 1000).unref?.());
  const outcome = await Promise.race([
    moduleA.evaluate().then(
      () => "resolved",
      (error) => error,
    ),
    timeout,
  ]);
  assert.notEqual(outcome, "timeout", "循环依赖不能死锁");
  assert.equal(outcome.name, "ReferenceError");
  assert.match(outcome.message, /Cannot access 'fromB' before initialization/);
  assert.equal(moduleA.status, "errored");
  assert.equal(moduleB.status, "errored");
  assert.equal(moduleA.error, outcome);
});

test("SourceTextModule：函数互引的循环依赖可以正常工作（活绑定）", async () => {
  const context = vm.createContext({});
  const moduleA = new vm.SourceTextModule(
    "import { b } from 'wb'; export const a = 'A'; export function getB() { return b; }",
    { context, identifier: "wa" },
  );
  const moduleB = new vm.SourceTextModule(
    "import { getB } from 'wa'; export const b = 'B'; export function callA() { return getB(); }",
    { context, identifier: "wb" },
  );
  await moduleA.link((specifier) => (specifier === "wb" ? moduleB : moduleA));
  await moduleA.evaluate();
  assert.equal(moduleA.namespace.a, "A");
  assert.equal(moduleB.namespace.callA(), "B");
});

test("SourceTextModule：活绑定 / re-export / export * / export * as / default", async () => {
  const context = vm.createContext({});
  const live = new vm.SourceTextModule(
    "export let n = 1; export function bump() { n += 1; } export default 'D'; export const extra = 'E';",
    { context, identifier: "live" },
  );
  const consumer = new vm.SourceTextModule(
    [
      "import { n } from 'live';",
      "import * as ns from 'live';",
      "export function readN() { return n; }",
      "export { n as n2 };",
      "export * from 'live';",
      "export * as liveNs from 'live';",
      "export { default } from 'live';",
    ].join("\n"),
    { context, identifier: "consumer" },
  );
  await consumer.link((specifier) => {
    assert.equal(specifier, "live");
    return live;
  });
  await consumer.evaluate();

  assert.equal(consumer.namespace.n2, 1);
  live.namespace.bump();
  assert.equal(consumer.namespace.n2, 2, "import 是活绑定");
  assert.equal(consumer.namespace.readN(), 2);
  assert.equal(consumer.namespace.extra, "E");
  assert.equal(consumer.namespace.default, "D");
  assert.deepEqual(Object.keys(consumer.namespace.liveNs).sort(), [
    "bump",
    "default",
    "extra",
    "n",
  ]);

  // 命名空间形态：null 原型、不可扩展、@@toStringTag = Module、属性只读。
  const namespace = consumer.namespace;
  assert.equal(Object.getPrototypeOf(namespace), null);
  assert.equal(Object.isExtensible(namespace), false);
  assert.equal(Object.prototype.toString.call(namespace), "[object Module]");
  assert.throws(() => {
    "use strict";
    namespace.n2 = 3;
  }, TypeError);
});

test("SyntheticModule：构造即 linked、setExport、求值、可作依赖", async () => {
  const context = vm.createContext({});
  const synthetic = new vm.SyntheticModule(
    ["a", "b"],
    function () {
      this.setExport("a", 1);
      this.setExport("b", 2);
    },
    { context, identifier: "syn" },
  );
  assert.equal(synthetic.status, "linked", "Node 24 在构造时就实例化 SyntheticModule");
  assert.deepEqual(Object.keys(synthetic.namespace), ["a", "b"]);
  assert.equal(synthetic.namespace.a, undefined);

  await synthetic.evaluate();
  assert.equal(synthetic.status, "evaluated");
  assert.equal(synthetic.namespace.a, 1);
  synthetic.setExport("a", 5);
  assert.equal(synthetic.namespace.a, 5);
  assert.equal(
    synthetic.link(() => null),
    undefined,
    "SyntheticModule.link 是 no-op",
  );

  const importer = new vm.SourceTextModule("import { a } from 'syn'; export const out = a * 2;", {
    context,
    identifier: "importer",
  });
  await importer.link(() => synthetic);
  await importer.evaluate();
  assert.equal(importer.namespace.out, 10);

  assert.throws(() => new vm.SyntheticModule(["x", "x"], () => {}), /unique/);
  assert.throws(
    () => synthetic.setExport("nope", 1),
    (error) => error.code === "ERR_INVALID_ARG_VALUE",
  );
});

test("linkRequests + instantiate：PTC 的交错链接路径", async () => {
  const context = vm.createContext({});
  const dependency = new vm.SourceTextModule("export const v = 3;", { context, identifier: "dep" });
  const root = new vm.SourceTextModule("import { v } from 'dep'; export const out = v * 2;", {
    context,
    identifier: "root",
  });
  assert.equal(root.moduleRequests.length, 1);
  root.linkRequests([dependency]);
  assert.equal(
    root.status,
    "unlinked",
    "linkRequests 之后还要显式 instantiate（PTC 检查这个状态）",
  );
  dependency.instantiate();
  root.instantiate();
  assert.equal(root.status, "linked");
  await root.evaluate();
  assert.equal(root.namespace.out, 6);
});

test("import.meta 与模块内动态 import", async () => {
  const context = vm.createContext({});
  const synthetic = new vm.SyntheticModule(
    ["answer"],
    function () {
      this.setExport("answer", 99);
    },
    { context },
  );
  await synthetic.evaluate();
  const module = new vm.SourceTextModule(
    "export const metaUrl = import.meta.url; export async function go() { const ns = await import('synth'); return ns.answer; }",
    {
      context,
      identifier: "dyn",
      initializeImportMeta(meta) {
        meta.url = "file:///dyn.mjs";
      },
      importModuleDynamically: async (specifier) => {
        assert.equal(specifier, "synth");
        return synthetic;
      },
    },
  );
  await module.link(() => {
    throw new Error("no static deps");
  });
  await module.evaluate();
  assert.equal(module.namespace.metaUrl, "file:///dyn.mjs");
  assert.equal(await module.namespace.go(), 99);
});

test("链接器校验：异步 linker、抛错、非 Module、跨 context、缺具名导出", async () => {
  const context = vm.createContext({});
  const otherContext = vm.createContext({});
  const dependency = new vm.SyntheticModule(
    ["v"],
    function () {
      this.setExport("v", 1);
    },
    { context },
  );

  const asyncLinked = new vm.SourceTextModule("import { v } from 'dep'; export const out = v;", {
    context,
  });
  await asyncLinked.link(async () => dependency);
  await asyncLinked.evaluate();
  assert.equal(asyncLinked.namespace.out, 1);

  const throwing = new vm.SourceTextModule("import { v } from 'dep'; export const out = v;", {
    context,
  });
  await assert.rejects(
    throwing.link(() => {
      throw new Error("cannot resolve");
    }),
    /cannot resolve/,
  );
  assert.equal(throwing.status, "errored");
  assert.equal(throwing.error.message, "cannot resolve");

  const nonModule = new vm.SourceTextModule("import { v } from 'dep'; export const out = v;", {
    context,
  });
  await assert.rejects(
    nonModule.link(() => ({})),
    (error) => error.code === "ERR_VM_MODULE_NOT_MODULE",
  );

  const crossContext = new vm.SourceTextModule("import { v } from 'dep'; export const out = v;", {
    context,
  });
  const otherDep = new vm.SyntheticModule(
    ["v"],
    function () {
      this.setExport("v", 1);
    },
    { context: otherContext },
  );
  await assert.rejects(
    crossContext.link(() => otherDep),
    (error) => error.code === "ERR_VM_MODULE_DIFFERENT_CONTEXT",
  );

  const badImport = new vm.SourceTextModule(
    "import { nope } from 'dep'; export const out = nope;",
    { context },
  );
  await assert.rejects(
    badImport.link(() => dependency),
    (error) => {
      assert.equal(error.name, "SyntaxError");
      assert.match(error.message, /does not provide an export named 'nope'/);
      return true;
    },
  );

  const relink = new vm.SourceTextModule("export const x = 1;", { context });
  await relink.link(() => {
    throw new Error("no deps");
  });
  await assert.rejects(
    relink.link(() => null),
    (error) => error.code === "ERR_VM_MODULE_ALREADY_LINKED",
  );

  const unlinked = new vm.SourceTextModule("export const x = 1;", { context });
  await assert.rejects(unlinked.evaluate(), (error) => error.code === "ERR_VM_MODULE_STATUS");
  assert.throws(() => new vm.Module(), TypeError, "Module 不是构造器（同 Node）");
});

test("realm 盾：globalThis.Object 上的 defineProperty 只落在沙箱里", () => {
  const prelude = `(hostIntrinsics) => {
    "use strict";
    const ordinary = Function.prototype[Symbol.hasInstance];
    for (const name of Object.keys(hostIntrinsics)) {
      const VmCtor = globalThis[name];
      const HostCtor = hostIntrinsics[name];
      if (typeof VmCtor !== "function" || typeof HostCtor !== "function") continue;
      Object.defineProperty(VmCtor, Symbol.hasInstance, {
        value: (instance) => ordinary.call(VmCtor, instance) || ordinary.call(HostCtor, instance),
        configurable: true,
      });
    }
  }`;
  const context = vm.createContext({});
  const patch = vm.runInContext(prelude, context);
  const hostIntrinsics = {
    Object,
    Array,
    Function,
    Error,
    TypeError,
    RangeError,
    SyntaxError,
    Promise,
    RegExp,
    Date,
    Map,
    Set,
  };
  const before = hostIntrinsics.Object.hasOwnProperty(Symbol.hasInstance);
  patch(hostIntrinsics);
  assert.equal(
    hostIntrinsics.Object.hasOwnProperty(Symbol.hasInstance),
    before,
    "宿主 Object 不能被改",
  );
  assert.equal(
    vm.runInContext("Object.hasOwn(globalThis.Object, Symbol.hasInstance)", context),
    true,
  );
  assert.equal(vm.runInContext("[] instanceof Array && [] instanceof Object", context), true);
});
