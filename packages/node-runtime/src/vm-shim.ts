/**
 * `node:vm` 的浏览器实现：沙箱 realm 近似 + ESM 最小链接器 + 动态 import 回调。
 * "新 realm"只能用 Proxy + `with` 作用域近似（标识符先查沙箱再查内建白名单，绝不回落宿主
 * `globalThis`，否则 `process`/`Buffer` 会漏进沙箱）；`SourceTextModule` 用 acorn 解析 + 源文本
 * 区间改造实现活绑定与 TLA。不支持真 realm 隔离、Script 顶层声明跨调用持久化与默认 ESM 加载器。
 */
import { parse } from "acorn";
import { applyEdits, declaredNames, hashbangEdit, walkAst, type Edit } from "./ast.ts";

type AnyRecord = Record<string, unknown>;
type AnyFunction = (...args: any[]) => any;

// 错误（Node 风格的 code，便于调用方按 code 分支）

function errorWithCode<C extends Error>(
  ctor: new (message: string) => C,
  code: string,
  message: string,
): C {
  const error = new ctor(message);
  (error as Error & { code?: string }).code = code;
  return error;
}

const moduleStatusError = (need: string): Error =>
  errorWithCode(Error, "ERR_VM_MODULE_STATUS", `Module status must ${need}`);

const differentContextError = (): Error =>
  errorWithCode(
    Error,
    "ERR_VM_MODULE_DIFFERENT_CONTEXT",
    "Linked modules must use the same context",
  );

const notModuleError = (): TypeError =>
  errorWithCode(
    TypeError,
    "ERR_VM_MODULE_NOT_MODULE",
    "Provided module is not an instance of Module",
  );

const linkMismatchError = (message: string): TypeError =>
  errorWithCode(TypeError, "ERR_MODULE_LINK_MISMATCH", message);

const dynamicImportCallbackMissing = (): TypeError =>
  errorWithCode(
    TypeError,
    "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING",
    "A dynamic import callback was not specified.",
  );

function invalidArgType(name: string, expected: string, value: unknown): TypeError {
  const actual = value === null ? "null" : typeof value;
  return errorWithCode(
    TypeError,
    "ERR_INVALID_ARG_TYPE",
    `The "${name}" argument must be of type ${expected}. Received ${actual}`,
  );
}

function validateString(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string") throw invalidArgType(name, "string", value);
}

function validateFunction(value: unknown, name: string): asserts value is AnyFunction {
  if (typeof value !== "function") throw invalidArgType(name, "function", value);
}

function validateObject(value: unknown, name: string): asserts value is AnyRecord {
  if (typeof value !== "object" || value === null) throw invalidArgType(name, "object", value);
}

/**
 * acorn 的 SyntaxError 包成 V8 相近的形态：`源行 + caret` 前缀 + 一行 `SyntaxError: …`。
 * DSH 的 cordis 沙箱靠 `stack` 里这段"源码行 + 插入符"教模型改代码（见
 * dsh-cordis-host-runner 的 syntaxErrorContext），所以这里按那个格式拼。
 */
function toSyntaxError(error: unknown, source?: string): SyntaxError {
  if (!(error instanceof SyntaxError)) {
    if (error instanceof Error) return error as SyntaxError;
    return new SyntaxError(String(error));
  }
  const acornError = error as SyntaxError & {
    loc?: { line?: number; column?: number };
    pos?: number;
  };
  const message = acornError.message.replace(/ \(\d+:\d+\)$/, "");
  const wrapped = new SyntaxError(message);
  const location = acornError.loc;
  if (source !== undefined && location !== undefined && typeof location.line === "number") {
    const lines = source.split("\n");
    const lineIndex = Math.max(0, location.line - 1);
    const lineText = lines[lineIndex] ?? "";
    const column = typeof location.column === "number" ? location.column : 0;
    // V8 的 caret 会跳过行首缩进；这里保持"列位置"与源行对齐（tab 视作一个字符）。
    const prefix = `${lineText}\n${" ".repeat(Math.max(0, column))}^\n`;
    wrapped.stack = `${prefix}\nSyntaxError: ${message}`;
  } else {
    wrapped.stack = `${wrapped.name}: ${message}`;
  }
  return wrapped;
}

// 语法树与源码编辑

interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: any;
}

function parseSource(
  source: string,
  sourceType: "script" | "module",
  allowReturn = false,
): AstNode {
  return parse(source, {
    ecmaVersion: "latest",
    sourceType,
    allowHashBang: true,
    allowAwaitOutsideFunction: sourceType === "module",
    allowReturnOutsideFunction: allowReturn,
  }) as unknown as AstNode;
}

function sanitizeFilename(filename: string): string {
  return filename.replace(/[\r\n]/g, " ");
}

/** 源文本末尾追加 sourceURL 注释（文件名进栈帧；不影响补全值/返回值）。 */
function withSourceUrl(code: string, filename: string | undefined): string {
  const name = filename === undefined || filename === "" ? "evalmachine.<anonymous>" : filename;
  return `${code}\n//# sourceURL=${sanitizeFilename(name)}`;
}

// realm：内建白名单 + 沙箱代理

/**
 * 新 realm 里应该存在的全局。Node 的 vm context 是"裸 V8 realm + console"：
 * `typeof process === 'undefined'`、`typeof setTimeout === 'undefined'`。
 * 这张表就是浏览器里能给的近似面；不在表里的标识符一律 undefined（不泄漏宿主）。
 */
const REALM_INTRINSIC_NAMES: readonly string[] = [
  "Object",
  "Function",
  "Array",
  "Number",
  "parseFloat",
  "parseInt",
  "Infinity",
  "NaN",
  "undefined",
  "Boolean",
  "String",
  "Symbol",
  "Date",
  "Promise",
  "RegExp",
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AggregateError",
  "globalThis",
  "JSON",
  "Math",
  "Intl",
  "ArrayBuffer",
  "Atomics",
  "BigInt",
  "BigInt64Array",
  "BigUint64Array",
  "DataView",
  "Float32Array",
  "Float64Array",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "WeakRef",
  "FinalizationRegistry",
  "Proxy",
  "Reflect",
  "SharedArrayBuffer",
  "Uint8Array",
  "Uint8ClampedArray",
  "Uint16Array",
  "Uint32Array",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
  "escape",
  "unescape",
  "eval",
  "isFinite",
  "isNaN",
  "Iterator",
  "DisposableStack",
  "AsyncDisposableStack",
  "SuppressedError",
  "console",
  "WebAssembly",
];

const REALM_INTRINSICS = new Set(REALM_INTRINSIC_NAMES);

/**
 * 内建值（函数）的"realm 盾"：`globalThis.Object` 这类访问返回它，于是沙箱里
 * `Object.defineProperty(globalThis.Object, Symbol.hasInstance, …)`（DSH 的
 * dual-realm instanceof 补丁）只改到盾，不会改到宿主内建。普通标识符解析
 * （`Object.keys(...)`）仍然直接拿宿主内建 —— 同 realm 近似下 `instanceof` 才正确。
 */
