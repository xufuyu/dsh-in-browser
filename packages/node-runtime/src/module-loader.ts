/**
 * 用户代码的模块加载器：按 Node 规则解析（相对路径、node_modules 向上查找、package.json
 * main/exports 条件、扩展名与 index 回退），ESM 走 lowering、CJS 直接包装、JSON 直接解析；
 * `node:*` 与内建模块交给 BuiltinLoader。动态 import 边的 TLA 包成 async 求值（缓存 Promise，
 * 循环抛 ERR_TLA_CYCLE），require/静态 import 边抛 ERR_REQUIRE_ASYNC_MODULE。
 */
import { errnoOf, type FsHost, type FsStatBatchItem } from "./fs-host.ts";
import type { AmbientStore } from "./als.ts";
import {
  mountAncestors,
  normalizeAbsolute,
  relativeToMount,
  treeModuleHint,
  type TreeModuleHint,
  type TreePackageGraph,
  type TreeVolume,
} from "./fs-tree.ts";
import { ESM_INJECTED, lowerModule, TRANSFORM_VERSION, type TransformResult } from "./transform.ts";
import { stripHashBang } from "./ast.ts";

export interface PathModule {
  join(...parts: string[]): string;
  dirname(path: string): string;
  resolve(...parts: string[]): string;
  isAbsolute(path: string): boolean;
}

/**
 * 模块加载器的诊断计数（e2e 读它）。
 *
 * 指标解释：
 *   - `sniff*`：运行期为了"这个 .js 是不是 ESM"而 acorn parse 的次数（容器索引命中时归零）；
 *   - `lower*`：运行期真正做 ESM→CJS 降级的次数（构建期预降级命中时归零）；
 *   - `aotHits`：直接复用容器里预降级 function body 的模块数；
 *   - `treeFormatHits`：从容器索引拿到 format 的次数。
 * 每项都拆出 `tree*`：`/opt/dsh` 只读树里的文件应当全部来自构建期索引，这两个数必须为 0。
 */
export interface ModuleLoaderStats {
  /** 已加载（进模块缓存）的模块数。 */
  loaded: number;
  sniffCalls: number;
  sniffTreeCalls: number;
  sniffMs: number;
  /**
   * "编译优先"命中次数（容器索引之外的同步边，见 `prepare()`）：每命中一次就省掉一次
   * 整文件的 acorn parse。`cjsCompileMs` 是这些编译的总耗时（本来就少不掉的那部分）。
   */
  cjsCompiles: number;
  cjsCompileMs: number;
  lowerCalls: number;
  lowerTreeCalls: number;
  lowerMs: number;
  aotHits: number;
  treeFormatHits: number;
  /** 构建期模块图命中：直接拿到依赖目标、跳过搜索链的次数。 */
  graphHits: number;
  /** 构建期模块图判定"镜像里没有这条依赖"、立即 MODULE_NOT_FOUND 的次数。 */
  graphMisses: number;
  /** 已识别的异步模块（含顶层 await）数：第一次识别时 +1。 */
  tlaModules: number;
  /** 动态 import 边真正启动 async 求值的次数（同一模块只算一次）。 */
  asyncEvaluations: number;
  /** 并发/重复动态 import 命中 Promise 缓存的次数（用来验证"只求值一次"）。 */
  asyncCacheHits: number;
}

/** 每加载多少个模块打一行 `[loader-stats]`（只走 debug 日志通道，默认不打印）。 */
const STATS_EVERY = 250;

export interface ModuleLoaderOptions {
  readonly fs: FsHost;
  readonly path: PathModule;
  readonly als: AmbientStore;
  /** 内建模块解析（`node:fs`、`path`、`internal/*`…）。 */
  readonly builtinRequire: (id: string) => unknown;
  readonly process: { cwd(): string };
  readonly log?: (message: string) => void;
  /**
   * `/opt/dsh` 的只读树索引：命中时直接用构建期判定的 format（以及预降级的 function body），
   * 跳过运行期的 acorn 嗅探/降级。没有索引的文件（`/data` 下的 profile、插件、用户代码）
   * 仍走原来的"解析 + 嗅探"逻辑，行为不变。
   */
  readonly tree?: { readonly mountPath: string; readonly volume: TreeVolume };
  /**
   * 构建期模块图（容器 v3 的 `graph`）：包名 → 目录、每个包的依赖解析结果、树里的
   * `node_modules` 根。不传就取 `tree.volume.graph`；两者都没有 = 走常规搜索链（老容器
   * / 探针）。见 `packages/image/src/build/module-graph.ts`。
   */
  readonly moduleGraph?: TreePackageGraph;
}

type ModuleExports = unknown;

// `module.registerHooks`（Node 24 的同步 hooks）：三条边共用一串钩子，按注册顺序的逆序
// 执行；不调 `next` 直接返回时必须带 `shortCircuit: true`，上下文对象在链上合并。
// 执行点在加载器（解析/读源/求值），module-shim 只负责转发。
export interface ModuleResolveContext {
  parentURL?: string;
  conditions: readonly string[];
  importAttributes?: Readonly<Record<string, string>> | null;
}

export interface ModuleResolveResult {
  url: string;
  format?: string;
  importAttributes?: Readonly<Record<string, string>>;
  /** 不调 `nextResolve` 直接返回时必须为 `true`（Node 的防呆校验）。 */
  shortCircuit?: boolean;
}

export type NextResolve = (
  specifier: string,
  context?: Partial<ModuleResolveContext>,
) => ModuleResolveResult;
export type ModuleResolveHook = (
  specifier: string,
  context: ModuleResolveContext,
  nextResolve: NextResolve,
) => ModuleResolveResult;

export interface ModuleLoadContext {
  format?: string;
  conditions: readonly string[];
  importAttributes?: Readonly<Record<string, string>> | null;
}

export interface ModuleLoadResult {
  format?: string;
  source?: string | ArrayBuffer | ArrayBufferView;
  /** 不调 `nextLoad` 直接返回时必须为 `true`。 */
  shortCircuit?: boolean;
}

export type NextLoad = (url: string, context?: Partial<ModuleLoadContext>) => ModuleLoadResult;
export type ModuleLoadHook = (
  url: string,
  context: ModuleLoadContext,
  nextLoad: NextLoad,
) => ModuleLoadResult;

export interface ModuleHooks {
  resolve?: ModuleResolveHook;
  load?: ModuleLoadHook;
}

export interface ModuleHooksRegistration {
  deregister(): void;
}

/** 钩子链的两种边：CJS（require/require.resolve）与 ESM（静态/动态 import）。 */
type HookEdge = "require" | "import";

/**
 * CJS / ESM 的默认 conditions（pinned Node 24 的默认值）。
 *
 * CJS：`['require','node','node-addons','module-sync']`
 * ESM：`['node','import','module-sync','node-addons']`
 * （`module-sync` 来自 Node 24 默认开启的 require(esm)，保留它才能让包的 `exports`
 * 条件与真 Node 一致。）
 */
const CJS_CONDITIONS: readonly string[] = Object.freeze([
  "require",
  "node",
  "node-addons",
  "module-sync",
]);
const ESM_CONDITIONS: readonly string[] = Object.freeze([
  "node",
  "import",
  "module-sync",
  "node-addons",
]);

/** 某个 hook 条目的注册记录：`deregister()` 靠它从链上摘掉。 */
interface RegisteredHooks extends ModuleHooks {
  readonly id: number;
}

/** Node `internal/errors.codes` 的最小结构（按需加载，拿不到时退回手工错误）。 */
type NodeErrorCtor = new (...args: unknown[]) => Error;
type NodeErrorCodes = Record<string, NodeErrorCtor | undefined>;

/** 用 Node 的错误类构造错误（`new Ctor(...args)`，args 来自调用点）。 */
function constructError(ctor: NodeErrorCtor, args: readonly unknown[]): Error {
  return Reflect.construct(ctor, args) as Error;
}

/** 兜底错误文案里的实参描述（有 Node 错误类时用不到）。 */
function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const type = typeof value;
  if (type === "string") return `type string (${JSON.stringify(value)})`;
  if (type === "number" || type === "boolean" || type === "bigint")
    return `type ${type} (${String(value)})`;
  if (type === "symbol") return `type symbol (${String(value)})`;
  if (type === "function") return `type function (${(value as { name?: string }).name ?? ""})`;
  return `an instance of ${(value as object).constructor?.name ?? "Object"}`;
}

/** 需要从"url + 可选文件路径"读一个模块时的内部目标。 */
interface LoadTarget {
  /** 模块缓存键：file 的真实路径，或非 file URL 的 href（`data:`/自定义 scheme/带 query 的 file:）。 */
  readonly key: string;
  /** 需要读宿主文件时的路径；非 file URL 为 undefined。 */
  readonly filename: string | undefined;
  /** import.meta.url / 钩子上下文里的 URL。 */
  readonly url: string;
  /** Node 格式名（`commonjs`/`module`/`json`/`builtin`/自定义），来自 resolve 结果。 */
  readonly format: string | undefined;
  /** `format` 是否来自钩子/解析结果的**显式**指定（是则压过容器索引/扩展名推断）。 */
  readonly formatExplicit: boolean;
  /** 直接调用 `load(filename, formatHint)` 时的格式提示（无钩子路径）。 */
  readonly formatHint?: ModuleRecord["format"];
  /** 内建模块 id（`node:fs` → `fs`）；非内建为 undefined。 */
  readonly builtinId: string | undefined;
}

interface LoadedModule {
  exports: ModuleExports;
  filename: string;
  loaded: boolean;
  children: unknown[];
  require: unknown;
  parent: unknown;
}

interface ModuleRecord {
  readonly filename: string;
  /** 模块 URL（`file:///…`、`data:…`、自定义 scheme）：`import.meta.url` 用。 */
  readonly url: string;
  /** 可写：detect-module 回退（CJS 编译失败→按 ESM 语法重判）会改它。 */
  format: "cjs" | "esm" | "json";
  /** 活引用：模块可能在执行中重写 `module.exports`。 */
  readonly module: LoadedModule;
  loaded: boolean;
}

/**
 * 已求值的 ESM 模块视图。
 *
 * cordis 的插件加载器要把 Node 的 `LoadCache`（ESM job cache）镜像给 HMR 用：HMR 靠它
 * 枚举"已加载的插件模块"、比对磁盘、决定能不能热替换。我们的加载器是唯一事实来源，
 * 这里把它的记录暴露成最小面（URL、命名空间、静态依赖 URL）。
 */
export interface EsmModuleView {
  readonly url: string;
  readonly exports: ModuleExports;
  /** 求值期间解析到的依赖 URL（静态 import；内建模块不进列表）。 */
  readonly dependencies: readonly string[];
}

/**
 * `prepare()` 的结果：一个文件的格式、源码，以及（需要时）已经算好的降级函数体。
 *
 * 同步与异步边共用这一步，避免 `loadAsync()` 先解析一次、再让 `load()` 解析第二次。
 */
interface PreparedModule {
  readonly raw: string;
  /** 剥过 hashbang 的源码（CJS 直接编译、ESM 用来降级）。 */
  readonly source: string;
  format: ModuleRecord["format"];
  /** ESM 的降级函数体（AOT 复用或运行期现算；CJS/JSON 没有）。 */
  lowered?: TransformResult;
  /**
   * "编译优先"分支里已经编译好的 CJS 工厂（同步边、容器索引之外的文件）。
   *
   * `prepare()` 用 `new Function` 判定"这是不是合法 CJS"时顺手拿到了工厂函数，
   * `evaluateCjs` 直接复用它 —— 否则同一个 10 MB 的 bundle 要编译两次
   * （一次探测、一次求值），白白多花一倍 V8 编译时间。
   */
  factory?: Function;
  /** 异步模块（含顶层 await）：只能由 async 边求值。 */
  tla: boolean;
}

/** `prepare()` 的可选来源覆盖（load 钩子 / data: URL / resolve 钩子指定的格式）。 */
interface PrepareOptions {
  /** 外部源码（钩子或 data: URL）：给了就不读文件。 */
  readonly source?: string;
  /** 读文件用的真实路径（缓存键可能是带 query 的 URL 或纯 URL）。 */
  readonly filename?: string;
  /** 显式格式（钩子/解析结果指定，压过容器索引与扩展名推断）。 */
  readonly format?: ModuleRecord["format"];
  /** 歧义 `.ts`（Node 的 `typescript` 格式）：剥类型后按语法探测 CJS/ESM。 */
  readonly detectModule?: boolean;
}

const EXTENSIONS = ["", ".js", ".mjs", ".cjs", ".json"] as const;

/** 目录入口的回退顺序（与 Node 一致：`index.js`/`index.mjs`/`index.cjs`/`index.json`）。 */
const INDEX_FILES = ["index.js", "index.mjs", "index.cjs", "index.json"] as const;

/**
 * 单次 `readv` 读取的字节上限。
 *
 * 同步 lane 的响应体要和请求共用同一块共享内存（子进程 lane 1 MiB、DSH 主客户端 8 MiB），
 * 取 512 KiB 对两条 lane 都留足余量；超过它的文件走 `open`/`read` 分片（那条路只受
 * 单次 read 的长度限制）。宁可用保守值：读小文件是常态，大文件退回分片不影响正确性。
 */
const READV_MAX_BYTES = 1024 * 1024;

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

/** 批量 stat 的单项是不是普通文件 / 目录（失败项一律 false）。 */
const isFileItem = (item: FsStatBatchItem | undefined): boolean =>
  item !== undefined && "stats" in item && (item.stats.mode & S_IFMT) === S_IFREG;
const isDirectoryItem = (item: FsStatBatchItem | undefined): boolean =>
  item !== undefined && "stats" in item && (item.stats.mode & S_IFMT) === S_IFDIR;

const decoder = new TextDecoder();

const isBuiltinId = (id: string): boolean =>
  id.startsWith("node:") || BUILTIN_NAMES.has(id.replace(/^node:/u, "").split("/")[0] ?? "");

const BUILTIN_NAMES = new Set([
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "domain",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "sys",
  "timers",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
  "sqlite",
]);

/**
 * ESM 函数体的包装参数（顺序与 transform.ts 的注入约定一致；PRELUDE 契约变了
 * `TRANSFORM_VERSION` 要 +1）。
 */
const ESM_PARAMS = [
  ESM_INJECTED.exports,
  ESM_INJECTED.require,
  ESM_INJECTED.module,
  ESM_INJECTED.filename,
  ESM_INJECTED.dirname,
  ESM_INJECTED.als,
  ESM_INJECTED.importMeta,
  ESM_INJECTED.dynamicImport,
] as const;

/**
 * async function 的构造器：与 `new Function` 同一套参数/作用域语义，只是函数体在
 * async 上下文里 —— 顶层 await 因此天然可用。浏览器/Worker 里可用（模块加载器本来
 * 就依赖 `new Function`）。
 */
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => Function;

