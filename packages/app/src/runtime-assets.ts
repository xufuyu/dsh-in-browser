/**
 * 页面侧运行时资产：统一 fetch 一次，拷进 `SharedArrayBuffer`，按引用共享给 Worker。
 *
 * 文件名由 `worker:assets` 生成、经 Vite 的 `virtual:runtime-assets` 直接嵌进本模块；
 * 页面不再 fetch `runtime-assets.json`，Worker fallback 也复用同一组带内容 hash 的 URL。
 * SAB 不能 transfer，结构化克隆按引用共享底层内存，所以 postMessage 一律不带 transfer 列表。
 */
import { gunzipSync } from "fflate";
import type { LibIndex } from "@dshweb/node-runtime";
import type { PageAssetsMessage, PageRuntimeAssets } from "@dshweb/runtime/protocol";
import { BUILD_ID, RUNTIME_ASSETS } from "virtual:runtime-assets";

/** 树 38 MB + Node bundle 10 MB；慢网络下 4 分钟还没完就按失败处理（Worker 会 fallback）。 */
const ASSET_FETCH_TIMEOUT_MS = 240_000;

/** 三份页面资产；distro 由 VM Worker 自己按 hash 路径取，页面不下载。 */
const ASSET_KEYS = ["index", "nodeLib", "tree"] as const;
type AssetKey = (typeof ASSET_KEYS)[number];

interface AssetPlan {
  readonly urls: Record<AssetKey | "tlsWasm" | "nodeLibGz", URL>;
  /** 未压缩 node-lib 的字节数（生成清单时给出），用于解压后长度校验。 */
  readonly nodeLibBytes: number;
  /** gz 版 node-lib（页面首选传输）。 */
  readonly nodeLibGz: { readonly url: URL; readonly bytes: number };
}

/**
 * 取回三份运行时资产。
 *
 * URL 已在构建期确定，直接**并发**取 index、node-lib、tree；rustls 可选，失败只关闭 TLS。
 * 失败时抛带路径与"下一步怎么做"的错误，调用方决定是让 Worker fallback 还是展示。
 */
export async function loadRuntimeAssets(): Promise<PageRuntimeAssets> {
  const t0 = performance.now();
  const plan = assetPlan();
  // 每份资产各自记完成时间：启动摘要要能区分"树下载慢"还是"index 解析慢"。
  const doneAt: Partial<Record<AssetKey, number>> = {};
  const track = <T>(key: AssetKey, promise: Promise<T>): Promise<T> =>
    promise.then((value) => {
      doneAt[key] = performance.now() - t0;
      return value;
    });
  const nodeLibFetch = fetchNodeLib(plan);
  const [index, nodeLib, tree, tlsWasm] = await Promise.all([
    track("index", fetchIndexJson(plan.urls.index)),
    track(
      "nodeLib",
      nodeLibFetch.then((result) => result.bytes),
    ),
    track("tree", fetchSharedBytes(plan.urls.tree)),
    fetchSharedBytes(plan.urls.tlsWasm).catch((error) => {
      console.warn(
        `[dshweb] failed to load rustls wasm, TLS unavailable: ${errorText(error)} (${plan.urls.tlsWasm.pathname})`,
      );
      return undefined;
    }),
  ]);
  const since = (key: AssetKey): string =>
    `${(doneAt[key] ?? performance.now() - t0).toFixed(0)} ms`;
  const nodeLibInfo = await nodeLibFetch;
  const transport =
    nodeLibInfo.gzip.decodedBy === "http"
      ? `node-lib ${mib(nodeLibInfo.gzip.bytes)} gz→${mib(nodeLib.byteLength)} (decoded by the network stack)`
      : `node-lib ${mib(nodeLibInfo.gzip.bytes)} gz→${mib(nodeLib.byteLength)} (fflate decoded in ${nodeLibInfo.gzip.decompressMs.toFixed(0)} ms)`;
  console.log(
    `[dshweb] runtime assets in SAB: index ${String(index.count)} modules (${since("index")}) / ` +
      `${transport} (${since("nodeLib")}) / tree ${mib(tree.byteLength)} (${since("tree")}), ` +
      `total ${(performance.now() - t0).toFixed(0)} ms; ` +
      `build ${BUILD_ID} tree=${hashTag(plan.urls.tree)} nodeLib=${hashTag(plan.urls.nodeLib)}`,
  );
  return { index, nodeLib, tree, ...(tlsWasm === undefined ? {} : { tlsWasm }) };
}

