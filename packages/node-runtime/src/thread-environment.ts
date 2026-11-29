/**
 * 线程模式下的 `process` 与环境继承。
 *
 * 浏览器里的 Node 线程是**同进程的另一个 Worker**：pid/ppid/平台/版本/环境都与主运行
 * 时相同，唯一不同的是 `threadId`/`isMainThread`，且 `process.exit()` 只退出线程。
 * 这里给出最小的、显式的线程 `process` 面（不伪造信号/进程组能力）。
 */

/** 线程从主运行时继承的 `process` 数据面（只读快照 + 少量委托）。 */
export interface ThreadProcessSource {
  readonly pid: number;
  readonly ppid: number;
  readonly platform: string;
  readonly arch: string;
  readonly versions: Readonly<Record<string, string>>;
  readonly env: Record<string, string | undefined>;
  readonly argv: readonly string[];
  readonly execArgv: readonly string[];
  cwd(): string;
  chdir(directory: string): void;
  readonly release: Readonly<Record<string, string>>;
  readonly features?: Readonly<Record<string, unknown>>;
}

/** 线程 `process.exit()` 的内部信号（线程退出 ≠ 进程退出）。 */
export class ThreadExitSignal extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`thread exited with code ${String(code)}`);
    this.name = "ThreadExitSignal";
    this.code = code;
  }
}

export interface ThreadProcessOptions {
  readonly source: ThreadProcessSource;
  /** 线程号（同一进程内唯一，1 起；主线程是 0）。 */
  readonly threadId: number;
  /** 线程私有的环境变量覆盖（Node 的 `Worker({env})` 语义：与父环境合并）。 */
  readonly envOverrides?: Readonly<Record<string, string | undefined>>;
  /** 线程私有的 execArgv（`Worker({execArgv})`）。 */
  readonly execArgv?: readonly string[];
}

export interface ThreadProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly threadId: number;
  readonly isMainThread: false;
  readonly platform: string;
  readonly arch: string;
  readonly versions: Readonly<Record<string, string>>;
  readonly env: Record<string, string | undefined>;
  readonly argv: readonly string[];
  readonly execArgv: readonly string[];
  readonly release: Readonly<Record<string, string>>;
  readonly features?: Readonly<Record<string, unknown>>;
  cwd(): string;
  chdir(directory: string): void;
  exit(code?: number): never;
}

/** 校验来源里的关键字段：缺了就 EINVAL，不做"猜一个默认值"的静默降级。 */
function assertSource(source: ThreadProcessSource): void {
  const invalid = (detail: string): never => {
    throw Object.assign(new Error(`invalid thread process source: ${detail}`), { code: "EINVAL" });
  };
  if (!Number.isInteger(source.pid) || source.pid <= 0) invalid("pid must be a positive integer");
  if (!Number.isInteger(source.ppid) || source.ppid < 0)
    invalid("ppid must be a non-negative integer");
  if (typeof source.platform !== "string" || source.platform === "") invalid("platform is empty");
  if (typeof source.arch !== "string" || source.arch === "") invalid("arch is empty");
  if (typeof source.cwd !== "function") invalid("cwd must be a function");
  if (typeof source.chdir !== "function") invalid("chdir must be a function");
}

/**
 * 造线程的 `process`：
 * - `pid`/`ppid` 与主运行时相同（线程不是进程）；
 * - `threadId` 是新的，`isMainThread` 恒为 false；
 * - `env` 是父环境 + 线程覆盖的**副本**（改它不影响父运行时）；
 * - `exit()` 抛 {@link ThreadExitSignal}，由线程入口捕获后以退出帧结束线程。
 */
export function createThreadProcess(options: ThreadProcessOptions): ThreadProcess {
  const { source } = options;
  assertSource(source);
  if (!Number.isInteger(options.threadId) || options.threadId <= 0) {
    throw Object.assign(
      new Error(
        `invalid thread process: threadId must be a positive integer (got ${String(options.threadId)})`,
      ),
      { code: "EINVAL" },
    );
  }
  const env: Record<string, string | undefined> = {
    ...source.env,
    ...(options.envOverrides ?? {}),
  };
  const execArgv = [...(options.execArgv ?? source.execArgv)];
  const process: ThreadProcess = {
    pid: source.pid,
    ppid: source.ppid,
    threadId: options.threadId,
    isMainThread: false,
    platform: source.platform,
    arch: source.arch,
    versions: source.versions,
    env,
    argv: [...source.argv],
    execArgv,
    release: source.release,
    ...(source.features === undefined ? {} : { features: source.features }),
    cwd: () => source.cwd(),
    chdir: (directory: string) => source.chdir(directory),
    // 线程的 exit 只结束**线程**：抛信号给线程入口，绝不调用进程级 exit。
    exit(code = 0): never {
      throw new ThreadExitSignal(code);
    },
  };
  return process;
}

/** 线程环境（写进 init 帧的那一份）：不做任何隐式默认。 */
export interface ThreadEnvironmentInput {
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly execArgv: readonly string[];
  readonly pid: number;
  readonly hostId: string;
}

export function serializeThreadEnvironment(input: ThreadEnvironmentInput): ThreadEnvironmentInput {
  if (typeof input.cwd !== "string" || !input.cwd.startsWith("/")) {
    throw Object.assign(new Error("thread environment cwd must be an absolute guest path"), {
      code: "EINVAL",
    });
  }
  if (!Number.isInteger(input.pid) || input.pid <= 0) {
    throw Object.assign(new Error("thread environment pid must be a positive integer"), {
      code: "EINVAL",
    });
  }
  return {
    cwd: input.cwd,
    env: { ...input.env },
    execArgv: [...input.execArgv],
    pid: input.pid,
    hostId: input.hostId,
  };
}
