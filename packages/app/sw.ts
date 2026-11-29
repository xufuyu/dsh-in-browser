/**
 * Service Worker：静态资源与运行时资产的缓存层，外加唯一的前端流量出口 `/proxy/<port>`。
 *
 * 页面自己的路径（`/`、`/app-assets/**`、`/src/**`、`/sw.js`）完全不拦；DSH 静态资源按
 * `/dsh-frontend.json` 的精确清单 cache-first，运行时资产只认带内容 hash 的文件名；
 * `/plugins/**` 经 MessageChannel 交页面 capability 取回。SW 无状态，不持有机器连接。
 */
import { BUILD_ID, RUNTIME_ASSETS } from "virtual:runtime-assets";

interface SwFetchEvent {
  readonly request: Request;
  /** 发起请求的受控 client id（顶层页面或 iframe）；导航请求可能为空串。 */
  readonly clientId: string;
  respondWith(response: Response | Promise<Response>): void;
  /** 延寿：缓存写入必须挂在这里，见 `serve`。 */
  waitUntil(promise: Promise<unknown>): void;
}
interface SwClient {
  readonly id: string;
  readonly url: string;
  /** "top-level"（页面本身）或 "nested"（iframe）；预览 relay 只问顶层页面。 */
  readonly frameType?: string;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}
interface SwMessageEvent {
  readonly data: unknown;
  readonly ports: readonly MessagePort[];
  /** 发消息的客户端；页面用它登记"我是 owner，能直接服务预览"。 */
  readonly source?: { readonly id?: string } | null;
}
interface SwExtendableEvent {
  waitUntil(promise: Promise<unknown>): void;
}

const scope = self as unknown as {
  addEventListener(type: "fetch", listener: (event: SwFetchEvent) => void): void;
  addEventListener(
    type: "install" | "activate",
    listener: (event: SwExtendableEvent) => void,
  ): void;
  addEventListener(type: "message", listener: (event: SwMessageEvent) => void): void;
  skipWaiting(): Promise<void>;
  clients: {
    claim(): Promise<void>;
    matchAll(options?: { includeUncontrolled?: boolean; type?: string }): Promise<SwClient[]>;
    get(id: string): Promise<SwClient | undefined>;
  };
};

/** 页面自己的路径：**SW 完全不拦**，交给静态托管/Vite。 */
const PAGE_PREFIXES = [
  "/app-assets/",
  // Vite dev 的模块图也是页面自己的产物。尤其 worker 入口 `/src/vm-worker.ts`
  // 如果被 SW 当成 DSH 资源，加载顺序会被打乱。
  "/src/",
  "/@vite/",
  "/@fs/",
  "/@id/",
  "/node_modules/",
  "/.vite/",
  "/boot/",
];
const PAGE_FILES = new Set([
  "/",
  "/index.html",
  "/sw.js",
  "/sw.ts",
  "/__vite_ping",
  "/@react-refresh",
  // 预览文档里注入的 WebSocket shim：普通脚本，必须走静态托管/Vite（不能是 module）。
  "/proxy-ws.js",
  "/app.webmanifest",
]);

/** DSH 的静态资源（构建期由 `build/dsh-frontend.mjs` 发射到站点根）。 */
const DSH_STATIC_PREFIX = "/assets/";
const DSH_STATIC_FILES = new Set([
  "/dsh-frontend.json",
  "/manifest.webmanifest",
  "/favicon.svg",
  "/favicon-dark.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
  "/apple-touch-icon.png",
]);

/** 这些扩展名如果拿回 `text/html`，说明命中了 SPA fallback，不是真资源。 */
const HAS_EXTENSION = /\.[a-z0-9]{1,8}$/iu;

// 预览路由常量

/**
 * `/proxy/<port>[/<path>]`：**单一路由**。
 *
 * 端口后面少一个斜杠时补 308：被预览页面的相对路径（`./assets/x`）要有一个"目录"URL
 * 才能解析；否则 `./assets/x` 会解析到 `/proxy/assets/x`（端口丢了）。
 */
const PREVIEW_RE = /^\/proxy\/(\d{1,5})(\/.*)?$/;
/** 注入到预览 HTML 的 WebSocket shim（WebSocket 永远到不了 SW，见 proxy-ws.js）。 */
const PREVIEW_SHIM = "/proxy-ws.js";
/**
 * 注入用的 shim URL：带 `BUILD_ID` 当缓存键。
 *
 * `/proxy-ws.js` 是**没有内容 hash 的经典脚本**，浏览器 HTTP 缓存会让旧 shim 一直服役到
 * 下一次硬刷新。页面换了版本、shim 还是旧的，就等于 WS 的握手/帧编解码两边不一致 ——
 * 带上构建号后缓存键跟着版本走，普通刷新就够了（与 `index.html` 里其它入口一致）。
 */
const PREVIEW_SHIM_URL = `${PREVIEW_SHIM}?v=${BUILD_ID}`;
/** 没有任何顶层页面在 5 s 内接受 = 没有页面在跑这台机器。 */
const PREVIEW_ACCEPT_MS = 5000;
/**
 * 有 owner 页在线时只问 owner，给它这么长的应答窗口。
 *
 * 页面在消息处理里同步回 `accept`，正常是毫秒级；这个上限只兜"owner 主线程正忙"。
 * 超时才退回"问所有顶层页面"——绝不能一开始就广播：同一时刻有 owner + follower 两个页面时
 * 两边都会去开 guest 连接，SW 只认先到的那条、把另一条的端口关掉，而**输的那一页无从得知**
 * （`MessagePort` 对端关闭后 `postMessage` 是静默丢弃），那条连接就会永久占住连接池的一格。
 */
const PREVIEW_OWNER_ACCEPT_MS = 1500;
/**
 * 接受之后后端必须在 180 s 内给出响应头。
 *
 * 不能设成"只抓死了"的 60 s：guest 里跑的是浏览器 Worker 上的 Node 假面，
 * `pnpm view`（DSH 插件 inspect 的第一步）在 guest 里要 10~22 s，慢机/多 registry
 * 回退时更久；60 s 会把它变成我们自己的 504（DSH 那条请求的答复根本来不及回来）。
 */
