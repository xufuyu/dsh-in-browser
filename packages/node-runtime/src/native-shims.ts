/**
 * 用**宿主原生实现**替换少数几个 Node 内部模块：`internal/url` / `internal/blob` 建立在
 * C++ 的 Ada 解析器与 Blob 句柄上，浏览器里没有，但平台自带等价物（`URL`、`Blob`）。
 * 对外语义尽量与 Node 一致（`fileURLToPath`/`pathToFileURL` 的 POSIX 分支）。
 */

/** `internal/url` 的导出面（只覆盖 Node 内建模块与 DSH 真正用到的部分）。 */
export function createUrlShim(): Record<string, unknown> {
  const URLImpl = globalThis.URL;
  const URLSearchParamsImpl = globalThis.URLSearchParams;

  const isURL = (value: unknown): value is URL => value instanceof URLImpl;

  const pathToFileURL = (path: string): URL => {
    // Windows：反斜杠转正斜杠、盘符前要有 `/`，否则 `file://D:\…` 不是合法 URL。
    let absolute = path.replaceAll("\\", "/");
    if (!absolute.startsWith("/")) absolute = `/${absolute}`;
    // 与 Node 的 `encodePathChars` 对齐：**只**转义路径里不能出现的字符
    // （`%`、控制字符、非 ASCII），`@`、`(`、`!` 这些保持原样。
    // 整段 `encodeURIComponent` 会把 `@scope` 写成 `%40scope`，于是
    // `import(pathToFileURL("@scope/pkg").href)` 变成一条要在磁盘上找 `%40scope` 的路径。
    const encoded = absolute.replace(/[%\u0000-\u001f\u007f-\uffff]/gu, (char) =>
      encodeURIComponent(char),
    );
    return new URLImpl(`file://${encoded}`);
  };

  const fileURLToPath = (input: string | URL): string => {
    const url = typeof input === "string" ? new URLImpl(input) : input;
    if (url.protocol !== "file:") {
      throw Object.assign(new TypeError(`The URL must be of scheme file: ${url.href}`), {
        code: "ERR_INVALID_URL_SCHEME",
      });
    }
    if (url.hostname !== "") {
      throw Object.assign(
        new TypeError(`File URL host must be "localhost" or empty: ${url.href}`),
        {
          code: "ERR_INVALID_FILE_URL_HOST",
        },
      );
    }
    const decoded = decodeURIComponent(url.pathname);
    // Windows 盘符：`/D:/x` → `D:/x`。
    return /^\/[A-Za-z]:\//u.test(decoded) ? decoded.slice(1) : decoded;
  };

  const toPathIfFileURL = (value: unknown): unknown => {
    if (isURL(value)) return value.protocol === "file:" ? fileURLToPath(value) : value;
    if (typeof value === "string" && value.startsWith("file://")) return fileURLToPath(value);
    return value;
  };

  const urlToHttpOptions = (url: URL): Record<string, unknown> => ({
    protocol: url.protocol,
    hostname: url.hostname,
    hash: url.hash,
    search: url.search,
    pathname: url.pathname,
    path: `${url.pathname}${url.search}`,
    href: url.href,
    port: url.port,
    auth:
      url.username === ""
        ? undefined
        : `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  });

  const domainToASCII = (domain: string): string => {
    if (domain === "") return "";
    try {
      return new URLImpl(`http://${domain}`).hostname;
    } catch {
      return "";
    }
  };

  return {
    URL: URLImpl,
    URLSearchParams: URLSearchParamsImpl,
    URLPattern: (globalThis as { URLPattern?: unknown }).URLPattern,
    isURL,
    /** url 遗留 API 的最小实现：DSH 主要用 URL/URLSearchParams 与 file 转换。 */
    parse: (input: string, _parseQueryString?: boolean, _slashesDenoteHost?: boolean) => {
      const url = new URL(input, "http://localhost");
      return {
        href: url.href,
        protocol: url.protocol,
        host: url.host,
        hostname: url.hostname,
        port: url.port,
        pathname: url.pathname,
        search: url.search,
        query: url.search.slice(1),
        hash: url.hash,
        path: url.pathname + url.search,
      };
    },
    format: (input: string | URL | Record<string, string>) => {
      if (typeof input === "string") return input;
      if (input instanceof URL) return input.toString();
      const value = input as Record<string, string>;
      const base =
        value.href ??
        `${value.protocol ?? "http:"}//${value.host ?? value.hostname ?? "localhost"}${value.pathname ?? "/"}${value.search ?? ""}${value.hash ?? ""}`;
      return base;
    },
    resolve: (from: string, to: string) => new URL(to, from).toString(),
    pathToFileURL,
    fileURLToPath,
    fileURLToPathBuffer: (input: string | URL): Uint8Array =>
      new TextEncoder().encode(fileURLToPath(input)),
    toPathIfFileURL,
    urlToHttpOptions,
    getURLHref: (value: string | URL): string => (typeof value === "string" ? value : value.href),
    getURLOrigin: (value: URL): string => value.origin,
    isURLInstance: isURL,
    domainToASCII,
    domainToUnicode: (domain: string): string => domain,
    // `url.format` 的遗留分类表；内部模块会引用它们。
    unsafeProtocol: new Set(["javascript", "javascript:"]),
    hostlessProtocol: new Set(["file", "file:"]),
    slashedProtocol: new Set([
      "http",
      "https",
      "ftp",
      "gopher",
      "file",
      "http:",
      "https:",
      "ftp:",
      "gopher:",
      "file:",
    ]),
  };
}

