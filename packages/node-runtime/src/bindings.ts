/**
 * `internalBinding()` 的 JS 假面：能纯 JS 实现的直接实现，需要宿主能力的
 * （fs/net/process）接 capd 或注入的 host。宁可明确抛错，也不返回"看起来能用"的空对象，
 * 否则故障会在很远的地方才暴露。
 */
import { createFsBinding, createFsDirBinding } from "./fs-binding.ts";
import type { AsyncFsHost } from "./fs-capd.ts";
import type { FsHost } from "./fs-host.ts";
import { NODE_CLI_OPTIONS } from "./cli-options.generated.ts";
import { createHttpParserBinding } from "./http-parser.ts";
import { createCaresGetAddrInfo } from "./net/cares-wrap.ts";
import { EAI, POSIX_ERRNO, UV, uvErrorMap, uvErrname } from "./errno.ts";
import {
  asciiDecode,
  base64FromBytes,
  hexFromBytes,
  latin1Decode,
  utf16leDecode,
} from "./bytes.ts";
import { getActiveNetworkRouter } from "./net/router.ts";
import type { NetworkRouter } from "./net/router.ts";
import { createTcpWrap } from "./net/tcp-wrap.ts";

/**
 * 宿主原生定时器（在 `createNodeRuntime` 安装全局 timer 假面之前捕获）。
 *
 * Node 的 timer 调度器（`fireTimers` / `scheduleTimer`）本身只是"下一拍的宿主定时器"，
 * 不是用户句柄；它若走全局假面会被算进 activity，导致 unref 的 Node timer 也能把进程
 * 永远吊住（pnpm install 完成后不退出）。用户 timer 的存活由 `toggleTimerRef` 计数。
 */
const hostSetTimeout: typeof globalThis.setTimeout = globalThis.setTimeout.bind(globalThis);
const hostClearTimeout: typeof globalThis.clearTimeout = globalThis.clearTimeout.bind(globalThis);

export interface BindingRegistry {
  (name: string): unknown;
  has(name: string): boolean;
}

export interface BindingHost {
  require(id: string): unknown;
  /** 运行平台（决定 fs 常量的取值：Windows 的 O_CREAT 与 Linux 不同）。 */
  readonly platform?: string;
  /** 内建模块 id 列表（`internal/bootstrap/realm` 需要）。 */
  readonly builtinIds?: readonly string[];
  /** `internal/bootstrap/realm` 按 id 编译内建模块（source 由 bundle 提供）。 */
  readonly compileBuiltin?: (id: string) => ((...args: unknown[]) => void) | undefined;
  /** 宿主文件系统；不传时 `internalBinding('fs')` 明确报"未实现"。 */
  readonly fs?: FsHost;
  /** 真异步 fs 宿主（`fs.promises` 走它）；不传时退回"microtask 包同步"。 */
  readonly asyncFs?: AsyncFsHost;
  /**
   * 直接注入的网络路由（可选）。不传时绑定层在**每次**用到 `net`/`dns` 时读取全局
   * 注册表 `getActiveNetworkRouter()` —— 运行时常在 capd dataPort/wisp 配置之前就建好，
   * 所以路由是后装（installNetworkRouter）而不是构造参数。
   */
  readonly network?: NetworkRouter;
  /** 活动句柄计数（事件循环存活语义）：TCP 句柄/监听器会在这里 ref/unref。 */
  readonly activity?: import("./activity.ts").ActivityTracker;
  /** 线程身份（`internalBinding('worker')` 的 threadId/isMainThread；主运行时缺省 0/true）。 */
  readonly worker?: { readonly threadId: number; readonly isMainThread: boolean };
}

const FS_CONSTANTS_LINUX = {
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,
  O_RDONLY: 0,
  O_WRONLY: 1,
  O_RDWR: 2,
  O_CREAT: 64,
  O_EXCL: 128,
  O_NOCTTY: 256,
  O_TRUNC: 512,
  O_APPEND: 1024,
  O_DIRECTORY: 65536,
  O_NOFOLLOW: 131072,
  // 注意：**没有 O_SYMLINK**。真 Linux 的 `fs.constants.O_SYMLINK` 是 undefined（只有 macOS 有），
  // 而 `lib/fs.js` 用 `constants.O_SYMLINK !== undefined` 决定是否暴露 `fs.lchmod`；写成 0
  // 会让 `fs.lchmod` 在 Linux 上凭空出现，上游用例随即去建符号链接并撞 EPERM。
  O_SYNC: 1052672,
  O_DSYNC: 4096,
  O_NONBLOCK: 2048,
  S_IFMT: 61440,
  S_IFREG: 32768,
  S_IFDIR: 16384,
  S_IFCHR: 8192,
  S_IFBLK: 24576,
  S_IFIFO: 4096,
  S_IFLNK: 40960,
  S_IFSOCK: 49152,
  COPYFILE_EXCL: 1,
  COPYFILE_FICLONE: 2,
  COPYFILE_FICLONE_FORCE: 4,
  UV_FS_SYMLINK_DIR: 1,
  UV_FS_SYMLINK_JUNCTION: 2,
  UV_DIRENT_FILE: 1,
  UV_DIRENT_DIR: 2,
  UV_DIRENT_LINK: 3,
  UV_DIRENT_FIFO: 4,
  UV_DIRENT_SOCKET: 5,
  UV_DIRENT_CHAR: 6,
  UV_DIRENT_BLOCK: 7,
};

const FS_CONSTANTS_WIN32 = {
  ...FS_CONSTANTS_LINUX,
  O_CREAT: 256,
  O_EXCL: 1024,
  O_TRUNC: 512,
  O_APPEND: 8,
  O_SYNC: 4096,
  O_DSYNC: 4096,
  O_NOCTTY: 0,
  O_DIRECTORY: 0,
  O_NOFOLLOW: 0,
  O_NONBLOCK: 0,
};

/** `internal/bootstrap/realm` 交给加载器回收的入口（它不用 `module.exports`）。 */
export const internalLoaders: { requireBuiltin?: (id: string) => unknown } = {};

/**
 * `uv` binding 的常量面：Node 24 的 libuv 错误码（**不是 POSIX 的 -98/-111**，见
 * `net/errno.ts` 的注释）。net.js 在加载期就解构 `UV_EADDRINUSE` 等做比较，`tls`/
 * `child_process` 也各自解构一批；缺了会静默变成 undefined，把失败路径变成"猜"。
 */
const UV_BINDING_CONSTANTS: Readonly<Record<string, number>> = (() => {
  const out: Record<string, number> = {};
  for (const [name, value] of Object.entries(UV)) out[`UV_${name}`] = value;
  for (const [name, value] of Object.entries(EAI)) out[`UV_EAI_${name}`] = value;
  return out;
})();

const ALL_PROPERTIES = 0;
const ONLY_WRITABLE = 1;
const ONLY_ENUMERABLE = 2;
const ONLY_CONFIGURABLE = 4;
const ONLY_ENUM_WRITABLE = 3;
const SKIP_STRINGS = 8;
const SKIP_SYMBOLS = 16;

const tag = (value: unknown): string => Object.prototype.toString.call(value);

function isIndexKey(key: string): boolean {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 0xffff_ffff && String(index) === key;
}

// `util.getCallSites` 与 `errors.getErrorSourcePositions` 共用 Error.stack 解析。
//
// 宿主 V8 只把结构化栈数据（CallSite 对象数组）交给 C++ binding；纯 JS 侧拿不到，
// 只能解析 `error.stack` 文本。格式固定为 `    at [async|new] name (script:line:column)`，
// 无函数名时省略括号。这里的近似只用于"指路"（调用点/断言表达式），不参与控制流。
// 已知差异：scriptId 是 V8 内部 id，这里按 scriptName 自增近似；函数名带接收者前缀时
// （如 `Object.eval`）无法还原成 V8 的 `''`，见 getCallSites 的注释。

interface StackFrameInfo {
  readonly functionName: string;
  readonly scriptName: string;
  readonly lineNumber: number;
  readonly columnNumber: number;
}

const STACK_FRAME_LINE =
  /^at\s+(?:(?<name>.+?)\s+\()?(?<script>.+?):(?<line>\d+):(?<column>\d+)\)?$/u;

function parseStackFrames(stack: string): StackFrameInfo[] {
  const frames: StackFrameInfo[] = [];
  for (const rawLine of stack.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("at ")) continue;
    const match = STACK_FRAME_LINE.exec(line);
    if (match?.groups === undefined) continue;
    const functionName = (match.groups.name ?? "").replace(/^(?:async|new)\s+/u, "");
    // `at async file:///…:1:2`（顶层 await 帧）没有函数名，`async` 会被吃进 script 组。
    const scriptName = match.groups.script.replace(/^async\s+/u, "");
    const lineNumber = Number(match.groups.line);
    const columnNumber = Number(match.groups.column);
    if (!Number.isFinite(lineNumber) || !Number.isFinite(columnNumber)) continue;
    frames.push({ functionName, scriptName, lineNumber, columnNumber });
  }
  return frames;
}

/** `Error` 上 V8 专有 API 的最小类型（tsconfig 无 `@types/node`，DOM lib 没声明它们）。 */
interface ErrorStackTraceApi {
  captureStackTrace?(target: object, constructorOpt?: (...args: never[]) => unknown): void;
  stackTraceLimit?: number;
}
const errorStackTraceApi = Error as unknown as ErrorStackTraceApi;

/** 取对象上的 `stack` 文本；用户改过 getter / 非对象一律当"没有"。 */
function stackTextOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    const stack = (value as { stack?: unknown }).stack;
    return typeof stack === "string" ? stack : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `internalBinding('string_decoder').encodings` 的真实内容：**下标 = C++ `enum encoding`**
 * （src/node.h: ASCII=0、UTF8=1、BASE64=2、UCS2=3、BINARY/LATIN1=4、HEX=5、BUFFER=6、
 * BASE64URL=7）。`internal/util` 用它建 `encodingsMap`（名字 → 整数）并交给
 * `lib/buffer.js` 的 `indexOfString/indexOfBuffer`，以及 crypto 的编码参数。
 * 顺序必须与 C++ enum 一致：整数会传出去（`encodingsMap.utf16le` 必须是 3），不能自造。
 */
const STRING_DECODER_ENCODINGS: readonly string[] = [
  "ascii",
  "utf8",
  "base64",
  "utf16le",
  "latin1",
  "hex",
  "buffer",
  "base64url",
];

const SIGNALS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGCHLD: 17,
  SIGCONT: 18,
  SIGSTOP: 19,
  SIGTSTP: 20,
  SIGTTIN: 21,
  SIGTTOU: 22,
  SIGURG: 23,
  SIGXCPU: 24,
  SIGXFSZ: 25,
  SIGVTALRM: 26,
  SIGPROF: 27,
  SIGWINCH: 28,
  SIGIO: 29,
  SIGPWR: 30,
  SIGSYS: 31,
};
/**
 * `internalBinding('types')` 的判断族。Node 24 的 `types` 与 `util` 两个 binding 有重叠：
 * `internal/util/types` 直接展开 `types`，`internal/util` 的其它调用方则从 `util` 取，
 * 所以两边共用同一套实现（util 少几个派生判断，多余的键对 Node 侧无害）。
 *
 * 实现方式是 `Object.prototype.toString` 的 tag：宿主 V8 的 tag 恰好能区分
 * GeneratorFunction / AsyncFunction / Map Iterator / Set Iterator 这些没有 JS API 的类型。
 * 已知偏差：跨 realm/代理拿内部槽的 C++ 判断在 JS 里只能退化成 tag 判断（例如伪造
 * `Symbol.toStringTag = 'Map Iterator'` 的对象会被误判）；这些判断只服务 inspect 与
 * 用户代码的类型探测，不参与运行时的关键路径。
 */
function createTypePredicates(): Record<string, (value: unknown) => boolean> {
  const isTag = (value: unknown, name: string): boolean => tag(value) === `[object ${name}]`;
  const isAnyTag = (value: unknown, ...names: readonly string[]): boolean =>
    names.some((name) => isTag(value, name));
  return {
    isAnyArrayBuffer: (value) =>
      value instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer),
    isArrayBuffer: (value) => value instanceof ArrayBuffer,
    isSharedArrayBuffer: (value) =>
      typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer,
    isArrayBufferView: (value) => ArrayBuffer.isView(value),
    isDate: (value) => isTag(value, "Date"),
    isMap: (value) => isTag(value, "Map"),
    isSet: (value) => isTag(value, "Set"),
    isWeakMap: (value) => isTag(value, "WeakMap"),
    isWeakSet: (value) => isTag(value, "WeakSet"),
    isRegExp: (value) => isTag(value, "RegExp"),
    isPromise: (value) => isTag(value, "Promise"),
    isTypedArray: (value) => ArrayBuffer.isView(value) && !(value instanceof DataView),
    isUint8Array: (value) => value instanceof Uint8Array,
    isDataView: (value) => value instanceof DataView,
    isNativeError: (value) => value instanceof Error || isTag(value, "Error"),
    isProxy: () => false,
    isExternal: () => false,
    isModuleNamespaceObject: (value) => isTag(value, "Module"),
    isArgumentsObject: (value) => isTag(value, "Arguments"),
    isBoxedPrimitive: (value) =>
      [
        "[object Number]",
        "[object String]",
        "[object Boolean]",
        "[object Symbol]",
        "[object BigInt]",
      ].includes(tag(value)),
    // 生成器函数有两类：普通与 async；对象同理。两个判断在 Node 里对 async generator 都返回 true。
    isGeneratorFunction: (value) => isAnyTag(value, "GeneratorFunction", "AsyncGeneratorFunction"),
    isAsyncFunction: (value) => isAnyTag(value, "AsyncFunction", "AsyncGeneratorFunction"),
    isGeneratorObject: (value) => isAnyTag(value, "Generator", "AsyncGenerator"),
    isMapIterator: (value) => isTag(value, "Map Iterator"),
    isSetIterator: (value) => isTag(value, "Set Iterator"),
    isNumberObject: (value) => isTag(value, "Number"),
    isStringObject: (value) => isTag(value, "String"),
    isBooleanObject: (value) => isTag(value, "Boolean"),
    isBigIntObject: (value) => isTag(value, "BigInt"),
    isSymbolObject: (value) => isTag(value, "Symbol"),
  };
}

/** Map/Set 的三种迭代器在 V8 里 tag 相同（`[object Map Iterator]` / `[object Set Iterator]`）。 */
function isMapOrSetIterator(value: unknown): boolean {
  const valueTag = tag(value);
  return valueTag === "[object Map Iterator]" || valueTag === "[object Set Iterator]";
}