const PREVIEW_HEAD_MS = 180_000;
/** iframe 文档必须声明 COEP：顶层页面是 cross-origin isolated 的（require-corp）。 */
const PREVIEW_COEP = "require-corp";
/** 不透传给浏览器的头：hop-by-hop、浏览器自己算的、跨源隔离头、SW 合成响应种不了的 cookie。 */
const PREVIEW_DROP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-connection",
  "te",
  "trailer",
  "set-cookie",
  "set-cookie2",
  "cross-origin-embedder-policy",
  "cross-origin-resource-policy",
  "cross-origin-opener-policy",
]);
/** 这些状态没有响应体。 */
const PREVIEW_NULL_BODY = new Set([101, 103, 204, 205, 304]);
/** 找 doctype 时最多看多少字节。 */
const PREVIEW_SNIFF_BYTES = 1024;
/** 诊断计数：e2e 通过 postMessage 读取，用来证明"静态资源零代理"。 */
interface PreviewStats {
  /** `/proxy/**` 与预览文档 root-relative 请求总数。 */
  requests: number;
  /** 走本地静态（CacheStorage / 本地静态托管）的请求数。 */
  local: number;
  /** 走 capability（`/plugins/**`）的请求数。 */
  capability: number;
  /** 走代理的请求数。 */
  relay: number;
  /** 版本漂移断言：预览文档引用了清单外的 `/assets/x` 的次数。 */
  drift: number;
  /** 实际后端分布（页面 head 帧里的 target）。 */
  target: { runtime: number; guest: number; unknown: number };
  /** 最近 400 条（method path source status）——e2e 用它证明 `assets` 没进代理。 */
  recent: { method: string; path: string; source: string; status: number | null }[];
}
const previewStats: PreviewStats = {
  requests: 0,
  local: 0,
  capability: 0,
  relay: 0,
  drift: 0,
  target: { runtime: 0, guest: 0, unknown: 0 },
  recent: [],
};
/** 预览请求的诊断记录。 */
function recordPreview(
  method: string,
  path: string,
  source: string,
  status: number | null = null,
): void {
  if (previewStats.recent.length >= 400) previewStats.recent.shift();
  previewStats.recent.push({ method, path, source, status });
  previewStats.requests += 1;
  if (source.startsWith("relay")) previewStats.relay += 1;
  else if (source === "capability") previewStats.capability += 1;
  else previewStats.local += 1;
}

/**
 * 能直接服务预览的页面（client id → 是否是持有 VM 的 owner）。
 *
 * 页面在装好 relay 之后用 `{type:"dshweb-preview-ready", owner}` 登记一次；SW 只把它当
 * "优先询问顺序"，不是认证（页面自己仍然按 `machine.state` 决定接不接）。失效的 client id
 * 在每次 `relayFetch` 里按当前 `clients.matchAll` 剪掉，不需要单独的清理任务。
 */
const previewServers = new Map<string, boolean>();

/**
 * 本地静态清单：`/dsh-frontend.json` 的**精确文件集合**（`files` 是不带前导斜杠的形式）。
 *
 * 构建期由 `build/dsh-frontend.mjs` 从镜像输入树抽取。SW activate 时取一次（`no-store`），
 * 之后只读。取不到（首启离线/构建产物缺清单）时只用根级固定文件集合兜底；本地文件本来也走
 * CacheStorage → 网络，清单缺失只是少了"精确判断"，不会让页面起不来。
 */
let localStaticPaths: Set<string> | undefined;
let localStaticVersion: string | undefined;
const localStaticReady: Promise<void> = loadLocalStaticManifest();

async function loadLocalStaticManifest(): Promise<void> {
  try {
    const response = await fetch("/dsh-frontend.json", { cache: "no-store" });
    if (!response.ok || isHtmlResponse(response)) return;
    const manifest = (await response.json()) as { version?: unknown; files?: unknown };
    if (Array.isArray(manifest.files)) {
      localStaticPaths = new Set(
        manifest.files
          .filter((file): file is string => typeof file === "string")
          .map((file) => `/${file.replace(/^\/+/u, "")}`),
      );
    }
    if (typeof manifest.version === "string") localStaticVersion = manifest.version;
  } catch {
    // 清单取不到：按"没有清单"处理（本地静态仍可从网络/缓存取；精确分流降级为固定文件集合）。
  }
}

/** 是否本地静态：清单里的精确路径，或根级固定文件（清单缺失时的兜底）。 */
function isLocalStatic(pathname: string): boolean {
  if (localStaticPaths !== undefined)
    return localStaticPaths.has(pathname) || DSH_STATIC_FILES.has(pathname);
  return DSH_STATIC_FILES.has(pathname);
}

/** DSH 静态资源的缓存名；随构建 id 换代，旧版本整体淘汰。 */
const CACHE_NAME = `dshweb-assets-${BUILD_ID}`;
const CACHE_PREFIX = "dshweb-assets-";

/**
 * 运行时资产的缓存名。与 DSH 静态资源分开放：体量大（约 40 MB/版本）、只增不改、
 * 清理策略不同。名字带构建 id；`activate` 按前缀删掉上一版缓存名。
 */
const RUNTIME_CACHE_NAME = `dshweb-runtime-${BUILD_ID}`;
const RUNTIME_CACHE_PREFIX = "dshweb-runtime-";

/** Vite 产物（`/app-assets/**`）全部带内容 hash；用构建 id 做缓存名，换版整体淘汰。 */
const IMMUTABLE_CACHE_NAME = `dshweb-immutable-${BUILD_ID}`;
const IMMUTABLE_CACHE_PREFIX = "dshweb-immutable-";
const IMMUTABLE_PREFIX = "/app-assets/";

/**
 * 构建期 asset map 里的运行时资产。文件名 = 内容 sha256 前 16 位，命中即内容正确；
 * 页面/Worker/SW 共用同一份，不再有固定名 fallback。
 */
