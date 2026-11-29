/**
 * `node:module` 的替换实现：`createRequire` 绑到用户模块加载器（Node 原生实现只认磁盘，
 * 不认 FsHost/VM 文件系统），`stripTypeScriptTypes`/`registerHooks` 转发到真实现。
 * `internalRequire` 由 `index.ts` 注入，本文件不依赖 BuiltinLoader 的形状。
 */
import type { ModuleHooks, ModuleHooksRegistration, ModuleLoader } from "./module-loader.ts";

export interface ModuleShimHost {
  /** 延迟取加载器：运行时先建，加载器后建。 */
  getLoader(): ModuleLoader | undefined;
  /** 内建模块判定（`node:` 前缀和裸内建名）。 */
  isBuiltin(id: string): boolean;
  builtinModules(): string[];
  /**
   * 加载 Node 自己的内建模块（TS 剥离/错误类型复用）。
   * 不提供时 `stripTypeScriptTypes` 会诚实报 ERR_NO_TYPESCRIPT。
   */
  internalRequire?(id: string): unknown;
}

const unavailable = (name: string): never => {
  throw Object.assign(new Error(`module.${name} is not available in the browser runtime`), {
    code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  });
};

function toPath(from: string | URL): string {
  const text = typeof from === "string" ? from : from.href;
  if (!text.startsWith("file://")) return text;
  const url = new URL(text);
  const path = decodeURIComponent(url.pathname);
  return /^\/[A-Za-z]:/u.test(path) ? path.slice(1) : path;
}

export function createModuleShim(host: ModuleShimHost): Record<string, unknown> {
  const createRequire = (from: string | URL): ((id: string) => unknown) => {
    const loader = host.getLoader();
    if (loader === undefined) {
      throw Object.assign(new Error("node:module: user module loader is not ready"), {
        code: "ERR_MODULE_LOADER_NOT_READY",
      });
    }
    const filename = toPath(from);
    const require = ((id: string) => loader.requireFrom(filename, id)) as ((
      id: string,
    ) => unknown) & {
      resolve(id: string): string;
      cache: unknown;
      paths: string[];
    };
    require.resolve = ((id: string) => loader.resolveFrom(filename, id)) as never;
    (require.resolve as { paths?: (id: string) => string[] }).paths = (id: string) =>
      host.isBuiltin(id) ? [] : loader.searchPaths(filename);
    // `require.cache` 要给**加载器真实缓存**的对象视图：DSH 的 HMR 靠
    // `Reflect.get(createRequire(...), "cache")` 枚举已加载的 CJS 模块，并 `delete` 条目来做逐出；
    // 给空对象会让它以为"没有模块"，删键也删不到我们的缓存。
    require.cache = loader.commonJsCache;
    require.paths = loader.searchPaths(filename);
    return require;
  };

  /**
   * 惰性加载 `internal/modules/typescript`：amaro（3.8 MB）由该模块的 `getLazy()` 推迟到
   * 第一次真正剥类型时才加载，不调用 `stripTypeScriptTypes` 的进程不付解析成本。
   */
  let typescriptModule:
    { stripTypeScriptTypes(code: string, options?: unknown): string } | undefined;
  const loadTypeScriptModule = (): {
    stripTypeScriptTypes(code: string, options?: unknown): string;
  } => {
    if (typescriptModule !== undefined) return typescriptModule;
    if (host.internalRequire === undefined) {
      throw Object.assign(
        new Error("node:module: no builtin module loader, cannot strip TypeScript"),
        {
          code: "ERR_NO_TYPESCRIPT",
        },
      );
    }
    typescriptModule = host.internalRequire("internal/modules/typescript") as {
      stripTypeScriptTypes(code: string, options?: unknown): string;
    };
    return typescriptModule;
  };

  class Module {
    id = "";
    filename = "";
    exports: unknown = {};
    loaded = false;
    children: unknown[] = [];
    paths: string[] = [];
    constructor(id = "") {
      this.id = id;
      this.filename = id;
    }
    static createRequire = createRequire;
    static isBuiltin(id: string): boolean {
      return host.isBuiltin(id);
    }
    static builtinModules = host.builtinModules();
  }

  return {
    createRequire,
    Module,
    builtinModules: host.builtinModules(),
    isBuiltin: host.isBuiltin,
    register: () => {},
    /**
     * `module.registerHooks({ resolve?, load? })` → 加载器的同步钩子链。
     * 校验/错误语义在 `ModuleLoader.registerHooks` 里（复用 Node 的错误类）。
     */
    registerHooks: (hooks: ModuleHooks): ModuleHooksRegistration => {
      const loader = host.getLoader();
      if (loader === undefined) {
        throw Object.assign(new Error("node:module: user module loader is not ready"), {
          code: "ERR_MODULE_LOADER_NOT_READY",
        });
      }
      return loader.registerHooks(hooks);
    },
    syncBuiltinESMExports: () => {},
    /**
     * Node 24 的公开 API：剥/转 TypeScript。实现/校验/错误全部委托给 Node 自己的
     * `internal/modules/typescript`（同一个 vendored 版本的 amaro），因此输出与
     * pinned Node 24.22.3 逐字一致（含 enum/namespace/参数属性在 strip-only 下的
     * `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`、sourceUrl/sourceMap 附加行）。
     */
    stripTypeScriptTypes: (code: string, options?: unknown): string =>
      loadTypeScriptModule().stripTypeScriptTypes(code, options),
    findSourceMap: () => undefined,
    SourceMap: class SourceMap {},
    constants: { compileCacheStatus: { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2 } },
    enableCompileCache: () => ({ status: 0, directory: undefined }),
    getCompileCacheDir: () => undefined,
    flushCompileCache: () => {},
    _resolveFilename: () => unavailable("_resolveFilename"),
    _load: () => unavailable("_load"),
  };
}