/** 构建期嵌入的资产路径 → 绝对 URL。 */
function assetPlan(): AssetPlan {
  const origin = new URL(location.origin);
  return {
    urls: {
      index: new URL(RUNTIME_ASSETS.index.path, origin),
      nodeLib: new URL(RUNTIME_ASSETS.nodeLib.path, origin),
      nodeLibGz: new URL(RUNTIME_ASSETS.nodeLibGz.path, origin),
      tree: new URL(RUNTIME_ASSETS.tree.path, origin),
      tlsWasm: new URL(RUNTIME_ASSETS.tlsWasm.path, origin),
    },
    nodeLibBytes: RUNTIME_ASSETS.nodeLib.bytes,
    nodeLibGz: {
      url: new URL(RUNTIME_ASSETS.nodeLibGz.path, origin),
      bytes: RUNTIME_ASSETS.nodeLibGz.bytes,
    },
  };
}

/**
 * 告诉 Worker "页面会投递资产"。
 *
 * 必须在 `new Worker(...)` 之后**立刻**发：Worker 用这条消息区分"等页面的 SAB"
 * 和"没有页面、自己 fetch"（探针/单测）。晚发会让 Worker 先进入 fallback。
 */
export function announcePageAssets(worker: Worker): void {
  worker.postMessage({ type: "page-assets-pending" } satisfies PageAssetsMessage);
}

/** 把同一份 SAB 发给一个 Worker；没有 transfer 列表（SAB 是按引用共享的）。 */
export function postPageAssets(worker: Worker, assets: PageRuntimeAssets): void {
  const message: PageAssetsMessage = {
    type: "page-assets",
    index: assets.index,
    nodeLib: assets.nodeLib,
    tree: assets.tree,
    ...(assets.tlsWasm === undefined ? {} : { tlsWasm: assets.tlsWasm }),
  };
  worker.postMessage(message);
}

/** 页面取失败：让 Worker 各自走 fallback fetch，由它们给出所在位置的错误。 */
export function postPageAssetsFailure(worker: Worker, message: string): void {
  worker.postMessage({ type: "page-assets-failed", message } satisfies PageAssetsMessage);
}

interface NodeLibResult {
  readonly bytes: SharedArrayBuffer;
  /** gz 传输的统计（日志用）。 */
  readonly gzip: {
    /** gz 资产的字节数（清单里的 `bytes`，不是网络层实际传输量）。 */
    readonly bytes: number;
    /**
     * 解压发生在哪一层：
     *   - `http` = 服务器给了 `Content-Encoding: gzip`，浏览器网络栈已经解好；
     *   - `page` = 服务器把 `.gz` 当普通字节直出，页面用 fflate 解压。
     */
    readonly decodedBy: "http" | "page";
    readonly decompressMs: number;
  };
}

/**
 * 取 node-lib：优先 gz（体积 −70%），**页面单点**拿到未压缩字节后拷进 SAB。
 *
 * 两条解压路径都要支持（同一份 `.gz`，取决于托管层怎么发）：服务器认识 `.gz` 时
 * 响应带 `Content-Encoding: gzip`，浏览器网络栈已经解好（不能再 fflate 一次，否则
 * 二次解压直接抛错）；服务器把 `.gz` 当普通字节直出时页面用 fflate 解压一次。
 *
 * 判别以**字节数**为准（清单里同时有 gz 与未压缩的 `bytes`）：先看是不是未压缩长度，
 * 再看是不是 gz 长度 —— 比只看 header 稳，因为 SW 缓存命中时响应头可能被规范化。
 *
 * 回退链：gz（404/字节数不符/解压异常/长度不符）→ 未压缩的 hash 版 → 抛给
 * `loadRuntimeAssets`（页面整体失败，Worker 走各自 fallback）。
 */
async function fetchNodeLib(plan: AssetPlan): Promise<NodeLibResult> {
  try {
    const started = performance.now();
    const response = await fetchAsset(plan.nodeLibGz.url);
    const encoding = (response.headers.get("content-encoding") ?? "").toLowerCase();
    const body = new Uint8Array(await response.arrayBuffer());
    const { raw, decodedBy } = decodeNodeLibTransport(body, encoding, {
      gzipBytes: plan.nodeLibGz.bytes,
      rawBytes: plan.nodeLibBytes,
    });
    const decompressMs = performance.now() - started;
    return {
      bytes: toSharedArrayBuffer(raw),
      gzip: { bytes: plan.nodeLibGz.bytes, decodedBy, decompressMs },
    };
  } catch (error) {
    console.warn(
      `[dshweb] node-lib gz transfer failed (${errorText(error)}), falling back to uncompressed ${plan.urls.nodeLib.pathname}.`,
    );
  }
  return {
    bytes: await fetchSharedBytes(plan.urls.nodeLib),
    gzip: {
      bytes: plan.nodeLibGz.bytes,
      decodedBy: "page",
      decompressMs: 0,
    },
  };
}