const RUNTIME_ASSET_PATHS = new Set<string>([
  RUNTIME_ASSETS.tree.path,
  RUNTIME_ASSETS.index.path,
  RUNTIME_ASSETS.nodeLib.path,
  RUNTIME_ASSETS.nodeLibGz.path,
  RUNTIME_ASSETS.tlsWasm.path,
  RUNTIME_ASSETS.distro.path,
]);

type RuntimeFamily = "tree" | "index" | "nodeLib" | "tlsWasm" | "distro";

scope.addEventListener("install", (event) => {
  // `waitUntil` 不是可选的：install 事件返回后这个 worker 可以被立刻判活结束，裸的
  // `skipWaiting()` promise 会被丢掉 —— 新版就停在 `waiting`，只有关掉所有标签页才生效，
  // 表现就是"改了 SW 必须硬刷新"。
  event.waitUntil(scope.skipWaiting());
});
scope.addEventListener("activate", (event) => {
  // 先 claim：页面立刻受控，不必等清理。清理可能要读清单（网络）或扫缓存，
  // 都放在 claim 之后，不挡首屏。
  event.waitUntil(
    (async () => {
      await scope.clients.claim();
      // 静态分流表就位后再接预览请求：`/assets/**` 必须在第一次 iframe 导航前可判。
      await localStaticReady;
      await pruneOldStaticCaches();
      await pruneOldRuntimeCaches();
      await pruneStaleRuntimeAssets();
      await pruneOldImmutableCaches();
    })(),
  );
});

/**
 * 诊断口：e2e 通过 `navigator.serviceWorker.controller.postMessage` 读预览计数，
 * 用它证明"静态资源零代理"（`recent` 里没有 relay 的 `/assets/**`）。
 */
scope.addEventListener("message", (event) => {
  const data = event.data as { type?: unknown; owner?: unknown } | null;
  // 页面登记"我能服务预览"（owner = 手里就是这台 VM）。只用于决定先问谁。
  if (data?.type === "dshweb-preview-ready") {
    const id = event.source?.id;
    if (typeof id === "string" && id !== "") previewServers.set(id, data.owner === true);
    return;
  }
  const port = event.ports[0];
  if (data?.type !== "dshweb-preview-stats" || port === undefined) return;
  port.postMessage({
    ...previewStats,
    recent: previewStats.recent.slice(),
    localStaticVersion: localStaticVersion ?? null,
  });
});

scope.addEventListener("fetch", (event: SwFetchEvent) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  const method = event.request.method;

  // 运行时资产：构建期 asset map 里的 hash 路径（不可变）。必须在 PAGE_PREFIXES 之前判断：
  // `/images/` 整个前缀本来是"不拦"的。Range 请求（Alpine erofs 的懒读）直接交网络。
  if (RUNTIME_ASSET_PATHS.has(path)) {
    if (method !== "GET") return;
    if (event.request.headers.has("range")) return;
    serve(event, runtimeAsset(event.request));
    return;
  }

  // Vite 产物：路径带内容 hash，cache-first 永远不会拿到旧内容。
  if (path.startsWith(IMMUTABLE_PREFIX)) {
    if (method !== "GET") return;
    serve(event, immutableAsset(event.request));
    return;
  }

  // 预览路由（单一路由）：所有方法都要转发（POST/PUT/DELETE 是 `/api` 的常态）。
  const preview = PREVIEW_RE.exec(path);
  if (preview !== null) {
    const port = Number(preview[1]);
    if (port < 1 || port > 65535) {
      event.respondWith(textResponse(`Bad port in ${path} (1..65535)`, 400));
      return;
    }
    if (preview[2] === undefined) {
      // `/proxy/<port>` 少一个斜杠：被预览页面的相对 URL 需要一个目录 URL 才能解析正确。
      event.respondWith(Response.redirect(new URL(`${path}/${url.search}`, url).href, 308));
      return;
    }
    event.respondWith(servePreviewPath(event, port, preview[2] + url.search));
    return;
  }

  if (PAGE_FILES.has(path)) return;
  if (PAGE_PREFIXES.some((prefix) => path.startsWith(prefix))) return;

  // 插件 bundle 由 DSH 的 webserver 提供（走页面的 capability 桥），不能让浏览器直连站点根。
  // 预览文档也会请求同样前缀（绝对路径 `/plugins/**`），所以这条在预览分流之前。
  if (path.startsWith("/plugins/")) {
    if (method !== "GET" && method !== "HEAD") return;
    event.respondWith(pluginsRequest(event, url));
    return;
  }

  // 有 clientId = 文档发起的子资源请求。预览文档（URL 在 /proxy/ 下）的 root-relative
  // 请求要回到它自己的端口；普通页面保持既有规则（`/assets` 缓存、其余网络）。
  if (event.clientId !== "") {
    event.respondWith(previewDocumentRequest(event, url));
    return;
  }

  // 只处理读请求；写请求（理论上没有）交给网络
  if (method !== "GET" && method !== "HEAD") return;
  // 大文件懒读（镜像本身走 Range），别进缓存、别聚合
  if (event.request.headers.has("range")) return;
  if (path.startsWith(DSH_STATIC_PREFIX) || DSH_STATIC_FILES.has(path)) {
    serve(event, staticAsset(event.request, url.search));
  }
});

// 预览文档的 root-relative 请求

/** 从文档 URL 里取出 `/proxy/<port>` 的端口；不是预览文档返回 undefined。 */
function previewDocumentPort(documentUrl: string): number | undefined {
  const match = PREVIEW_RE.exec(new URL(documentUrl).pathname);
  if (match === null || match[2] === undefined) return undefined;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535 ? port : undefined;
}

/** 子资源是否"DSH 静态资源"（清单里的 `/assets/**` 与根级 manifest/icon）。 */
function isDshStaticPath(pathname: string): boolean {
  return pathname.startsWith(DSH_STATIC_PREFIX) || DSH_STATIC_FILES.has(pathname);
}

