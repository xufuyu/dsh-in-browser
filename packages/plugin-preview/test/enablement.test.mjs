/**
 * `@dshweb/preview` 的装配 + 启用链路验证：不启动 DSH，只按 DSH 自己的规则对
 * `packages/image/dist/image` 干跑一遍——读 overlay patch 的 `insert` 行、按
 * `anchorInsertedPluginNames()` 转成 `file:` URL、按 `locatePkgJson()/nearestPackage()`
 * 校验 `dsh.client.platform`、`exports["./client"]` 与经典脚本 id 是否落到真实文件。
 * 依赖 image:build 的产物，缺失时 skip。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "..");
const REPO = join(PKG, "..", "..");
const IMAGE = join(REPO, "packages", "image", "dist", "image");
const GUEST_ROOT = "/opt/dsh";
const require = createRequire(import.meta.url);

/** 输入树里的 js-yaml：和 app-boot 解析 patch 用的是同一份库/同一个 YAML 方言。 */
function loadYaml() {
  const candidates = [
    join(REPO, "packages", "image", "dsh", "node_modules", "js-yaml", "index.js"),
    join(REPO, "node_modules", "js-yaml", "index.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return require(candidate);
  }
  return undefined;
}

/** 模拟 dsh-client-modules 的 nearestPackage：从 file URL 的目录向上找 package.json。 */
function nearestPackage(fileUrl) {
  let dir = dirname(fileURLToPath(fileUrl));
  for (;;) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      const manifest = JSON.parse(readFileSync(candidate, "utf8"));
      if (typeof manifest.name === "string") return { dir, manifest };
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** 绝对 guest 路径（/opt/dsh/...）→ 宿主上的镜像路径。 */
function toHostPath(guestPath) {
  const relative = guestPath.startsWith(GUEST_ROOT)
    ? guestPath.slice(GUEST_ROOT.length)
    : guestPath;
  return join(IMAGE, relative);
}

test("装配产物：overlay patch 的 insert 行能按 DSH 规则解析到插件包", (t) => {
  const yaml = loadYaml();
  if (yaml === undefined) return t.skip("找不到 js-yaml（需要 DSH 输入树或根 node_modules）");
  const patchPath = join(IMAGE, "dshweb", "preview.patch.yml");
  if (!existsSync(patchPath))
    return t.skip("还没有 image:build 产物（缺 dshweb/preview.patch.yml）");

  const patches = yaml.load(readFileSync(patchPath, "utf8"));
  assert.ok(Array.isArray(patches), "patch 文件必须是顶层 YAML 数组");
  const inserted = patches.flatMap((patch) => patch.insert ?? []);
  const row = inserted.find((entry) => entry?.id === "dshweb-preview");
  assert.ok(row !== undefined, "overlay patch 必须插入 id=dshweb-preview 的行");
  assert.equal(typeof row.name, "string");
  assert.ok(
    row.name.startsWith(GUEST_ROOT + "/"),
    "overlay 行要用 guest 绝对路径，实际：" + row.name,
  );

  // app-boot 的 anchorInsertedPluginNames()：绝对路径 → file: URL。
  const hostEntry = toHostPath(row.name);
  assert.ok(existsSync(hostEntry), "镜像里没有 overlay 指向的入口文件：" + hostEntry);
  const fileUrl = pathToFileURL(hostEntry).href;

  // dsh-client-modules 的 locatePkgJson()（loader.internal 无 resolveSync 时的兜底分支）。
  const found = nearestPackage(fileUrl);
  assert.ok(found !== undefined, "从入口文件向上找不到 package.json");
  assert.equal(found.manifest.name, "@dshweb/preview");
  assert.equal(found.manifest.dsh?.client?.platform, "web");
  const clientExport = found.manifest.exports?.["./client"];
  assert.equal(typeof clientExport, "string", 'exports["./client"] 必须是字符串');
  const clientPath = join(found.dir, clientExport);
  assert.ok(existsSync(clientPath), "client 入口不存在：" + clientPath);
  assert.ok(statSync(clientPath).isFile());
});

test("装配产物：client.js 逐字节等于源码，且经典脚本 id 与包名一致", (t) => {
  const builtPackage = join(IMAGE, "node_modules", "@dshweb", "preview");
  if (!existsSync(builtPackage))
    return t.skip("还没有 image:build 产物（缺 dist/image/node_modules/@dshweb/preview）");
  const manifest = JSON.parse(readFileSync(join(builtPackage, "package.json"), "utf8"));
  const source = readFileSync(join(PKG, "lib", "client.js"));
  const built = readFileSync(join(builtPackage, "lib", "client.js"));
  assert.ok(built.equals(source), "镜像里的 client.js 必须与仓库源码一致（extras 只拷贝、不降级）");

  const text = built.toString("utf8");
  // image:blob 跳过经典脚本的两个条件（见 module-index.ts 的 classifyModule）。
  assert.match("client.js", /^client(\.[A-Za-z0-9_-]+)*\.js$/u);
  assert.ok(text.includes("window.__ModuleLoader__.load("));
  const id = /window\.__ModuleLoader__\.load\(\s*\{\s*id:\s*'([^']+)'/u.exec(text)?.[1];
  assert.equal(id, manifest.name, "经典脚本注册的 id 必须等于 npm 包名（浏览器模块表按它索引）");
});

test("bundle patch：dsh.bundle.patch 指向的文件存在且用包名插入", (t) => {
  const yaml = loadYaml();
  if (yaml === undefined) return t.skip("找不到 js-yaml");
  const manifest = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));
  const relative = manifest.dsh?.bundle?.patch;
  assert.equal(typeof relative, "string");
  const patchPath = join(PKG, relative);
  assert.ok(existsSync(patchPath), "package.json 声明的 bundle patch 不存在：" + relative);
  const patches = yaml.load(readFileSync(patchPath, "utf8"));
  const inserted = patches.flatMap((patch) => patch.insert ?? []);
  assert.ok(inserted.some((entry) => entry?.name === manifest.name));
});
