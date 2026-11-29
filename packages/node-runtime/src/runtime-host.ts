/**
 * 子 Node 运行时 Worker 的 supervisor（父侧）+ 帧协议 + 子侧引导：这里只定义帧编解码、
 * `createRuntimeHost`（spawn 由调用方注入）与 `startRuntimeChild`（子 Worker 端）。
 * Node 单测可以用假管道在一进程里把父子两端接起来，不需要浏览器。
 */
import type { LibIndex } from "./bundle.ts";
import { concatBytes, copyBytes } from "./bytes.ts";
import {
  createAsyncCapdFsHost,
  createCapdFsHost,
  type CapabilitySyncTransport,
} from "./fs-capd.ts";
import { attachFdTable, FdTable, fdTableOf, MAX_FD_TAG } from "./fs/fd-table.ts";
import { createCwdFsHost } from "./fs-cwd.ts";
import { mapFsPaths, type FsHost, type FsStats } from "./fs-host.ts";
import { createTreeLocalRoute } from "./fs-local-route.ts";
import {
  createOverlayFsHost,
  createTreeFsHost,
  normalizeAbsolute,
  parseTreeBlob,
  type FsAlias,
  type TreeVolume,
} from "./fs-tree.ts";
import { runEvalEntry, type RuntimeEvalSpec } from "./eval-entry.ts";
import { createNodeRuntime, type NodeRuntime } from "./index.ts";
import { ModuleLoader, type PathModule } from "./module-loader.ts";
import { type ExecResult, type ExecSpec, type ProcessHost } from "./process-capd.ts";
import { createVmProcessHost } from "./process-vm.ts";
import { createProcFsHost } from "./proc-fs.ts";

/** 帧协议版本：不兼容的改动必须改版本号，两端不同时升级时要能一眼看出来。 */
export const RUNTIME_HOST_VERSION = 1;

/** 子运行时挂载 `/opt/dsh` 的位置（与父进程、guest 的 9p 一致）。 */
const TREE_MOUNT = "/opt/dsh";
/**
 * 启动自检要读的文件。
 *
 * 不能用 `/opt/dsh/package.json`：镜像根目录**没有** package.json（只有 node_modules/
 * bin/ dshweb/），这个路径在真实树里必然 ENOENT。`dshweb/boot.sh` 是镜像启动层固定
 * 存在的文件（见 AGENTS §7.8），既能证明树读通了，也不会随 DSH 版本变。
 */
const TREE_PROBE_PATH = `${TREE_MOUNT}/dshweb/boot.sh`;
/** 子 Worker 的 capability lane 默认 data SAB：2 MiB（每进程一条，8 MiB×N 会吃光内存）。 */
const DEFAULT_CAPABILITY_DATA_BYTES = 2 * 1024 * 1024;
const DEFAULT_BOOT_TIMEOUT_MS = 15_000;
const DEFAULT_START_TIMEOUT_MS = 30_000;
/** `signal` 帧只是礼貌请求：子 Worker 可能正卡在 `Atomics.wait` 里收不到消息。 */
const DEFAULT_KILL_GRACE_MS = 10_000;
/**
 * 子进程 stdout/stderr 的初始信用窗口（字节）。
 *
 * 父进程把每帧转发给 guest，guest 的 `stdout.write` 被收下后回 credit；窗口用完时子
 * 侧把 Writable 的 write 回调挂起，背压沿 Node 流一路传回脚本。64 KiB = 4 × 16 KiB
 * 帧，够吃掉往返延迟又不会在内存里堆输出。
 */
const OUTPUT_WINDOW_BYTES = 64 * 1024;
/** 单帧输出/输入的最大字节数（与 guest 侧 kwtty 的 16 KiB 上限对齐）。 */
const MAX_OUTPUT_CHUNK = 16 * 1024;
const MAX_STDIN_CHUNK = 16 * 1024;

const encoder = new TextEncoder();

/**
 * transfer 列表里的条目：实际是 `ArrayBuffer` / `MessagePort`。
 *
 * 不从 DOM 取 `Transferable`/`MessagePort` 这几个全局类型：`packages/image` 的
 * tsconfig（lib 只有 ES2023）也会经 `src/index.ts` 编译到本文件，那边没有 DOM lib。
 * 所以这里用最小结构类型 / 不透明 `object`，把浏览器类型留在 app 壳里。
 */
export type RuntimeTransferable = object;

/** 只用到 `postMessage`/`close` 的端口形状（浏览器 MessagePort 与 Node 单测假端口都满足）。 */
export interface RuntimeMessagePort {
  postMessage(message: unknown, transfer?: RuntimeTransferable[]): void;
  close?(): void;
  /** 父侧/子侧都要能收消息（http/pty 这类附加通道是双向的）。 */
  onmessage?: ((event: RuntimeMessageEvent) => void) | null;
  start?(): void;
}

/** 消息事件的形状（不同 project 的 lib 集合不一致，不引用 DOM 的 MessageEvent）。 */
export interface RuntimeMessageEvent {
  readonly data: unknown;
}

// 帧类型。

/**
 * 子运行时可选能力：父侧决定、随 boot 帧下发的**纯数据**（boot 帧跨 Worker，函数传不过去）。
 * 子侧按这里的开关把已有的通用积木装起来（async fs / capd child_process / tree aliases / 附加端口）。
 */
export interface RuntimeChildFeatures {
  /** 额外诊断日志（默认关）。 */
  readonly diagnostics?: boolean;
  /** 模块解析用的树别名（DSH profile 的 `node_modules/<scope>` 软链路径等）。 */
  readonly treeAliases?: readonly {
    readonly from: string;
    readonly to: string;
  }[];
}

/** 父 → 子：一次性交付运行时资产与子进程自己的能力 lane。 */
export interface RuntimeBootFrame {
  readonly v: 1;
  readonly k: "boot";
  /** `node-runtime/index.json` 的解析结果（按值克隆，很小）。 */
  readonly index: LibIndex;
  /** Node 库 bundle 的 SAB（按引用共享，不 transfer）。 */
  readonly nodeLib: SharedArrayBuffer;
  /** `/opt/dsh` 树容器的 SAB（按引用共享，不 transfer）。 */
  readonly tree: SharedArrayBuffer;
  /** 父进程分配的 pid（子进程 `process.pid` 用它）。 */
  readonly pid: number;
  /**
   * fd 表的属主 tag（1..254）：运行时用它给 fd 编号的高 8 位打标。
   *
   * 每个子运行时一张表；tag 不同 → 误把别的运行时的 fd 传进来时查不到条目，
   * 得到确定性 `EBADF`，而不是读到另一个文件。缺省 1（单运行时/探针）。
   */
  readonly fdOwnerTag?: number;
  /** 子进程自己的 Broker 客户端端口（transfer）。 */
  readonly capPort?: RuntimeMessagePort;
  /** 预留给 fork 的 IPC 端口；v1 不建。 */
  readonly ipcPort?: RuntimeMessagePort;
  /** 可选能力开关。 */
  readonly features?: RuntimeChildFeatures;
  /**
   * 子进程 capability lane 的 data SAB 字节数。
   *
   * 它是**同一个 host 下所有子进程共用**的配置（在主进程/普通 node 命令之间不区分），
   * 由 RuntimeHostOptions.capabilityDataBytes 统一决定；子侧用它建自己的 SAB lane。
   * 默认 2 MiB：每个子进程一条独立 SAB，8 MiB × N 会白吃内存；同步 lane 的窗口是
   * capability 响应大小上限，不是 Node 能力差异。
   */
  readonly capLaneBytes?: number;
  /** rustls wasm 字节（父侧页面资产；可选）。 */
  readonly tlsWasm?: SharedArrayBuffer;
  /** 父侧 host 级外网配置（wisp servers + 可选 DoH）。 */
  readonly network?: {
    readonly servers: readonly string[];
    readonly doh?: string;
  };
  /**
   * 附加双向通道（name → 端口，transfer）：http/pty 这类帧通道。
   * 父侧通过 {@link RuntimeChild.channel} 拿回同一通道的另一端。
   */
  readonly channels?: Readonly<Record<string, RuntimeMessagePort>>;
}

/** 子 → 父：运行时起来了。 */
export interface RuntimeHelloFrame {
  readonly v: 1;
  readonly k: "hello";
  readonly pid: number;
  readonly nodeVersion: string;
  readonly ms: number;
  /**
   * 启动自检：从只读树读 {@link TREE_PROBE_PATH}（`/opt/dsh/dshweb/boot.sh`）的字节数。
   *
   * 没有树或读失败时为 `null` —— 子运行时的 fs 链要么真能用，要么如实说不能用；
   * 不能让父进程以为"hello 到了 = 文件系统好了"。
   */
  readonly treeProbeBytes: number | null;
}

/** 子 → 父：boot 失败（资产不对、树解析失败、capability 传输缺失…）。 */
export interface RuntimeBootFailFrame {
  readonly v: 1;
  readonly k: "boot-fail";
  readonly message: string;
  readonly code?: string;
}

/**
 * `-e/-p` 的源码执行体：实现与 Worker `eval: true` 入口共用，见 `eval-entry.ts`。
 * 这里只 re-export 类型，避免两处各定义一份。
 */
export type { RuntimeEvalSpec } from "./eval-entry.ts";

export interface RuntimeStartFrame {
  readonly v: 1;
  readonly k: "start";
  /** v1 只有 command；fork/thread 是同一帧的后续 kind。 */
  readonly kind: "cmd";
  /** 子进程的 `process.argv`。 */
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 脚本模式：要执行的入口模块（相对路径按 cwd 解析）。与 `eval` 二选一。 */
  readonly script?: string;
  /** `-e/-p` 模式：直接执行源码。与 `script` 二选一。 */
  readonly eval?: RuntimeEvalSpec;
  /** 覆盖子运行的 `process.pid`（guest 命令传 guest 里的真实 pid）。 */
  readonly pid?: number;
  /**
   * 子运行的 `process.ppid`（guest 里的父进程 pid，从 guest 的 `/proc/<pid>/stat` 读）。
   * 缺省 0（没有父进程的语义，不伪造）。
   */
  readonly ppid?: number;
  /** guest 里的进程组 id（`/proc/<pid>/stat` 第 5 字段；`process.kill(-pgid)` 用）。 */
  readonly pgid?: number;
  /** guest 里的 uid/gid（`process.getuid/getgid` 报它；缺省 0）。 */
  readonly uid?: number;
  readonly gid?: number;
  /** 三条 stdio 哪条是终端（决定 `process.*.isTTY` 与颜色行为）。 */
  readonly isTTY?: {
    readonly stdin: boolean;
    readonly stdout: boolean;
    readonly stderr: boolean;
  };
  /** 终端宽高；没有终端时为 0。 */
  readonly cols?: number;
  readonly rows?: number;
}

export interface RuntimeStartOkFrame {
  readonly v: 1;
  readonly k: "start-ok";
  readonly pid: number;
}

export interface RuntimeStdoutFrame {
  readonly v: 1;
  readonly k: "stdout";
  readonly chunk: ArrayBuffer;
}

export interface RuntimeStderrFrame {
  readonly v: 1;
  readonly k: "stderr";
  readonly chunk: ArrayBuffer;
}

export interface RuntimeStdinFrame {
  readonly v: 1;
  readonly k: "stdin";
  readonly chunk: ArrayBuffer;
}

export interface RuntimeStdinEofFrame {
  readonly v: 1;
  readonly k: "stdin-eof";
}

/**
 * 子 → 父：脚本在读 stdin，要一帧。
 *
 * 拉模式（而不是父进程推）：guest 的 stdin 是 pull 流，读一次才向 guest 要一次；
 * 子进程不读 stdin 时父进程就不该碰它（否则会把终端 typeahead / 管道里剩下的数据吞掉）。
 */
export interface RuntimeStdinWantFrame {
  readonly v: 1;
  readonly k: "stdin-want";
  readonly max: number;
}

/**
 * 父 → 子：stdout/stderr 的输出信用归还（窗口 64 KiB）。
 *
 * `stream` 必须分开：stdout/stderr 是两个 Writable，共用一个计数器会让慢的那条把
 * 另一条也卡住。窗口用完时子侧把 Writable 的 write 回调挂起，真正把背压传回脚本。
 */
export interface RuntimeCreditFrame {
  readonly v: 1;
  readonly k: "credit";
  readonly stream: "stdout" | "stderr";
  readonly bytes: number;
}

export interface RuntimeSignalFrame {
  readonly v: 1;
  readonly k: "signal";
  readonly signal: string;
}

export interface RuntimeTerminateFrame {
  readonly v: 1;
  readonly k: "terminate";
  readonly reason?: string;
}

export interface RuntimeExitFrame {
  readonly v: 1;
  readonly k: "exit";
  readonly code: number | null;
  /** 被信号终止时 `code` 为 null；v1 只有 terminate 映射成 SIGKILL。 */
  readonly signal: string | null;
}

export type RuntimeParentFrame =
  | RuntimeBootFrame
  | RuntimeStartFrame
  | RuntimeStdinFrame
  | RuntimeStdinEofFrame
  | RuntimeCreditFrame
  | RuntimeSignalFrame
  | RuntimeTerminateFrame;