/**
 * 预览文档（或普通页面）的子资源请求。
 *
 * - 普通页面：保持既有规则 —— `/assets` 走缓存层，其余直接网络。
 * - 预览文档：本地静态/清单/`/plugins` 的规则与顶层页面一致，其它一律回投文档端口。
 * - 预览文档的整页导航（DSH 里少见）：拉回 `/proxy/<port>/` 前缀，避免把页面壳当 DSH 页。
 */
async function previewDocumentRequest(event: SwFetchEvent, url: URL): Promise<Response> {
  const client = await scope.clients.get(event.clientId);
  const port = client === undefined ? undefined : previewDocumentPort(client.url);
  if (port === undefined) {
    if (!isDshStaticPath(url.pathname)) return fetch(event.request);
    const answer = await staticAsset(event.request, url.search);
    if (answer.persist !== undefined) event.waitUntil(answer.persist.catch(() => undefined));
    return answer.response;
  }
  if (event.request.mode === "navigate") {
    // 被预览页面自己的整页跳转（登出/回首页/相对路径导航）：留在预览前缀里。
    return Response.redirect(
      new URL(`/proxy/${String(port)}${url.pathname}${url.search}`, url).href,
      307,
    );
  }
  const pathWithSearch = url.pathname + url.search;
  if (isLocalStatic(url.pathname) && isDshStaticPath(url.pathname)) {
    recordPreview(event.request.method, url.pathname, "local");
    const answer = await staticAsset(event.request, url.search);
    if (answer.persist !== undefined) event.waitUntil(answer.persist.catch(() => undefined));
    return withSourceHeaders(answer.response, "local");
  }
  if (url.pathname.startsWith(DSH_STATIC_PREFIX)) {
    // 精确清单是"抽出来的静态产物"与"被代理的 DSH 服务"同一版本的断言：
    // 这里命中说明两边不是同一份构建（版本漂移）。不回退到缓存的静态资源，回投后端拿真实结果。
    previewStats.drift += 1;
    console.warn(
      `[sw] preview static drift: ${url.pathname} is not in /dsh-frontend.json ` +
        `(manifest version ${localStaticVersion ?? "?"}); falling back to the backend, rebuild the frontend static assets`,
    );
  }
  return relayFetch(event, port, pathWithSearch);
}

/**
 * `/plugins/**`：静态插件产物走 capability；**SSE 例外**（`/plugins/events`）必须走 relay。
 *
 * 为什么：capability 那条 MessageChannel 是"一次整块响应"（页面等到完整 body 才回），
 * 而 SSE 永远不结束 —— 走 capability 会让这条流悬着、事件收不到。relay 是流式的，
 * 所以来自预览文档的 `text/event-stream` 请求按文档端口回投。
 */
async function pluginsRequest(event: SwFetchEvent, url: URL): Promise<Response> {
  const accept = event.request.headers.get("accept") ?? "";
  if (accept.includes("text/event-stream") && event.clientId !== "") {
    const client = await scope.clients.get(event.clientId);
    const port = client === undefined ? undefined : previewDocumentPort(client.url);
    if (port !== undefined) return relayFetch(event, port, url.pathname + url.search);
  }
  recordPreview(event.request.method, url.pathname, "capability");
  return viaPage(event.request);
}

