/**
 * 把运行时资源放进 `public/`：Node 的 vendored 库、`/opt/dsh` 树容器、Alpine 发行版
 * 和可选的 TLS wasm。
 *
 * 只写**带内容 hash** 的文件；路径清单写到 `.generated/runtime-assets.json`，由 Vite 的
 * `virtual:runtime-assets` 在构建时嵌进页面/Worker/SW。这样 Worker fallback 也能用
 * 同一组 hash URL，不再需要固定名副本，也不再需要运行时 fetch 清单。
 *
 * 固定名旧文件会在每次生成时清掉；源文件（tree blob / alpine erofs / node-runtime
 * vendor）不在这里改名。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(HERE, "..");
const REPO = resolve(APP_ROOT, "..", "..");
const VENDOR = resolve(APP_ROOT, "..", "node-runtime", "vendor");
const PUBLIC = resolve(APP_ROOT, "public");
const OUT = join(PUBLIC, "node-runtime");
const IMAGES = join(PUBLIC, "images");
const MANIFEST_OUT = join(APP_ROOT, ".generated", "runtime-assets.json");

/** 文件名里的哈希长度：sha256 前 16 位十六进制（64 bit），碰撞概率可忽略且 URL 短。 */
const HASH_CHARS = 16;

interface AssetEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

function fingerprint(file: string): { sha256: string; bytes: number } {
  const bytes = readFileSync(file);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength };
}

/** 删掉上一次构建留下的带 hash 文件（固定名旧文件也一起清掉）。 */
function resetDirectory(
  directory: string,
  hashedPattern: RegExp,
  fixedNames: readonly string[],
): void {
  if (!existsSync(directory)) return;
  for (const name of readdirSync(directory)) {
    if (hashedPattern.test(name) || fixedNames.includes(name)) {
      rmSync(join(directory, name), { force: true });
    }
  }
}

/** 发布一份资产：只写 `<base>.<hash16><ext>` 并返回清单条目。 */
function publish(
  source: string,
  directory: string,
  baseName: string,
  extension: string,
  urlPrefix: string,
): AssetEntry {
  const { sha256, bytes } = fingerprint(source);
  const hashedName = `${baseName}.${sha256.slice(0, HASH_CHARS)}${extension}`;
  copyFileSync(source, join(directory, hashedName));
  console.log(`[runtime-assets] ${source}\n  → ${join(directory, hashedName)}`);
  return { path: `${urlPrefix}/${hashedName}`, sha256, bytes };
}

/** 发布内存里生成的资产（node-lib 的 gzip 版）。 */
function publishBytes(
  bytes: Uint8Array,
  directory: string,
  baseName: string,
  extension: string,
  urlPrefix: string,
): AssetEntry {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const hashedName = `${baseName}.${sha256.slice(0, HASH_CHARS)}${extension}`;
  writeFileSync(join(directory, hashedName), bytes);
  console.log(`[runtime-assets] (gzip) → ${join(directory, hashedName)} (${bytes.byteLength} B)`);
  return { path: `${urlPrefix}/${hashedName}`, sha256, bytes: bytes.byteLength };
}

mkdirSync(OUT, { recursive: true });
mkdirSync(IMAGES, { recursive: true });
mkdirSync(dirname(MANIFEST_OUT), { recursive: true });

// 只保留本轮发布的 hash 文件；旧固定名/旧 hash 全部清掉。
resetDirectory(IMAGES, /^(?:dsh-tree\.[0-9a-f]{16}\.bin|alpine\.[0-9a-f]{16}\.erofs)$/u, [
  "dsh-tree.bin",
  "alpine.erofs",
]);
resetDirectory(
  OUT,
  /^(?:index\.[0-9a-f]{16}\.json|node-lib\.[0-9a-f]{16}\.bundle(?:\.gz)?|rustls\.[0-9a-f]{16}\.wasm)$/u,
  ["index.json", "node-lib.bundle", "rustls.wasm"],
);
// 旧版本的清单文件。
rmSync(join(PUBLIC, "runtime-assets.json"), { force: true });

const bundlePath = join(VENDOR, "node-lib.bundle");
const assets = {
  tlsWasm: publish(
    join(APP_ROOT, "..", "node-runtime", "assets", "rustls.wasm"),
    OUT,
    "rustls",
    ".wasm",
    "/node-runtime",
  ),
  index: publish(join(VENDOR, "index.json"), OUT, "index", ".json", "/node-runtime"),
  nodeLib: publish(bundlePath, OUT, "node-lib", ".bundle", "/node-runtime"),
  nodeLibGz: publishBytes(
    gzipSync(readFileSync(bundlePath), { level: 6 }),
    OUT,
    "node-lib",
    ".bundle.gz",
    "/node-runtime",
  ),
  tree: publish(
    resolve(REPO, "packages", "image", "dist", "dsh-tree.bin"),
    IMAGES,
    "dsh-tree",
    ".bin",
    "/images",
  ),
  distro: publish(
    resolve(REPO, "packages", "image", "dist", "alpine.erofs"),
    IMAGES,
    "alpine",
    ".erofs",
    "/images",
  ),
} satisfies Record<string, AssetEntry>;

// buildId 只由当前资产路径/hash 决定：内容没变，SW 缓存名也不变。
const buildId = createHash("sha256")
  .update(
    Object.entries(assets)
      .map(([key, value]) => `${key}:${value.sha256}`)
      .sort()
      .join("\n"),
  )
  .digest("hex")
  .slice(0, HASH_CHARS);

writeFileSync(MANIFEST_OUT, `${JSON.stringify({ formatVersion: 2, buildId, assets }, null, 2)}\n`);
console.log(
  `[runtime-assets] manifest → ${MANIFEST_OUT}\n` +
    `  buildId ${buildId}\n` +
    Object.entries(assets)
      .map(
        ([key, value]) =>
          `  ${key}: ${value.path} (${value.sha256.slice(0, 12)}… / ${value.bytes} B)`,
      )
      .join("\n"),
);