function utilBinding(requireInternal: (id: string) => unknown): Record<string, unknown> {
  // `internal/errors` 会解构 `privateSymbols.arrow_message_private_symbol` 之类的键。
  // 我们不需要和 C++ 共享这些符号，只要**同名同值稳定**即可，所以按需生成并缓存。
  const symbols = new Map<string, symbol>();
  const privateSymbols = new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key !== "string") return undefined;
        let symbol = symbols.get(key);
        if (symbol === undefined) {
          symbol = Symbol(key);
          symbols.set(key, symbol);
        }
        return symbol;
      },
    },
  ) as Record<string, symbol>;

  // V8 内部 script id 拿不到；同 scriptName 给同一个自增 id，形状与 Node 一致（字符串）。
  const scriptIds = new Map<string, string>();
  let nextScriptId = 1;
  const scriptIdOf = (scriptName: string): string => {
    let id = scriptIds.get(scriptName);
    if (id === undefined) {
      id = String(nextScriptId++);
      scriptIds.set(scriptName, id);
    }
    return id;
  };

  /**
   * `util.getCallSites(frameCount)` 的 binding（Node 24 用 V8 的结构化栈，这里解析 stack 文本）。
   *
   * 跳过本函数自身这一帧后，第一帧是 `lib/util.js` 的 `getCallSites` 包装帧；Node 的 C++
   * 不计入它，所以这里也跳过，保证第一帧就是用户调用点。
   * 已知偏差：scriptId 是自增近似；顶层/匿名帧在 V8 文本里显示成 `Object.eval` 这类
   * 带接收者的名字，还原不成 Node 的 `''`（行号/列号/文件名是准的）。
   */
  const getCallSites = (frameCount?: unknown): Record<string, unknown>[] => {
    const count =
      typeof frameCount === "number" && Number.isFinite(frameCount)
        ? Math.max(1, Math.min(200, Math.trunc(frameCount)))
        : 10;
    const holder: { stack?: string } = {};
    if (typeof errorStackTraceApi.captureStackTrace === "function") {
      const previousLimit = errorStackTraceApi.stackTraceLimit;
      errorStackTraceApi.stackTraceLimit = count + 8;
      try {
        errorStackTraceApi.captureStackTrace(holder, getCallSites);
      } finally {
        errorStackTraceApi.stackTraceLimit = previousLimit;
      }
    }
    const frames = parseStackFrames(stackTextOf(holder) ?? "").filter(
      // 包装帧在 V8 文本里是 `Object.getCallSites`（方法调用会带接收者前缀）。
      (frame) =>
        !(frame.scriptName === "node:util" && /(?:^|\.)getCallSites$/u.test(frame.functionName)),
    );
    return frames.slice(0, count).map((frame) =>
      Object.assign(Object.create(null) as Record<string, unknown>, {
        functionName: frame.functionName,
        scriptId: scriptIdOf(frame.scriptName),
        scriptName: frame.scriptName,
        lineNumber: frame.lineNumber,
        columnNumber: frame.columnNumber,
        column: frame.columnNumber,
      }),
    );
  };

  return {
    privateSymbols,
    // Node 的 util binding 也直接带这些判断（internal/errors、internal/assert 之外的代码会用）。
    ...createTypePredicates(),
    getCallSites,
    constants: {
      kExiting: 0,
      kExitCode: 1,
      kHasExitCode: 2,
      kArrowMessagePrivateSymbolIndex: 0,
      kDecoratedPrivateSymbolIndex: 1,
      ALL_PROPERTIES,
      ONLY_WRITABLE,
      ONLY_ENUMERABLE,
      ONLY_CONFIGURABLE,
      ONLY_ENUM_WRITABLE,
      SKIP_STRINGS,
      SKIP_SYMBOLS,
      kPending: 0,
      kFulfilled: 1,
      kRejected: 2,
    },
    propertyFilter: {
      ALL_PROPERTIES,
      ONLY_WRITABLE,
      ONLY_ENUMERABLE,
      ONLY_CONFIGURABLE,
      ONLY_WRITABLE_AND_ENUMERABLE: ONLY_ENUM_WRITABLE,
      SKIP_STRINGS,
      SKIP_SYMBOLS,
    },
    /**
     * `util.inspect` 的键枚举：数组/类型化数组用它拿"非下标"的自有属性名。
     *
     * 必须**同时返回 symbol 键**：Node 的 C++ 版如此，`util.inspect(Object.assign([1],
     * {[Symbol('s')]: 2}))` 才会打印那个属性。filter 语义与 `node::FilterProperty` 对齐：
     * ONLY_WRITABLE 对访问器也算"可写"（C++ 的 PropertyDescriptor 判断如此：
     * `getOwnNonIndexProperties({get x(){}} , ONLY_WRITABLE)` 返回 `x`）。
     */
    getOwnNonIndexProperties: (value: object, filter = 0): (string | symbol)[] => {
      const target = value ?? {};
      const matches = (key: string | symbol): boolean => {
        const descriptor = Object.getOwnPropertyDescriptor(target, key);
        if (descriptor === undefined) return false;
        if ((filter & ONLY_ENUMERABLE) !== 0 && descriptor.enumerable !== true) return false;
        if (
          (filter & ONLY_WRITABLE) !== 0 &&
          descriptor.writable !== true &&
          descriptor.get === undefined &&
          descriptor.set === undefined
        ) {
          return false;
        }
        if ((filter & ONLY_CONFIGURABLE) !== 0 && descriptor.configurable !== true) return false;
        return true;
      };
      const keys: (string | symbol)[] = [];
      if ((filter & SKIP_STRINGS) === 0) {
        for (const key of Object.getOwnPropertyNames(target)) {
          if (!isIndexKey(key) && matches(key)) keys.push(key);
        }
      }
      if ((filter & SKIP_SYMBOLS) === 0) {
        for (const key of Object.getOwnPropertySymbols(target)) {
          if (matches(key)) keys.push(key);
        }
      }
      return keys;
    },
    markPromiseAsHandled: (promise: unknown): void => {
      // 宿主 V8 的 "mark as handled" 私有槽没有 JS API；挂一个空 catch 等价于"消费掉拒绝"，
      // 但仍会创建一个微任务（Node 的 C++ 不会）。仅在用户显式 util.markAsHandled 时触发。
      const candidate = promise as
        { catch?: (onRejected: () => void) => unknown } | null | undefined;
      if (candidate !== null && candidate !== undefined && typeof candidate.catch === "function") {
        candidate.catch(() => {});
      }
    },
    constructSharedArrayBuffer: (size: number): SharedArrayBuffer => new SharedArrayBuffer(size),
    getConstructorName: (value: unknown): string =>
      (value as { constructor?: { name?: string } } | null | undefined)?.constructor?.name ??
      "Object",
    getExternalValue: (): bigint => 0n,
    // 宿主引擎拿不到 Promise 内部槽：util.inspect 会退化，这是明确记录的偏差。
    getPromiseDetails: (): [number, undefined] => [0, undefined],
    getProxyDetails: (): undefined => undefined,
    /**
     * `util.inspect` 预览 Map/Set/迭代器内容：Map 给扁平 `[k,v,…]`，Set 给值数组，迭代器给
     * `[entries, isKeyValue]`。宿主 V8 不暴露迭代器游标，纯 JS 只能消费迭代器，所以
     * `util.inspect(iterator)` 之后迭代器已耗尽；entries/values 只能靠"元素是否二元数组"启发。
     */
    previewEntries: (value: unknown, isIterator = false): unknown => {
      if (value instanceof Map) return [...value.entries()].flat();
      if (value instanceof Set) return [...value];
      if (isIterator && isMapOrSetIterator(value)) {
        const items: unknown[] = [];
        let step = (value as { next(): { done?: boolean; value?: unknown } }).next();
        while (step.done !== true) {
          items.push(step.value);
          step = (value as { next(): { done?: boolean; value?: unknown } }).next();
        }
        const isKeyValue = items.length > 0 && Array.isArray(items[0]) && items[0].length === 2;
        return [isKeyValue ? items.flat() : items, isKeyValue] as [unknown[], boolean];
      }
      return [];
    },
    createPrivateSymbol: (name?: string): symbol => Symbol(name),
    getHiddenValue: (): undefined => undefined,
    setHiddenValue: (): boolean => true,
    guessHandleType: (): string => "FILE",
    WeakReference: class WeakReference<T extends object> {
      private readonly reference: WeakRef<T>;
      constructor(value: T) {
        this.reference = new WeakRef(value);
      }
      get(): T | undefined {
        return this.reference.deref();
      }
      incRef(): void {}
      decRef(): void {}
    },
    setPromiseHooks: (): void => {},
    isInsideNodeModules: (): boolean => false,
    /**
     * Node 的 C++ `defineLazyProperties`：在**第一次访问**时才 require 内建模块 `id`，
     * 取它的 `keys` 导出值。
     *
     * 典型使用者：`lib/fs.js` → `internal/fs/dir`（`fs.Dir`/`fs.opendir`/`fs.opendirSync`）、
     * `lib/util.js` → `parseArgs`/`TextDecoder`/`MIMEType`、`lib/buffer.js` → `Blob`/`File`。
     * 早先的实现想从 getter 的 `this.__require` 取加载器，但 `this` 是 target 对象（模块导出），
     * 从不带这个字段 —— 结果这些属性静默变成 undefined，`fs.opendirSync is not a function`。
     * 现在由 BindingHost.require（createNodeRuntime 里就是内建模块加载器）显式提供。
     */
    defineLazyProperties: (
      target: object,
      id: string,
      keys: readonly string[],
      enumerable = true,
    ): object => {
      for (const key of keys) {
        let loaded = false;
        let value: unknown;
        const load = (): unknown => {
          if (!loaded) {
            const moduleExports = requireInternal(id) as Record<string, unknown> | undefined;
            value = moduleExports?.[key];
            loaded = true;
          }
          return value;
        };
        Object.defineProperty(target, key, {
          get() {
            return load();
          },
          set(next: unknown) {
            value = next;
            loaded = true;
          },
          configurable: true,
          enumerable,
        });
      }
      return target;
    },
    parseEnv: (content: string): Record<string, string> => {
      // `.env` 的最小解析：KEY=VALUE、单/双引号、`#` 注释、`export ` 前缀、双引号内的转义。
      const result: Record<string, string> = {};
      for (const rawLine of String(content).split(/\r?\n/gu)) {
        const line = rawLine.trim();
        if (line === "" || line.startsWith("#")) continue;
        const equals = line.indexOf("=");
        if (equals === -1) {
          result[line] = "";
          continue;
        }
        const key = line
          .slice(0, equals)
          .trim()
          .replace(/^export\s+/u, "");
        let value = line.slice(equals + 1).trim();
        if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
          value = value
            .slice(1, -1)
            .replace(/\\n/gu, "\n")
            .replace(/\\r/gu, "\r")
            .replace(/\\t/gu, "\t")
            .replace(/\\"/gu, '"');
        } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
          value = value.slice(1, -1);
        }
        result[key] = value;
      }
      return result;
    },
    sleep: (): void => {},
    testEnabled: () => false,
    noDeprecation: false,
    shouldAbortOnUncaughtException: () => false,
    toUSVString: (value: string): string =>
      typeof (value as { toWellFormed?: unknown }).toWellFormed === "function"
        ? (value as unknown as { toWellFormed(): string }).toWellFormed()
        : value,
  };
}

function typesBinding(): Record<string, (value: unknown) => boolean> {
  // `internal/util/types` 是 `{ ...internalBinding('types'), 派生判断 }`：这里的键名与
  // Node 24 的 types binding 对齐（见 createTypePredicates 的注释）。
  return createTypePredicates();
}

/** 未知 binding：明确失败，不返回沉默的桩。 */
function missingBinding(name: string): never {
  throw Object.assign(new Error(`[node-runtime] internalBinding('${name}') is not implemented`), {
    code: "ERR_BINDING_NOT_IMPLEMENTED",
  });
}

// net/tls/dns 的真实操作共用同一套"缺什么/下一步"措辞，集中放在一处。
const NET_SOCKET_MISSING = "no outbound socket in the browser Worker (network stack not installed)";
const NET_LISTEN_MISSING =
  "cannot listen on a port in the browser Worker (network stack not installed)";
const NET_UDP_MISSING =
  "no outbound UDP socket in the browser Worker (network stack not installed)";
const NET_NEXT = "install a host network transport and retry";
// TCP/DNS 有真实的传输实现，只是需要宿主注入路由：措辞要和"还没实现"区分开。
const TCP_SOCKET_MISSING =
  "no native socket in the browser Worker and no host network router installed";
const TCP_LISTEN_MISSING =
  "cannot listen in the browser Worker and no host guest TCP bridge installed";
const TCP_NEXT = "call installNetworkRouter(createNetworkRouter({ guest, external })) on the host";
const TLS_MISSING = "the browser Worker has no OpenSSL or native TLS support";
const TLS_NEXT = "install a host TLS backend and retry";
const DNS_MISSING = "no c-ares resolver in the browser Worker and no host network router installed";
const DNS_NEXT = "call installNetworkRouter() on the host to provide guest/external transports";

/**
 * "这个能力在当前平台上真的没有"时抛的错误：统一 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`，
 * 便于上层识别成平台限制。必须抛而不是返回桩，否则故障会以难懂的 TypeError 出现在很远的地方。
 */
function featureUnavailable(what: string, missing: string, next: string): never {
  throw featureUnavailableError(what, missing, next);
}

/** `featureUnavailable` 的"造错误但不抛"版本（tcp_wrap 的构造回调需要返回 Error）。 */
function featureUnavailableError(what: string, missing: string, next: string): Error {
  return Object.assign(new Error(`${what}: ${missing}; next step: ${next}`), {
    code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  });
}

/**
 * IPv6 字面量 → 16 字节（`cares_wrap.convertIpv6StringToBuffer` 的语义）。
 *
 * 这是纯文本运算，不是网络能力，所以在 JS 里真实现；否则 `net`（IPv6 link-local
 * 判断）和 `tls`（证书 IP SAN 匹配）会在很远的地方拿到 TypeError。
 * 解析失败返回 null，由调用方按 Node 语义决定是抛还是忽略。
 */
