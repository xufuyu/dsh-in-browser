/**
 * 预览部署的第 1 步：把两个超过 Pages 25 MiB 上限的镜像产物上传到 R2，然后从
 * `dist/images/` 删掉它们——Pages 只收壳，`/images/*` 由 `functions/images/[[path]].ts`
 * 从 R2 同源代理。
 *
 * 由 `.github/workflows/deploy-preview.yml` 在 `pnpm build` 之后调用：
 *   pnpm exec node packages/app/build/deploy-preview.mjs
 *
 * 需要环境变量 `R2_BUCKET`；wrangler 从 `node_modules/.bin` 解析（`pnpm exec` 会把它
 * 加进 PATH）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..", "..");
const APP = join(REPO, "packages", "app");
const DIST = join(APP, "dist");
const MANIFEST = join(APP, ".generated", "runtime-assets.json");

const bucket = process.env.R2_BUCKET;
if (bucket === undefined || bucket === "") {
  throw new Error("R2_BUCKET is required (e.g. dsh-in-browser-blobs)");
}

const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
const wrangler = process.platform === "win32" ? "wrangler.cmd" : "wrangler";
const dryRun = process.env.DRY_RUN === "1";

for (const key of ["tree", "distro"]) {
  const asset = manifest.assets?.[key];
  if (asset === undefined || asset === null) {
    throw new Error(`runtime-assets.json has no "${key}" asset; run worker:assets first`);
  }
  const relative = String(asset.path).replace(/^\//u, "");
  const file = join(DIST, relative);
  if (!existsSync(file)) {
    throw new Error(`built asset is missing: ${file}`);
  }

  console.log(`[deploy] r2 put ${bucket}/${relative} (${String(asset.bytes)} B)`);
  if (!dryRun) {
    execFileSync(
      wrangler,
      [
        "r2",
        "object",
        "put",
        `${bucket}/${relative}`,
        "--file",
        file,
        "--content-type",
        "application/octet-stream",
        "--cache-control",
        "public, max-age=31536000, immutable",
      ],
      { stdio: "inherit" },
    );

    // Pages 拒收 >25 MiB 的静态文件；生产环境由 Function 提供。
    rmSync(file, { force: true });
    console.log(`[deploy] removed ${relative} from dist`);
  }
}

console.log("[deploy] image blobs are in R2; dist is ready for pages deploy");
