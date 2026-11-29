/**
 * 生产环境的 `/images/*`：从 R2 同源代理两个大产物（`dsh-tree.bin` / `alpine.erofs`）。
 *
 * 为什么不在 Pages 上直接放：Pages 单文件上限 25 MiB，而 tree 27.8 MiB、erofs 25.4 MiB。
 * 为什么同源：页面处在 COOP/COEP 隔离下，且 `alpine.erofs` 由 unkernel 按 Range 懒读；
 * 同源代理既不用配 CORS，也不用改构建期的 `/images/<hash>` 路径。
 *
 * R2 binding 见根 `wrangler.toml` 的 `[[r2_buckets]] BLOBS`。
 */
interface Env {
  readonly BLOBS: {
    head(key: string): Promise<{ size: number; httpEtag: string } | null>;
    get(
      key: string,
      options?: { range?: { offset: number; length: number } },
    ): Promise<{
      body: ReadableStream;
      size: number;
      httpEtag: string;
    } | null>;
  };
}

interface Context {
  readonly request: Request;
  readonly env: Env;
  readonly params: { readonly path: string | string[] };
}

const CACHE_CONTROL = "public, max-age=31536000, immutable";
const CONTENT_TYPE = "application/octet-stream";

interface ByteRange {
  readonly offset: number;
  readonly length: number;
}

/** 只支持单段 `bytes=`（客户端只用这种）；多段/非法值按 416 处理，不猜。 */
function parseRange(header: string | null, size: number): ByteRange | "invalid" | null {
  if (header === null) return null;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (match === null) return "invalid";
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart === "" && rawEnd === "") return "invalid";

  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start >= size) return "invalid";
  const end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (!Number.isSafeInteger(end) || end < start) return "invalid";
  return { offset: start, length: end - start + 1 };
}

function objectKey(params: Context["params"]): string {
  const path = Array.isArray(params.path) ? params.path.join("/") : params.path;
  return `images/${path}`;
}

export async function onRequestGet(context: Context): Promise<Response> {
  const key = objectKey(context.params);
  const head = await context.env.BLOBS.head(key);
  if (head === null) return new Response("not found", { status: 404 });

  const range = parseRange(context.request.headers.get("range"), head.size);
  if (range === "invalid") {
    return new Response("range not satisfiable", {
      status: 416,
      headers: { "content-range": `bytes */${String(head.size)}` },
    });
  }

  const object = await context.env.BLOBS.get(
    key,
    range === null ? undefined : { range: { offset: range.offset, length: range.length } },
  );
  if (object === null) return new Response("not found", { status: 404 });

  const headers = new Headers({
    "content-type": CONTENT_TYPE,
    "cache-control": CACHE_CONTROL,
    "accept-ranges": "bytes",
    etag: object.httpEtag,
    "x-content-type-options": "nosniff",
  });

  if (range === null) {
    headers.set("content-length", String(object.size));
    return new Response(object.body, { status: 200, headers });
  }

  headers.set("content-length", String(range.length));
  headers.set(
    "content-range",
    `bytes ${String(range.offset)}-${String(range.offset + range.length - 1)}/${String(object.size)}`,
  );
  return new Response(object.body, { status: 206, headers });
}

export async function onRequestHead(context: Context): Promise<Response> {
  const head = await context.env.BLOBS.head(objectKey(context.params));
  if (head === null) return new Response(null, { status: 404 });
  return new Response(null, {
    status: 200,
    headers: {
      "content-type": CONTENT_TYPE,
      "content-length": String(head.size),
      "accept-ranges": "bytes",
      "cache-control": CACHE_CONTROL,
      etag: head.httpEtag,
      "x-content-type-options": "nosniff",
    },
  });
}