/** 只编译不执行：CJS 编译失败才触发 detect-module 回退（运行时抛的 SyntaxError 不算）。 */
function compileCjs(source: string, filename: string): Function {
  return new Function(
    "exports",
    "require",
    "module",
    "__filename",
    "__dirname",
    // CJS 里的动态 `import()` 被 lowering 改写成 `__dynamicImport(...)`（见 transform.ts）：
    // 原生 `import()` 在浏览器里按页面 origin 解析，裸说明符直接 "Failed to resolve
    // module specifier"。没有动态 import 的文件用不到这个参数。
    "__dynamicImport",
    // 同理：CJS 里含 `await` 的源码被 lowering 包成 `__als.aw(...)`（挂起点恢复 ALS 帧）。
    // 没有 await 的文件用不到这个参数。
    "__als",
    `${source}\n//# sourceURL=${filename}`,
  );
}

/** 探测源码是否是合法 CJS（不执行）：异步边用它决定要不要按 ESM 语法重判。 */
function compilesAsCjs(source: string): boolean {
  try {
    compileCjs(source, "<cjs-probe>");
    return true;
  } catch {
    return false;
  }
}

/**
 * CJS 源码里有没有**真的**动态 `import()`（写在 JSDoc 注释里的 `import(...)` 不算）。
 *
 * CJS 里的 `import()` 会被 V8 当原生动态导入、按页面 origin 解析（`import('chalk')` 报
 * "Failed to resolve module specifier 'chalk'"），出现就必须走一次 acorn lowering 换成
 * `__dynamicImport`。先做线性扫描排除注释里的命中，避免为 JSDoc 白付一次 lowering。
 * 已知边界：字符串里的 `import(` 会被当成真的；同一行前面有 `//` 时可能漏判。
 */
function hasDynamicImport(source: string): boolean {
  const pattern = /(^|[^.\w$])import\s*\(/gu;
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    const at = match.index + (match[1] as string).length;
    const open = source.lastIndexOf("/*", at);
    const close = source.lastIndexOf("*/", at);
    if (open > close) continue; // 块注释（含 JSDoc）里
    const lineStart = source.lastIndexOf("\n", at) + 1;
    if (source.lastIndexOf("//", at) >= lineStart) continue; // 行注释里
    return true;
  }
  return false;
}

/**
 * 源码里有没有 `await` 关键字（CJS 也可能是 async 函数体里的 await）。
 *
 * 只做一次线性扫描：命中了才值得付一次 acorn 解析去包 `__als.aw(...)`（见 transform.ts
 * 的 `alsEdits`）。注释/字符串里的 `await` 会误命中，代价只是多解析一次，不会改变语义。
 */
function hasAwaitKeyword(source: string): boolean {
  return /\bawait\b/u.test(source);
}

type AsyncModuleRequireError = Error & { code: "ERR_REQUIRE_ASYNC_MODULE"; asyncModule: string };

/**
 * Node 24 的原生文案（只补 `Required module:` 一行；Node 还会打 Require stack，
 * 加载器没有 CJS 栈帧可列）。见 `node --experimental-print-required-tla` 说明。
 */
function asyncModuleRequireError(filename: string): AsyncModuleRequireError {
  const error = new Error(
    "require() cannot be used on an ESM graph with top-level await. Use import() instead. " +
      "To see where the top-level await comes from, use --experimental-print-required-tla.\n" +
      `Required module: ${filename}`,
  ) as AsyncModuleRequireError;
  error.code = "ERR_REQUIRE_ASYNC_MODULE";
  error.asyncModule = filename;
  return error;
}

function isAsyncModuleRequireError(error: unknown): error is AsyncModuleRequireError {
  return (
    error instanceof Error && (error as { code?: unknown }).code === "ERR_REQUIRE_ASYNC_MODULE"
  );
}

/**
 * 模块体里调用 `process.exit()` 是**正常退出信号**（我们的 process shim 抛
 * ERR_PROCESS_EXIT，runtime-host 把它映射成子进程退出码），不该记成模块错误：
 * 否则 `node bin.js --version` 这类正常退出会留一条假 `[module-error]` 日志。
 */
function isProcessExitLike(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "ERR_PROCESS_EXIT";
}

/**
 * TLA 循环 import 的明确拒绝。
 *
 * 真 Node 在这里不会抛错：A 等 B、B 等 A 时两个模块的求值 Promise 互相等待，
 * 进程事件循环清空后 Node 打印 `Warning: Detected unsettled top-level await` 并以
 * 退出码 13 结束（不是死循环，但也拿不到任何结果）。加载器是库，不能把调用方
 * 永远挂住，所以在 import 时刻就给出这个平台特有的明确错误。
 */
function tlaCycleError(chain: readonly string[]): Error {
  const path = chain.join(" → ");
  return Object.assign(
    new Error(
      `TLA 模块动态 import 成环：${path}。` +
        "Node 在此场景会一直等待（unsettled top-level await，进程退出码 13）；" +
        "加载器明确拒绝以避免调用方死锁。",
    ),
    { code: "ERR_TLA_CYCLE", chain: [...chain] },
  );
}

export class ModuleLoader {
  private readonly fs: FsHost;
  private readonly path: PathModule;
  private readonly als: AmbientStore;
  private readonly builtinRequire: (id: string) => unknown;
  private readonly process: { cwd(): string };
  private readonly tree: { readonly mountPath: string; readonly volume: TreeVolume } | undefined;
  /** 构建期模块图（见 {@link ModuleLoaderOptions.moduleGraph}）。 */
  private readonly graph: TreePackageGraph | undefined;
  /** 模块图里所有包目录（树内相对路径），按长度降序：最长前缀 = 离文件最近的包。 */
  private readonly graphPackageDirs: readonly string[];
  /**
   * `module.registerHooks()` 注册的同步钩子（Node 22.15+/24）。
   *
   * 每次操作都从当前数组**现场建链**（与 Node 一样，注册/注销立即生效，没有快照），
   * 数组顺序 = 注册顺序；链的构造让最后注册的钩子先执行（见 runResolveHooks）。
   */
  private readonly resolveHooks: RegisteredHooks[] = [];
  private readonly loadHooks: RegisteredHooks[] = [];
  private nextHookId = 0;
  /** 诊断计数：钩子链被调用/内含钩子的次数（单测与开销测量用）。 */
  readonly hookStats = { resolveChains: 0, resolveCalls: 0, loadChains: 0, loadCalls: 0 };
  /** 惰性加载的 Node `internal/errors.codes`（钩子错误类型复用 Node 的实现）。 */
  private errorCodes: NodeErrorCodes | undefined;
  /** 诊断计数：acorn 嗅探/降级、AOT 复用（见 {@link ModuleLoaderStats}）。 */
  readonly stats: ModuleLoaderStats = {
    loaded: 0,
    sniffCalls: 0,
    sniffTreeCalls: 0,
    sniffMs: 0,
    cjsCompiles: 0,
    cjsCompileMs: 0,
    lowerCalls: 0,
    lowerTreeCalls: 0,
    lowerMs: 0,
    aotHits: 0,
    treeFormatHits: 0,
    graphHits: 0,
    graphMisses: 0,
    tlaModules: 0,
    asyncEvaluations: 0,
    asyncCacheHits: 0,
  };
  private log: (message: string) => void;
  private readonly cache = new Map<string, ModuleRecord>();
  /** 已求值的 ESM 模块（url → 视图）：HMR 的 `LoadCache` 镜像从这里来。 */
  readonly esmModules = new Map<string, EsmModuleView>();
  private readonly esmListeners = new Set<(view: EsmModuleView) => void>();
  private commonJsCacheView: Record<string, LoadedModule> | undefined;
  /**
   * 异步模块（TLA）的 Promise 缓存：与 CJS 的 `this.cache` 分开。
   *
   * 三个原因：
   *   1. 异步模块求值返回 Promise，不是 exports —— 塞进同步缓存会让 require 拿到
   *      半成品/Promise（Node 语义里 require 一个异步 ESM 图直接抛错）；
   *   2. 并发 `import()` 同一模块必须共享同一个 Promise（只求值一次）；
   *   3. Node 的 `require.cache` 本来也不含 ESM 模块，分开更接近真实语义。
   */
  private readonly asyncCache = new Map<string, Promise<ModuleExports>>();
  /**
   * 已知含顶层 await 的模块（realpath）。同步边命中时不用再 acorn 一遍就能报
   * ERR_REQUIRE_ASYNC_MODULE；`loadAsync()` 也靠它避免重复解析。
   */
  private readonly asyncModules = new Set<string>();
  /** 异步求值链：模块 → 触发它求值的 importer（只用于 TLA 动态 import 环检测）。 */
  private readonly evaluationParent = new Map<string, string>();
  /** 进程入口（`loadEntry`）：决定 `import.meta.main`（Node 24 语义）。 */
  private entryReal: string | undefined;
  /** 命中的 `package.json`：只缓存**正结果**（profile 的 manifest 是 DSH 运行时才创建的，
   * 缓存"没有"会让它永远看不到自己刚写下的文件）。 */
  private readonly manifestCache = new Map<
    string,
    { main?: string; type?: string; exports?: unknown; imports?: unknown; name?: string }
  >();
  /** 解析结果缓存：同一个 (importer, baseDir, specifier) 在启动期会被反复问上百次。 */
  private readonly resolveCache = new Map<
    string,
    { filename: string; format: ModuleRecord["format"] }
  >();
  /** `realpath` 缓存：`load()` 对每个文件都要 realpath，跨模块重复率很高（trace 里 3.4 s）。 */
  private readonly realpathCache = new Map<string, string>();
  /**
   * 已知文件尺寸（归一化路径 → 字节数）：解析阶段 stat 过候选，读源码时就不用再问一次。
   *
   * 只用来**决定走不走 `readv` 快路径**（见 `readText`），不参与任何语义判断：尺寸过期
   * 最多让那条路失败一次再退回分片读，读到的内容永远以真实为准。
   */
  private readonly fileSizes = new Map<string, number>();
  /** 虚拟模块（`node-addon-require-builtin` 等）：不落到文件系统上。 */
  private readonly virtualModules = new Map<string, unknown>();
  /** 安装根之上的 `node_modules` 候选（`/opt/node_modules`、`/node_modules`），见 `aboveInstallRoot`。 */
  private readonly installRootAhead = new Set<string>();

  constructor(options: ModuleLoaderOptions) {
    this.fs = options.fs;
    this.path = options.path;
    this.als = options.als;
    this.builtinRequire = options.builtinRequire;
    this.process = options.process;
    this.tree = options.tree;
    this.log = options.log ?? (() => {});
    this.graph = options.moduleGraph ?? options.tree?.volume.graph;
    this.graphPackageDirs =
      this.graph === undefined
        ? []
        : [...this.graph.dependencies.keys()].sort((a, b) => b.length - a.length);
    const installRoot = this.graph?.installRoot ?? this.tree?.mountPath;
    if (installRoot !== undefined) {
      for (const ancestor of mountAncestors(installRoot)) {
        this.installRootAhead.add(ancestor === "/" ? "/node_modules" : `${ancestor}/node_modules`);
      }
    }
  }

  /** 注册一个虚拟模块（按说明符精确匹配）。 */
  registerVirtual(specifier: string, exports: unknown): void {
    this.virtualModules.set(specifier, exports);
  }

  /**
   * `module.registerHooks({ resolve, load })` 的实现（Node 22.15+/24 的同步钩子）。
   *
   * 校验与 Node 一致：钩子必须是函数（`ERR_INVALID_ARG_TYPE`）；`hooks` 为
   * undefined/null 时与 Node 一样抛解构 TypeError。返回的 `deregister()` 幂等。
   */
  registerHooks(hooks: ModuleHooks): ModuleHooksRegistration {
    // 与 Node 相同：不校验 hooks 对象本身，直接解构（undefined → 原生 TypeError 文案）。
    const { resolve: resolveHook, load: loadHook } = hooks as ModuleHooks;
    if (resolveHook !== undefined) this.assertHookFunction(resolveHook, "hooks.resolve");
    if (loadHook !== undefined) this.assertHookFunction(loadHook, "hooks.load");
    const registered: RegisteredHooks = {
      id: (this.nextHookId += 1),
      ...(resolveHook === undefined ? {} : { resolve: resolveHook }),
      ...(loadHook === undefined ? {} : { load: loadHook }),
    };
    if (resolveHook !== undefined) this.resolveHooks.push(registered);
    if (loadHook !== undefined) this.loadHooks.push(registered);
    let active = true;
    return {
      deregister: () => {
        if (!active) return;
        active = false;
        const resolveIndex = this.resolveHooks.findIndex((entry) => entry.id === registered.id);
        if (resolveIndex !== -1) this.resolveHooks.splice(resolveIndex, 1);
        const loadIndex = this.loadHooks.findIndex((entry) => entry.id === registered.id);
        if (loadIndex !== -1) this.loadHooks.splice(loadIndex, 1);
      },
    };
  }

  /** 钩子数量（诊断/测试用：注册后加载路径是否走慢速链）。 */
  get hookCounts(): { resolve: number; load: number } {
    return { resolve: this.resolveHooks.length, load: this.loadHooks.length };
  }

  /**
   * 钩子函数校验：优先用 Node 自己的 `internal/errors` 错误类
   * （`name`/`code`/`message` 与真 Node 逐字一致），拿不到内建模块时退回同义错误。
   */
  private assertHookFunction(value: unknown, name: string): void {
    if (typeof value === "function") return;
    throw this.nodeInvalidArgType(name, "function", value);
  }

  /** `new ERR_INVALID_ARG_TYPE(name, expected, actual)`；没有 Node 错误类时手工拼同义文案。 */
  private nodeInvalidArgType(name: string, expected: string, actual: unknown): Error {
    const ctor = this.nodeErrorCodes()?.ERR_INVALID_ARG_TYPE;
    if (ctor !== undefined) return constructError(ctor, [name, expected, actual]);
    return Object.assign(
      new TypeError(
        `The "${name}" argument must be of type ${expected}. Received ${describeValue(actual)}`,
      ),
      {
        code: "ERR_INVALID_ARG_TYPE",
      },
    );
  }

  /** `new ERR_INVALID_RETURN_PROPERTY_VALUE(expected, hook, property, actual)`。 */
  private nodeInvalidReturnPropertyValue(
    expected: string,
    hook: string,
    property: string,
    actual: unknown,
  ): Error {
    const ctor = this.nodeErrorCodes()?.ERR_INVALID_RETURN_PROPERTY_VALUE;
    if (ctor !== undefined) return constructError(ctor, [expected, hook, property, actual]);
    return Object.assign(
      new TypeError(
        `Expected ${expected} to be returned for the "${property}" from the "${hook}" hook but got ${describeValue(actual)}.`,
      ),
      { code: "ERR_INVALID_RETURN_PROPERTY_VALUE" },
    );
  }

