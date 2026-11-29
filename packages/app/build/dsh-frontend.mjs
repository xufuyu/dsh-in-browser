/**
 * 把官方 DSH 前端的 dist 变成页面站点的根静态资源（`/assets/**`、manifest/icon）。
 *
 * DSH 的 index.html 用相对路径；只要静态资源落在站点根，相对路径就天然解析正确。资源从
 * 镜像输入树读、不往 `public/` 提交产物；`/dsh-frontend.json` 是版本 + 文件清单（启动断言用）。
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const DIST = resolve(
  APP_ROOT,
  "..",
  "image",
  "dsh",
  "node_modules",
  "@deepseek-ai",
  "dsh-web-frontend",
  "dist",
);
const PACKAGE_JSON = resolve(DIST, "..", "package.json");

/** 前端 dist 的根级文件（相对 dist）。 */
const ROOT_FILES = [
  "manifest.webmanifest",
  "favicon.svg",
  "favicon-dark.svg",
  "icon-192.png",
  "icon-512.png",
  "icon-maskable-512.png",
  "apple-touch-icon.png",
];

const MIME = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".map": "application/json",
};

/** 递归列出目录下所有文件的相对路径（统一用 `/`）。 */
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(relative(DIST, full).split("\\").join("/"));
  }
  return out;
}

/** 读一次 dist 的目录结构；缺输入树时给出可执行的错误。 */
function readInputs() {
  let entries;
  try {
    entries = walk(DIST);
  } catch (error) {
    throw new Error(
      `dsh-frontend: DSH frontend dist not found (${DIST}). Run \`pnpm image:tree\` to install the image input tree first.\n` +
        `Original error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const { version } = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));

  /** `fileName`（站点路径，不带前导 `/`）→ 磁盘绝对路径。 */
  const files = new Map();
  for (const entry of entries) {
    // sourcemap 占了一半体积（约 11 MB），线上不需要
    if (entry.endsWith(".map")) continue;
    // index.html 归 Vite 自己的入口，不能让 `public` 语义再产出一份
    if (entry === "index.html") continue;
    if (entry.startsWith("assets/")) files.set(entry, join(DIST, entry));
  }
  for (const name of ROOT_FILES) files.set(name, join(DIST, name));
  return { files, version, entries };
}

/** 一条静态响应：带上 content-type 与（开发期的）短缓存。 */
function respond(res, file, { immutable }) {
  const body = readFileSync(file);
  res.statusCode = 200;
  res.setHeader("content-type", MIME[extname(file)] ?? "application/octet-stream");
  res.setHeader("cache-control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
  res.setHeader("content-length", String(body.byteLength));
  res.end(body);
}

export function dshFrontend() {
  const inputs = readInputs();
  const manifest = {
    version: inputs.version,
    files: [...inputs.files.keys()].sort(),
  };

  return {
    name: "dshweb:dsh-frontend",

    /** 开发期：直接在 Vite 的中间件前面把根路径的静态文件答掉。 */
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const method = req.method ?? "GET";
        if (method !== "GET" && method !== "HEAD") return next();
        const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
        if (pathname === "/dsh-frontend.json") {
          const body = Buffer.from(JSON.stringify(manifest));
          res.statusCode = 200;
          res.setHeader("content-type", MIME[".json"]);
          res.setHeader("cache-control", "no-cache");
          res.setHeader("content-length", String(body.byteLength));
          res.end(method === "HEAD" ? undefined : body);
          return;
        }
        // 只接管 DSH 的根路径；其余（`/src/`、`/app-assets/`、`/images/`、HMR）交回 Vite
        const key = pathname.replace(/^\/+/, "");
        const file = inputs.files.get(key);
        if (file === undefined) return next();
        if (method === "HEAD") {
          res.statusCode = 200;
          res.setHeader("content-type", MIME[extname(file)] ?? "application/octet-stream");
          res.end();
          return;
        }
        respond(res, file, { immutable: false });
      });
    },

    /** 构建期：把同一批文件 emit 到 `dist/` 的对应路径。 */
    generateBundle() {
      for (const [fileName, file] of inputs.files) {
        this.emitFile({ type: "asset", fileName, source: readFileSync(file) });
      }
      this.emitFile({
        type: "asset",
        fileName: "dsh-frontend.json",
        source: JSON.stringify(manifest, null, 2),
      });
    },
  };
}

/** 供构建脚本/自检使用：把相对路径规整成站点路径。 */
export function normalizePath(pathname) {
  return normalize(pathname).split("\\").join("/");
}