function ipv6ToBytes(input: string): Uint8Array | null {
  const zone = input.indexOf("%");
  let text = zone >= 0 ? input.slice(0, zone) : input;
  // 末尾内嵌 IPv4（`::ffff:1.2.3.4`）：先折成两组十六进制，后面只处理 `::` 压缩。
  if (text.includes(".")) {
    const lastColon = text.lastIndexOf(":");
    if (lastColon < 0) return null;
    const octets = text.slice(lastColon + 1).split(".");
    if (octets.length !== 4) return null;
    const values = octets.map((part) => (/^\d{1,3}$/u.test(part) ? Number(part) : Number.NaN));
    if (values.some((value) => !(value >= 0 && value <= 255))) return null;
    const high = ((values[0] << 8) | values[1]).toString(16);
    const low = ((values[2] << 8) | values[3]).toString(16);
    text = `${text.slice(0, lastColon)}:${high}:${low}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part.length === 0) return [];
    const groups: number[] = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/u.test(group)) return null;
      groups.push(Number.parseInt(group, 16));
    }
    return groups;
  };
  const head = parseGroups(halves[0]);
  const tail = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (head === null || tail === null) return null;
  const zeroGroups = 8 - head.length - tail.length;
  if (halves.length === 2 ? zeroGroups < 1 : zeroGroups !== 0) return null;
  const bytes = new Uint8Array(16);
  const write = (groups: readonly number[], offset: number): void => {
    groups.forEach((group, index) => {
      bytes[offset + index * 2] = group >> 8;
      bytes[offset + index * 2 + 1] = group & 0xff;
    });
  };
  write(head, 0);
  write(tail, (head.length + zeroGroups) * 2);
  return bytes;
}

/**
 * `cares_wrap.canonicalizeIP` 的语义：IPv6 做规范化（小写、按 RFC 5952 压缩最长的
 * 零段、IPv4-mapped 保留点分），非 IPv6（含 IPv4/域名）原样返回。
 * `tls.checkServerIdentity` 用它做 IP SAN 比对，必须是稳定可比较的形式。
 */
function canonicalizeIP(ip: string): string {
  if (typeof ip !== "string") return ip;
  const bytes = ipv6ToBytes(ip);
  if (bytes === null) return ip;
  // ares_inet_ntop 对 ::ffff:0:0/96 输出点分形式，保持一致。
  if (
    bytes.subarray(0, 10).every((byte) => byte === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff
  ) {
    return `::ffff:${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  }
  const groups: number[] = [];
  for (let index = 0; index < 16; index += 2) groups.push((bytes[index] << 8) | bytes[index + 1]);
  let bestStart = -1;
  let bestLength = 0;
  for (let index = 0; index < groups.length; index++) {
    if (groups[index] !== 0) continue;
    let end = index;
    while (end < groups.length && groups[end] === 0) end++;
    if (end - index > bestLength) {
      bestStart = index;
      bestLength = end - index;
    }
    index = end;
  }
  const hex = (value: number): string => value.toString(16);
  if (bestLength < 2) return groups.map(hex).join(":");
  const before = groups.slice(0, bestStart).map(hex).join(":");
  const after = groups
    .slice(bestStart + bestLength)
    .map(hex)
    .join(":");
  return `${before}::${after}`;
}

/** 句柄的公共方法面（Node 24 的 HandleWrap；传输能力缺失时构造就抛，保留形状给加载期用）。 */
const HANDLE_WRAP_METHODS = [
  "close",
  "ref",
  "unref",
  "hasRef",
  "getAsyncId",
  "asyncReset",
  "getProviderType",
] as const;
/** StreamBase（TCP/Pipe/JSStream 共有）的方法面。 */
const STREAM_BASE_METHODS = [
  "setBlocking",
  "hasPendingRead",
  "readStart",
  "readStop",
  "shutdown",
  "useUserBuffer",
  "writev",
  "writeBuffer",
  "writeAsciiString",
  "writeUtf8String",
  "writeUcs2String",
  "writeLatin1String",
] as const;
/** `pipe_wrap.Pipe` 额外的方法（PipeWrap）。 */
const PIPE_METHODS = [
  "open",
  "bind",
  "listen",
  "connect",
  "setPendingInstances",
  "fchmod",
] as const;
/** `udp_wrap.UDP` 的方法（没有 StreamBase，只有自己的那套）。 */
const UDP_METHODS = [
  "recvStart",
  "recvStop",
  "open",
  "bind",
  "bind6",
  "connect",
  "connect6",
  "disconnect",
  "send",
  "send6",
  "getsockname",
  "getpeername",
  "addMembership",
  "dropMembership",
  "addSourceSpecificMembership",
  "dropSourceSpecificMembership",
  "setMulticastInterface",
  "setMulticastTTL",
  "setMulticastLoopback",
  "setBroadcast",
  "setTTL",
  "bufferSize",
  "getSendQueueSize",
  "getSendQueueCount",
] as const;
/** `js_stream.JSStream` 的方法（TLS 包 JS 流时用）。 */
const JS_STREAM_METHODS = [
  "finishWrite",
  "finishShutdown",
  "readBuffer",
  "emitEOF",
  "readStart",
  "readStop",
  "shutdown",
  "useUserBuffer",
  "writev",
  "writeBuffer",
  "writeAsciiString",
  "writeUtf8String",
  "writeUcs2String",
  "writeLatin1String",
] as const;

interface TransportHandleDescription {
  readonly what: string;
  readonly missing: string;
}

type TransportHandleCtor = new (mode?: unknown) => Record<string, unknown>;

/**
 * 造一个"传输句柄"类（TCP/Pipe/UDP/JSStream）。
 *
 * 为什么**构造即抛**：创建句柄本身就是真实 I/O 能力（socket/pipe/udp/stream），而
 * `net.connect()` 在 `new TCP()` 之后才去 dns 解析、把错误丢进 nextTick —— 那里抛
 * 就是未捕获异常（Worker 直接崩）。在这里同步抛，调用方拿到的是干净的可读错误。
 *
 * 原型仍按 Node 24 真实方法面补齐：`internal/tls/wrap` 在加载期会往
 * `tls_wrap.TLSWrap.prototype` 上赋值、`net` 会做 `instanceof TCP/Pipe` 判断，
 * 形状缺失会变成新的怪错误。
 */
function transportHandleClass(
  name: string,
  describe: (mode: unknown) => TransportHandleDescription,
  methods: readonly string[],
  next = NET_NEXT,
): TransportHandleCtor {
  const Handle = class {
    reading = false;
    onread: unknown = null;
    onconnection: unknown = null;
    bytesRead = 0;
    bytesWritten = 0;
    writeQueueSize = 0;
    get fd(): number {
      return -1;
    }
    get isStreamBase(): boolean {
      return true;
    }
    get _externalStream(): null {
      return null;
    }
    constructor(mode?: unknown) {
      const { what, missing } = describe(mode);
      featureUnavailable(what, missing, next);
    }
  };
  Object.defineProperty(Handle, "name", { value: name, configurable: true });
  for (const method of methods) {
    Object.defineProperty(Handle.prototype, method, {
      // 句柄构造不出来，这些方法理论上到不了；真被调到就再抛一次同样的错误，
      // 不返回 0/undefined 假装成功。
      value: () => {
        const { what, missing } = describe(undefined);
        featureUnavailable(what, missing, next);
      },
      writable: true,
      configurable: true,
    });
  }
  return Handle as unknown as TransportHandleCtor;
}

export function createBindings(host: BindingHost): BindingRegistry {
  const cache = new Map<string, unknown>();

  const factories: Record<string, () => unknown> = {
    config: () => ({
      isDebugBuild: false,
      hasIntl: false,
      hasTracing: false,
      hasNodeOptions: true,
      hasInspector: false,
      noBrowserGlobals: false,
      bits: 64,
      hasCachedBuiltins: false,
      hasOpenSSL: false,
      fipsMode: false,
      openSSLIsBoringSSL: false,
      hasSqlite: false,
      hasShadowRealm: false,
    }),
    constants: () => ({
      // `os` 里的值是真常量（不是能力）：`dgram` 加载期会解构
      // `constants.os.UV_UDP_REUSEADDR` 来算 flags，缺了会静默变成 undefined。
      // `errno` 是 Linux 的正数 errno（`os.constants.errno.ENOENT === 2`），由 `errno.ts` 生成。
      os: { signals: SIGNALS, errno: POSIX_ERRNO, UV_UDP_REUSEADDR: 4 },
      fs: host.platform === "win32" ? FS_CONSTANTS_WIN32 : FS_CONSTANTS_LINUX,
      crypto: {},
      zlib: {},
      trace: {},
    }),
    fs: () => {
      if (host.fs === undefined) return missingBinding("fs");
      return createFsBinding(host.fs, host.activity, host.asyncFs);
    },
    builtins: () => ({
      // `internal/bootstrap/realm` 结束时会把它的 `requireBuiltin` 交回来；
      // realm 的导出不在 `module.exports` 上，加载器要靠它拿到真正的导出对象。
      setInternalLoaders: (_binding: unknown, requireBuiltin: (id: string) => unknown) => {
        internalLoaders.requireBuiltin = requireBuiltin;
      },
      builtinIds: host.builtinIds ?? [],
      // `internal/bootstrap/realm` 用它在需要时编译内建模块；由我们的加载器代劳。
      compileFunction: (id: string) => host.compileBuiltin?.(id),
    }),
    encoding_binding: () => {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder("utf-8");
      /**
       * `encodeInto(src, dest)` 必须把 UTF-8 字节直接写进 dest，并把 `{read, written}` 回填到
       * 共享的 `encodeIntoResults`（Uint32Array `[0]=read, [1]=written`）：`internal/encoding`
       * 加载期就解构这两个字段，amaro 的 wasm 胶水也用它将源码送进 wasm。写成桩会让非 ASCII
       * 源码在首个非 ASCII 字符处截断（BOM 变空串）。
       */
      const encodeIntoResults = new Uint32Array(2);
      return {
        encodeUtf8String: (value: string): Uint8Array => encoder.encode(value),
        encodeIntoResults,
        encodeInto: (value: string, destination: Uint8Array): void => {
          const result = encoder.encodeInto(value, destination);
          encodeIntoResults[0] = result.read;
          encodeIntoResults[1] = result.written;
        },
        decodeUTF8: (bytes: Uint8Array): string => decoder.decode(bytes),
        decodeLatin1: (bytes: Uint8Array): string => {
          let out = "";
          for (const byte of bytes) out += String.fromCharCode(byte);
          return out;
        },
        toASCII: (value: string): string => value,
        toUnicode: (value: string): string => value,
      };
    },
    permission: () => ({
      isEnabled: () => false,
      has: () => true,
      hasAsync: () => Promise.resolve(true),
      getChildren: () => [],
    }),
    fs_dir: () => {
      if (host.fs === undefined) return missingBinding("fs_dir");
      return createFsDirBinding(host.fs, host.asyncFs);
    },
    fs_event_wrap: () => ({
      // 文件监听在浏览器里没有意义（DSH 不依赖 watch 做正确性判断）；
      // 加载期只要求这个类存在。
      FSEvent: class FSEvent {
        start(): void {}
        close(): void {}
      },
    }),
    async_wrap: () => {
      const fields = new Uint32Array(9);
      const ids = new Float64Array(4);
      ids[0] = 1; // kExecutionAsyncId（main）
      ids[2] = 1; // kAsyncIdCounter
      return {
        async_hook_fields: fields,
        async_id_fields: ids,
        async_ids_stack: new Float64Array(1024),
        execution_async_resources: [],
        constants: {
          kInit: 0,
          kBefore: 1,
          kAfter: 2,
          kDestroy: 3,
          kPromiseResolve: 4,
          kTotals: 5,
          kCheck: 6,
          kStackLength: 7,
          kUsesExecutionAsyncResource: 8,
          kExecutionAsyncId: 0,
          kTriggerAsyncId: 1,
          kAsyncIdCounter: 2,
          kDefaultTriggerAsyncId: 3,
        },
        setCallbackTrampoline: () => {},
        pushAsyncContext: () => {},
        popAsyncContext: () => true,
        clearAsyncIdStack: () => {},
        queueDestroyAsyncId: () => {},
        setPromiseHooks: () => {},
        registerDestroyHook: () => {},
        enablePromiseHook: () => {},
        disablePromiseHook: () => {},
      };
    },
    blob: () => ({
      // `internal/blob` 只在真正构造 Blob/File 时用这些；加载期不碰。
      createBlob: () => missingBinding("blob.createBlob"),
      createBlobFromFilePath: () => missingBinding("blob.createBlobFromFilePath"),
      concat: () => missingBinding("blob.concat"),
      getDataObject: () => missingBinding("blob.getDataObject"),
    }),
    options: () => ({
      /**
       * Node 的 C++ binding 返回本次进程 CLI 的完整选项表。我们没有真实 CLI，但
       * `internal/options.getOptionValue()` 把缺失项当 `undefined`，消费者却当它一定有值：
       * 少一项就会静默走另一条分支（真实踩过：少了 `--async-context-frame`，
       * `AsyncLocalStorage` 落到依赖真 async_hooks 的 legacy 实现上，`getStore()` 过 await
       * 就丢，DSH 的 `runExclusive` 守卫假失败；`--max-http-header-size` 缺席则 undici
       * 直接抛 `UND_ERR_INVALID_ARG`）。
       *
       * 表由 `tools/generate-cli-options.mjs` 从 pinned Node 生成（见
       * `cli-options.generated.ts`）：逐项与真 Node 一致，只有我们**没有**的能力保持关闭，
       * 原因写在生成器的 `DOWNGRADES` 里。
       */
      getCLIOptionsValues: (): Record<string, unknown> => ({ ...NODE_CLI_OPTIONS }),
      getCLIOptionsInfo: () => ({ options: new Map(), aliases: new Map() }),
      getEmbedderOptions: () => ({
        shouldNotRegisterESMLoader: true,
        noGlobalSearchPaths: true,
        noBrowserGlobals: false,
        hasEmbedderPreload: false,
      }),
      getEnvOptionsInputType: () => new Map(),
      getNamespaceOptionsInputType: () => new Map(),
      getOptionsAsFlags: () => [],
      envSettings: { kAllowedInEnvvar: 0, kDisallowedInEnvvar: 1 },
      types: {},
    }),
    uv: () => ({
      // Node 24 的真值表（`process.binding('uv')`）：`getErrorMap` 是 `UVException` /
      // `ExceptionWithHostPort` / `util.getSystemErrorName` 翻译错误码的唯一来源；
      // 给 POSIX 负 errno 或空 Map 会让所有网络错误码变成 UNKNOWN。
      errname: uvErrname,
      getErrorMap: uvErrorMap,
      getErrorMessage: (errno: number): string => uvErrorMap().get(errno)?.[1] ?? "unknown error",
      ...UV_BINDING_CONSTANTS,
    }),
    os: () => ({
      // `internal/validators` / `internal/util` 只解构 `signals` 来校验信号名。
      signals: SIGNALS,
      // libuv 常量的真值：UV_UDP_REUSEADDR=4、UV_UDP_REUSEPORT=64，不能写反。
      UV_UDP_IPV6ONLY: 1,
      UV_UDP_PARTIAL: 2,
      UV_UDP_REUSEADDR: 4,
      UV_IF_NAMESIZE: 16,
      UV_TCP_IPV6ONLY: 1,
      getPriority: () => 0,
      setPriority: () => {},
      homedir: () => "/data/home",
      tmpdir: () => "/tmp",
      hostname: () => "dshweb",
      getHostname: () => "dshweb",
      getSystemMemoryInfo: () => ({ total: 1 << 30, free: 1 << 28 }),
      getFreeMemory: () => 1 << 28,
      getTotalMemory: () => 1 << 30,
      getAvailableParallelism: () => 4,
      getCPUInfo: () => [],
      getUptime: () => 1,
      getLoadAvg: () => [0, 0, 0],
      getInterfaceAddresses: () => ({}),
      // Node 24 的 lib/os.js 只认这一份 `[type, version, release, machine]` **扁平数组**：
      //   `const {0:type,1:version,2:release,3:machine} = _getOSInformation()`
      // 形状必须与真 Node 完全一致（见 test/os.test.mjs）：包一层会让 os.type() 返回数组、
      // os.release()/os.version() 变成 undefined，DSH 的 isWsl() 对 undefined 调 toLowerCase() 即崩。
      getOSInformation: () => ["Linux", "#1 SMP DSHWeb", "6.1.0", "aarch64"],
      getFreeMem: () => 1 << 28,
      getTotalMem: () => 1 << 30,
      getCPUs: () => [],
      getUserInfo: () => ({
        uid: 0,
        gid: 0,
        username: "dshweb",
        homedir: "/data/home",
        shell: "/bin/sh",
      }),
      isBigEndian: false,
      getHomeDirectory: () => "/data/home",
      getOSRelease: () => ({ name: "Linux" }),
      getOSVersion: () => ({ release: "6.1.0" }),
    }),
    diagnostics_channel: () => ({
      // 没有 native channel；JS 侧自建的 Channel 不会带 `_index`，这些入口保持惰性。
      subscribers: [0],
      notifyChannelActive: () => {},
      notifyChannelInactive: () => {},
      linkNativeChannel: (callback: (name: string, index: number) => void) => {
        void callback;
      },
    }),
    // DNS：浏览器里没有 c-ares。模块加载期只解构常量/类形状，
    // 真实解析（lookup/resolve*）一律走 featureUnavailable，不能是 TypeError。
    cares_wrap: () => {
      // Node 24 的 dns 内部把 `this._handle[bindingName]` 直接当方法调（bindingName
      // 是下面的 query* 名），所以 ChannelWrap 实例上必须一一存在。
      const queryName: Record<string, string> = {
        getHostByAddr: "reverse",
        queryA: "resolve4",
        queryAaaa: "resolve6",
        queryAny: "resolveAny",
        queryCaa: "resolveCaa",
        queryCname: "resolveCname",
        queryMx: "resolveMx",
        queryNaptr: "resolveNaptr",
        queryNs: "resolveNs",
        queryPtr: "resolvePtr",
        querySoa: "resolveSoa",
        querySrv: "resolveSrv",
        queryTlsa: "resolveTlsa",
        queryTxt: "resolveTxt",
      };
      /** 每个查询方法各自的对外名字，报错时人能对上号（dns.resolve4 而不是 cares.queryA）。 */
      const queryUnavailable = (bindingName: string) => (): never => {
        const api = queryName[bindingName] ?? bindingName;
        featureUnavailable(`dns.${api} requires a DNS resolver`, DNS_MISSING, DNS_NEXT);
      };
      /** 请求包装类：Node lib 会 `new GetAddrInfoReqWrap()` 后塞字段，构造不能抛。 */
      class GetAddrInfoReqWrap {}
      class GetNameInfoReqWrap {}
      class QueryReqWrap {}
      class ChannelWrap {
        // `dns`/`dns.promises` 在 require 期就会建默认 Resolver → `new ChannelWrap(...)`，
        // 所以这里构造必须成功；只有真去解析时才抛。
        constructor(_timeout?: unknown, _tries?: unknown, _maxTimeout?: unknown) {}
        getServers = (): unknown[] => [];
        setServers = (): never => {
          featureUnavailable("dns.setServers requires a DNS resolver", DNS_MISSING, DNS_NEXT);
        };
        setLocalAddress = (): never => {
          featureUnavailable(
            "dns.Resolver#setLocalAddress requires a DNS resolver",
            DNS_MISSING,
            DNS_NEXT,
          );
        };
        // 没有任何查询能发起成功，所以没有 pending 查询要取消；no-op 是诚实的。
        cancel = (): void => {};
      }
      for (const bindingName of Object.keys(queryName)) {
        Object.defineProperty(ChannelWrap.prototype, bindingName, {
          value: queryUnavailable(bindingName),
          writable: true,
          configurable: true,
        });
      }
      const unqueryable = (api: string) => (): never => {
        featureUnavailable(`dns.${api} requires a DNS resolver`, DNS_MISSING, DNS_NEXT);
      };
      // `dns.lookup` 走 NetworkRouter（guest 只有 loopback/字面量，wisp 用假 IP 把主机名
      // 带过桥）；`dns.resolve*` 是 c-ares 的递归查询通道，没有实现，报错。
      const getaddr = createCaresGetAddrInfo({
        getRouter: () => host.network ?? getActiveNetworkRouter(),
        unconfigured: () =>
          featureUnavailable("dns.lookup requires a network router", DNS_MISSING, DNS_NEXT),
      });
      return {
        // 加载期常量（dns.js / internal/dns/utils.js 在 require 期就解构）。
        AF_INET: 2,
        AF_INET6: 23,
        AF_UNSPEC: 0,
        AI_ADDRCONFIG: 1024,
        AI_ALL: 256,
        AI_V4MAPPED: 2048,
        DNS_ORDER_VERBATIM: 0,
        DNS_ORDER_IPV4_FIRST: 1,
        DNS_ORDER_IPV6_FIRST: 2,
        // 纯文本运算：真实现，其余解析入口才抛。
        canonicalizeIP,
        convertIpv6StringToBuffer: (ip: string): Uint8Array => {
          const bytes = ipv6ToBytes(ip);
          if (bytes === null) throw new TypeError("Invalid IPv6 address");
          return bytes;
        },
        strerror: (code: number): string => `UNKNOWN(${code})`,
        // 没配置任何 servers 就是空：这是真实状态，不是假成功。
        getServers: (): unknown[] => [],
        setServers: unqueryable("setServers"),
        getHostname: unqueryable("getHostname"),
        // `dns.lookup` 的唯一入口：真实现（NetworkRouter.resolve）。
        getaddrinfo: getaddr.getaddrinfo,
        getnameinfo: unqueryable("lookupService"),
        GetAddrInfoReqWrap,
        GetNameInfoReqWrap,
        QueryReqWrap,
        ChannelWrap,
        // 下面这些是 `dns` 直接解构的入口；保留键名，行为与 ChannelWrap 一致。
        queryA: queryUnavailable("queryA"),
        queryAaaa: queryUnavailable("queryAaaa"),
        queryCaa: queryUnavailable("queryCaa"),
        queryCname: queryUnavailable("queryCname"),
        queryMx: queryUnavailable("queryMx"),
        queryNs: queryUnavailable("queryNs"),
        queryTxt: queryUnavailable("queryTxt"),
        querySrv: queryUnavailable("querySrv"),
        queryPtr: queryUnavailable("queryPtr"),
        queryNaptr: queryUnavailable("queryNaptr"),
        querySoa: queryUnavailable("querySoa"),
        reverse: queryUnavailable("getHostByAddr"),
        getDefaultResolver: () => ({}),
        setDefaultResolver: () => {},
      };
    },
    // TLS 包 JS 流时需要；浏览器没有 OpenSSL，`http2-wrapper` 在 import 期就会
    // `new tls.TLSSocket(new PassThrough())` 取构造器，所以这里同步抛（说清是 TLS 缺能力）。
    js_stream: () => ({
      JSStream: transportHandleClass(
        "JSStream",
        () => ({
          what: "TLS requires a native JSStream handle (http2-wrapper constructs TLSSocket at import time)",
          missing: TLS_MISSING,
        }),
        [...HANDLE_WRAP_METHODS, ...JS_STREAM_METHODS],
        TLS_NEXT,
      ),
      // `JSStreamSocket` 是 `internal/js_stream_socket` 用的别名；保留键名，避免解构到 undefined。
      JSStreamSocket: transportHandleClass(
        "JSStreamSocket",
        () => ({
          what: "TLS requires a native JSStream handle (http2-wrapper constructs TLSSocket at import time)",
          missing: TLS_MISSING,
        }),
        [...HANDLE_WRAP_METHODS, ...JS_STREAM_METHODS],
        TLS_NEXT,
      ),
    }),
    // TLS 客户端由 `tls-shim` 的宿主 WASM 实现；加载期 lib 只会往 TLSWrap.prototype 上挂代理方法。
    tls_wrap: () => ({
      // 没有 OpenSSL，trace 无从谈起（lib 只在 --trace-tls 时读它）。
      HAVE_SSL_TRACE: 0,
      wrap: (): never =>
        featureUnavailable("tls requires a TLS implementation", TLS_MISSING, TLS_NEXT),
      TLSWrap: class TLSWrap {
        constructor() {
          featureUnavailable("tls requires a TLS implementation", TLS_MISSING, TLS_NEXT);
        }
      },
    }),
    // `node:tls` 在加载期就要这些证书/套件查询；真正的 TLS 客户端走 `tls-shim`（宿主 WASM）。
    crypto: () => {
      const unavailable = (name: string) => () => {
        throw Object.assign(
          new Error(
            `crypto.${name} is not available in the browser runtime (no host TLS implementation)`,
          ),
          {
            code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
          },
        );
      };
      return {
        getBundledRootCertificates: () => [],
        getExtraCACertificates: () => [],
        getSystemCACertificates: () => ({ roots: [], extra: [] }),
        resetRootCertStore: () => {},
        getUserRootCertificates: () => [],
        getSSLCiphers: () => [],
        getCertificateCompressionAlgorithms: () => [],
        startLoadingCertificatesOffThread: () => {},
        getFipsCrypto: () => false,
        getFipsCryptoGeneration: () => 0,
        setFipsCrypto: () => {},
        timingSafeEqual: unavailable("timingSafeEqual"),
        createSecureContext: unavailable("createSecureContext"),
        // `internal/tls/common.js` 与 `internal/tls/wrap.js` 直接从 crypto binding 解构
        // `SecureContext` 并 `new NativeSecureContext()`；缺这个键就是
        // "NativeSecureContext is not a constructor"。这里让它构造即抛可读错误：
        // tls.createSecureContext / tls.connect / tls.createServer 都会先撞上它。
        SecureContext: class NativeSecureContext {
          constructor() {
            featureUnavailable("tls requires a TLS implementation", TLS_MISSING, TLS_NEXT);
          }
        },
        createNativeKeyObjectClass: () => class NativeKeyObject {},
        createCryptoKeyClass: () => class CryptoKey {},
        createX509CertificateClass: () => class X509Certificate {},
        createSecureContextClass: () => class SecureContext {},
        createSecretKeyObject: unavailable("createSecretKeyObject"),
        createPrivateKeyObject: unavailable("createPrivateKeyObject"),
        createPublicKeyObject: unavailable("createPublicKeyObject"),
        createSecretKey: unavailable("createSecretKey"),
        createPrivateKey: unavailable("createPrivateKey"),
        createPublicKey: unavailable("createPublicKey"),
        generateKeyPair: unavailable("generateKeyPair"),
        generateKeyPairSync: unavailable("generateKeyPairSync"),
        pbkdf2: unavailable("pbkdf2"),
        scrypt: unavailable("scrypt"),
        hkdf: unavailable("hkdf"),
        hmac: unavailable("hmac"),
        hash: unavailable("hash"),
        sign: unavailable("sign"),
        verify: unavailable("verify"),
        publicEncrypt: unavailable("publicEncrypt"),
        privateDecrypt: unavailable("privateDecrypt"),
        getCipherInfo: () => undefined,
        createHash: unavailable("createHash"),
        createHmac: unavailable("createHmac"),
        randomBytes: unavailable("randomBytes"),
        getCiphers: () => [],
        getHashes: () => [],
        getCurves: () => [],
        constants: {
          openssl_is_boringssl: false,
          default_cipher_list:
            "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256",
          default_min_version: "TLSv1.2",
          default_max_version: "TLSv1.3",
          kMaxDigestSize: 64,
          kMaxKeySize: 64,
          kMaxSaltSize: 64,
          kMaxTagSize: 32,
          kMaxIVSize: 32,
          engine_method_type: {},
        },
        getPqcKeyTypes: () => [],
        getPqcCiphers: () => [],
        getPqcHashes: () => [],
      };
    }, // 进程/管道：浏览器里没有真实句柄。类存在让模块能加载；没有 process host 时抛明确的不可用错误。
    spawn_sync: () => ({
      spawn: () => {
        throw Object.assign(
          new Error("child_process synchronous execution is not available in the browser runtime"),
          {
            code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
          },
        );
      },
    }),
    pipe_wrap: () => ({
      // `new Pipe(mode)` 是真实句柄创建（unix socket / Windows 命名管道 / IPC），构造即抛。
      Pipe: transportHandleClass(
        "Pipe",
        (mode) =>
          mode === 1
            ? {
                what: "net.Server.listen (unix socket/pipe) requires a transport",
                missing: NET_LISTEN_MISSING,
              }
            : {
                what: "net.Socket (unix socket/pipe) requires a transport",
                missing: NET_SOCKET_MISSING,
              },
        [...HANDLE_WRAP_METHODS, ...STREAM_BASE_METHODS, ...PIPE_METHODS],
      ),
      // net.js 会 `new PipeConnectWrap()` 再交给 handle.connect；构造不能抛。
      PipeConnectWrap: class PipeConnectWrap {},
      constants: {
        SOCKET: 0,
        SERVER: 1,
        IPC: 2,
        UV_READABLE: 1,
        UV_WRITABLE: 2,
      },
    }),
    // 真值来自 Node 24 `process.binding('process_wrap').constants`（child_process 算 spawn flags 用）。
    process_wrap: () => ({
      Process: class Process {},
      constants: {
        kProcessFlagDetached: 1,
        kProcessFlagWindowsHide: 2,
        kProcessFlagWindowsVerbatimArguments: 4,
      },
    }),
    stream_wrap: () => ({
      // 没有 native 句柄就永远不会有完成回调；保留类形状，别处解构到 undefined 更难查。
      ShutdownWrap: class ShutdownWrap {
        oncomplete: unknown = null;
        callback: unknown = null;
        handle: unknown = null;
      },
      WriteWrap: class WriteWrap {
        oncomplete: unknown = null;
        callback: unknown = null;
        handle: unknown = null;
        async = false;
        bytes = 0;
        buffer: unknown = null;
        writeStatus = 0;
      },
      // internal/stream_base_commons 的 streamBaseState 索引（Node 24 真值：Int32Array(5)）。
      kReadBytesOrError: 0,
      kArrayBufferOffset: 1,
      kBytesWritten: 2,
      kLastWriteWasAsync: 3,
      kLastWriteErr: 4,
      streamBaseState: new Int32Array(5),
      // `StreamWrap` 是 lib 会解构的键名，保留它。
      StreamWrap: class StreamWrap {},
    }),
    tcp_wrap: () => {
      // `stream_wrap` 的 Int32 状态数组必须与 `internal/stream_base_commons` 用的是**同一份**
      // 实例（它按索引读我们填的 nread/offset/bytesWritten），所以从绑定注册表取而不是 new；
      // 用 getter 惰性取，避免 tcp_wrap 与 stream_wrap 的加载顺序成为依赖。
      const streamWrap = (): {
        streamBaseState: Int32Array;
        kReadBytesOrError: number;
        kArrayBufferOffset: number;
        kBytesWritten: number;
        kLastWriteErr: number;
      } =>
        registry("stream_wrap") as {
          streamBaseState: Int32Array;
          kReadBytesOrError: number;
          kArrayBufferOffset: number;
          kBytesWritten: number;
          kLastWriteErr: number;
        };
      return createTcpWrap({
        // 每次构造句柄时取活动路由：运行时建立的时机早于 capd dataPort / wisp 配置下发。
        getRouter: () => host.network ?? getActiveNetworkRouter(),
        activity: host.activity,
        get streamState() {
          const binding = streamWrap();
          return {
            state: binding.streamBaseState,
            kReadBytesOrError: binding.kReadBytesOrError,
            kArrayBufferOffset: binding.kArrayBufferOffset,
            kBytesWritten: binding.kBytesWritten,
            kLastWriteErr: binding.kLastWriteErr,
          };
        },
        unavailable: (mode) =>
          featureUnavailableError(
            mode === "server"
              ? "net.Server.listen requires a transport"
              : "net.Socket requires a transport",
            mode === "server" ? TCP_LISTEN_MISSING : TCP_SOCKET_MISSING,
            TCP_NEXT,
          ),
      });
    },
    tty_wrap: () => ({
      TTY: class TTY {},
      isTTY: () => false,
      guessHandleType: () => "FILE",
    }),
    udp_wrap: () => ({
      // `dgram.Socket` 构造时就 `new UDP()`；这里抛的是"没有出站 UDP"，不是 TypeError。
      UDP: transportHandleClass(
        "UDP",
        () => ({ what: "dgram requires a transport", missing: NET_UDP_MISSING }),
        [...HANDLE_WRAP_METHODS, ...UDP_METHODS],
      ),
      SendWrap: class SendWrap {},
      // 真值来自 Node 24 `process.binding('udp_wrap').constants`。
      constants: {
        UV_UDP_IPV6ONLY: 1,
        UV_UDP_REUSEADDR: 4,
        UV_UDP_REUSEPORT: 64,
        UV_UDP_PARTIAL: 2,
      },
    }),
    cjs_lexer: () => ({
      // 只服务 `import { x } from "cjs"` 的命名导出探测；正则够用，不需要真词法器。
      parse: (source: string): string[] => {
        const names = new Set<string>();
        for (const match of source.matchAll(/\bexports\.([A-Za-z_$][\w$]*)\s*=/gu))
          names.add(match[1]);
        for (const match of source.matchAll(/\bmodule\.exports\s*=\s*\{([\s\S]*?)\}/gu)) {
          for (const key of match[1].matchAll(/([A-Za-z_$][\w$]*)\s*:/gu)) names.add(key[1]);
        }
        return [...names];
      },
    }),
    url: () => ({
      canParse: (value: string, base?: string) => {
        try {
          new URL(value, base);
          return true;
        } catch {
          return false;
        }
      },
      getPathFromURLPosix: (value: string) => decodeURIComponent(new URL(value).pathname),
      domainToASCII: (value: string) => value,
      domainToUnicode: (value: string) => value,
    }),
    modules: () => ({
      enableCompileCache: () => ({ status: 0, directory: undefined }),
      getCompileCacheDir: () => undefined,
      compileCacheStatus: { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2 },
      flushCompileCache: () => {},
      userConditions: [] as string[],
      getCompileCacheEntry: () => undefined,
      saveCompileCacheEntry: () => {},
      cachedCodeTypes: {
        kStrippedTypeScript: Symbol("kStrippedTypeScript"),
        kTransformedTypeScript: Symbol("kTransformedTypeScript"),
        kTransformedTypeScriptWithSourceMaps: Symbol("kTransformedTypeScriptWithSourceMaps"),
      },
    }),
    sea: () => ({
      // Node 的 SEA（Single Executable Application）检测：浏览器 Worker 里没有"把 JS
      // 打进可执行文件"这回事，诚实回答 false。DSH 的 shell-env 包用它决定
      // `DSH_NODE_EXECUTABLE` 是否取 `process.execPath`（false → 走正常 node 路径）。
      isSea: () => false,
      isExperimentalSeaWarningNeeded: () => false,
      // `isSea() === false` 时 lib/sea.js 在调用这两个之前就抛
      // ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION，所以这里只需保持解构不变成 undefined。
      getAsset: (): never => {
        throw Object.assign(
          new Error("[node-runtime] not a SEA: no embedded assets in the browser Worker"),
          {
            code: "ERR_SEA_ASSET",
          },
        );
      },
      getAssetKeys: () => [],
    }),
    performance: () => {
      const milestones = new Float64Array(9).fill(-1);
      milestones[7] = 0; // TIME_ORIGIN
      milestones[6] = Date.now() * 1e6; // TIME_ORIGIN_TIMESTAMP
      return {
        constants: {
          NODE_PERFORMANCE_MILESTONE_ENVIRONMENT: 0,
          NODE_PERFORMANCE_MILESTONE_NODE_START: 1,
          NODE_PERFORMANCE_MILESTONE_V8_START: 2,
          NODE_PERFORMANCE_MILESTONE_LOOP_START: 3,
          NODE_PERFORMANCE_MILESTONE_LOOP_EXIT: 4,
          NODE_PERFORMANCE_MILESTONE_BOOTSTRAP_COMPLETE: 5,
          NODE_PERFORMANCE_MILESTONE_TIME_ORIGIN_TIMESTAMP: 6,
          NODE_PERFORMANCE_MILESTONE_TIME_ORIGIN: 7,
          NODE_PERFORMANCE_MILESTONE_COUNT: 8,
          NODE_PERFORMANCE_ENTRY_TYPE_GC: 0,
          NODE_PERFORMANCE_ENTRY_TYPE_HTTP: 1,
          NODE_PERFORMANCE_ENTRY_TYPE_HTTP2: 2,
          NODE_PERFORMANCE_ENTRY_TYPE_NET: 3,
          NODE_PERFORMANCE_ENTRY_TYPE_DNS: 4,
          NODE_PERFORMANCE_ENTRY_TYPE_QUIC: 5,
          NODE_PERFORMANCE_GC_MAJOR: 4,
          NODE_PERFORMANCE_GC_MINOR: 1,
          NODE_PERFORMANCE_GC_INCREMENTAL: 8,
          NODE_PERFORMANCE_GC_WEAKCB: 16,
        },
        milestones,
        now: () => performance.now() * 1e6,
        getPerformanceNow: () => performance.now(),
        getPerformanceTimeOrigin: () => 0,
        mark: () => undefined,
        measure: () => undefined,
        clearMarks: () => {},
        clearMeasures: () => {},
        getEntries: () => [],
        getEntriesByName: () => [],
        getEntriesByType: () => [],
        nodeTiming: {},
        eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }),
        setupObservers: () => {},
        observerCounts: new Uint32Array(6),
        installGarbageCollectionTracking: () => {},
        removeGarbageCollectionTracking: () => {},
      };
    },
    // `defineLazyProperties` 要能按 id 加载内建模块（fs.Dir/opendir、util.parseArgs…）。
    util: () => utilBinding((id) => host.require(id)),
    mksnapshot: () => ({
      // 只有 `internal/process/pre_execution` / `startup_snapshot` 会碰它；
      // 我们不是从快照启动的，`isBuildingSnapshotBuffer[0]` 恒为 0。
      isBuildingSnapshotBuffer: new Uint8Array(1),
      runEmbedderPreload: () => {},
      compileSerializeMain: () => {},
      anonymousMainPath: "",
      setSerializeCallback: () => {},
      setDeserializeCallback: () => {},
      setDeserializeMainFunction: () => {},
    }),
    trace_events: () => ({
      isTraceCategoryEnabled: () => false,
      trace: () => {},
      getCategoryEnabledBuffer: () => new Uint8Array(1),
      categoryGroupEnabled: () => false,
    }),
    inspector: () => ({
      consoleCall: () => {},
      isEnabled: () => false,
      open: () => {},
      close: () => {},
      url: () => undefined,
    }),
    report: () => ({
      getReport: () => "{}",
      writeReport: () => "",
      shouldReportOnSignal: () => false,
    }),
    locks: () => {
      // Web Locks 的极简实现：Worker 里只有主线程一个客户端，独占锁用 Map 即可。
      const held = new Map<string, string>();
      return {
        LOCK_STOLEN_ERROR: "Lock stolen",
        LOCK_MODE_EXCLUSIVE: "exclusive",
        LOCK_MODE_SHARED: "shared",
        request: (
          name: string,
          _clientId: string,
          mode: string,
          _steal: boolean,
          _ifAvailable: boolean,
          callback: (error: null, granted: boolean) => void,
        ) => {
          if (held.has(name)) {
            queueMicrotask(() => callback(null, false));
            return;
          }
          held.set(name, mode);
          queueMicrotask(() => callback(null, true));
        },
        release: (name: string) => {
          held.delete(name);
        },
        query: () => [...held.entries()].map(([name, mode]) => ({ name, mode })),
      };
    },
    messaging: () => {
      // 不要直接用宿主的 `MessagePort`：`internal/worker/io` 会在它的 prototype 上
      // 定义 `inspect.custom`（不可重定义），而宿主 Node 的 MessagePort 已经被定义过了。
      class MessagePort {
        onmessage = null;
        onmessageerror = null;
        start(): void {}
        close(): void {}
        postMessage(_value: unknown, _transfer?: unknown): void {}
        ref(): void {}
        unref(): void {}
        hasRef(): boolean {
          return false;
        }
        addEventListener(): void {}
        removeEventListener(): void {}
        dispatchEvent(): boolean {
          return true;
        }
        on(): this {
          return this;
        }
        once(): this {
          return this;
        }
        off(): this {
          return this;
        }
      }
      class MessageChannel {
        port1 = new MessagePort();
        port2 = new MessagePort();
      }
      return {
        MessageChannel,
        MessagePort,
        DOMException: globalThis.DOMException,
        setDeserializerCreateObjectFunction: () => {},
        stopMessagePort: () => {},
        checkMessagePort: () => false,
        drainMessagePort: () => {},
        moveMessagePortToContext: (port: unknown) => port,
        receiveMessageOnPort: () => undefined,
      };
    },
    worker: () => ({
      threadId: host.worker?.threadId ?? 0,
      isMainThread: host.worker?.isMainThread ?? true,
      ownsProcessState: true,
      getEnvMessagePort: () => null,
      Worker: class Worker {},
    }),
    module_wrap: () => ({
      ModuleWrap: class ModuleWrap {},
      setImportModuleDynamicallyCallback: () => {},
      setInitializeImportMetaObjectCallback: () => {},
    }),
    contextify: () => ({
      ContextifyScript: class ContextifyScript {},
      ContextifyContext: class ContextifyContext {},
      compileFunction: (code: string, filename = "eval") => ({
        function: new Function(`${code}\n//# sourceURL=${filename}`),
        cachedData: null,
        cachedDataProduced: false,
      }),
      constants: {
        measureMemory: {
          mode: { SUMMARY: 0, DETAILED: 1 },
          execution: { DEFAULT: 0, EAGER: 1 },
        },
        contextify: {},
      },
      makeContext: () => {},
      isContext: () => false,
      startSigintWatchdog: () => {},
      stopSigintWatchdog: () => false,
    }),
    symbols: () => {
      const symbol = (name: string): symbol => Symbol(name);

      return {
        owner_symbol: symbol("owner_symbol"),
        onpipe: symbol("onpipe"),
        oninit: symbol("oninit"),
        no_message_symbol: symbol("no_message_symbol"),
        handle_onclose: symbol("handle_onclose"),
        async_id_symbol: symbol("async_id_symbol"),
        trigger_async_id_symbol: symbol("trigger_async_id_symbol"),
        messaging_deserialize_symbol: symbol("messaging_deserialize_symbol"),
        messaging_transfer_symbol: symbol("messaging_transfer_symbol"),
        messaging_clone_symbol: symbol("messaging_clone_symbol"),
        messaging_transfer_list_symbol: symbol("messaging_transfer_list_symbol"),
      };
    },
    buffer: () => {
      const utf8Encoder = new TextEncoder();
      const utf8Decoder = new TextDecoder("utf-8");
      const sliceOf = (buffer: Uint8Array, start = 0, end = buffer.length): Uint8Array =>
        buffer.subarray(start, end);

      const writeBytes = (
        buffer: Uint8Array,
        bytes: Uint8Array,
        offset: number,
        length?: number,
      ): number => {
        const count = Math.min(bytes.length, length ?? bytes.length, buffer.length - offset);
        buffer.set(bytes.subarray(0, count), offset);
        return count;
      };
      const writeString = (
        buffer: Uint8Array,
        value: string,
        offset: number,
        length: number | undefined,
        encode: (text: string) => Uint8Array,
      ): number => writeBytes(buffer, encode(value), offset, length);

      /** 按编码名把字符串变成字节（`Buffer.fill` 用到的子集）。 */
      const encodeWith = (encoding: string, text: string): Uint8Array => {
        switch (encoding.toLowerCase()) {
          case "hex": {
            const clean = text.replace(/[^0-9a-f]/giu, "");
            const bytes = new Uint8Array(Math.floor(clean.length / 2));
            for (let index = 0; index < bytes.length; index += 1) {
              bytes[index] = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16);
            }
            return bytes;
          }
          case "base64":
          case "base64url": {
            const normalized =
              encoding.toLowerCase() === "base64url"
                ? text.replaceAll("-", "+").replaceAll("_", "/")
                : text;
            const binary = atob(normalized);
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1)
              bytes[index] = binary.charCodeAt(index);
            return bytes;
          }
          case "latin1":
          case "binary":
          case "ascii": {
            const bytes = new Uint8Array(text.length);
            for (let index = 0; index < text.length; index += 1)
              bytes[index] = text.charCodeAt(index) & 0xff;
            return bytes;
          }
          case "ucs2":
          case "ucs-2":
          case "utf16le":
          case "utf-16le": {
            const bytes = new Uint8Array(text.length * 2);
            for (let index = 0; index < text.length; index += 1) {
              const code = text.charCodeAt(index);
              bytes[index * 2] = code & 0xff;
              bytes[index * 2 + 1] = code >> 8;
            }
            return bytes;
          }
          default:
            return utf8Encoder.encode(text);
        }
      };

      /** 原地按 `size` 字节反序（`buf.swap16/32/64`）。 */
      const swapBytes = (buffer: Uint8Array, size: number): void => {
        for (let base = 0; base + size <= buffer.length; base += size) {
          for (let left = 0, right = size - 1; left < right; left += 1, right -= 1) {
            const first = buffer[base + left] ?? 0;
            buffer[base + left] = buffer[base + right] ?? 0;
            buffer[base + right] = first;
          }
        }
      };

      const toBinary = (bytes: Uint8Array): string => {
        let out = "";
        for (const byte of bytes) out += String.fromCharCode(byte);
        return out;
      };

      // `buf.indexOf/lastIndexOf/includes` 落到 `lib/buffer.js` 的 bidirectionalIndexOf，它直接
      // 调 indexOfNumber/indexOfString/indexOfBuffer（lastIndexOf 走同一个函数的 dir=false 分支）。
      // 语义照 Node 24 src/node_buffer.cc：offset/end 向零取整、负 offset 从尾部算、空 needle 返回
      // min(offset,end)、UTF-16LE 按 2 字节对齐、找不到返回 -1。缺这三个会报 indexOfNumber is not a function。
      /** C++ `As<Integer>()->Value()`：向零取整（正常路径 JS 层已把 NaN 替换掉）。 */
      const toSearchInt = (value: number): number => {
        const number = Number(value);
        if (!Number.isFinite(number)) return 0;
        // `+ 0` 把 `-0` 归一成 `+0`：C++ 侧返回整数 0，`Object.is(-0, 0)` 不等。
        return Math.trunc(number) + 0;
      };

      /** C++ `IndexOfOffset()`：把 offset 规划成 [0, length-1] 的起点，-1 表示不可能命中。 */
      const indexOfStart = (
        length: number,
        offset: number,
        needleLength: number,
        forward: boolean,
      ): number => {
        if (offset < 0) {
          if (offset + length >= 0) return length + offset;
          return forward || needleLength === 0 ? 0 : -1;
        }
        if (offset + needleLength <= length) return offset;
        if (needleLength === 0) return length;
        return forward ? -1 : length - 1;
      };

      /** `nbytes::SearchString`：forward 从 start 向后；backward 从 min(start, last) 向前。 */
      const searchIn = (
        haystack: ArrayLike<number>,
        haystackLength: number,
        needle: ArrayLike<number>,
        needleLength: number,
        start: number,
        forward: boolean,
      ): number => {
        if (haystackLength < needleLength) return haystackLength;
        const last = haystackLength - needleLength;
        if (forward) {
          for (let index = start < 0 ? 0 : start; index <= last; index += 1) {
            let matched = 0;
            while (matched < needleLength && haystack[index + matched] === needle[matched])
              matched += 1;
            if (matched === needleLength) return index;
          }
          return haystackLength;
        }
        for (let index = last < start ? last : start; index >= 0; index -= 1) {
          let matched = 0;
          while (matched < needleLength && haystack[index + matched] === needle[matched])
            matched += 1;
          if (matched === needleLength) return index;
        }
        return haystackLength;
      };
      /** 把缓冲区前 `length` 字节当 UTF-16LE 码元（UCS2 分支：浏览器宿主是小端）。 */
      const utf16LeCodeUnits = (source: Uint8Array, length: number): Uint16Array => {
        const units = new Uint16Array(length >> 1);
        for (let index = 0; index < units.length; index += 1) {
          units[index] = (source[index * 2] ?? 0) | ((source[index * 2 + 1] ?? 0) << 8);
        }
        return units;
      };
      const toUtf16Units = (value: string): Uint16Array => {
        const units = new Uint16Array(value.length);
        for (let index = 0; index < value.length; index += 1)
          units[index] = value.charCodeAt(index);
        return units;
      };
      /** C++ `IndexOfString`：utf8/latin1/ascii 按字节搜，utf16le 按码元搜。 */
      const indexOfString = (
        buffer: Uint8Array,
        value: string,
        byteOffset: number,
        encoding: number,
        dir: unknown,
        end: number,
      ): number => {
        const text = String(value);
        const forward = dir === true;
        const encodingName = STRING_DECODER_ENCODINGS[encoding];
        const ucs2 = encodingName === "utf16le";
        let needleBytes: Uint8Array | undefined;
        let needleUnits: Uint16Array | undefined;
        if (ucs2) {
          needleUnits = toUtf16Units(text);
        } else if (encodingName === "utf8") {
          needleBytes = utf8Encoder.encode(text);
        } else if (encodingName === "latin1" || encodingName === "ascii") {
          needleBytes = encodeWith(encodingName, text);
        } else {
          // C++ 对不认识的 enum 不检索（result 保持 search_end）→ -1。
          // JS 侧不会走到这里（hex/base64 走 indexOfBuffer）。
          return -1;
        }
        const haystackLength = ucs2 ? buffer.length & ~1 : buffer.length;
        const needleLength =
          needleUnits === undefined ? (needleBytes as Uint8Array).length : needleUnits.length * 2;
        let searchEnd = Math.min(Math.max(toSearchInt(end), 0), haystackLength);
        if (ucs2) searchEnd &= ~1;
        const optOffset = indexOfStart(
          haystackLength,
          toSearchInt(byteOffset),
          needleLength,
          forward,
        );
        if (needleLength === 0) return Math.min(optOffset, searchEnd);
        if (haystackLength === 0) return -1;
        if (optOffset <= -1) return -1;
        let searchStart = optOffset;
        if (!forward && searchStart >= searchEnd) {
          if (searchEnd === 0) return -1;
          searchStart = searchEnd - 1;
        } else if (forward && searchStart >= searchEnd) {
          return -1;
        }
        if ((forward && needleLength + searchStart > searchEnd) || needleLength > searchEnd)
          return -1;
        let result: number;
        if (needleUnits !== undefined) {
          if (searchEnd < 2 || needleUnits.length < 1) return -1;
          const haystackUnits = utf16LeCodeUnits(buffer, searchEnd);
          result =
            searchIn(
              haystackUnits,
              searchEnd >> 1,
              needleUnits,
              needleUnits.length,
              searchStart >> 1,
              forward,
            ) * 2;
        } else {
          result = searchIn(
            buffer,
            searchEnd,
            needleBytes as Uint8Array,
            needleLength,
            searchStart,
            forward,
          );
        }
        return result >= searchEnd ? -1 : result;
      };
      /** C++ `IndexOfBuffer`：needle 是字节缓冲（ascii/base64/hex 等编码已在 JS 侧解码）。 */
      const indexOfBuffer = (
        buffer: Uint8Array,
        value: Uint8Array,
        byteOffset: number,
        encoding: number,
        dir: unknown,
        end: number,
      ): number => {
        const forward = dir === true;
        const ucs2 = STRING_DECODER_ENCODINGS[encoding] === "utf16le";
        const needle = value instanceof Uint8Array ? value : new Uint8Array(0);
        const haystackLength = ucs2 ? buffer.length & ~1 : buffer.length;
        const needleLength = needle.length;
        let searchEnd = Math.min(Math.max(toSearchInt(end), 0), haystackLength);
        if (ucs2) searchEnd &= ~1;
        const optOffset = indexOfStart(
          haystackLength,
          toSearchInt(byteOffset),
          needleLength,
          forward,
        );
        if (needleLength === 0) return Math.min(optOffset, searchEnd);
        if (haystackLength === 0) return -1;
        if (optOffset <= -1) return -1;
        let searchStart = optOffset;
        if (!forward && searchStart >= searchEnd) {
          if (searchEnd === 0) return -1;
          searchStart = searchEnd - 1;
        } else if (forward && searchStart >= searchEnd) {
          return -1;
        }
        if ((forward && needleLength + searchStart > searchEnd) || needleLength > searchEnd)
          return -1;
        let result: number;
        if (ucs2) {
          if (searchEnd < 2 || needleLength < 2) return -1;
          const haystackUnits = utf16LeCodeUnits(buffer, searchEnd);
          const needleUnits = utf16LeCodeUnits(needle, needleLength & ~1);
          result =
            searchIn(
              haystackUnits,
              searchEnd >> 1,
              needleUnits,
              needleLength >> 1,
              searchStart >> 1,
              forward,
            ) * 2;
        } else {
          result = searchIn(buffer, searchEnd, needle, needleLength, searchStart, forward);
        }
        return result >= searchEnd ? -1 : result;
      };
      /** C++ `IndexOfNumberImpl`：单字节 memchr/memrchr（val>>>0 后取低 8 位比较）。 */
      const indexOfNumber = (
        buffer: Uint8Array,
        value: number,
        byteOffset: number,
        dir: unknown,
        end: number,
      ): number => {
        const forward = dir === true;
        const byte = (Number(value) >>> 0) & 0xff;
        const length = buffer.length;
        const optOffset = indexOfStart(length, toSearchInt(byteOffset), 1, forward);
        if (optOffset <= -1 || length === 0) return -1;
        const searchEnd = Math.min(Math.max(toSearchInt(end), 0), length);
        if (forward) {
          if (optOffset >= searchEnd) return -1;
          for (let index = optOffset; index < searchEnd; index += 1) {
            if (buffer[index] === byte) return index;
          }
          return -1;
        }
        const backwardEnd = Math.min(optOffset + 1, searchEnd);
        for (let index = backwardEnd - 1; index >= 0; index -= 1) {
          if (buffer[index] === byte) return index;
        }
        return -1;
      };

      return {
        isUtf8: (buffer: Uint8Array) => {
          try {
            new TextDecoder("utf-8", { fatal: true }).decode(buffer);
            return true;
          } catch {
            return false;
          }
        },
        isAscii: (buffer: Uint8Array) => buffer.every((byte) => byte < 0x80),
        byteLengthUtf8: (value: string) => {
          const len = value.length;
          let bytes = len;

          for (let i = 0; i < len; i++) {
            const code = value.charCodeAt(i);
            if (code < 0x80) continue; // 1 字节 ASCII：相对于 len 增量为 0
            if (code < 0x800) {
              bytes += 1; // 2 字节字符：相对于 1 个 UTF-16 码元多 1 字节
            } else {
              bytes += 2; // 3 字节字符，或 4 字节代理对（2 个码元 + 2 = 4 字节）
              // 如果是有效的高低代理对，跳过下一个低代理项
              if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
                const next = value.charCodeAt(i + 1);
                if (next >= 0xdc00 && next <= 0xdfff) i++;
              }
            }
          }

          return bytes;
        },
        byteLengthUtf16: (value: string) => String(value).length * 2,
        byteLengthAscii: (value: string) => String(value).length,
        byteLengthBase64: (value: string): number => {
          const len = value.length;
          if (len === 0) return 0;

          let padding = 0;
          // 61 为 '=' 的字符编码
          if (value.charCodeAt(len - 1) === 61) {
            padding = len > 1 && value.charCodeAt(len - 2) === 61 ? 2 : 1;
          }

          return ((len * 3) >>> 2) - padding;
        },
        byteLengthHex: (value: string) => String(value).length >> 1,
        // Node 24 的 internal/buffer 只解构这些（其余方法由 JS 侧实现）。
        // 编码/解码统一走 `bytes.ts`：`ascii` 解码抹最高位、`latin1` 字节精确（不能依赖
        // `TextDecoder("latin1")`，WHATWG 把它映射到 windows-1252）。
        asciiSlice: (buffer: Uint8Array, start?: number, end?: number): string =>
          asciiDecode(sliceOf(buffer, start, end)),
        latin1Slice: (buffer: Uint8Array, start?: number, end?: number): string =>
          latin1Decode(sliceOf(buffer, start, end)),
        ucs2Slice: (buffer: Uint8Array, start?: number, end?: number): string =>
          utf16leDecode(sliceOf(buffer, start, end)),
        utf8Slice: (buffer: Uint8Array, start?: number, end?: number): string =>
          utf8Decoder.decode(sliceOf(buffer, start, end)),
        hexSlice: (buffer: Uint8Array, start?: number, end?: number): string =>
          hexFromBytes(sliceOf(buffer, start, end)),
        base64Slice: (buffer: Uint8Array, start?: number, end?: number): string =>
          base64FromBytes(sliceOf(buffer, start, end), false),
        base64urlSlice: (buffer: Uint8Array, start?: number, end?: number): string =>
          base64FromBytes(sliceOf(buffer, start, end), true),

        asciiWriteStatic: (
          buffer: Uint8Array,
          value: string,
          offset: number,
          length?: number,
        ): number =>
          writeString(buffer, value, offset, length, (text) => {
            // `'ascii'` 写与 `'latin1'` 写都是 StringBytes::WriteOneByte：取低 8 位。
            // 早先按 7 位掩码（&0x7f）写，`Buffer.from('é','ascii')` 会变成 0x69，
            // 连带 `buf.indexOf(str, 'ascii')` 的 needle 也错（真实 Node 是 0xE9）。
            const bytes = new Uint8Array(text.length);
            for (let index = 0; index < text.length; index += 1)
              bytes[index] = text.charCodeAt(index) & 0xff;
            return bytes;
          }),
        latin1WriteStatic: (
          buffer: Uint8Array,
          value: string,
          offset: number,
          length?: number,
        ): number =>
          writeString(buffer, value, offset, length, (text) => {
            const bytes = new Uint8Array(text.length);
            for (let index = 0; index < text.length; index += 1)
              bytes[index] = text.charCodeAt(index) & 0xff;
            return bytes;
          }),
        utf8WriteStatic: (
          buffer: Uint8Array,
          value: string,
          offset: number,
          length?: number,
        ): number => writeString(buffer, value, offset, length, (text) => utf8Encoder.encode(text)),
        ucs2Write: (buffer: Uint8Array, value: string, offset: number, length?: number): number =>
          writeString(buffer, value, offset, length, (text) => {
            const bytes = new Uint8Array(text.length * 2);
            for (let index = 0; index < text.length; index += 1) {
              const code = text.charCodeAt(index);
              bytes[index * 2] = code & 0xff;
              bytes[index * 2 + 1] = code >> 8;
            }
            return bytes;
          }),
        hexWrite: (buffer: Uint8Array, value: string, offset: number, length?: number): number =>
          writeString(buffer, value.replace(/[^0-9a-f]/giu, ""), offset, length, (text) => {
            const count = Math.floor(text.length / 2);
            const bytes = new Uint8Array(count);
            for (let index = 0; index < count; index += 1) {
              bytes[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
            }
            return bytes;
          }),
        base64Write: (buffer: Uint8Array, value: string, offset: number, length?: number): number =>
          writeString(buffer, value, offset, length, (text) => {
            const binary = atob(text);
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1)
              bytes[index] = binary.charCodeAt(index);
            return bytes;
          }),
        base64urlWrite: (
          buffer: Uint8Array,
          value: string,
          offset: number,
          length?: number,
        ): number =>
          writeString(buffer, value, offset, length, (text) => {
            const normalized = text.replaceAll("-", "+").replaceAll("_", "/");
            const binary = atob(normalized);
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1)
              bytes[index] = binary.charCodeAt(index);
            return bytes;
          }),
        createUnsafeArrayBuffer: (size: number): ArrayBuffer => new ArrayBuffer(size),
        setDetachKey: (): void => {},

        // Node 的 `lib/buffer.js` 会直接调这几个绑定。
        //
        // 缺 `copy` 的代价是踩出来的：`fs.createReadStream` 推块时走
        // `Buffer.prototype.copy` → `_copyActual` → `_copy`，绑定里没有这个函数，
        // 于是**所有静态文件响应**（DSH 客户端插件资源、`/plugins/**.png`）都变成
        // "Failed to fetch"，而 404 的探测路径反而是好的 —— 症状极难定位。
        //
        // 语义按 Node 的 C++ 版对齐：`copy(source, target, targetStart, sourceStart, nb)`。
        copy: (
          source: Uint8Array,
          target: Uint8Array,
          targetStart = 0,
          sourceStart = 0,
          nb = source.length - sourceStart,
        ): number => {
          const count = Math.min(nb, source.length - sourceStart, target.length - targetStart);
          if (count <= 0) return 0;
          // `TypedArray.set` 对重叠区间是安全的（规范要求按临时副本处理）。
          target.set(source.subarray(sourceStart, sourceStart + count), targetStart);
          return count;
        },
        /** `Buffer.compare(a, b)`：只保证符号（-1/0/1）。 */
        compare: (left: Uint8Array, right: Uint8Array): number => {
          const length = Math.min(left.length, right.length);
          for (let index = 0; index < length; index += 1) {
            const a = left[index] ?? 0;
            const b = right[index] ?? 0;
            if (a !== b) return a < b ? -1 : 1;
          }
          return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
        },
        /** `buf.compare(target, ...)`：比较两段区间。 */
        compareOffset: (
          source: Uint8Array,
          target: Uint8Array,
          targetStart: number,
          sourceStart: number,
          targetEnd: number,
          sourceEnd: number,
        ): number => {
          const length = Math.min(sourceEnd - sourceStart, targetEnd - targetStart);
          for (let index = 0; index < length; index += 1) {
            const a = source[sourceStart + index] ?? 0;
            const b = target[targetStart + index] ?? 0;
            if (a !== b) return a < b ? -1 : 1;
          }
          const left = sourceEnd - sourceStart;
          const right = targetEnd - targetStart;
          return left === right ? 0 : left < right ? -1 : 1;
        },
        /** `buf.fill(string, …)`：把编码后的字节循环填进区间，返回填的字节数。 */
        fill: (
          buffer: Uint8Array,
          value: string | Uint8Array,
          offset = 0,
          end = buffer.length,
          encoding = "utf8",
        ): number => {
          const pattern =
            typeof value === "string"
              ? encodeWith(encoding, value)
              : value instanceof Uint8Array
                ? value
                : undefined;
          if (pattern === undefined || pattern.length === 0) return 0;
          for (let index = offset; index < end; index += pattern.length) {
            const count = Math.min(pattern.length, end - index);
            buffer.set(pattern.subarray(0, count), index);
          }
          return Math.max(0, end - offset);
        },
        swap16: (buffer: Uint8Array): void => swapBytes(buffer, 2),
        swap32: (buffer: Uint8Array): void => swapBytes(buffer, 4),
        swap64: (buffer: Uint8Array): void => swapBytes(buffer, 8),

        indexOfNumber,
        indexOfString,
        indexOfBuffer,

        // 64 位平台的常量，与 Node 一致（`buffer.constants.MAX_LENGTH/MAX_STRING_LENGTH`）。
        kMaxLength: 4294967296,
        kStringMaxLength: 536870888,
        atob: (data: string): Uint8Array => {
          const binary = atob(data);
          const bytes = new Uint8Array(binary.length);
          for (let index = 0; index < binary.length; index += 1)
            bytes[index] = binary.charCodeAt(index);
          return bytes;
        },
        btoa: (data: Uint8Array | string): string =>
          btoa(typeof data === "string" ? data : toBinary(data)),
      };
    },
    errors: () => {
      /**
       * 断言消息里的源码位置：解析 `error.stack` 文本，返回与 Node C++ 相同形状的对象
       * （null 原型；`startColumn` 是 0 基列号）。`sourceLine` 故意返回空串：模块加载器用
       * `new Function` 执行源码，栈里是编译后行号，猜一行会把断言指到错误语句上。
       */
      const getErrorSourcePositions = (error: unknown): Record<string, unknown> => {
        let frame = parseStackFrames(stackTextOf(error) ?? "")[0];
        if (frame === undefined) {
          // 与 C++ 对齐：错误上没有可用栈时，退回"当前调用点"（跳过本函数自身）。
          const holder: { stack?: string } = {};
          if (typeof errorStackTraceApi.captureStackTrace === "function") {
            errorStackTraceApi.captureStackTrace(holder, getErrorSourcePositions);
          }
          frame = parseStackFrames(stackTextOf(holder) ?? "")[0];
        }
        return Object.assign(Object.create(null) as Record<string, unknown>, {
          sourceLine: "",
          scriptResourceName: frame?.scriptName ?? "",
          lineNumber: frame?.lineNumber ?? 0,
          startColumn: frame === undefined ? 0 : Math.max(0, frame.columnNumber - 1),
        });
      };
      return {
        getErrorSourcePositions,
        isErrorStackTraceLimitWritable: () => true,
        setPrepareStackTraceCallback: () => {},
        setEnhanceStackForFatalException: () => {},
        setPromiseRejectCallback: () => {},
        setSourceMapsEnabled: () => {},
        getSourceMapsEnabled: () => false,
        exitCodes: {
          kNoFailure: 0,
          kGenericUserError: 1,
          kInternalJSParseError: 3,
        },
      };
    },
    string_decoder: () => {
      const ENCODINGS = STRING_DECODER_ENCODINGS;
      const utf8 = new TextDecoder("utf-8");
      const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
        const out = new Uint8Array(a.length + b.length);
        out.set(a);
        out.set(b, a.length);
        return out;
      };
      const seqLength = (byte: number): number =>
        byte < 0x80 ? 1 : byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 0;
      /** base64 / base64url：输入字节数必须是 3 的倍数（调用方保证），否则尾组会被带上 `=`。 */
      const base64Of = (bytes: Uint8Array, urlSafe: boolean): string => {
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        const encoded = btoa(binary);
        return urlSafe
          ? encoded.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "")
          : encoded;
      };
      return {
        // Node 24 的 state 是 7 字节（4 个不完整字符 + missingBytes + bufferedBytes + encoding）。
        kSize: 7,
        kIncompleteCharactersStart: 0,
        kIncompleteCharactersEnd: 4,
        kMissingBytes: 4,
        kBufferedBytes: 5,
        kEncodingField: 6,
        encodings: ENCODINGS,
        decode(state: Uint8Array, buffer: Uint8Array): string {
          const encoding = ENCODINGS[state[6]] ?? "utf8";
          const buffered = state[5];
          const pending = buffered > 0 ? state.slice(0, buffered) : new Uint8Array(0);
          const all = buffered > 0 ? concat(pending, buffer) : buffer;
          // kMissingBytes：`StringDecoder#lastNeed` 用；Node 的语义是"还差几个字节凑齐一组"。
          state[4] = 0;
          if (encoding === "latin1" || encoding === "binary") {
            let out = "";
            for (const byte of all) out += String.fromCharCode(byte);
            state[5] = 0;
            return out;
          }
          if (encoding === "ascii") {
            // Node 的 ascii 是 `byte & 0x7F`（0x80 → NUL、0xFF → DEL，不是 '?'）。
            let out = "";
            for (const byte of all) out += String.fromCharCode(byte & 0x7f);
            state[5] = 0;
            return out;
          }
          if (encoding === "utf16le" || encoding === "ucs2") {
            const complete = all.length - (all.length % 2);
            let out = "";
            for (let index = 0; index + 1 < complete; index += 2) {
              out += String.fromCharCode(all[index] | (all[index + 1] << 8));
            }
            const rest = all.length - complete;
            state[5] = rest;
            state[4] = rest === 0 ? 0 : 1;
            if (rest > 0) state[0] = all[complete];
            return out;
          }
          if (encoding === "hex") {
            state[5] = 0;
            let out = "";
            for (const byte of all) out += byte.toString(16).padStart(2, "0");
            return out;
          }
          if (encoding === "base64" || encoding === "base64url") {
            // C++ StringDecoder 的 base64 是"把字节流编码成 base64 文本"，按 3 字节一组输出；
            // 不足一组留到下次 write / end()（end 会补 `=`）；一次 `btoa(全部字节)` 会让
            // `write('hell')` 返回 `'aGVsbA=='` 而不是 Node 的 `'aGVs'`。
            const complete = all.length - (all.length % 3);
            const out = base64Of(all.subarray(0, complete), encoding === "base64url");
            const rest = all.length - complete;
            state[5] = rest;
            state[4] = rest === 0 ? 0 : 3 - rest;
            for (let index = 0; index < rest; index += 1) state[index] = all[complete + index];
            return out;
          }
          // utf8：从尾部找不完整的序列，留给下一次。
          let incomplete = 0;
          for (let index = all.length - 1; index >= 0 && index >= all.length - 4; index -= 1) {
            const need = seqLength(all[index]);
            if (need === 0) continue;
            if (index + need > all.length) incomplete = all.length - index;
            break;
          }
          const complete = all.length - incomplete;
          const out = utf8.decode(all.subarray(0, complete));
          state[5] = incomplete;
          if (incomplete > 0) state[4] = seqLength(all[complete]) - incomplete;
          for (let index = 0; index < incomplete; index += 1) state[index] = all[complete + index];
          return out;
        },
        flush(state: Uint8Array): string {
          const buffered = state[5];
          const encoding = ENCODINGS[state[6]] ?? "utf8";
          state[5] = 0;
          state[4] = 0;
          if (buffered === 0) return "";
          const pending = state.slice(0, buffered);
          if (encoding === "base64" || encoding === "base64url") {
            // 尾组补 `=`：'lo' → 'bG8='；base64url 去 padding：'l' → 'bA'。
            return base64Of(pending, encoding === "base64url");
          }
          if (encoding === "utf16le" || encoding === "ucs2") return "";
          return utf8.decode(pending);
        },
      };
    },
    types: typesBinding,
    icu: () => ({
      getStringWidth: (value: string) => String(value).length,
      icuErrName: () => "",
      toUnicode: (value: string) => value,
      toASCII: (value: string) => value,
      getConverter: () => null,
      transcode: (value: unknown) => value,
    }),
    task_queue: () => ({
      tickInfo: new Uint32Array(2),
      promiseRejectEvents: {
        kPromiseRejectWithNoHandler: 0,
        kPromiseHandlerAddedAfterReject: 1,
        kPromiseResolveAfterResolved: 2,
        kPromiseRejectAfterResolved: 3,
      },
      setTickCallback: () => {},
      enqueueMicrotask: (callback: () => void) => queueMicrotask(callback),
      runMicrotasks: () => {},
      setPromiseRejectCallback: () => {},
      exitCodes: {
        kNoFailure: 0,
        kGenericUserError: 1,
        kInternalJSParseError: 3,
      },
    }),
    process_methods: () => ({
      cwd: () => "/",
      chdir: () => {},
      umask: () => 0o22,
      availableMemory: () => 1 << 30,
      constrainedMemory: () => 0,
      rss: () => 1 << 24,
      memoryUsage: () => new Float64Array(5),
      resourceUsage: () => new Float64Array(16),
      cpuUsage: () => new Float64Array(2),
      hrtime: () => {},
      hrtimeBigInt: () => 0n,
      kill: () => true,
      reallyExit: () => {},
      exitCodes: {
        kNoFailure: 0,
        kGenericUserError: 1,
        kInternalJSParseError: 3,
      },
      loadEnvFile: () => {},
      patchProcessObject: () => {},
    }),
    timers: () => {
      /**
       * Node 的定时器是"JS 队列 + 原生事件循环阶段"：libuv 在 timer/check 阶段分别调
       * `processTimers(now)` / `processImmediate()`。JS-only 运行时必须自己充当这两个阶段，
       * 否则 `timers/promises` 的 `setImmediate()`、`scheduler.yield()` 的 Promise 永远不 settle。
       * 两个阶段都用宿主宏任务复刻：scheduleTimer 按到期时刻续排，toggleImmediateRef 排一轮抽干。
       */
      let immediateCallback: (() => void) | undefined;
      let timerCallback: ((now: number) => number | undefined) | undefined;
      const immediateInfo = new Uint32Array(4);
      const timeoutInfo = new Float64Array(2);
      const getLibuvNow = (): number => Date.now();
      /** `immediateInfo` 的字段下标（与 `internal/timers` 的 kCount/kHasOutstanding 对齐）。 */
      const IMMEDIATE_COUNT = 0;
      const IMMEDIATE_HAS_OUTSTANDING = 2;
      let immediateDrainScheduled = false;
      /** 已排期的宿主定时器（`scheduleTimer` 与 `fireTimers` 共用，保证只有一条链）。 */
      let timerHandle: ReturnType<typeof setTimeout> | undefined;
      /** 当前宿主定时器的到期时刻（`getLibuvNow()` 口径）；undefined = 没有排期。 */
      let timerDeadline: number | undefined;
      /** Node ref timer 的 activity 计数（0→1/1→0 时由 `toggleTimerRef` 驱动）。 */
      let timerActivityRelease: (() => void) | null = null;

      const scheduleImmediateDrain = (): void => {
        if (immediateDrainScheduled) return;
        immediateDrainScheduled = true;
        hostSetTimeout(() => {
          immediateDrainScheduled = false;
          const drain = immediateCallback;
          if (drain === undefined) return;
          try {
            drain();
          } catch (error) {
            // Immediate 回调抛错在 Node 里是 uncaughtException：别静默吞掉。
            queueMicrotask(() => {
              throw error;
            });
          } finally {
            // 抽干期间新入队的 Immediate（或回调抛错后剩下的）再排一轮。
            if (immediateInfo[IMMEDIATE_COUNT] > 0) scheduleImmediateDrain();
          }
        }, 0);
      };

      const fireTimers = (): void => {
        timerHandle = undefined;
        timerDeadline = undefined;
        const fire = timerCallback;
        if (fire === undefined) return;
        const now = getLibuvNow();
        let next: number | undefined;
        try {
          next = fire(now);
        } finally {
          // `processTimers` 返回下一个到期时刻（0 = 没有定时器）。正数是 ref 定时器的
          // 到期时间戳，负数对应"只有 unref 定时器"（语义上用绝对值）。
          if (typeof next === "number" && next !== 0) {
            const delay = Math.max(0, Math.abs(next) - getLibuvNow());
            timerDeadline = getLibuvNow() + delay;
            timerHandle = hostSetTimeout(fireTimers, delay);
          }
        }
      };

      return {
        immediateInfo,
        timeoutInfo,
        getLibuvNow,
        setupTimers: (immediate: () => void, timer: (now: number) => number | undefined) => {
          immediateCallback = immediate;
          timerCallback = timer;
        },
        scheduleTimer: (duration: number) => {
          // JS 侧只在"出现更早到期的 timer 列表"时调这里。已经排了更早的宿主定时器
          // 就不用重排；新定时器更早则替换（否则那个更早的定时器会迟到）。
          const deadline = getLibuvNow() + Math.max(0, duration);
          if (timerDeadline !== undefined && timerDeadline <= deadline) return;
          if (timerHandle !== undefined) hostClearTimeout(timerHandle);
          timerDeadline = deadline;
          timerHandle = hostSetTimeout(fireTimers, Math.max(0, duration));
        },
        toggleTimerRef: (refed: boolean) => {
          // Node 的 `internal/timers` 在 ref timer 数 0→1 / 1→0 时回调；整个进程只占
          // 一个 activity 计数，而不是每个 Node timer 一个宿主定时器（调度器本身不计）。
          if (refed && timerActivityRelease === null)
            timerActivityRelease = host.activity?.ref("timer") ?? null;
          else if (!refed && timerActivityRelease !== null) {
            timerActivityRelease();
            timerActivityRelease = null;
          }
          // 没有 ref timer 时，下一拍调度器本身也不能保活；Node 宿主上可以把原生
          // Timeout unref（浏览器 Worker 里 hostSetTimeout 返回数字，没有 unref，保持原样）。
          const handle = timerHandle as { ref?: () => void; unref?: () => void } | undefined;
          if (handle !== undefined) {
            if (refed) handle.ref?.();
            else handle.unref?.();
          }
        },
        toggleImmediateRef: (refed: boolean) => {
          // 只有 0→1（第一个 ref Immediate 入队）会回调；抽干后排下一轮。
          if (refed === true) scheduleImmediateDrain();
        },
        /** 诊断：当前 Immediate/timer 队列状态（测试断言挂起时用）。 */
        immediateState: () => ({
          count: immediateInfo[IMMEDIATE_COUNT] ?? 0,
          hasOutstanding: (immediateInfo[IMMEDIATE_HAS_OUTSTANDING] ?? 0) === 1,
          drainScheduled: immediateDrainScheduled,
          immediateCallbackInstalled: immediateCallback !== undefined,
          timerCallbackInstalled: timerCallback !== undefined,
          timerArmed: timerHandle !== undefined,
        }),
      };
    },
    async_context_frame: () => {
      // V8 的 continuation-preserved embedder data 在浏览器里没有等价物；
      // 这里退化成"当前帧"全局，跨 await 的上下文传播由 transform 的 lowering 负责。
      let frame: unknown;
      return {
        getContinuationPreservedEmbedderData: () => frame,
        setContinuationPreservedEmbedderData: (value: unknown) => {
          frame = value;
        },
      };
    },
    credentials: () => ({
      getTempDir: () => "/tmp",
      getuid: () => 0,
      geteuid: () => 0,
      getgid: () => 0,
      getegid: () => 0,
      getgroups: () => [0],
      safeGetenv: () => undefined,
    }),
    // HTTP/1 解析器：JS 假面 + 树内 undici 自带的 llhttp wasm（见 http-parser.ts 文件头）。
    // `_http_common`（`node:http`/`node:https`/`node:http2` 的加载链）在模块求值期就要它。
    http_parser: () => createHttpParserBinding(),
    // `internal/wasm_web_api`：Node 用它把 `WebAssembly.compileStreaming(Response)` 接到 C++。
    // 浏览器里的 compileStreaming 只认浏览器的 Response，对 undici 的 Response 没有入口；
    // 这里保持"能注册、用到再诚实报错"，而不是在模块加载期抛（那会连带打挂 require 链）。
    wasm_web_api: () => {
      let implementation: ((state: unknown, source: unknown) => void) | null = null;
      return {
        setImplementation: (fn: (state: unknown, source: unknown) => void): void => {
          implementation = fn;
        },
        compileStreaming: (): never => {
          if (implementation === null) {
            featureUnavailable(
              "WebAssembly.compileStreaming()",
              "the runtime has no streaming wasm compilation over a Node Response",
              "read response.arrayBuffer() and call WebAssembly.compile(bytes) instead",
            );
          }
          return featureUnavailable(
            "WebAssembly.compileStreaming()",
            "streaming compilation is not wired to undici responses in this runtime",
            "read response.arrayBuffer() and call WebAssembly.compile(bytes) instead",
          );
        },
      };
    },
    // `node:http2` 的加载链要 `internalBinding('http2').constants` 等一批加载期字段；
    // 浏览器里没有 nghttp2，真用（建会话/帧）时如实报不支持，见 createHttp2Binding。
    http2: () => createHttp2Binding(),
    // `internal/http2/core` 在加载期解构 StreamPipe（只有真正建 ServerHttp2Session 才会用）。
    stream_pipe: () => ({
      StreamPipe: class StreamPipe {
        constructor() {
          featureUnavailable(
            "HTTP/2 StreamPipe",
            "no nghttp2/HTTP/2 streams in the browser Worker",
            "use the HTTP/1.1 bridge instead of node:http2",
          );
        }
      },
    }),
  };

  const registry = ((name: string): unknown => {
    const cached = cache.get(name);
    if (cached !== undefined) return cached;
    const factory = factories[name];
    if (factory === undefined) return missingBinding(name);
    const value = factory();
    cache.set(name, value);
    return value;
  }) as BindingRegistry;

  registry.has = (name: string): boolean => Object.hasOwn(factories, name);
  return registry;
}

