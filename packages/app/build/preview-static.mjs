/**
 * preview 静态修正：`*.erofs` 镜像必须按原始字节 + Range 直出，不能让 Vite preview 的
 * 压缩中间件碰它 —— sirv 不认识 `.erofs`、Content-Type 落到 text/plain，压缩后的 206 会
 * 丢掉 `Content-Length` 语义（浏览器报 ERR_CONTENT_LENGTH_MISMATCH）。这里在
 * `configurePreviewServer` 里直接写响应绕开压缩，只接管 `*.erofs`。
 */

import { createReadStream, statSync } from "node:fs";
import { resolve } from "node:path";

/** 只接管 `/images/**.erofs`（发行版镜像等按 Range 读的大文件）。 */
const EROFS_PATH = /^\/images\/[A-Za-z0-9._-]+\.erofs$/u;

/** `bytes=start-end` / `bytes=start-` / `bytes=-suffix`（不支持多段，返回 undefined 交回 416）。 */
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (match === null) return undefined;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return undefined;
  let start;
  let end;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return undefined;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Number(rawEnd);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return undefined;
    if (start >= size) return undefined;
    end = Math.min(end, size - 1);
    if (start > end) return undefined;
  }
  return { start, end };
}

export function previewStaticAssets() {
  return {
    name: "dshweb:preview-static-assets",

    configurePreviewServer(server) {
      const clientBuild = server.config.environments?.client?.build;
      const outDir = clientBuild?.outDir ?? server.config.build.outDir;
      const distDir = resolve(server.config.root, outDir);
      const headers = server.config.preview.headers ?? {};

      server.middlewares.use((req, res, next) => {
        const method = req.method ?? "GET";
        if (method !== "GET" && method !== "HEAD") return next();
        let pathname;
        try {
          pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
        } catch {
          return next();
        }
        if (!EROFS_PATH.test(pathname)) return next();

        const file = resolve(distDir, `.${pathname}`);
        let stats;
        try {
          stats = statSync(file);
        } catch {
          return next();
        }
        if (!stats.isFile()) return next();

        for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
        // 非文本 MIME：即使中间件顺序变化，压缩中间件也不会认它（兜底防线）。
        res.setHeader("Content-Type", "application/octet-stream");
        // 发行版镜像只以带内容 hash 的名字发布；immutable 安全，Range/206 仍按需。
        res.setHeader(
          "Cache-Control",
          /\.[0-9a-f]{16}\.erofs$/u.test(pathname)
            ? "public, max-age=31536000, immutable"
            : "no-cache",
        );
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Length", String(stats.size));
        res.setHeader("Last-Modified", stats.mtime.toUTCString());
        res.setHeader("ETag", `W/"${String(stats.size)}-${String(stats.mtimeMs)}"`);

        const rangeHeader = req.headers["range"];
        if (rangeHeader === undefined || rangeHeader === "") {
          res.statusCode = 200;
          if (method === "HEAD") {
            res.end();
            return;
          }
          createReadStream(file).pipe(res);
          return;
        }

        const range = parseRange(rangeHeader, stats.size);
        if (range === undefined) {
          res.statusCode = 416;
          res.setHeader("Content-Range", `bytes */${String(stats.size)}`);
          res.setHeader("Content-Length", "0");
          res.end();
          return;
        }

        res.statusCode = 206;
        res.setHeader(
          "Content-Range",
          `bytes ${String(range.start)}-${String(range.end)}/${String(stats.size)}`,
        );
        res.setHeader("Content-Length", String(range.end - range.start + 1));
        if (method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(file, { start: range.start, end: range.end }).pipe(res);
      });
    },
  };
}
