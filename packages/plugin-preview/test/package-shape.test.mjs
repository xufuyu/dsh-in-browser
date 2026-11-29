/**
 * `@dshweb/preview` 的包形状测试：不加载 DOM，只断言 DSH 加载契约要求的元数据。
 * `dsh.client` / `exports["./client"]` / `main` 任何一个写错，表现都是 Loader 那一行
 * import 失败或整页报 "client bundle not found"，错误离原因很远，所以在这里钉死。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "..");
const manifest = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));

test("package.json：DSH client 插件契约字段齐全", () => {
  assert.equal(manifest.name, "@dshweb/preview");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.main, "lib/index.js");
  assert.equal(manifest.exports["."], "./lib/index.js");
  assert.equal(manifest.exports["./client"], "./lib/client.js");
  assert.equal(manifest.exports["./package.json"], "./package.json");
  // dsh-client-modules 只把 platform === 'web' 的包计入浏览器 roster。
  assert.equal(manifest.dsh.client.platform, "web");
  // bundle patch 声明（按普通 bundle 安装时用）。
  assert.equal(manifest.dsh.bundle.patch, "cordis.patch.yml");
  // 文件真的存在（exports 写错时 Node 解析要到最后才报）。
  assert.ok(existsSync(join(PKG, "lib", "index.js")));
  assert.ok(existsSync(join(PKG, "lib", "client.js")));
});

test("lib/index.js：Node 半边是合法 ESM 且导出 apply", async () => {
  const mod = await import(pathToFileURL(join(PKG, "lib", "index.js")).href);
  assert.equal(typeof mod.apply, "function");
  assert.equal(mod.name, "dshweb-preview");
});

test("lib/client.js：经典脚本 + __ModuleLoader__ 注册签名 + id 与包名一致", () => {
  const source = readFileSync(join(PKG, "lib", "client.js"), "utf8");
  // image:blob 的构建期降级按这两个条件识别经典脚本（见 module-index.ts），缺一不可。
  assert.ok(source.includes("window.__ModuleLoader__.load("));
  assert.match(source, /id:\s*'@dshweb\/preview'/u);
  // 必须是脚本而不是 ESM（写成 import/export 页面上直接语法错）。
  assert.ok(!/^\s*(?:import|export)\s/mu.test(source));
  // 只允许 require 平台 seed 表里的模块：本插件只 require('react')。
  const required = [...source.matchAll(/require\(\s*'([^']+)'\s*\)/gu)].map((match) => match[1]);
  assert.deepEqual([...new Set(required)], ["react"]);
});

test("patch 文件：overlay 用绝对路径，bundle patch 用包名", () => {
  const overlay = readFileSync(join(PKG, "dshweb-preview.patch.yml"), "utf8");
  assert.match(overlay, /^-\s*insert:/mu);
  assert.match(overlay, /name:\s*\/opt\/dsh\/node_modules\/@dshweb\/preview\/lib\/index\.js/u);
  assert.match(overlay, /id:\s*dshweb-preview/u);
  const bundle = readFileSync(join(PKG, "cordis.patch.yml"), "utf8");
  assert.match(bundle, /^-\s*insert:/mu);
  assert.match(bundle, /name:\s*["']@dshweb\/preview["']/u);
});

test("image 装配产物（image:build 之后）包含插件与 overlay patch", (t) => {
  const nodeModules = join(PKG, "..", "image", "dist", "image", "node_modules");
  if (!existsSync(nodeModules)) {
    t.skip("还没有 dist/image/node_modules（先跑 pnpm image:build）");
    return;
  }
  const pkgDir = join(nodeModules, "@dshweb", "preview");
  if (!existsSync(pkgDir)) {
    t.skip("还没有 image:build 的 @dshweb/preview 产物（先跑 pnpm image:build）");
    return;
  }
  for (const relative of [
    "package.json",
    "lib/index.js",
    "lib/client.js",
    "cordis.patch.yml",
    "README.md",
  ]) {
    assert.ok(existsSync(join(pkgDir, relative)), `镜像里缺 @dshweb/preview/${relative}`);
  }
  assert.ok(
    existsSync(join(PKG, "..", "image", "dist", "image", "dshweb", "preview.patch.yml")),
    "镜像里缺 dshweb/preview.patch.yml（启动 overlay patch）",
  );
  // 测试目录不进镜像（extras 的 copyPackageDir 过滤）。
  assert.ok(!existsSync(join(pkgDir, "test")), "镜像里不应有 test/");
});