// http2 binding：只保证模块加载，真用时报诚实 unsupported。
// `require('node:http2')` → `internal/http2/core` 在模块求值期就解构 constants/buffer/状态；
// nghttp2 是 C++ 库，这里只补加载期必需 + 常量面，所有建会话/流的入口抛
// ERR_FEATURE_UNAVAILABLE_ON_PLATFORM（不伪造能力）。

/** Node 24 的 `internalBinding('http2').constants` 原值（240 个：nghttp2 数值常量 + 头部名字符串）。
 *  真用 HTTP/2 会走诚实 unsupported；这些值只用于模块加载期解构与 `http2.constants` 的公开面。 */
const HTTP2_BINDING_CONSTANTS: Readonly<Record<string, number | string>> = {
  NGHTTP2_ERR_FRAME_SIZE_ERROR: -522,
  NGHTTP2_SESSION_SERVER: 0,
  NGHTTP2_SESSION_CLIENT: 1,
  NGHTTP2_STREAM_STATE_IDLE: 1,
  NGHTTP2_STREAM_STATE_OPEN: 2,
  NGHTTP2_STREAM_STATE_RESERVED_LOCAL: 3,
  NGHTTP2_STREAM_STATE_RESERVED_REMOTE: 4,
  NGHTTP2_STREAM_STATE_HALF_CLOSED_LOCAL: 5,
  NGHTTP2_STREAM_STATE_HALF_CLOSED_REMOTE: 6,
  NGHTTP2_STREAM_STATE_CLOSED: 7,
  NGHTTP2_FLAG_NONE: 0,
  NGHTTP2_FLAG_END_STREAM: 1,
  NGHTTP2_FLAG_END_HEADERS: 4,
  NGHTTP2_FLAG_ACK: 1,
  NGHTTP2_FLAG_PADDED: 8,
  NGHTTP2_FLAG_PRIORITY: 32,
  DEFAULT_SETTINGS_HEADER_TABLE_SIZE: 4096,
  DEFAULT_SETTINGS_ENABLE_PUSH: 1,
  DEFAULT_SETTINGS_MAX_CONCURRENT_STREAMS: 4294967295,
  DEFAULT_SETTINGS_INITIAL_WINDOW_SIZE: 65535,
  DEFAULT_SETTINGS_MAX_FRAME_SIZE: 16384,
  DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE: 65535,
  DEFAULT_SETTINGS_ENABLE_CONNECT_PROTOCOL: 0,
  MAX_MAX_FRAME_SIZE: 16777215,
  MIN_MAX_FRAME_SIZE: 16384,
  MAX_INITIAL_WINDOW_SIZE: 2147483647,
  NGHTTP2_SETTINGS_HEADER_TABLE_SIZE: 1,
  NGHTTP2_SETTINGS_ENABLE_PUSH: 2,
  NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS: 3,
  NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE: 4,
  NGHTTP2_SETTINGS_MAX_FRAME_SIZE: 5,
  NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE: 6,
  NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL: 8,
  PADDING_STRATEGY_NONE: 0,
  PADDING_STRATEGY_ALIGNED: 1,
  PADDING_STRATEGY_MAX: 2,
  PADDING_STRATEGY_CALLBACK: 1,
  NGHTTP2_NO_ERROR: 0,
  NGHTTP2_PROTOCOL_ERROR: 1,
  NGHTTP2_INTERNAL_ERROR: 2,
  NGHTTP2_FLOW_CONTROL_ERROR: 3,
  NGHTTP2_SETTINGS_TIMEOUT: 4,
  NGHTTP2_STREAM_CLOSED: 5,
  NGHTTP2_FRAME_SIZE_ERROR: 6,
  NGHTTP2_REFUSED_STREAM: 7,
  NGHTTP2_CANCEL: 8,
  NGHTTP2_COMPRESSION_ERROR: 9,
  NGHTTP2_CONNECT_ERROR: 10,
  NGHTTP2_ENHANCE_YOUR_CALM: 11,
  NGHTTP2_INADEQUATE_SECURITY: 12,
  NGHTTP2_HTTP_1_1_REQUIRED: 13,
  NGHTTP2_DEFAULT_WEIGHT: 16,
  HTTP2_HEADER_STATUS: ":status",
  HTTP2_HEADER_METHOD: ":method",
  HTTP2_HEADER_AUTHORITY: ":authority",
  HTTP2_HEADER_SCHEME: ":scheme",
  HTTP2_HEADER_PATH: ":path",
  HTTP2_HEADER_PROTOCOL: ":protocol",
  HTTP2_HEADER_ACCEPT_ENCODING: "accept-encoding",
  HTTP2_HEADER_ACCEPT_LANGUAGE: "accept-language",
  HTTP2_HEADER_ACCEPT_RANGES: "accept-ranges",
  HTTP2_HEADER_ACCEPT: "accept",
  HTTP2_HEADER_ACCESS_CONTROL_ALLOW_CREDENTIALS: "access-control-allow-credentials",
  HTTP2_HEADER_ACCESS_CONTROL_ALLOW_HEADERS: "access-control-allow-headers",
  HTTP2_HEADER_ACCESS_CONTROL_ALLOW_METHODS: "access-control-allow-methods",
  HTTP2_HEADER_ACCESS_CONTROL_ALLOW_ORIGIN: "access-control-allow-origin",
  HTTP2_HEADER_ACCESS_CONTROL_EXPOSE_HEADERS: "access-control-expose-headers",
  HTTP2_HEADER_ACCESS_CONTROL_REQUEST_HEADERS: "access-control-request-headers",
  HTTP2_HEADER_ACCESS_CONTROL_REQUEST_METHOD: "access-control-request-method",
  HTTP2_HEADER_AGE: "age",
  HTTP2_HEADER_AUTHORIZATION: "authorization",
  HTTP2_HEADER_CACHE_CONTROL: "cache-control",
  HTTP2_HEADER_CONNECTION: "connection",
  HTTP2_HEADER_CONTENT_DISPOSITION: "content-disposition",
  HTTP2_HEADER_CONTENT_ENCODING: "content-encoding",
  HTTP2_HEADER_CONTENT_LENGTH: "content-length",
  HTTP2_HEADER_CONTENT_TYPE: "content-type",
  HTTP2_HEADER_COOKIE: "cookie",
  HTTP2_HEADER_DATE: "date",
  HTTP2_HEADER_ETAG: "etag",
  HTTP2_HEADER_FORWARDED: "forwarded",
  HTTP2_HEADER_HOST: "host",
  HTTP2_HEADER_IF_MODIFIED_SINCE: "if-modified-since",
  HTTP2_HEADER_IF_NONE_MATCH: "if-none-match",
  HTTP2_HEADER_IF_RANGE: "if-range",
  HTTP2_HEADER_LAST_MODIFIED: "last-modified",
  HTTP2_HEADER_LINK: "link",
  HTTP2_HEADER_LOCATION: "location",
  HTTP2_HEADER_RANGE: "range",
  HTTP2_HEADER_REFERER: "referer",
  HTTP2_HEADER_SERVER: "server",
  HTTP2_HEADER_SET_COOKIE: "set-cookie",
  HTTP2_HEADER_STRICT_TRANSPORT_SECURITY: "strict-transport-security",
  HTTP2_HEADER_TRANSFER_ENCODING: "transfer-encoding",
  HTTP2_HEADER_TE: "te",
  HTTP2_HEADER_UPGRADE_INSECURE_REQUESTS: "upgrade-insecure-requests",
  HTTP2_HEADER_UPGRADE: "upgrade",
  HTTP2_HEADER_USER_AGENT: "user-agent",
  HTTP2_HEADER_VARY: "vary",
  HTTP2_HEADER_X_CONTENT_TYPE_OPTIONS: "x-content-type-options",
  HTTP2_HEADER_X_FRAME_OPTIONS: "x-frame-options",
  HTTP2_HEADER_KEEP_ALIVE: "keep-alive",
  HTTP2_HEADER_PROXY_CONNECTION: "proxy-connection",
  HTTP2_HEADER_X_XSS_PROTECTION: "x-xss-protection",
  HTTP2_HEADER_ALT_SVC: "alt-svc",
  HTTP2_HEADER_CONTENT_SECURITY_POLICY: "content-security-policy",
  HTTP2_HEADER_EARLY_DATA: "early-data",
  HTTP2_HEADER_EXPECT_CT: "expect-ct",
  HTTP2_HEADER_ORIGIN: "origin",
  HTTP2_HEADER_PURPOSE: "purpose",
  HTTP2_HEADER_TIMING_ALLOW_ORIGIN: "timing-allow-origin",
  HTTP2_HEADER_X_FORWARDED_FOR: "x-forwarded-for",
  HTTP2_HEADER_PRIORITY: "priority",
  HTTP2_HEADER_ACCEPT_CHARSET: "accept-charset",
  HTTP2_HEADER_ACCESS_CONTROL_MAX_AGE: "access-control-max-age",
  HTTP2_HEADER_ALLOW: "allow",
  HTTP2_HEADER_CONTENT_LANGUAGE: "content-language",
  HTTP2_HEADER_CONTENT_LOCATION: "content-location",
  HTTP2_HEADER_CONTENT_MD5: "content-md5",
  HTTP2_HEADER_CONTENT_RANGE: "content-range",
  HTTP2_HEADER_DNT: "dnt",
  HTTP2_HEADER_EXPECT: "expect",
  HTTP2_HEADER_EXPIRES: "expires",
  HTTP2_HEADER_FROM: "from",
  HTTP2_HEADER_IF_MATCH: "if-match",
  HTTP2_HEADER_IF_UNMODIFIED_SINCE: "if-unmodified-since",
  HTTP2_HEADER_MAX_FORWARDS: "max-forwards",
  HTTP2_HEADER_PREFER: "prefer",
  HTTP2_HEADER_PROXY_AUTHENTICATE: "proxy-authenticate",
  HTTP2_HEADER_PROXY_AUTHORIZATION: "proxy-authorization",
  HTTP2_HEADER_REFRESH: "refresh",
  HTTP2_HEADER_RETRY_AFTER: "retry-after",
  HTTP2_HEADER_TRAILER: "trailer",
  HTTP2_HEADER_TK: "tk",
  HTTP2_HEADER_VIA: "via",
  HTTP2_HEADER_WARNING: "warning",
  HTTP2_HEADER_WWW_AUTHENTICATE: "www-authenticate",
  HTTP2_HEADER_HTTP2_SETTINGS: "http2-settings",
  HTTP2_METHOD_ACL: "ACL",
  HTTP2_METHOD_BASELINE_CONTROL: "BASELINE-CONTROL",
  HTTP2_METHOD_BIND: "BIND",
  HTTP2_METHOD_CHECKIN: "CHECKIN",
  HTTP2_METHOD_CHECKOUT: "CHECKOUT",
  HTTP2_METHOD_CONNECT: "CONNECT",
  HTTP2_METHOD_COPY: "COPY",
  HTTP2_METHOD_DELETE: "DELETE",
  HTTP2_METHOD_GET: "GET",
  HTTP2_METHOD_HEAD: "HEAD",
  HTTP2_METHOD_LABEL: "LABEL",
  HTTP2_METHOD_LINK: "LINK",
  HTTP2_METHOD_LOCK: "LOCK",
  HTTP2_METHOD_MERGE: "MERGE",
  HTTP2_METHOD_MKACTIVITY: "MKACTIVITY",
  HTTP2_METHOD_MKCALENDAR: "MKCALENDAR",
  HTTP2_METHOD_MKCOL: "MKCOL",
  HTTP2_METHOD_MKREDIRECTREF: "MKREDIRECTREF",
  HTTP2_METHOD_MKWORKSPACE: "MKWORKSPACE",
  HTTP2_METHOD_MOVE: "MOVE",
  HTTP2_METHOD_OPTIONS: "OPTIONS",
  HTTP2_METHOD_ORDERPATCH: "ORDERPATCH",
  HTTP2_METHOD_PATCH: "PATCH",
  HTTP2_METHOD_POST: "POST",
  HTTP2_METHOD_PRI: "PRI",
  HTTP2_METHOD_PROPFIND: "PROPFIND",
  HTTP2_METHOD_PROPPATCH: "PROPPATCH",
  HTTP2_METHOD_PUT: "PUT",
  HTTP2_METHOD_REBIND: "REBIND",
  HTTP2_METHOD_REPORT: "REPORT",
  HTTP2_METHOD_SEARCH: "SEARCH",
  HTTP2_METHOD_TRACE: "TRACE",
  HTTP2_METHOD_UNBIND: "UNBIND",
  HTTP2_METHOD_UNCHECKOUT: "UNCHECKOUT",
  HTTP2_METHOD_UNLINK: "UNLINK",
  HTTP2_METHOD_UNLOCK: "UNLOCK",
  HTTP2_METHOD_UPDATE: "UPDATE",
  HTTP2_METHOD_UPDATEREDIRECTREF: "UPDATEREDIRECTREF",
  HTTP2_METHOD_VERSION_CONTROL: "VERSION-CONTROL",
  HTTP_STATUS_CONTINUE: 100,
  HTTP_STATUS_SWITCHING_PROTOCOLS: 101,
  HTTP_STATUS_PROCESSING: 102,
  HTTP_STATUS_EARLY_HINTS: 103,
  HTTP_STATUS_OK: 200,
  HTTP_STATUS_CREATED: 201,
  HTTP_STATUS_ACCEPTED: 202,
  HTTP_STATUS_NON_AUTHORITATIVE_INFORMATION: 203,
  HTTP_STATUS_NO_CONTENT: 204,
  HTTP_STATUS_RESET_CONTENT: 205,
  HTTP_STATUS_PARTIAL_CONTENT: 206,
  HTTP_STATUS_MULTI_STATUS: 207,
  HTTP_STATUS_ALREADY_REPORTED: 208,
  HTTP_STATUS_IM_USED: 226,
  HTTP_STATUS_MULTIPLE_CHOICES: 300,
  HTTP_STATUS_MOVED_PERMANENTLY: 301,
  HTTP_STATUS_FOUND: 302,
  HTTP_STATUS_SEE_OTHER: 303,
  HTTP_STATUS_NOT_MODIFIED: 304,
  HTTP_STATUS_USE_PROXY: 305,
  HTTP_STATUS_TEMPORARY_REDIRECT: 307,
  HTTP_STATUS_PERMANENT_REDIRECT: 308,
  HTTP_STATUS_BAD_REQUEST: 400,
  HTTP_STATUS_UNAUTHORIZED: 401,
  HTTP_STATUS_PAYMENT_REQUIRED: 402,
  HTTP_STATUS_FORBIDDEN: 403,
  HTTP_STATUS_NOT_FOUND: 404,
  HTTP_STATUS_METHOD_NOT_ALLOWED: 405,
  HTTP_STATUS_NOT_ACCEPTABLE: 406,
  HTTP_STATUS_PROXY_AUTHENTICATION_REQUIRED: 407,
  HTTP_STATUS_REQUEST_TIMEOUT: 408,
  HTTP_STATUS_CONFLICT: 409,
  HTTP_STATUS_GONE: 410,
  HTTP_STATUS_LENGTH_REQUIRED: 411,
  HTTP_STATUS_PRECONDITION_FAILED: 412,
  HTTP_STATUS_PAYLOAD_TOO_LARGE: 413,
  HTTP_STATUS_URI_TOO_LONG: 414,
  HTTP_STATUS_UNSUPPORTED_MEDIA_TYPE: 415,
  HTTP_STATUS_RANGE_NOT_SATISFIABLE: 416,
  HTTP_STATUS_EXPECTATION_FAILED: 417,
  HTTP_STATUS_TEAPOT: 418,
  HTTP_STATUS_MISDIRECTED_REQUEST: 421,
  HTTP_STATUS_UNPROCESSABLE_ENTITY: 422,
  HTTP_STATUS_LOCKED: 423,
  HTTP_STATUS_FAILED_DEPENDENCY: 424,
  HTTP_STATUS_TOO_EARLY: 425,
  HTTP_STATUS_UPGRADE_REQUIRED: 426,
  HTTP_STATUS_PRECONDITION_REQUIRED: 428,
  HTTP_STATUS_TOO_MANY_REQUESTS: 429,
  HTTP_STATUS_REQUEST_HEADER_FIELDS_TOO_LARGE: 431,
  HTTP_STATUS_UNAVAILABLE_FOR_LEGAL_REASONS: 451,
  HTTP_STATUS_INTERNAL_SERVER_ERROR: 500,
  HTTP_STATUS_NOT_IMPLEMENTED: 501,
  HTTP_STATUS_BAD_GATEWAY: 502,
  HTTP_STATUS_SERVICE_UNAVAILABLE: 503,
  HTTP_STATUS_GATEWAY_TIMEOUT: 504,
  HTTP_STATUS_HTTP_VERSION_NOT_SUPPORTED: 505,
  HTTP_STATUS_VARIANT_ALSO_NEGOTIATES: 506,
  HTTP_STATUS_INSUFFICIENT_STORAGE: 507,
  HTTP_STATUS_LOOP_DETECTED: 508,
  HTTP_STATUS_BANDWIDTH_LIMIT_EXCEEDED: 509,
  HTTP_STATUS_NOT_EXTENDED: 510,
  HTTP_STATUS_NETWORK_AUTHENTICATION_REQUIRED: 511,
};

