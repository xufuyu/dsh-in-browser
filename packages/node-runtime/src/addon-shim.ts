/**
 * `node-addon-require-builtin` 的替身：DSH 的 cordis 插件加载器靠它拿
 * `internal/modules/esm/loader` 的 cascaded loader；拿不到时插件导入回落到原生 `import()`
 * （V8 读真实磁盘，打包后的树在 Node 里加载不了）。这里把 resolveSync/getOrCreateModuleJob/
 * import 指到我们的 `ModuleLoader`，`esm/resolve`、`helpers`、`cjs/loader` 给最小可用面。
 *
 * 另外暴露两份 DSH 的 HMR 需要的 Node 形状：
 *   - `loadCache`：Node 24 的 `LoadCache`（`Map<url, {[type]: job}>`）。缺了它
 *     `dsh-hmr` 的 `hasEsmCache()` 为假，插件启用/停用只能"重启生效"；
 *   - `loader`：同一个门面，供 `internal/modules/esm/loader` 的 `--expose-internals` 路径共用，
 *     否则 cordis 会绕过替身拿到 Node 那个**空** cache，HMR 会误判"没有模块变化"。
 */
import {
  fromFileUrl,
  namespaceOf,
  toFileUrl,
  type EsmModuleView,
  type ModuleLoader,
} from "./module-loader.ts";

type Attributes = Record<string, unknown> | undefined;

interface ResolveRequest {
  readonly specifier: string;
  readonly attributes?: Attributes;
}

/** Node `module_job` 状态里 HMR 会读的几个：4 = evaluated。 */
const MODULE_STATUS_EVALUATED = 4;

/**
 * Node `ModuleJob` 的最小子集：`dsh-hmr` 读 `getStatus()`/`getNamespace()`/`linked`，
 * 并且两种写法都出现（`job.getNamespace()` 与 `job.module.getNamespace()`），所以 `module`
 * 指回自己：两种读法拿到同一个对象。
 */
interface EsmJob {
  readonly url: string;
  readonly module: EsmJob;
  readonly linked: Promise<readonly EsmJob[]>;
  getStatus(): number;
  getNamespace(): unknown;
}

/** Node 的 `LoadCache` 形状：URL → 按类型分的 job（`module` / `commonjs`）。 */
export type EsmJobCache = Map<string, Record<string, EsmJob>>;

export interface NodeAddonShim {
  requireBuiltin(moduleId: string): unknown;
  /** `internal/modules/esm/loader` 的门面（cordis 的 `requireInternal` 用它）。 */
  readonly loader: Record<string, unknown>;
  /** Node 形状的 ESM job cache：HMR 的比对与计划都读它。 */
  readonly loadCache: EsmJobCache;
}

const CONDITIONS_ESM = ["node", "import", "module", "default"];
const CONDITIONS_CJS = ["node", "require", "default"];

