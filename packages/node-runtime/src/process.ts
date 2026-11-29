/**
 * `process` 全局的最小实现：Node 运行时真正需要的字段（版本、平台、cwd、argv、stdio、
 * nextTick、hrtime、事件方法）。真实 pid/cwd/stdout 等宿主能力由调用方注入。
 */

export interface ProcessHost {
  /** 报告的 Node 版本（与 lib bundle 一致）。 */
  readonly version: string;
  /** `process.getBuiltinModule(id)`：按需加载内建模块（Node 24 的 API）。 */
  readonly getBuiltinModule?: (id: string) => unknown;
  readonly platform?: string;
  readonly arch?: string;
  readonly pid?: number;
  /** 线程号（主线程 0）；线程 Worker 里由装配方给真实值。 */
  readonly threadId?: number;
  /** 是否主线程（线程 Worker 里为 false；缺省 true，与真 Node 的主线程一致）。 */
  readonly isMainThread?: boolean;
  /**
   * `process.ppid`：guest 里的父进程 pid。
   *
   * 可选且允许 start 之后改：探针/单测没有 guest 进程表，子进程的 ppid 要到 start 帧才
   * 拿得到。缺省 0 与真 Node 在 pid 1 时的语义一致，不伪造一个 guest 内核 pid。
   */
  readonly ppid?: number;
  /**
   * 动态的 guest 用户身份（`process.getuid/geteuid/getgid/getegid`）。
   *
   * 必须是 getter：子进程的 uid/gid 在 start 帧里才有，而脚本在 start 之后才执行。
   * 没有 guest 身份时不传，如实报 0（与没有 setuid 的容器里 uid 0 一致）。
   */
  readonly identity?: () => {
    readonly uid: number;
    readonly gid: number;
    readonly euid: number;
    readonly egid: number;
  };
  readonly cwd?: () => string;
  readonly execPath?: string;
  readonly env?: Record<string, string | undefined>;
  readonly argv?: string[];
  readonly stdout?: {
    write(chunk: string | Uint8Array): unknown;
    isTTY?: boolean;
    columns?: number;
  };
  readonly stderr?: {
    write(chunk: string | Uint8Array): unknown;
    isTTY?: boolean;
    columns?: number;
  };
  /**
   * `process.kill(pid, signal)` 的真实实现（guest 侧由 VM 进程宿主提供）。
   *
   * 不传时返回 true：Node 探针与单测没有 guest 进程可杀，不能因为它们没有 kill 宿主就失败。
   */
  readonly kill?: (pid: number, signal?: number | string) => boolean;
}

type Listener = (...args: unknown[]) => void;

/** 一条注册：`fn` 是实际派发的函数（once 是 wrapper），`original` 是调用方传进来的那个。 */
interface ListenerEntry {
  readonly fn: Listener;
  readonly original: Listener;
}

export interface ProcessShim {
  /** Node 24 的 `process.getBuiltinModule(id)`。 */
  getBuiltinModule(id: string): unknown;
  /** 诊断报告：浏览器里没有 V8 诊断，给一个最小的只读形状。 */
  report: {
    getReport(): unknown;
    writeReport(): string;
    directory: string;
    filename: string;
    compact: boolean;
    signal: string;
    reportOnFatalError: boolean;
    reportOnSignal: boolean;
    reportOnUncaughtException: boolean;
  };
  version: string;
  versions: Record<string, string>;
  platform: string;
  arch: string;
  pid: number;
  ppid: number;
  threadId: number;
  isMainThread: boolean;
  /** guest 里的真实 uid/gid（见 {@link ProcessHost.identity}；没有 guest 身份时为 0）。 */
  getuid(): number;
  geteuid(): number;
  getgid(): number;
  getegid(): number;
  execPath: string;
  execArgv: string[];
  argv: string[];
  env: Record<string, string | undefined>;
  exitCode: number | undefined;
  title: string;
  cwd(): string;
  chdir(directory: string): void;
  /** Node 语义：无参返回当前掩码，带参设置并返回旧值（数字或八进制字符串）。 */
  umask(mask?: number | string): number;
  nextTick(callback: (...args: unknown[]) => void, ...args: unknown[]): void;
  hrtime: ((previous?: [number, number]) => [number, number]) & { bigint(): bigint };
  uptime(): number;
  memoryUsage(): { rss: number; heapTotal: number; heapUsed: number; external: number };
  cpuUsage(): { user: number; system: number };
  stdout: unknown;
  stderr: unknown;
  stdin: unknown;
  on(event: string, listener: Listener): ProcessShim;
  once(event: string, listener: Listener): ProcessShim;
  off(event: string, listener: Listener): ProcessShim;
  emit(event: string, ...args: unknown[]): boolean;
  listenerCount(event: string): number;
  addListener(event: string, listener: Listener): ProcessShim;
  removeListener(event: string, listener: Listener): ProcessShim;
  removeAllListeners(event?: string): ProcessShim;
  prependListener(event: string, listener: Listener): ProcessShim;
  listeners(event: string): Listener[];
  setMaxListeners(count: number): ProcessShim;
  getMaxListeners(): number;
  emitWarning(warning: string | Error, ...rest: unknown[]): void;
  reallyExit(code?: number): never;
  exit(code?: number): never;
  kill(pid: number, signal?: number | string): boolean;
  binding(): never;
  [key: string]: unknown;
}