/**
 * 把 gz 传输拿到的响应体还原成未压缩字节 —— 生产路径的判别核心，也导出给单测用
 * （本机 dev/preview 会给 `.gz` 加 `Content-Encoding`，页面里走不到 fflate 分支，
 * 测试用一个"无 Content-Encoding 的原始 gz 字节"直接验证这条分支）。
 *
 * 判别顺序以**字节数**为准：未压缩长度 → 原样采用（网络栈/SW 已解压）；gz 长度 →
 * fflate 解压；都不符 → 抛真实原因（调用方回退未压缩资产）。
 */
export function decodeNodeLibTransport(
  body: Uint8Array,
  contentEncoding: string,
  options: { readonly gzipBytes: number; readonly rawBytes?: number },
): { readonly raw: Uint8Array; readonly decodedBy: "http" | "page" } {
  let raw: Uint8Array;
  let decodedBy: "http" | "page";
  if (options.rawBytes !== undefined && body.byteLength === options.rawBytes) {
    // 网络栈（或 SW 缓存 + 头规范化）已经解压过。
    raw = body;
    decodedBy = "http";
  } else if (body.byteLength === options.gzipBytes) {
    raw = gunzipSync(body);
    decodedBy = "page";
  } else if (contentEncoding !== "" && contentEncoding !== "identity") {
    throw new Error(
      `Content-Encoding=${contentEncoding} but ${String(body.byteLength)} bytes is neither the gz size ${String(options.gzipBytes)} nor the raw size ${String(options.rawBytes ?? "?")}`,
    );
  } else {
    throw new Error(
      `gz asset size ${String(body.byteLength)} matches neither gz=${String(options.gzipBytes)} nor raw=${String(options.rawBytes ?? "?")}`,
    );
  }
  if (options.rawBytes !== undefined && raw.byteLength !== options.rawBytes) {
    throw new Error(
      `node-lib size ${String(raw.byteLength)} B != manifest ${String(options.rawBytes)} B`,
    );
  }
  return { raw, decodedBy };
}

/** 文件名里的 hash 片段，只用于日志。 */
function hashTag(url: URL): string {
  return /\.([0-9a-f]{8,64})\.[a-z]+$/u.exec(url.pathname)?.[1]?.slice(0, 12) ?? "?";
}

async function fetchIndexJson(url: URL): Promise<LibIndex> {
  const response = await fetchAsset(url);
  try {
    return (await response.json()) as LibIndex;
  } catch (error) {
    throw new Error(`failed to parse ${url.pathname}: ${errorText(error)}`);
  }
}

async function fetchSharedBytes(url: URL): Promise<SharedArrayBuffer> {
  const response = await fetchAsset(url);
  // 只能拷贝一次：fetch 得到的 ArrayBuffer 不是共享内存，SAB 也不能 transfer。
  return toSharedArrayBuffer(new Uint8Array(await response.arrayBuffer()));
}

async function fetchAsset(url: URL): Promise<Response> {
  const response = await fetch(url, { signal: AbortSignal.timeout(ASSET_FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(
      `failed to load ${url.pathname}: HTTP ${String(response.status)}. ${nextStepHint(url.pathname)}`,
    );
  }
  // 静态资源缺失时开发服务器会落到 SPA fallback，返回 200 + index.html；不在这里拦，
  // 后面只会以 JSON 解析错误 / 树容器魔数错误出现，对排查没有帮助。
  if (response.headers.get("content-type")?.includes("text/html") === true) {
    throw new Error(
      `loading ${url.pathname} returned HTML (the dev server's SPA fallback), not a runtime asset. ` +
        "Run `pnpm dev` (it runs worker:assets first to publish hashed runtime assets).",
    );
  }
  return response;
}

function toSharedArrayBuffer(bytes: Uint8Array): SharedArrayBuffer {
  // 主线程启动时已经检查过 `crossOriginIsolated`（COOP/COEP 在 vite.config.ts 里配好）；
  // 这里再兜一层，给出可读原因，而不是在 postMessage 时抛一个 DataCloneError。
  if (typeof SharedArrayBuffer === "undefined") {
    throw new Error(
      "this page has no SharedArrayBuffer (COOP/COEP missing); runtime assets cannot be shared between workers.",
    );
  }
  const shared = new SharedArrayBuffer(bytes.byteLength);
  new Uint8Array(shared).set(bytes);
  return shared;
}

/** 资产缺失时"下一步怎么做"；错误信息必须能照着做，不能只说 HTTP 404。 */
function nextStepHint(pathname: string): string {
  return pathname.includes("dsh-tree") || pathname.includes("alpine")
    ? "Run `pnpm image:blob` (tree) / rebuild packages/image/dist/alpine.erofs, then `pnpm --filter @dshweb/app worker:assets`."
    : "Run `pnpm --filter @dshweb/app worker:assets` (publishes node-runtime/vendor and image assets), then `pnpm dev`.";
}

function mib(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