/** nghttp2 错误码 → 名字（与 Node v24 binding 的 `nameForErrorCode` 一致，按码值索引）。 */
const HTTP2_ERROR_CODE_NAMES: readonly string[] = [
  "NGHTTP2_NO_ERROR",
  "NGHTTP2_PROTOCOL_ERROR",
  "NGHTTP2_INTERNAL_ERROR",
  "NGHTTP2_FLOW_CONTROL_ERROR",
  "NGHTTP2_SETTINGS_TIMEOUT",
  "NGHTTP2_STREAM_CLOSED",
  "NGHTTP2_FRAME_SIZE_ERROR",
  "NGHTTP2_REFUSED_STREAM",
  "NGHTTP2_CANCEL",
  "NGHTTP2_COMPRESSION_ERROR",
  "NGHTTP2_CONNECT_ERROR",
  "NGHTTP2_ENHANCE_YOUR_CALM",
  "NGHTTP2_INADEQUATE_SECURITY",
  "NGHTTP2_HTTP_1_1_REQUIRED",
];

/** `setCallbackFunctions` 的记录（core 在加载期注册；真跑帧循环才会用）。 */
let http2CallbackFunctions: readonly unknown[] = [];

function createHttp2Binding(): Record<string, unknown> {
  const unsupported = (what: string): never =>
    featureUnavailable(
      `HTTP/2 ${what}`,
      "no nghttp2/HTTP/2 frame implementation in the browser Worker",
      "node:http2 can only be loaded; use the HTTP/1.1 bridge",
    );

  class Http2Session {
    constructor(_type?: unknown) {
      void _type;
      unsupported("session setup (binding.Http2Session)");
    }
  }
  class Http2StreamHandle {
    constructor(_session?: unknown, _id?: unknown) {
      void _session;
      void _id;
      unsupported("stream setup (binding.Http2Stream)");
    }
  }

  return {
    constants: HTTP2_BINDING_CONSTANTS,
    // 以下 typed array 是 core/util 在库里读写 settings/options/状态的地方；
    // 加载期只要求存在，真发帧前就会被上面的 unsupported 拦住。
    settingsBuffer: new Uint32Array(29),
    optionsBuffer: new Uint32Array(14),
    sessionState: new Float64Array(9),
    streamState: new Float64Array(6),
    streamStats: new Float64Array(6),
    sessionStats: new Float64Array(9),
    kBitfield: 0,
    kSessionPriorityListenerCount: 1,
    kSessionFrameErrorListenerCount: 2,
    kSessionMaxInvalidFrames: 4,
    kSessionMaxRejectedStreams: 8,
    kSessionUint8FieldCount: 12,
    kSessionHasRemoteSettingsListeners: 0,
    kSessionRemoteSettingsIsUpToDate: 1,
    kSessionHasPingListeners: 2,
    kSessionHasAltsvcListeners: 3,
    nghttp2ErrorString: (code: number): string => `nghttp2 error ${String(code)}`,
    refreshDefaultSettings: () =>
      unsupported("刷新默认 settings（binding.refreshDefaultSettings）"),
    packSettings: () => unsupported("打包 settings（binding.packSettings）"),
    setCallbackFunctions: (...callbacks: unknown[]): void => {
      http2CallbackFunctions = callbacks;
      void http2CallbackFunctions;
    },
    nameForErrorCode: HTTP2_ERROR_CODE_NAMES,
    Http2Session,
    Http2Stream: Http2StreamHandle,
  };
}