  /**
   * Node 的 `internal/errors` codes（按需加载）：钩子相关错误要**复用 Node 的错误类**，
   * 这样 `name`/`code`/`message` 与真 Node 逐字一致，而不是我们再编一套文案。
   */
  private nodeErrorCodes(): NodeErrorCodes | undefined {
    if (this.errorCodes !== undefined) return this.errorCodes;
    try {
      const errors = this.builtinRequire("internal/errors") as { codes?: NodeErrorCodes };
      this.errorCodes = errors.codes;
    } catch {
      this.errorCodes = undefined;
    }
    return this.errorCodes;
  }

  /**
   * 接管日志出口：加载器的构造点在 `assemble.ts`，那里还不知道日志要往哪送
   * （浏览器 Worker 的页面通道、Node 探针的 stdout）。启动层在构造后调用它。
   */
  setLog(log: (message: string) => void): void {
    this.log = log;
  }

  /** 从 `parent` 目录（缺省为 cwd）里 require 一个说明符（CJS 边）。 */
  requireFrom(parentFilename: string | undefined, specifier: string): unknown {
    return this.loadSpecifier(parentFilename, specifier, "require");
  }

  /**
   * 解析 + 加载一个说明符（require / 静态 import 降级后的调用都走这里）。
   *
   * 虚拟模块/内建模块的判定之后统一经过 {@link resolveTarget}：注册了
   * `module.registerHooks` 时会跑 resolve/load 钩子链。
   */
  private loadSpecifier(
    parentFilename: string | undefined,
    specifier: string,
    edge: HookEdge,
    onTarget?: (target: LoadTarget) => void,
  ): unknown {
    if (this.virtualModules.has(specifier)) return this.virtualModules.get(specifier);
    // `internal/*` 是 Node 运行时自己的模块，不对外开放也不该被用户钩子改写。
    if (specifier.startsWith("internal/")) return this.builtinRequire(specifier);
    const target = this.resolveTarget(specifier, parentFilename, edge);
    onTarget?.(target);
    return this.loadTargetSync(target, parentFilename, edge);
  }

