/**
 * cordis/HMR 需要的两份 Node 形状：
 *   - `loadCache`：Node 24 的 `LoadCache`（URL → `{ module: job }`），job 带
 *     `getStatus()`/`getNamespace()`/`linked`；
 *   - `require.cache`：加载器真实缓存的对象视图（枚举 + `delete` 逐出）。
 *
 * 没有这两样，`dsh-hmr` 的 `hasEsmCache()` 为假 → 插件启用/停用只能"重启生效"。
 */
import assert from "node:assert/strict";
import * as hostFs from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createNodeAddonShim } from "../src/addon-shim.ts";
import { createCapdFsHost } from "../src/fs-capd.ts";
import { createNodeRuntime } from "../src/index.ts";
import { ModuleLoader, toFileUrl } from "../src/module-loader.ts";
import { createHostTransport } from "./host-fs.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(hostFs.readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(hostFs.readFileSync(join(vendor, "node-lib.bundle")));

const createHarness = () => {
  const fsHost = createCapdFsHost(createHostTransport());
  const runtime = createNodeRuntime({
    parts: { index, bytes },
    process: { version: index.version, platform: process.platform, cwd: () => process.cwd() },
    fs: fsHost,
  });
  const loader = new ModuleLoader({
    fs: fsHost,
    path: runtime.require("node:path"),
    als: runtime.als,
    builtinRequire: runtime.require,
    process: runtime.process,
  });
  runtime.setModuleLoader(loader);
  return { loader, runtime, shim: createNodeAddonShim(loader) };
};

const writeProject = (files) => {
  const dir = hostFs.mkdtempSync(join(tmpdir(), "dshweb-hmr-"));
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name);
    hostFs.mkdirSync(dirname(file), { recursive: true });
    hostFs.writeFileSync(file, content);
  }
  return dir;
};

const cascadedOf = (shim) => shim.loader.getOrInitializeCascadedLoader();

test("loadCache 按 Node 的 LoadCache 形状发布 ESM job（含依赖图）", () => {
  const dir = writeProject({
    "entry.mjs": `import { value } from "./dep.mjs";\nexport const out = value + 1;\n`,
    "dep.mjs": `export const value = 41;\n`,
  });
  try {
    const { loader, shim } = createHarness();
    const entry = join(dir, "entry.mjs");
    const exports = loader.load(entry);
    assert.equal(exports.out, 42);

    const entryUrl = toFileUrl(entry);
    const depUrl = toFileUrl(join(dir, "dep.mjs"));
    assert.ok(shim.loadCache.has(entryUrl), "入口必须进 loadCache");
    assert.ok(shim.loadCache.has(depUrl), "静态依赖也必须进 loadCache");

    const job = shim.loadCache.get(entryUrl).module;
    assert.equal(job.getStatus(), 4, "已求值的模块状态是 4");
    assert.equal(job.getNamespace().out, 42);
    // HMR 的两种读法都要成立：`job.getNamespace()` 与 `job.module.getNamespace()`。
    assert.equal(job.module.getNamespace().out, 42);
  } finally {
    hostFs.rmSync(dir, { recursive: true, force: true });
  }
});

test("linked 指向解析出来的依赖 job", async () => {
  const dir = writeProject({
    "entry.mjs": `import { value } from "./dep.mjs";\nexport const out = value + 1;\n`,
    "dep.mjs": `export const value = 41;\n`,
  });
  try {
    const { loader, shim } = createHarness();
    const entry = join(dir, "entry.mjs");
    loader.load(entry);
    const job = shim.loadCache.get(toFileUrl(entry)).module;
    const linked = await job.linked;
    assert.equal(linked.length, 1);
    assert.equal(linked[0].url, toFileUrl(join(dir, "dep.mjs")));
  } finally {
    hostFs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HMR 删掉 loadCache 条目后再 import：重新读文件（热替换生效）", async () => {
  const dir = writeProject({ "entry.mjs": `export const value = "old";\n` });
  try {
    const { loader, shim } = createHarness();
    const entry = join(dir, "entry.mjs");
    const url = toFileUrl(entry);
    const cascaded = cascadedOf(shim);
    assert.equal((await cascaded.import(url, undefined)).value, "old");

    hostFs.writeFileSync(entry, `export const value = "new";\n`);
    // dsh-hmr 的 evict() 只删 job cache 里的条目。
    shim.loadCache.delete(url);
    const reloaded = await cascaded.import(url, undefined);
    assert.equal(reloaded.value, "new", "逐出之后必须重新读文件，而不是拿旧模块");
  } finally {
    hostFs.rmSync(dir, { recursive: true, force: true });
  }
});

test("require.cache 是加载器缓存的对象视图：枚举 + delete 逐出", () => {
  const dir = writeProject({ "mod.cjs": `module.exports = { value: "old" };\n` });
  try {
    const { loader, runtime } = createHarness();
    const file = join(dir, "mod.cjs");
    const moduleNs = runtime.require("node:module");
    assert.equal(loader.load(file).value, "old");

    const cache = moduleNs.createRequire(file).cache;
    assert.ok(
      Object.keys(cache).includes(file),
      `cache keys: ${JSON.stringify(Object.keys(cache).slice(0, 5))}`,
    );

    hostFs.writeFileSync(file, `module.exports = { value: "new" };\n`);
    delete cache[file];
    assert.equal(loader.load(file).value, "new", "delete cache 条目之后必须重新读文件");
  } finally {
    hostFs.rmSync(dir, { recursive: true, force: true });
  }
});
