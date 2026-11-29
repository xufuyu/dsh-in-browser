/**
 * 运行时骨架的自测：直接跑 Node 的 `lib/path.js`。
 * 证明我们提供的是 Node 的运行环境而不是重写的标准库：断言 Node 语义（join/resolve/parse/relative），
 * 失败就说明 primordials / internalBinding / 加载器有缺口。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createNodeRuntime } from "../src/index.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));
const runtime = createNodeRuntime({ parts: { index, bytes }, process: { version: index.version } });

test("bundle 版本与运行时一致", () => {
  // process.version 与真实 Node 一样带 `v` 前缀；bundle 索引里是不带前缀的版本号。
  assert.equal(runtime.process.version, `v${index.version}`);
  assert.equal(runtime.process.versions.node, index.version);
  assert.ok(index.count > 300, `内建模块太少：${index.count}`);
});

test("node:path 的语义来自 Node 自己", () => {
  const path = runtime.require("node:path");
  assert.equal(path.join("/a", "b", "..", "c"), "/a/c");
  assert.equal(path.resolve("/a", "./b"), "/a/b");
  assert.equal(path.dirname("/a/b/c.txt"), "/a/b");
  assert.equal(path.extname("/a/b/c.txt"), ".txt");
  assert.equal(path.basename("/a/b/c.txt"), "c.txt");
  assert.deepEqual(path.parse("/a/b/c.txt"), {
    root: "/",
    dir: "/a/b",
    base: "c.txt",
    ext: ".txt",
    name: "c",
  });
  assert.equal(path.relative("/a/b", "/a/c"), "../c");
  assert.equal(path.posix.sep, "/");
  assert.equal(path.isAbsolute("/a"), true);
  assert.equal(path.isAbsolute("a"), false);
});

test("require 缓存与错误语义", () => {
  const first = runtime.require("node:path");
  const second = runtime.require("path");
  assert.equal(first, second);
  assert.throws(
    () => runtime.require("node:not-a-builtin"),
    (error) => error.code === "ERR_UNKNOWN_BUILTIN_MODULE",
  );
});