/** 一条 `/proxy/<port>/<path>`（请求路径本身就在前缀下）的分流。 */
async function servePreviewPath(
  event: SwFetchEvent,
  port: number,
  pathWithSearch: string,
): Promise<Response> {
  const method = event.request.method;
  // 相对资源（`./assets/index.js` → `/proxy/<port>/assets/index.js`）：剥掉前缀按站点根判断。
  const queryIndex = pathWithSearch.search(/[?#]/u);
  const pathOnly = queryIndex === -1 ? pathWithSearch : pathWithSearch.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : pathWithSearch.slice(queryIndex);
  if (pathOnly.startsWith("/plugins/")) {
    // 插件产物由 DSH 的 webserver 提供（走页面的 capability 桥），不能走代理也不能进网络。
    // DSH 注入的 bootstrap/`__DSH_BOOT__` 条目是**文档相对**的（`plugins/...`），所以这里
    // 会看到 `/proxy/<port>/plugins/...`：剥掉前缀按站点根走现有 capability 规则。
    // SSE（`/plugins/events`）例外：capability 是一次整块响应，长流必须回投。
    const accept = event.request.headers.get("accept") ?? "";
    if (accept.includes("text/event-stream")) {
      return relayFetch(event, port, pathWithSearch);
    }
    recordPreview(method, pathOnly, "capability");
    const rewritten = new Request(new URL(pathOnly + search, self.location.origin).href, {
      method,
      headers: event.request.headers,
    });
    return viaPage(rewritten);
  }
  if (isDshStaticPath(pathOnly) && isLocalStatic(pathOnly)) {
    recordPreview(method, pathOnly, "local");
    // 缓存 key 必须与站点根那份一致（同一个文件），否则 CacheStorage 里会出现两份。
    const localRequest = new Request(new URL(pathOnly + search, self.location.origin).href, {
      method,
      headers: event.request.headers,
    });
    const answer = await staticAsset(localRequest, search);
    if (answer.persist !== undefined) event.waitUntil(answer.persist.catch(() => undefined));
    return withSourceHeaders(answer.response, "local");
  }
  if (isDshStaticPath(pathOnly) && pathOnly.startsWith(DSH_STATIC_PREFIX)) {
    previewStats.drift += 1;
    console.warn(
      `[sw] preview static drift: ${pathOnly} is not in /dsh-frontend.json ` +
        `(manifest version ${localStaticVersion ?? "?"}); falling back to the backend, rebuild the frontend static assets`,
    );
  }
  return relayFetch(event, port, pathWithSearch);
}

/** 复制一份响应并打上来源标记（诊断：一眼看出有没有进代理）。 */
function withSourceHeaders(response: Response, source: string): Response {
  const headers = new Headers(response.headers);
  headers.set("x-dshweb-source", source);
  headers.set("cross-origin-resource-policy", "same-origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// 预览 relay：SW ↔ 顶层页面（无状态询问）

/**
 * 把一条请求交给持有机器/DSH 的顶层页面。
 *
 * 无状态：每个请求重新询问所有顶层页面（独立 MessagePort），由能服务这个端口的页面
 * `accept`。协议：
 *
 *   SW→page `{t:"dshweb-preview-fetch", port, method, path, headers, body}`
 *   page→SW `{t:"accept"}`、`{t:"head", status, statusText, headers, target}`、
 *           `{t:"chunk", data}`…、`{t:"end"}` | `{t:"error", status, message}`
 *   SW→page `{t:"more"}`（放行一块）、`{t:"cancel"}`
 *
 * 浏览器随时会回收空闲 SW，SW 不能持有 VM 连接；页面才是持有 kernel 的那一侧。
 * `waitUntil` 把 SW 的生命周期挂到 body 结束（否则长流/大文件会被掐断）。
 */
async function relayFetch(
  event: SwFetchEvent,
  port: number,
  pathWithSearch: string,
): Promise<Response> {
  const request = event.request;
  const method = request.method;
  const sendBody = method !== "GET" && method !== "HEAD";
  const body = sendBody ? await request.arrayBuffer() : undefined;
  const headers: [string, string][] = [];
  for (const [name, value] of request.headers) {
    const normalized = name.toLowerCase();
    if (PREVIEW_DROP_HEADERS.has(normalized)) continue;
    if (normalized.startsWith("sec-")) continue;
    // 浏览器会带我们站点的 cookie/authorization/origin：不能泄漏给被预览的服务。
    if (
      normalized === "cookie" ||
      normalized === "authorization" ||
      normalized === "origin" ||
      normalized === "referer"
    )
      continue;
    headers.push([name, value]);
  }

  const all = await scope.clients.matchAll({ includeUncontrolled: true, type: "window" });
  const pages = all.filter((candidate) => {
    const pathname = new URL(candidate.url).pathname;
    return (
      !PREVIEW_RE.test(pathname) &&
      (candidate.frameType === "top-level" || candidate.frameType === undefined)
    );
  });
  // 剪掉已经消失的页面登记（关掉的标签页、被替换的 client id）。
  if (previewServers.size > 0) {
    const alive = new Set(all.map((candidate) => candidate.id));
    for (const id of [...previewServers.keys()]) if (!alive.has(id)) previewServers.delete(id);
  }
  const gone = `no open DSHWeb page is serving port ${String(port)}: the preview requires the page that runs this machine in this browser.`;
  if (pages.length === 0) {
    recordPreview(method, pathWithSearch, "relay", 502);
    return textResponse(gone, 502);
  }

  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  event.waitUntil(done);

  const response = new Promise<Response>((resolve) => {
    let owner: MessagePort | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    let wake: (() => void) | null = null;
    let resolvedTarget = "unknown";
    const ports: MessagePort[] = [];
    const clearTimer = (): void => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const settle = (value: Response): void => {
      clearTimer();
      resolve(value);
    };
    const end = (): void => {
      clearTimer();
      for (const held of ports) {
        try {
          held.close();
        } catch {
          // 已经关了。
        }
      }
      finish();
    };
    const message = {
      t: "dshweb-preview-fetch",
      port,
      method,
      path: pathWithSearch,
      headers,
      ...(body === undefined ? {} : { body }),
    };
    const onMessage = (port1: MessagePort, data: unknown): void => {
      const frame = data as { t?: unknown } | null;
      if (frame === null || typeof frame.t !== "string") return;
      if (owner === null) {
        if (frame.t !== "accept") return;
        owner = port1;
        for (const held of ports) if (held !== port1) held.close();
        ports.length = 0;
        ports.push(port1);
        clearTimer();
        timer = setTimeout(() => {
          port1.postMessage({ t: "cancel" });
          settle(
            textResponse(
              `the backend on port ${String(port)} returned no response head within ${String(PREVIEW_HEAD_MS / 1000)} s.`,
              504,
            ),
          );
          end();
        }, PREVIEW_HEAD_MS);
        return;
      }
      if (port1 !== owner) {
        // 被预览文档里的嵌套页面也可能持有 client：只认第一个 accept 的页面。
        try {
          port1.close();
        } catch {
          // 已经关了。
        }
        return;
      }
      if (frame.t === "head") {
        onHead(frame as HeadFrame);
      } else if (frame.t === "chunk") {
        const data = (frame as { data?: ArrayBuffer }).data;
        if (data !== undefined && controller !== null) controller.enqueue(new Uint8Array(data));
      } else if (frame.t === "end") {
        if (controller !== null) {
          try {
            controller.close();
          } catch {
            // 已关闭。
          }
          controller = null;
        }
        end();
      } else if (frame.t === "error") {
        const failure = frame as { status?: number; message?: string };
        const text = failure.message ?? "preview relay failed.";
        if (controller !== null) {
          try {
            controller.error(new Error(text));
          } catch {
            // 已关闭。
          }
          controller = null;
        } else {
          settle(textResponse(text, failure.status ?? 502));
        }
        end();
      }
      if (wake !== null) {
        const resume = wake;
        wake = null;
        resume();
      }
    };
    const failNoPage = (): void => {
      recordPreview(method, pathWithSearch, "relay", 502);
      settle(textResponse(gone, 502));
      end();
    };
    /**
     * 问一轮：给这些页面各开一条 MessagePort，谁先 accept 谁赢。
     *
     * 分轮而不是一次广播：同一时刻可能有多个顶层页面（owner + follower），它们都能服务这个
     * 端口，但只有 owner 手里的 VM 不用跨标签 RPC。广播时每个页面都会真的去开一条 guest
     * 连接，SW 只认先到的、把其余端口关掉 —— 而**输的那一页无从得知**（`MessagePort` 对端
     * 关闭后 `postMessage` 静默丢弃），那条连接就永久占住连接池的一格。
     */
    const ask = (targets: readonly SwClient[], timeoutMs: number, onTimeout: () => void): void => {
      if (targets.length === 0) {
        onTimeout();
        return;
      }
      for (const candidate of targets) {
        const channel = new MessageChannel();
        ports.push(channel.port1);
        channel.port1.onmessage = (incoming) => onMessage(channel.port1, incoming.data);
        candidate.postMessage(message, [channel.port2]);
      }
      clearTimer();
      timer = setTimeout(onTimeout, timeoutMs);
    };
    // 有 owner 页在线就只问它；它没应答（冻结/正在关）才退回"问所有页面"。
    const owners = pages.filter((candidate) => previewServers.get(candidate.id) === true);
    const others = pages.filter((candidate) => !owners.includes(candidate));
    if (owners.length > 0) {
      ask(owners, PREVIEW_OWNER_ACCEPT_MS, () => ask(others, PREVIEW_ACCEPT_MS, failNoPage));
    } else {
      ask(pages, PREVIEW_ACCEPT_MS, failNoPage);
    }

    /** 响应头帧：过滤 → 重写 Location → COEP/CORP → 可选注入 shim。 */
    function onHead(frame: HeadFrame): void {
      if (frame.status < 200 || frame.status > 599) {
        settle(textResponse(`backend returned an invalid status ${String(frame.status)}.`, 502));
        end();
        return;
      }
      if (typeof frame.target === "string") {
        resolvedTarget = frame.target;
        if (resolvedTarget === "runtime" || resolvedTarget === "guest")
          previewStats.target[resolvedTarget] += 1;
        else previewStats.target.unknown += 1;
      }
      const prefix = `/proxy/${String(port)}`;
      const headers = new Headers();
      for (const [name, value] of frame.headers) {
        const normalized = name.toLowerCase();
        if (PREVIEW_DROP_HEADERS.has(normalized)) continue;
        try {
          headers.append(name, normalized === "location" ? relocate(value, prefix, port) : value);
        } catch {
          // 浏览器拒绝的头值：丢掉，不让一个坏头毁掉整条响应。
        }
      }
      headers.set("cross-origin-embedder-policy", PREVIEW_COEP);
      headers.set("cross-origin-resource-policy", "same-origin");
      headers.set("x-dshweb-target", resolvedTarget);
      recordPreview(method, pathWithSearch, `relay-${resolvedTarget}`, frame.status);
      let stream: ReadableStream<Uint8Array> | null = null;
      if (!PREVIEW_NULL_BODY.has(frame.status) && method !== "HEAD") {
        stream = new ReadableStream<Uint8Array>({
          start(next) {
            controller = next;
          },
          // 页面按 `more` 放行下一块：这里每 pull 一次要一块，别一次把队列抽干。
          pull() {
            owner?.postMessage({ t: "more" });
            return new Promise<void>((resolve) => {
              wake = resolve;
            });
          },
          cancel() {
            owner?.postMessage({ t: "cancel" });
            controller = null;
            end();
          },
        });
        if (wantsShim(request, frame.status, headers)) {
          stream = stream.pipeThrough(shimInjector(shimTag(port)));
          headers.delete("content-length");
        }
      }
      let built: Response;
      try {
        built = new Response(stream, {
          status: frame.status,
          statusText: frame.statusText,
          headers,
        });
      } catch {
        built = new Response(stream, { status: frame.status, headers });
      }
      settle(built);
      if (stream === null && owner !== null) {
        owner.postMessage({ t: "cancel" });
        end();
      }
    }
  });
  return response;
}

interface HeadFrame {
  readonly t: "head";
  readonly status: number;
  readonly statusText?: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly target?: string;
}

/** 把重定向地址挪回前缀下：root-relative，或指向 localhost/127.0.0.1:<port> 的绝对 URL。 */
function relocate(value: string, prefix: string, port: number): string {
  if (value.startsWith("/") && !value.startsWith("//")) return prefix + value;
  if (!/^https?:\/\//iu.test(value)) return value; // 相对本次请求：本来就在前缀下
  try {
    const target = new URL(value);
    const local =
      target.hostname === "localhost" ||
      target.hostname === "127.0.0.1" ||
      target.hostname === "[::1]";
    if (local && target.protocol === "http:" && (target.port || "80") === String(port)) {
      return prefix + target.pathname + target.search + target.hash;
    }
  } catch {
    // 不是 URL：原样
  }
  return value;
}

/** 只给"导航 + 2xx + 非 206 + 无 content-encoding 的 HTML"注入 shim。 */
function wantsShim(request: Request, status: number, headers: Headers): boolean {
  if (request.mode !== "navigate" || status < 200 || status > 299 || status === 206) return false;
  if (headers.has("content-encoding")) return false;
  return /^\s*text\/html\b/iu.test(headers.get("content-type") ?? "");
}

/**
 * shim 标签：带上端口（页面 relay 据此把 ws:// 连接解析到被预览服务）与 CSP nonce。
 *
 * 这里**不需要** target 属性：后端只有 guest 一种（DSH 的 webserver 也是 guest 真
 * listener），SW 对此无状态。
 */
function shimTag(port: number): string {
  return `<script src="${PREVIEW_SHIM_URL}" data-dshweb-port="${String(port)}"></script>`;
}

/** doctype 之后的位置；-1 表示还要更多字节。 */
function shimOffset(bytes: Uint8Array, end: boolean): number {
  const text = String.fromCharCode(
    ...bytes.subarray(0, Math.min(bytes.length, PREVIEW_SNIFF_BYTES)),
  );
  const bom = text.startsWith("\uFEFF") ? 3 : 0;
  const match = /^(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/iu.exec(text.slice(bom));
  if (match !== null) return bom + match[0].length;
  if (end || bytes.length >= PREVIEW_SNIFF_BYTES) return bom;
  const rest = text.slice(bom).replace(/^(?:\s|<!--[\s\S]*?-->)*/u, "");
  const open =
    rest.startsWith("<!--") ||
    (rest.length < 9 ? "<!doctype".startsWith(rest.toLowerCase()) : /^<!doctype/iu.test(rest));
  return open ? -1 : bom;
}

/** 在 shimOffset 处插一次 tag 的 body transform（边收边改，不攒整个 HTML）。 */
function shimInjector(tag: string): TransformStream<Uint8Array, Uint8Array> {
  const bytes = new TextEncoder().encode(tag);
  let head = new Uint8Array(0);
  let done = false;
  const emit = (controller: TransformStreamDefaultController<Uint8Array>, at: number): void => {
    done = true;
    const out = new Uint8Array(head.length + bytes.length);
    out.set(head.subarray(0, at));
    out.set(bytes, at);
    out.set(head.subarray(at), at + bytes.length);
    head = new Uint8Array(0);
    controller.enqueue(out);
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (done) {
        controller.enqueue(chunk);
        return;
      }
      const merged = new Uint8Array(head.length + chunk.length);
      merged.set(head);
      merged.set(chunk, head.length);
      head = merged;
      const at = shimOffset(head, false);
      if (at >= 0) emit(controller, at);
    },
    flush(controller) {
      if (!done) emit(controller, shimOffset(head, true));
    },
  });
}

/** 一次 fetch 的答案：交给页面的响应，以及（可选的）需要活到落盘的缓存写入。 */
interface Answer {
  readonly response: Response;
  /** 缓存写入；用 `event.waitUntil` 挂住 SW 的生命周期，见 `serve`。 */
  readonly persist?: Promise<void>;
}

/**
 * 把"响应 + 缓存写入"接到 fetch 事件上。
 *
 * 关键一：**缓存写入必须挂 `event.waitUntil`**。`respondWith` 的 promise 一 resolve，
 * 浏览器就可能回收 SW；fire-and-forget 的 `cache.put` 会在半路被掐断，CacheStorage
 * 永远是空的。写缓存动辄几十 MB，这个窗口足够大，必须显式延寿。
 *
 * 关键二：`remember` 必须**同步 clone** 响应（见那里的注释），不能等到 `.then` 里再 clone。
 */
function serve(event: SwFetchEvent, answer: Promise<Answer>): void {
  event.respondWith(answer.then((value) => value.response));
  event.waitUntil(answer.then((value) => value.persist).catch(() => undefined));
}

/**
 * 通过页面取资源。
 *
 * Service Worker 不能直接访问页面的桥，只能把请求转给一个受控页面，由页面的 guest
 * fetch 取回后把 status/headers/body 传回来，再在这里重建 Response。
 */
async function viaPage(request: Request): Promise<Response> {
  const clients = await scope.clients.matchAll({ includeUncontrolled: true, type: "window" });
  const client =
    clients.find((candidate) => (candidate as { frameType?: string }).frameType === "top-level") ??
    clients[0];
  if (client === undefined) return new Response("no page", { status: 503 });
  const channel = new MessageChannel();
  const result = new Promise<{ status: number; headers: [string, string][]; body: ArrayBuffer }>(
    (resolve) => {
      channel.port1.onmessage = (
        event: MessageEvent<{ status: number; headers: [string, string][]; body: ArrayBuffer }>,
      ) => resolve(event.data);
    },
  );
  client.postMessage({ type: "dshweb-fetch", url: request.url, method: request.method }, [
    channel.port2,
  ]);
  const answer = await result;
  return new Response(answer.body, { status: answer.status, headers: answer.headers });
}

/** 缓存优先；命中的响应直接返回。 */
async function fromCache(cacheName: string, request: Request): Promise<Response | undefined> {
  try {
    const cache = await caches.open(cacheName);
    return await cache.match(request);
  } catch {
    // Cache Storage 不可用（隐私模式 / 配额被拒）时按未命中处理
    return undefined;
  }
}

/**
 * 写缓存；失败不影响这次响应。返回的 promise 必须由调用方挂到 `event.waitUntil`
 * （见 `serve`）。
 *
 * **clone 必须在这里同步做**：`cache.put` 要等 `caches.open` 的 promise，而那时响应
 * 体已经被页面消费掉了；等到 `.then` 里再 `response.clone()` 会抛
 * `TypeError: Response body is already used`，被 catch 吞掉后缓存永远是空的。
 *
 * `pruneFamily`：写完这条后删掉同一份资产（tree/index/node-lib）的其它 hash 条目。
 * 缓存 key 是完整 URL，重建后没有任何页面会再请求上一版文件名；不删就每重建一次多占 43 MB。
 */
function remember(
  cacheName: string,
  request: Request,
  response: Response,
  pruneFamily?: RuntimeFamily,
): Promise<void> {
  if (response.status !== 200 || !response.ok) return Promise.resolve();
  const copy = response.clone();
  return caches
    .open(cacheName)
    .then(async (cache) => {
      await cache.put(request, copy);
      if (pruneFamily !== undefined) await pruneOtherHashes(cache, pruneFamily, request.url);
    })
    .catch(() => {});
}

/** 同一份资产只保留当前 hash 条目（见 `remember`）。 */
async function pruneOtherHashes(
  cache: Cache,
  family: RuntimeFamily,
  currentUrl: string,
): Promise<void> {
  for (const key of await cache.keys()) {
    if (key.url === currentUrl) continue;
    if (runtimeAssetFamily(new URL(key.url).pathname) !== family) continue;
    await cache.delete(key);
  }
}

/** 路径 → 资产族；只对当前构建的 asset map 路径有意义。 */
function runtimeAssetFamily(pathname: string): RuntimeFamily | undefined {
  if (pathname === RUNTIME_ASSETS.tree.path) return "tree";
  if (pathname === RUNTIME_ASSETS.index.path) return "index";
  if (pathname === RUNTIME_ASSETS.nodeLib.path || pathname === RUNTIME_ASSETS.nodeLibGz.path)
    return "nodeLib";
  if (pathname === RUNTIME_ASSETS.tlsWasm.path) return "tlsWasm";
  if (pathname === RUNTIME_ASSETS.distro.path) return "distro";
  return undefined;
}

/**
 * DSH 静态资源：cache → 网络。
 *
 * 清单是版本断言的真源，不能被上一版缓存糊弄；它很小，每次都向静态托管要新的。
 * 网络若回 SPA fallback（`index.html` + 200），拿它当 JS 缓存下来会一直白屏 ——
 * 这里直接把它翻译成 404，而不是把 HTML 塞进缓存。
 */
async function staticAsset(request: Request, search: string): Promise<Answer> {
  if (new URL(request.url).pathname === "/dsh-frontend.json") {
    try {
      const fresh = await fetch(request, { cache: "no-store" });
      if (fresh.ok) return { response: fresh };
    } catch {}
  }
  const cached = await fromCache(CACHE_NAME, request);
  if (cached !== undefined) return { response: cached };

  let network: Response | undefined;
  try {
    network = await fetch(request);
  } catch {
    network = undefined;
  }
  if (network === undefined) {
    return {
      response: new Response(`asset unavailable: ${new URL(request.url).pathname}${search}`, {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    };
  }
  const type = network.headers.get("content-type") ?? "";
  const looksLikeFallback =
    HAS_EXTENSION.test(new URL(request.url).pathname) && type.includes("text/html");
  if (looksLikeFallback) {
    return {
      response: new Response(`asset not found: ${new URL(request.url).pathname}${search}`, {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    };
  }
  return {
    response: network,
    ...(network.ok ? { persist: remember(CACHE_NAME, request, network) } : {}),
  };
}

/**
 * 运行时资产：cache-first（文件名里已有内容 hash，命中即内容正确）。
 *
 * 未命中回源，只有 `200 + 非 HTML` 才写缓存。dev 服务器对缺失的 `public/` 文件会落到
 * SPA fallback（`200 + index.html`）：把它当二进制缓存下来会让树容器一直解析失败，
 * 所以翻译成 404，让页面给出"先跑 image:blob / worker:assets"的真实提示。
 */
async function runtimeAsset(request: Request): Promise<Answer> {
  const cached = await fromCache(RUNTIME_CACHE_NAME, request);
  if (cached !== undefined) return { response: cached };

  let network: Response | undefined;
  try {
    network = await fetch(request);
  } catch {
    network = undefined;
  }
  if (network === undefined) {
    return {
      response: textResponse(
        `runtime asset unavailable (network error): ${new URL(request.url).pathname}`,
        503,
      ),
    };
  }
  if (!network.ok) return { response: network };
  if (isHtmlResponse(network)) {
    return {
      response: textResponse(
        `runtime asset not found: ${new URL(request.url).pathname} (got an HTML fallback). ` +
          "Run `pnpm image:blob` / `pnpm --filter @dshweb/app worker:assets` in the repo root first.",
        404,
      ),
    };
  }
  const family = runtimeAssetFamily(new URL(request.url).pathname);
  return { response: network, persist: remember(RUNTIME_CACHE_NAME, request, network, family) };
}

/**
 * Vite `/app-assets/**` 产物：cache-first。
 *
 * 文件名由构建器写成 `[name]-[hash].[ext]`，内容与 URL 绑定；命中即正确。未命中回源，
 * 只缓存 `200 + 非 HTML`，避免 dev SPA fallback 被塞进缓存。
 */
async function immutableAsset(request: Request): Promise<Answer> {
  const cached = await fromCache(IMMUTABLE_CACHE_NAME, request);
  if (cached !== undefined) return { response: cached };
  let network: Response | undefined;
  try {
    network = await fetch(request);
  } catch {
    network = undefined;
  }
  if (network === undefined) {
    return {
      response: textResponse(
        `asset unavailable (network error): ${new URL(request.url).pathname}`,
        503,
      ),
    };
  }
  if (!network.ok) return { response: network };
  if (isHtmlResponse(network)) {
    return {
      response: textResponse(
        `asset not found: ${new URL(request.url).pathname} (got an HTML fallback)`,
        404,
      ),
    };
  }
  return { response: network, persist: remember(IMMUTABLE_CACHE_NAME, request, network) };
}

/** `activate`：删掉别的 `dshweb-assets-*` 缓存。 */
async function pruneOldStaticCaches(): Promise<void> {
  try {
    for (const name of await caches.keys()) {
      if (name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME) await caches.delete(name);
    }
  } catch {
    // Cache Storage 不可用：没有东西可清。
  }
}

/** `activate`：删掉别的 `dshweb-immutable-*` 缓存。 */
async function pruneOldImmutableCaches(): Promise<void> {
  try {
    for (const name of await caches.keys()) {
      if (name.startsWith(IMMUTABLE_CACHE_PREFIX) && name !== IMMUTABLE_CACHE_NAME)
        await caches.delete(name);
    }
  } catch {
    // Cache Storage 不可用：没有东西可清。
  }
}

/**
 * `activate`：删掉别的 `dshweb-runtime-*` 缓存。
 *
 * 缓存名带版本号是为了这种迁移：缓存格式/规则变了就换名字，上一版缓存整体删掉，
 * 不留下没人引用的几十 MB。
 */
async function pruneOldRuntimeCaches(): Promise<void> {
  try {
    for (const name of await caches.keys()) {
      if (name.startsWith(RUNTIME_CACHE_PREFIX) && name !== RUNTIME_CACHE_NAME)
        await caches.delete(name);
    }
  } catch {
    // Cache Storage 不可用：没有东西可清。
  }
}

/**
 * `activate`：按构建期 asset map 清掉运行时缓存里当前版本之外的条目。
 *
 * 正常换代由 `remember(..., pruneFamily)` 在写新条目时顺手清掉；这里兜一层覆盖
 * "换版本后没打开过页面"的情况。缓存名已经带 buildId，旧缓存整体删除；这个函数
 * 只处理同一 buildId 下理论上不会出现的 stale 条目。
 */
async function pruneStaleRuntimeAssets(): Promise<void> {
  try {
    const cache = await caches.open(RUNTIME_CACHE_NAME);
    for (const key of await cache.keys()) {
      const pathname = new URL(key.url).pathname;
      if (runtimeAssetFamily(pathname) === undefined) continue;
      if (RUNTIME_ASSET_PATHS.has(pathname)) continue;
      await cache.delete(key);
    }
  } catch {
    // Cache Storage 不可用：跳过。
  }
}

function isHtmlResponse(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").includes("text/html");
}

function textResponse(body: string, status: number): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}