const NOOP_STREAM = {
  write(): boolean {
    return true;
  },
  isTTY: false,
  columns: 80,
};

/** 宿主 stdout/stderr 的最小形状（浏览器 Worker 里是启动器/子进程帧的 sink）。 */
interface StdioSinkLike {
  write(chunk: string | Uint8Array): unknown;
  isTTY?: boolean;
  columns?: number;
}

/**
 * 把宿主 sink 包成 `process.stdout` / `process.stderr` 的 Node 形状。
 *
 * Node 的写接口是 `write(chunk[, encoding][, callback])`，回调必须被调用（且是异步的）：
 * `await new Promise(resolve => stderr.write(text, cb))` 这类失败路径会一直等下去。
 * 另外 Node 代码会读 `isTTY`/`columns` 决定颜色与折行；没有真实终端时如实给 false/80。
 */
function createStdio(sink: StdioSinkLike | undefined, fd: 1 | 2): unknown {
  const write = (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    // write(chunk, cb) 与 write(chunk, encoding, cb)：只认最后一个函数参数。
    const last = rest.at(-1);
    const callback =
      typeof last === "function" ? (last as (error?: Error | null) => void) : undefined;
    const settle = (error?: Error): void => {
      if (callback === undefined) return;
      // Node 的 Writable 回调总在写入之后异步触发；用 microtask 保持同一时序。
      queueMicrotask(() => {
        callback(error ?? null);
      });
    };
    if (sink === undefined) {
      settle();
      return true;
    }
    try {
      const result = sink.write(chunk);
      if (
        result !== null &&
        typeof result === "object" &&
        typeof (result as PromiseLike<unknown>).then === "function"
      ) {
        void (result as Promise<unknown>).then(
          () => {
            settle();
          },
          (error: unknown) => {
            settle(error instanceof Error ? error : new Error(String(error)));
          },
        );
      } else {
        settle();
      }
      return result !== false;
    } catch (error) {
      if (callback === undefined) throw error;
      settle(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  };
  // 真实 Node 的 stdout/stderr 是 Writable 流：pnpm 10 在启动时就
  // `process.stdout.on("error", …)`（EPIPE 处理），没有 `.on` 直接 TypeError。
  // 这里补最小 EventEmitter 面（write 仍是同步 sink）；pipe/异常 backpressure 不在内。
  const stdioListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const stdioOn = (event: string, listener: (...args: unknown[]) => void): unknown => {
    const set = stdioListeners.get(event) ?? new Set();
    set.add(listener);
    stdioListeners.set(event, set);
    return stdio;
  };
  const stdioOff = (event: string, listener: (...args: unknown[]) => void): unknown => {
    stdioListeners.get(event)?.delete(listener);
    return stdio;
  };
  const stdio = {
    fd,
    write,
    writable: true,
    destroyed: false,
    // 浏览器 Worker 没有终端：如实报 false（不假装能开 TTY）。
    isTTY: sink?.isTTY ?? false,
    columns: sink?.columns ?? 80,
    rows: 24,
    getColorDepth: () => 1,
    hasColors: () => false,
    _isStdio: true,
    on: stdioOn,
    addListener: stdioOn,
    once(event: string, listener: (...args: unknown[]) => void): unknown {
      const wrapped = (...args: unknown[]): void => {
        stdioOff(event, wrapped);
        listener(...args);
      };
      return stdioOn(event, wrapped);
    },
    off: stdioOff,
    removeListener: stdioOff,
    removeAllListeners(event?: string): unknown {
      if (event === undefined) stdioListeners.clear();
      else stdioListeners.delete(event);
      return stdio;
    },
    listenerCount: (event: string): number => stdioListeners.get(event)?.size ?? 0,
    emit(event: string, ...args: unknown[]): boolean {
      const set = stdioListeners.get(event);
      if (set === undefined) return false;
      for (const listener of [...set]) listener(...args);
      return true;
    },
  };
  // TTY 的光标 API（`tty.WriteStream`）：sink 是真的 pty 流时转发过去。
  // 为什么必须有：npm 的进度条（Display 里的 Progress）在 `isTTY` 时**直接调用**
  // `stderr.cursorTo` / `clearLine`；缺了就是 "cursorTo is not a function"，
  // 整个 npm CLI 崩在输出层（用户只看到 "Exit handler never called!"）。
  const ttySink = sink as unknown as Record<string, unknown> | undefined;
  if (ttySink !== undefined && ttySink.isTTY === true) {
    for (const name of [
      "cursorTo",
      "moveCursor",
      "clearLine",
      "clearScreenDown",
      "getWindowSize",
    ] as const) {
      const method = ttySink[name];
      if (typeof method === "function") {
        (stdio as unknown as Record<string, unknown>)[name] = method.bind(ttySink);
      }
    }
  }
  return stdio;
}

export function createProcess(host: ProcessHost): ProcessShim {
  const listeners = new Map<string, ListenerEntry[]>();
  const started = performance.now();
  let cwd = host.cwd?.() ?? "/";
  // 浏览器/guest 里没有"进程 umask"：这里只维护 process.umask() 的值（pnpm 读它来
  // 推导默认 umask 配置）。实际落盘的权限位仍由 guest 内核/capd 的 umask 决定，
  // 所以业务看到的是"读得到、设置值只影响 JS 侧"——不要把它当成安全边界。
  let umaskValue = 0o022;
  // `internal/tty` 读 `TERM` 判断颜色深度；没有它会 split(undefined) 直接崩。
  const env: Record<string, string | undefined> = {
    TERM: "dumb",
    // 浏览器里没有系统临时目录；`/tmp` 由 VM（capd）提供。
    TMPDIR: "/tmp",
    TEMP: "/tmp",
    TMP: "/tmp",
    ...(host.env ?? {}),
  };

  /** 取某事件的监听器数组（不存在时新建并登记）。 */
  const listOf = (event: string): ListenerEntry[] => {
    const list = listeners.get(event) ?? [];
    listeners.set(event, list);
    return list;
  };

  /** 按原始函数删除（Node 的 `off(event, original)` 也要能删掉 once 的 wrapper）。 */
  const removeEntry = (event: string, listener: Listener): boolean => {
    const list = listeners.get(event);
    if (list === undefined) return false;
    const index = list.findIndex((entry) => entry.original === listener || entry.fn === listener);
    if (index < 0) return false;
    list.splice(index, 1);
    if (list.length === 0) listeners.delete(event);
    return true;
  };

  const add = (event: string, listener: Listener, once = false, prepend = false): ProcessShim => {
    // 与既有实现一致：同一函数重复注册只保留一个（Node 会保留多份，但这里避免重复触发）。
    removeEntry(event, listener);
    let entry: ListenerEntry;
    const fn: Listener = once
      ? (...args: unknown[]) => {
          removeEntry(event, listener);
          listener(...args);
        }
      : listener;
    entry = { fn, original: listener };
    const list = listOf(event);
    if (prepend) list.unshift(entry);
    else list.push(entry);
    return process;
  };

  const process: ProcessShim = {
    report: {
      getReport: () => ({
        header: {
          nodejsVersion: host.version,
          arch: host.arch ?? "arm64",
          platform: host.platform ?? "linux",
        },
      }),
      writeReport: () => {
        throw Object.assign(new Error("process.report.writeReport is not available"), {
          code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
        });
      },
      directory: "",
      filename: "",
      compact: false,
      signal: "SIGUSR2",
      reportOnFatalError: false,
      reportOnSignal: false,
      reportOnUncaughtException: false,
    },
    getBuiltinModule(id: string): unknown {
      if (host.getBuiltinModule === undefined) {
        throw Object.assign(new Error("process.getBuiltinModule is not available"), {
          code: "ERR_UNKNOWN_BUILTIN_MODULE",
        });
      }
      return host.getBuiltinModule(id);
    },
    // 真实 Node 的 `process.version` 带 `v` 前缀（`v24.22.3`），`process.versions.node`
    // 不带。宿主传进来的 index.version 是"24.22.3"；pnpm 的 bin 直接
    // `process.version.slice(1).split(".")` 解析主次版本，少了 `v` 会读成 `4.22.3` 并以
    // "requires at least Node.js v22.13" 退出。这里统一补前缀，调用方传 "v24.22.3" 时保持原样。
    version: host.version.startsWith("v") ? host.version : `v${host.version}`,
    features: {
      inspector: false,
      debug: false,
      uv: true,
      ipv6: true,
      tls: true,
      tls_alpn: true,
      tls_sni: true,
      tls_ocsp: true,
      tls_psk: true,
      openssl_is_boringssl: false,
      crypto: true,
      cached_builtins: false,
    },
    // 版本元数据：与仓库钉住的 Node 24.22.3 的 `process.versions` 逐字段一致。
    //
    // 这些字段是**能力探测面**，不是装饰：koffi 的 `detectPlatform()` 读
    // `process.versions.napi`、原生包按 `modules`/`napi` 判断 ABI，缺字段会被误诊断成
    // "引擎版本不受支持"（正确结果应是 ERR_DLOPEN_FAILED）。它们只描述"我们声称兼容的 Node 版本"，
    // 不代表浏览器里真有对应实现：zlib/uv/undici 是纯 JS 替身，原生 addon 仍加载不了。
    //
    // 有意**不**报 `amaro`（`internal/util` 的 assertTypeScript() 只看它，报了会放行到后面
    // 才失败）与 `sqlite`（没有 internalBinding('sqlite')，上游按它决定要不要跑 SQLite 用例）。
    versions: {
      // `process.versions.node` 与 `process.version` 不同：不带 `v`（Node 的真实约定）。
      node: host.version.startsWith("v") ? host.version.slice(1) : host.version,
      acorn: "8.18.0",
      ada: "4.0.0",
      ares: "1.34.9",
      brotli: "1.2.1",
      cldr: "48.0",
      icu: "78.3",
      llhttp: "9.4.4",
      merve: "1.2.2",
      // Node 24 的 ABI（原生 addon 兼容性判断）。
      modules: "137",
      // Node-API 版本：koffi 等原生包据此判断引擎是否受支持。
      napi: "10",
      nbytes: "0.1.4",
      ncrypto: "0.0.1",
      nghttp2: "1.70.0",
      nghttp3: "",
      ngtcp2: "",
      // 我们不用 Node 的 OpenSSL 实现（crypto 由 crypto-shim 提供），但 Node 自己的
      // `assertCrypto()` 只看这个字段；没有它，任何 import `node:crypto` 的包都会直接报
      // "not compiled with OpenSSL crypto support"。值随 pinned Node 走（3.5.9），
      // internal/tls 的 OpenSSL 版本分支也只解析 major/minor，不影响行为。
      openssl: "3.5.9",
      simdjson: "4.6.11",
      simdutf: "6.4.0",
      tz: "2026e",
      undici: "7.30.2",
      unicode: "17.0",
      uv: "1.52.1",
      uvwasi: "0.0.23",
      v8: "13.6.233.17-node.63",
      zlib: "1.3.2.1-motley-285e94b",
      zstd: "1.5.7",
    },
    platform: host.platform ?? "linux",
    arch: host.arch ?? "arm64",
    pid: host.pid ?? 1,
    ppid: host.ppid ?? 0,
    threadId: host.threadId ?? 0,
    isMainThread: host.isMainThread ?? true,
    getuid: () => host.identity?.().uid ?? 0,
    geteuid: () => host.identity?.().euid ?? 0,
    getgid: () => host.identity?.().gid ?? 0,
    getegid: () => host.identity?.().egid ?? 0,
    execPath: host.execPath ?? "/usr/bin/node",
    execArgv: [],
    argv: host.argv ?? ["/usr/bin/node"],
    env,
    exitCode: undefined,
    title: "node",
    cwd: () => cwd,
    chdir: (directory: string) => {
      cwd = directory;
    },
    umask: (mask?: number | string): number => {
      const previous = umaskValue;
      if (mask === undefined) return previous;
      let next: number;
      if (typeof mask === "string") {
        next = Number.parseInt(mask, 8);
        if (!Number.isFinite(next)) {
          throw Object.assign(new TypeError(`The argument 'mask' must be a number or a string`), {
            code: "ERR_INVALID_ARG_TYPE",
          });
        }
      } else if (typeof mask === "number") {
        next = mask;
      } else {
        throw Object.assign(new TypeError(`The argument 'mask' must be a number or a string`), {
          code: "ERR_INVALID_ARG_TYPE",
        });
      }
      if (!Number.isInteger(next) || next < 0 || next > 0o777) {
        throw Object.assign(
          new RangeError(`The argument 'mask' is out of range. Received ${String(mask)}`),
          {
            code: "ERR_OUT_OF_RANGE",
          },
        );
      }
      umaskValue = next;
      return previous;
    },
    nextTick: (callback, ...args) => {
      queueMicrotask(() => callback(...args));
    },
    hrtime: Object.assign(
      (previous?: [number, number]): [number, number] => {
        const ns = BigInt(Math.round(performance.now() * 1e6));
        let seconds = Number(ns / 1_000_000_000n);
        let nanos = Number(ns % 1_000_000_000n);
        if (previous !== undefined) {
          seconds -= previous[0];
          nanos -= previous[1];
          if (nanos < 0) {
            seconds -= 1;
            nanos += 1e9;
          }
        }
        return [seconds, nanos];
      },
      {
        bigint: (): bigint => BigInt(Math.round(performance.now() * 1e6)),
      },
    ),
    uptime: () => (performance.now() - started) / 1000,
    memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0 }),
    cpuUsage: () => ({ user: 0, system: 0 }),
    stdout: createStdio(host.stdout, 1),
    stderr: createStdio(host.stderr, 2),
    stdin: NOOP_STREAM,
    on: (event, listener) => add(event, listener),
    once: (event, listener) => add(event, listener, true),
    off: (event, listener) => {
      removeEntry(event, listener);
      return process;
    },
    emit: (event, ...args) => {
      const list = listeners.get(event);
      if (list === undefined || list.length === 0) return false;
      // 复制一份：监听器里增删不影响本轮派发（Node 的语义）。
      for (const entry of [...list]) entry.fn(...args);
      return true;
    },
    listenerCount: (event) => listeners.get(event)?.length ?? 0,
    addListener: (event, listener) => add(event, listener),
    removeListener: (event, listener) => {
      removeEntry(event, listener);
      return process;
    },
    removeAllListeners: (event) => {
      if (event === undefined) listeners.clear();
      else listeners.delete(event);
      return process;
    },
    prependListener: (event, listener) => add(event, listener, false, true),
    listeners: (event) => (listeners.get(event) ?? []).map((entry) => entry.original),
    setMaxListeners: () => process,
    getMaxListeners: () => 10,
    emitWarning: (warning) => {
      const text = warning instanceof Error ? warning.message : String(warning);
      console.warn(`[node] ${text}`);
    },
    reallyExit: (code?: number): never => {
      // 子进程宿主（runtime-host / capd）要能把退出码映射成真实 exit code 与 shell 的 $?。
      const exitCode = code ?? 0;
      throw Object.assign(new Error(`process.reallyExit(${String(exitCode)})`), {
        code: "ERR_PROCESS_EXIT",
        exitCode,
      });
    },
    exit: (code?: number): never => {
      const exitCode = code ?? 0;
      throw Object.assign(new Error(`process.exit(${String(exitCode)})`), {
        code: "ERR_PROCESS_EXIT",
        exitCode,
      });
    },
    kill: (pid: number, signal?: number | string): boolean => {
      // 没有宿主进程表时返回 true（不伪造"杀掉了"）：真宿主可杀，探针/单测没有 guest 进程。
      // 浏览器里 bootstrap 注入真实的 `kill` 实现（见 process-vm.ts 的进程宿主）。
      if (host.kill !== undefined) return host.kill(pid, signal);
      return true;
    },
    binding: (): never => {
      throw Object.assign(
        new Error("process.binding is not available: this is a browser Node shim"),
        {
          code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
        },
      );
    },
  };

  return process;
}