export type RuntimeChildFrame =
  | RuntimeHelloFrame
  | RuntimeBootFailFrame
  | RuntimeStartOkFrame
  | RuntimeStdoutFrame
  | RuntimeStderrFrame
  | RuntimeStdinWantFrame
  | RuntimeExitFrame;

export type RuntimeFrame = RuntimeParentFrame | RuntimeChildFrame;

// 帧编解码。

/** 帧 → postMessage 参数。二进制 chunk 一律 transfer（避免 16 KB 一帧的拷贝）。 */
export interface EncodedRuntimeFrame {
  readonly message: RuntimeFrame;
  readonly transfer: RuntimeTransferable[];
}

export function encodeRuntimeFrame(frame: RuntimeFrame): EncodedRuntimeFrame {
  const transfer: RuntimeTransferable[] = [];
  switch (frame.k) {
    case "boot": {
      if (frame.capPort !== undefined) transfer.push(frame.capPort);
      if (frame.ipcPort !== undefined) transfer.push(frame.ipcPort);
      for (const port of Object.values(frame.channels ?? {})) transfer.push(port);
      return { message: frame, transfer };
    }
    case "stdin":
    case "stdout":
    case "stderr":
      transfer.push(frame.chunk);
      return { message: frame, transfer };
    default:
      return { message: frame, transfer };
  }
}

/** 帧本身不合法（不是"陌生消息"，是"我们的消息长坏了"）。 */
export class RuntimeFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeFrameError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const chunkOf = (value: unknown, k: string): ArrayBuffer => {
  if (value instanceof ArrayBuffer) return value;
  // 假管道（单测）可能直接给 Uint8Array；结构克隆的正常路径一定是 ArrayBuffer。
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
  }
  throw new RuntimeFrameError(`runtime-host frame ${k}: chunk is not an ArrayBuffer`);
};

/**
 * 解一帧。
 *
 * 返回 `null` 表示"这条消息不属于 runtime-host 协议"（Worker 上可能还有别的消息），
 * 调用方忽略即可；返回错误表示 v=1 但字段坏了 —— 静默吞掉会让进程表永远等下去。
 */
export function decodeRuntimeFrame(data: unknown): RuntimeFrame | null {
  if (!isRecord(data) || data.v !== RUNTIME_HOST_VERSION) return null;
  const k = data.k;
  switch (k) {
    case "boot": {
      if (!isRecord(data.index) || typeof data.index.version !== "string") {
        throw new RuntimeFrameError("runtime-host frame boot: missing index");
      }
      if (
        !(data.nodeLib instanceof SharedArrayBuffer) ||
        !(data.tree instanceof SharedArrayBuffer)
      ) {
        throw new RuntimeFrameError(
          "runtime-host frame boot: nodeLib/tree must be SharedArrayBuffer",
        );
      }
      if (typeof data.pid !== "number")
        throw new RuntimeFrameError("runtime-host frame boot: missing pid");
      const fdOwnerTag = data.fdOwnerTag;
      if (
        fdOwnerTag !== undefined &&
        (typeof fdOwnerTag !== "number" ||
          !Number.isInteger(fdOwnerTag) ||
          fdOwnerTag < 1 ||
          fdOwnerTag > MAX_FD_TAG)
      ) {
        throw new RuntimeFrameError(
          `runtime-host frame boot: fdOwnerTag must be an integer in 1..${String(MAX_FD_TAG)}`,
        );
      }
      const capLaneBytes = data.capLaneBytes;
      if (
        capLaneBytes !== undefined &&
        (typeof capLaneBytes !== "number" || !Number.isInteger(capLaneBytes) || capLaneBytes <= 0)
      ) {
        throw new RuntimeFrameError(
          "runtime-host frame boot: capLaneBytes must be a positive integer",
        );
      }
      // 可选能力/通道：形状坏了要报错，不能静默降级成"没有能力"。
      if (data.features !== undefined) {
        if (!isRecord(data.features))
          throw new RuntimeFrameError("runtime-host frame boot: features must be an object");
        for (const key of ["diagnostics"] as const) {
          const value = data.features[key];
          if (value !== undefined && typeof value !== "boolean") {
            throw new RuntimeFrameError(
              `runtime-host frame boot: features.${key} must be a boolean`,
            );
          }
        }
        const aliases = data.features.treeAliases;
        if (
          aliases !== undefined &&
          (!Array.isArray(aliases) ||
            !aliases.every(
              (alias): alias is { from: string; to: string } =>
                isRecord(alias) && typeof alias.from === "string" && typeof alias.to === "string",
            ))
        ) {
          throw new RuntimeFrameError(
            "runtime-host frame boot: features.treeAliases must be an array of {from,to}",
          );
        }
      }
      if (data.channels !== undefined) {
        if (!isRecord(data.channels))
          throw new RuntimeFrameError("runtime-host frame boot: channels must be an object");
        for (const [name, port] of Object.entries(data.channels)) {
          if (!isRecord(port) || typeof port.postMessage !== "function") {
            throw new RuntimeFrameError(`runtime-host frame boot: channels.${name} is not a port`);
          }
        }
      }
      return data as unknown as RuntimeBootFrame;
    }
    case "hello": {
      if (
        typeof data.pid !== "number" ||
        typeof data.nodeVersion !== "string" ||
        typeof data.ms !== "number"
      ) {
        throw new RuntimeFrameError("runtime-host frame hello: incomplete fields");
      }
      const probe = data.treeProbeBytes;
      if (probe !== null && typeof probe !== "number") {
        throw new RuntimeFrameError("runtime-host frame hello: treeProbeBytes must be number|null");
      }
      return data as unknown as RuntimeHelloFrame;
    }
    case "boot-fail": {
      if (typeof data.message !== "string")
        throw new RuntimeFrameError("runtime-host frame boot-fail: missing message");
      return data as unknown as RuntimeBootFailFrame;
    }
    case "start": {
      if (data.kind !== "cmd")
        throw new RuntimeFrameError(
          `runtime-host frame start: unsupported kind: ${String(data.kind)}`,
        );
      if (!Array.isArray(data.argv) || typeof data.cwd !== "string") {
        throw new RuntimeFrameError("runtime-host frame start: incomplete fields");
      }
      if (!data.argv.every((arg): arg is string => typeof arg === "string")) {
        throw new RuntimeFrameError("runtime-host frame start: argv must be a string array");
      }
      const hasScript = typeof data.script === "string";
      const evalSpec = data.eval;
      const hasEval = evalSpec !== undefined;
      if (hasScript === hasEval) {
        throw new RuntimeFrameError(
          "runtime-host frame start: exactly one of script / eval is required",
        );
      }
      if (hasEval) {
        if (!isRecord(evalSpec) || typeof evalSpec.source !== "string") {
          throw new RuntimeFrameError("runtime-host frame start: eval.source must be a string");
        }
        if (evalSpec.print !== undefined && typeof evalSpec.print !== "boolean") {
          throw new RuntimeFrameError("runtime-host frame start: eval.print must be a boolean");
        }
        const inputType = evalSpec.inputType;
        if (inputType !== undefined && inputType !== "commonjs" && inputType !== "module") {
          throw new RuntimeFrameError(
            `runtime-host frame start: invalid eval.inputType: ${String(inputType)}`,
          );
        }
      }
      if (data.pid !== undefined && typeof data.pid !== "number") {
        throw new RuntimeFrameError("runtime-host frame start: pid must be a number");
      }
      for (const field of ["ppid", "pgid", "uid", "gid"] as const) {
        if (data[field] !== undefined && typeof data[field] !== "number") {
          throw new RuntimeFrameError(`runtime-host frame start: ${field} must be a number`);
        }
      }
      if (data.isTTY !== undefined) {
        if (!isRecord(data.isTTY)) {
          throw new RuntimeFrameError("runtime-host frame start: isTTY must be an object");
        }
        for (const key of ["stdin", "stdout", "stderr"] as const) {
          if (typeof data.isTTY[key] !== "boolean") {
            throw new RuntimeFrameError(`runtime-host frame start: isTTY.${key} must be a boolean`);
          }
        }
      }
      if (data.cols !== undefined && typeof data.cols !== "number") {
        throw new RuntimeFrameError("runtime-host frame start: cols must be a number");
      }
      if (data.rows !== undefined && typeof data.rows !== "number") {
        throw new RuntimeFrameError("runtime-host frame start: rows must be a number");
      }
      if (data.env !== undefined && !isRecord(data.env)) {
        throw new RuntimeFrameError("runtime-host frame start: env must be an object");
      }
      return data as unknown as RuntimeStartFrame;
    }
    case "start-ok": {
      if (typeof data.pid !== "number")
        throw new RuntimeFrameError("runtime-host frame start-ok: missing pid");
      return data as unknown as RuntimeStartOkFrame;
    }
    case "stdout":
    case "stderr":
    case "stdin": {
      if (data.chunk instanceof ArrayBuffer) return data as unknown as RuntimeFrame;
      return { v: 1, k, chunk: chunkOf(data.chunk, k) } as RuntimeFrame;
    }
    case "stdin-eof":
      return data as unknown as RuntimeStdinEofFrame;
    case "stdin-want": {
      if (typeof data.max !== "number")
        throw new RuntimeFrameError("runtime-host frame stdin-want: missing max");
      return data as unknown as RuntimeStdinWantFrame;
    }
    case "credit": {
      const stream = data.stream;
      if (stream !== "stdout" && stream !== "stderr") {
        throw new RuntimeFrameError(`runtime-host frame credit: invalid stream: ${String(stream)}`);
      }
      if (typeof data.bytes !== "number")
        throw new RuntimeFrameError("runtime-host frame credit: missing bytes");
      return data as unknown as RuntimeCreditFrame;
    }
    case "signal": {
      if (typeof data.signal !== "string")
        throw new RuntimeFrameError("runtime-host frame signal: missing signal");
      return data as unknown as RuntimeSignalFrame;
    }
    case "terminate":
      return data as unknown as RuntimeTerminateFrame;
    case "exit": {
      const code = data.code;
      if (code !== null && typeof code !== "number")
        throw new RuntimeFrameError("runtime-host frame exit: code must be number|null");
      const signal = data.signal;
      if (signal !== null && typeof signal !== "string")
        throw new RuntimeFrameError("runtime-host frame exit: signal must be string|null");
      return data as unknown as RuntimeExitFrame;
    }
    default:
      return null;
  }
}

// 父侧 supervisor。

/**
 * Worker 端点的最小形状（浏览器 `Worker` 直接满足；单测用进程内假管道）。
 *
 * node-runtime 里**不出现** `new Worker`：入口由 app 注入，跨包/构建期约束都留在壳里。
 */
export interface RuntimeMessageEndpoint {
  postMessage(message: unknown, transfer?: RuntimeTransferable[]): void;
  addEventListener(type: "message", listener: (event: RuntimeMessageEvent) => void): void;
  terminate?(): void;
}

/** 子进程启动需要的 SAB 资产（页面只 fetch 一次，这里按引用转给子 Worker）。 */
export interface RuntimeHostAssets {
  readonly index: LibIndex;
  /** `node-lib.bundle` 的 SAB。 */
  readonly nodeLib: SharedArrayBuffer;
  /** `dsh-tree.bin` 的 SAB。 */
  readonly tree: SharedArrayBuffer;
  /** rustls wasm（可选；子运行时用来装 node:tls）。 */
  readonly tlsWasm?: SharedArrayBuffer;
}

/**
 * capability lane 注入。
 *
 * 浏览器里由 DSH Worker 实现：建 `MessageChannel`，把一端经 `attachClient()` 交给
 * Broker，另一端随 boot 帧 transfer 给子 Worker。Node 单测不传（子进程只用只读树 +
 * 注入的宿主 fs）；传了但实现抛错时会如实失败，不静默降级。
 */
export interface RuntimeHostTransport {
  attach?(clientId: string, dataBytes: number): RuntimeMessagePort;
  detach?(clientId: string): void;
}

export interface RuntimeHello {
  readonly pid: number;
  readonly nodeVersion: string;
  readonly ms: number;
  readonly treeProbeBytes: number | null;
}