function createRealmShield(value: AnyFunction): AnyFunction {
  const shadow: AnyRecord = Object.create(null);
  const handler: ProxyHandler<AnyFunction> = {
    get(target, key) {
      if (Object.hasOwn(shadow, key)) {
        const descriptor = Object.getOwnPropertyDescriptor(shadow, key as string)!;
        if (descriptor.get !== undefined) return descriptor.get.call(proxy);
        return descriptor.value;
      }
      if (key === Symbol.toStringTag) return "Function";
      return Reflect.get(target, key, target);
    },
    set(_target, key, next) {
      shadow[key as string] = next;
      return true;
    },
    defineProperty(_target, key, descriptor) {
      Object.defineProperty(shadow, key as string, { ...descriptor, configurable: true });
      return true;
    },
    deleteProperty(_target, key) {
      delete shadow[key as string];
      return true;
    },
    has(target, key) {
      return Object.hasOwn(shadow, key) || Reflect.has(target, key);
    },
    getOwnPropertyDescriptor(target, key) {
      const own = Object.getOwnPropertyDescriptor(shadow, key as string);
      if (own !== undefined) return own;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    ownKeys(target) {
      const keys = new Set<string | symbol>();
      for (const key of [...Reflect.ownKeys(target), ...Reflect.ownKeys(shadow)]) {
        if (typeof key === "string" || typeof key === "symbol") keys.add(key);
      }
      return [...keys];
    },
    apply(target, thisArg, args) {
      return Reflect.apply(target, thisArg, args);
    },
    construct(target, args, newTarget) {
      return Reflect.construct(target, args, newTarget === proxy ? target : newTarget);
    },
  };
  const proxy = new Proxy(value, handler);
  return proxy as AnyFunction;
}

class Context {
  readonly sandbox: AnyRecord;
  /** 沙箱的全局代理；`get('globalThis')` 返回它自己。 */
  readonly proxy: AnyRecord;
  /** createContext 的 `options.importModuleDynamically`：脚本没单独给回调时继承。 */
  readonly importModuleDynamically: unknown;
  moduleId = 0;
  readonly shields = new Map<string, unknown>();

  constructor(sandbox: AnyRecord, importModuleDynamically?: unknown) {
    this.sandbox = sandbox;
    this.importModuleDynamically = importModuleDynamically;
    this.proxy = this.createProxy();
  }

  private createProxy(): AnyRecord {
    const context = this;
    let proxy: AnyRecord;
    proxy = new Proxy(this.sandbox, {
      has(_target, key) {
        return key !== Symbol.unscopables;
      },
      get(target, key) {
        if (key === Symbol.unscopables) return undefined;
        if (key === "globalThis") return proxy;
        if (key in target) return (target as AnyRecord)[key as string];
        return context.realmGlobal(key);
      },
      set(target, key, value) {
        (target as AnyRecord)[key as string] = value;
        return true;
      },
      deleteProperty(target, key) {
        return delete (target as AnyRecord)[key as string];
      },
    });
    return proxy;
  }

  /** 内建白名单回落；函数值套 realm 盾（见 createRealmShield）。 */
  realmGlobal(key: string | symbol): unknown {
    if (typeof key !== "string" || !REALM_INTRINSICS.has(key)) return undefined;
    if (key === "globalThis") return this.proxy;
    const value = (globalThis as AnyRecord)[key];
    // `eval` 必须原样返回：直接 eval 的判定是"被调用的函数是 %eval% 内建"，包一层 Proxy
    // 就变成间接 eval（在宿主全局里跑，沙箱作用域整个失效）。
    if (typeof value !== "function" || key === "eval") return value;
    if (!this.shields.has(key)) this.shields.set(key, createRealmShield(value as AnyFunction));
    return this.shields.get(key);
  }

  /**
   * 普通标识符解析（`Object.keys(...)` 这种）：直接给宿主内建。
   * 沙箱里创建的对象本来就是宿主 realm 的，同 realm 近似下 `({}).constructor === Object`
   * 这类身份判断才是对的；只有经 `globalThis.X` 的访问才走 realm 盾。
   */
  identifierGlobal(key: string | symbol): unknown {
    if (typeof key !== "string" || !REALM_INTRINSICS.has(key)) return undefined;
    return (globalThis as AnyRecord)[key];
  }

  /** 标识符解析：先沙箱自有属性，再内建白名单（不回落宿主私有全局）。 */
  resolveIdentifier(key: string | symbol): unknown {
    if (key === "globalThis") return this.proxy;
    if (key in this.sandbox) return (this.sandbox as AnyRecord)[key as string];
    return this.identifierGlobal(key);
  }
}

/** createContext 过的沙箱对象（Node 会就地 contextify；cordis 依赖这个行为）。 */
const contextifiedSandboxes = new WeakMap<AnyRecord, Context>();
const allContexts = new WeakSet<Context>();

function createContextObject(
  sandbox: AnyRecord | undefined,
  importModuleDynamically?: unknown,
): Context {
  const target = sandbox ?? {};
  validateObject(target, "contextObject");
  const existing = contextifiedSandboxes.get(target);
  if (existing !== undefined) return existing;
  const context = new Context(target, importModuleDynamically);
  contextifiedSandboxes.set(target, context);
  allContexts.add(context);
  return context;
}

function resolveContext(value: unknown): Context {
  if (value instanceof Context || allContexts.has(value as Context)) return value as Context;
  const context = contextifiedSandboxes.get(value as AnyRecord);
  if (context !== undefined) return context;
  throw invalidArgType("contextifiedObject", "vm.Context", value);
}

function isContext(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  return value instanceof Context || contextifiedSandboxes.has(value as AnyRecord);
}

// 动态 import 改写 + 回调绑定

type DynamicImportCallback = (
  specifier: string,
  referrer: unknown,
  attributes: Readonly<Record<string, string>>,
  phase: string,
) => unknown;

/** `import(x, { with: attrs })` 的第二个参数 → import attributes（Node 回调拿到的是 attrs 本身）。 */
function extractImportAttributes(options: unknown): Readonly<Record<string, string>> {
  const attributes: Record<string, string> = Object.create(null);
  if (typeof options === "object" && options !== null) {
    const withMap = (options as AnyRecord).with;
    if (typeof withMap === "object" && withMap !== null) {
      for (const key of Object.keys(withMap)) {
        const value = (withMap as AnyRecord)[key];
        attributes[key] = typeof value === "string" ? value : String(value);
      }
    }
  }
  return Object.freeze(attributes);
}

const NAMESPACE_OBJECTS = new WeakSet<object>();

function isModuleNamespaceObject(value: unknown): value is AnyRecord {
  if (typeof value !== "object" || value === null) return false;
  if (NAMESPACE_OBJECTS.has(value)) return true;
  // 宿主原生 import 的命名空间对象跨不过 WeakSet：按 @@toStringTag 识别（'[object Module]'）。
  return Object.prototype.toString.call(value) === "[object Module]";
}

/**
 * 绝对 URL 的原生 import（data:/blob:/http: 在无 CSP 的 Worker 里可用；file: 不行）。
 * 不在模块顶层写 `import(...)`：避免打包器把它当静态依赖分析（这里只可能靠 new Function）。
 */
let nativeImporter: ((specifier: string) => Promise<unknown>) | undefined;

function nativeDynamicImport(specifier: string): Promise<unknown> {
  if (nativeImporter === undefined) {
    nativeImporter = new Function("specifier", "return import(specifier)") as (
      specifier: string,
    ) => Promise<unknown>;
  }
  return nativeImporter(specifier);
}

const ABSOLUTE_URL = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * vm 的 `filename` → 默认加载器的 parentURL。
 *
 * 已经是 URL 的（`file:///…?<id>`、`data:`、自定义 scheme）原样返回；绝对路径转 file URL；
 * `evalmachine.<anonymous>` 这类伪文件名没有可解析的 base，返回 undefined（调用方退回
 * 原生 import/明确错误）。**必须保留 query**：PTC 用 `?<identity>` 区分程序文件。
 */
function defaultLoaderParentUrlOf(filename: string | undefined): string | undefined {
  if (filename === undefined || filename === "") return undefined;
  const normalized = filename.replaceAll("\\", "/");
  if (/^[A-Za-z]:\//u.test(normalized)) return `file:///${encodeURI(normalized)}`;
  if (ABSOLUTE_URL.test(filename)) return filename;
  if (filename.startsWith("/")) return `file://${encodeURI(filename)}`;
  return undefined;
}

/**
 * `vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER` 的替身。
 * DSH 的 module-loader 可以在运行时注册 `globalThis.__dshwebVmDefaultImport` 接入真实加载器；
 * 没注册时绝对 URL 交原生 import，裸说明符给明确错误（不伪造成功）。
 *
 * `parentURL` 必须原样交给钩子：`module.registerHooks` 的 resolve 钩子靠
 * `context.parentURL` 区分"这个 import 来自哪个 PTC 程序"（`vm.compileFunction` 的
 * filename 可以带 query，例如 `file:///…/ptc-program.js?<identity>`）。
 */
async function defaultDynamicImportModule(
  specifier: string,
  attributes: Readonly<Record<string, string>>,
  parentURL: string | undefined,
): Promise<unknown> {
  const hook = (globalThis as AnyRecord).__dshwebVmDefaultImport;
  if (typeof hook === "function") {
    return normalizeImportResult(
      await (hook as AnyFunction)(
        specifier,
        parentURL === undefined ? { attributes } : { attributes, parentURL },
      ),
    );
  }
  if (!ABSOLUTE_URL.test(specifier)) {
    throw errorWithCode(
      Error,
      "ERR_VM_DEFAULT_LOADER_UNAVAILABLE",
      `vm: this runtime has no main-context default ESM loader, cannot resolve bare specifier ${JSON.stringify(specifier)}` +
        " (register globalThis.__dshwebVmDefaultImport to provide one)",
    );
  }
  try {
    return await nativeDynamicImport(specifier);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw errorWithCode(
      Error,
      "ERR_VM_DEFAULT_LOADER_UNAVAILABLE",
      `vm: main-context default ESM loader failed to load ${specifier}: ${reason}`,
    );
  }
}

/** 回调/默认加载器的返回值统一成 import() 的解析值：模块 → 命名空间，命名空间 → 原样。 */
function normalizeImportResult(value: unknown): unknown {
  if (isModuleNamespaceObject(value)) return value;
  if (value instanceof Module) {
    if (value.status === "errored") throw value.error;
    return value.namespace;
  }
  throw notModuleError();
}

/** 生成一个 `__dshImport` 函数：执行期绑定到 options 里的 importModuleDynamically。 */
function createDynamicImportFunction(
  importModuleDynamically: unknown,
  referrer: () => unknown,
  defaultLoaderParentURL?: () => string | undefined,
): (specifier: unknown, options?: unknown) => Promise<unknown> {
  return async (specifier, options) => {
    const spec = String(specifier);
    const attributes = extractImportAttributes(options);
    if (importModuleDynamically === undefined) throw dynamicImportCallbackMissing();
    if (importModuleDynamically === constants.USE_MAIN_CONTEXT_DEFAULT_LOADER) {
      return defaultDynamicImportModule(spec, attributes, defaultLoaderParentURL?.());
    }
    if (typeof importModuleDynamically !== "function")
      throw invalidArgType("importModuleDynamically", "function", importModuleDynamically);
    const result = await (importModuleDynamically as DynamicImportCallback)(
      spec,
      referrer(),
      attributes,
      "evaluation",
    );
    return normalizeImportResult(result);
  };
}

/**
 * 把源码里的动态 `import(` 精确改写成 `name(`，把 `import.meta` 改写成 `metaName`。
 * 返回改写后的源码；只有出现候选时才解析（避免给每个 Script 都跑一遍 acorn）。
 */
function rewriteModuleSyntax(
  code: string,
  sourceType: "script" | "module",
  importName: string,
  metaName: string | undefined,
  allowReturn = false,
): { code: string; hasDynamicImport: boolean } {
  const needsMeta = metaName !== undefined && code.includes("import");
  if (!/\bimport\b/.test(code)) return { code, hasDynamicImport: false };
  let ast: AstNode;
  try {
    ast = parseSource(code, sourceType, allowReturn);
  } catch {
    // 语法错误交给真正的执行器报（Script 构造时已经校验过一次；这里只是兜底）。
    return { code, hasDynamicImport: false };
  }
  const edits: Edit[] = [];
  let hasDynamicImport = false;
  const hashbang = hashbangEdit(code);
  if (hashbang !== undefined) edits.push(hashbang);
  walkAst(ast, (node) => {
    if (node.type === "ImportExpression") {
      hasDynamicImport = true;
      edits.push({ start: node.start, end: node.start + "import".length, text: importName });
      return;
    }
    if (needsMeta && node.type === "MetaProperty" && (node.meta as AstNode).name === "import") {
      edits.push({ start: node.start, end: node.end, text: metaName! });
    }
  });
  if (edits.length === 0) return { code, hasDynamicImport: false };
  return { code: applyEdits(code, edits), hasDynamicImport };
}

// Script / compileFunction

const IMPORT_HELPER_BASE = "__dshImport";
let importHelperSequence = 0;
const nextImportHelperName = (): string => `${IMPORT_HELPER_BASE}${++importHelperSequence}`;

/** Script 的作用域对象：`has` 永远 true（所有标识符都走它），再回落 context/host。 */
function createScriptScope(
  context: Context | undefined,
  extras: Readonly<Record<string, unknown>>,
  thisContext: boolean,
): AnyRecord {
  return new Proxy(
    {},
    {
      has(_target, key) {
        return key !== Symbol.unscopables;
      },
      get(_target, key) {
        if (key === Symbol.unscopables) return undefined;
        if (typeof key === "string" && Object.hasOwn(extras, key)) return extras[key];
        if (thisContext) return (globalThis as AnyRecord)[key as string];
        return context!.resolveIdentifier(key);
      },
      set(_target, key, value) {
        if (thisContext) {
          (globalThis as AnyRecord)[key as string] = value;
          return true;
        }
        context!.proxy[key as string] = value;
        return true;
      },
      deleteProperty(_target, key) {
        if (thisContext) return delete (globalThis as AnyRecord)[key as string];
        return delete context!.sandbox[key as string];
      },
    },
  );
}

/** 用 `with(scope) + eval` 执行脚本：补全值/最后一条语句的值与 Node 的 Script 一致。 */
function executeScriptCode(
  code: string,
  context: Context | undefined,
  importModuleDynamically: unknown,
  filename: string | undefined,
  referrer: unknown,
): unknown {
  const helperName = nextImportHelperName();
  // hashbang 在 eval 里不合法：先改成注释（对象模块的改写里也有同样一步）。
  let prepared = code;
  const hashbang = hashbangEdit(prepared);
  if (hashbang !== undefined)
    prepared = prepared.slice(0, hashbang.start) + hashbang.text + prepared.slice(hashbang.end);
  const rewritten = rewriteModuleSyntax(prepared, "script", helperName, undefined);
  const extras: Record<string, unknown> = {};
  if (rewritten.hasDynamicImport) {
    extras[helperName] = createDynamicImportFunction(
      importModuleDynamically,
      () => referrer,
      () => defaultLoaderParentUrlOf(filename),
    );
  }
  const thisContext = context === undefined;
  const scope = createScriptScope(context, extras, thisContext);
  const thisArg: unknown = thisContext ? globalThis : context!.proxy;
  const source = withSourceUrl(rewritten.code, filename);
  const factory = new Function(
    "__dshScope",
    `with (__dshScope) { return eval(${JSON.stringify(source)}); }`,
  ) as (scope: AnyRecord) => unknown;
  return factory.call(thisArg, scope);
}

interface ScriptOptions {
  filename?: string;
  lineOffset?: number;
  columnOffset?: number;
  importModuleDynamically?: unknown;
}

function normalizeScriptOptions(options: unknown): ScriptOptions {
  if (options === undefined) return {};
  if (typeof options === "string") return { filename: options };
  validateObject(options, "options");
  return options as ScriptOptions;
}

class Script {
  readonly code: string;
  readonly filename: string;
  readonly importModuleDynamically: unknown;

  constructor(code: unknown, options?: unknown) {
    const source = String(code);
    const opts = normalizeScriptOptions(options);
    if (opts.filename !== undefined) validateString(opts.filename, "options.filename");
    if (opts.importModuleDynamically !== undefined) {
      const callback = opts.importModuleDynamically;
      if (
        typeof callback !== "function" &&
        callback !== constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
      ) {
        throw invalidArgType("options.importModuleDynamically", "function", callback);
      }
    }
    // Node 的 Script 在构造期就解析（cordis 的 parse 诊断依赖这个行为）。
    try {
      parseSource(source, "script");
    } catch (error) {
      throw toSyntaxError(error, source);
    }
    this.code = source;
    this.filename = opts.filename ?? "evalmachine.<anonymous>";
    this.importModuleDynamically = opts.importModuleDynamically;
  }

  runInContext(context: unknown, _options?: unknown): unknown {
    const resolved = resolveContext(context);
    const callback = this.importModuleDynamically ?? resolved.importModuleDynamically;
    return executeScriptCode(this.code, resolved, callback, this.filename, this);
  }

  runInNewContext(sandbox?: unknown, options?: unknown): unknown {
    const context = createContextObject(
      (sandbox ?? {}) as AnyRecord,
      (options as ScriptOptions | undefined)?.importModuleDynamically,
    );
    return this.runInContext(context.sandbox, options);
  }

  runInThisContext(_options?: unknown): unknown {
    return executeScriptCode(
      this.code,
      undefined,
      this.importModuleDynamically,
      this.filename,
      this,
    );
  }

  createCachedData(): Uint8Array {
    return new Uint8Array(0);
  }
}

function validateParams(params: unknown): string[] {
  if (params === undefined) return [];
  if (!Array.isArray(params)) throw invalidArgType("params", "Array of strings", params);
  for (const param of params) validateString(param, "params[]");
  return params as string[];
}

/** Node `vm.compileFunction`：函数体编译 + 动态 import 回调注入。 */
function compileFunctionShim(code: unknown, params?: unknown, options?: unknown): AnyFunction {
  validateString(code, "code");
  const parameterNames = validateParams(params);
  const opts: ScriptOptions & { contextExtensions?: unknown[] } =
    options === undefined ? {} : (validateObject(options, "options"), options as ScriptOptions);
  const filename = opts.filename === undefined ? "" : opts.filename;
  validateString(filename, "options.filename");
  const callback = opts.importModuleDynamically;
  if (
    callback !== undefined &&
    typeof callback !== "function" &&
    callback !== constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
  ) {
    throw invalidArgType("options.importModuleDynamically", "function", callback);
  }
  const helperName = nextImportHelperName();
  const rewritten = rewriteModuleSyntax(code, "script", helperName, undefined, true);
  const sourceUrl = filename === "" ? "" : `\n//# sourceURL=${sanitizeFilename(filename)}`;
  // 外层包一层，把 __dshImport 从参数注入而不污染用户参数表。sourceURL 放进内层函数体，
  // 这样栈帧上的文件名是 filename（放在外层只会标到工厂函数）。
  const factorySource = `return function (${parameterNames.join(", ")}) {\n${rewritten.code}${sourceUrl}\n};`;
  const factory = new Function(helperName, factorySource) as (helper: AnyFunction) => AnyFunction;
  const helper = rewritten.hasDynamicImport
    ? createDynamicImportFunction(
        callback,
        () => compiled,
        () => defaultLoaderParentUrlOf(filename === "" ? undefined : filename),
      )
    : () => Promise.reject(dynamicImportCallbackMissing());
  const compiled: AnyFunction = factory(helper);
  return compiled;
}

// 模块：最小 ESM 链接器

type ModuleStatus = "unlinked" | "linking" | "linked" | "evaluating" | "evaluated" | "errored";

interface ModuleRequest {
  readonly specifier: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly phase: "evaluation";
}

interface ExportCell {
  read: () => unknown;
}

interface ModuleState {
  kind: "source" | "synthetic";
  identifier: string;
  /** 内部 realm 句柄（createContext 的 Context 实例）。 */
  context: Context | undefined;
  /** 用户传入的 context 对象（Node 的 module.context 返回它；PTC 用它比较/取 globals）。 */
  exposedContext: unknown;
  status: ModuleStatus;
  /** 内部生命周期：链接/实例化/求值各阶段（cycle 检测靠它）。 */
  phase: "unlinked" | "linking" | "instantiated" | "evaluating" | "evaluated" | "errored";
  /** 链接/实例化错误（Node 的 SourceTextModule #error）。 */
  linkError: unknown;
  evalError: unknown;
  namespace: AnyRecord | undefined;
  requests: ModuleRequest[];
  depModules: Module[];
  depsResolved: boolean;
  starRequests: number[];
  /** 本地导出 → 命名空间 getter 的活单元格（由模块体 prelude 填）。 */
  exportCells: Map<string, ExportCell>;
  /** 显式导出名（本地 + re-export），star export 不覆盖它们。 */
  explicitExports: Set<string>;
  importBindings: Record<string, () => unknown>;
  importRecords: ImportRecord[];
  localExports: Array<{ name: string; localName: string }>;
  reexports: Array<{ name: string; requestIndex: number; importName: string }>;
  initializeImportMeta: AnyFunction | undefined;
  importModuleDynamically: unknown;
  tla: boolean;
  meta: AnyRecord | undefined;
  factory: AnyFunction | undefined;
  sourceText: string;
  ast: AstNode | undefined;
  // synthetic
  syntheticNames: string[];
  syntheticValues: Map<string, unknown>;
  syntheticCallback: AnyFunction | undefined;
  evalPromise: Promise<undefined> | undefined;
}

interface ImportRecord {
  requestIndex: number;
  bindings: Array<{ local: string; kind: "default" | "namespace" | "named"; imported: string }>;
}

const MODULE_STATES = new WeakMap<object, ModuleState>();

function moduleState(module: object): ModuleState {
  const state = MODULE_STATES.get(module);
  if (state === undefined) throw notModuleError();
  return state;
}

function moduleLevelStatus(state: ModuleState): ModuleStatus {
  return state.linkError !== undefined ? "errored" : state.status;
}

function moduleError(state: ModuleState): unknown {
  if (state.linkError !== undefined) return state.linkError;
  return state.evalError;
}

let globalModuleId = 0;
const defaultModuleName = "vm:module";

function defaultModuleIdentifier(context: Context | undefined): string {
  if (context === undefined) return `${defaultModuleName}(${globalModuleId++})`;
  return `${defaultModuleName}(${context.moduleId++})`;
}

function tdzError(name: string): ReferenceError {
  return new ReferenceError(`Cannot access '${name}' before initialization`);
}

// 导出名 / 导入名的读取（Identifier 或字符串字面量）。
function nodeName(node: AstNode): string {
  if (node.type === "Identifier") return String(node.name);
  return String(node.value);
}

function readImportAttributes(node: AstNode): Readonly<Record<string, string>> {
  const attributes: Record<string, string> = Object.create(null);
  const list = (node.attributes ?? []) as AstNode[];
  for (const attribute of list) {
    const key = nodeName(attribute.key as AstNode);
    const value = attribute.value as AstNode;
    attributes[key] = typeof value.value === "string" ? value.value : nodeName(value);
  }
  return Object.freeze(attributes);
}

/** 静态 import 声明拆成"请求 + 本地绑定"，供作用域访问器与命名空间构造使用。 */
function describeImport(decl: AstNode, record: ImportRecord): void {
  for (const specifier of decl.specifiers as AstNode[]) {
    const local = String((specifier.local as AstNode).name);
    if (specifier.type === "ImportDefaultSpecifier") {
      record.bindings.push({ local, kind: "default", imported: "default" });
    } else if (specifier.type === "ImportNamespaceSpecifier") {
      record.bindings.push({ local, kind: "namespace", imported: "*" });
    } else {
      record.bindings.push({
        local,
        kind: "named",
        imported: nodeName(specifier.imported as AstNode),
      });
    }
  }
}

/** 解析模块源码，收集请求 / 导出 / TLA 等全部链接信息。构造期调用一次。 */
function analyzeModule(sourceText: string): {
  ast: AstNode;
  requests: ModuleRequest[];
  importRecords: ImportRecord[];
  localExports: Array<{ name: string; localName: string }>;
  reexports: Array<{ name: string; requestIndex: number; importName: string }>;
  starRequests: number[];
  tla: boolean;
} {
  const ast = parseSource(sourceText, "module");
  const requests: ModuleRequest[] = [];
  const importRecords: ImportRecord[] = [];
  const localExports: Array<{ name: string; localName: string }> = [];
  const reexports: Array<{ name: string; requestIndex: number; importName: string }> = [];
  const starRequests: number[] = [];
  const seen = new Set<string>();
  let tla = false;

  const addRequest = (node: AstNode): number => {
    requests.push(
      Object.freeze({
        specifier: String((node.source as AstNode).value),
        attributes: readImportAttributes(node),
        phase: "evaluation" as const,
      }),
    );
    return requests.length - 1;
  };

  for (const statement of ast.body as AstNode[]) {
    if (statement.type === "ImportDeclaration") {
      const index = addRequest(statement);
      const record: ImportRecord = { requestIndex: index, bindings: [] };
      describeImport(statement, record);
      importRecords.push(record);
      continue;
    }
    if (statement.type === "ExportAllDeclaration") {
      const index = addRequest(statement);
      const exported = statement.exported as AstNode | null;
      if (exported !== null) {
        const name = nodeName(exported);
        if (seen.has(name)) throw new SyntaxError(`Duplicate export of '${name}'`);
        seen.add(name);
        reexports.push({ name, requestIndex: index, importName: "*" });
      } else {
        starRequests.push(index);
      }
      continue;
    }
    if (statement.type === "ExportNamedDeclaration") {
      const sourceNode = statement.source as AstNode | null;
      const declaration = statement.declaration as AstNode | null;
      if (declaration !== null) {
        const names = declaredNames(declaration);
        for (const name of names) {
          if (seen.has(name)) throw new SyntaxError(`Duplicate export of '${name}'`);
          seen.add(name);
          localExports.push({ name, localName: name });
        }
        continue;
      }
      if (sourceNode !== null) {
        const index = addRequest(statement);
        for (const specifier of statement.specifiers as AstNode[]) {
          const name = nodeName(specifier.exported as AstNode);
          if (seen.has(name)) throw new SyntaxError(`Duplicate export of '${name}'`);
          seen.add(name);
          reexports.push({
            name,
            requestIndex: index,
            importName: nodeName(specifier.local as AstNode),
          });
        }
        continue;
      }
      for (const specifier of statement.specifiers as AstNode[]) {
        const name = nodeName(specifier.exported as AstNode);
        if (seen.has(name)) throw new SyntaxError(`Duplicate export of '${name}'`);
        seen.add(name);
        localExports.push({ name, localName: nodeName(specifier.local as AstNode) });
      }
      continue;
    }
    if (statement.type === "ExportDefaultDeclaration") {
      if (seen.has("default")) throw new SyntaxError("Duplicate export of 'default'");
      seen.add("default");
      const declaration = statement.declaration as AstNode;
      const declarationId = (declaration as { id?: AstNode | null }).id ?? null;
      if (
        (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") &&
        declarationId !== null
      ) {
        localExports.push({ name: "default", localName: String(declarationId.name) });
      } else {
        localExports.push({ name: "default", localName: "__dshDefault" });
      }
      continue;
    }
  }

  walkAst(ast, (node, depth) => {
    if (depth !== 0) return;
    if (node.type === "AwaitExpression") tla = true;
    else if (node.type === "ForOfStatement" && node.await === true) tla = true;
  });

  return { ast, requests, importRecords, localExports, reexports, starRequests, tla };
}

/**
 * 生成模块体工厂：`with (importScope) { return (async function (...) { "use strict"; … }) }`。
 *
 * - `with` 作用域让静态 import 成为**活绑定**（访问器在读取时去依赖命名空间取），
 *   函数/块内同名局部声明按词法作用域自然遮蔽它；模块体是严格函数，语义尽量贴近 ESM；
 * - 模块体包 `async` 函数 → 顶层 await 天然可用；`this` 被 `.call(undefined)` 固定为
 *   undefined（ESM 顶层 this 就是 undefined）；
 * - 本地导出在 prelude 里注册 `() => 本地名`：闭包引用 async 函数的变量环境，所以
 *   `let/const` 的 TDZ 在 getter 被提前读取时自然抛 ReferenceError（循环依赖报错需要）。
 */
function buildModuleFactory(state: ModuleState): AnyFunction {
  const source = state.sourceText;
  const ast = state.ast!;
  const edits: Edit[] = [];
  const analysisLocalExports = state.localExports;

  const hashbang = hashbangEdit(source);
  if (hashbang !== undefined) edits.push(hashbang);

  for (const statement of ast.body as AstNode[]) {
    switch (statement.type) {
      case "ImportDeclaration":
        edits.push({ start: statement.start, end: statement.end, text: "" });
        break;
      case "ExportAllDeclaration":
        edits.push({ start: statement.start, end: statement.end, text: "" });
        break;
      case "ExportNamedDeclaration": {
        const declaration = statement.declaration as AstNode | null;
        if (declaration !== null) {
          edits.push({ start: statement.start, end: declaration.start, text: "" });
        } else {
          edits.push({ start: statement.start, end: statement.end, text: "" });
        }
        break;
      }
      case "ExportDefaultDeclaration": {
        const declaration = statement.declaration as AstNode;
        const declarationId = (declaration as { id?: AstNode | null }).id ?? null;
        const namedDeclaration =
          (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") &&
          declarationId !== null;
        if (namedDeclaration) {
          edits.push({ start: statement.start, end: declaration.start, text: "" });
        } else if (
          declaration.type === "FunctionDeclaration" ||
          declaration.type === "ClassDeclaration"
        ) {
          edits.push({
            start: statement.start,
            end: declaration.start,
            text: "const __dshDefault = ",
          });
          edits.push({ start: declaration.end, end: declaration.end, text: ";" });
        } else {
          edits.push({
            start: statement.start,
            end: declaration.start,
            text: "const __dshDefault = ",
          });
          edits.push({ start: declaration.end, end: declaration.end, text: ";" });
        }
        break;
      }
      default:
        break;
    }
  }

  walkAst(ast, (node) => {
    if (node.type === "ImportExpression") {
      edits.push({ start: node.start, end: node.start + "import".length, text: "__dshImport" });
      return;
    }
    if (node.type === "MetaProperty" && (node.meta as AstNode).name === "import") {
      edits.push({ start: node.start, end: node.end, text: "__dshMeta" });
    }
  });

  const body = applyEdits(source, edits);
  const prelude = analysisLocalExports
    .map((entry) => `__dshModule.define(${JSON.stringify(entry.name)}, () => ${entry.localName});`)
    .join("\n");
  // 注意：模块体里所有自由标识符都先经过 `with (__dshScope)`（has 恒 true），所以
  // __dshModule/__dshImport/__dshMeta 不能靠工厂函数参数传入 —— 它们也在 with 块里，
  // 会被作用域代理截走。改为由作用域代理的"内部绑定"提供（见 createModuleScope）。
  const wrapped = `with (__dshScope) { return (async function () {
"use strict";
${prelude}
${body}
}).call(undefined); }`;
  return new Function("__dshScope", wrapped) as AnyFunction;
}

/** 模块体的 import 作用域：活绑定访问器 + context 全局回落；has 永远 true（同 Script）。 */
function createModuleScope(
  context: Context | undefined,
  bindings: Record<string, () => unknown>,
  internals: Record<string, unknown>,
): AnyRecord {
  return new Proxy(
    {},
    {
      has(_target, key) {
        return key !== Symbol.unscopables;
      },
      get(_target, key) {
        if (key === Symbol.unscopables) return undefined;
        if (typeof key === "string") {
          if (Object.hasOwn(internals, key)) return internals[key];
          const getter = bindings[key];
          if (getter !== undefined) return getter();
        }
        return context === undefined
          ? (globalThis as AnyRecord)[key as string]
          : context.resolveIdentifier(key as string | symbol);
      },
      set(_target, key, value) {
        if (
          typeof key === "string" &&
          (Object.hasOwn(internals, key) || Object.hasOwn(bindings, key))
        ) {
          throw new TypeError("Assignment to constant variable.");
        }
        if (context === undefined) {
          (globalThis as AnyRecord)[key as string] = value;
          return true;
        }
        context.proxy[key as string] = value;
        return true;
      },
      deleteProperty(_target, key) {
        if (context === undefined) return delete (globalThis as AnyRecord)[key as string];
        return delete context.sandbox[key as string];
      },
    },
  );
}

function dependencyNamespace(state: ModuleState, requestIndex: number): AnyRecord {
  const dependency = state.depModules[requestIndex];
  if (dependency === undefined) throw moduleStatusError("be linked");
  return dependency.namespace;
}

/** 命名空间：字符串键 getter + 不可扩展 + @@toStringTag = 'Module'（V8 的形态）。 */
function createNamespace(): AnyRecord {
  return Object.create(null) as AnyRecord;
}

function defineNamespaceGetter(namespace: AnyRecord, name: string, get: () => unknown): void {
  Object.defineProperty(namespace, name, { get, enumerable: true, configurable: false });
}

function sealNamespace(namespace: AnyRecord): AnyRecord {
  Object.defineProperty(namespace, Symbol.toStringTag, { value: "Module", configurable: true });
  Object.preventExtensions(namespace);
  NAMESPACE_OBJECTS.add(namespace);
  return namespace;
}

/**
 * 实例化：建命名空间（本地导出 → 活单元格占位；re-export → 读依赖命名空间；
 * star export → 依赖命名空间现有名字），递归实例化依赖。循环依赖用 phase 标记截断。
 */
function instantiateModule(module: Module): void {
  const state = moduleState(module);
  if (state.phase === "instantiated" || state.phase === "evaluating" || state.phase === "evaluated")
    return;
  if (state.phase === "errored") throw moduleError(state) ?? moduleStatusError("not be errored");
  if (state.phase === "linking") {
    // 正在链接（循环依赖里提前实例化）：命名空间还没建，交给调用方后续补。
    return;
  }
  if (state.phase === "unlinked" && state.depsResolved === false && state.requests.length > 0) {
    throw moduleStatusError("be linked");
  }
  state.phase = "linking";

  const namespace = createNamespace();
  state.namespace = namespace;

  // 1) 本地导出：先放 TDZ 占位，模块体 prelude 会替换 cell.read。
  for (const entry of state.localExports) {
    const cell: ExportCell = {
      read: () => {
        throw tdzError(entry.name);
      },
    };
    state.exportCells.set(entry.name, cell);
    defineNamespaceGetter(namespace, entry.name, () => cell.read());
  }
  // 2) re-export：getter 延迟到读取时查依赖命名空间（依赖此时可能还没实例化完）。
  for (const entry of state.reexports) {
    const { requestIndex, importName } = entry;
    defineNamespaceGetter(namespace, entry.name, () => {
      const dependency = state.depModules[requestIndex];
      if (dependency === undefined) throw moduleStatusError("be linked");
      const depNamespace = dependency.namespace;
      return importName === "*" ? depNamespace : depNamespace[importName];
    });
  }

  // 3) 先递归实例化依赖（命名空间要在 star export / 具名校验之前就位）。
  for (const dependency of state.depModules) instantiateModule(dependency);

  // 4) 静态导入的具名绑定必须存在（Node 在 link/instantiate 阶段抛 SyntaxError）。
  for (const record of state.importRecords) {
    const dependency = state.depModules[record.requestIndex];
    if (dependency === undefined) continue;
    // 循环依赖里依赖可能还没实例化完，跳过（保守：不误报）。
    if (moduleState(dependency).phase === "linking") continue;
    const depNamespace = dependency.namespace;
    for (const binding of record.bindings) {
      if (binding.kind === "namespace") continue;
      if (!(binding.imported in depNamespace)) {
        const request = state.requests[record.requestIndex];
        throw new SyntaxError(
          `The requested module '${request.specifier}' does not provide an export named '${binding.imported}'`,
        );
      }
    }
  }
  for (const entry of state.reexports) {
    const dependency = state.depModules[entry.requestIndex];
    if (dependency === undefined || entry.importName === "*") continue;
    if (moduleState(dependency).phase === "linking") continue;
    if (!(entry.importName in dependency.namespace)) {
      const request = state.requests[entry.requestIndex];
      throw new SyntaxError(
        `The requested module '${request.specifier}' does not provide an export named '${entry.importName}'`,
      );
    }
  }

  // 5) star export：依赖命名空间里已有名字（不含 default）；显式导出优先，两个 star 冲突报错。
  const explicit = new Set<string>();
  for (const entry of state.localExports) explicit.add(entry.name);
  for (const entry of state.reexports) explicit.add(entry.name);
  const starOwner = new Map<string, number>();
  for (const requestIndex of state.starRequests) {
    const dependency = state.depModules[requestIndex];
    if (dependency === undefined) continue;
    if (moduleState(dependency).phase === "linking") continue;
    const depNamespace = dependency.namespace;
    for (const name of Object.keys(depNamespace)) {
      if (name === "default" || explicit.has(name)) continue;
      const owner = starOwner.get(name);
      if (owner !== undefined && owner !== requestIndex) {
        throw new SyntaxError(
          `The requested module '${state.requests[requestIndex].specifier}' contains conflicting star exports for name '${name}'`,
        );
      }
      starOwner.set(name, requestIndex);
      defineNamespaceGetter(namespace, name, () => {
        const current = state.depModules[requestIndex];
        return current === undefined ? undefined : current.namespace[name];
      });
    }
  }

  // 6) 静态 import 的绑定访问器（活绑定：每次读取都回依赖命名空间取）。
  const bindings: Record<string, () => unknown> = Object.create(null) as Record<
    string,
    () => unknown
  >;
  for (const record of state.importRecords) {
    for (const binding of record.bindings) {
      if (binding.kind === "namespace") {
        bindings[binding.local] = () => dependencyNamespace(state, record.requestIndex);
      } else {
        const { imported } = binding;
        bindings[binding.local] = () => {
          const depNamespace = dependencyNamespace(state, record.requestIndex);
          return depNamespace[imported];
        };
      }
    }
  }
  state.importBindings = bindings;

  // 7) import.meta 对象：初始化回调在实例化阶段调用（Node 语义）。
  const meta: AnyRecord = {};
  state.meta = meta;
  if (state.initializeImportMeta !== undefined) state.initializeImportMeta(meta, module);

  sealNamespace(namespace);
  state.phase = "instantiated";
  state.status = "linked";
}

/** 模块求值：DFS 先依赖后自身；正在求值的（循环）不等待 —— 不死锁。 */ async function evaluateModuleGraph(
  module: Module,
): Promise<void> {
  const state = moduleState(module);
  if (state.phase === "evaluated") return;
  if (state.phase === "evaluating") return; // 循环依赖：打破等待
  if (state.phase === "errored") throw moduleError(state) ?? moduleStatusError("not be errored");
  if (state.phase !== "instantiated")
    throw moduleStatusError("be one of linked, evaluated, or errored");
  state.phase = "evaluating";
  state.status = "evaluating";
  try {
    for (const dependency of state.depModules) await evaluateModuleGraph(dependency);
    if (state.kind === "synthetic") {
      state.syntheticCallback?.call(module);
    } else {
      await runModuleBody(module);
    }
    state.phase = "evaluated";
    state.status = "evaluated";
  } catch (error) {
    state.phase = "errored";
    state.status = "errored";
    state.evalError = error;
    throw error;
  }
}

/** 执行模块体：prelude 把本地导出 getter 装进命名空间单元格，然后跑用户代码（含 TLA）。 */
async function runModuleBody(module: Module): Promise<void> {
  const state = moduleState(module);
  if (state.factory === undefined) state.factory = buildModuleFactory(state);
  const api = {
    define(name: string, getter: () => unknown): void {
      const cell = state.exportCells.get(name);
      if (cell === undefined) throw new TypeError(`vm: unknown export '${name}'`);
      cell.read = getter;
    },
  };
  const dynamicImport = createDynamicImportFunction(
    state.importModuleDynamically,
    () => module,
    () => state.identifier,
  );
  const scope = createModuleScope(state.context, state.importBindings, {
    __dshModule: api,
    __dshImport: dynamicImport,
    __dshMeta: state.meta ?? {},
  });
  await state.factory(scope);
}

// Module / SourceTextModule / SyntheticModule

class Module {
  constructor(state: ModuleState) {
    if (new.target === Module) throw new TypeError("Module is not a constructor");
    MODULE_STATES.set(this, state);
  }

  get identifier(): string {
    return moduleState(this).identifier;
  }

  get context(): unknown {
    return moduleState(this).exposedContext;
  }

  get namespace(): AnyRecord {
    const state = moduleState(this);
    if (state.namespace === undefined) throw moduleStatusError("not be unlinked or linking");
    return state.namespace;
  }

  get status(): ModuleStatus {
    return moduleLevelStatus(moduleState(this));
  }

  get error(): unknown {
    const state = moduleState(this);
    if (moduleLevelStatus(state) !== "errored") throw moduleStatusError("be errored");
    return moduleError(state);
  }

  link(_linker: unknown): Promise<void> | void {
    throw notModuleError();
  }

  evaluate(options?: unknown): Promise<undefined> {
    try {
      if (options !== undefined && (typeof options !== "object" || options === null)) {
        throw invalidArgType("options", "object", options);
      }
      const status = this.status;
      if (status !== "linked" && status !== "evaluated" && status !== "errored") {
        throw moduleStatusError("be one of linked, evaluated, or errored");
      }
    } catch (error) {
      return Promise.reject(error);
    }
    const state = moduleState(this);
    // 链接失败的模块没有求值，但仍要按 Node 语义把错误以 rejected promise 交回。
    if (moduleLevelStatus(state) === "errored" && state.phase === "unlinked") {
      return Promise.reject(moduleError(state));
    }
    if (state.evalPromise === undefined) {
      state.evalPromise = (async () => {
        await evaluateModuleGraph(this);
        return undefined;
      })();
    }
    return state.evalPromise;
  }

  hasAsyncGraph(): boolean {
    const state = moduleState(this);
    if (state.phase === "unlinked" || state.phase === "linking")
      throw moduleStatusError("be instantiated");
    const seen = new Set<Module>();
    const visit = (current: Module): boolean => {
      if (seen.has(current)) return false;
      seen.add(current);
      const currentState = moduleState(current);
      if (currentState.kind === "source" && currentState.tla) return true;
      return currentState.depModules.some((dependency) => visit(dependency));
    };
    return visit(this);
  }
}

function validateModuleLinker(
  linker: unknown,
): asserts linker is (specifier: string, referencingModule: Module, extra: unknown) => unknown {
  validateFunction(linker, "linker");
}

async function linkModuleDependencies(
  module: Module,
  linker: AnyFunction,
  inProgress: Set<Module>,
): Promise<void> {
  const state = moduleState(module);
  if (state.depsResolved) return;
  if (inProgress.has(module)) return;
  inProgress.add(module);
  state.status = "linking";
  try {
    const promised = state.requests.map((request) => {
      const result = linker(request.specifier, module, {
        attributes: request.attributes,
        assert: request.attributes,
      });
      return Promise.resolve(result).then((dependency) => {
        if (!(dependency instanceof Module)) throw notModuleError();
        const dependencyState = moduleState(dependency);
        if (dependencyState.context !== state.context) throw differentContextError();
        if (moduleLevelStatus(dependencyState) === "errored") {
          const failure = errorWithCode(
            Error,
            "ERR_VM_MODULE_LINK_FAILURE",
            `request for '${request.specifier}' resolved to an errored module`,
          ) as Error & { cause?: unknown };
          failure.cause = moduleError(dependencyState);
          throw failure;
        }
        return dependency;
      });
    });
    state.depModules = await Promise.all(promised);
    state.depsResolved = true;
    for (const dependency of state.depModules) {
      if (moduleState(dependency).phase === "unlinked" && !inProgress.has(dependency)) {
        await linkModuleDependencies(dependency, linker, inProgress);
      }
    }
  } finally {
    inProgress.delete(module);
    // 依赖已解析但还没实例化的模块保持 unlinked（Node 里 instantiate 之前 status 仍是
    // unlinked；linkRequests 路径尤其依赖这一点）。
    if (!state.depsResolved && state.phase !== "instantiated") state.status = "unlinked";
    else if (state.phase === "unlinked") state.status = "unlinked";
  }
}

class SourceTextModule extends Module {
  constructor(sourceText: unknown, options?: unknown) {
    validateString(sourceText, "sourceText");
    const opts =
      options === undefined ? {} : (validateObject(options, "options"), options as AnyRecord);
    const rawContext = opts.context;
    const context = rawContext === undefined ? undefined : resolveContext(rawContext);
    if (opts.identifier !== undefined) validateString(opts.identifier, "options.identifier");
    if (opts.initializeImportMeta !== undefined)
      validateFunction(opts.initializeImportMeta, "options.initializeImportMeta");
    if (opts.importModuleDynamically !== undefined) {
      validateFunction(opts.importModuleDynamically, "options.importModuleDynamically");
    }
    // 构造即解析：Node 在这里抛 SyntaxError（重复导出、非法语法）。
    let analysis: ReturnType<typeof analyzeModule>;
    try {
      analysis = analyzeModule(String(sourceText));
    } catch (error) {
      throw toSyntaxError(error, String(sourceText));
    }
    const state: ModuleState = {
      kind: "source",
      identifier: String(opts.identifier ?? defaultModuleIdentifier(context)),
      context,
      exposedContext: rawContext,
      status: "unlinked",
      phase: "unlinked",
      linkError: undefined,
      evalError: undefined,
      namespace: undefined,
      requests: analysis.requests,
      depModules: [],
      depsResolved: false,
      starRequests: analysis.starRequests,
      exportCells: new Map(),
      explicitExports: new Set(),
      importBindings: Object.create(null) as Record<string, () => unknown>,
      importRecords: analysis.importRecords,
      localExports: analysis.localExports,
      reexports: analysis.reexports,
      initializeImportMeta: opts.initializeImportMeta as AnyFunction | undefined,
      importModuleDynamically: opts.importModuleDynamically,
      tla: analysis.tla,
      meta: undefined,
      factory: undefined,
      sourceText: String(sourceText),
      ast: analysis.ast,
      syntheticNames: [],
      syntheticValues: new Map(),
      syntheticCallback: undefined,
      evalPromise: undefined,
    };
    onModuleConstructed(state, analysis.localExports, analysis.reexports);
    super(state);
    // 编译一次，语法/改写问题在构造期就暴露。
    state.factory = buildModuleFactory(state);
  }

  override async link(linker: unknown): Promise<void> {
    validateModuleLinker(linker);
    const state = moduleState(this);
    if (state.status === "linked" || state.phase === "instantiated" || state.depsResolved) {
      throw errorWithCode(Error, "ERR_VM_MODULE_ALREADY_LINKED", "Module has already been linked");
    }
    if (state.status !== "unlinked") throw moduleStatusError("be unlinked");
    try {
      await linkModuleDependencies(this, linker, new Set());
      instantiateModule(this);
    } catch (error) {
      setLinkError(state, error);
      throw error;
    }
  }

  linkRequests(modules: unknown): void {
    const state = moduleState(this);
    if (state.status !== "unlinked") throw moduleStatusError("be unlinked");
    if (!Array.isArray(modules)) throw invalidArgType("modules", "Array", modules);
    if (modules.length !== state.requests.length) {
      throw linkMismatchError(`Expected ${state.requests.length} modules, got ${modules.length}`);
    }
    const resolved: Module[] = [];
    for (const dependency of modules) {
      if (!(dependency instanceof Module)) throw notModuleError();
      if (moduleState(dependency).context !== state.context) throw differentContextError();
      resolved.push(dependency);
    }
    state.depModules = resolved;
    state.depsResolved = true;
  }

  instantiate(): void {
    const state = moduleState(this);
    if (state.phase !== "unlinked") throw moduleStatusError("be unlinked");
    if (!state.depsResolved && state.requests.length > 0) throw moduleStatusError("be linked");
    try {
      instantiateModule(this);
    } catch (error) {
      setLinkError(state, error);
      throw error;
    }
  }

  get dependencySpecifiers(): readonly string[] {
    return Object.freeze(moduleState(this).requests.map((request) => request.specifier));
  }

  get moduleRequests(): readonly ModuleRequest[] {
    return Object.freeze([...moduleState(this).requests]);
  }

  hasTopLevelAwait(): boolean {
    return moduleState(this).tla;
  }

  createCachedData(): Uint8Array {
    const status = this.status;
    if (status === "evaluating" || status === "evaluated" || status === "errored") {
      throw errorWithCode(
        Error,
        "ERR_VM_MODULE_CANNOT_CREATE_CACHED_DATA",
        "Cached data cannot be created for a module which has been evaluated",
      );
    }
    return new Uint8Array(0);
  }
}

class SyntheticModule extends Module {
  constructor(exportNames: unknown, evaluateCallback: unknown, options?: unknown) {
    if (!Array.isArray(exportNames))
      throw invalidArgType("exportNames", "Array of unique strings", exportNames);
    for (const name of exportNames) {
      if (typeof name !== "string")
        throw invalidArgType("exportNames", "Array of unique strings", exportNames);
    }
    const seen = new Set<string>();
    for (const name of exportNames as string[]) {
      if (seen.has(name)) {
        throw errorWithCode(
          TypeError,
          "ERR_INVALID_ARG_VALUE",
          `The argument 'exportNames.${name}' must be unique. Received '${name}'`,
        );
      }
      seen.add(name);
    }
    validateFunction(evaluateCallback, "evaluateCallback");
    const opts =
      options === undefined ? {} : (validateObject(options, "options"), options as AnyRecord);
    const rawContext = opts.context;
    const context = rawContext === undefined ? undefined : resolveContext(rawContext);
    if (opts.identifier !== undefined) validateString(opts.identifier, "options.identifier");
    const state: ModuleState = {
      kind: "synthetic",
      identifier: String(opts.identifier ?? defaultModuleIdentifier(context)),
      context,
      exposedContext: rawContext,
      status: "linked",
      phase: "instantiated",
      linkError: undefined,
      evalError: undefined,
      namespace: undefined,
      requests: [],
      depModules: [],
      depsResolved: true,
      starRequests: [],
      exportCells: new Map(),
      explicitExports: new Set(exportNames as string[]),
      importBindings: Object.create(null) as Record<string, () => unknown>,
      importRecords: [],
      localExports: [],
      reexports: [],
      initializeImportMeta: undefined,
      importModuleDynamically: undefined,
      tla: false,
      meta: undefined,
      factory: undefined,
      sourceText: "",
      ast: undefined,
      syntheticNames: [...(exportNames as string[])],
      syntheticValues: new Map(),
      syntheticCallback: evaluateCallback as AnyFunction,
      evalPromise: undefined,
    };
    super(state);
    // SyntheticModule 构造即实例化（Node 24）：命名空间立即可读。
    const namespace = createNamespace();
    state.namespace = namespace;
    for (const name of state.syntheticNames) {
      defineNamespaceGetter(namespace, name, () => state.syntheticValues.get(name));
    }
    sealNamespace(namespace);
  }

  override link(_linker?: unknown): void {
    // Node 24：SyntheticModule 没有依赖，link 是 no-op。
  }

  setExport(name: unknown, value: unknown): void {
    validateString(name, "name");
    const state = moduleState(this);
    if (state.phase === "unlinked" || state.phase === "linking")
      throw moduleStatusError("be linked");
    if (!state.syntheticNames.includes(name)) {
      throw errorWithCode(
        TypeError,
        "ERR_INVALID_ARG_VALUE",
        `Synthetic module does not export '${name}'`,
      );
    }
    state.syntheticValues.set(name, value);
  }
}

function setLinkError(state: ModuleState, error: unknown): void {
  state.linkError = error;
  state.status = "errored";
  state.phase = "errored";
}

function onModuleConstructed(
  state: ModuleState,
  localExports: Array<{ name: string; localName: string }>,
  reexports: Array<{ name: string; requestIndex: number; importName: string }>,
): void {
  for (const entry of localExports) state.explicitExports.add(entry.name);
  for (const entry of reexports) state.explicitExports.add(entry.name);
}

// vm 对象装配

const constants = Object.freeze({
  USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol.for("vm.USE_MAIN_CONTEXT_DEFAULT_LOADER"),
  DONT_CONTEXTIFY: Symbol.for("vm.DONT_CONTEXTIFY"),
});

function createRunInContext(): (code: unknown, context: unknown, options?: unknown) => unknown {
  return (code, context, options) => {
    const script = new Script(code, options);
    return script.runInContext(context, options);
  };
}

function createRunInNewContext(): (code: unknown, sandbox?: unknown, options?: unknown) => unknown {
  return (code, sandbox, options) => {
    const script = new Script(code, options);
    return script.runInNewContext(sandbox, options);
  };
}

function createRunInThisContext(): (code: unknown, options?: unknown) => unknown {
  return (code, options) => {
    const script = new Script(code, options);
    return script.runInThisContext(options);
  };
}

function measureMemory(): Promise<AnyRecord> {
  const memory = (
    performance as unknown as { memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number } }
  ).memory;
  const used = memory?.usedJSHeapSize ?? 0;
  const limit = memory?.jsHeapSizeLimit ?? 0;
  return Promise.resolve({
    total: { jsMemoryEstimate: used, jsMemoryRange: [0, limit] },
  });
}

export function createVmShim(): Record<string, unknown> {
  return {
    Script,
    createContext: (sandbox?: unknown, options?: unknown): AnyRecord => {
      const opts =
        options === undefined
          ? undefined
          : (validateObject(options, "options"), options as AnyRecord);
      // Node 的 createContext 就地 contextify 并返回同一对象（PTC 把返回值直接当 globals 用）。
      return createContextObject((sandbox ?? {}) as AnyRecord, opts?.importModuleDynamically)
        .sandbox;
    },
    createScript: (code: unknown, options?: unknown): Script => new Script(code, options),
    isContext,
    runInContext: createRunInContext(),
    runInNewContext: createRunInNewContext(),
    runInThisContext: createRunInThisContext(),
    compileFunction: (code: unknown, params?: unknown, options?: unknown): AnyFunction =>
      compileFunctionShim(code, params, options),
    measureMemory,
    constants,
    Module,
    SourceTextModule,
    SyntheticModule,
  };
}