export function createNodeAddonShim(loader: ModuleLoader): NodeAddonShim {
  const baseDirectory = (parentUrl: string | undefined): string => {
    if (parentUrl === undefined) return "/";
    const parentPath = fromFileUrl(parentUrl);
    return parentUrl.endsWith("/") ? parentPath : posixishDirname(parentPath);
  };

  const resolveUrl = (specifier: string, parentUrl: string | undefined): string => {
    const resolved = loader.resolve(specifier, baseDirectory(parentUrl), "esm");
    return toFileUrl(resolved.filename);
  };

  const loadCache: EsmJobCache = new Map();
  /** 我们发布过 job 的 URL：只有这些才允许"cache 里没有 ⇒ 加载器缓存失效"的推断。 */
  const published = new Set<string>();

  const jobFor = (view: EsmModuleView): EsmJob => {
    let linked: Promise<readonly EsmJob[]> | undefined;
    const job: EsmJob = {
      url: view.url,
      get module(): EsmJob {
        return job;
      },
      get linked(): Promise<readonly EsmJob[]> {
        linked ??= Promise.resolve(
          view.dependencies
            .map((url) => loadCache.get(url)?.module)
            .filter((child): child is EsmJob => child !== undefined),
        );
        return linked;
      },
      getStatus: () => MODULE_STATUS_EVALUATED,
      getNamespace: () => view.exports,
    };
    return job;
  };

  // 加载器每求值完一个 ESM 模块就同步一份 job（订阅时会先回放已加载的）。
  loader.onEsmLoad((view) => {
    published.add(view.url);
    loadCache.set(view.url, { module: jobFor(view) });
  });

  const cascaded = {
    version: "dshweb",
    loadCache,
    /** v2 签名：`(parentURL, { specifier, attributes })` → `{ url }`。 */
    resolveSync(parentUrl: string, request: ResolveRequest) {
      return { url: resolveUrl(request.specifier, parentUrl) };
    },
    /** 只用于"是否有 v2 job API"的分类检查；真正常用的是 resolveSync。 */
    getOrCreateModuleJob(parentUrl: string, request: ResolveRequest) {
      return { url: resolveUrl(request.specifier, parentUrl) };
    },
    async resolve(specifier: string, parentUrl?: string) {
      return resolveUrl(specifier, parentUrl);
    },
    async import(specifier: string, parentUrl?: string) {
      try {
        const resolved = loader.resolve(specifier, baseDirectory(parentUrl), "esm");
        const url = toFileUrl(resolved.filename);
        // HMR 的 `evict()` 只删 job cache 里的条目（`Map#delete` 走不到我们的代码），
        // 所以"发布过但缓存里没有了"就是逐出信号：加载器自己的模块缓存也要失效，
        // 下次 import 才会重新读文件（否则热替换拿到的还是旧模块）。
        if (published.has(url) && !loadCache.has(url)) {
          loader.invalidate(resolved.filename);
          published.delete(url);
        }
        return namespaceOf(loader.load(resolved.filename, resolved.format));
      } catch (error) {
        console.log(
          "[addon] import failed:",
          specifier,
          error instanceof Error ? error.stack : String(error),
        );
        throw error;
      }
    },
    /** 一些调用方会直接拿 `internal.import` 当函数用。 */
    get resolveSyncSignature(): string {
      return "v2";
    },
  };

  class Module {
    static _resolveFilename(request: string, parent?: { filename?: string }): string {
      return loader.resolveFrom(parent?.filename ?? "/noop.js", request);
    }

    static _nodeModulePaths(directory: string): string[] {
      const paths: string[] = [];
      let current = directory;
      for (;;) {
        if (!current.endsWith("node_modules")) paths.push(`${current}/node_modules`);
        const parent = posixishDirname(current);
        if (parent === current) break;
        current = parent;
      }
      return paths;
    }
  }

  const esmLoader = {
    getOrInitializeCascadedLoader: () => cascaded,
    getCascadedLoader: () => cascaded,
  };

  const internalModules = new Map<string, unknown>([
    ["internal/modules/esm/loader", esmLoader],
    ["internal/modules/cjs/loader", { Module }],
    ["internal/modules/helpers", { getCjsConditions: () => CONDITIONS_CJS }],
    [
      "internal/modules/esm/utils",
      { getDefaultConditions: () => CONDITIONS_ESM, getConditions: () => CONDITIONS_ESM },
    ],
    [
      "internal/modules/esm/resolve",
      {
        defaultResolve: (specifier: string, context: { parentURL?: string }) => ({
          url: resolveUrl(specifier, context?.parentURL),
        }),
      },
    ],
  ]);

  return {
    loader: esmLoader,
    loadCache,
    requireBuiltin(moduleId: string): unknown {
      if (internalModules.has(moduleId)) return internalModules.get(moduleId);
      throw Object.assign(
        new Error(`node-addon-require-builtin: ${JSON.stringify(moduleId)} is not provided`),
        {
          code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
        },
      );
    },
  };
}

/** Windows 与 POSIX 都能用的 dirname（URL 路径已统一成正斜杠）。 */
function posixishDirname(value: string): string {
  const normalized = value.replaceAll("\\", "/").replace(/\/+$/u, "");
  const index = normalized.lastIndexOf("/");
  if (index < 0) return normalized;
  if (index === 0) return "/";
  const parent = normalized.slice(0, index);
  return /^[A-Za-z]:$/u.test(parent) ? `${parent}/` : parent;
}