  /** `require.resolve.paths()` 用：从某个文件出发会搜索的 node_modules 列表。 */
  searchPaths(parentFilename: string): string[] {
    const paths: string[] = [];
    let dir = this.path.dirname(parentFilename);
    for (;;) {
      if (!dir.endsWith("node_modules")) {
        const candidate = this.path.join(dir, "node_modules");
        if (this.searchPathUseful(candidate)) paths.push(candidate);
      }
      const parent = this.path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return paths;
  }

  /**
   * 这个 `node_modules` 候选值不值得让调用方去探测。
   *
   * - 安装根之上（`/opt/node_modules`、`/node_modules`）：平台没有全局 npm 前缀，必然
   *   不存在（见 {@link aboveInstallRoot}）。
   * - 安装根之下：构建期模块图列出了树里真实存在的 `node_modules` 目录（`packageRoots`），
   *   不在表里的目录同样必然不存在 —— 调用方 (`packageDirFromAnchor`) 拿到它只会 `existsSync`
   *   一个 miss。
   * - 安装根之外但也不在其上（`/data`、`/tmp` 下的 profile/插件目录）：可能真有包，保留。
   */
  private searchPathUseful(candidate: string): boolean {
    if (this.aboveInstallRoot(candidate)) return false;
    // 没有模块图（v1/v2 容器、探针）：只按安装根规则过滤，其余原样保留。
    if (this.graph === undefined) return true;
    const relative = relativeToMount(this.graph.installRoot, candidate);
    if (relative === null) return true;
    return this.graph.packageRoots.has(relative);
  }

  /**
   * 这个候选目录是否在**安装根之上**（`/opt/node_modules`、`/node_modules`）。
   *
   * 安装树只有 `mountPath` 一个根（包要么在镜像树里，要么在运行时可写的
   * `$DSH_HOME`/profile 下；没有全局 npm 前缀），所以这两个候选必然不存在。DSH 的
   * profile 解析器会对每个包的每个依赖跑 `require.resolve.paths()` 再逐个 `existsSync`，
   * 从返回值里去掉不可能装有包的目录不改变解析结果：不存在的目录本来也答不出这个包。
   */
  private aboveInstallRoot(searchPath: string): boolean {
    return this.installRootAhead.has(normalizeAbsolute(searchPath));
  }

  /**
   * `parentURL` 是 URL（可能以 `/` 结尾表示目录）：按 URL 语义解析并加载。
   *
   * 调用方契约：
   *   - 虚拟模块/内建模块：同步返回 exports（原样）；
   *   - 同步模块：同步返回 exports；
   *   - **目标自身**是 TLA：返回 Promise（异步边正常求值）；
   *   - 目标静态 import 到 TLA：与同步边一致，同步抛 `ERR_REQUIRE_ASYNC_MODULE`。
   */
  loadFromUrl(specifier: string, parentUrl: string): unknown | Promise<unknown> {
    if (this.virtualModules.has(specifier)) return this.virtualModules.get(specifier);
    if (isBuiltinId(specifier)) return this.builtinRequire(specifier);
    const parentFilename = parentUrl.startsWith("file:") ? fromFileUrl(parentUrl) : undefined;
    const target = this.resolveTarget(specifier, parentFilename, "import", parentUrl);
    try {
      return this.loadTargetSync(target, parentFilename, "import");
    } catch (error) {
      // 只有"被加载的模块自己就是异步模块"才升级为 Promise；它静态 import 到 TLA 的
      // 情况仍是 ERR_REQUIRE_ASYNC_MODULE（与真 Node 的 require 语义一致）。
      if (isAsyncModuleRequireError(error) && error.asyncModule === target.key) {
        return this.loadTargetAsync(target, parentFilename, "import");
      }
      throw error;
    }
  }

  /** `require.resolve` 用：返回绝对路径（内建模块原样返回；钩子给的自定义 URL 原样返回）。 */
  resolveFrom(parentFilename: string, specifier: string): string {
    if (this.virtualModules.has(specifier)) return specifier;
    const target = this.resolveTarget(specifier, parentFilename, "require");
    return target.filename ?? target.url;
  }

  /** 解析说明符到绝对路径与格式（Node 的规则子集）。成功结果进缓存；失败不缓存。 */
  resolve(
    specifier: string,
    baseDir: string,
    importer: "cjs" | "esm",
  ): { filename: string; format: ModuleRecord["format"] } {
    const key = `${importer}\u0000${baseDir}\u0000${specifier}`;
    const cached = this.resolveCache.get(key);
    if (cached !== undefined) return cached;
    const resolved = this.resolveUncached(specifier, baseDir, importer);
    this.resolveCache.set(key, resolved);
    return resolved;
  }

  /**
   * 宿主侧发生过写入（建目录、软链、写文件）之后必须调用：解析缓存基于调用时的文件系统，
   * 写入之后可能已经失效。宿主启动器在 profile 初始化完成后调用一次。
   */
  invalidateResolution(): void {
    this.resolveCache.clear();
    this.manifestCache.clear();
    this.realpathCache.clear();
    this.fileSizes.clear();
  }

  private resolveUncached(
    specifier: string,
    baseDir: string,
    importer: "cjs" | "esm",
  ): { filename: string; format: ModuleRecord["format"] } {
    // `file:` URL 也是合法说明符（Node 的 ESM `import()` 接受它）：
    // DSH 的 typert loader 就是 `import(pathToFileURL(path).href)` —— 不认这一条，
    // 29 个 typert contributor 全部注册失败，启动直接判"required plugin did not activate"。
    if (specifier.startsWith("file:")) {
      const target = fromFileUrl(specifier);
      const file = this.resolveAsFileOrDirectory(target);
      if (file === undefined) throw moduleNotFound(specifier, baseDir);
      return file;
    }
    if (
      specifier.startsWith("./") ||
      specifier.startsWith("../") ||
      // `.` / `..` 两个**单独**的说明符也是相对路径（Node 的规则）
      specifier === "." ||
      specifier === ".." ||
      this.path.isAbsolute(specifier)
    ) {
      const target = this.path.resolve(baseDir, specifier);
      const file = this.resolveAsFileOrDirectory(target);
      if (file === undefined) throw moduleNotFound(specifier, baseDir);
      return file;
    }
    // `#` 开头的包内说明符：按**发起方所在包的** `package.json` 的 `imports` 解析。
    // 典型来源是 chalk 5（纯 ESM）内部的 `#ansi-styles` / `#supports-color` —— npm 的
    // display 层 import('chalk') 之后马上就会用到。
    if (specifier.startsWith("#")) {
      const entry = this.nearestManifestEntry(baseDir);
      if (entry !== undefined) {
        const target = resolvePackageImports(entry.manifest, specifier, importer);
        if (target !== undefined) {
          const file = this.resolveAsFileOrDirectory(
            this.path.resolve(entry.dir, target),
            importer,
          );
          if (file !== undefined) return file;
        }
      }
      throw moduleNotFound(specifier, baseDir);
    }
    // 裸说明符：`pkg`、`@scope/pkg` 以及它们的子路径 `pkg/sub`。
    const packageName = specifier.startsWith("@")
      ? specifier.split("/").slice(0, 2).join("/")
      : specifier.split("/")[0];
    const subpath = specifier.slice(packageName.length).replace(/^\//u, "");
    // 构建期模块图：命中就直接拿到依赖目标，**完全跳过**搜索链（以及树外候选探测）。
    const graphHit = this.resolveFromGraph(baseDir, packageName, subpath, importer);
    if (graphHit === "missing") {
      // 清单证明镜像里没有这条依赖：从只读树内部出发的搜索链不可能找到它（树外候选
      // 也不在安装根下用过），直接给 Node 同款 MODULE_NOT_FOUND，不产生任何探测。
      this.stats.graphMisses += 1;
      throw moduleNotFound(specifier, baseDir);
    }
    if (graphHit !== null) {
      this.stats.graphHits += 1;
      return graphHit;
    }
    // 祖先链上的 `node_modules/<pkg>` 候选同样是纯路径推导：一次批量 stat 全问完，
    // 再按"离 importer 最近优先"的顺序逐个尝试解析。原来是每层一次 isDirectory 往返。
    const searchDirs: string[] = [];
    let dir = baseDir;
    for (;;) {
      if (!dir.endsWith("node_modules")) {
        const searchDir = this.path.join(dir, "node_modules");
        // 安装根之上的候选直接跳过（见 `aboveInstallRoot`）：不产生任何宿主探测。
        if (!this.aboveInstallRoot(searchDir)) {
          searchDirs.push(this.path.join(searchDir, packageName));
        }
      }
      const parent = this.path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (searchDirs.length > 0) {
      const probes = this.statBatch(searchDirs);
      for (let index = 0; index < searchDirs.length; index += 1) {
        if (!isDirectoryItem(probes[index])) continue;
        const file = this.resolveInsidePackage(searchDirs[index] as string, subpath, importer);
        if (file !== undefined) return file;
      }
    }
    throw moduleNotFound(specifier, baseDir);
  }

  /**
   * 构建期模块图的快路径（`parent → specifier → resolved` 的包级粒度）：
   * 命中返回 `{filename, format}`，`"missing"` 表示清单证明包不在镜像里（直接
   * MODULE_NOT_FOUND），`null` 表示清单不管（回退常规搜索链）。
   *
   * 不需要逐文件的边：打包后绝大多数 import 已被内联，运行期要解析的只有剩余的裸
   * 说明符，其目标只取决于**文件所属的包**和说明符本身。
   */
  private resolveFromGraph(
    baseDir: string,
    packageName: string,
    subpath: string,
    importer: "cjs" | "esm",
  ): { filename: string; format: ModuleRecord["format"] } | "missing" | null {
    const graph = this.graph;
    if (graph === undefined) return null;
    const baseRelative = relativeToMount(graph.installRoot, baseDir);
    // 安装根之外的 importer（profile/插件/用户代码）可能被运行时目录里的副本遮蔽：不接清单。
    if (baseRelative === null) return null;
    // 最近的包 = 最长前缀（嵌套 node_modules 里的文件归它自己的包）。
    let owner: string | undefined;
    for (const dir of this.graphPackageDirs) {
      if (baseRelative === dir || baseRelative.startsWith(`${dir}/`)) {
        owner = dir;
        break;
      }
    }
    if (owner === undefined) return null;
    const dependencies = graph.dependencies.get(owner);
    if (dependencies === undefined || !dependencies.has(packageName)) return null;
    const target = dependencies.get(packageName);
    if (target === null) return "missing";
    if (target === undefined) return null;
    const packageDir = this.path.join(graph.installRoot, target);
    const file = this.resolveInsidePackage(packageDir, subpath, importer);
    // 包目录命中但子路径解析不到（exports 条件差异等）：回退常规路径，行为不变。
    return file ?? null;
  }

  // 同步边：require / 静态 import。

  /**
   * 同步求值一个模块（`require()` / 静态 `import` 走这里）。
   *
   * 命中异步模块（含顶层 await）时抛 Node 同款 `ERR_REQUIRE_ASYNC_MODULE`：
   * 同步求值无法等待 Promise，静默返回半成品会让调用方在无关的地方炸掉。
   */
  load(filename: string, formatHint?: ModuleRecord["format"]): ModuleExports {
    // 先按缓存过的 realpath 查模块缓存：`load()` 对已加载的模块也会被调用，
    // 每次 realpath 都是一次宿主往返（trace 里 3.4 s），缓存后是 Map 查找。
    const real = this.realpathOf(filename);
    return this.loadTargetSync(
      {
        key: real,
        filename,
        // 模块 URL 用 realpath（软链别名场景下 import.meta.resolve 必须从真实路径出发；
        // 见 staticResolveTarget 的同名注释）。
        url: toFileUrl(real),
        format: undefined,
        formatExplicit: false,
        ...(formatHint === undefined ? {} : { formatHint }),
        builtinId: undefined,
      },
      undefined,
      "require",
    );
  }

  // 异步边：动态 import() / ESM 入口。

  /**
   * 异步求值一个模块（动态 `import()`、ESM 入口）。
   *
   * - 异步模块（TLA）：模块体包成 async 函数求值，Promise 进 `asyncCache`；并发
   *   `import()` 命中同一个 Promise → **只求值一次**（Node 的 ESM 求值语义）。
   * - 同步模块：与 {@link load} 完全同语义（缓存/错误/统计一致），只是包成 Promise；
   *   `prepare` 的解析结果直接复用，不会为了走异步边多 acorn 一遍。
   *
   * @param importerFilename - 发起这次 import 的模块（只用于 TLA 环检测）。
   */
  loadAsync(
    filename: string,
    formatHint?: ModuleRecord["format"],
    importerFilename?: string,
  ): Promise<ModuleExports> {
    const real = this.realpathOf(filename);
    return this.loadTargetAsync(
      {
        key: real,
        filename,
        url: toFileUrl(real),
        format: undefined,
        formatExplicit: false,
        ...(formatHint === undefined ? {} : { formatHint }),
        builtinId: undefined,
      },
      importerFilename,
      "import",
    );
  }

  // registerHooks 的执行：解析目标 + 跑钩子链 + 加载。

  /**
   * 解析说明符到 {@link LoadTarget}（`require` / `import` 两条边的总入口）。
   *
   * 没有注册 resolve 钩子时走原来的解析快路径（不引入任何额外开销）；有钩子时跑
   * Node 同款钩子链（含 `shortCircuit` 防呆、上下文合并、返回值校验）。
   *
   * @param parentFilename - 发起方的文件路径（非 file 的 parent 传 undefined）
   * @param parentUrlOverride - 发起方的 URL（vm 的 `importModuleDynamically` 会带到
   *   带 query 的 URL，如 `file:///…/ptc-program.js?<id>`，钩子必须看到原样 URL）
   */
  private resolveTarget(
    specifier: string,
    parentFilename: string | undefined,
    edge: HookEdge,
    parentUrlOverride?: string,
  ): LoadTarget {
    if (this.resolveHooks.length === 0)
      return this.staticResolveTarget(specifier, parentFilename, edge, parentUrlOverride);
    const parentUrl =
      parentUrlOverride ??
      (parentFilename === undefined ? undefined : this.parentUrlOf(parentFilename));
    const defaultResolve = (request: string, context: ModuleResolveContext): ModuleResolveResult =>
      this.defaultResolve(request, context, parentFilename, edge);
    const result = this.runResolveChain(specifier, parentUrl, edge, defaultResolve);
    return this.targetFromResolveResult(result);
  }

  /** 无钩子的解析快路径：等价于 `requireFrom` 里的内建判定 + `resolve()`。 */
  private staticResolveTarget(
    specifier: string,
    parentFilename: string | undefined,
    edge: HookEdge,
    parentUrl?: string,
  ): LoadTarget {
    if (isBuiltinId(specifier)) return builtinTarget(specifier);
    // `data:` / 自定义 scheme 说明符（没有钩子时的默认解析）：data: 自带格式，其它
    // scheme 没有默认加载实现 → ERR_UNKNOWN_MODULE_FORMAT（与 Node 一致，不伪造）。
    if (isUrlSpecifier(specifier) && !specifier.startsWith("file:")) {
      if (specifier.startsWith("data:")) {
        return {
          key: specifier,
          filename: undefined,
          url: specifier,
          format: dataUrlFormat(specifier),
          formatExplicit: true,
          builtinId: undefined,
        };
      }
      throw this.unknownModuleFormat(undefined, specifier);
    }
    // parentURL 以 `/` 结尾表示目录（loadFromUrl 的既有语义）；否则取 dirname。
    const baseDir =
      parentUrl !== undefined
        ? this.baseDirOfParentUrl(parentUrl)
        : parentFilename === undefined
          ? this.process.cwd()
          : this.path.dirname(parentFilename);
    if (baseDir === undefined) throw this.unsupportedResolveRequest(specifier, parentUrl);
    const resolved = this.resolve(specifier, baseDir, edge === "require" ? "cjs" : "esm");
    // 模块身份用 **realpath**：DSH 的 profile 把 `<scope>` 软链/别名到 `/opt/dsh`，
    // 模块的 import.meta.resolve / 相对 require 必须从真实路径出发，否则会拿着
    // `/data/.../profiles/web/node_modules/<scope>/...` 这个软链路径去走搜索链
    // （`open` 这类镜像根依赖就找不到）。
    const real = this.realpathOf(resolved.filename);
    return {
      key: real,
      filename: resolved.filename,
      url: toFileUrl(real),
      format: nodeFormatOf(resolved.format),
      formatExplicit: false,
      builtinId: undefined,
    };
  }

  /** 钩子链的默认解析步（最后一环 `nextResolve` 指向它）。 */
  private defaultResolve(
    specifier: string,
    context: ModuleResolveContext,
    parentFilename: string | undefined,
    edge: HookEdge,
  ): ModuleResolveResult {
    if (isBuiltinId(specifier)) return builtinResolveResult(specifier);
    // 绝对 URL 说明符：file: / data: / 自定义 scheme。
    // 注意 Windows 盘符（`C:\...`）也长得像 scheme，必须先排除绝对路径。
    if (isUrlSpecifier(specifier)) {
      if (specifier.startsWith("file:")) {
        const path = fromFileUrl(specifier);
        if (path === specifier) return { url: specifier, format: undefined };
        const file = this.resolveAsFileOrDirectory(
          path,
          context.conditions.includes("import") ? "esm" : "cjs",
        );
        if (file === undefined)
          throw moduleNotFound(specifier, fromFileUrl(context.parentURL ?? "file:///"));
        return { url: toFileUrl(file.filename), format: nodeFormatOf(file.format) };
      }
      if (specifier.startsWith("data:"))
        return { url: specifier, format: dataUrlFormat(specifier) };
      return { url: specifier, format: undefined };
    }
    // 相对/裸说明符：解析的基准目录来自 parent。
    const baseDir = this.resolveBaseDir(context, parentFilename, edge);
    if (baseDir === undefined) throw this.unsupportedResolveRequest(specifier, context.parentURL);
    const importer =
      context.conditions.includes("import") && !context.conditions.includes("require")
        ? "esm"
        : "cjs";
    const resolved = this.resolve(specifier, baseDir, importer);
    return { url: toFileUrl(resolved.filename), format: nodeFormatOf(resolved.format) };
  }

  /** 解析基准目录：CJS 边固定用发起方文件（Node 的 CJS defaultResolve 忽略 context.parentURL）；ESM 边用 URL。 */
  private resolveBaseDir(
    context: ModuleResolveContext,
    parentFilename: string | undefined,
    edge: HookEdge,
  ): string | undefined {
    if (edge === "require") {
      return parentFilename === undefined ? this.process.cwd() : this.path.dirname(parentFilename);
    }
    const parentUrl = context.parentURL;
    if (parentUrl === undefined) {
      return parentFilename === undefined ? this.process.cwd() : this.path.dirname(parentFilename);
    }
    return this.baseDirOfParentUrl(parentUrl);
  }

  /** parentURL → 基准目录（`/` 结尾表示目录；非 file: URL 没有可解析的基准 → undefined）。 */
  private baseDirOfParentUrl(parentUrl: string): string | undefined {
    if (!parentUrl.startsWith("file:")) return undefined;
    const parentPath = fromFileUrl(parentUrl);
    return parentUrl.endsWith("/") ? parentPath : this.path.dirname(parentPath);
  }

  /** `ERR_UNSUPPORTED_RESOLVE_REQUEST`：非层级 base（`data:` 等）下解析相对说明符。 */
  private unsupportedResolveRequest(specifier: string, parentUrl: string | undefined): Error {
    const ctor = this.nodeErrorCodes()?.ERR_UNSUPPORTED_RESOLVE_REQUEST;
    if (ctor !== undefined) return constructError(ctor, [specifier, parentUrl]);
    return Object.assign(
      new TypeError(
        `Failed to resolve module specifier ${JSON.stringify(specifier)} from ${JSON.stringify(parentUrl)}: ` +
          "Invalid relative URL or base scheme is not hierarchical.",
      ),
      { code: "ERR_UNSUPPORTED_RESOLVE_REQUEST" },
    );
  }

  /** resolve 钩子链（语义见文件头类型定义处的长注释）。 */
  private runResolveChain(
    specifier: string,
    parentUrl: string | undefined,
    edge: HookEdge,
    defaultResolve: (request: string, context: ModuleResolveContext) => ModuleResolveResult,
  ): ModuleResolveResult {
    this.hookStats.resolveChains += 1;
    this.hookStats.resolveCalls += this.resolveHooks.length;
    const hooks = this.resolveHooks;
    const merged: ModuleResolveContext = {
      ...(parentUrl === undefined ? {} : { parentURL: parentUrl }),
      conditions: edge === "require" ? CJS_CONDITIONS : ESM_CONDITIONS,
      importAttributes: null,
    };
    let lastRunIndex = hooks.length;
    type Step = (arg0: string, context?: Partial<ModuleResolveContext>) => ModuleResolveResult;
    const wrap = (
      index: number,
      step: (...args: never[]) => ModuleResolveResult,
      next: Step | undefined,
    ): Step => {
      const wrapped: Step = (arg0, context) => {
        lastRunIndex = index;
        if (context !== undefined && context !== merged) Object.assign(merged, context);
        const hookResult = (
          step as unknown as (a: string, c: ModuleResolveContext, n?: Step) => ModuleResolveResult
        )(arg0, merged, next);
        // Node 的防呆：钩子没调 next 时必须自己声明 shortCircuit。
        if (lastRunIndex > 0 && lastRunIndex === index && !hookResult.shortCircuit) {
          throw this.nodeInvalidReturnPropertyValue(
            "true",
            "resolve",
            "shortCircuit",
            hookResult.shortCircuit,
          );
        }
        return this.validateResolveResult(arg0, merged, hookResult);
      };
      return wrapped;
    };
    const chain: Step[] = [wrap(0, defaultResolve as never, undefined)];
    for (let index = 0; index < hooks.length; index += 1) {
      chain.push(wrap(index + 1, hooks[index].resolve as never, chain[index]));
    }
    return chain[chain.length - 1](specifier, merged);
  }

  /** 把 resolve 链的结果转成内部目标（URL → 缓存键/文件路径/内建 id）。 */
  private targetFromResolveResult(result: ModuleResolveResult): LoadTarget {
    const url = result.url;
    if (url === undefined || typeof url !== "string") {
      throw this.nodeInvalidReturnPropertyValue("a URL string", "resolve", "url", url);
    }
    const builtinId = builtinIdFromUrl(url);
    if (builtinId !== undefined) {
      return {
        key: url,
        filename: undefined,
        url: url.startsWith("node:") ? url : `node:${builtinId}`,
        format: result.format ?? "builtin",
        formatExplicit: result.format !== undefined,
        builtinId,
      };
    }
    if (url.startsWith("file:")) {
      const path = fromFileUrl(url);
      // 带 query/hash 的 file URL：Node 按 URL 单独建模块实例（缓存键必须含 query）。
      const hasQuery = /[?#]/u.test(url);
      const real = hasQuery ? url : this.realpathOf(path);
      return {
        key: hasQuery ? url : real,
        filename: path,
        // 无 query 时 URL 也统一成 realpath：模块身份/import.meta.resolve 的父目录
        // 必须从真实路径出发（DSH 的 profile 软链/别名场景，见 staticResolveTarget）。
        url: hasQuery ? url : toFileUrl(real),
        format: result.format,
        formatExplicit: result.format !== undefined,
        builtinId: undefined,
      };
    }
    // `data:` / 自定义 scheme：没有文件系统路径，源码只能来自 load 钩子（或 data: 解码）。
    return {
      key: url,
      filename: undefined,
      url,
      format: result.format ?? (url.startsWith("data:") ? dataUrlFormat(url) : undefined),
      formatExplicit: result.format !== undefined,
      builtinId: undefined,
    };
  }

  /** 同步加载一个已解析目标（钩子 → 源码/格式 → 求值）。 */
  private loadTargetSync(
    target: LoadTarget,
    parentFilename: string | undefined,
    edge: HookEdge,
  ): ModuleExports {
    const key = target.key;
    if (target.builtinId !== undefined) {
      // Node：CJS 边对内建模块也跑 load 钩子（ESM 边在加载前就短路，不跑）。
      if (edge === "require" && this.loadHooks.length > 0) {
        const hookResult = this.runLoadChain(target.url, "builtin", edge);
        const overrideFormat = hookResult.format;
        if (overrideFormat !== undefined && overrideFormat !== "builtin") {
          return this.evaluatePreparedTargetSync(
            target,
            hookResult.source,
            overrideFormat,
            edge,
            parentFilename,
          );
        }
      }
      return this.builtinRequire(target.builtinId);
    }
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached.module.exports;
    if (this.asyncModules.has(key)) throw asyncModuleRequireError(key);
    if (target.filename !== undefined) this.assertNotNativeAddon(target.filename);
    let source: string | undefined;
    let format: string | undefined;
    if (this.loadHooks.length > 0) {
      const hookResult = this.runLoadChain(target.url, target.format, edge);
      source = hookResult.source;
      format = hookResult.format;
    }
    // 没有 load 钩子时的非 file URL（data: / 自定义 scheme）：data: 按 Node 默认加载器
    // 解码；自定义 scheme 没有默认实现 → ERR_UNKNOWN_MODULE_FORMAT（不伪造成功）。
    if (target.filename === undefined && source === undefined) {
      if (target.url.startsWith("data:")) source = decodeDataUrl(target.url);
      else throw this.unknownModuleFormat(format ?? target.format, target.url);
    }
    const prepared = this.prepareTarget(target, "sync", source, format);
    if (prepared.tla) {
      this.markAsyncModule(key);
      throw asyncModuleRequireError(key);
    }
    return this.executeSync(key, prepared, target.url, target.filename);
  }

  /** 异步加载一个已解析目标（TLA 模块走 asyncCache；其余与同步边一致）。 */
  private loadTargetAsync(
    target: LoadTarget,
    importerFilename: string | undefined,
    edge: HookEdge,
  ): Promise<ModuleExports> {
    const key = target.key;
    if (target.builtinId !== undefined) {
      return Promise.resolve(this.builtinRequire(target.builtinId));
    }
    const pending = this.asyncCache.get(key);
    if (pending !== undefined) {
      this.stats.asyncCacheHits += 1;
      const cycle = this.findAsyncCycle(key, importerFilename);
      if (cycle !== undefined) return Promise.reject(tlaCycleError(cycle));
      return pending;
    }
    const cached = this.cache.get(key);
    if (cached !== undefined) return Promise.resolve(cached.module.exports);
    if (target.filename !== undefined) this.assertNotNativeAddon(target.filename);
    let source: string | undefined;
    let format: string | undefined;
    if (this.loadHooks.length > 0) {
      try {
        const hookResult = this.runLoadChain(target.url, target.format, edge);
        source = hookResult.source;
        format = hookResult.format;
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (target.filename === undefined && source === undefined) {
      if (target.url.startsWith("data:")) {
        source = decodeDataUrl(target.url);
      } else {
        return Promise.reject(this.unknownModuleFormat(format ?? target.format, target.url));
      }
    }
    let prepared: PreparedModule;
    try {
      prepared = this.prepareTarget(target, "async", source, format);
    } catch (error) {
      return Promise.reject(error);
    }
    if (!prepared.tla) {
      try {
        return Promise.resolve(this.executeSync(key, prepared, target.url, target.filename));
      } catch (error) {
        return Promise.reject(error);
      }
    }
    this.markAsyncModule(key);
    this.stats.asyncEvaluations += 1;
    const importerReal =
      importerFilename === undefined ? undefined : this.realpathOf(importerFilename);
    if (importerReal !== undefined) this.evaluationParent.set(key, importerReal);
    const started = Promise.resolve().then(() => this.executeAsync(key, prepared, target.url));
    const tracked = started.then(
      (exports) => {
        this.evaluationParent.delete(key);
        return exports;
      },
      (error: unknown) => {
        this.evaluationParent.delete(key);
        this.asyncCache.delete(key);
        throw error;
      },
    );
    this.asyncCache.set(key, tracked);
    return tracked;
  }

  /**
   * load 钩子链：默认步读文件（file:）或解码 data:（其余 scheme 没有默认源码）。
   *
   * @returns `{format, source}`；`source` 已统一成字符串（ArrayBuffer/TypedArray 按 UTF-8 解码）
   */
  private runLoadChain(
    url: string,
    format: string | undefined,
    edge: HookEdge,
  ): { format?: string; source?: string } {
    this.hookStats.loadChains += 1;
    this.hookStats.loadCalls += this.loadHooks.length;
    const hooks = this.loadHooks;
    const merged: ModuleLoadContext = {
      format,
      conditions: edge === "require" ? CJS_CONDITIONS : ESM_CONDITIONS,
      importAttributes: null,
    };
    let lastRunIndex = hooks.length;
    type Step = (arg0: string, context?: Partial<ModuleLoadContext>) => ModuleLoadResult;
    const defaultLoad: Step = (arg0, context) => {
      const ctx = context === undefined ? merged : ({ ...merged, ...context } as ModuleLoadContext);
      return this.defaultLoad(arg0, ctx);
    };
    const wrap = (
      index: number,
      step: (...args: never[]) => ModuleLoadResult,
      next: Step | undefined,
    ): Step => {
      const wrapped: Step = (arg0, context) => {
        lastRunIndex = index;
        if (context !== undefined && context !== merged) Object.assign(merged, context);
        const hookResult = (
          step as unknown as (a: string, c: ModuleLoadContext, n?: Step) => ModuleLoadResult
        )(arg0, merged, next);
        if (lastRunIndex > 0 && lastRunIndex === index && !hookResult.shortCircuit) {
          throw this.nodeInvalidReturnPropertyValue(
            "true",
            "load",
            "shortCircuit",
            hookResult.shortCircuit,
          );
        }
        return this.validateLoadResult(arg0, merged, hookResult);
      };
      return wrapped;
    };
    const chain: Step[] = [wrap(0, defaultLoad as never, undefined)];
    for (let index = 0; index < hooks.length; index += 1) {
      chain.push(wrap(index + 1, hooks[index].load as never, chain[index]));
    }
    const result = chain[chain.length - 1](url, merged);
    return { format: result.format, source: decodeHookSource(result) };
  }

  /** load 钩子链的默认步：读文件文本 / 解 data: URL / 内建模块无源码。 */
  private defaultLoad(url: string, context: ModuleLoadContext): ModuleLoadResult {
    if (url.startsWith("node:")) return { format: context.format ?? "builtin", source: undefined };
    if (url.startsWith("data:"))
      return { format: context.format ?? dataUrlFormat(url), source: decodeDataUrl(url) };
    if (url.startsWith("file:")) {
      const path = fromFileUrl(url);
      return { format: context.format, source: this.readText(path) };
    }
    // 自定义 scheme 没有默认加载实现；给了 format 但没源码时由校验/求值阶段报错。
    return { format: context.format };
  }

  /** resolve 链结果校验（Node `validateResolve` 的等价实现，错误类型一致）。 */
  private validateResolveResult(
    specifier: string,
    context: ModuleResolveContext,
    result: ModuleResolveResult,
  ): ModuleResolveResult {
    void specifier;
    void context;
    const { url, format, importAttributes } = result;
    if (typeof url !== "string") {
      throw this.nodeInvalidReturnPropertyValue("a URL string", "resolve", "url", url);
    }
    if (format !== undefined && typeof format !== "string") {
      throw this.nodeInvalidReturnPropertyValue("a string", "resolve", "format", format);
    }
    if (
      importAttributes !== undefined &&
      importAttributes !== null &&
      typeof importAttributes !== "object"
    ) {
      throw this.nodeInvalidReturnPropertyValue(
        "an object",
        "resolve",
        "importAttributes",
        importAttributes,
      );
    }
    return { url, format, importAttributes };
  }

  /**
   * load 链结果校验（Node `validateLoadStrict`）：非 `node:` URL 的 `source` 必须是
   * 字符串/ArrayBuffer/TypedArray（`format === 'addon'` 例外，我们不支持 addon 执行）。
   */
  private validateLoadResult(
    url: string,
    context: ModuleLoadContext,
    result: ModuleLoadResult,
  ): ModuleLoadResult {
    void context;
    const { source, format } = result;
    if (format !== undefined && typeof format !== "string") {
      throw this.nodeInvalidReturnPropertyValue("a string", "load", "format", format);
    }
    const sourceValid =
      typeof source === "string" ||
      source instanceof ArrayBuffer ||
      ArrayBuffer.isView(source) ||
      format === "addon";
    if (!url.startsWith("node:") && !sourceValid) {
      throw this.nodeInvalidReturnPropertyValue(
        "a string, an ArrayBuffer, or a TypedArray",
        "load",
        "source",
        source,
      );
    }
    return result;
  }

  private prepareTarget(
    target: LoadTarget,
    edge: "sync" | "async",
    hookSource: string | undefined,
    hookFormat: string | undefined,
  ): PreparedModule {
    const effectiveFormat = hookFormat ?? target.format;
    let format: ModuleRecord["format"] | undefined;
    let typescript = false;
    let detect = false;
    if (effectiveFormat !== undefined) {
      switch (effectiveFormat) {
        case "commonjs":
          format = "cjs";
          break;
        case "module":
          format = "esm";
          break;
        case "json":
          format = "json";
          break;
        case "commonjs-typescript":
          format = "cjs";
          typescript = true;
          break;
        case "module-typescript":
          format = "esm";
          typescript = true;
          break;
        case "typescript":
          // Node 24 的歧义 `.ts`（包没声明 type）：剥类型后按语法探测 CJS/ESM。
          format = "cjs";
          typescript = true;
          detect = true;
          break;
        case "builtin":
          throw Object.assign(
            new Error(`Cannot load builtin module '${target.url}' from a load hook source`),
            {
              code: "ERR_UNKNOWN_MODULE_FORMAT",
            },
          );
        default:
          throw this.unknownModuleFormat(effectiveFormat, target.url);
      }
    } else if (target.filename === undefined) {
      // 非 file URL 又没有格式：Node 的默认加载器无法推断（`data:` 已在 resolve 阶段定过格式）。
      throw this.unknownModuleFormat(undefined, target.url);
    }
    let source = hookSource;
    if (typescript) {
      if (source === undefined) source = this.readText(target.filename ?? target.url);
      source = this.stripTypeScriptSource(source, target);
    }
    const explicitFormat =
      format !== undefined && (hookFormat !== undefined || target.formatExplicit);
    const options: PrepareOptions = {
      ...(source === undefined ? {} : { source }),
      ...(target.filename === undefined ? {} : { filename: target.filename }),
      ...(explicitFormat && format !== undefined ? { format } : {}),
      ...(detect ? { detectModule: true } : {}),
    };
    const prepared = this.prepare(
      target.key,
      explicitFormat ? undefined : (format ?? target.formatHint),
      edge,
      options,
    );
    return prepared;
  }

  /** 同步求值钩子给出的自定义模块（重定向到 load 钩子源码）。 */
  private evaluatePreparedTargetSync(
    target: LoadTarget,
    hookSource: string | undefined,
    hookFormat: string | undefined,
    edge: HookEdge,
    parentFilename: string | undefined,
  ): ModuleExports {
    void parentFilename;
    void edge;
    const prepared = this.prepareTarget(target, "sync", hookSource, hookFormat);
    if (prepared.tla) throw asyncModuleRequireError(target.key);
    return this.executeSync(target.key, prepared, target.url, target.filename);
  }

  /** 通过 Node 的 `internal/modules/typescript` 剥 TypeScript 类型（与真 Node 同一实现）。 */
  private stripTypeScriptSource(source: string, target: LoadTarget): string {
    const typescript = this.builtinRequire("internal/modules/typescript") as {
      stripTypeScriptModuleTypes?: (code: string, filename: string, sourceURL?: string) => string;
    };
    const strip = typescript.stripTypeScriptModuleTypes;
    if (typeof strip !== "function") {
      throw Object.assign(
        new Error(
          "[node-runtime] TypeScript stripping is unavailable: internal/modules/typescript exports nothing",
        ),
        {
          code: "ERR_UNKNOWN_BUILTIN_MODULE",
        },
      );
    }
    return strip(source, target.filename ?? target.url, target.url);
  }

  /** `ERR_UNKNOWN_MODULE_FORMAT`（Node 的同名错误文案）。 */
  private unknownModuleFormat(format: string | undefined, url: string): Error {
    const ctor = this.nodeErrorCodes()?.ERR_UNKNOWN_MODULE_FORMAT;
    if (ctor !== undefined) return constructError(ctor, [format, url]);
    return Object.assign(new Error(`Unknown module format: ${String(format)} for URL ${url}`), {
      code: "ERR_UNKNOWN_MODULE_FORMAT",
    });
  }

  /** 发起方文件路径 → URL（保留 query，vm 的 filename 可能是 `file:///…?id`）。 */
  private parentUrlOf(parentFilename: string): string {
    if (isUrlSpecifier(parentFilename)) return parentFilename;
    return toFileUrl(parentFilename);
  }

  /**
   * 以"进程入口"语义加载：`import.meta.main === true`（Node 24 的 `import.meta.main`）。
   *
   * 真实 `node bin.js web` 里 `bin.js` 的自运行壳就是 `if (import.meta.main) await run()`
   * （见镜像树 `dsh/lib/bin.js`）；用 {@link loadAsync} 直接加载入口会让
   * `main` 为 false，CLI 静默什么都不做。runtime-host 的 start 帧应改用这个方法。
   */
  loadEntry(filename: string, formatHint?: ModuleRecord["format"]): Promise<ModuleExports> {
    this.entryReal = this.realpathOf(filename);
    return this.loadAsync(filename, formatHint);
  }

  get cacheSize(): number {
    return this.cache.size;
  }

  /**
   * 订阅"一个 ESM 模块求值完成"（订阅时先回放已有的，保证顺序无关）。
   *
   * HMR 的 `LoadCache` 需要一份和加载器同步的 job 表；新加载的模块必须立刻出现在里面，
   * 否则同一次热替换里后加载的模块会被当成"没变"。
   */
  onEsmLoad(listener: (view: EsmModuleView) => void): () => void {
    this.esmListeners.add(listener);
    for (const view of this.esmModules.values()) listener(view);
    return () => {
      this.esmListeners.delete(listener);
    };
  }

  /**
   * 逐出：下一次加载重新读文件。HMR 的 `evict()` 靠这个生效（它只删 job cache 里的条目，
   * 不碰加载器自己的缓存）。
   *
   * @returns 是否真的删掉了记录。
   */
  invalidate(filename: string): boolean {
    const record = this.cache.get(filename);
    if (record === undefined) {
      // TLA 模块只在 asyncCache 里；入口按文件名传进来时也要能逐出。
      this.asyncCache.delete(filename);
      return false;
    }
    this.cache.delete(filename);
    this.asyncCache.delete(filename);
    this.asyncCache.delete(record.url);
    this.esmModules.delete(record.url);
    return true;
  }

  /**
   * `require.cache` 的 Node 形状视图（键是文件名，值是 `module` 对象）。
   *
   * cordis/HMR 会 `Reflect.get(createRequire(...), "cache")` 来枚举与逐出 CJS 模块；
   * 给一个空对象会让它们以为"没有 CJS 模块"，删键也删不到我们的缓存。这里用 Proxy
   * 直接把加载器的 `cache` 映射成对象语义（`Object.keys` / `delete` / 读取）。
   */
  get commonJsCache(): Record<string, LoadedModule> {
    this.commonJsCacheView ??= new Proxy({} as Record<string, LoadedModule>, {
      get: (_target, key) => (typeof key === "string" ? this.cache.get(key)?.module : undefined),
      has: (_target, key) => typeof key === "string" && this.cache.has(key),
      ownKeys: () => [...this.cache.keys()],
      getOwnPropertyDescriptor: (_target, key) => {
        if (typeof key !== "string") return undefined;
        const record = this.cache.get(key);
        if (record === undefined) return undefined;
        return { value: record.module, enumerable: true, configurable: true, writable: true };
      },
      deleteProperty: (_target, key) =>
        typeof key === "string" ? this.invalidate(key) || true : true,
    });
    return this.commonJsCacheView;
  }

  /** 发布一个求值完成的 ESM 模块（供 {@link onEsmLoad} 订阅者）。 */
  private publishEsm(view: EsmModuleView): void {
    this.esmModules.set(view.url, view);
    for (const listener of this.esmListeners) {
      try {
        listener(view);
      } catch {
        // 订阅者自己的问题，不影响模块求值。
      }
    }
  }

  // 内部实现。

  /**
   * 读源码 + 判格式 +（需要时）降级；同步/异步边共用。
   *
   * `edge === "async"` 时允许顶层 await（TLA 文件在这里拿到 async 函数体），同步边
   * 也解析出同一个 `tla` 标记，由调用方抛 `ERR_REQUIRE_ASYNC_MODULE`。
   */
  private prepare(
    real: string,
    formatHint: ModuleRecord["format"] | undefined,
    edge: "sync" | "async",
    options?: PrepareOptions,
  ): PreparedModule {
    // 读文件用真实路径（缓存键 real 可能是带 query 的 URL/纯 URL）。
    const readPath = options?.filename ?? real;
    // 容器索引是构建期用同一个 `lowerModule()` 算出来的：命中时它同时回答
    // "format 是什么"（省掉运行期嗅探）和"是不是已经预降级过"（省掉运行期重解析）。
    // `options.format` 来自 resolve/load 钩子的显式指定，优先级最高（Node 语义）。
    const hint = this.hintOf(readPath);
    const format = options?.format ?? hint?.format ?? formatHint ?? this.formatOf(readPath);
    const raw = options?.source ?? this.readText(readPath);
    // Node 在编译前会剥掉 `#!` 行（hashbang）；`new Function` 不会，直接喂进去就是
    // "Invalid or unexpected token"。等长替换成空格保住行列号与 sourceURL 位置。
    const source = stripHashBang(raw);
    // 同步边也按 allowTopLevelAwait 解析：目的不是"允许"，而是**识别** TLA 后给
    // Node 同款 ERR_REQUIRE_ASYNC_MODULE（不是一律 ERR_TLA_NOT_SUPPORTED）。
    const allowTla = true;
    // 歧义 `.ts`（Node 的 `typescript` 格式）：剥类型后像无索引 `.js` 一样按语法探测。
    const detectModule = options?.detectModule === true;

    if (format === "json") return { raw, source, format, tla: false };
    if (format === "esm") {
      if (!detectModule && hint?.lowered === TRANSFORM_VERSION) {
        // 构建期已经按当前 TRANSFORM_VERSION 降好级：内容区就是 function body，直接用。
        // 版本对不上（transform 改过）就回退到运行期重转 —— 版本漂移不会执行错语义。
        this.stats.aotHits += 1;
        return {
          raw,
          source,
          format,
          lowered: { code: source, esm: true, tla: false },
          tla: false,
        };
      }
      const lowered = this.lower(source, readPath, "lower", allowTla);
      return { raw, source, format, lowered, tla: lowered.tla };
    }

    // 没有容器索引的文件（`/data` 下的 profile/插件、运行期新建文件、guest 里
    // `/usr/local/lib/node_modules` 下的 CLI bundle）：没有 `type` 的目录里 `.js` 可能是 ESM。
    //
    // **两条边都编译优先**：`new Function` 的 V8 编译比 acorn 快，产物就是 CJS 求值要用的
    // 工厂函数；`import`/`export`/顶层 await 在函数体里都是语法错误，只有编译失败才回退
    // acorn 判 ESM。代价是真正的 ESM bundle 白编译一次（很便宜），换来绝大多数 CJS 不碰 acorn。
    // CJS 里的动态 `import()` 不能走这条（会原样编译并落到浏览器原生解析），见
    // `hasDynamicImport`；含 `await` 的 CJS 也不能走（否则 `__als.aw` 帧恢复缺失，
    // await 之后 `AsyncLocalStorage.getStore()` 读到别人的帧）。
    const dynamicImport = hasDynamicImport(source);
    const needsAls = !dynamicImport && hasAwaitKeyword(source);
    const lowerCjs = dynamicImport || needsAls;
    if (hint === undefined || detectModule) {
      if (!detectModule && !lowerCjs) {
        const compiled = this.tryCompileCjs(source, readPath);
        if (compiled !== undefined) {
          this.stats.cjsCompiles += 1;
          return { raw, source, format: "cjs", tla: false, factory: compiled };
        }
      }
      try {
        const sniffed = this.lower(source, readPath, lowerCjs ? "lower" : "sniff", allowTla);
        if (sniffed.esm || sniffed.tla)
          return { raw, source, format: "esm", lowered: sniffed, tla: sniffed.tla };
        if (lowerCjs) return { raw, source, format: "cjs", tla: false, lowered: sniffed };
      } catch {
        // 语法坏到解析不了：按 CJS 继续，让 `new Function` 抛出真正的 SyntaxError
        // （异步边还会走 detect-module 回退再识别一次，见 `evaluateCjs`）。
      }
      return { raw, source, format: "cjs", tla: false };
    }

    // 索引明确说 cjs：正常 CJS 不额外 parse（热路径）。但索引也会把"顶层 await 导致
    // lowerModule 失败"的 `.js` 判成 cjs（module-index.ts 的 catch 分支），所以异步边
    // 先用一次编译探测：编译不过才当 ESM 语法重判（TLA 文件正是这条路，比如
    // `node_modules/.dsh-chunks/*.js`）。
    if (edge === "async" && !compilesAsCjs(source)) {
      const lowered = this.detectEsm(readPath, source);
      if (lowered !== undefined) return { raw, source, format: "esm", lowered, tla: lowered.tla };
    }
    if (lowerCjs) {
      const lowered = this.lower(source, readPath, "lower", allowTla);
      if (lowered.esm || lowered.tla)
        return { raw, source, format: "esm", lowered, tla: lowered.tla };
      return { raw, source, format: "cjs", tla: false, lowered };
    }
    return { raw, source, format: "cjs", tla: false };
  }

  /** 同步求值已经准备好的模块（CJS/JSON/同步 ESM）。 */
  private executeSync(
    real: string,
    prepared: PreparedModule,
    url?: string,
    readFilename?: string,
  ): ModuleExports {
    const moduleUrl = url ?? toFileUrl(readFilename ?? real);
    const displayName = readFilename ?? real;
    this.log(`${prepared.format} ${displayName}`);
    const moduleObject: LoadedModule = {
      exports: {},
      filename: real,
      loaded: false,
      children: [],
      require: undefined,
      parent: null,
    };
    const record: ModuleRecord = {
      filename: real,
      url: moduleUrl,
      format: prepared.format,
      module: moduleObject,
      loaded: false,
    };
    // 先入缓存，循环依赖才能拿到半成品。
    this.cache.set(real, record);

    try {
      if (prepared.format === "json") {
        moduleObject.exports = JSON.parse(prepared.raw);
      } else if (prepared.format === "cjs") {
        moduleObject.exports = this.evaluateCjs(record, prepared);
      } else {
        moduleObject.exports = this.evaluateEsm(record, prepared);
      }
    } catch (error) {
      // Node 语义：求值抛错时把模块从缓存里删掉，下一次 require 重新求值。
      // 不删的话第二次 require 会拿到半成品（node-pty 的原生模块加载失败就因此退化成
      // `terminalCtor is not a constructor`：`spawn` 已赋值、`terminalCtor` 还是 undefined）。
      this.cache.delete(real);
      // 求值/编译失败必须留下"是哪个文件"：`new Function` 的 SyntaxError 只有
      // "Invalid or unexpected token"，没有文件名，而 DSH 只把 message 转给前端，
      // 没有文件名就查不出是哪个模块。
      if (!isProcessExitLike(error)) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        this.log(`[module-error] ${record.format} ${real}: ${detail}`);
      }
      throw error;
    }
    record.loaded = true;
    this.logStatsIfNeeded();
    return moduleObject.exports;
  }

  /** 异步求值一个已确认含顶层 await 的模块体（async 函数）。 */
  private async executeAsync(
    real: string,
    prepared: PreparedModule,
    url?: string,
  ): Promise<ModuleExports> {
    this.log(`esm-async ${real}`);
    const moduleObject: LoadedModule = {
      exports: {},
      filename: real,
      loaded: false,
      children: [],
      require: undefined,
      parent: null,
    };
    // 不进 `this.cache`（那是 require.cache 的语义），只由 `asyncCache` 记录 Promise。
    const record: ModuleRecord = {
      filename: real,
      url: url ?? toFileUrl(real),
      format: "esm",
      module: moduleObject,
      loaded: false,
    };
    try {
      const pending = this.evaluateEsmAsync(record, prepared);
      // body 的同步段（静态 import 的 require、第一条 await 之前）已经跑完。
      const exports = await pending;
      record.loaded = true;
      this.logStatsIfNeeded();
      return exports;
    } catch (error) {
      if (!isProcessExitLike(error)) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        this.log(`[module-error] esm-async ${real}: ${detail}`);
      }
      throw error;
    }
  }

  /**
   * CJS 求值 + **detect-module 回退**（Node 22+ 默认行为）。
   *
   * `.js` 没有 `type` 的包（打包器的 `.dsh-chunks/`、`/data` 下的插件）里混着 ESM。
   * Node 的做法是：CJS 解析失败就按 ESM 语法再判一次。这里只对**编译失败**回退
   * （运行时抛出的 SyntaxError 不回退，避免把模块体执行两次）；正常 CJS 只编译一次，
   * 不额外 acorn。异步边则由 `prepare()` 提前探测，不走这条。
   */
  private evaluateCjs(record: ModuleRecord, prepared: PreparedModule): ModuleExports {
    // 用缓存里的同一个 module 对象：循环依赖里 `module.exports = X` 必须立刻被对方看到
    // （pacote 的 fetcher.js 先 `module.exports = FetcherBase` 再 require 各 Fetcher 子类；
    //  快照式对象会让子类拿到 `{}` → "Class extends value #<Object> is not a constructor"）。
    const module = record.module;
    const require = this.makeRequire(record.filename, "cjs");
    let factory: Function;
    try {
      // `prepare()` 的"编译优先"分支已经编译过（容器索引之外的同步边）：直接复用，
      // 别把同一个 bundle 再编译一遍。带动态 `import()` 的 CJS 在 `prepare()` 里已被
      // lowering 改写成 `__dynamicImport(...)`，编译的是改写后的源码。
      factory =
        prepared.factory ?? compileCjs(prepared.lowered?.code ?? prepared.source, record.filename);
    } catch (compileError) {
      const esm = this.detectEsm(record.filename, prepared.source);
      if (esm === undefined) throw compileError;
      record.format = "esm";
      if (esm.tla) {
        // 同步边命中 TLA：Node 24 对歧义 .js 也是这条错误（syntax detection 后
        // require 一个 async module graph），不是静默当 CJS。
        this.markAsyncModule(record.filename);
        throw asyncModuleRequireError(record.filename);
      }
      // ESM 同步（没有 TLA）：按 ESM 求值，与 evaluateEsm 同语义。
      return this.evaluateEsm(record, { ...prepared, format: "esm", lowered: esm, tla: false });
    }
    factory.call(
      module.exports,
      module.exports,
      require,
      module,
      record.filename,
      this.path.dirname(record.filename),
      // 动态 `import()`（已由 lowering 改写）：与 ESM 边同一个实现（import 条件 + TLA）。
      (specifier: string) => this.importFrom(record, specifier),
      // `await`（已由 lowering 包成 `__als.aw`）：恢复挂起前的 ALS 帧。
      this.als,
    );
    return module.exports;
  }

  private evaluateEsm(record: ModuleRecord, prepared: PreparedModule): ModuleExports {
    const lowered = prepared.lowered;
    if (lowered === undefined) {
      throw Object.assign(
        new Error(`${record.filename}: internal error: ESM lowering result is missing`),
        {
          code: "ERR_INTERNAL",
        },
      );
    }
    // 同步边拿到 tla 时调用方已经抛错；这里兜一层，避免把 async 函数体当同步函数跑。
    if (lowered.tla) throw asyncModuleRequireError(record.filename);
    // 与 `evaluateCjs` 同理：循环依赖要看到同一个 module 对象。
    const module = record.module;
    const factory = new Function(...ESM_PARAMS, `${lowered.code}\n//# sourceURL=${record.url}`);
    /** 求值期间解析到的依赖（HMR 的模块图靠它：`job.linked`）。 */
    const dependencies: string[] = [];
    const track = (target: LoadTarget): void => {
      if (target.builtinId !== undefined) return;
      if (!dependencies.includes(target.url)) dependencies.push(target.url);
    };
    factory.call(
      module.exports,
      module.exports,
      // 静态 import 在降级后是同步 `require` 调用：Node 把它们当 ESM 边（import 条件），
      // 所以这里的 require 也要按 import 边解析（钩子/conditions 与真 Node 一致）。
      this.makeRequire(record.filename, "esm", track),
      module,
      record.filename,
      this.path.dirname(record.filename),
      this.als,
      this.importMetaFor(record),
      (specifier: string) => this.importFrom(record, specifier),
    );
    this.publishEsm({ url: record.url, exports: module.exports, dependencies });
    return module.exports;
  }

  /**
   * 异步模块的求值：与 {@link evaluateEsm} 相同的包装参数，但函数体交给
   * AsyncFunction 构造器 —— 顶层 await 天然可用，返回 Promise。
   *
   * 为什么用 AsyncFunction 而不是 `new Function('return (async()=>{...})()')`：
   * body 里的声明作用域、`this`、参数注入都与同步版完全一致，只是多一层 async。
   */
  private evaluateEsmAsync(record: ModuleRecord, prepared: PreparedModule): Promise<ModuleExports> {
    const lowered = prepared.lowered;
    if (lowered === undefined) {
      throw Object.assign(
        new Error(`${record.filename}: internal error: async ESM lowering result is missing`),
        {
          code: "ERR_INTERNAL",
        },
      );
    }
    // 与 `evaluateCjs` 同理：循环依赖要看到同一个 module 对象。
    const module = record.module;
    /** 求值期间解析到的依赖（HMR 的模块图靠它：`job.linked`）。 */
    const dependencies: string[] = [];
    const factory = new AsyncFunction(
      ...ESM_PARAMS,
      `${lowered.code}\n//# sourceURL=${record.url}`,
    );
    const pending = factory.call(
      module.exports,
      module.exports,
      this.makeRequire(record.filename, "esm", (target) => {
        if (target.builtinId !== undefined) return;
        if (!dependencies.includes(target.url)) dependencies.push(target.url);
      }),
      module,
      record.filename,
      this.path.dirname(record.filename),
      this.als,
      this.importMetaFor(record),
      (specifier: string) => this.importFrom(record, specifier),
    ) as Promise<unknown>;
    // body 里的返回值没用（CJS lowering 没有模块级 return）；命名空间在求值中由
    // `__export` getter 写进 module.exports。
    const finish = (): ModuleExports => {
      this.publishEsm({ url: record.url, exports: module.exports, dependencies });
      return module.exports;
    };
    return typeof pending?.then === "function" ? pending.then(finish) : Promise.resolve(finish());
  }

  private importMetaFor(record: ModuleRecord): Record<string, unknown> {
    const dirname = this.path.dirname(record.filename);
    return {
      // URL 模块（`data:`/自定义 scheme）的 import.meta.url 是它自己的 URL；文件模块是 file URL。
      url: record.url,
      filename: record.filename,
      dirname,
      // Node 24 的 import.meta.main：只有 loadEntry() 指定的进程入口为 true。
      // DSH 入口 `dsh/lib/bin.js` 的自运行壳靠它决定是否执行 CLI。
      main: this.entryReal !== undefined && this.entryReal === record.filename,
      // import.meta.resolve：返回 URL 字符串（Node 24 同步 API），并走 resolve 钩子 +
      // ESM conditions（PTC 的 `resolveImport()` 就是靠它把标记说明符换成真 URL）。
      resolve: (id: string, parentUrl?: string) => this.resolveToUrl(record, id, parentUrl),
    };
  }

  /** `import.meta.resolve(specifier[, parentURL])` 的实现：解析钩子 → URL 字符串。 */
  private resolveToUrl(record: ModuleRecord, specifier: string, parentUrl?: string): string {
    const target = this.resolveTarget(
      specifier,
      record.filename,
      "import",
      parentUrl ?? record.url,
    );
    return target.url;
  }

  /** 动态 `import()` 边：解析条件固定用 ESM（Node 语义），命中异步模块时等它求值完。 */
  private importFrom(record: ModuleRecord, specifier: string): Promise<unknown> {
    if (this.virtualModules.has(specifier))
      return Promise.resolve(namespaceOf(this.virtualModules.get(specifier)));
    return Promise.resolve().then(() => {
      const target = this.resolveTarget(specifier, record.filename, "import", record.url);
      return this.loadTargetAsync(target, record.filename, "import").then(namespaceOf);
    });
  }

  /**
   * detect-module 的 ESM 重判：`lowerModule(allowTopLevelAwait)` 能解析出
   * import/export 或顶层 await 才算 ESM；语法错照样返回 undefined（让调用方抛
   * 原来的 CJS 编译错误）。
   */
  private detectEsm(filename: string, source: string): TransformResult | undefined {
    try {
      const lowered = this.lower(source, filename, "sniff", true);
      return lowered.esm || lowered.tla ? lowered : undefined;
    } catch {
      return undefined;
    }
  }

  /** 记录异步模块（只加一次；诊断计数同步 +1）。 */
  private markAsyncModule(real: string): void {
    if (this.asyncModules.has(real)) return;
    this.asyncModules.add(real);
    this.stats.tlaModules += 1;
  }

  /**
   * TLA 动态 import 环：从 importer 沿"求值触发链"往上走，碰到正在求值的模块
   * `real` 就是环。真 Node 会永远等（进程级 unsettled TLA，退出码 13），我们明确拒绝。
   */
  private findAsyncCycle(real: string, importerFilename: string | undefined): string[] | undefined {
    if (importerFilename === undefined) return undefined;
    const chain: string[] = [];
    const seen = new Set<string>();
    let current: string | undefined = this.realpathOf(importerFilename);
    while (current !== undefined && !seen.has(current)) {
      chain.push(current);
      if (current === real) return chain;
      seen.add(current);
      current = this.evaluationParent.get(current);
    }
    return undefined;
  }

  private assertNotNativeAddon(real: string): void {
    if (!real.endsWith(".node")) return;
    // `.node` 是原生 addon（ELF/Mach-O 二进制）：浏览器里没有 dlopen。绝不能把它当
    // JS 编译 —— 把二进制当文本喂给 `new Function` 只会得到一条误导性的
    // `SyntaxError: Invalid or unexpected token`。Node 的语义是解析成功、加载时抛
    // ERR_DLOPEN_FAILED，这里说同一句话。
    throw Object.assign(
      new Error(
        `Cannot load native addon '${real}': no dlopen in the browser Worker (native .node cannot be loaded)`,
      ),
      {
        code: "ERR_DLOPEN_FAILED",
      },
    );
  }

  /**
   * 模块内 `require`：`importer` 决定解析/钩子的边（CJS 模块 = require 边，
   * 降级后的 ESM 模块里的静态 import = import 边）。
   */
  private makeRequire(
    parentFilename: string,
    importer: "cjs" | "esm",
    onTarget?: (target: LoadTarget) => void,
  ): ((id: string) => unknown) & { resolve(id: string): string; cache: Map<string, ModuleRecord> } {
    const edge: HookEdge = importer === "esm" ? "import" : "require";
    const require = ((id: string): unknown =>
      this.loadSpecifier(parentFilename, id, edge, onTarget)) as ((id: string) => unknown) & {
      resolve(id: string): string;
      cache: Map<string, ModuleRecord>;
    };
    require.resolve = (id: string) => {
      if (isBuiltinId(id)) return id;
      const target = this.resolveTarget(id, parentFilename, edge);
      return target.filename ?? target.url;
    };
    require.cache = this.cache;
    return require;
  }

  /** 包内解析：先看 `exports` 子路径，再按文件/目录回退。 */
  private resolveInsidePackage(
    packageDir: string,
    subpath: string,
    importer: "cjs" | "esm",
  ): { filename: string; format: ModuleRecord["format"] } | undefined {
    if (subpath === "") {
      return this.resolveAsFileOrDirectory(packageDir, importer);
    }
    const manifest = this.readManifest(packageDir);
    if (manifest?.exports !== undefined) {
      const target = resolvePackageExports(manifest, `./${subpath}`, importer);
      if (target !== undefined) {
        const file = this.resolveAsFileOrDirectory(this.path.resolve(packageDir, target), importer);
        if (file !== undefined) return file;
      }
    }
    return this.resolveAsFileOrDirectory(this.path.join(packageDir, subpath), importer);
  }
  /** 文件 → 尝试扩展名与目录 index；目录则看 package.json。 */
  private resolveAsFileOrDirectory(
    target: string,
    importer: "cjs" | "esm" = "cjs",
  ): { filename: string; format: ModuleRecord["format"] } | undefined {
    // 一条批量 stat 问完所有候选（原样、+4 个扩展名、4 个 index）：Node 的候选顺序是纯
    // 字符串推导，除了 package.json 的 exports/main 之外没有数据依赖，所以可以先全问再按
    // 顺序取第一个命中 —— 只付一次往返，语义与逐条探测完全一致。
    const candidates = EXTENSIONS.map((extension) => `${target}${extension}`);
    const indexPaths = INDEX_FILES.map((index) => this.path.join(target, index));
    const probes = this.statBatch([...candidates, ...indexPaths]);

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index] as string;
      if (isFileItem(probes[index]))
        return { filename: this.path.resolve(candidate), format: this.formatAt(candidate) };
    }
    // `candidates[0]` 就是 `target` 自身：目录判定复用它，不再多问一次。
    if (isDirectoryItem(probes[0])) {
      const manifest = this.readManifest(target);
      if (manifest !== undefined) {
        const fromExports = resolvePackageExports(manifest, ".", importer);
        if (fromExports !== undefined) {
          const file = this.resolveAsFileOrDirectory(this.path.join(target, fromExports), importer);
          if (file !== undefined) return file;
        }
        if (typeof manifest.main === "string" && manifest.main !== "") {
          const file = this.resolveAsFileOrDirectory(
            this.path.resolve(target, manifest.main),
            importer,
          );
          if (file !== undefined) return file;
        }
      }
      for (let index = 0; index < indexPaths.length; index += 1) {
        const file = indexPaths[index] as string;
        if (isFileItem(probes[candidates.length + index]))
          return { filename: this.path.resolve(file), format: this.formatAt(file) };
      }
    }
    return undefined;
  }

  /**
   * 文件格式：**优先容器索引**（构建期用同一个 `lowerModule()` 判定过，免运行期 acorn），
   * 索引里没有（`/data` 下的 profile/插件、运行期新建文件）才按 Node 的规则推断。
   */
  private formatAt(filename: string): ModuleRecord["format"] {
    const hint = this.hintOf(filename);
    if (hint !== undefined) {
      this.stats.treeFormatHits += 1;
      return hint.format;
    }
    return this.formatOf(filename);
  }

  private formatOf(filename: string): ModuleRecord["format"] {
    if (filename.endsWith(".mjs")) return "esm";
    if (filename.endsWith(".cjs")) return "cjs";
    if (filename.endsWith(".json")) return "json";
    if (filename.endsWith(".js")) {
      const manifest = this.nearestManifest(this.path.dirname(filename));
      return manifest?.type === "module" ? "esm" : "cjs";
    }
    return "cjs";
  }

  /** 查容器索引（不在 `/opt/dsh` 下、或该文件没标格式时返回 undefined）。 */
  private hintOf(filename: string): TreeModuleHint | undefined {
    if (this.tree === undefined) return undefined;
    return treeModuleHint(this.tree.volume, this.tree.mountPath, filename);
  }

  /** 是否在容器挂载点下（统计"树内 acorn 调用"用）。 */
  private inTree(filename: string): boolean {
    return this.tree !== undefined && relativeToMount(this.tree.mountPath, filename) !== null;
  }

  /**
   * 编译优先：把源码当 CJS 函数体编译一次（**不执行**），成功就返回工厂函数。
   *
   * 编译成功 = 语法上确实是合法 CJS（`import`/`export`/顶层 `await` 在函数体里都是
   * SyntaxError），而且这个工厂就是 `evaluateCjs` 要用的那个 —— 所以"探测"和"编译"
   * 合一，没有额外成本；只有失败时才回退 acorn（见 `prepare()` 的注释）。
   *
   * 失败不缓存：同一个文件下次仍会再试（ESM 文件的编译失败发生在第一条 `import`
   * 处，代价很小；而缓存失败反而会把"文件被改过"的情况记错）。
   */
  private tryCompileCjs(source: string, filename: string): Function | undefined {
    const started = performance.now();
    let factory: Function | undefined;
    try {
      factory = compileCjs(source, filename);
    } catch {
      factory = undefined;
    }
    if (factory !== undefined) this.stats.cjsCompileMs += performance.now() - started;
    return factory;
  }

  /**
   * 运行期 acorn 调用：嗅探（判 ESM）、降级、以及异步模块的 async 函数体，
   * 共用 `lowerModule`（唯一事实来源），这里只负责计数与分开计时。
   */
  private lower(
    source: string,
    filename: string,
    kind: "sniff" | "lower",
    allowTopLevelAwait = false,
  ): TransformResult {
    const started = performance.now();
    try {
      return lowerModule({ source, filename, allowTopLevelAwait });
    } finally {
      const ms = performance.now() - started;
      if (kind === "sniff") {
        this.stats.sniffCalls += 1;
        this.stats.sniffMs += ms;
        if (this.inTree(filename)) this.stats.sniffTreeCalls += 1;
      } else {
        this.stats.lowerCalls += 1;
        this.stats.lowerMs += ms;
        if (this.inTree(filename)) this.stats.lowerTreeCalls += 1;
      }
    }
  }

  /** 每 {@link STATS_EVERY} 个模块打一行诊断（`this.log` 是 debug 级，正常启动看不到）。 */
  private logStatsIfNeeded(): void {
    const loaded = this.cache.size;
    this.stats.loaded = loaded;
    if (loaded === 0 || loaded % STATS_EVERY !== 0) return;
    const stats = this.stats;
    this.log(
      `[loader-stats] 模块 ${String(loaded)}：acorn 嗅探 ${String(stats.sniffCalls)} 次` +
        `（树内 ${String(stats.sniffTreeCalls)}）/ ${stats.sniffMs.toFixed(0)} ms；` +
        `编译优先命中 ${String(stats.cjsCompiles)} 次 / ${stats.cjsCompileMs.toFixed(0)} ms；` +
        `运行期降级 ${String(stats.lowerCalls)} 次（树内 ${String(stats.lowerTreeCalls)}）/ ${stats.lowerMs.toFixed(0)} ms；` +
        `构建期预降级复用 ${String(stats.aotHits)}；索引 format 命中 ${String(stats.treeFormatHits)}；` +
        `模块图命中 ${String(stats.graphHits)}（镜像缺依赖 ${String(stats.graphMisses)}）；` +
        `TLA 模块 ${String(stats.tlaModules)}（async 求值 ${String(stats.asyncEvaluations)} / 并发命中 ${String(stats.asyncCacheHits)}）`,
    );
  }

  /**
   * 从文件所在目录向上找最近的 `package.json`（含所在目录）：包的入口文件常常在 `lib/` 里，
   * `#` 包内说明符也要按它解析 `imports`。
   *
   * 整条祖先链**一次批量读**问完（存在的就是内容，不存在的是 ENOENT），再按从近到远
   * 取第一个解析成功的；命中的目录照旧进 `manifestCache`。没命中的目录不缓存 ——
   * profile 的 `package.json` 是 DSH 运行期才创建的，缓存"没有"会让它永远看不到。
   */
  private nearestManifestEntry(dir: string):
    | {
        dir: string;
        manifest: {
          main?: string;
          type?: string;
          exports?: unknown;
          imports?: unknown;
          name?: string;
        };
      }
    | undefined {
    const dirs: string[] = [];
    const files: string[] = [];
    let current = dir;
    for (;;) {
      dirs.push(current);
      files.push(this.path.join(current, "package.json"));
      const parent = this.path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    const texts = this.readSmallTexts(files);
    for (let index = 0; index < dirs.length; index += 1) {
      const text = texts[index];
      if (text === undefined) continue;
      try {
        const manifest = JSON.parse(text) as {
          main?: string;
          type?: string;
          exports?: unknown;
          imports?: unknown;
          name?: string;
        };
        const at = dirs[index] as string;
        this.manifestCache.set(at, manifest);
        return { dir: at, manifest };
      } catch {
        // 坏 JSON：当作这一层没有 manifest，继续往上（与逐层 readManifest 的行为一致）。
        continue;
      }
    }
    return undefined;
  }

  private nearestManifest(dir: string): { type?: string } | undefined {
    return this.nearestManifestEntry(dir)?.manifest;
  }

  private readManifest(
    dir: string,
  ):
    | { main?: string; type?: string; exports?: unknown; imports?: unknown; name?: string }
    | undefined {
    const cached = this.manifestCache.get(dir);
    if (cached !== undefined) return cached;
    const text = this.readSmallText(this.path.join(dir, "package.json"));
    if (text === undefined) return undefined;
    try {
      const manifest = JSON.parse(text) as {
        main?: string;
        type?: string;
        exports?: unknown;
        imports?: unknown;
        name?: string;
      };
      this.manifestCache.set(dir, manifest);
      return manifest;
    } catch {
      return undefined;
    }
  }

  /** 带缓存的 realpath：同一个路径只问宿主一次（`load()` 对每个文件都会调）。 */
  private realpathOf(path: string): string {
    const cached = this.realpathCache.get(path);
    if (cached !== undefined) return cached;
    const real = this.safeRealpath(path);
    this.realpathCache.set(path, real);
    return real;
  }

  /**
   * 读整个文件为文本。
   *
   * **已知小文件走 `readv`**（一次往返拿回内容）：解析阶段刚 stat 过被选中的文件，尺寸就在
   * `fileSizes` 里，所以模块源码/JSON 的常规路径是 1 次往返，而不是 open+fstat+read+close
   * 的 4–5 次。尺寸未知、超过 {@link READV_MAX_BYTES}、或批量原语不可用时退回分片读 ——
   * 后者是唯一能读大文件的路（同步 lane 的共享缓冲装不下 7.7 MB 的 bundle）。
   */
  private readText(filename: string): string {
    const readv = this.fs.readv;
    const known = this.fileSizes.get(normalizeAbsolute(filename));
    if (readv !== undefined && known !== undefined && known <= READV_MAX_BYTES) {
      try {
        const item = readv.call(this.fs, [filename])[0];
        if (item !== undefined && "content" in item) {
          // 尺寸以读到的字节数为准：stat 与 readv 之间文件可能变过。
          this.rememberSize(filename, item.content.byteLength);
          return decoder.decode(item.content);
        }
        // EFBIG/ENOBUFS 是"这次批量装不下"（stat 之后文件长大了），交给分片读；
        // 其余（ENOENT/EACCES/EISDIR）是真实错误：现在抛出，别让分片读再问一遍。
        if (
          item !== undefined &&
          "code" in item &&
          item.code !== "EFBIG" &&
          item.code !== "ENOBUFS"
        ) {
          throw readFailure(item.code, filename);
        }
      } catch (error) {
        if ((error as { syscall?: unknown }).syscall === "open") throw error;
        // 批量整单失败（不支持/被共享缓冲截断）：落到分片读。
      }
    }
    const fd = this.fs.open(filename, 0, 0o666);
    try {
      const size = this.fs.fstat(fd).size;
      // 分块读：capd 的同步 lane 有固定共享缓冲（约 2 MiB），一次 read(size) 读
      // 7.7 MB 的 pnpm bundle 会直接撑爆（rootfs 里的文件不走树容器）。Node 的
      // readFileUtf8 也是按 64 KiB 循环；这里用 1024 KiB，给 meta 留余量。
      const CHUNK = 1024 * 1024;
      const chunks: Uint8Array[] = [];
      let position = 0;
      while (position < size) {
        const want = Math.min(CHUNK, size - position);
        const chunk = new Uint8Array(want);
        const read = this.fs.read(fd, chunk, 0, want, position);
        if (read <= 0) break;
        chunks.push(chunk.subarray(0, read));
        position += read;
      }
      const bytes = new Uint8Array(position);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return decoder.decode(bytes);
    } finally {
      this.fs.close(fd);
    }
  }

  /**
   * 一次批量 `stat`：宿主实现了 {@link FsHost.statv} 就只付一次 capability 往返，
   * 否则逐条退回（结果语义完全一样，只是多几次往返）。
   */
  private statBatch(paths: readonly string[]): FsStatBatchItem[] {
    if (paths.length === 0) return [];
    const statv = this.fs.statv;
    if (statv !== undefined) {
      try {
        const items = statv.call(this.fs, paths, true);
        if (items.length === paths.length) {
          this.rememberSizes(paths, items);
          return items;
        }
      } catch {
        // 整批失败（协议不支持/请求过大）：落到逐条，别让一次坏请求把解析判死。
      }
    }
    return paths.map((path) => {
      try {
        const stats = this.fs.stat(path, true);
        this.rememberSize(path, stats.size);
        return { stats };
      } catch (error) {
        return { code: errnoOf(error) };
      }
    });
  }

  /** 记下一个路径的尺寸（`readText` 靠它决定走不走 `readv` 快路径）。 */
  private rememberSize(path: string, size: number): void {
    this.fileSizes.set(normalizeAbsolute(path), size);
  }

  private rememberSizes(paths: readonly string[], items: readonly FsStatBatchItem[]): void {
    for (let index = 0; index < paths.length; index += 1) {
      const item = items[index];
      if (item !== undefined && "stats" in item) {
        this.rememberSize(paths[index] as string, item.stats.size);
      }
    }
  }

  /**
   * 一次批量读若干**小文件**（`package.json`）：一次往返拿到全部内容或 ENOENT。
   *
   * 只用于 manifest：文件内容要过同步 lane 的共享缓冲，大文件必须走 `readText` 的分片。
   */
  private readSmallTexts(paths: readonly string[]): Array<string | undefined> {
    if (paths.length === 0) return [];
    const readv = this.fs.readv;
    if (readv !== undefined) {
      try {
        const items = readv.call(this.fs, paths);
        if (items.length === paths.length) {
          return items.map((item) =>
            "content" in item ? decoder.decode(item.content) : undefined,
          );
        }
      } catch {
        // 批量不可用/超限：逐条退回到 stat + 分片读。
      }
    }
    return paths.map((path) => this.readSmallTextOne(path));
  }

  private readSmallText(path: string): string | undefined {
    return this.readSmallTexts([path])[0];
  }

  /** 逐条回退：先确认是普通文件再读（一次性 stat + 分片读，比批量多几次往返）。 */
  private readSmallTextOne(path: string): string | undefined {
    try {
      if (!this.isFile(path)) return undefined;
      return this.readText(path);
    } catch {
      return undefined;
    }
  }

  private isFile(path: string): boolean {
    try {
      return (this.fs.stat(path, true).mode & 0o170000) === 0o100000;
    } catch {
      return false;
    }
  }

  private safeRealpath(path: string): string {
    try {
      return this.fs.realpath(path);
    } catch {
      return path;
    }
  }
}

/** Windows 盘符/反斜杠也要拼出合法的 file URL。 */
export function fromFileUrl(url: string): string {
  if (!url.startsWith("file://")) return url;
  const parsed = new URL(url);
  const path = decodeURIComponent(parsed.pathname);
  return /^\/[A-Za-z]:\//u.test(path) ? path.slice(1) : path;
}

export function toFileUrl(filename: string): string {
  const normalized = filename.replaceAll("\\", "/");
  const prefix = normalized.startsWith("/") ? "file://" : "file:///";
  return `${prefix}${encodeURI(normalized)}`;
}

/** 统一成 Node 的 `MODULE_NOT_FOUND`（调用方会读 `code`）。 */
function moduleNotFound(specifier: string, baseDir: string): Error {
  return Object.assign(new Error(`Cannot find module '${specifier}' from '${baseDir}'`), {
    code: "MODULE_NOT_FOUND",
  });
}

/**
 * 造一个 Node 形状的读错误（`readv` 快路径用）。
 *
 * 与 `fsError`/capd 的错误字段保持一致：`code` + `syscall` + `path`，消息格式也照抄
 * `${code}: ${syscall} '${path}'` —— 换条路径读不能改变调用方看到的错误。
 */
function readFailure(code: string, filename: string): Error {
  return Object.assign(new Error(`${code}: open '${filename}'`), {
    code,
    syscall: "open",
    path: filename,
  });
}

/**
 * 说明符是不是 URL（`file:`/`data:`/自定义 scheme）。
 *
 * Windows 盘符（`C:\…`、`C:/…`）长得像 scheme，必须先排除 —— 否则绝对路径会被当成
 * 自定义 scheme URL，既不读文件也推不出格式。
 */
function isUrlSpecifier(specifier: string): boolean {
  if (/^[A-Za-z]:[\\/]/u.test(specifier)) return false;
  return /^[a-zA-Z][a-zA-Z\d+.-]*:/u.test(specifier);
}

/** 内建模块的加载目标（`node:fs` / 裸 `fs` 都归一成 `node:fs` URL；请求原样保留给 builtinRequire）。 */ function builtinTarget(
  specifier: string,
): LoadTarget {
  const id = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
  return {
    key: `node:${id}`,
    filename: undefined,
    url: `node:${id}`,
    format: "builtin",
    formatExplicit: true,
    // 与 `requireFrom` 一致：`require("fs")` 就把 "fs" 交给运行时的 builtinRequire（测试/宿主
    // 可能按原始说明符注册内建模块，不能擅自改成 "node:fs"）。
    builtinId: specifier,
  };
}

/** resolve 钩子链默认步对内建模块的回答。 */
function builtinResolveResult(specifier: string): ModuleResolveResult {
  const id = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
  return { url: `node:${id}`, format: "builtin" };
}

/**
 * URL → 内建模块 id（`node:fs` → `fs`；钩子返回裸 `fs` 也认作内建 —— Node 的
 * `BuiltinModule.normalizeRequirableId` 同样接受）。
 */
function builtinIdFromUrl(url: string): string | undefined {
  if (url.startsWith("node:")) {
    const id = url.slice("node:".length);
    return isBuiltinId(id) ? id : undefined;
  }
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/u.test(url)) return undefined;
  return isBuiltinId(url) ? url : undefined;
}

/** 内部格式（cjs/esm/json）→ Node 的公开格式名。 */
function nodeFormatOf(format: ModuleRecord["format"]): string {
  if (format === "cjs") return "commonjs";
  if (format === "esm") return "module";
  return "json";
}

/** `data:` URL 的默认格式（Node 的 `get_format`：MIME 决定，缺省当 JS 模块）。 */
function dataUrlFormat(url: string): string {
  const comma = url.indexOf(",");
  const meta = comma === -1 ? url.slice("data:".length) : url.slice("data:".length, comma);
  const mime = (meta.split(";")[0] ?? "").toLowerCase();
  if (mime === "" || mime === "text/javascript" || mime === "application/javascript")
    return "module";
  if (mime === "application/json") return "json";
  return "module";
}

/** 解码 `data:` URL 的正文（base64 或百分号编码；两者都是 UTF-8 文本）。 */
function decodeDataUrl(url: string): string {
  const comma = url.indexOf(",");
  if (comma === -1) return "";
  const meta = url.slice("data:".length, comma);
  const body = url.slice(comma + 1);
  if (/;base64$/u.test(meta)) {
    const atobFn = (globalThis as { atob?: (input: string) => string }).atob;
    if (typeof atobFn === "function") return decodeURIComponent(escape(atobFn(body)));
    const buffer = (
      globalThis as {
        Buffer?: { from(input: string, encoding: string): { toString(encoding: string): string } };
      }
    ).Buffer;
    if (buffer !== undefined) return buffer.from(body, "base64").toString("utf8");
    return body;
  }
  try {
    return decodeURIComponent(body);
  } catch {
    return body;
  }
}

/** load 钩子返回的 source 统一成字符串（ArrayBuffer/TypedArray 按 UTF-8 解码）。 */
function decodeHookSource(result: ModuleLoadResult): string | undefined {
  const source = result.source;
  if (source === undefined || source === null) return undefined;
  if (typeof source === "string") return source;
  if (source instanceof ArrayBuffer) return decoder.decode(new Uint8Array(source));
  if (ArrayBuffer.isView(source))
    return decoder.decode(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
  return String(source);
}

/** 动态 import 的命名空间：默认导出兜底成整个 exports。 */
export function namespaceOf(exports: unknown): Record<string, unknown> {
  if (exports === null || typeof exports !== "object") return { default: exports };
  const record = exports as Record<string, unknown>;
  if (Object.hasOwn(record, "default")) return record;
  return { ...record, default: record };
}

/**
 * 模式键的优先级（Node 的 `patternKeyCompare`）：`*` 之前的字面前缀越长越优先，
 * 前缀相同再比整键长度（后缀越长越具体）。
 */
function comparePatterns(a: string, b: string): number {
  const aStar = a.indexOf("*");
  const bStar = b.indexOf("*");
  const aPrefix = aStar === -1 ? a.length : aStar;
  const bPrefix = bStar === -1 ? b.length : bStar;
  if (aPrefix !== bPrefix) return bPrefix - aPrefix;
  if (aStar === -1) return 1;
  if (bStar === -1) return -1;
  return b.length - a.length;
}

/**
 * 条件对象/数组 → 目标字符串（数组按顺序取第一个能解析的，与 Node 一致）。
 *
 * `exports` 与 `imports` 两个字段共用这一套条件解析（chalk 5 的 `#supports-color`
 * 就是一个 `{ node, default }` 条件对象）。
 */
function pickConditionTarget(value: unknown, importer: "cjs" | "esm"): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = pickConditionTarget(item, importer);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (value === null || typeof value !== "object") return undefined;
  const conditions =
    importer === "esm" ? ["node", "import", "module", "default"] : ["node", "require", "default"];
  const record = value as Record<string, unknown>;
  for (const condition of conditions) {
    if (Object.hasOwn(record, condition)) {
      const hit = pickConditionTarget(record[condition], importer);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/**
 * `package.json` 的 `imports` 字段（`#` 开头的包内说明符）。
 *
 * 为什么必须有：npm 的显示层 `import('chalk')` → chalk 5（纯 ESM）内部用
 * `#ansi-styles` / `#supports-color`。不实现这条规则时整个 npm CLI 在 `display.load()`
 * 就抛 "Cannot find module '#ansi-styles'"，而 Display 又是唯一输出出口 —— 表现为
 * `npm --version` 静默 exit 1、一个字都不打。
 */
export function resolvePackageImports(
  manifest: { imports?: unknown },
  specifier: string,
  importer: "cjs" | "esm",
): string | undefined {
  const importsValue = manifest.imports;
  if (importsValue === null || typeof importsValue !== "object") return undefined;
  const map = importsValue as Record<string, unknown>;
  if (Object.hasOwn(map, specifier)) return pickConditionTarget(map[specifier], importer);
  const patterns = Object.keys(map)
    .filter((key) => key.startsWith("#") && key.includes("*"))
    .sort(comparePatterns);
  for (const key of patterns) {
    const star = key.indexOf("*");
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (specifier.length < prefix.length + suffix.length) continue;
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    const target = pickConditionTarget(map[key], importer);
    if (target === undefined) continue;
    return target.replaceAll("*", specifier.slice(prefix.length, specifier.length - suffix.length));
  }
  return undefined;
}

/**
 * `package.json` 的 `exports`（条件对象 + 子路径字符串 + **通配子路径**）。
 *
 * 通配必须支持：DSH 客户端插件把资源写成 `"./assets/*": "./lib/assets/*"`，
 * `dsh-client-modules` 通过 `createRequire(...).resolve("<pkg>/assets/<file>")` 取文件；
 * 只做精确子路径匹配会让插件的 png 全部 404。
 */
export function resolvePackageExports(
  manifest: { exports?: unknown },
  subpath: "." | string,
  importer: "cjs" | "esm",
): string | undefined {
  const pick = (value: unknown): string | undefined => pickConditionTarget(value, importer);
  const exportsValue = manifest.exports;
  if (exportsValue === undefined) return undefined;
  if (
    typeof exportsValue === "string" ||
    (exportsValue !== null &&
      typeof exportsValue === "object" &&
      !Object.keys(exportsValue as object).some((key) => key.startsWith(".")))
  ) {
    return subpath === "." ? pick(exportsValue) : undefined;
  }
  const map = exportsValue as Record<string, unknown>;
  // 精确键优先于任何模式（Node 的顺序），`null` 表示显式屏蔽。
  if (Object.hasOwn(map, subpath)) return pick(map[subpath]);
  const patterns = Object.keys(map)
    .filter((key) => key.startsWith(".") && key.includes("*"))
    .sort(comparePatterns);
  for (const key of patterns) {
    const star = key.indexOf("*");
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (subpath.length < prefix.length + suffix.length) continue;
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    const target = pick(map[key]);
    if (target === undefined) continue;
    return target.replaceAll("*", subpath.slice(prefix.length, subpath.length - suffix.length));
  }
  return undefined;
}
