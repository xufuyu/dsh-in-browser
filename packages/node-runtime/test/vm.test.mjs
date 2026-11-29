/**
 * `node:vm` 最小实现：沙箱作用域 + 补全值 + realm 语义 + 模块 API。
 *
 * 细节用例在 vm-shim.test.mjs（直接 import src/vm-shim.ts）；这里验证的是完整运行时接线：
 * `node:vm` 覆盖模块真的把 createVmShim() 的 API 暴露出来了。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createNodeRuntime } from "../src/index.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));
const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform },
});

test("runInNewContext：补全值与沙箱写入", () => {
  const vm = runtime.require("node:vm");
  assert.equal(vm.runInNewContext("x + 1", { x: 41 }), 42);
  const sandbox = { y: 1 };
  vm.runInNewContext("y = y + 1; z = 3;", sandbox);
  assert.equal(sandbox.y, 2);
  assert.equal(sandbox.z, 3);
});

test("Script + createContext + isContext", () => {
  const vm = runtime.require("node:vm");
  const context = vm.createContext({ n: 21 });
  assert.equal(vm.isContext(context), true);
  assert.equal(vm.isContext({}), false);
  assert.equal(new vm.Script("n * 2").runInContext(context), 42);
});

test("realm：globalThis 是沙箱全局，不泄漏宿主全局", () => {
  const vm = runtime.require("node:vm");
  const sandbox = {};
  const context = vm.createContext(sandbox);
  const realm = new vm.Script("globalThis").runInContext(context);
  assert.equal(typeof realm, "object");
  assert.equal(vm.runInContext("this === globalThis", context), true);
  assert.equal(vm.runInContext("typeof process", context), "undefined");
  vm.runInContext("globalThis.marker = 1", context);
  assert.equal(sandbox.marker, 1);
});

test("runInThisContext 与 compileFunction", () => {
  const vm = runtime.require("node:vm");
  assert.equal(vm.runInThisContext("1 + 2"), 3);
  const fn = vm.compileFunction("return a + b;", ["a", "b"]);
  assert.equal(fn(2, 3), 5);
});

test("SourceTextModule / SyntheticModule / Module 可用（最小链接器）", async () => {
  const vm = runtime.require("node:vm");
  assert.equal(typeof vm.Module, "function");
  assert.equal(typeof vm.SourceTextModule, "function");
  assert.equal(typeof vm.SyntheticModule, "function");

  const context = vm.createContext({});
  const dependency = new vm.SyntheticModule(
    ["value"],
    function () {
      this.setExport("value", 42);
    },
    { context },
  );
  const root = new vm.SourceTextModule(
    "import { value } from 'dep'; export const out = value + 1;",
    {
      context,
      identifier: "root",
    },
  );
  await root.link(() => dependency);
  await root.evaluate();
  assert.equal(root.status, "evaluated");
  assert.equal(root.namespace.out, 43);

  // Script 内的动态 import 走 importModuleDynamically 回调。
  const script = new vm.Script("import('dep').then(ns => ns.value)", {
    importModuleDynamically: () => dependency,
  });
  assert.equal(await script.runInContext(context), 42);
});
