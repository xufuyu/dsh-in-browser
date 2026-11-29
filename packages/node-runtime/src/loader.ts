/**
 * 内建模块的 CommonJS 加载器（Node 的 `lib/**` 直接跑在它上面）：只提供 CJS 环境。
 * `exports/require/module/__filename/__dirname`、`primordials`、`internalBinding`、
 * `process`、`Buffer`、`global` 必须是全局，不能作为包装参数——有内建模块自己声明同名变量。
 */
import { internalLoaders } from "./bindings.ts";
import type { BindingRegistry } from "./bindings.ts";
import type { LibBundle } from "./bundle.ts";
import type { ProcessShim } from "./process.ts";

type ModuleExports = Record<string, unknown> | unknown;

interface LoadedModule {
  id: string;
  exports: unknown;
  filename: string;
  loaded: boolean;
  children: unknown[];
  paths: string[];
  require: unknown;
  parent: unknown;
}

interface ModuleRecord {
  readonly id: string;
  readonly filename: string;
  /** 活引用：模块可能在执行中重新赋值 `module.exports`。 */
  readonly module: LoadedModule;
  loaded: boolean;
}

export interface LoaderOptions {
  readonly bundle: LibBundle;
  readonly bindings: BindingRegistry;
  readonly process: ProcessShim;
  readonly primordials: Record<string, unknown>;
  /** 宿主提供的 `Buffer`；没有就传 `undefined`（用到它的模块会明确报错）。 */
  readonly Buffer?: unknown;
  /** 用原生实现替换的内部模块（`internal/url` 等），见 native-shims.ts。 */
  readonly overrides?: ReadonlyMap<string, unknown>;
}

export interface RequireFn {
  (id: string): unknown;
  resolve(id: string): string;
  readonly cache: ReadonlyMap<string, ModuleRecord>;
}

const NODE_PREFIX = "node:";

export class BuiltinLoader {
  private readonly bundle: LibBundle;
  private readonly bindings: BindingRegistry;
  private readonly process: ProcessShim;
  private readonly primordials: Record<string, unknown>;
  private readonly Buffer: unknown;
  private overrides: ReadonlyMap<string, unknown>;
  private readonly cache = new Map<string, ModuleRecord>();

  readonly require: RequireFn;

  constructor(options: LoaderOptions) {
    this.bundle = options.bundle;
    this.bindings = options.bindings;
    this.process = options.process;
    this.primordials = options.primordials;
    this.Buffer = options.Buffer;
    this.overrides = options.overrides ?? new Map();

    const require = ((id: string): unknown => this.load(id)) as RequireFn;
    require.resolve = (id: string) => this.resolveId(id);
    Object.defineProperty(require, "cache", { value: this.cache, enumerable: false });
    this.require = require;
  }

  private normalize(id: string): string {
    return id.startsWith(NODE_PREFIX) ? id.slice(NODE_PREFIX.length) : id;
  }

  private resolveId(id: string): string {
    const normalized = this.normalize(id);
    if (!this.bundle.has(normalized)) {
      throw Object.assign(new Error(`Cannot find module '${id}'`), {
        code: id.startsWith(NODE_PREFIX) ? "ERR_UNKNOWN_BUILTIN_MODULE" : "MODULE_NOT_FOUND",
      });
    }
    return `${NODE_PREFIX}${normalized}`;
  }

  /** 取一个内建模块（按 Node 的 CJS 语义缓存、支持循环依赖）。 */
  load(id: string): unknown {
    const normalized = this.normalize(id);
    if (this.overrides.has(normalized)) return this.overrides.get(normalized);
    const cached = this.cache.get(normalized);
    if (cached !== undefined) return cached.module.exports;

    const source = this.bundle.source(normalized);
    if (source === undefined) {
      throw Object.assign(new Error(`Cannot find module '${id}'`), {
        code: id.startsWith(NODE_PREFIX) ? "ERR_UNKNOWN_BUILTIN_MODULE" : "MODULE_NOT_FOUND",
      });
    }

    const filename = `${NODE_PREFIX}${normalized}`;
    const moduleObject: LoadedModule = {
      id: filename,
      exports: {},
      filename,
      loaded: false,
      children: [],
      paths: [],
      require: this.require,
      parent: null,
    };
    const record: ModuleRecord = { id: normalized, filename, module: moduleObject, loaded: false };
    // 先入缓存再执行：Node 的内建模块之间有循环依赖，而且模块可能重写 module.exports。
    this.cache.set(normalized, record);

    const factory = new Function(
      "exports",
      "require",
      "module",
      "__filename",
      "__dirname",
      "primordials",
      "process",
      `${source}\n//# sourceURL=${filename}`,
    );

    try {
      factory.call(
        moduleObject.exports,
        moduleObject.exports,
        this.require,
        moduleObject,
        filename,
        NODE_PREFIX,
        this.primordials,
        this.process,
      );
    } catch (error) {
      this.cache.delete(normalized);
      throw error;
    }

    // realm 的导出不在 `module.exports` 上（见 bindings.ts 的 setInternalLoaders）。
    if (normalized === "internal/bootstrap/realm" && internalLoaders.requireBuiltin !== undefined) {
      moduleObject.exports = internalLoaders.requireBuiltin(normalized);
    }
    moduleObject.loaded = true;
    record.loaded = true;
    return moduleObject.exports;
  }

  /** 用原生实现替换某个内建模块（`http` 等）：加载时优先返回它。 */
  setOverride(id: string, exports: unknown): void {
    this.overrides = new Map(this.overrides).set(id.replace(/^node:/u, ""), exports);
  }

  get loadedIds(): string[] {
    return [...this.cache.keys()];
  }
}

/**
 * 加载 `internal/per_context/primordials`：Node 的"内建对象快照"，所有内建模块都假设
 * 它存在。这份源码自己不声明 `primordials`（Node 的 bootstrap 建好对象后注入作用域），
 * 所以这里用参数传入，最后返回同一个对象。
 */
export function loadPrimordials(bundle: LibBundle): Record<string, unknown> {
  const source = bundle.source("internal/per_context/primordials");
  if (source === undefined) {
    throw new Error("[node-runtime] lib bundle is missing internal/per_context/primordials");
  }
  const factory = new Function("primordials", `${source}\nreturn primordials;`);
  return factory({}) as Record<string, unknown>;
}
