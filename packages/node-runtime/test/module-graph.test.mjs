/**
 * 构建期模块图（树容器 v3）：编码/解析往返、加载器命中、安装根规则。
 * 模块图让加载器一步拿到依赖目标；安装根规则让 `require.resolve.paths()` 不把安装根之上的候选交给调用方。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  createOverlayFsHost,
  createTreeFsHost,
  encodeTreeBlob,
  parseTreeBlob,
  TREE_VERSION,
} from "../src/fs-tree.ts";
import { createNodeRuntime } from "../src/index.ts";
import { ModuleLoader } from "../src/module-loader.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));
const runtime = createNodeRuntime({
  parts: { index, bytes },
  // 镜像树是 linux 布局；用 win32 的 path 语义拼出来的 `/opt/dsh/...` 会带反斜杠。
  process: { version: index.version, platform: "linux", cwd: () => "/opt/dsh" },
});

const encoder = new TextEncoder();
const text = (value) => encoder.encode(value);
const file = (path, content, format) => ({
  path,
  type: "f",
  mode: 0o644,
  size: text(content).byteLength,
  mtimeMs: 1_700_000_000_000,
  compressed: gzipSync(text(content)),
  ...(format === undefined ? {} : { format }),
});

/** 两个包 a → b 的树；c 声明了镜像里不存在的 missing。 */
const records = [
  { path: "node_modules", type: "d", mode: 0o755, size: 0, mtimeMs: 1 },
  { path: "node_modules/a", type: "d", mode: 0o755, size: 0, mtimeMs: 1 },
  { path: "node_modules/b", type: "d", mode: 0o755, size: 0, mtimeMs: 1 },
  { path: "node_modules/c", type: "d", mode: 0o755, size: 0, mtimeMs: 1 },
  file("node_modules/a/package.json", '{"name":"a","main":"index.js"}', "json"),
  file("node_modules/a/index.js", 'module.exports = require("b");\n', "cjs"),
  file("node_modules/b/package.json", '{"name":"b","main":"index.js"}', "json"),
  file("node_modules/b/index.js", "module.exports = 42;\n", "cjs"),
  file("node_modules/c/package.json", '{"name":"c","main":"index.js"}', "json"),
  file("node_modules/c/index.js", 'module.exports = require("missing");\n', "cjs"),
  // 未在清单里声明的依赖（undeclared）：必须回落到常规搜索链。
  file("node_modules/c/fallback.js", 'module.exports = require("b");\n', "cjs"),
];

/** 与 `buildModuleGraph` 同构的编码（字符串表 + 索引）。 */
const graphData = {
  root: "/opt/dsh",
  str: [
    "a",
    "node_modules/a",
    "b",
    "node_modules/b",
    "c",
    "node_modules/c",
    "missing",
    "node_modules",
  ],
  pk: [
    [0, 1],
    [2, 3],
    [4, 5],
  ],
  roots: [7],
  deps: [
    [1, [[2, 3]]],
    [5, [[6, -1]]],
  ],
  stats: { packages: 3, ambiguous: 0, dependencies: 1, missing: 1 },
};

const volume = parseTreeBlob(encodeTreeBlob(records, graphData));
const tree = createTreeFsHost(volume, "/opt/dsh");

const createLoader = () =>
  new ModuleLoader({
    fs: tree,
    path: runtime.require("node:path"),
    als: runtime.als,
    builtinRequire: runtime.require,
    process: runtime.process,
    tree: { mountPath: "/opt/dsh", volume },
  });

test("容器 v3 往返：模块图解析成 Map，索引/目录/依赖边都对得上", () => {
  assert.equal(volume.version, TREE_VERSION);
  assert.notEqual(volume.graph, undefined);
  assert.equal(volume.graph.installRoot, "/opt/dsh");
  assert.equal(volume.graph.packages.get("a"), "node_modules/a");
  assert.equal(volume.graph.packages.get("b"), "node_modules/b");
  assert.deepEqual([...volume.graph.packageRoots], ["node_modules"]);
  assert.equal(volume.graph.dependencies.get("node_modules/a").get("b"), "node_modules/b");
  assert.equal(volume.graph.dependencies.get("node_modules/c").get("missing"), null);
});

test("没有模块图的容器仍能解析（v2/v1 兼容）：graph 为 undefined", () => {
  const legacy = parseTreeBlob(encodeTreeBlob(records));
  assert.equal(legacy.graph, undefined);
  assert.equal(legacy.files, volume.files);
});

test("模块图命中：裸说明符直接拿目标，不沿搜索链探测", () => {
  const loader = createLoader();
  assert.equal(loader.requireFrom("/opt/dsh/node_modules/a/index.js", "b"), 42);
  assert.equal(loader.stats.graphHits, 1);
  // 同样的解析走缓存后不会触发。
  assert.equal(loader.requireFrom("/opt/dsh/node_modules/a/index.js", "b"), 42);
});

test("模块图证明镜像里没有的依赖：立即 MODULE_NOT_FOUND（不探测）", () => {
  const loader = createLoader();
  assert.throws(
    () => loader.requireFrom("/opt/dsh/node_modules/c/index.js", "missing"),
    (error) => error.code === "MODULE_NOT_FOUND",
  );
  assert.equal(loader.stats.graphMisses, 1);
});

test("清单未覆盖的解析回落到常规搜索链（行为不变）", () => {
  const loader = createLoader();
  // `b` 不在 c 的声明依赖里（清单没有这条边）：常规搜索链仍然找得到。
  assert.equal(loader.requireFrom("/opt/dsh/node_modules/c/fallback.js", "b"), 42);
  assert.equal(loader.stats.graphHits, 0);
});

test("require.resolve.paths：安装根之上的候选不返回给调用方", () => {
  const loader = createLoader();
  const paths = loader.searchPaths("/opt/dsh/node_modules/a/index.js");
  assert.deepEqual(paths, ["/opt/dsh/node_modules"]);
});

test("挂载链祖先目录由树宿主回答（Node 的 JS realpathSync 会逐段 lstat /opt）", () => {
  assert.equal(tree.stat("/opt", true).mode & 0o170000, 0o040000);
  assert.equal(tree.stat("/", false).mode & 0o170000, 0o040000);
  assert.equal(tree.realpath("/opt"), "/opt");
  assert.deepEqual(tree.readdir("/opt"), [{ name: "dsh", type: 2 }]);
  // 祖先下面、挂载点之外的路径不归树管：仍然路由到 base。
  let baseCalls = 0;
  const base = new Proxy(
    {},
    {
      get() {
        return () => {
          baseCalls += 1;
          throw Object.assign(new Error("ENOENT: stat '/opt/node_modules'"), { code: "ENOENT" });
        };
      },
    },
  );
  const overlay = createOverlayFsHost("/opt/dsh", tree, base);
  assert.equal(overlay.stat("/opt", true).mode & 0o170000, 0o040000);
  assert.equal(baseCalls, 0, "祖先目录不能发给 capd");
  assert.throws(
    () => overlay.stat("/opt/node_modules", true),
    (error) => error.code === "ENOENT",
  );
  assert.equal(baseCalls, 1, "祖先下的其它路径仍走真实宿主");
});