export interface RuntimeExit {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface RuntimeStartOptions {
  /** 脚本模式：入口模块路径（相对路径按 cwd 解析）。与 `eval` 二选一。 */
  readonly script?: string;
  /** `-e/-p` 模式：直接执行源码。与 `script` 二选一。 */
  readonly eval?: RuntimeEvalSpec;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 覆盖子运行的 `process.pid`（guest 命令传 guest 里的真实 pid）。 */
  readonly pid?: number;
  /** 子运行的 `process.ppid`（guest 里的父进程 pid）；缺省 0。 */
  readonly ppid?: number;
  /** guest 里的进程组 id；`process.kill(-pgid)` 用。 */
  readonly pgid?: number;
  /** guest 里的 uid/gid（`process.getuid/getgid` 报它）；缺省 0。 */
  readonly uid?: number;
  readonly gid?: number;
  /** 三条 stdio 哪条是终端；缺省全是 false。 */
  readonly isTTY?: {
    readonly stdin: boolean;
    readonly stdout: boolean;
    readonly stderr: boolean;
  };
  /** 终端宽高；缺省 0（与 guest 侧 `HostCommandContext` 一致）。 */
  readonly cols?: number;
  readonly rows?: number;
  /** 缺省：脚本模式 `["/usr/bin/node", script]`，eval 模式 `["/usr/bin/node"]`。 */
  readonly argv?: readonly string[];
}

export interface RuntimeRunResult extends RuntimeExit {
  /** 子运行的 `process.pid`（guest 里的真实 pid；start-ok 之后就是它）。 */
  readonly pid: number;
  readonly hello: RuntimeHello;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

export interface RuntimeChild {
  /**
   * 进程身份：**start-ok 之后是 guest 里的真实 pid**（start 帧的 pid）；还没 start 时
   * 返回宿主分配的合成 pid（只用于启动诊断，不能当成进程身份）。
   */
  readonly pid: number;
  /** 宿主侧合成的诊断 pid（spawn 时分配）；真正的进程身份是 {@link pid}。 */
  readonly hostPid: number;
  /** 取一条附加通道（`spawn({channels:["http"]})` 建立的；名字不存在返回 undefined）。 */
  channel(name: string): RuntimeMessagePort | undefined;
  readonly hello: RuntimeHello;
  onStdout(listener: (chunk: Uint8Array) => void): () => void;
  onStderr(listener: (chunk: Uint8Array) => void): () => void;
  /** 脚本读 stdin 时子进程要一帧；调用方据此去 guest 拉数据（拉模式，不预读）。 */
  onStdinWant(listener: (max: number) => void): () => void;
  /** 发送 start 帧并等 start-ok（30 s 超时）。一个子 Worker 只跑一条 cmd。 */
  start(options: RuntimeStartOptions): Promise<void>;
  writeStdin(chunk: Uint8Array): void;
  /** guest stdin 结束。 */
  endStdin(): void;
  /** 归还输出信用（guest 收下一帧后调用；子侧窗口 64 KiB）。 */
  grantCredit(stream: "stdout" | "stderr", bytes: number): void;
  /** 礼貌信号：发 signal 帧，宽限 `killGraceMs`（默认 10 s）后 terminate。 */
  kill(signal?: string): void;
  /** 直接终止子 Worker；`exited` 以 `{code:null, signal:"SIGKILL"}` 结束。 */
  terminate(): void;
  readonly exited: Promise<RuntimeExit>;
}

/** 宿主外网配置（随 boot 帧下发；host 级，所有子进程一致）。 */
export interface RuntimeNetworkConfig {
  readonly servers: readonly string[];
  readonly doh?: string;
}

export interface RuntimeHostOptions {
  /** 起一个子 Worker；浏览器实现是 Vite 的 `new Worker(new URL(...))`。 */
  readonly spawnWorker: () => RuntimeMessageEndpoint;
  readonly assets: RuntimeHostAssets;
  readonly transport?: RuntimeHostTransport;
  /** 子进程 capability lane 的 data SAB 大小（默认 1 MiB；同一 host 下所有子进程共用）。 */
  readonly capabilityDataBytes?: number;
  /**
   * 每个子进程都要建立的附加双向通道（名字 → `createChannel(name)` 建出的一对端口）。
   *
   * **host 级**：DSH 主进程与普通 guest `node` 命令拿到同一组通道（同参数同能力）。
   * 以前放在 `spawn()` 上，结果"谁能用 node-pty / worker_threads"取决于调用点有没有写对，
   * 这正是 DSH 与普通命令能力不一致的来源。
   */
  readonly channels?: readonly string[];
  /** 外网配置（宿主 wisp 服务器列表）；host 级，所有子进程一致。 */
  readonly network?: RuntimeNetworkConfig;
  /** 建附加双向通道的工厂；`channels` 非空时必须提供。 */
  readonly createChannel?: RuntimeChannelFactory;
  readonly bootTimeoutMs?: number;
  readonly startTimeoutMs?: number;
  /**
   * `kill()` 的优雅宽限（毫秒）：先发 signal 帧让脚本自己收尾，宽限用完还没退出才
   * terminate 子 Worker。
   *
   * 为什么默认 10 s：真 Node 的 SIGTERM handler 可以做很长的清理（DSH 的 profile
   * 关停自身宽限 5 s，要 dispose 整棵插件树并刷数据盘）；宽限太短等于没有优雅关停。
   * 普通 `node -e` 想快杀可以显式调小。
   */
  readonly killGraceMs?: number;
  readonly onLog?: (message: string) => void;
}

export interface RuntimeHostStats {
  /** hello 成功的子运行时数。 */
  readonly boots: number;
  /** 最近 128 次 `hello.ms`（子侧自测的 boot 耗时，毫秒）。 */
  readonly bootMs: readonly number[];
  /** spawn 失败次数（boot 超时 / boot-fail / Worker 崩溃）。 */
  readonly bootFailures: number;
}

export interface RuntimeHost {
  /**
   * 起一个子 Worker 并等 hello；失败时抛出真实原因（boot 超时/boot-fail/Worker 崩溃）。
   * `options` 可覆盖 capability lane 大小、要启用的能力与附加通道。
   */
  spawn(options?: ChildSpawnOptions): Promise<RuntimeChild>;
  /** 起子进程 → start → 收集输出 → 等退出。便捷 API；流式场景直接用 `spawn()`。 */
  run(options: RuntimeStartOptions): Promise<RuntimeRunResult>;
  /** 终止所有还活着的子 Worker（页面刷新/宿主 dispose 时调用）。 */
  dispose(): void;
  /** 诊断：boot 次数/耗时与失败次数（只读快照）。 */
  readonly stats: RuntimeHostStats;
}

/**
 * 父侧建一条双向附加通道的工厂（浏览器里是 `new MessageChannel()`；单测用内存假端口）。
 *
 * `name` 是请求的通道名（`spawn({channels:["pty"]})` 里的那一个）：宿主按名字决定谁持有
 * 本地端（pty 转发、线程服务…）。不传名字的通道在宿主侧没有消费者。
 */
export type RuntimeChannelFactory = (name: string) => {
  readonly local: RuntimeMessagePort;
  readonly remote: RuntimeMessagePort;
};

/**
 * `spawn()` 的唯一差异项：**过程性覆盖**。
 *
 * 能力（network / 附加通道 / lane 大小）都在 `RuntimeHostOptions` 上，host 级统一；这里只留
 * 进程自己的东西（目前只有 DSH profile 的 `treeAliases`，普通 guest `node` 不写它）。
 */
export interface ChildSpawnOptions {
  /** 子运行时能力开关（随 boot 帧下发）。 */
  readonly features?: RuntimeChildFeatures;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly settled: () => boolean;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolveValue: (value: T) => void = () => {};
  let rejectValue: (error: unknown) => void = () => {};
  let done = false;
  const promise = new Promise<T>((resolve, reject) => {
    resolveValue = (value) => {
      done = true;
      resolve(value);
    };
    rejectValue = (error) => {
      done = true;
      reject(error);
    };
  });
  // 没人 await 的 deferred 不能变成 unhandled rejection；用 `settled()` 判定后再取。
  promise.catch(() => {});
  return {
    promise,
    settled: () => done,
    resolve: (value) => {
      if (!done) resolveValue(value);
    },
    reject: (error) => {
      if (!done) rejectValue(error);
    },
  };
}

const errorText = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);

const isProcessExit = (error: unknown): error is { code: "ERR_PROCESS_EXIT"; exitCode?: number } =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === "ERR_PROCESS_EXIT";

// 进程身份/信号的小工具。

/** Linux 标准信号名（1–31，与 guest 侧 kwcmd/kwtty 的表一致）。 */
const SIGNAL_NAMES: Readonly<Record<number, string>> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  4: "SIGILL",
  5: "SIGTRAP",
  6: "SIGABRT",
  7: "SIGBUS",
  8: "SIGFPE",
  9: "SIGKILL",
  10: "SIGUSR1",
  11: "SIGSEGV",
  12: "SIGUSR2",
  13: "SIGPIPE",
  14: "SIGALRM",
  15: "SIGTERM",
  16: "SIGSTKFLT",
  17: "SIGCHLD",
  18: "SIGCONT",
  19: "SIGSTOP",
  20: "SIGTSTP",
  21: "SIGTTIN",
  22: "SIGTTOU",
  23: "SIGURG",
  24: "SIGXCPU",
  25: "SIGXFSZ",
  26: "SIGVTALRM",
  27: "SIGPROF",
  28: "SIGWINCH",
  29: "SIGIO",
  30: "SIGPWR",
  31: "SIGSYS",
};
const SIGNAL_NAME_SET = new Set(Object.values(SIGNAL_NAMES));

/**
 * 把 `process.kill(pid, signal)` 的 signal 归一成 `SIGTERM` 形式。
 *
 * 返回 `null` = 信号 0（只做存在性探测，不投递）。非法信号按 Node 语义抛 EINVAL
 * （`process.kill` 的错误必须是真实 errno，不能吞成 false）。
 */
function normalizeSignalName(signal: number | string | undefined): string | null {
  if (signal === undefined) return "SIGTERM"; // Node 的 process.kill 缺省 SIGTERM
  if (typeof signal === "number") {
    if (!Number.isInteger(signal) || signal < 0 || signal > 64) {
      throw Object.assign(new Error(`kill: unsupported signal ${String(signal)}`), {
        code: "EINVAL",
      });
    }
    if (signal === 0) return null;
    const name = SIGNAL_NAMES[signal];
    if (name === undefined) {
      throw Object.assign(new Error(`kill: unsupported signal ${String(signal)}`), {
        code: "EINVAL",
      });
    }
    return name;
  }
  const trimmed = signal.trim();
  if (trimmed === "0") return null;
  const upper = trimmed.toUpperCase();
  const name = upper.startsWith("SIG") ? upper : `SIG${upper}`;
  if (!SIGNAL_NAME_SET.has(name)) {
    throw Object.assign(new Error(`kill: unsupported signal ${JSON.stringify(signal)}`), {
      code: "EINVAL",
    });
  }
  return name;
}

/** 子进程 stdio 的 fd 面（fd 0/1/2 不落到 capd 的真 fd 上，见 `createStdioFsHost`）。 */
interface ChildStdioHost {
  /** 写 fd 1/2；返回写入字节数。同步 API 不做端到端背压（不能阻塞 Worker 线程）。 */
  write(fd: 1 | 2, chunk: Uint8Array): number;
  /** 读 fd 0；没有已到达的 stdin 数据时返回 0。 */
  read(fd: 0, buffer: Uint8Array, offset: number, length: number): number;
  /** `fs.fstatSync(1)` 等：伪终端/管道的形状（mode 决定 `Stats.isCharacterDevice`）。 */
  fstat(fd: 0 | 1 | 2): FsStats;
}

/** stdio 的伪 stat：TTY 是字符设备，管道是 FIFO（Node 的 `isatty`/颜色判断依赖它）。 */
function stdioStats(isTTY: boolean): FsStats {
  const now = Date.now();
  return {
    dev: 0,
    mode: (isTTY ? 0o020000 : 0o010000) | 0o666,
    nlink: 1,
    uid: 0,
    gid: 0,
    rdev: isTTY ? 0x0500 : 0,
    blksize: 4096,
    ino: 0,
    size: 0,
    blocks: 0,
    atimeMs: now,
    mtimeMs: now,
    ctimeMs: now,
    birthtimeMs: now,
  };
}

/**
 * fd 0/1/2 的 stdio 宿主。
 *
 * capd 发的是它自己的小整数 fd（1/2/3…），直接暴露会和 stdio 的 0/1/2 撞车
 * （`fs.writeFileSync` 拿到 fd=1 会被当成写 stdout）。虚拟化现在由 `createCapdFsHost`
 * 通过运行时的单张 `FdTable` 完成（号带属主 tag，永远不落在 0/1/2 上），所以这里
 * **只保留 0/1/2 的语义**，其余 fd 原样转给 base。
 */
