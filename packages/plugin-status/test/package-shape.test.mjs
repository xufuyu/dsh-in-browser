/**
 * `@dshweb/status` 的包形状测试：不加载 DOM，只断言 DSH 加载契约要求的元数据。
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
const REPO = join(PKG, "..", "..");
const manifest = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));

test("package.json：DSH client 插件契约字段齐全", () => {
  assert.equal(manifest.name, "@dshweb/status");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.main, "lib/index.js");
  // Node 半边入口与浏览器半边入口都必须能被 exports 解析到。
  assert.equal(manifest.exports["."], "./lib/index.js");
  assert.equal(manifest.exports["./client"], "./lib/client.js");
  assert.equal(manifest.exports["./package.json"], "./package.json");
  // dsh-client-modules 只把 platform === 'web' 的包计入浏览器 roster。
  assert.equal(manifest.dsh.client.platform, "web");
  // 文件真的存在（exports 写错时 Node 解析要到最后才报）。
  assert.ok(existsSync(join(PKG, "lib", "index.js")));
  assert.ok(existsSync(join(PKG, "lib", "client.js")));
});

test("lib/index.js：Node 半边是合法 ESM 且导出 apply", async () => {
  const mod = await import(pathToFileURL(join(PKG, "lib", "index.js")).href);
  assert.equal(typeof mod.apply, "function");
});

test("lib/client.js：经典脚本 + __ModuleLoader__ 注册签名 + id 与包名一致", () => {
  const source = readFileSync(join(PKG, "lib", "client.js"), "utf8");
  // image:blob 的构建期降级按这两个条件识别经典脚本（见 module-index.ts），
  // 缺一不可：client.js 这个名字 + window.__ModuleLoader__.load( 签名。
  assert.ok(source.includes("window.__ModuleLoader__.load("));
  assert.match(source, /id:\s*'@dshweb\/status'/);
  // 必须是脚本而不是 ESM（写成 import/export 页面上直接语法错）。
  assert.ok(!/^\s*(?:import|export)\s/mu.test(source));
});

test("patch 文件：overlay 用绝对路径，bundle patch 用包名", () => {
  const overlay = readFileSync(join(PKG, "dshweb-status.patch.yml"), "utf8");
  assert.match(overlay, /^-\s*insert:/mu);
  assert.match(overlay, /name:\s*\/opt\/dsh\/node_modules\/@dshweb\/status\/lib\/index\.js/u);
  const bundle = readFileSync(join(PKG, "cordis.patch.yml"), "utf8");
  assert.match(bundle, /^-\s*insert:/mu);
  assert.match(bundle, /name:\s*["']@dshweb\/status["']/u);
  // 两者都要有唯一 id，避免 patch 里出现匿名行（Loader 会按 id 定位）。
  assert.match(overlay, /id:\s*dshweb-status/u);
});

test("image 装配产物（image:build 之后）包含插件与 overlay patch", (t) => {
  const nodeModules = join(REPO, "packages", "image", "dist", "image", "node_modules");
  if (!existsSync(nodeModules)) {
    t.skip("还没有 dist/image/node_modules（先跑 pnpm image:build）");
    return;
  }
  const pkgDir = join(nodeModules, "@dshweb", "status");
  for (const relative of [
    "package.json",
    "lib/index.js",
    "lib/client.js",
    "cordis.patch.yml",
    "README.md",
  ]) {
    assert.ok(existsSync(join(pkgDir, relative)), `镜像里缺 @dshweb/status/${relative}`);
  }
  assert.ok(
    existsSync(join(REPO, "packages", "image", "dist", "image", "dshweb", "status.patch.yml")),
    "镜像里缺 dshweb/status.patch.yml（启动 overlay patch）",
  );
});