/** `internal/blob`：平台自带 `Blob`/`File`。 */
export function createBlobShim(): Record<string, unknown> {
  const scope = globalThis as {
    Blob?: typeof Blob;
    File?: typeof File;
    resolveObjectURL?: (url: string) => unknown;
  };
  const BlobImpl = scope.Blob;
  if (BlobImpl === undefined) throw new Error("node runtime: the host has no Blob");
  const FileImpl =
    scope.File ??
    class File extends BlobImpl {
      name: string;
      lastModified: number;
      constructor(bits: unknown[], name: string, options: { lastModified?: number } = {}) {
        super(bits as never, options as never);
        this.name = name;
        this.lastModified = options.lastModified ?? Date.now();
      }
    };
  return {
    Blob: BlobImpl,
    File: FileImpl,
    resolveObjectURL: scope.resolveObjectURL ?? (() => undefined),
  };
}

/** 默认的替换表：id → 导出对象。 */
export function createNativeOverrides(): Map<string, unknown> {
  const url = createUrlShim();
  return new Map<string, unknown>([
    ["internal/url", url],
    // `node:url` 也换成原生实现：Node 自己的 url 模块要 `url_pattern` binding（URLPattern），
    // 浏览器里没有；DSH 用到的面（URL/URLSearchParams/file 转换）这里都有。
    ["url", url],
    ["internal/blob", createBlobShim()],
  ]);
}

// 第三方原生模块替身（用户模块，不是 Node 内建模块）
//
// `createNativeOverrides()` 只给**内建模块**换实现（BuiltinLoader 的 override 表）；
// `node-pty` 是 DSH 用 `createRequire(import.meta.url)("node-pty")` 加载的用户模块，走
// `ModuleLoader.registerVirtual()`。两套机制不同，注册入口放在这里。

export {
  NODE_PTY_UNAVAILABLE_CODE,
  NodePtyUnavailableError,
  createNodePtyShim,
} from "./pty-shim.ts";
export type {
  NodePtyBackend,
  NodePtyDisposable,
  NodePtyExitEvent,
  NodePtyModule,
  NodePtyShimOptions,
  NodePtySpawnOptions,
  NodePtyTerminal,
} from "./pty-shim.ts";
import { createNodePtyShim, type NodePtyModule, type NodePtyShimOptions } from "./pty-shim.ts";

/** 只需要一个方法的注册表：`ModuleLoader` 满足它，测试里可给假对象。 */
export interface VirtualModuleRegistry {
  registerVirtual(specifier: string, exports: unknown): void;
}

/**
 * 把 node-pty 替身注册到用户模块加载器。
 *
 * 接线点：`assembleRuntime()` 里 `runtime.setModuleLoader(loader)` 之后调用一次。
 * 不传 `options.backend` 时 `require("node-pty")` 成功、`spawn()` 抛
 * `NodePtyUnavailableError` —— 首次与重试都是同一句可读错误，不会退化成
 * `terminalCtor is not a constructor`。
 */
export function registerPtyShim(
  registry: VirtualModuleRegistry,
  options: NodePtyShimOptions = {},
): NodePtyModule {
  const shim = createNodePtyShim(options);
  registry.registerVirtual("node-pty", shim);
  return shim;
}