export function createStdioFsHost(base: FsHost, stdio: ChildStdioHost, table?: FdTable): FsHost {
  const isStdio = (fd: number): fd is 0 | 1 | 2 => fd === 0 || fd === 1 || fd === 2;
  const unsupported = (syscall: string, fd: number): never => {
    throw Object.assign(
      new Error(`${syscall}: EINVAL: stdio fd ${String(fd)} does not support this operation`),
      {
        code: "EINVAL",
        errno: -22,
        syscall,
        path: undefined,
      },
    );
  };
  const host: FsHost = {
    ...base,
    open(path, flags, mode) {
      return base.open(path, flags, mode);
    },
    close(fd) {
      if (isStdio(fd)) return; // stdio 由 runtime 管理：关 stdout 不能连带关掉 capd 的真 fd
      base.close(fd);
    },
    read(fd, buffer, offset, length, position) {
      if (fd === 0) return stdio.read(0, buffer, offset, length);
      return base.read(fd, buffer, offset, length, position);
    },
    write(fd, buffer, offset, length, position) {
      if (fd === 1 || fd === 2) return stdio.write(fd, buffer.subarray(offset, offset + length));
      return base.write(fd, buffer, offset, length, position);
    },
    fstat(fd) {
      return isStdio(fd) ? stdio.fstat(fd) : base.fstat(fd);
    },
    fsync(fd) {
      if (!isStdio(fd)) base.fsync(fd);
    },
    fdatasync(fd) {
      if (!isStdio(fd)) base.fdatasync(fd);
    },
    flock(fd, op) {
      if (isStdio(fd)) {
        throw Object.assign(new Error(`EINVAL: flock on stdio fd ${String(fd)}`), {
          code: "EINVAL",
          errno: -22,
          syscall: "flock",
        });
      }
      const flock = base.flock;
      if (flock === undefined) {
        throw Object.assign(new Error("ENOTSUP: flock is not available on this filesystem"), {
          code: "ENOTSUP",
          errno: -95,
          syscall: "flock",
        });
      }
      flock.call(base, fd, op);
    },
    fchmod(fd, mode) {
      if (isStdio(fd)) unsupported("fchmod", fd);
      else base.fchmod(fd, mode);
    },
    fchown(fd, uid, gid) {
      if (isStdio(fd)) unsupported("fchown", fd);
      else base.fchown(fd, uid, gid);
    },
    ftruncate(fd, length) {
      if (isStdio(fd)) unsupported("ftruncate", fd);
      else base.ftruncate(fd, length);
    },
    futimes(fd, atime, mtime) {
      if (isStdio(fd)) unsupported("futimes", fd);
      else base.futimes(fd, atime, mtime);
    },
  };
  // 组合器：stdio 与 base 共用同一张 fd 表（运行时把它传进来；单测不传时自建一张）。
  let fdTable = table ?? fdTableOf(base) ?? new FdTable();
  attachFdTable(host, {
    get: () => fdTable,
    set: (next) => {
      fdTable = next;
    },
  });
  return host;
}

/**
 * `/proc/self` → `/proc/<guest pid>` 的路径重写。
 *
 * 为什么需要：capd 的根是 `/`，但它在**自己的进程里**解析 `/proc/self` —— 直接透传会让
 * 子脚本读到 capd 的 stat/status（语义错误）。`/proc/<pid>` 是真实路径，capd 能读；
 * 只重写 `/proc/self` 前缀，其它 `/proc` 视图仍由 proc-fs 处理。
 */
function createSelfProcHost(base: FsHost, pidOf: () => number): FsHost {
  const rewrite = (value: string): string => {
    if (!value.startsWith("/proc/self")) return value;
    if (value === "/proc/self" || value === "/proc/self/") return `/proc/${String(pidOf())}`;
    if (!value.startsWith("/proc/self/")) return value;
    return `/proc/${String(pidOf())}${value.slice("/proc/self".length)}`;
  };
  return {
    // `symlink` 的 target 也改写（与 cwd 宿主相反，见 mapFsPaths 的 mapTarget）。
    ...mapFsPaths(base, rewrite, { mapTarget: true }),
    /** `/proc/self` 本身不是真链接：readlink 必须给 pid 字符串，不能问 capd。 */
    readlink: (path: string) =>
      path === "/proc/self" ? String(pidOf()) : base.readlink(rewrite(path)),
  };
}

/** 父进程分配的 pid：浏览器里没有真实 pid，用一个单调整数（同一宿主内不重复）。 */
let nextPid = 1000;

export function createRuntimeHost(options: RuntimeHostOptions): RuntimeHost {
  const log = options.onLog ?? (() => {});
  const transport = options.transport ?? {};
  const bootTimeoutMs = options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const capabilityDataBytes = options.capabilityDataBytes ?? DEFAULT_CAPABILITY_DATA_BYTES;
  /** 活着的子进程：dispose 时统一 terminate（否则页面刷新后线程一直挂着）。 */
  const live = new Set<RuntimeChild>();
  let disposed = false;
  let nextClientId = 1;
  /**
   * 子运行时的 fd 属主 tag。1 留给进程内/父侧运行时（bootstrap、探针），子进程从 2 起；
   * 用完一轮后回绕（同一时刻并存 254 个以上运行时的概率可以忽略）。
   */
  let nextFdTag = 2;
  /** 诊断：boot 耗时与失败次数（合并进 host-worker 前后做回归对比用）。 */
  const stats: { boots: number; bootMs: number[]; bootFailures: number } = {
    boots: 0,
    bootMs: [],
    bootFailures: 0,
  };

  const spawn = (spawnOptions: ChildSpawnOptions = {}): Promise<RuntimeChild> => {
    if (disposed)
      return Promise.reject(new Error("runtime host has been disposed; cannot spawn children"));
    const clientId = `proc-${String(nextClientId++)}`;
    const hostPid = nextPid++;
    const fdOwnerTag = nextFdTag;
    nextFdTag = nextFdTag >= MAX_FD_TAG ? 2 : nextFdTag + 1;
    /** 本 host 下所有子进程统一的 capability lane 大小（没有 per-spawn 覆盖）。 */
    const laneBytes = capabilityDataBytes;
    /** 能力 = host 默认 + spawn 的过程性覆盖（treeAliases）。 */

    /** 附加通道（name → 父侧本地端口）；boot 帧里把 remote 端 transfer 给子 Worker。host 级。 */
    const localChannels = new Map<string, RuntimeMessagePort>();
    const remoteChannels: Record<string, RuntimeMessagePort> = {};
    const hostChannels = options.channels ?? [];
    if (hostChannels.length > 0) {
      const factory = options.createChannel;
      if (factory === undefined) {
        return Promise.reject(
          new Error(
            "RuntimeHostOptions.channels requires the RuntimeHostOptions.createChannel factory",
          ),
        );
      }
      for (const name of hostChannels) {
        const pair = factory(name);
        localChannels.set(name, pair.local);
        remoteChannels[name] = pair.remote;
      }
    }
    /**
     * start-ok 到达后填入 guest 里的真实 pid。
     *
     * 1:1 绑定：子进程的进程身份以 guest 为准（`ps`/`/proc` 里能核对的那个），宿主合成
     * pid 只用于 spawn 前的诊断。`RuntimeChild.pid` 在 start 之后返回它。
     */
    let guestPid: number | undefined;
    let capPort: RuntimeMessagePort | undefined;
    if (transport.attach !== undefined) {
      try {
        capPort = transport.attach(clientId, laneBytes);
      } catch (error) {
        return Promise.reject(
          new Error(`failed to acquire child capability lane: ${errorText(error)}`),
        );
      }
    }
    let endpoint: RuntimeMessageEndpoint;
    /** 注销这次 spawn 申请的 capability 客户端；端点没建起来也要注销，不然 Broker 侧泄漏。 */
    const detachLane = (): void => {
      if (capPort === undefined) return;
      capPort = undefined;
      try {
        transport.detach?.(clientId);
      } catch (error) {
        log(`[runtime-host] failed to detach capability client ${clientId}: ${errorText(error)}`);
      }
    };
    try {
      endpoint = options.spawnWorker();
    } catch (error) {
      detachLane();
      return Promise.reject(new Error(`failed to create child Worker: ${errorText(error)}`));
    }

    const hello = deferred<RuntimeHello>();
    const startAck = deferred<void>();
    const exit = deferred<RuntimeExit>();
    const stdoutListeners = new Set<(chunk: Uint8Array) => void>();
    const stderrListeners = new Set<(chunk: Uint8Array) => void>();
    const stdinWantListeners = new Set<(max: number) => void>();
    /** hello 之前所有输出/错误都要能挂住；hello 之后照常分流。 */
    const pendingStderr: Uint8Array[] = [];
    let helloValue: RuntimeHello | undefined;
    let started = false;
    let exitReported = false;
    let bootTimer: ReturnType<typeof setTimeout> | undefined;
    let startTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const emitStderr = (chunk: Uint8Array): void => {
      if (stderrListeners.size === 0 && exitReported) return;
      for (const listener of stderrListeners) listener(chunk);
      if (stderrListeners.size === 0) pendingStderr.push(chunk);
    };

    const finishExit = (result: RuntimeExit): void => {
      if (exitReported) return;
      exitReported = true;
      if (bootTimer !== undefined) clearTimeout(bootTimer);
      if (startTimer !== undefined) clearTimeout(startTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      startAck.reject(
        new Error(
          `child process exited (code=${String(result.code)} signal=${String(result.signal)}) without start-ok`,
        ),
      );
      exit.resolve(result);
      live.delete(child);
      detachLane();
      // 脚本跑完后 Worker 还活着（worker 不会自己退出）：释放线程。
      // postMessage 有序，exit 帧之后不会再有需要的内容，terminate 不会截断已到达的输出。
      queueMicrotask(() => {
        try {
          endpoint.terminate?.();
        } catch {
          // 已经终止过。
        }
      });
    };

    const send = (frame: RuntimeFrame): void => {
      const encoded = encodeRuntimeFrame(frame);
      endpoint.postMessage(encoded.message, encoded.transfer);
    };

    const onMessage = (event: RuntimeMessageEvent): void => {
      let frame: RuntimeFrame | null;
      try {
        frame = decodeRuntimeFrame(event.data);
      } catch (error) {
        log(`[runtime-host] dropping malformed frame: ${errorText(error)}`);
        return;
      }
      if (frame === null) return;
      switch (frame.k) {
        case "hello": {
          if (hello.settled()) return;
          if (bootTimer !== undefined) clearTimeout(bootTimer);
          helloValue = {
            pid: frame.pid,
            nodeVersion: frame.nodeVersion,
            ms: frame.ms,
            treeProbeBytes: frame.treeProbeBytes,
          };
          hello.resolve(helloValue);
          return;
        }
        case "boot-fail": {
          const error = Object.assign(new Error(`child Worker boot failed: ${frame.message}`), {
            code: frame.code ?? "ERR_RUNTIME_HOST_BOOT",
          });
          hello.reject(error);
          finishExit({ code: 1, signal: null });
          return;
        }
        case "start-ok": {
          if (startTimer !== undefined) clearTimeout(startTimer);
          // start-ok 带的是子运行的 `process.pid`（guest 里的真实 pid）；父侧用它覆盖
          // 宿主合成 pid，进程表里才是 `ps` 能核对的那个。
          if (Number.isInteger(frame.pid) && frame.pid > 0) guestPid = frame.pid;
          startAck.resolve();
          return;
        }
        case "stdin-want": {
          for (const listener of stdinWantListeners) listener(frame.max);
          return;
        }
        case "stdout": {
          const bytes = new Uint8Array(frame.chunk);
          for (const listener of stdoutListeners) listener(bytes);
          return;
        }
        case "stderr": {
          emitStderr(new Uint8Array(frame.chunk));
          return;
        }
        case "exit": {
          finishExit({ code: frame.code, signal: frame.signal });
          return;
        }
        default:
          log(`[runtime-host] parent received unexpected frame: ${frame.k}`);
          return;
      }
    };

    endpoint.addEventListener("message", onMessage);
    // Worker 里未捕获异常/脚本加载失败会派发 error 事件；不挂它父进程只能等超时。
    const errorEndpoint = endpoint as unknown as {
      addEventListener?: (
        type: "error",
        listener: (event: { error?: unknown; message?: string; preventDefault?(): void }) => void,
      ) => void;
    };
    errorEndpoint.addEventListener?.("error", (event) => {
      event.preventDefault?.();
      const message =
        event.error === undefined
          ? (event.message ?? "child Worker crashed")
          : errorText(event.error);
      log(`[runtime-host] child Worker error: ${message}`);
      if (!hello.settled()) {
        hello.reject(
          Object.assign(new Error(`child Worker crashed: ${message}`), {
            code: "ERR_RUNTIME_HOST_CRASH",
          }),
        );
      } else {
        emitStderr(encoder.encode(`runtime-host: child Worker crashed\n${message}\n`));
      }
      finishExit({ code: 1, signal: null });
    });

    const child: RuntimeChild = {
      hostPid,
      get pid(): number {
        return guestPid ?? hostPid;
      },
      channel: (name) => localChannels.get(name),
      get hello(): RuntimeHello {
        if (helloValue === undefined) throw new Error("child process has not sent hello yet");
        return helloValue;
      },
      onStdout: (listener) => {
        stdoutListeners.add(listener);
        return () => stdoutListeners.delete(listener);
      },
      onStderr: (listener) => {
        stderrListeners.add(listener);
        // hello 之前的 stderr（例如树解析告警）先补发，避免丢诊断。
        for (const chunk of pendingStderr.splice(0)) listener(chunk);
        return () => stderrListeners.delete(listener);
      },
      onStdinWant: (listener) => {
        stdinWantListeners.add(listener);
        return () => stdinWantListeners.delete(listener);
      },
      async start(startOptions) {
        if (started)
          throw new Error("child process already started; a child Worker runs exactly one cmd");
        await hello.promise;
        if (exitReported) throw new Error("child process already exited; cannot start");
        if ((startOptions.script === undefined) === (startOptions.eval === undefined)) {
          throw new Error("child process start requires exactly one of script / eval");
        }
        started = true;
        const argv =
          startOptions.argv ??
          (startOptions.script === undefined
            ? ["/usr/bin/node"]
            : ["/usr/bin/node", startOptions.script]);
        const frame: RuntimeStartFrame = {
          v: 1,
          k: "start",
          kind: "cmd",
          argv: [...argv],
          cwd: startOptions.cwd,
          ...(startOptions.script === undefined ? {} : { script: startOptions.script }),
          ...(startOptions.eval === undefined ? {} : { eval: startOptions.eval }),
          ...(startOptions.pid === undefined ? {} : { pid: startOptions.pid }),
          ...(startOptions.ppid === undefined ? {} : { ppid: startOptions.ppid }),
          ...(startOptions.pgid === undefined ? {} : { pgid: startOptions.pgid }),
          ...(startOptions.uid === undefined ? {} : { uid: startOptions.uid }),
          ...(startOptions.gid === undefined ? {} : { gid: startOptions.gid }),
          ...(startOptions.isTTY === undefined ? {} : { isTTY: startOptions.isTTY }),
          ...(startOptions.cols === undefined ? {} : { cols: startOptions.cols }),
          ...(startOptions.rows === undefined ? {} : { rows: startOptions.rows }),
          ...(startOptions.env === undefined ? {} : { env: startOptions.env }),
        };
        startTimer = setTimeout(() => {
          startAck.reject(
            new Error(`child process did not return start-ok within ${String(startTimeoutMs)} ms`),
          );
          try {
            endpoint.terminate?.();
          } finally {
            finishExit({ code: null, signal: "SIGKILL" });
          }
        }, startTimeoutMs);
        send(frame);
        await startAck.promise;
      },
      writeStdin(chunk) {
        const copy = copyBytes(chunk);
        send({ v: 1, k: "stdin", chunk: copy.buffer });
      },
      endStdin() {
        if (exitReported) return;
        send({ v: 1, k: "stdin-eof" });
      },
      grantCredit(stream, bytes) {
        if (exitReported || bytes <= 0) return;
        send({ v: 1, k: "credit", stream, bytes });
      },
      kill(signal = "SIGTERM") {
        if (exitReported) return;
        log(
          `[runtime-host] sending ${signal} to child process (grace ${String(killGraceMs)} ms, then SIGKILL)`,
        );
        try {
          send({ v: 1, k: "signal", signal });
        } catch (error) {
          log(`[runtime-host] failed to send signal: ${errorText(error)}`);
        }
        if (killTimer !== undefined) return;
        killTimer = setTimeout(() => {
          log(
            `[runtime-host] child process did not respond to ${signal} within ${String(killGraceMs)} ms; terminating`,
          );
          try {
            endpoint.terminate?.();
          } finally {
            finishExit({ code: null, signal });
          }
        }, killGraceMs);
      },
      terminate() {
        if (exitReported) return;
        // guest 侧的信号名未知（外部 SIGKILL / Worker 失联）时按 SIGKILL 语义硬杀并记日志，
        // 不把"不知道原因"伪装成一次正常的 SIGTERM。
        log(
          "[runtime-host] force-terminating child Worker (guest-side signal unknown, SIGKILL semantics)",
        );
        try {
          endpoint.terminate?.();
        } finally {
          finishExit({ code: null, signal: "SIGKILL" });
        }
      },
      exited: exit.promise,
    };

    live.add(child);
    bootTimer = setTimeout(() => {
      const message = `child Worker did not return hello within ${String(bootTimeoutMs)} ms`;
      hello.reject(new Error(message));
      try {
        endpoint.terminate?.();
      } finally {
        finishExit({ code: null, signal: "SIGKILL" });
      }
    }, bootTimeoutMs);

    const bootFrame: RuntimeBootFrame = {
      v: 1,
      k: "boot",
      index: options.assets.index,
      nodeLib: options.assets.nodeLib,
      tree: options.assets.tree,
      pid: hostPid,
      fdOwnerTag,
      ...(capPort === undefined ? {} : { capPort }),
      capLaneBytes: laneBytes,
      ...(options.assets.tlsWasm === undefined ? {} : { tlsWasm: options.assets.tlsWasm }),
      ...(options.network === undefined ? {} : { network: options.network }),
      ...(spawnOptions.features === undefined ? {} : { features: spawnOptions.features }),
      ...(Object.keys(remoteChannels).length === 0 ? {} : { channels: remoteChannels }),
    };
    try {
      send(bootFrame);
    } catch (error) {
      hello.reject(new Error(`failed to send boot frame to child Worker: ${errorText(error)}`));
      finishExit({ code: 1, signal: null });
    }

    // hello 到达之前不把 child 交给调用方：父进程拿到 pid 才有意义。
    // 诊断计数放在这里：所有失败路径（boot 超时 / boot-fail / Worker 崩溃）都会让
    // hello.promise reject，所以一处就能覆盖全部分支。
    return hello.promise.then(
      () => {
        stats.boots += 1;
        stats.bootMs.push(child.hello.ms);
        if (stats.bootMs.length > 128) stats.bootMs.splice(0, 64);
        return child;
      },
      (error: unknown) => {
        stats.bootFailures += 1;
        throw error;
      },
    );
  };

  return {
    spawn,
    get stats(): RuntimeHostStats {
      return stats;
    },
    async run(startOptions) {
      const child = await spawn();
      const stdout: Uint8Array[] = [];
      const stderr: Uint8Array[] = [];
      child.onStdout((chunk) => stdout.push(chunk));
      child.onStderr((chunk) => stderr.push(chunk));
      try {
        await child.start(startOptions);
        const result = await child.exited;
        return {
          pid: child.pid,
          hello: child.hello,
          code: result.code,
          signal: result.signal,
          stdout: concatBytes(stdout),
          stderr: concatBytes(stderr),
        };
      } catch (error) {
        // start 失败/等 start-ok 超时：子 Worker 必须收掉，不然线程泄漏。
        child.terminate();
        throw error;
      }
    },
    dispose() {
      disposed = true;
      for (const child of [...live]) child.terminate();
    },
  };
}

// 子侧：在子 Worker 里跑起来。

/** 子 Worker 全局的最小子集（`self` 直接满足；单测用假管道）。 */
export interface RuntimeChildScope {
  postMessage(message: unknown, transfer?: RuntimeTransferable[]): void;
  addEventListener(type: "message", listener: (event: RuntimeMessageEvent) => void): void;
}

export interface RuntimeChildOptions {
  readonly scope: RuntimeChildScope;
  /**
   * 从 boot 帧的端口建 capability 同步传输。
   *
   * 浏览器里由 app 注入 `attachDshCapabilityClient(port,{dataBytes})`：
   * node-runtime 不能反向依赖 runtime 包，所以这个工厂放在壳里。
   */
  readonly capabilityFromPort?: (
    port: RuntimeMessagePort,
    dataBytes: number | undefined,
    /** fd 属主 realm（= boot 帧的 fdOwnerTag）；客户端把它写进 sync-init。 */
    realm?: number,
  ) => CapabilitySyncTransport;
  /** 单测/宿主直连：直接给同步传输，忽略 boot 帧的 capPort。 */
  readonly capability?: CapabilitySyncTransport;
  /** rustls wasm 字节；不传时 node:tls 诚实不可用。 */
  readonly tlsWasm?: Uint8Array;
  /** 预留：子 Worker 再起子 Worker（v1 不支持，仍接在参数上以便后续 fork 复用）。 */
  readonly spawnWorker?: () => RuntimeMessageEndpoint;
  /**
   * 把子进程的 `console` 装到 `globalThis.console` 并接到 stdout/stderr 帧上。
   *
   * 默认开：浏览器子 Worker 里 Worker 原生 console 页面看不到，必须重定向。Node 单测
   * 在宿主进程里跑同一份代码，覆盖 `globalThis.console` 会把测试框架自己的输出也劫持
   * 进 stdout 帧 —— 所以单测传 `false`，改用 `process.stdout.write` 验证。
   */
  readonly installConsole?: boolean;
  readonly onLog?: (message: string) => void;
  /**
   * 子侧装配完运行时后的挂接点（app Worker 入口用它装 pty/worker_threads/虚拟模块）。
   *
   * 为什么是回调：这些模块的装配需要 loader/fs/path，且某些适配器要用 runtime 包的
   * 线协议（node-runtime 不能反向依赖 runtime）。app 的 Worker 入口（同一线程）拿到
   * 这些对象后按 features/channels 自己装，node-runtime 保持通用。
   */
  readonly wire?: (context: RuntimeWireContext) => void;
}

/** {@link RuntimeChildOptions.wire} 的上下文。 */
export interface RuntimeWireContext {
  readonly runtime: NodeRuntime;
  readonly loader: ModuleLoader;
  readonly path: PathModule;
  readonly fs: FsHost;
  /** `/opt/dsh` 只读树（worker_threads 虚拟模块建独立 loader 时要同一份索引）。 */
  readonly tree: { readonly mountPath: string; readonly volume: TreeVolume };
  readonly features: RuntimeChildFeatures | undefined;
  /** host 级外网配置（wisp servers + 可选 DoH）；缺省只装 guest 网络。 */
  readonly network?: {
    readonly servers: readonly string[];
    readonly doh?: string;
  };
  /** 附加通道（boot 帧 transfer 进来的；name → 端口）。 */
  readonly channels: Readonly<Record<string, RuntimeMessagePort>>;
}

/**
 * 子进程在 guest 里的动态身份。
 *
 * boot 时只知道宿主 pid（guest 的 pid 要到 start 帧才到），之后由 `runScript` 补齐；
 * `process.ppid` 与 `process.getuid()` 等**实时读**这个对象，所以 start 之后立刻生效。
 */
interface ChildIdentity {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  gid: number;
  euid: number;
  egid: number;
}

interface ChildRuntime {
  readonly runtime: NodeRuntime;
  readonly loader: ModuleLoader;
  readonly path: PathModule;
  readonly fs: FsHost;
  readonly identity: ChildIdentity;
}

function createLoggedProcessHost(
  transport: CapabilitySyncTransport,
  log: (message: string) => void,
): ProcessHost {
  const inner = createVmProcessHost(transport);
  const decoder = new TextDecoder();
  const summary = (spec: ExecSpec): string =>
    `cmd=${JSON.stringify(spec.cmd)} args=${JSON.stringify([...(spec.args ?? [])])} cwd=${spec.cwd ?? "-"} ` +
    `envKeys=${String(Object.keys(spec.env ?? {}).length)} stdin=${String(spec.input?.byteLength ?? 0)}B timeout=${String(spec.timeoutMs ?? 0)}`;
  const describe = (result: ExecResult): string =>
    `code=${String(result.code)} stdout=${String(result.stdout.byteLength)}B stderr=${String(result.stderr.byteLength)}B ` +
    `stdoutHead=${JSON.stringify(decoder.decode(result.stdout.subarray(0, 120)))} stderrHead=${JSON.stringify(decoder.decode(result.stderr.subarray(0, 120)))}`;
  return {
    runSync(spec: ExecSpec): ExecResult {
      const started = performance.now();
      try {
        const result = inner.runSync(spec);
        log(
          `[process-host] runSync ${summary(spec)} -> ${describe(result)} (${(performance.now() - started).toFixed(1)}ms)`,
        );
        return result;
      } catch (error) {
        log(`[process-host] runSync ${summary(spec)} threw ${errorText(error)}`);
        throw error;
      }
    },
    async run(spec: ExecSpec): Promise<ExecResult> {
      const started = performance.now();
      try {
        const result = await inner.run(spec);
        log(
          `[process-host] run ${summary(spec)} -> ${describe(result)} (${(performance.now() - started).toFixed(1)}ms)`,
        );
        return result;
      } catch (error) {
        log(`[process-host] run ${summary(spec)} threw ${errorText(error)}`);
        throw error;
      }
    },
  };
}

/**
 * 带诊断日志的 FsHost：记录 open/read/close 与 fd→path，定位"某个文件被读成空/
 * 内容泄漏"的问题。只在 features.diagnostics 的 DSH 子进程里套一层。
 */
function createLoggedFsHost(base: FsHost, log: (message: string) => void): FsHost {
  const paths = new Map<number, string>();
  return {
    ...base,
    open(path, flags, mode) {
      const fd = base.open(path, flags, mode);
      paths.set(fd, path);
      log(`[fs] open ${path} flags=${String(flags)} -> fd=${String(fd)}`);
      return fd;
    },
    read(fd, buffer, offset, length, position) {
      const count = base.read(fd, buffer, offset, length, position);
      if (count === 0 || paths.has(fd)) {
        log(`[fs] read fd=${String(fd)} (${paths.get(fd) ?? "?"}) ${String(count)}B`);
      }
      return count;
    },
    write(fd, buffer, offset, length, position) {
      const count = base.write(fd, buffer, offset, length, position);
      if (paths.has(fd))
        log(`[fs] write fd=${String(fd)} (${paths.get(fd) ?? "?"}) ${String(count)}B`);
      return count;
    },
    close(fd) {
      const path = paths.get(fd);
      paths.delete(fd);
      base.close(fd);
      if (path !== undefined) log(`[fs] close fd=${String(fd)} (${path})`);
    },
  };
}

interface ChildRuntimeOptions {
  readonly transport: CapabilitySyncTransport;
  readonly assets: { readonly index: LibIndex; readonly bytes: Uint8Array };
  readonly tree: TreeVolume;
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly argv: string[];
  readonly pid: number;
  /** fd 表的属主 tag（见 {@link RuntimeBootFrame.fdOwnerTag}）；缺省 1。 */
  readonly fdOwnerTag?: number;
  readonly stdout: { write(chunk: string | Uint8Array): unknown };
  readonly stderr: { write(chunk: string | Uint8Array): unknown };
  /** fd 0/1/2 的 stdio 宿主（`fs.writeSync(1)` 走 stdout 帧，不写 capd 的真 fd）。 */
  readonly stdio?: ChildStdioHost;
  /** `process.kill(process.pid, signal)`：由父/宿主决定优雅退出（见 startRuntimeChild 的 handleSignal）。 */
  readonly onSelfSignal?: (signal: string) => void;
  /** 能力开关（tree aliases / diagnostics）。 */
  readonly features?: RuntimeChildFeatures;
  /** rustls wasm 字节；不传时 node:tls 诚实不可用。 */
  readonly tlsWasm?: Uint8Array;
  /**
   * 诊断日志：子侧 runtime-host 的 process host 每次 exec 的输入/输出摘要。
   * 由 startRuntimeChild 接到子进程 stderr 帧上（只在 features.diagnostics 时传）。
   */
  readonly onLog?: (message: string) => void;
}

/**
 * 组一个「子进程形态」的 Node 运行时：fs 相对路径按 `process.cwd()` 解析、`child_process`
 * 是空宿主（嵌套 fork 如实 ENOTSUP）、不装 http 假面。另外接三条真进程语义：
 * `process.kill` → capd `/kill`；`/proc` 虚拟视图且 `/proc/self` 重映射到 guest pid；
 * fd 0/1/2 的 stdio 宿主（`fs.writeSync(1)` 写 stdout 帧，不写 capd 的真 fd）。
 */
function createChildRuntime(options: ChildRuntimeOptions): ChildRuntime {
  const diagnostic = options.onLog ?? (() => {});
  // 运行时唯一一张 fd 表：capd 的真 fd 在这里换号，stdio/proc/树/预取共用它。
  const fdTable = new FdTable(options.fdOwnerTag ?? 1);
  const capdFs = createCapdFsHost(options.transport, fdTable);
  const treeFs = createTreeFsHost(options.tree, TREE_MOUNT, fdTable);
  // DSH profile 的 `node_modules/<scope>` 是软链，overlay 是纯词法前缀路由；
  // 不做别名，模块解析会绕回 capd。别名是纯数据，从 boot 帧来。
  const aliases: FsAlias[] = (options.features?.treeAliases ?? []).map((alias) => ({
    from: alias.from,
    to: alias.to,
  }));
  const overlay = createOverlayFsHost(
    TREE_MOUNT,
    treeFs,
    capdFs,
    aliases.length === 0 ? undefined : aliases,
    fdTable,
  );
  let runtime: NodeRuntime | null = null;
  /** guest 身份（boot 时只有宿主 pid；start 帧到了由 runScript 补齐）。 */
  const identity: ChildIdentity = {
    pid: options.pid,
    ppid: 0,
    pgid: 0,
    uid: 0,
    gid: 0,
    euid: 0,
    egid: 0,
  };
  /**
   * `process.kill(pid, signal)` 的宿主实现。
   *
   * 规则（Node 语义 + guest 真信号）：
   *   - 自指（pid === 自己的 guest pid）：走 `onSelfSignal` 优雅退出（有监听者先 emit，
   *     没有监听者按默认动作 exit by signal）；signal 0 只做存在性探测返回 true。
   *   - 其它 pid（含负数 = 进程组）：**原样**转到 capd `/kill`，由 guest 内核投递真信号。
   *     失败时 capd 的真实 errno（ESRCH/EPERM/EINVAL）原样抛出，不吞成 false。
   */
  const kill = (pid: number, signal?: number | string): boolean => {
    if (pid === identity.pid && identity.pid > 0) {
      const name = normalizeSignalName(signal);
      if (name === null) return true; // signal 0：自己一定存在
      const onSelfSignal = options.onSelfSignal;
      if (onSelfSignal === undefined) {
        throw Object.assign(
          new Error("kill: child runtime has no self-signal channel (runtime-host not wired)"),
          {
            code: "ENOSYS",
          },
        );
      }
      onSelfSignal(name);
      return true;
    }
    const params: Record<string, unknown> = { pid };
    // capd 的 /kill 同时接受名字（SIGINT）与数字（2）；数字 0 原样透传（存在性探测）。
    if (signal !== undefined) params.signal = typeof signal === "number" ? String(signal) : signal;
    options.transport.sync("kill", params);
    return true;
  };
  // cwd 取运行时的 `process.cwd()`：脚本可以 `process.chdir()`，相对路径要立刻跟着变。
  const cwdFs: FsHost = createCwdFsHost(overlay, () => runtime?.process.cwd() ?? options.cwd);
  // `/proc` 虚拟视图在最外层（与 DSH 主进程同款），随后把 `/proc/self` 重映射到 guest pid。
  const procFs = createProcFsHost(cwdFs, options.transport, {}, fdTable);
  const selfFs = createSelfProcHost(procFs, () => identity.pid);
  const baseFs: FsHost =
    options.stdio === undefined ? selfFs : createStdioFsHost(selfFs, options.stdio, fdTable);
  // 诊断：DSH 子进程的 fs 事件（open/read/close）接到 stderr 帧；普通 node 命令不套。
  const fs: FsHost =
    options.features?.diagnostics === true ? createLoggedFsHost(baseFs, diagnostic) : baseFs;
  // 真异步 fs lane（DSH 启动期的 fs 探测很多，同步 microtask 路径会拖慢 boot）。
  // 本地路由与父侧 bootstrap 共用 `createTreeLocalRoute`：别名与挂载链祖先同样就地读树，
  // 否则 `fs.promises` 走 profile 的 `node_modules/<scope>` 明细会绕回 capd。
  const treeRoute = createTreeLocalRoute({
    mountPath: TREE_MOUNT,
    host: treeFs,
    ...(aliases.length === 0 ? {} : { aliases }),
  });
  const asyncFs =
    typeof options.transport.request === "function"
      ? createAsyncCapdFsHost(options.transport, {
          local: treeRoute.route,
          localLink: treeRoute.link,
          fdTable,
          treeHost: treeFs,
          procHost: procFs,
          cwd: () => runtime?.process.cwd() ?? options.cwd,
          selfPid: () => identity.pid,
          ...(options.stdio === undefined ? {} : { stdioHost: baseFs }),
        })
      : undefined;

  runtime = createNodeRuntime({
    parts: { index: options.assets.index, bytes: options.assets.bytes },
    ...(options.tlsWasm === undefined ? {} : { tlsWasm: options.tlsWasm }),
    process: {
      version: options.assets.index.version,
      platform: "linux",
      pid: options.pid,
      ppid: identity.ppid,
      // 身份是动态的（start 帧才到），用 getter 让 getuid/getgid 立刻反映 guest 值。
      identity: () => identity,
      kill,
      cwd: () => options.cwd,
      env: options.env,
      argv: [...options.argv],
      stdout: options.stdout,
      stderr: options.stderr,
    },
    installGlobals: true,
    fs,
    ...(asyncFs === undefined ? {} : { asyncFs }),
    // capd 的 child_process：子运行时都能用（父侧 bootstrap 不走这里）。
    childProcess: {
      host:
        options.features?.diagnostics === true
          ? createLoggedProcessHost(options.transport, diagnostic)
          : createVmProcessHost(options.transport),
    },
  });

  const path = runtime.require("node:path") as PathModule;
  const loader = new ModuleLoader({
    fs,
    path,
    als: runtime.als,
    builtinRequire: runtime.require,
    process: runtime.process,
    // 子运行时读的是**同一份树容器**：里面已经是构建期预降级过的 function body，
    // 不把索引交给加载器的话，它会把预降级内容当原始源码再包一层 CJS（语义就错了）。
    tree: { mountPath: TREE_MOUNT, volume: options.tree },
  });
  runtime.setModuleLoader(loader);
  return {
    runtime,
    loader,
    path,
    fs,
    identity,
  };
}

/** 子 Worker 里脚本输出用的最小 Writable 形状（bundle 里的 Node 流实例满足）。 */
interface ChildOutputWritable {
  write(chunk: string | Uint8Array): boolean;
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  /** tty.WriteStream 的那批光标 API：npm 的进度条（Display/Progress）直接调用。 */
  cursorTo?: (x: number, y?: number | (() => void), callback?: () => void) => boolean;
  moveCursor?: (dx: number, dy: number, callback?: () => void) => boolean;
  clearLine?: (dir: number, callback?: () => void) => boolean;
  clearScreenDown?: (callback?: () => void) => boolean;
  getWindowSize?: () => [number, number];
}

/** 子 Worker 里 stdin 用的最小 Readable 形状。 */
interface ChildStdinReadable {
  push(chunk: Uint8Array | null): unknown;
  readonly readableFlowing?: boolean | null;
  listenerCount?(event: string): number;
}

/** `node:stream` 的结构化最小面：子运行时用的是 bundle 里 Node 自己的实现。 */
interface ChildStreamModule {
  Readable: new (options: {
    read(size: number): void;
    highWaterMark?: number;
  }) => ChildStdinReadable;
  Writable: new (options: {
    write(chunk: Uint8Array, encoding: string, callback: (error?: Error | null) => void): void;
    final(callback: (error?: Error | null) => void): void;
  }) => ChildOutputWritable;
}

/** 一条输出通道的信用窗口。 */
interface ChildOutputChannel {
  readonly k: "stdout" | "stderr";
  window: number;
  /** 窗口用完时挂起的 Writable write 回调；Writable 同一时刻只有一个在飞。 */
  pending: (() => void) | null;
}

/** util.inspect/format 的结构化最小面（bundle 里 Node 的 util 可能缺其中某个）。 */
interface ChildUtilModule {
  format?(...args: unknown[]): string;
  inspect?(value: unknown, options?: unknown): string;
}

/**
 * 子 Worker 入口逻辑。
 *
 * 这个函数返回后子 Worker 就进入事件循环等帧；脚本执行也是异步的（先回 start-ok
 * 再跑），所以父进程能拿到的时序与真实进程一致：start-ok → stdout → exit。
 */
export function startRuntimeChild(options: RuntimeChildOptions): void {
  const log = options.onLog ?? (() => {});
  const scope = options.scope;
  let childRuntime: ChildRuntime | null = null;
  /** boot 帧带来的 host 级外网配置（wire 阶段装配 external transport）。 */
  let childNetwork: { readonly servers: readonly string[]; readonly doh?: string } | undefined;
  let phase: "boot" | "ready" | "started" | "exited" = "boot";
  let exitSent = false;
  const startedAt = performance.now();

  // 脚本 stdio 的流式状态。
  // boot 期的诊断用下面的裸 writer（父进程可能还没挂 listener，父侧会缓冲）；脚本运行
  // 期换成真正的 Writable/Readable：`console.log`、`process.stdout.write`、
  // `process.stdin.pipe(process.stdout)` 都要求它们是 Node 流。
  const stdoutChannel: ChildOutputChannel = {
    k: "stdout",
    window: OUTPUT_WINDOW_BYTES,
    pending: null,
  };
  const stderrChannel: ChildOutputChannel = {
    k: "stderr",
    window: OUTPUT_WINDOW_BYTES,
    pending: null,
  };
  let stdinStream: ChildStdinReadable | null = null;
  /** 父进程已经发来 stdin-eof。 */
  let stdinEofReceived = false;
  /** 已经发过 stdin-want、还没收到对应帧。拉模式：一次只要一帧。 */
  let stdinWantOutstanding = false;
  /** 脚本真的读过 stdin（只有这种情况下退出前才等 EOF）。 */
  let stdinRequested = false;
  let resolveStdinEof: (() => void) | null = null;
  const stdinEof = new Promise<void>((resolve) => {
    resolveStdinEof = resolve;
  });
  /** 脚本 stdio 是否终端（start 帧才知道；fd 的 stat 形状与 isTTY 保持一致）。 */
  let stdinIsTTY = false;
  let stdoutIsTTY = false;
  let stderrIsTTY = false;
  /**
   * fd 0 的同步读缓冲：`fs.readSync(0, ...)` 只能消费已经到达的 stdin 帧。
   *
   * 为什么不能阻塞等下一帧：child 是单线程 Worker，等帧要跑事件循环，而 readSync 是同步
   * API —— `Atomics.wait` 会连消息投递一起挡住（死锁）。所以同步读只读缓冲；流式/异步
   * 读走拉模式 stdin-want。两条路共享同一批到达的字节（同时用两者会各拿一次，属已知限制）。
   */
  const stdinBuffer: Uint8Array[] = [];

  const send = (frame: RuntimeChildFrame): void => {
    const encoded = encodeRuntimeFrame(frame);
    scope.postMessage(encoded.message, encoded.transfer);
  };

  const stdoutWriter = {
    write(chunk: string | Uint8Array): boolean {
      const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
      // 拷一份独立 ArrayBuffer：chunk 的底层可能是 SAB（不能 transfer）。
      const copy = copyBytes(bytes);
      send({ v: 1, k: "stdout", chunk: copy.buffer });
      return true;
    },
  };
  const stderrWriter = {
    write(chunk: string | Uint8Array): boolean {
      const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
      const copy = copyBytes(bytes);
      send({ v: 1, k: "stderr", chunk: copy.buffer });
      return true;
    },
  };

  /**
   * 一帧输出：按 16 KiB 切帧、扣信用窗口；窗口用完时把 Writable 的回调挂起。
   *
   * `done` 恰好调用一次：窗口还够 → 立刻回调；否则等 credit 帧归还后回调。这就是
   * "guest 收下才 resolve" 一路传回脚本的真背压（而不是在 Worker 里无限排队）。
   */
  const writeOutput = (
    channel: ChildOutputChannel,
    chunk: string | Uint8Array,
    done: () => void,
  ): void => {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    if (bytes.byteLength === 0) {
      done();
      return;
    }
    for (let offset = 0; offset < bytes.byteLength; offset += MAX_OUTPUT_CHUNK) {
      // 拷一份独立 ArrayBuffer：chunk 的底层可能是 SAB（不能 transfer）。
      const frameBytes = copyBytes(bytes.subarray(offset, offset + MAX_OUTPUT_CHUNK));
      channel.window -= frameBytes.byteLength;
      send({ v: 1, k: channel.k, chunk: frameBytes.buffer });
    }
    if (channel.window > 0) done();
    else channel.pending = done;
  };

  /**
   * fd 0/1/2 的 stdio 宿主：`fs.writeSync(1/2)` 写 stdout/stderr 帧，`fs.readSync(0)` 读
   * stdin 缓冲，`fs.fstatSync(1)` 给 TTY/FIFO 形状。
   */
  const stdioHost: ChildStdioHost = {
    write(fd, chunk) {
      // 直接发帧，不碰 process.stdout 的 credit 窗口：fs.writeSync 是同步 API，等 credit
      // 就要阻塞 Worker 线程 → 死锁。代价是 fd 写没有端到端背压。
      const k: "stdout" | "stderr" = fd === 2 ? "stderr" : "stdout";
      for (let offset = 0; offset < chunk.byteLength; offset += MAX_OUTPUT_CHUNK) {
        const copy = copyBytes(chunk.subarray(offset, offset + MAX_OUTPUT_CHUNK));
        send({ v: 1, k, chunk: copy.buffer });
      }
      return chunk.byteLength;
    },
    read(_fd, buffer, offset, length) {
      let written = 0;
      while (written < length && stdinBuffer.length > 0) {
        const head = stdinBuffer[0] as Uint8Array;
        const take = Math.min(head.byteLength, length - written);
        buffer.set(head.subarray(0, take), offset + written);
        written += take;
        if (take === head.byteLength) stdinBuffer.shift();
        else stdinBuffer[0] = head.subarray(take);
      }
      return written;
    },
    fstat(fd) {
      const isTTY = fd === 1 ? stdoutIsTTY : fd === 2 ? stderrIsTTY : stdinIsTTY;
      return stdioStats(isTTY);
    },
  };

  /** stdout/stderr 的真 Writable：`console.log` / `process.stdout.write` / pipe 都要求它是流。 */
  const makeOutputWritable = (
    runtime: ChildRuntime,
    channel: ChildOutputChannel,
    isTTY: boolean,
    columns: number,
    rows: number,
  ): ChildOutputWritable => {
    const streamModule = runtime.runtime.require("node:stream") as ChildStreamModule;
    const writable = new streamModule.Writable({
      write(chunk, _encoding, callback) {
        writeOutput(channel, chunk, () => callback());
      },
      final(callback) {
        callback();
      },
    });
    writable.isTTY = isTTY;
    writable.columns = columns;
    writable.rows = rows;
    if (isTTY) {
      // 真 Node 的 TTY stdout/stderr 带 `cursorTo`/`clearLine` 这批方法（tty.WriteStream），
      // npm 的进度条（Display 里的 Progress）在 `isTTY` 时**直接调用**它们。
      // 我们不给的话：`npm view` 一渲染进度就 "this[#k].cursorTo is not a function"，
      // 整个 CLI 崩在输出层（用户看到的是 "Exit handler never called!" + 没有结果）。
      // 写标准 ANSI 序列就是真终端该有的行为（guest 那边是 pty，序列会被终端解释）。
      const ansi = (text: string, callback?: () => void): void => {
        writable.write(text);
        callback?.();
      };
      writable.cursorTo = (x: number, y?: number | (() => void), callback?: () => void) => {
        const row = typeof y === "number" ? y : undefined;
        ansi(
          row === undefined
            ? `\x1b[${String(x + 1)}G`
            : `\x1b[${String(row + 1)};${String(x + 1)}H`,
          typeof y === "function" ? y : callback,
        );
        return true;
      };
      writable.moveCursor = (dx: number, dy: number, callback?: () => void) => {
        const vertical = dy < 0 ? `\x1b[${String(-dy)}A` : dy > 0 ? `\x1b[${String(dy)}B` : "";
        const horizontal = dx < 0 ? `\x1b[${String(-dx)}D` : dx > 0 ? `\x1b[${String(dx)}C` : "";
        ansi(`${vertical}${horizontal}`, callback);
        return true;
      };
      writable.clearLine = (dir: number, callback?: () => void) => {
        ansi(`\x1b[${dir === 1 ? "0" : dir === -1 ? "1" : "2"}K`, callback);
        return true;
      };
      writable.clearScreenDown = (callback?: () => void) => {
        ansi("\x1b[0J", callback);
        return true;
      };
      writable.getWindowSize = (): [number, number] => [columns, rows];
    }
    return writable;
  };

  /** 已经往 stdin 流里推过 EOF（Readable 只允许 push(null) 一次）。 */
  let stdinEofPushed = false;

  /**
   * 真 stdin：拉模式 Readable。
   *
   * 只有脚本读它（`_read` 被调用）时才向父进程要一帧 —— guest 的 stdin 本身就是 pull 流，
   * 不读就不该碰（否则会偷走终端 typeahead / 管道里剩下的数据）。
   */
  const makeStdinReadable = (runtime: ChildRuntime): ChildStdinReadable => {
    const streamModule = runtime.runtime.require("node:stream") as ChildStreamModule;
    const stream = new streamModule.Readable({
      highWaterMark: MAX_STDIN_CHUNK,
      read() {
        stdinRequested = true;
        if (stdinEofReceived) {
          stdinWantOutstanding = false;
          if (!stdinEofPushed) {
            stdinEofPushed = true;
            stdinStream?.push(null);
          }
          return;
        }
        if (stdinWantOutstanding) return;
        stdinWantOutstanding = true;
        send({ v: 1, k: "stdin-want", max: MAX_STDIN_CHUNK });
      },
    });
    return stream;
  };

  /**
   * 子进程的全局 console：脚本里的 `console.log` 必须进 stdout 帧。
   *
   * 为什么不能留给 Worker 原生 console：它在页面/Playwright 里看不到，`__dshweb.exec("node …")`
   * 的结果会是空的。这里用 `node:util` 的 format/inspect，保持 Node 的格式化语义；
   * util 不可用时退化成最小拼接，不静默丢输出。
   */
  const installChildConsole = (runtime: ChildRuntime): void => {
    const processShim = runtime.runtime.process;
    let util: ChildUtilModule = {};
    try {
      util = runtime.runtime.require("node:util") as ChildUtilModule;
    } catch (error) {
      log(
        `[runtime-host] failed to load node:util in child; console falls back to minimal formatting: ${errorText(error)}`,
      );
    }
    const fallback = (value: unknown): string => {
      if (typeof value === "string") return value;
      try {
        return JSON.stringify(value) ?? String(value);
      } catch {
        return String(value);
      }
    };
    const format = (...args: unknown[]): string => {
      if (typeof util.format === "function") {
        try {
          return util.format(...args);
        } catch {
          // 落到最小格式。
        }
      }
      return args.map((arg) => (typeof arg === "string" ? arg : fallback(arg))).join(" ");
    };
    const inspect = (value: unknown, options?: unknown): string => {
      if (typeof util.inspect === "function") {
        try {
          return util.inspect(value, options);
        } catch {
          // 落到 JSON。
        }
      }
      return fallback(value);
    };
    const write = (target: () => unknown, text: string): void => {
      try {
        (target() as { write(chunk: string): unknown }).write(text);
      } catch {
        // 输出流已结束/销毁：console 不能因此把脚本弄崩（与 Node 一致，写到坏 stdout 会报错；
        // 这里退一步只丢弃，进程退出码仍由脚本决定）。
      }
    };
    const out = (): unknown => processShim.stdout;
    const err = (): unknown => processShim.stderr;
    const line = (target: () => unknown, text: string): void => write(target, `${text}\n`);
    const consoleObject: Record<string, unknown> = {
      log: (...args: unknown[]) => line(out, format(...args)),
      info: (...args: unknown[]) => line(out, format(...args)),
      debug: (...args: unknown[]) => line(out, format(...args)),
      dir: (value: unknown, options?: unknown) => line(out, inspect(value, options)),
      trace: (...args: unknown[]) => line(err, `Trace: ${format(...args)}`),
      warn: (...args: unknown[]) => line(err, format(...args)),
      error: (...args: unknown[]) => line(err, format(...args)),
      assert: (condition: unknown, ...args: unknown[]) => {
        if (condition) return;
        line(err, `Assertion failed${args.length === 0 ? "" : `: ${format(...args)}`}`);
      },
      table: (value: unknown) => line(out, inspect(value)),
      time: () => {},
      timeEnd: () => {},
      timeLog: () => {},
      group: () => {},
      groupCollapsed: () => {},
      groupEnd: () => {},
      count: () => {},
      countReset: () => {},
      timeStamp: () => {},
    };
    (globalThis as { console?: unknown }).console = consoleObject;
  };

  /** `-e/-p/--input-type` 执行体：与 Worker `eval: true` 入口共用 `runEvalEntry`。 */
  const runEvalSource = (runtime: ChildRuntime, spec: RuntimeEvalSpec): void => {
    runEvalEntry(
      {
        process: runtime.runtime.process,
        loader: runtime.loader,
        requireBuiltin: (id) => runtime.runtime.require(id),
      },
      spec,
    );
  };

  const formatUncaught = (error: unknown, fallback?: string): string => {
    if (error instanceof Error) {
      const stack = error.stack ?? `${error.name}: ${error.message}`;
      return `Uncaught ${stack}\n`;
    }
    if (typeof error === "string" && error !== "") return `Uncaught ${error}\n`;
    return `Uncaught ${fallback ?? "unknown error"}\n`;
  };

  const sendExit = (code: number | null, signal: string | null): void => {
    if (exitSent || phase === "exited") return;
    // Node 语义：真正退出前**同步**跑 `process.on('exit')` 的监听者（参数是退出码）。
    // npm 的 ExitHandler 就是在这里打印真正的失败原因（`#handleProcessExit`）——
    // 不跑的话 `npm` 失败时只有 exit 1，输出整段消失（排查一次要花很久）。
    // 被信号杀死时不发（Node 里默认信号终止不会触发 'exit'）。
    const runtime = childRuntime;
    if (code !== null && runtime !== null) {
      try {
        runtime.runtime.process.emit("exit", code);
      } catch (error) {
        // 监听者抛错不能阻断退出：Node 会打印后继续退出，我们写到 stderr 帧即可。
        stderrWriter.write(
          `Uncaught ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
        );
      }
    }
    phase = "exited";
    exitSent = true;
    send({ v: 1, k: "exit", code, signal });
  };

  /**
   * 一个信号真的到了脚本（父进程的 signal 帧，或 `process.kill(process.pid, …)`）。
   *
   * Node 语义：有监听者时默认动作被抑制，由监听者决定（DSH 的 SIGTERM handler 会走
   * dispose 再 `process.exit`）；没有监听者时按默认动作退出 —— 我们把这个信号名一路
   * 传回 guest（kwcmd 复位 disposition 后 `raise(sig)`，shell 看到 128+n）。
   */
  function handleSignal(signal: string): void {
    if (exitSent) return;
    const runtime = childRuntime;
    if (runtime === null) {
      // boot/start 之前收到信号：没有脚本可通知，按默认动作结束。
      sendExit(null, signal);
      return;
    }
    const processShim = runtime.runtime.process;
    if (typeof processShim.listenerCount === "function" && processShim.listenerCount(signal) > 0) {
      try {
        processShim.emit(signal);
      } catch (error) {
        // 监听者同步调用了 process.exit()：按 Node 语义立即以该 code 退出。
        if (isProcessExit(error)) {
          sendExit(typeof error.exitCode === "number" ? error.exitCode : 0, null);
          return;
        }
        stderrWriter.write(formatUncaught(error));
        sendExit(1, null);
      }
      return;
    }
    sendExit(null, signal);
  }

  // 脚本里的异步异常（setTimeout 回调等）走 Worker 的 error 事件：映射成 exit 1，
  // 有 ERR_PROCESS_EXIT 时用它的 exitCode（process.exit 在异步回调里也一样）。
  const errorScope = scope as unknown as {
    addEventListener?: (
      type: string,
      listener: (event: {
        error?: unknown;
        reason?: unknown;
        message?: string;
        preventDefault?(): void;
      }) => void,
    ) => void;
  };
  errorScope.addEventListener?.("error", (event) => {
    event.preventDefault?.();
    if (isProcessExit(event.error)) {
      const exitCode = typeof event.error.exitCode === "number" ? event.error.exitCode : 0;
      sendExit(exitCode, null);
      return;
    }
    if (phase !== "boot") stderrWriter.write(formatUncaught(event.error, event.message));
    sendExit(1, null);
  });
  // 脚本的异步收尾里 `process.exit()` 抛出的 ERR_PROCESS_EXIT 会走 unhandledRejection
  // （DSH 的 SIGTERM handler 就是在 dispose 的 promise 里 forceExit）。真 Worker 派发的是
  // unhandledrejection 而不是 error；不接住就只能等父进程宽限后硬杀（等于没有优雅关停）。
  errorScope.addEventListener?.("unhandledrejection", (event) => {
    const reason = event.reason;
    if (reason === undefined) return; // 假 scope（单测）可能把别的消息派到这里
    if (isProcessExit(reason)) {
      // 真 Node 里 `process.exit()` 不产生异常；这里只是哨兵，已经被消费成真实退出码，
      // 必须 preventDefault —— 否则浏览器会把没人 await 的 rejection 打成
      // "Uncaught (in promise) Error: process.exit(0)"（pnpm 的 pass-through 收尾就是
      // `passThruToNpm()` 里 await 之后 `process.exit(status)`，看日志的人会以为是错误）。
      event.preventDefault?.();
      const exitCode = typeof reason.exitCode === "number" ? reason.exitCode : 0;
      sendExit(exitCode, null);
      return;
    }
    if (phase !== "boot") stderrWriter.write(formatUncaught(reason));
    sendExit(1, null);
  });

  const handleBoot = (frame: RuntimeBootFrame): void => {
    if (phase !== "boot") {
      log("[runtime-host] already booted; ignoring duplicate boot frame");
      return;
    }
    childNetwork = frame.network;
    try {
      // 只读树**先**解析：这一步是同步的（15–30 ms），必须在 capability lane 起来之前做完。
      // transport 一建立就会发 `sync-init`，Broker 的同步循环随即开跑；把树解析放在后面，
      // 子运行时"lane 已就绪但事件循环卡在解析上"的窗口会顶住所有同步调用。
      const treeStarted = performance.now();
      const volume = parseTreeBlob(new Uint8Array(frame.tree));
      let transport = options.capability;
      if (
        transport === undefined &&
        frame.capPort !== undefined &&
        options.capabilityFromPort !== undefined
      ) {
        transport = options.capabilityFromPort(frame.capPort, frame.capLaneBytes, frame.fdOwnerTag);
      }
      if (transport === undefined) {
        phase = "exited";
        send({
          v: 1,
          k: "boot-fail",
          message:
            "child runtime has no capability transport: the boot frame has no capPort and no capabilityFromPort was injected.",
          code: "ERR_RUNTIME_HOST_NO_CAPABILITY",
        });
        return;
      }
      // 能力开关（diagnostics / treeAliases）与附加通道（pty 等）。
      const features = frame.features;
      const channels = frame.channels ?? {};
      const runtime = createChildRuntime({
        transport,
        ...(frame.tlsWasm === undefined ? {} : { tlsWasm: new Uint8Array(frame.tlsWasm) }),
        assets: { index: frame.index, bytes: new Uint8Array(frame.nodeLib) },
        tree: volume,
        cwd: "/",
        env: {},
        argv: ["/usr/bin/node"],
        pid: frame.pid,
        ...(frame.fdOwnerTag === undefined ? {} : { fdOwnerTag: frame.fdOwnerTag }),
        stdout: stdoutWriter,
        stderr: stderrWriter,
        stdio: stdioHost,
        onSelfSignal: handleSignal,
        // 诊断：把 process host 的每次 exec 摘要接到 stderr 帧（仅 diagnostics 开启时）。
        onLog: (message) => {
          if (features?.diagnostics === true) stderrWriter.write(`${message}\n`);
        },
        ...(features === undefined ? {} : { features }),
      });
      childRuntime = runtime;
      // app Worker 入口的最后一步装配（pty backend / worker_threads / 网络 / 虚拟模块等）。
      // 装不起来就让这次 boot 直接失败：扩展缺失时"继续跑半个运行时"只会在后面变成
      // 更远、更难解释的报错（父侧看到 boot-fail 并把原因带回页面）。
      try {
        options.wire?.({
          runtime: runtime.runtime,
          loader: runtime.loader,
          path: runtime.path,
          fs: runtime.fs,
          tree: { mountPath: TREE_MOUNT, volume },
          features,
          ...(childNetwork === undefined ? {} : { network: childNetwork }),
          channels,
        });
      } catch (error) {
        throw new Error(`runtime extension setup failed: ${errorText(error)}`);
      }
      // 启动自检：只读树必须真的能读；读不到（没有树/文件缺失）时如实给 null。
      let treeProbeBytes: number | null = null;
      try {
        const fs = runtime.runtime.require("node:fs") as {
          readFileSync(path: string): Uint8Array;
        };
        treeProbeBytes = fs.readFileSync(`${TREE_PROBE_PATH}`).byteLength;
      } catch (error) {
        log(`[runtime-host] startup probe failed to read ${TREE_PROBE_PATH}: ${errorText(error)}`);
      }
      const elapsed = performance.now() - startedAt;
      phase = "ready";
      send({
        v: 1,
        k: "hello",
        pid: frame.pid,
        nodeVersion: frame.index.version,
        ms: Math.round(elapsed),
        treeProbeBytes,
      });
      log(
        `[runtime-host] child runtime ready: ${String(volume.files)} tree files, parsed in ${(performance.now() - treeStarted).toFixed(0)} ms`,
      );
    } catch (error) {
      phase = "exited";
      send({
        v: 1,
        k: "boot-fail",
        message: `child runtime initialization failed: ${error instanceof Error ? (error.message ?? String(error)) : String(error)}`,
      });
    }
  };

  /** 让脚本排下的微任务/immediate 跑一轮（不把自身算进 NodeRuntime.activity）。 */
  const drainEventLoop = (): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, 0);
      (timer as unknown as { unref?: () => void }).unref?.();
    });

  const runScript = async (frame: RuntimeStartFrame): Promise<void> => {
    const runtime = childRuntime;
    if (runtime === null) {
      stderrWriter.write("runtime-host: child runtime has not booted; cannot run script\n");
      sendExit(1, null);
      return;
    }
    const processShim = runtime.runtime.process;
    if (!frame.cwd.startsWith("/")) {
      stderrWriter.write(`runtime-host: cwd must be an absolute path: ${frame.cwd}\n`);
      sendExit(1, null);
      return;
    }
    // 把 start 帧翻译成进程状态：pid / ppid / uid / gid / argv / env / cwd。
    // env 只来自 start 帧（guest 的 env）：子进程的 process.env 是它自己的，不混宿主全局。
    // 进程身份（1:1 绑定）：pid/ppid/uid/gid 全部来自 guest 的 start 帧，宿主合成 pid 只在
    // boot 阶段存在；identity 是动态对象，getuid()/getpid() 立刻反映这里的值。
    if (frame.pid !== undefined) {
      processShim.pid = frame.pid;
      runtime.identity.pid = frame.pid;
    }
    processShim.ppid = frame.ppid ?? 0;
    runtime.identity.ppid = processShim.ppid;
    runtime.identity.pgid = frame.pgid ?? 0;
    runtime.identity.uid = frame.uid ?? 0;
    runtime.identity.euid = runtime.identity.uid;
    runtime.identity.gid = frame.gid ?? 0;
    runtime.identity.egid = runtime.identity.gid;
    processShim.argv.splice(0, processShim.argv.length, ...frame.argv);
    for (const key of Object.keys(processShim.env)) delete processShim.env[key];
    for (const [key, value] of Object.entries(frame.env ?? {})) {
      if (value !== undefined) processShim.env[key] = value;
    }
    processShim.chdir(frame.cwd);

    // 真 stdio：脚本里的 console.log / process.stdout.write / process.stdin.pipe 都靠它们。
    // 必须在脚本开始前装好（脚本第一行就可能写输出/读输入）。
    stdinIsTTY = frame.isTTY?.stdin === true;
    stdoutIsTTY = frame.isTTY?.stdout === true;
    stderrIsTTY = frame.isTTY?.stderr === true;
    stdinStream = makeStdinReadable(runtime);
    processShim.stdin = stdinStream;
    processShim.stdout = makeOutputWritable(
      runtime,
      stdoutChannel,
      stdoutIsTTY,
      frame.cols ?? 0,
      frame.rows ?? 0,
    );
    processShim.stderr = makeOutputWritable(
      runtime,
      stderrChannel,
      stderrIsTTY,
      frame.cols ?? 0,
      frame.rows ?? 0,
    );
    if (options.installConsole !== false) installChildConsole(runtime);

    // start-ok 的 pid 是 guest 里的真实 pid；宿主 pid 父侧本地就有。
    send({ v: 1, k: "start-ok", pid: processShim.pid });
    try {
      if (frame.eval !== undefined) {
        runEvalSource(runtime, frame.eval);
      } else {
        const script = frame.script ?? "";
        const scriptPath = script.startsWith("/")
          ? normalizeAbsolute(script)
          : normalizeAbsolute(`${frame.cwd}/${script}`);
        // 入口按 Node 24 语义走 loadEntry：TLA 入口会被异步求值并返回 Promise，
        // import.meta.main 也由它标记（否则 `node bin.js web` 这类 CLI 入口无法启动）。
        await runtime.loader.loadEntry(scriptPath);
      }
      await drainEventLoop();
      // 只有脚本真的读过 stdin 才等 EOF：`process.stdin.pipe(process.stdout)` 必须等
      // guest 的输入走完再退出；不读 stdin 的脚本（绝大多数）立刻进入空闲检查。
      if (stdinRequested && !stdinEofReceived) {
        await stdinEof;
        await drainEventLoop();
      }

      // 活动句柄归零后，再连续确认 2 个事件循环拍仍为空闲才退出，避免
      // "句柄刚释放，紧接着微任务/setImmediate 里又排了新句柄" 的竞态。
      let idleTicks = 0;
      while (idleTicks < 2 && !exitSent) {
        if (runtime.runtime.activity.isActive()) {
          idleTicks = 0;
          await runtime.runtime.activity.whenIdle();
        } else {
          idleTicks += 1;
          if (idleTicks < 2) await drainEventLoop();
        }
      }

      if (exitSent) return;
      const code = typeof processShim.exitCode === "number" ? processShim.exitCode : 0;
      sendExit(code, null);
    } catch (error) {
      if (isProcessExit(error)) {
        const exitCode = typeof error.exitCode === "number" ? error.exitCode : 0;
        sendExit(exitCode, null);
        return;
      }
      stderrWriter.write(formatUncaught(error));
      sendExit(1, null);
    }
  };

  scope.addEventListener("message", (event) => {
    let decoded: RuntimeFrame | null;
    try {
      decoded = decodeRuntimeFrame(event.data);
    } catch (error) {
      log(`[runtime-host] child received malformed frame: ${errorText(error)}`);
      return;
    }
    if (decoded === null) return;
    switch (decoded.k) {
      case "boot":
        handleBoot(decoded);
        return;
      case "start":
        if (phase !== "ready") {
          stderrWriter.write(`runtime-host: cannot start in state "${phase}"\n`);
          sendExit(1, null);
          return;
        }
        phase = "started";
        void runScript(decoded).catch((error: unknown) => {
          stderrWriter.write(formatUncaught(error));
          sendExit(1, null);
        });
        return;
      case "signal":
        // 真 Node 语义：有监听者 → emit 让它决定（DSH 的 SIGTERM handler 走 dispose 再
        // process.exit）；没有监听者 → 默认动作 exit by signal（父侧把信号名传给 guest）。
        handleSignal(decoded.signal);
        return;
      case "terminate":
        // 父进程随后会 terminate 这个 Worker；这里不需要（也来不及）做清理。
        return;
      case "stdin": {
        if (stdinStream === null) return;
        stdinWantOutstanding = false;
        const bytes = new Uint8Array(decoded.chunk);
        const streamConsuming =
          stdinStream.readableFlowing === true ||
          (stdinStream.listenerCount?.("data") ?? 0) > 0 ||
          (stdinStream.listenerCount?.("readable") ?? 0) > 0;
        if (!streamConsuming) {
          stdinBuffer.push(bytes.slice());
        }
        stdinStream.push(bytes);
        return;
      }
      case "stdin-eof": {
        stdinWantOutstanding = false;
        stdinEofReceived = true;
        if (!stdinEofPushed) {
          stdinEofPushed = true;
          stdinStream?.push(null);
        }
        resolveStdinEof?.();
        return;
      }
      case "credit": {
        // guest 收下了输出：归还窗口，把挂起的 Writable 回调放行（真背压）。
        const channel = decoded.stream === "stdout" ? stdoutChannel : stderrChannel;
        channel.window = Math.min(channel.window + decoded.bytes, OUTPUT_WINDOW_BYTES);
        if (channel.pending !== null && channel.window > 0) {
          const callback = channel.pending;
          channel.pending = null;
          callback();
        }
        return;
      }
      default:
        return;
    }
  });
}
