/**
 * VM worker：一台只提供"文件 + 进程能力"的 Linux（unkernel 里跑 Alpine）。
 * 只读树挂 `/opt/dsh`、数据盘挂 `/data`，起 guest 侧的 capability server；DSH 的 JS 在浏览器
 * Worker 里原生跑，文件操作回这边。没有机器快照：数据盘（IndexedDB 里的 CowDisk）是唯一跨会话状态。
 */
import {
  createKernel,
  bundledBoot,
  bundledKernelUrl,
  openDataDisk,
  loadKernelModule,
  type CowDisk,
  type CreateKernelOptions,
  type HostCommandContext,
  type HostCommandResult,
  type KernelInstance,
} from "unkernel/web";
import type { Pty, PtyEnd } from "unkernel";
import { parseTreeBlob, type TreeVolume } from "@dshweb/node-runtime/fs-tree";
import { RUNTIME_ASSETS } from "virtual:runtime-assets";
import {
  guestFetch,
  GuestConnectionPool,
  rawResponseHeaders,
  type GuestConnect,
  type GuestSocket,
} from "./bridge.ts";
import { capdConnect } from "./capd-connect.ts";
import {
  createPageAssetsReceiver,
  completePtyOpenSync,
  decodeGuestCommandFrame,
  encodeGuestCommandFrame,
  GUEST_COMMAND_MAX_PROCS,
  GUEST_PTY_MAX,
  type CapabilityRequest,
  type CapabilityResponse,
  type GuestCommandExec,
  type GuestCommandFrame,
  type GuestCommandReply,
  type GuestCommandStartFrame,
  type GuestPtyFrame,
  type GuestPtyOpenFrame,
  type MainToWorker,
  type NetDataFrame,
  type NetOpenRequest,
  type PreviewFetchFrame,
  type PreviewFetchReply,
  type PreviewSocketFrame,
  type VmMetrics,
  type WorkerToMain,
} from "./protocol.ts";
import { createTreeFs, loadTreeVolume } from "./tree-fs.ts";
import { createGuestProcessService } from "./guest-process.ts";
import { createGuestNetworkBackend } from "./guest-network.ts";
import { readWireFrame, writeWireFrame } from "./capability/wire-io.ts";
import {
  peekWireRequestOp,
  encodeWireRequest,
  decodeWireHeader,
  decodeWireResponse,
  WIRE_HEADER_BYTES,
} from "./capability/wire.ts";

const scope = self as unknown as {
  postMessage(message: WorkerToMain, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<MainToWorker>) => void) | null;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
};

const post = (message: WorkerToMain, transfer?: Transferable[]): void =>
  scope.postMessage(message, transfer ?? []);
const progress = (phase: string): void => post({ type: "progress", phase });
/** 诊断日志：默认关闭，页面订阅后转给调试代码或 e2e。 */
const log = (message: string): void => post({ type: "log", message });
const guestProcess = createGuestProcessService(log);
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * 页面统一投递的运行时资产（树容器；SAB 按引用共享，与 DSH Worker 是同一块内存）。
 * `assets` 为 `null` = 没有页面投递（探针/单测），回退到自己的 fetch。
 */
const pageAssets = createPageAssetsReceiver(scope, {
  onPageFailure: (message) =>
    log(`[assets] page failed to fetch runtime assets; falling back to local fetch: ${message}`),
});

/** guest 里 capability server 的监听端口；由启动器 ready 行给出。 */
let capabilityPort = 43110;
/**
 * capd TCP 桥**数据面**的 vsock 端口（ready 行的 `dataPort`）。
 *
 * 0 = 还没就绪（capd / boot.sh 没传 `--data-port`）：此时 `net.connect`/`listen`
 * 的数据面必须**立刻**给可读错误，不能假装成功、也不能让它挂到超时。
 */
let tcpDataPort = 0;
/** 当前 guest 启动器输出的 ready 行（冷启动期间有效）。 */
let bootReady: {
  readonly promise: Promise<{ capabilityPort: number; dataPort?: number }>;
  readonly resolve: (value: { capabilityPort: number; dataPort?: number }) => void;
  readonly reject: (error: Error) => void;
} | null = null;

let vm: KernelInstance | null = null;
/** Broker 交给 VM worker 的 capability 专用端口；不经过页面主线程。 */
let capabilityChannel: MessagePort | null = null;
/**
 * 页面预建的 guest 命令直连端口（VM↔DSH MessageChannel）的 VM 侧。
 *
 * guest 命令不经过 Broker：命令帧带流式数据（stdout/stdin）与体积/时延语义，
 * 塞进同步 SAB lane 会拖住文件调用。页面只把两个端口分别交给两个 Worker。
 */
let commandChannel: MessagePort | null = null;
/** Node 版本（`node -v` 快路径；来自页面共享的 node-runtime/index.json）。 */
let nodeVersion: string | null = null;
let starting: Promise<void> | null = null;
/** 只编译一次内核；数据盘模板与 createKernel 必须来自同一个 module。 */
let kernelModule: WebAssembly.Module | null = null;
/** 可写数据盘（/dev/wdb：发行版占 wda，DSH 树没有镜像盘）。 */
let dataDisk: CowDisk | null = null;
let dataDiskMode: "persistent" | "snapshot" = "persistent";
let dataDiskSizeMiB = 512;
/** 数据盘为什么不是持久盘；页面在 ready 后如实展示。 */
let dataDiskNotice: string | undefined;
/** 网络配置；guest 不启动网卡时保持 undefined。 */
let networkConfig:
  | {
      mode: "off" | "wisp";
      servers: readonly string[];
      routes?: Readonly<Record<string, string>>;
      doh?: string;
    }
  | undefined;
/** guest 里 DSH 进程的 pid（页面/监控用）；没启动或已退出时为 null。 */
let dshPid: number | null = null;

/** guest 里的能力进程。 */
let guest: Pty | null = null;
/**
 * 进程退出码。`undefined` = 还活着，数字 = 退出码，`null` = 被信号杀掉/未知。
 * 它是"启动失败"唯一的真相来源：不靠等 HTTP 超时去猜。
 */
let guestExit: number | null | undefined;
/** 我们主动停机器时，进程退出不算失败。 */
let stopping = false;
/** guest 输出的最后若干行，启动失败时贴给用户。 */
const GUEST_TAIL_LINES = 200;
const guestTail: string[] = [];

/** 创建冷启动期间等待启动器 ready 行的等待器。 */
function createBootReady(): NonNullable<typeof bootReady> {
  let resolve!: (value: { capabilityPort: number }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ capabilityPort: number }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 在 guest 里跑一条 shell 命令（`user` 默认是镜像里的普通用户）。 */
async function sh(
  command: string,
  options: { user?: string; cwd?: string; timeoutMs?: number } = {},
): Promise<string> {
  if (vm === null) throw new Error("machine is not running");
  const result = await vm.exec("sh", ["-c", command], {
    cwd: options.cwd ?? "/",
    maxBuffer: 4 << 20,
    signal: AbortSignal.timeout(options.timeoutMs ?? 180_000),
    ...(options.user === undefined ? {} : { user: options.user }),
  });
  return `${result.stdout}${result.stderr}`;
}

/**
 * 内核参数：没有 DSH 镜像盘了 —— `/opt/dsh` 的树由宿主容器提供，启动后经 9p 挂进
 * guest。剩下的可写盘只有数据盘。
 */
function kernelOptions(memoryMiB: number, cpus: number): CreateKernelOptions {
  const disks: CowDisk[] = [];
  if (dataDisk !== null) disks.push(dataDisk);
  // 有 wisp 服务器，或配了明文 HTTP 的 fetch 路由，都算"要装网卡"；两者都没有时 guest
  // 保持无网（不假装有网）。
  const routes = networkConfig?.routes ?? {};
  const wantsNetwork =
    networkConfig !== undefined &&
    (networkConfig.mode === "wisp" || Object.keys(routes).length > 0);
  return {
    // 发行版镜像也走 Range 懒读（7 MB，但同样按需）。
    // 路径由构建期 asset map 给出（带内容 hash）；绝对路径，不依赖 worker 脚本的 URL。
    distro: RUNTIME_ASSETS.distro.path,
    memoryMiB,
    cpus,
    jit: true,
    // 1 MiB 的 vsock 窗口（默认 256 KiB）：能力响应的单块上限跟着它走。
    vsock: { bufferSize: 1 << 20 },
    // 发行版镜像占 /dev/wda；数据盘是唯一的附加盘（/dev/wdb）。
    disks,
    ...(kernelModule === null ? {} : { kernel: kernelModule }),
    ...(wantsNetwork && networkConfig !== undefined
      ? {
          net: createGuestNetworkBackend({
            servers: networkConfig.servers,
            ...(Object.keys(routes).length === 0 ? {} : { routes }),
            ...(networkConfig.doh === undefined ? {} : { doh: networkConfig.doh }),
            log,
          }),
        }
      : {}),
  };
}

/**
 * 编译一次内核。
 *
 * 数据盘模板在内核 module 的自定义 section 里，而 `createKernel` 仍然需要同一份
 * module；两边各加载一次会让构建后的 wasm 被下载/编译两遍。这里只保留一份。
 */
async function ensureKernelModule(): Promise<WebAssembly.Module> {
  if (kernelModule !== null) return kernelModule;
  progress("加载内核");
  kernelModule = await loadKernelModule(bundledKernelUrl, { smp: true });
  return kernelModule;
}

/**
 * 打开数据盘。
 *
 * 正常路径是 IndexedDB 上的 `dshweb-data`；另一个标签页已经持有它时由页面先传
 * `mode: "snapshot"`，这里绝不和它抢写。格式不匹配/配额不足只让本次降级为内存盘，
 * 不清理用户已有的盘（是否重置由用户在 UI 里明确选择）。
 */
async function ensureDataDisk(module: WebAssembly.Module): Promise<void> {
  if (dataDisk !== null) return;
  const template = bundledBoot(module).datadisk;
  if (template === undefined)
    throw new Error("kernel has no unkernel.datadisk template; cannot create the data disk");
  const common = {
    name: "dshweb-data",
    version: "v1",
    template,
    size: dataDiskSizeMiB * 1024 * 1024,
    log: (message: string) => log(`[data] ${message}`),
    onError: (error: unknown) => log(`[data] write failed: ${errorText(error)}`),
  };
  try {
    dataDisk = await openDataDisk({ ...common, mode: dataDiskMode });
  } catch (error) {
    log(
      `[data] opening in ${dataDiskMode} mode failed; falling back to an in-memory disk: ${errorText(error)}`,
    );
    dataDisk = await openDataDisk({ ...common, mode: "snapshot" });
  }
  dataDiskNotice = dataDisk.notice;
  if (dataDiskNotice !== undefined) log(`[data] ${dataDiskNotice}`);
  log(
    `[data] ${dataDisk.persistent ? "persistent" : "in-memory"}, ` +
      `${((dataDisk.size ?? 0) / 1048576).toFixed(0)} MiB, identity=${dataDisk.identity ?? "?"}`,
  );
}

/**
 * 把 /dev/wdc 挂到 /data，并准备 DSH 的持久 HOME。
 *
 * unkernel 的 base init 通常会自动挂载带 `kwdata` 标签的数据盘；这里再检查一次，
 * 避免静默把 `$DSH_HOME` 写回内存层。挂载失败必须报错，不能假装数据会保留。
 */
async function prepareDataHome(): Promise<void> {
  const result = await sh(
    "if ! grep -q ' /data ' /proc/mounts; then " +
      "mkdir -p /data && mount -t ext4 /dev/wdb /data; fi; " +
      "if ! grep -q ' /data ' /proc/mounts; then echo DSHWEB_DATA_NOT_MOUNTED; exit 1; fi; " +
      "mkdir -p /data/dshhome /data/home && chown -R 1000:1000 /data/dshhome /data/home",
    { user: "root" },
  );
  if (result.includes("DSHWEB_DATA_NOT_MOUNTED")) {
    throw new Error(
      "the data disk /dev/wdb is not mounted on /data (the mount command failed). " +
        "Persistent state is not silently put on the in-memory layer; check the data disk template or the kernel log.",
    );
  }
}

/**
 * 准备 capability server 的根目录。
 *
 * 浏览器侧的操作最终以 guest 里的普通用户（1000）执行；目录必须属于它，否则第一次
 * 写入会在 guest 里拿到 EACCES，而不是在 Worker 侧得到可解释的错误。
 */
async function prepareCapabilityWorkspace(): Promise<void> {
  await sh("mkdir -p /workspace && chown 1000:1000 /workspace", {
    user: "root",
  });
}

// guest 命令 `node`（guest → runtime-host 子 Worker）。
//
// 这里只做三件事：Node CLI 解析（-v 本地快路径、未知 flag 退出 9）、进程表与并发上限、
// 把 host command 的 ctx 翻译成帧并把 stdout/stderr/stdin/exit 桥回来。真正的 Node 运行时与
// 模块加载在 DSH Worker 的子 Worker 里：VM Worker 不能当 JS 中转，一次同步 fs 阻塞就会拖死 9p/vsock。

/** `node` 能同时跑的 guest 进程上限。一个进程 = DSH 侧一个子 Worker = 一个宿主线程。 */
const GUEST_NODE_MAX_PROCS = GUEST_COMMAND_MAX_PROCS;
/** `node` 无脚本且非 TTY 时把 stdin 当脚本；上限防止无限缓冲。 */
const NODE_STDIN_SCRIPT_LIMIT = 8 << 20;
/** Node 对未知选项的退出码（`node --bad` → 9，与真 Node 一致）。 */
const NODE_BAD_OPTION_EXIT = 9;
/**
 * start 帧发出后等 DSH 侧回第一帧（start-ok/输出/退出）的上限。
 *
 * handler 不能无限阻塞：DSH Worker 挂了/命令服务没起时会一帧都不回。超时按真实原因
 * （runtime-host 无响应）报错并取消子进程；正常路径 start-ok 在 ~150 ms 内到。
 */
const GUEST_COMMAND_START_TIMEOUT_MS = 30_000;
/**
 * cmd 端口心跳：有活进程时每 5 s ping 一次；30 s 没有 pong 视为 DSH Worker 失联。
 *
 * MessagePort 没有 close 事件：DSH Worker 整个死掉时 VM 只看到一个永远安静的端口，仍在跑的
 * guest `node` 进程会永久挂着（等待 start-ok/exit 帧）。30 s 足够长到不会误杀启动期的大同步
 * 调用，又足够短到孤儿不是永久。
 */
const GUEST_COMMAND_HEARTBEAT_INTERVAL_MS = 5_000;
const GUEST_COMMAND_HEARTBEAT_TIMEOUT_MS = 30_000;
/** 读 guest `/proc/<pid>/stat` 的上限：只为填 ppid/pgid，不能拖慢命令启动。 */
const GUEST_PROC_STAT_TIMEOUT_MS = 2_000;

/** VM 侧一条 `node` guest 进程。 */
interface GuestNodeProc {
  readonly id: number;
  readonly ctx: HostCommandContext;
  /** 输出按到达顺序串行写进 guest（stdout/stderr 帧可能交替到达，顺序不能乱）。 */
  outputTail: Promise<void>;
  /** 已经结束（exit/error/cancel）：迟到的帧直接丢。 */
  settled: boolean;
  /** 丢弃输出（输出由 supervisor 消费、guest 管道无读者时用）。 */
  readonly discardOutput: boolean;
  /** discardOutput 时的输出尾部（失败现场：DSH 日志/堆栈）。 */
  tail: string;
  readonly done: (result: HostCommandResult) => void;
  /** start 帧的看门狗（收到第一帧就清掉）。 */
  startTimer?: ReturnType<typeof setTimeout>;
  /** stdin 拉模式状态：guest 的 stdin 是 pull 流，子进程要一帧才读一次。 */
  readonly stdin: {
    reader: ReadableStreamDefaultReader<Uint8Array> | null;
    reading: boolean;
    /** 子进程攒下的 want 数（不能合并丢失，否则子进程会少读几帧）。 */
    wants: number;
    done: boolean;
  };
}

let nextGuestProcId = 1;
const guestNodeProcs = new Map<number, GuestNodeProc>();

/** guest `xdg-open` 请求的等回执表（页面转发成功后回 `open-path-result`）。 */
let nextOpenPathId = 1;
const openPathWaiters = new Map<number, (answer: { ok: boolean; error?: string }) => void>();
/** 最近一次心跳 pong 的到达时刻（`Date.now()`）；心跳只在有活进程时开。 */
let lastHeartbeatPongAt = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

/** 往 DSH 侧发一帧；端口没了就只记日志（guest 已经拿到 127/1 的真实原因）。 */
const postGuestCommand = (frame: GuestCommandFrame): void => {
  const channel = commandChannel;
  if (channel === null) return;
  const encoded = encodeGuestCommandFrame(frame);
  try {
    channel.postMessage(encoded.message, encoded.transfer);
  } catch (error) {
    log(`[cmd] failed to post guest command frame ${frame.op}: ${errorText(error)}`);
  }
};

/** 开 cmd 端口心跳（有活进程时）；已经开着就复用。 */
function startCommandHeartbeat(): void {
  if (heartbeatTimer !== null) return;
  lastHeartbeatPongAt = Date.now();
  log(
    "[cmd] heartbeat started (live node processes; ping every 5 s, 30 s without pong = DSH Worker lost)",
  );
  heartbeatTimer = setInterval(() => {
    if (commandChannel === null || guestNodeProcs.size === 0) {
      stopCommandHeartbeat();
      return;
    }
    const silence = Date.now() - lastHeartbeatPongAt;
    if (silence > GUEST_COMMAND_HEARTBEAT_TIMEOUT_MS) {
      log(
        `[cmd] heartbeat timed out: no pong for ${String(Math.round(silence / 1000))} s ` +
          `(DSH Worker may be gone); cancelling all ${String(guestNodeProcs.size)} guest node processes`,
      );
      for (const proc of [...guestNodeProcs.values()]) {
        // 心跳失败 = runtime-host 已不可达：只能按"立刻收掉"处理，并给 guest 一句真话。
        postGuestCommand({
          v: 1,
          kind: "cmd",
          op: "cancel",
          id: proc.id,
          reason: "runtime-host heartbeat timeout",
        });
        void writeGuestStream(
          proc.ctx.stderr,
          `node: runtime-host unreachable (no heartbeat reply for ${String(Math.round(silence / 1000))} s); child process terminated\n`,
        ).then(() => finishGuestProc(proc, 1));
      }
      stopCommandHeartbeat();
      return;
    }
    postGuestCommand({ v: 1, kind: "cmd", op: "ping", id: 0, at: Date.now() });
  }, GUEST_COMMAND_HEARTBEAT_INTERVAL_MS);
}

function stopCommandHeartbeat(): void {
  if (heartbeatTimer === null) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

/** posix 路径归一（guest 里没有 path 模块；只处理 `.`/`..`/重复斜杠）。 */
function normalizeGuestPath(input: string): string {
  const absolute = input.startsWith("/") ? input : `/${input}`;
  const parts: string[] = [];
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** Node CLI 解析结果（-v/-e/-p/脚本/--input-type；未知 flag 退 9）。 */
type NodeCliParse =
  | { readonly kind: "version" }
  | {
      readonly kind: "exec";
      readonly exec: GuestCommandExec;
      readonly argv: readonly string[];
    }
  | { readonly kind: "stdin"; readonly argv: readonly string[] }
  | { readonly kind: "error"; readonly message: string; readonly code: number };

/**
 * 解析 guest `node` 的 argv（不含命令名）。
 *
 * 为什么放在 VM 侧：这些是 guest 命令自己的 CLI 语义；`-v` 不进子 Worker 是硬要求，
 * 未知 flag 的 `node: bad option: …` 与退出码 9 也不需要子运行时参与。
 */
function parseNodeCli(
  args: readonly string[],
  cwd: string,
  isTTY: { readonly stdin: boolean },
): NodeCliParse {
  const execPath = "/usr/bin/node";
  let inputType: "commonjs" | "module" = "commonjs";
  let script: string | null = null;
  let evalSource: string | null = null;
  let print = false;
  const scriptArgs: string[] = [];
  let noMoreFlags = false;

  const badOption = (option: string): NodeCliParse => ({
    kind: "error",
    message: `node: bad option: ${option}`,
    code: NODE_BAD_OPTION_EXIT,
  });

  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index] as string;
    if (!noMoreFlags && arg === "--") {
      noMoreFlags = true;
      continue;
    }
    if (!noMoreFlags && arg.length > 1 && arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const name = equals < 0 ? arg : arg.slice(0, equals);
      const inline = equals < 0 ? undefined : arg.slice(equals + 1);
      switch (name) {
        case "-v":
        case "--version":
          return { kind: "version" };
        case "-e":
        case "--eval":
        case "-p":
        case "--print": {
          if (evalSource !== null) return badOption(arg);
          const source = inline ?? args[++index];
          if (source === undefined) {
            return {
              kind: "error",
              message: `node: ${name} requires an argument`,
              code: NODE_BAD_OPTION_EXIT,
            };
          }
          evalSource = source;
          print = name === "-p" || name === "--print";
          // Node 在 -e/-p 之后停止解析选项：剩下的都是脚本参数。
          for (let rest = index + 1; rest < args.length; rest++)
            scriptArgs.push(args[rest] as string);
          index = args.length;
          break;
        }
        case "--input-type": {
          const value = inline ?? args[++index];
          if (value !== "commonjs" && value !== "module") {
            return badOption(`--input-type=${String(value)}`);
          }
          inputType = value;
          break;
        }
        case "--inspect":
        case "--inspect-brk":
        case "--inspect-wait":
          // 明确不支持：不要假装能连 DevTools，也不要落到宿主 Worker 的调试端口。
          return {
            kind: "error",
            message: `node: ${name} is not supported: the browser runtime has no inspector (DevTools debugging is unavailable)`,
            code: 1,
          };
        default:
          return badOption(arg);
      }
      continue;
    }
    // 第一个非选项参数是脚本；之后的参数原样进 process.argv。
    script = arg;
    for (let rest = index + 1; rest < args.length; rest++) scriptArgs.push(args[rest] as string);
    index = args.length;
  }

  if (evalSource !== null) {
    return {
      kind: "exec",
      exec: { mode: "eval", source: evalSource, print, inputType },
      argv: [execPath, ...scriptArgs],
    };
  }
  if (script !== null && script !== "-") {
    const absolute = script.startsWith("/")
      ? normalizeGuestPath(script)
      : normalizeGuestPath(`${cwd}/${script}`);
    return {
      kind: "exec",
      exec: { mode: "script", script: absolute },
      argv: [execPath, absolute, ...scriptArgs],
    };
  }
  // 没有脚本：`node -` 或非 TTY 的 `node` 从 stdin 读脚本；TTY 下 Node 会开 REPL，我们不支持。
  if (isTTY.stdin) {
    return {
      kind: "error",
      message:
        "node: interactive REPL is not supported (the browser runtime has no TTY REPL); use node -e '<code>' or node <script>",
      code: 1,
    };
  }
  return {
    kind: "stdin",
    argv: [execPath, ...(script === "-" ? [script] : []), ...scriptArgs],
  };
}

/** 把 stdin 收完当脚本源码（`node` / `node -` 的非 TTY 语义）；超限时如实报错。 */
async function readAllStdinSource(ctx: HostCommandContext): Promise<string> {
  const reader = ctx.stdin.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > NODE_STDIN_SCRIPT_LIMIT) {
        throw new Error(
          `stdin script exceeds the ${String(NODE_STDIN_SCRIPT_LIMIT)} byte limit (the browser runtime does not buffer without bound)`,
        );
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 流已经关闭。
    }
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

/** 往 guest 的流写一段数据（文本或字节）；guest 已经没了就静默（返回码由调用方如实给出）。 */
async function writeGuestStream(
  stream: WritableStream<Uint8Array | string>,
  data: Uint8Array | string,
): Promise<void> {
  let writer: WritableStreamDefaultWriter<Uint8Array | string> | null = null;
  try {
    writer = stream.getWriter();
    await writer.write(data);
  } catch {
    // guest 进程已消失：不把"写不进去"包装成成功。
  } finally {
    try {
      writer?.releaseLock();
    } catch {
      // 流已经出错/关闭。
    }
  }
}

/** 结束一条进程记录（幂等）：从进程表删掉并 resolve handler 的返回值。 */
function finishGuestProc(proc: GuestNodeProc, result: HostCommandResult): void {
  if (proc.settled) return;
  proc.settled = true;
  if (proc.startTimer !== undefined) clearTimeout(proc.startTimer);
  guestNodeProcs.delete(proc.id);
  // 没有活进程就不需要心跳（停止时也避免常驻定时器拖住 VM Worker）。
  if (guestNodeProcs.size === 0) stopCommandHeartbeat();
  proc.done(result);
}

/** 子进程要 stdin：读 guest stdin 一帧交过去（拉模式，一次 want 一帧）。 */
async function pumpGuestStdin(proc: GuestNodeProc, max: number): Promise<void> {
  const state = proc.stdin;
  state.wants += 1;
  if (state.reading || state.done) return;
  state.reading = true;
  const limit = max > 0 ? max : 16 * 1024;
  try {
    while (state.wants > 0 && !state.done) {
      state.wants -= 1;
      if (state.reader === null) state.reader = proc.ctx.stdin.getReader();
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await state.reader.read();
      } catch {
        result = { done: true, value: undefined };
      }
      if (result.done) {
        state.done = true;
        postGuestCommand({ v: 1, kind: "cmd", op: "stdin-eof", id: proc.id });
        try {
          state.reader.releaseLock();
        } catch {
          // 流已经关闭。
        }
        return;
      }
      const value = result.value;
      if (value === undefined || value.byteLength === 0) continue;
      const chunk = value.byteLength > limit ? value.subarray(0, limit) : value;
      // 拷一份独立 ArrayBuffer：guest 侧的数据视图可能指向 SAB（不能 transfer）。
      const copy = chunk.slice();
      postGuestCommand({
        v: 1,
        kind: "cmd",
        op: "stdin",
        id: proc.id,
        chunk: copy.buffer,
      });
    }
  } finally {
    state.reading = false;
  }
}

/** `discardOutput` 进程保留的输出尾部上限（只给失败现场看）。 */
const GUEST_DISCARD_TAIL_LIMIT = 8 * 1024;

/** 追加丢弃型输出的尾部（保留最近 N 字符；stderr 加标记区分）。 */
function appendGuestOutputTail(
  proc: GuestNodeProc,
  stream: "stdout" | "stderr",
  bytes: Uint8Array,
): void {
  const text = new TextDecoder().decode(bytes);
  proc.tail += stream === "stderr" ? `[stderr] ${text}` : text;
  if (proc.tail.length > GUEST_DISCARD_TAIL_LIMIT)
    proc.tail = proc.tail.slice(-GUEST_DISCARD_TAIL_LIMIT);
}

/** 处理 DSH 侧回来的帧（stdout/stderr/stdin-want/exit/error/pong）。 */
function handleGuestCommandReply(frame: GuestCommandReply): void {
  // 心跳回执不绑进程（id=0）：先于进程表查找处理，否则会被当成"迟到帧"丢掉。
  if (frame.op === "pong") {
    lastHeartbeatPongAt = Date.now();
    return;
  }
  const proc = guestNodeProcs.get(frame.id);
  if (proc === undefined) return; // 已结束进程的迟到帧。
  switch (frame.op) {
    case "start-ok":
      // 第一帧到了：start 阶段结束，看门狗撤掉（脚本接着跑多久都正常）。
      if (proc.startTimer !== undefined) {
        clearTimeout(proc.startTimer);
        proc.startTimer = undefined;
      }
      return;
    case "stdout":
    case "stderr": {
      const bytes = new Uint8Array(frame.chunk);
      // DSH 的输出由 supervisor 消费（抓 URL/日志），guest 管道没有读者；
      // 只留尾部做失败现场，并立刻回 credit —— 不回写 guest 管道、不攒背压。
      if (proc.discardOutput) {
        appendGuestOutputTail(proc, frame.op, bytes);
        postGuestCommand({
          v: 1,
          kind: "cmd",
          op: "credit",
          id: proc.id,
          stream: frame.op,
          bytes: bytes.byteLength,
        });
        return;
      }
      const stream = frame.op === "stdout" ? proc.ctx.stdout : proc.ctx.stderr;
      proc.outputTail = proc.outputTail
        .then(async () => {
          try {
            // guest 收下才算完成：这个 await 就是端到端背压的关键一步。
            await writeGuestStream(stream, bytes);
          } catch {
            // guest 进程没了：不再归还 credit（子 Worker 会被 terminate）。
            return;
          }
          postGuestCommand({
            v: 1,
            kind: "cmd",
            op: "credit",
            id: proc.id,
            stream: frame.op,
            bytes: bytes.byteLength,
          });
        })
        .catch((error: unknown) => {
          log(`[cmd] writing ${frame.op} to guest failed: ${errorText(error)}`);
        });
      return;
    }
    case "stdin-want":
      void pumpGuestStdin(proc, frame.max);
      return;
    case "exit": {
      const result: HostCommandResult =
        frame.signal === null ? (frame.code ?? 0) : { signal: frame.signal };
      void proc.outputTail.then(
        () => finishGuestProc(proc, result),
        () => finishGuestProc(proc, result),
      );
      return;
    }
    case "error": {
      if (proc.discardOutput) {
        proc.tail += `[error] ${frame.message}\n`;
        if (proc.tail.length > GUEST_DISCARD_TAIL_LIMIT)
          proc.tail = proc.tail.slice(-GUEST_DISCARD_TAIL_LIMIT);
        finishGuestProc(proc, 1);
        return;
      }
      const message = frame.message.startsWith("node:")
        ? `${frame.message}\n`
        : `node: ${frame.message}\n`;
      proc.outputTail = proc.outputTail
        .then(async () => {
          try {
            await writeGuestStream(proc.ctx.stderr, message);
          } catch {
            // guest 进程没了。
          }
        })
        .catch(() => {});
      void proc.outputTail.then(() => finishGuestProc(proc, 1));
      return;
    }
    default:
      return;
  }
}

/** 端口上的一条消息 → 帧；陌生消息忽略，坏帧要记日志（不能静默）。 */
function handleCommandMessage(data: unknown): void {
  let frame: GuestCommandFrame | null;
  try {
    frame = decodeGuestCommandFrame(data);
  } catch (error) {
    log(`[cmd] bad frame: ${errorText(error)}`);
    return;
  }
  if (frame === null) return;
  if (frame.kind === "pty") {
    handlePtyFrame(frame);
    return;
  }
  switch (frame.op) {
    case "start-ok":
    case "stdout":
    case "stderr":
    case "stdin-want":
    case "exit":
    case "error":
    case "pong":
      handleGuestCommandReply(frame);
      return;
    default:
      log(`[cmd] ignoring a frame the VM should not receive: ${frame.op}`);
      return;
  }
}

/**
 * 接上页面预建的 guest 命令直连端口（VM 侧）。
 *
 * 端口被页面重载/重连替换时，把还在跑的 guest 进程 / 终端一并取消，不留 dangling promise。
 */
function attachCommandPort(port: MessagePort): void {
  if (commandChannel !== null && commandChannel !== port) {
    stopCommandHeartbeat();
    for (const proc of [...guestNodeProcs.values()]) {
      postGuestCommand({
        v: 1,
        kind: "cmd",
        op: "cancel",
        id: proc.id,
        reason: "VM command port replaced",
      });
      finishGuestProc(proc, 0);
    }
    closeAllPtys("VM command port replaced");
    try {
      commandChannel.close();
    } catch {
      // 已经关闭。
    }
  }
  commandChannel = port;
  // 新端口从"现在"重新计时，别拿上一个端口的过期 pong 判死新端口。
  lastHeartbeatPongAt = Date.now();
  port.onmessage = (event: MessageEvent<unknown>): void => handleCommandMessage(event.data);
  log("[cmd] guest command port connected (VM↔DSH direct; the page does not relay data)");
}

// 真 PTY（DSH 终端面板 → unkernel kwtty）。
//
// DSH 的 node-pty.spawn 经 GuestPtyFrame 走到 `vm.spawn(...,{pty:true})` 的 Pty（output
// pull 流 / write / resize / kill / ended），guest 里是真 `/dev/pts`。
// pid 必须同步回：node-pty 的 spawn 是同步 API，DSH 立刻用 pid 去 `/proc` 查进程组、对负
// pgid 发信号；`pty-open` 的 `sync` 缓冲让 VM 侧 spawn 完成后写入真实 pid（VM 线程不阻塞）。

/** 输出合并的上限：小块攒到 16 KiB 或一个 macrotask 后发，减少帧数与拷贝。 */
const PTY_DATA_FLUSH_BYTES = 16 * 1024;

/** VM 侧一条真 PTY。 */
interface GuestPtyProc {
  readonly id: number;
  readonly pty: Pty;
  /** 键盘输入串行化：`Pty.write()` 是 Promise，帧可能比它先到。 */
  writeTail: Promise<void>;
  /** 还没发出去的输出块（到达顺序即字节顺序）。 */
  pending: Uint8Array[];
  pendingBytes: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  /** 已结束/已关闭：迟到的帧和 ended 竞态都按它幂等收尾。 */
  closed: boolean;
}

const guestPtys = new Map<number, GuestPtyProc>();
/** 打开还在进行（`vm.spawn` 未返回）就被 DSH 放弃的 id：spawn 一落地立刻收掉。 */
const pendingPtyClose = new Set<number>();
const pendingPtySignal = new Map<number, string | null>();

/** 发一帧 pty 输出/回执（端口没了只记日志）。 */
const postPtyFrame = (frame: GuestPtyFrame): void => postGuestCommand(frame);

/** 发掉当前缓冲的输出（合并成一块，transfer 它的 buffer）。 */
function flushPtyData(proc: GuestPtyProc): void {
  if (proc.flushTimer !== null) {
    clearTimeout(proc.flushTimer);
    proc.flushTimer = null;
  }
  if (proc.pendingBytes === 0) return;
  const total = proc.pendingBytes;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of proc.pending) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  proc.pending = [];
  proc.pendingBytes = 0;
  postPtyFrame({
    v: 1,
    kind: "pty",
    op: "data",
    id: proc.id,
    chunk: merged.buffer,
  });
}

/** 小块输出不立刻发：攒一个 macrotask，多个块就能合并成一帧。 */
function schedulePtyFlush(proc: GuestPtyProc): void {
  if (proc.flushTimer !== null || proc.closed) return;
  proc.flushTimer = setTimeout(() => {
    proc.flushTimer = null;
    flushPtyData(proc);
  }, 0);
}

/** 结束一条终端（幂等）：先 flush 输出再发 `pty-exit`（DSH 侧的顺序依赖它）。 */
function finishPty(proc: GuestPtyProc, end: PtyEnd | { type: "error"; message: string }): void {
  if (proc.closed) return;
  proc.closed = true;
  guestPtys.delete(proc.id);
  flushPtyData(proc);
  const code = end.type === "exit" ? end.code : null;
  const signal = end.type === "signal" ? end.signal : null;
  postPtyFrame({ v: 1, kind: "pty", op: "exit", id: proc.id, code, signal });
  const detail =
    end.type === "exit"
      ? `exit code ${String(end.code)}`
      : end.type === "signal"
        ? `terminated by signal ${String(end.signal)}`
        : end.type === "closed"
          ? "closed"
          : end.type === "lost"
            ? "connection lost"
            : `failed: ${end.message}`;
  log(`[pty] terminal ${String(proc.id)} ended (pid=${String(proc.pty.pid)}, ${detail})`);
}

/** 读 Pty.output 并转发给 DSH（**必须一直读**：vsock 信用跟着读走，不读 guest 会写阻塞）。 */
async function pumpPtyOutput(proc: GuestPtyProc): Promise<void> {
  const reader = proc.pty.output.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        flushPtyData(proc);
        return;
      }
      if (value === undefined || value.byteLength === 0) continue;
      // slice() 拷贝一份独立字节：块要 transfer 给 DSH，不能让别人继续持有同一段内存。
      proc.pending.push(value.slice());
      proc.pendingBytes += value.byteLength;
      if (proc.pendingBytes >= PTY_DATA_FLUSH_BYTES) flushPtyData(proc);
      else schedulePtyFlush(proc);
    }
  } catch (error) {
    // 输出流出错通常是终端已经没了；由 ended 收尾，这里只记日志（不吞成成功）。
    if (!proc.closed)
      log(`[pty] failed to read terminal ${String(proc.id)} output: ${errorText(error)}`);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 流已经关闭。
    }
  }
}

/** 关闭一条终端（不是 kill：连接一起挂断）。 */
function closePty(proc: GuestPtyProc, reason: string): void {
  if (proc.closed) return;
  proc.closed = true;
  guestPtys.delete(proc.id);
  if (proc.flushTimer !== null) {
    clearTimeout(proc.flushTimer);
    proc.flushTimer = null;
  }
  // 关闭时不再 flush：DSH 已经放弃这条终端，发出去也没人收。
  proc.pending = [];
  proc.pendingBytes = 0;
  void proc.pty.close().catch((error: unknown) => {
    log(`[pty] failed to close terminal ${String(proc.id)} (${reason}): ${errorText(error)}`);
  });
}

/** 端口替换 / 机器停止：挂断全部终端。 */
function closeAllPtys(reason: string): void {
  for (const proc of [...guestPtys.values()]) closePty(proc, reason);
  pendingPtyClose.clear();
  pendingPtySignal.clear();
}

/** 打开一个终端：spawn 成功后写 SAB 回执（DSH 靠它同步拿 pid），失败也要 notify。 */
function openPty(frame: GuestPtyOpenFrame): void {
  const sync = frame.sync;
  const fail = (message: string, code?: string): void => {
    // **成功失败都必须回执**：否则 DSH 侧白等到 10 s 超时。
    if (sync !== undefined)
      completePtyOpenSync(sync, {
        message,
        ...(code === undefined ? {} : { code }),
      });
    postPtyFrame({
      v: 1,
      kind: "pty",
      op: "open-fail",
      id: frame.id,
      message,
      ...(code === undefined ? {} : { code }),
    });
    log(`[pty] failed to open terminal ${String(frame.id)}: ${message}`);
  };
  const machine = vm;
  if (machine === null) {
    fail("machine is not running; cannot open a terminal", "ENODEV");
    return;
  }
  if (guestPtys.size >= GUEST_PTY_MAX) {
    fail(
      `terminal limit reached (${String(GUEST_PTY_MAX)}, EAGAIN); close an unused terminal and retry`,
      "EAGAIN",
    );
    return;
  }
  if (guestPtys.has(frame.id)) {
    fail(`pty id ${String(frame.id)} already exists (protocol error)`, "EEXIST");
    return;
  }
  void (async () => {
    const started = performance.now();
    try {
      const pty = await machine.spawn(
        frame.shell === "" ? undefined : frame.shell,
        [...frame.args],
        {
          pty: true,
          cwd: frame.cwd,
          cols: frame.cols > 0 ? frame.cols : 80,
          rows: frame.rows > 0 ? frame.rows : 24,
          env: { ...frame.env },
          ...(frame.user === undefined ? {} : { user: frame.user }),
        },
      );
      const proc: GuestPtyProc = {
        id: frame.id,
        pty,
        writeTail: Promise.resolve(),
        pending: [],
        pendingBytes: 0,
        flushTimer: null,
        closed: false,
      };
      guestPtys.set(frame.id, proc);
      log(
        `[pty] terminal ${String(frame.id)} opened: pid=${String(pty.pid)} pts=${String(pty.pts)} ` +
          `${String(frame.cols)}x${String(frame.rows)} / ${(performance.now() - started).toFixed(0)} ms ` +
          `shell=${JSON.stringify(frame.shell)} args=${JSON.stringify(frame.args)} cwd=${JSON.stringify(frame.cwd)} ` +
          `user=${frame.user === undefined ? "(default)" : JSON.stringify(frame.user)}`,
      );
      if (sync !== undefined) completePtyOpenSync(sync, { pid: pty.pid });
      postPtyFrame({
        v: 1,
        kind: "pty",
        op: "opened",
        id: frame.id,
        pid: pty.pid,
      });
      // DSH 在打开超时后可能已经发过 close/signal：spawn 一落地就执行，别留孤进程。
      const pendingSignal = pendingPtySignal.get(frame.id);
      pendingPtySignal.delete(frame.id);
      if (pendingSignal !== undefined) {
        try {
          pty.kill(pendingSignal === null ? undefined : pendingSignal);
        } catch (error) {
          log(
            `[pty] failed to deliver pending signal ${String(pendingSignal)}: ${errorText(error)}`,
          );
        }
      }
      if (pendingPtyClose.delete(frame.id)) {
        closePty(proc, "DSH gave up before the open completed");
        return;
      }
      void pumpPtyOutput(proc);
      void pty.ended.then(
        (end) => finishPty(proc, end),
        (error: unknown) => finishPty(proc, { type: "error", message: errorText(error) }),
      );
    } catch (error) {
      pendingPtyClose.delete(frame.id);
      pendingPtySignal.delete(frame.id);
      const code = (error as { code?: unknown }).code;
      fail(
        `failed to open terminal: ${errorText(error)}`,
        typeof code === "string" ? code : undefined,
      );
    }
  })();
}

/** 处理 DSH → VM 的 pty 帧。 */
function handlePtyFrame(frame: GuestPtyFrame): void {
  switch (frame.op) {
    case "open":
      openPty(frame);
      return;
    case "data": {
      const proc = guestPtys.get(frame.id);
      if (proc === undefined || proc.closed) return;
      const bytes = new Uint8Array(frame.chunk);
      proc.writeTail = proc.writeTail
        .then(() => proc.pty.write(bytes))
        .catch((error: unknown) => {
          log(`[pty] failed to write to terminal ${String(frame.id)}: ${errorText(error)}`);
        });
      return;
    }
    case "resize": {
      const proc = guestPtys.get(frame.id);
      if (proc === undefined || proc.closed) return;
      try {
        proc.pty.resize(frame.cols > 0 ? frame.cols : 80, frame.rows > 0 ? frame.rows : 24);
        // 诊断：e2e 从 `[vm]` 日志确认 resize 真的到了 guest（不是 DSH 侧自嗨）。
        log(
          `[pty] terminal ${String(frame.id)} resized to ${String(frame.cols)}x${String(frame.rows)}`,
        );
      } catch (error) {
        log(`[pty] failed to resize terminal ${String(frame.id)}: ${errorText(error)}`);
      }
      return;
    }
    case "signal": {
      const proc = guestPtys.get(frame.id);
      if (proc === undefined || proc.closed) {
        // 打开还没完成：记下来，spawn 落地后补发（null = node-pty 缺省的 SIGHUP）。
        pendingPtySignal.set(frame.id, frame.signal);
        return;
      }
      try {
        proc.pty.kill(frame.signal === null ? undefined : frame.signal);
        log(`[pty] terminal ${String(frame.id)} got signal ${frame.signal ?? "SIGHUP"}`);
      } catch (error) {
        log(`[pty] failed to signal terminal ${String(frame.id)}: ${errorText(error)}`);
      }
      return;
    }
    case "close": {
      const proc = guestPtys.get(frame.id);
      if (proc === undefined) {
        // 打开还在进行：标记，spawn 成功后立刻关闭。
        pendingPtyClose.add(frame.id);
        return;
      }
      closePty(proc, "DSH requested close");
      return;
    }
    default:
      // DSH 不该发 opened/open-fail/exit/data(输出) 这些 VM→DSH 的帧。
      log(`[pty] ignoring a pty frame the VM should not receive: ${frame.op}`);
      return;
  }
}

/**
 * guest `node` 命令本体：解析 → （必要时收 stdin）→ 发 start 帧 → 等 exit/error/cancel。
 *
 * `ctx.signal` 是唯一的取消源（guest 进程死/Ctrl-C/管道关/内核退出）：abort 时 VM 只
 * 知道"进程没了"（kwcmd 不接信号，拿不到信号名），所以**先礼后兵**：发 SignalFrame
 * （signal=null）让 supervisor 对子运行时做优雅关停（`child.kill("SIGTERM")` + 宽限），
 * 宽限后由 runtime-host terminate（SIGKILL 语义）；本函数同时立刻 resolve handler 的
 * 返回值，不让它无限等一个永远不会来的 exit 帧。
 */
async function guestNodeCommand(ctx: HostCommandContext): Promise<HostCommandResult> {
  if (guestNodeProcs.size >= GUEST_NODE_MAX_PROCS) {
    throw new Error(
      `concurrent node process limit reached (${String(GUEST_NODE_MAX_PROCS)}, EAGAIN); wait for a process to exit and retry`,
    );
  }
  const parsed = parseNodeCli(ctx.args, ctx.cwd, ctx.isTTY);
  if (parsed.kind === "error") {
    await writeGuestStream(ctx.stderr, `${parsed.message}\n`);
    return parsed.code;
  }
  if (parsed.kind === "version") {
    // 快路径：不进子 Worker（子 Worker 冷启动 ~100 ms 起，`node -v` 必须即时）。
    if (nodeVersion === null) {
      await writeGuestStream(
        ctx.stderr,
        "node: runtime version not found: the page delivered no node-runtime/index.json and the fallback fetch also failed\n",
      );
      return 1;
    }
    await writeGuestStream(ctx.stdout, `v${nodeVersion}\n`);
    return 0;
  }

  if (parsed.kind === "stdin") {
    let exec: GuestCommandExec;
    try {
      const source = await readAllStdinSource(ctx);
      exec = { mode: "eval", source, print: false, inputType: "commonjs" };
    } catch (error) {
      await writeGuestStream(ctx.stderr, `node: ${errorText(error)}\n`);
      return 1;
    }
    return runGuestProcess(ctx, exec, ["/usr/bin/node"], ctx.name, false);
  }
  return runGuestProcess(ctx, parsed.exec, [...parsed.argv], ctx.name, false);
}

/** `node` 命令的 guest→DSH 启动与生命周期（超时/取消/stdin/信用一致）。 */
async function runGuestProcess(
  ctx: HostCommandContext,
  exec: GuestCommandExec,
  argv: string[],
  name: string,
  discardOutput: boolean,
): Promise<HostCommandResult> {
  if (guestNodeProcs.size >= GUEST_NODE_MAX_PROCS) {
    throw new Error(
      `concurrent node process limit reached (${String(GUEST_NODE_MAX_PROCS)}, EAGAIN); wait for a process to exit and retry`,
    );
  }
  if (commandChannel === null) {
    await writeGuestStream(
      ctx.stderr,
      `${name}: the page did not deliver the guest command port (VM↔DSH direct); this is not a guest problem\n`,
    );
    return 1;
  }

  const id = nextGuestProcId++;
  let resolveDone: (result: HostCommandResult) => void = () => {};
  const done = new Promise<HostCommandResult>((resolve) => {
    resolveDone = resolve;
  });
  // 进程身份：ppid/pgid 只能从 guest 的 `/proc/<pid>/stat` 读（capd `read` 一次往返，
  // 2 s 上限）；name 直接来自 ctx.name。读不到就缺省 —— 不伪造 0（0 是内核）。
  const guestIdentity = await readGuestProcIdentity(ctx.pid);
  if (guestIdentity.ppid !== undefined || guestIdentity.pgid !== undefined) {
    log(
      `[cmd] process identity pid=${String(ctx.pid)} ppid=${String(guestIdentity.ppid ?? "?")} ` +
        `pgid=${String(guestIdentity.pgid ?? "?")} name=${name}`,
    );
  } else {
    log(
      `[cmd] process identity pid=${String(ctx.pid)}: no ppid/pgid from /proc (left unset, not faked)`,
    );
  }
  const proc: GuestNodeProc = {
    id,
    ctx,
    outputTail: Promise.resolve(),
    settled: false,
    done: resolveDone,
    discardOutput,
    tail: "",
    stdin: { reader: null, reading: false, wants: 0, done: false },
  };
  guestNodeProcs.set(id, proc);
  startCommandHeartbeat();

  const frame: GuestCommandStartFrame = {
    v: 1,
    kind: "cmd",
    op: "start",
    id,
    exec,
    argv,
    cwd: ctx.cwd,
    env: { ...ctx.env },
    pid: ctx.pid,
    uid: ctx.uid,
    gid: ctx.gid,
    name,
    ...guestIdentity,
    isTTY: {
      stdin: ctx.isTTY.stdin,
      stdout: ctx.isTTY.stdout,
      stderr: ctx.isTTY.stderr,
    },
    cols: ctx.cols,
    rows: ctx.rows,
  };

  const onAbort = (): void => {
    if (proc.settled) return;
    // 先礼后兵：supervisor 收到 SignalFrame 后对子运行时发 SIGTERM（killGraceMs 宽限，
    // 让脚本清理），宽限后 terminate（SIGKILL 语义，日志里会说明"信号名未知"）。
    log(
      `[cmd] guest process (pid=${String(ctx.pid)}) is gone: sending a SignalFrame so the child runtime shuts down gracefully`,
    );
    postGuestCommand({
      v: 1,
      kind: "cmd",
      op: "signal",
      id,
      signal: null,
      reason:
        "guest process is gone (the VM cannot know the signal name: kwcmd does not take signals)",
    });
    finishGuestProc(proc, 0);
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal.aborted) {
    onAbort();
    return done;
  }
  proc.startTimer = setTimeout(() => {
    if (proc.settled) return;
    postGuestCommand({
      v: 1,
      kind: "cmd",
      op: "cancel",
      id,
      reason: "runtime-host start-ok timeout",
    });
    void writeGuestStream(
      ctx.stderr,
      `${name}: runtime-host did not reply start-ok within ${String(GUEST_COMMAND_START_TIMEOUT_MS)} ms` +
        " (DSH Worker may be gone); child process cancelled\n",
    ).then(() => finishGuestProc(proc, 1));
  }, GUEST_COMMAND_START_TIMEOUT_MS);
  postGuestCommand(frame);
  return done;
}

async function capabilityWireCall(frame: ArrayBuffer, timeoutMs = 25_000): Promise<Uint8Array> {
  if (capabilityPort <= 0) throw new Error("the capability server has not reported its port yet");
  const socket = await capabilityPool.connect(capabilityPort);
  try {
    await writeWireFrame(socket, new Uint8Array(frame));
    const response = await readWireFrame(socket, timeoutMs);
    socket.release?.();
    return response;
  } catch (error) {
    socket.discard?.();
    throw error;
  }
}

/**
 * 读 guest 里 `/proc/<pid>/stat`，取 ppid（第 4 字段）/pgid（第 5 字段）。
 *
 * 为什么从 VM 侧读：`HostCommandContext` 只有 pid/uid/gid；而 `process.ppid` 是脚本可
 * 观察值（"我是谁的孩子"）。用 capd 的 `read` op 一次往返（2 s 上限），读不到
 * 就返回 `{}` 让调用方缺省 —— 不伪造 0（0 在 POSIX 里表示内核）。
 *
 * 格式：`pid (comm) state ppid pgrp session ...`；comm 里可能有空格/括号，所以从
 * **最后一个** `)` 之后开始切分（与 Node/ps 的做法一致）。
 */
async function readGuestProcIdentity(pid: number): Promise<{ ppid?: number; pgid?: number }> {
  if (vm === null || capabilityPort <= 0) return {};
  try {
    const request = encodeWireRequest({
      id: 0,
      op: "read",
      params: { path: `/proc/${String(pid)}/stat` },
    });
    const frame = await capabilityWireCall(
      request.buffer as ArrayBuffer,
      GUEST_PROC_STAT_TIMEOUT_MS,
    );
    const bytes = new Uint8Array(frame);
    const header = decodeWireHeader(bytes.subarray(0, WIRE_HEADER_BYTES));
    const response = decodeWireResponse(header, bytes.subarray(WIRE_HEADER_BYTES));
    if (response.error || response.status < 200 || response.status >= 300) {
      log(
        `[cmd] reading /proc/${String(pid)}/stat failed: status ${String(response.status)} (ppid/pgid left unset)`,
      );
      return {};
    }
    const text = new TextDecoder().decode(response.body);
    const close = text.lastIndexOf(")");
    if (close < 0) {
      log(
        `[cmd] /proc/${String(pid)}/stat has an unrecognized shape (no closing paren); ppid/pgid left unset`,
      );
      return {};
    }
    // 切分结果 = [state, ppid, pgrp, session, ...]
    const rest = text
      .slice(close + 1)
      .trim()
      .split(/\s+/u);
    const ppid = Number(rest[1]);
    const pgid = Number(rest[2]);
    return {
      ...(Number.isInteger(ppid) && ppid >= 0 ? { ppid } : {}),
      ...(Number.isInteger(pgid) && pgid > 0 ? { pgid } : {}),
    };
  } catch (error) {
    log(
      `[cmd] reading /proc/${String(pid)}/stat failed (ppid/pgid left unset): ${errorText(error)}`,
    );
    return {};
  }
}

/**
 * 以 root 补 node 的绝对路径软链（`/usr/local/bin/node`、`/usr/bin/node`），并写
 * `/bin/bash` 兼容 wrapper。
 *
 * 为什么不在 boot.sh 里建：boot.sh 由 vm.spawn 以 uid 1000 启动，写 /usr/local/bin、
 * /usr/bin 会 EPERM（被 `2>/dev/null || true` 吞掉）；而 capd exec 的 PATH 是
 * `/opt/dsh/bin:/usr/local/bin:/usr/bin:/bin`，不含 addCommand 实际放程序的 /run/kw/bin。
 * 两个位置都建：`#!/usr/bin/env node` 走 PATH，`#!/usr/bin/node` 这类写死解释器的
 * 脚本也要能跑。允许目标先悬空：`kwbox cmd sync` 建好后立刻生效。
 *
 * `/bin/bash` wrapper：DSH 终端默认按 bash 启动（`--noprofile --norc -i`），AI 的 bash
 * tool 走 `bash -c '<cmd>'`，而 guest 发行版只有 busybox sh。语义：
 *   1. 镜像里有真 bash（`/opt/dsh/bin/bash`）→ 原样传参；
 *   2. 否则 `-c`（含 `-lc`/`-ic` 这类组合短选项）必须 `exec /bin/sh -c <cmd> "$@"`；
 *   3. 其它情况（终端）过滤 bash 专用参数（含 `--rcfile <file>` 的值）后进交互 shell ——
 *      不假装支持 bash 语法，也不会把 bashrc 当脚本执行。
 */
async function prepareNodeCommandLinks(): Promise<void> {
  await sh(
    "mkdir -p /usr/local/bin /usr/bin && " +
      "ln -sfn /run/kw/bin/node /usr/local/bin/node && " +
      "ln -sfn /run/kw/bin/node /usr/bin/node && " +
      // xdg-open 也是 host command（见 installOpenCommand）：DSH 的 execFile 继承
      // 进程 PATH（不含 /run/kw/bin），没有这两个链接时 execvp 直接 ENOENT
      // （`xdg-open: No such file or directory`）。
      "ln -sfn /run/kw/bin/xdg-open /usr/local/bin/xdg-open && " +
      "ln -sfn /run/kw/bin/xdg-open /usr/bin/xdg-open",
    { user: "root" },
  );
  // 单引号 heredoc 分隔符：里面的 `$@`/`$1`/`$#` 原样留给 guest 的 sh 展开，不被外层 shell 吃掉。
  await sh(
    [
      "# 自建发行版里 /bin/bash 已经是真 bash（含 BASH_VERSINFO）：不要覆盖它，",
      "# 否则每次冷启动都会把 distro 的 bash 换成兼容 wrapper。",
      "if grep -q BASH_VERSINFO /bin/bash 2>/dev/null; then",
      "  exit 0",
      "fi",
      "cat > /bin/bash <<'DSHWEB_BASH_WRAPPER'",
      "#!/bin/sh",
      "# DSH 终端 / AI bash tool 的 /bin/bash 兼容层。",
      "# 1) 镜像里装了真 bash（/opt/dsh/bin/bash）→ 原样传参；",
      "# 2) 否则 -c 必须执行命令（busybox sh 的 -c 语义）；",
      "# 3) 其它（终端）：过滤 bash 专用参数后进交互 shell，不假装支持 bash 语法。",
      "if [ -x /opt/dsh/bin/bash ]; then",
      '  exec /opt/dsh/bin/bash "$@"',
      "fi",
      "",
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      "    -c)",
      "      shift",
      '      [ "$#" -gt 0 ] || exit 2',
      "      cmd=$1",
      "      shift",
      '      exec /bin/sh -c "$cmd" "$@"',
      "      ;;",
      "    -[a-zA-Z]*c*)",
      '      # 组合短选项里带 c（bash 常见的 -lc/-ic）：同样按 "-c 后面是命令" 处理。',
      "      shift",
      '      [ "$#" -gt 0 ] || exit 2',
      "      cmd=$1",
      "      shift",
      '      exec /bin/sh -c "$cmd" "$@"',
      "      ;;",
      "    --rcfile|--init-file)",
      "      # bash 启动文件：值是文件名，不能让 sh 把它当脚本执行（DSH 终端正是这样传 bashrc）。",
      "      shift",
      '      [ "$#" -gt 0 ] && shift',
      "      ;;",
      "    --noprofile|--norc|--login|-l)",
      "      shift",
      "      ;;",
      "    --)",
      "      shift",
      "      break",
      "      ;;",
      "    -*)",
      "      # 其它 bash 专用 flag：忽略（不假装支持）；交互 shell 仍能起来。",
      "      shift",
      "      ;;",
      "    *)",
      "      # 脚本参数：没有 bash 脚本语义，交给 sh（至少行为诚实）。",
      '      exec /bin/sh "$@"',
      "      ;;",
      "  esac",
      "done",
      "exec /bin/sh -i",
      "DSHWEB_BASH_WRAPPER",
      "chmod 0755 /bin/bash",
    ].join("\n"),
    { user: "root" },
  );
}

/** fallback（页面没有投递资产）：`-v` 只需要 index.json，不 fetch 整包。 */
async function fetchNodeVersionFallback(): Promise<string | null> {
  try {
    const response = await fetch(new URL(RUNTIME_ASSETS.index.path, self.location.origin));
    if (!response.ok) return null;
    const index = (await response.json()) as { version?: unknown };
    return typeof index.version === "string" ? index.version : null;
  } catch {
    return null;
  }
}

/** coldBoot 之后调用：把 `node` 注册成 host command（`kwbox cmd sync` 会以 root 建 /run/kw/bin/node）。 */
async function installNodeCommand(): Promise<void> {
  if (vm === null) throw new Error("machine is not running; cannot register the node command");
  try {
    await vm.addCommand("node", guestNodeCommand, { timeout: 30_000 });
  } catch (error) {
    throw new Error(`failed to register host command "node": ${errorText(error)}`);
  }
}

/**
 * `xdg-open` 的参数 → 打开目标。
 *
 * 只接受一个路径或 URL：`xdg-open` 的其它 flag（`--help`/`--version`）不是这台
 * 机器需要的能力。相对路径按 guest 进程的 cwd 解析；`file://` 按 URL 解码。
 */
function openTargetOf(
  args: readonly string[],
  cwd: string,
): { kind: "path"; value: string } | { kind: "url"; value: string } | null {
  let target: string | null = null;
  for (const arg of args) {
    if (arg === "--") continue;
    if (arg.startsWith("-")) continue;
    target = arg;
    break;
  }
  if (target === null || target === "") return null;
  if (target.startsWith("file://")) {
    try {
      return { kind: "path", value: decodeURIComponent(new URL(target).pathname) };
    } catch {
      return null;
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(target)) return { kind: "url", value: target };
  const base = target.startsWith("/") ? target : `${cwd.replace(/\/+$/u, "")}/${target}`;
  return { kind: "path", value: normalizeGuestPath(base) };
}

/**
 * guest `xdg-open` 命令：把「打开这个路径」转给页面里的 DSH 文件编辑器。
 *
 * 为什么做成 host command：guest 没有桌面，能显示内容的只有浏览器页面；
 * 而 unkernel 的 kwcmd 已经把 argv/退出码/stderr 的契约做完了（`/run/kw/bin/xdg-open`
 * → vsock:1020 → 本函数）。页面必须在 2 s 内回执，否则命令以退出码 4 失败 ——
 * 不能静默成功。
 */
async function guestOpenCommand(ctx: HostCommandContext): Promise<HostCommandResult> {
  const target = openTargetOf(ctx.args, ctx.cwd);
  if (target === null) {
    await writeGuestStream(ctx.stderr, "xdg-open: usage: xdg-open <file-or-directory>\n");
    return 1;
  }
  if (target.kind === "url") {
    await writeGuestStream(
      ctx.stderr,
      `xdg-open: no browser is available to open URLs in this environment: ${target.value}\n`,
    );
    return 4;
  }
  const id = nextOpenPathId++;
  const answer = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const timer = setTimeout(() => {
      openPathWaiters.delete(id);
      resolve({ ok: false, error: `the page did not respond within 2 s (${target.value})` });
    }, 2000);
    openPathWaiters.set(id, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
    post({ type: "guest-open-path", id, path: target.value });
  });
  if (!answer.ok) {
    await writeGuestStream(
      ctx.stderr,
      `xdg-open: the page did not open ${target.value}: ${answer.error ?? "unknown reason"}\n`,
    );
    return 4;
  }
  return 0;
}

/** coldBoot 之后调用：注册 `xdg-open`（失败只让这个命令不可用，不拖垮整台机器）。 */
async function installOpenCommand(): Promise<void> {
  if (vm === null) throw new Error("machine is not running; cannot register the xdg-open command");
  try {
    await vm.addCommand("xdg-open", guestOpenCommand, { timeout: 30_000 });
  } catch (error) {
    throw new Error(`failed to register host command "xdg-open": ${errorText(error)}`);
  }
}

/**
 * Guest 日志可能原样打印启动参数（将来可能含 token）。诊断需要保留结构，
 * 值不能跟着进页面错误卡片或控制台。
 */
function redactGuestLine(line: string): string {
  return line.replace(/([?&]token=)[^&\s]+/giu, "$1<redacted>");
}

/** 记一行 guest 输出：保留尾部，并转发给页面（诊断默认关闭，订阅者才看得到）。 */
function recordGuestLine(line: string): void {
  if (line === "") return;
  const redacted = redactGuestLine(line);
  guestTail.push(redacted);
  if (guestTail.length > GUEST_TAIL_LINES) guestTail.shift();
  log(`[guest] ${redacted}`);
  // 启动器只报告 capability server 的端口；就绪由它自己确认（监听成功才会打这一行）。
  const marker = "##dshweb ";
  if (!line.startsWith(marker)) return;
  const body = line.slice(marker.length);
  const space = body.indexOf(" ");
  if (space < 0) return;
  const kind = body.slice(0, space);
  if (kind !== "ready" && kind !== "fatal") return;
  let payload: unknown;
  try {
    payload = JSON.parse(body.slice(space + 1));
  } catch {
    bootReady?.reject(new Error(`launcher printed an unparsable ${kind} line: ${line}`));
    return;
  }
  if (kind === "fatal") {
    const message =
      typeof payload === "object" && payload !== null && "message" in payload
        ? String((payload as { message: unknown }).message)
        : line;
    bootReady?.reject(new Error(message));
    return;
  }
  if (typeof payload !== "object" || payload === null || !("capabilityPort" in payload)) {
    bootReady?.reject(new Error(`launcher ready line is missing capabilityPort: ${line}`));
    return;
  }
  const info = payload as { capabilityPort: unknown; dataPort?: unknown };
  if (
    typeof info.capabilityPort !== "number" ||
    !Number.isInteger(info.capabilityPort) ||
    info.capabilityPort <= 0
  ) {
    bootReady?.reject(new Error(`launcher ready line has an invalid capabilityPort: ${line}`));
    return;
  }
  capabilityPort = info.capabilityPort;
  // 数据面端口：capd 的 `--data-port`。没有这个字段就保持 0，之后 net 用它时给出可读错误
  // （不是静默失败）。
  tcpDataPort =
    typeof info.dataPort === "number" &&
    Number.isInteger(info.dataPort) &&
    info.dataPort > 0 &&
    info.dataPort < 65536
      ? info.dataPort
      : 0;
  bootReady?.resolve(
    tcpDataPort > 0 ? { capabilityPort, dataPort: tcpDataPort } : { capabilityPort },
  );
}

/** 启动/运行失败时的现场：退出码 + 输出尾部。 */
function guestFailure(): string {
  const code =
    guestExit === undefined
      ? "still running"
      : guestExit === null
        ? "terminated by signal"
        : `exit code ${String(guestExit)}`;
  const tail = guestTail.slice(-25).join("\n");
  return tail === "" ? `capability service ${code}` : `capability service ${code}:\n${tail}`;
}

/**
 * 盯住 guest 的 pty：逐行记日志，退出时记下退出码。
 *
 * pty **必须一直被读**：vsock 的信用跟着读走的，不读的话 guest 进程写满窗口就会阻塞。
 */
async function followGuest(pty: Pty): Promise<void> {
  void pty.ended.then(
    (end) => {
      if (stopping) return;
      guestExit = end.type === "exit" ? end.code : null;
      const detail =
        end.type === "exit"
          ? `exit code ${String(end.code)}`
          : end.type === "signal"
            ? `terminated by signal ${String(end.signal)}`
            : end.type === "closed"
              ? "terminal closed"
              : "terminal connection lost";
      log(`capability service ${detail}`);
      // 启动器还没报告 ready 就退出：等待端口的那一段必须立刻失败，不能等满超时。
      bootReady?.reject(new Error(guestFailure()));
      post({
        type: "guest-exit",
        code: guestExit,
        message: `capability service ${detail}`,
        tail: guestTail.slice(-GUEST_TAIL_LINES).join("\n"),
      });
    },
    (error: unknown) => {
      if (stopping) return;
      guestExit = null;
      log(`waiting for the capability service to exit failed: ${errorText(error)}`);
      bootReady?.reject(new Error(guestFailure()));
      post({
        type: "guest-exit",
        code: null,
        message: `waiting for the capability service to exit failed: ${errorText(error)}`,
        tail: guestTail.slice(-GUEST_TAIL_LINES).join("\n"),
      });
    },
  );

  const reader = pty.output.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      pending += decoder.decode(value, { stream: true });
      for (;;) {
        const index = pending.indexOf("\n");
        if (index < 0) break;
        recordGuestLine(pending.slice(0, index).replace(/\r$/u, ""));
        pending = pending.slice(index + 1);
      }
    }
    if (pending !== "") recordGuestLine(pending.replace(/\r$/u, ""));
  } catch (error) {
    if (!stopping) log(`reading guest output failed: ${errorText(error)}`);
  }
}

/**
 * 取 `/opt/dsh` 树容器：优先用页面共享的 SAB（与 DSH Worker 是同一块内存），收不到资产消息时
 * 回退到自己 fetch（探针/单测走这条 fallback）。
 *
 * `new Uint8Array(sab)` 是共享内存上的视图；`parseTreeBlob` 返回的 content 也是它的子区间，
 * 所以挂 9p 时不会额外再占一份 33 MB。`source` 只用于日志：是否真的用上了页面共享的字节，
 * 必须能从 `[tree]` 日志一眼看出来。
 */
async function loadTreeForMount(): Promise<{
  readonly volume: TreeVolume;
  readonly source: "page-sab" | "fetch";
}> {
  const shared = await pageAssets.assets;
  if (shared !== null) {
    // 顺带拿 Node 版本：`node -v` 快路径与子运行时的 --version 都靠它，不用再读一次。
    nodeVersion = shared.index.version;
    return {
      volume: parseTreeBlob(new Uint8Array(shared.tree)),
      source: "page-sab",
    };
  }
  // fallback：没有页面投递的资产，自己 fetch。
  return {
    volume: await loadTreeVolume(new URL(RUNTIME_ASSETS.tree.path, self.location.origin)),
    source: "fetch",
  };
}

// 监控采样（设置页的「概览」）：`vm.stats()` 的宿主计数（块 I/O、网络、vsock、JIT）
// 加上一次 guest `/proc` 采样（CPU 繁忙度、内存、`/data` 用量；`df` 每 5 拍跑一次，
// 其余只用 sh 内建读文件）。
//
// 采样有代价（一次 guest 进程），所以同一时刻只允许一个在飞、1.5 s 内复用上一次结果；
// 失败不抛给页面，而是 `guest.sampled=false` + 真实 error —— 监控面板显示"未采样"，
// 不把 0 当成真实值。

/** `sh` 里只用内建：不启动 cat/grep，只有 df 是外部程序（每 5 拍一次）。 */
const GUEST_METRICS_SH = [
  "echo @stat",
  "while IFS= read -r l; do case $l in cpu\\ *|cpu[0-9]*) printf '%s\\n' \"$l\";; esac; done </proc/stat",
  "echo @mem",
  "while IFS= read -r l; do case $l in MemTotal:*|MemFree:*|MemAvailable:*) printf '%s\\n' \"$l\";; esac; done </proc/meminfo",
].join("\n");

const METRICS_MIN_INTERVAL_MS = 1500;
/** 每 5 次采样跑一次 df（默认 3 s 轮询 → 15 s 一次）。 */
const METRICS_DF_EVERY = 5;

let metricsCache: { at: number; value: VmMetrics } | null = null;
let metricsPending: Promise<VmMetrics> | null = null;
let metricsSamples = 0;
/** 上一次 /proc/stat 的 (busy, total) jiffies；算区间繁忙度用。 */
let lastCpuTicks: { busy: number; total: number } | null = null;
/** 上一次 df 的 /data 用量（df 不每拍跑时复用）。 */
let lastDf: { totalMiB: number; usedMiB: number } | null = null;

/** 把 `sh` 的输出按 `@marker` 分段；stderr 里没有 marker 的行不参与解析。 */
function metricsSections(text: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("@")) {
      current = [];
      sections.set(line.slice(1), current);
    } else if (current !== null) {
      current.push(line);
    }
  }
  return sections;
}

/** 解析 /proc/stat 的 `cpu` 行：字段是 user nice system idle iowait irq softirq steal。 */
function parseCpuTicks(lines: readonly string[]): { busy: number; total: number } | null {
  for (const line of lines) {
    const match = /^cpu\s+(.*)$/u.exec(line.trim());
    if (match === null) continue;
    const fields = (match[1] ?? "")
      .split(/\s+/u)
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value));
    if (fields.length < 4) continue;
    let total = 0;
    for (let index = 0; index < Math.min(fields.length, 8); index += 1) total += fields[index] ?? 0;
    const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
    return { busy: Math.max(0, total - idle), total };
  }
  return null;
}

/** 解析 /proc/meminfo 的 MiB 值。 */
function parseMemoryMiB(lines: readonly string[]): { totalMiB: number; usedMiB: number } | null {
  const values = new Map<string, number>();
  for (const line of lines) {
    const match = /^(\w+):\s+(\d+)(?:\s+kB)?/u.exec(line.trim());
    if (match === null) continue;
    values.set(match[1] ?? "", Number(match[2]));
  }
  const totalKb = values.get("MemTotal");
  if (totalKb === undefined || totalKb <= 0) return null;
  const availableKb = values.get("MemAvailable") ?? values.get("MemFree") ?? 0;
  const totalMiB = Math.round(totalKb / 1024);
  const usedMiB = Math.max(0, Math.round((totalKb - availableKb) / 1024));
  return { totalMiB, usedMiB };
}

/** 解析 `df -kP /data`：`/dev/wdb 4103904 164 4087356 0% /data`。 */
function parseDfMiB(lines: readonly string[]): { totalMiB: number; usedMiB: number } | null {
  for (const line of lines) {
    const fields = line.trim().split(/\s+/u);
    if (fields.length < 6 || fields[5] !== "/data") continue;
    const totalKb = Number(fields[1]);
    const usedKb = Number(fields[2]);
    if (!Number.isFinite(totalKb) || !Number.isFinite(usedKb) || totalKb <= 0) continue;
    return {
      totalMiB: Math.round(totalKb / 1024),
      usedMiB: Math.round(usedKb / 1024),
    };
  }
  return null;
}

async function sampleMetrics(): Promise<VmMetrics> {
  if (vm === null) throw new Error("machine is not running");
  const stats = vm.stats();
  const wantDf = lastDf === null || metricsSamples % METRICS_DF_EVERY === 0;
  metricsSamples += 1;

  let guest: VmMetrics["guest"] = {
    cpuBusyPct: null,
    memoryTotalMiB: null,
    memoryUsedMiB: null,
    diskTotalMiB: lastDf?.totalMiB ?? null,
    diskUsedMiB: lastDf?.usedMiB ?? null,
    sampled: false,
    error: null,
  };

  try {
    const command = wantDf
      ? `${GUEST_METRICS_SH}\necho @df\ndf -kP /data 2>/dev/null`
      : GUEST_METRICS_SH;
    const text = await sh(command, { timeoutMs: 5000, cwd: "/" });
    const sections = metricsSections(text);
    const ticks = parseCpuTicks(sections.get("stat") ?? []);
    const memory = parseMemoryMiB(sections.get("mem") ?? []);
    const df = wantDf ? parseDfMiB(sections.get("df") ?? []) : lastDf;

    let cpuBusyPct: number | null = null;
    if (ticks !== null) {
      if (lastCpuTicks === null) {
        // 第一拍没有区间：给"开机以来"的均值，比显示空更诚实（面板会标这是均值）。
        cpuBusyPct = ticks.total > 0 ? Math.round((ticks.busy / ticks.total) * 100) : null;
      } else {
        const deltaTotal = ticks.total - lastCpuTicks.total;
        const deltaBusy = ticks.busy - lastCpuTicks.busy;
        if (deltaTotal > 0 && deltaBusy >= 0) {
          cpuBusyPct = Math.max(0, Math.min(100, Math.round((deltaBusy / deltaTotal) * 100)));
        }
      }
      lastCpuTicks = ticks;
    }

    if (df !== null) lastDf = df;
    guest = {
      cpuBusyPct,
      memoryTotalMiB: memory?.totalMiB ?? null,
      memoryUsedMiB: memory?.usedMiB ?? null,
      diskTotalMiB: df?.totalMiB ?? null,
      diskUsedMiB: df?.usedMiB ?? null,
      sampled: true,
      error: null,
    };
  } catch (error) {
    // 采样失败是数据的一部分：保留 kernel 计数，guest 侧留 null 并说明原因。
    guest = { ...guest, sampled: false, error: errorText(error) };
  }

  const block = stats.block;
  const net = stats.net;
  return {
    timestamp: Date.now(),
    kernel: {
      uptimeMs: Math.round(stats.uptimeMs),
      cpus: stats.cpus,
      memoryMiB: vm.memoryMiB,
      switches: stats.switches,
      idles: stats.idles,
      yields: stats.yields,
    },
    guest,
    block: {
      reads: block.reads,
      writes: block.writes,
      readBytes: block.bytesRead,
      writeBytes: block.bytesWritten,
    },
    net:
      net === undefined ? null : { rx: net.rx, tx: net.tx, tcpOpened: net.tcpOpened, dns: net.dns },
    vsock:
      stats.vsock === undefined
        ? null
        : {
            open: stats.vsock.open,
            accepted: stats.vsock.accepted,
            connected: stats.vsock.connected,
          },
    dshPid,
  };
}

/** `metrics` 的入口：去重 + 1.5 s 缓存，避免多个面板同时轮询把 guest 打爆。 */
function requestMetrics(): Promise<VmMetrics> {
  if (metricsCache !== null && Date.now() - metricsCache.at < METRICS_MIN_INTERVAL_MS) {
    return Promise.resolve(metricsCache.value);
  }
  if (metricsPending !== null) return metricsPending;
  metricsPending = sampleMetrics()
    .then((value) => {
      metricsCache = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      metricsPending = null;
    });
  return metricsPending;
}

/** 新机器/停机的采样状态：上一轮的 jiffies 与 df 不能带过来。 */
function resetMetrics(): void {
  metricsCache = null;
  metricsPending = null;
  metricsSamples = 0;
  lastCpuTicks = null;
  lastDf = null;
}

async function coldBoot(memoryMiB: number, cpus: number): Promise<void> {
  progress("启动内核");
  // 树容器与内核并行取：不依赖 VM。正常路径由页面统一取一次、SAB 共享给两个 Worker；
  // 没有页面投递时 loadTreeForMount 会自己 fetch（fallback）。
  const treePromise = loadTreeForMount();
  vm = await createKernel(kernelOptions(memoryMiB, cpus));

  progress("挂载 /opt/dsh");
  if (vm === null) throw new Error("the kernel is not running yet");
  // 树必须先挂上：capd 与 boot.sh 都在树里（镜像只剩发行版本体）。
  const tree = await treePromise;
  await sh("mkdir -p /opt/dsh", { user: "root" });
  await vm.mount("/opt/dsh", createTreeFs(tree.volume), { readOnly: true });
  log(
    `[tree] /opt/dsh mounted over 9p: ${String(tree.volume.files)} files / ` +
      `${(tree.volume.bytes / 1048576).toFixed(1)} MB (${tree.source === "page-sab" ? "page SAB share" : "fallback fetch"})`,
  );
  // 没有页面投递资产（探针/单测）时补一次 index.json：`node -v` 仍能如实回答。
  if (nodeVersion === null) nodeVersion = await fetchNodeVersionFallback();

  progress("准备 workspace");
  await prepareCapabilityWorkspace();
  // root 阶段补 node 的绝对路径软链（boot.sh 以 uid 1000 建不了 /usr/bin、/usr/local/bin）。
  await prepareNodeCommandLinks();

  capabilityPort = 43110;
  tcpDataPort = 0;
  bootReady = createBootReady();
  // 数据盘挂载与 capd 启动**并行**：boot.sh/capd 只依赖 /opt/dsh，不碰 /data；
  // DSH 的 profile/HOME 在 machineReady 之后才被访问，不必挡在 capd 前面。
  progress("挂载数据盘");
  const dataReady = prepareDataHome();
  const bootT0 = performance.now();
  guest = await vm.spawn("/bin/sh", ["/opt/dsh/dshweb/boot.sh"], {
    cwd: "/",
    env: {
      HOME: "/data/home",
      DSH_HOME: "/data/dshhome",
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      TERM: "xterm-256color",
    },
  });
  guestExit = undefined;
  void followGuest(guest);

  const info = await Promise.race([
    bootReady.promise,
    new Promise<never>((_, reject) => {
      setTimeout(
        () =>
          reject(
            new Error(
              "timed out waiting for the launcher to report the capability port (2 minutes)",
            ),
          ),
        2 * 60_000,
      );
    }),
  ]);
  bootReady = null;
  capabilityPort = info.capabilityPort;
  tcpDataPort = info.dataPort ?? 0;
  log(`[boot] capd ready: ${(performance.now() - bootT0).toFixed(0)} ms`);
  // 数据盘必须真的挂上：失败就整体失败，不能带着未挂载的 /data 继续（错误说真话）。
  await dataReady;
  progress("等待环境就绪");
  log(
    tcpDataPort > 0
      ? `[net] capd TCP data-plane port is ready: vsock:${String(tcpDataPort)} (control plane :${String(capabilityPort)})`
      : "[net] capd ready line has no dataPort: net.connect/listen will report the data plane as unavailable (capd or boot.sh did not pass --data-port)",
  );
}

/**
 * 接上 Broker 的 capability 端口。
 *
 * 把 Broker 的二进制请求帧转成 **AF_VSOCK** 上的一条帧交换，再把完整响应交回去。
 *
 * 不用 `vm.connect(port)`：那是穿 kwtty 的 —— guest 侧会为每条连接 fork 一个 relay 子进程，
 * 再去连 Linux 回环 TCP（还带 1 s 探测）。`vm.vsock.connect()` 是 AF_VSOCK 直连（宿主 CID 2、
 * guest CID 3），少两次拷贝和一层协议栈。
 *
 * 连接走 `capabilityPool` 借/还（keep-alive）：capd 按请求循环读，复用连接省掉每次建连
 * 加 guest accept。
 */
function attachCapabilityPort(port: MessagePort): void {
  capabilityChannel?.close();
  capabilityChannel = port;
  port.onmessage = (event: MessageEvent<CapabilityRequest | NetOpenRequest>): void => {
    const frame = event.data;
    if (frame?.type === "net-open") {
      // 数据面端口转交（Broker 只转发一次，之后字节不经过它）。
      handleNetOpen(frame);
      return;
    }
    if (frame?.type !== "cap-request") return;
    void (async () => {
      try {
        if (vm === null) throw new Error("machine is not running");
        if (capabilityPort <= 0)
          throw new Error("the capability server has not reported its port yet");
        const requestBytes = new Uint8Array(frame.frame);
        const op = peekWireRequestOp(requestBytes);
        // 进程能力：`/proc-*` 由 unkernel 的流式进程 API 直接服务，不转发 capd。
        if (op !== null && op.startsWith("proc-")) {
          const procResponse = await guestProcess.handleWire(vm, requestBytes);
          const bytes = new Uint8Array(procResponse);
          if (capabilityChannel !== port) return;
          port.postMessage(
            {
              type: "cap-response",
              id: frame.id,
              frame: bytes.buffer,
            } satisfies CapabilityResponse,
            [bytes.buffer],
          );
          return;
        }
        const socket = await capabilityPool.connect(capabilityPort);
        let responseBytes: Uint8Array;
        try {
          await writeWireFrame(socket, requestBytes);
          responseBytes = await readWireFrame(socket, 25_000);
          socket.release?.();
        } catch (error) {
          socket.discard?.();
          throw error;
        }
        if (capabilityChannel !== port) return;
        const out = responseBytes.slice();
        port.postMessage(
          {
            type: "cap-response",
            id: frame.id,
            frame: out.buffer,
          } satisfies CapabilityResponse,
          [out.buffer],
        );
      } catch (error) {
        if (capabilityChannel !== port) return;
        port.postMessage({
          type: "cap-error",
          id: frame.id,
          message: errorText(error),
        } satisfies CapabilityResponse);
      }
    })().catch(() => {});
  };
}

/** 每个端口最多同时保持几条 vsock 连接。 */
const CAPABILITY_POOL_MAX_PER_PORT = 6;
/** 空闲多久关掉（避免冷启动后一直挂着 4 个 guest 线程）。 */
const CAPABILITY_POOL_IDLE_MS = 15_000;

/**
 * `guestFetch` 的连接器：AF_VSOCK 直连 guest 里 capd 的监听端口（**原始建连**）。
 *
 * 只负责拉一条新连接；复用交给 `capabilityPool`。`closed` 透传出去，让池子能在空闲期
 * 发现"对端已经关了这条连接"。
 */
async function vsockConnect(port: number): Promise<GuestSocket> {
  if (vm === null) throw new Error("machine is not running");
  const host = vm.vsock;
  if (host === undefined) throw new Error("this machine has no vsock");
  const connection = await host.connect(port);
  return {
    readable: connection.readable,
    writable: connection.writable as unknown as WritableStream<Uint8Array>,
    closed: connection.closed,
    close: () => connection.close(),
  };
}

/**
 * capability 通道的 vsock 连接池（按端口；最多 6 条；空闲 15 s 关）。
 *
 * 请求是串行到达的，稳态下一条连接就够；上限 6 是给"启动期并发 fs 调用 / 子运行时独立
 * lane"留余量，更多连接在 guest 里只是多几个线程排队。
 */
const capabilityPool = new GuestConnectionPool({
  connect: vsockConnect,
  maxPerPort: CAPABILITY_POOL_MAX_PER_PORT,
  idleMs: CAPABILITY_POOL_IDLE_MS,
});

// capd TCP 桥的数据面：Broker 转交的 MessagePort ↔ vsock 数据端口。
//
// 方向与背压（与 node-runtime/net/capd-message-channel.ts 两端对拍）：
//   - 运行时写 → 本端 MessagePort `data` 帧 → 串行 writer.write(vsock) → 写成功后回
//     `credit`（运行时据此放行 Writable 的 callback）；
//   - vsock readable → 每块 `data` 帧（transfer 一份拷贝）→ 运行时 push 进 Duplex 后回
//     `credit`；在途超过 `NET_DATA_WINDOW` 就暂停 `reader.read()`，压力一路传回 capd 的
//     splice 线程（guest socket 发送缓冲），不会在浏览器里攒整个响应体；
//   - 半关闭：vsock 读端 EOF → `end` 帧（运行时 readable 结束）；运行时 `end` 帧 →
//     writer.close()（capd 收到 vsock EOF 后对 guest socket shutdown(SHUT_WR)）；
//   - 两端任一彻底结束 → `close` 帧 + 关端口 + 关 vsock。
//
// token 行与 `OK\n` 的握手属于 capd-transport（已单测），这里只做原始字节管道，不重复
// 维护同一套握手。

/** 打开数据面的超时（vsock 建连本身是毫秒级；5 s 只兜"VM 卡住/端口没起"）。 */
const NET_OPEN_TIMEOUT_MS = 5_000;
/** 下游（VM → 运行时）最多允许多少字节"已发未确认"。 */
const NET_DATA_WINDOW = 256 * 1024;

/** 一条活着的 capd 数据面管道（`stop` 时统一收掉）。 */
interface NetRelayHandle {
  close(reason: string): void;
}
const liveNetRelays = new Set<NetRelayHandle>();

/** VM 停止时收掉所有数据面连接：不能让回调在 `vm.stop()` 之后还碰 vsock。 */
function closeAllNetRelays(reason: string): void {
  for (const relay of [...liveNetRelays]) {
    try {
      relay.close(reason);
    } catch {
      /* 关闭路径 best-effort */
    }
  }
  liveNetRelays.clear();
}

/**
 * 处理一条 `net-open`：连上 capd 的 vsock 数据端口，把字节流与转交来的 MessagePort 对接。
 *
 * 失败路径必须**立刻**在端口上回 `open-error`（运行时侧 5 s 超时是兜底，不是预期）：
 * 常见原因就是 dataPort 没就绪/VM 没起。错误里写清下一步，避免用户对着一句泛化的
 * "建连失败"猜。
 */
function handleNetOpen(frame: NetOpenRequest): void {
  const port = frame.port;
  const send = (message: NetDataFrame, transfer?: Transferable[]): boolean => {
    try {
      port.postMessage(message, transfer ?? []);
      return true;
    } catch {
      return false;
    }
  };
  const closePort = (): void => {
    try {
      port.close();
    } catch {
      /* 已经关了 */
    }
  };
  const failOpen = (code: string, message: string): void => {
    log(`[net] data plane open failed (token ${frame.token.slice(0, 8)}…): ${message}`);
    send({ t: "open-error", code, message });
    closePort();
  };

  if (vm === null) {
    failOpen(
      "ENODEV",
      "VM is not running: the capd data plane is unavailable (wait for the machine to be ready)",
    );
    return;
  }
  if (tcpDataPort <= 0) {
    failOpen(
      "ENODEV",
      "the capd TCP data-plane port is not ready (the ready line has no dataPort): " +
        "capd needs --data-port and must start before ready; without it net.connect/listen is unavailable",
    );
    return;
  }
  const host = vm.vsock;
  if (host === undefined) {
    failOpen(
      "ENODEV",
      "this machine has no vsock: the capd TCP data plane only runs over AF_VSOCK",
    );
    return;
  }

  void (async () => {
    let connection: Awaited<ReturnType<typeof host.connect>>;
    try {
      connection = await Promise.race([
        host.connect(tcpDataPort),
        new Promise<never>((_resolve, reject) => {
          setTimeout(
            () =>
              reject(
                new Error(
                  `timed out connecting to the vsock data plane :${String(tcpDataPort)} (${String(NET_OPEN_TIMEOUT_MS)} ms)`,
                ),
              ),
            NET_OPEN_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      failOpen("ETIMEDOUT", `failed to open the capd data plane: ${errorText(error)}`);
      return;
    }

    const reader = connection.readable.getReader();
    const writer = connection.writable.getWriter();
    let closed = false;
    let readEnded = false;
    let downstreamInFlight = 0;
    let wakeRead: (() => void) | null = null;
    /** 诊断：上行帧序号（child 端逐帧递增；跳号 = 子运行时→VM 之间丢帧）。 */
    let expectedUpstreamSeq = 0;
    /** 诊断：下行帧序号（VM→child；child 端发现跳号会 log）。 */
    let downstreamSeq = 0;
    /** 上游写必须串行：vsock 的 WritableStream 不接受并发写（顺序也不能乱）。 */
    let upstreamQueue: Promise<void> = Promise.resolve();

    const detach = (): void => {
      port.onmessage = null;
      closed = true;
      liveNetRelays.delete(relay);
    };

    const finish = (error?: { code?: string; message: string }): void => {
      if (closed) return;
      detach();
      if (error !== undefined)
        send({
          t: "error",
          ...(error.code === undefined ? {} : { code: error.code }),
          message: error.message,
        });
      else send({ t: "close" });
      void writer.close().catch(() => {});
      void reader.cancel().catch(() => {});
      try {
        connection.close();
      } catch {
        /* 已经关了 */
      }
      closePort();
    };

    const relay: NetRelayHandle = {
      close(reason: string): void {
        finish({ code: "ECONNRESET", message: `VM stopped: ${reason}` });
      },
    };
    liveNetRelays.add(relay);
    // 数据面接上是每条连接的正常路径：不再逐条打日志（失败才说）。

    const writeUpstream = (bytes: Uint8Array): void => {
      upstreamQueue = upstreamQueue.then(async () => {
        if (closed) return;
        try {
          await writer.write(bytes);
        } catch (error) {
          finish({
            code: "ECONNRESET",
            message: `failed to write to the guest socket: ${errorText(error)}`,
          });
          return;
        }
        // 写进 vsock 之后才回信用（运行时据此放行下一块）。
        send({ t: "credit", bytes: bytes.byteLength });
      });
    };

    port.onmessage = (event: MessageEvent<NetDataFrame>): void => {
      const data = event.data;
      if (data === null || typeof data !== "object") return;
      switch (data.t) {
        case "data": {
          if (closed) return;
          const bytes = new Uint8Array(data.data);
          if (typeof data.len === "number" && data.len !== bytes.byteLength) {
            const head = Array.from(bytes.subarray(0, Math.min(16, bytes.byteLength)))
              .map((byte) => byte.toString(16).padStart(2, "0"))
              .join("");
            log(
              `[net] upstream frame length mismatch: declared len=${String(data.len)} actual=${String(bytes.byteLength)} seq=${String(data.seq ?? "?")} head=${head}`,
            );
          }
          if (typeof data.seq === "number") {
            if (data.seq !== expectedUpstreamSeq) {
              log(
                `[net] upstream frame lost: seq=${String(data.seq)} expected=${String(expectedUpstreamSeq)} len=${String(bytes.byteLength)}`,
              );
            }
            expectedUpstreamSeq = data.seq + 1;
          }
          writeUpstream(bytes);
          return;
        }
        case "credit": {
          const bytes = typeof data.bytes === "number" && data.bytes > 0 ? data.bytes : 0;
          downstreamInFlight = Math.max(0, downstreamInFlight - bytes);
          const wake = wakeRead;
          wakeRead = null;
          wake?.();
          return;
        }
        case "end": {
          // 运行时写端 FIN：capd 收到 vsock EOF 后对 guest socket shutdown(SHUT_WR)。
          upstreamQueue = upstreamQueue.then(async () => {
            if (closed) return;
            try {
              await writer.close();
            } catch {
              /* 已经关了 */
            }
          });
          return;
        }
        case "close": {
          finish();
          return;
        }
        default:
          return;
      }
    };
    port.start?.();
    // 端口能连上就回 open-ok：之后运行时才开始写 token 行做 capd 握手。
    if (!send({ t: "open-ok" })) {
      finish();
      return;
    }

    // 下游循环：vsock → 运行时。窗口满时停止读（背压）。
    void (async () => {
      try {
        while (!closed) {
          if (downstreamInFlight > NET_DATA_WINDOW) {
            await new Promise<void>((resolve) => {
              wakeRead = resolve;
            });
            continue;
          }
          const { done, value } = await reader.read();
          if (closed) return;
          if (done === true) {
            // guest 关闭了写方向（半关闭）：运行时的 readable 结束，写方向仍可用。
            readEnded = true;
            send({ t: "end" });
            return;
          }
          if (value === undefined || value.byteLength === 0) continue;
          downstreamInFlight += value.byteLength;
          // value 可能是宿主/复用的视图：复制成独立 buffer 再 transfer（见 capd-message-channel 的池坑）。
          const copy = new Uint8Array(value.byteLength);
          copy.set(value);
          if (
            !send(
              {
                t: "data",
                data: copy.buffer,
                seq: downstreamSeq++,
                len: copy.byteLength,
              },
              [copy.buffer],
            )
          ) {
            finish();
            return;
          }
        }
      } catch (error) {
        if (!closed)
          finish({
            code: "ECONNRESET",
            message: `failed to read from the guest socket: ${errorText(error)}`,
          });
      }
    })();

    // 整条连接结束（guest 关闭/复位）：停掉管道并通知运行时。
    try {
      void connection.closed?.then(
        () => {
          if (!closed) finish();
        },
        (error: unknown) => {
          if (!closed)
            finish({
              code: "ECONNRESET",
              message: `capd data-plane connection ended: ${errorText(error)}`,
            });
        },
      );
    } catch {
      /* closed 不是必需面 */
    }
    void readEnded;
  })();
}

// 预览路由的 guest 后端（`/proxy/<port>` 的唯一数据面）。
//
// 走 capd 的 TCP 数据面（`/tcp-connect` + 第二 vsock 端口），不再用 `vm.connect(port)`：
// 那条是 unkernel 的 kwtty，guest 里为每条连接 fork 一个 relay 进程；capd 是本来就在跑的
// guest 守护进程，它自己 `connect(2)` 再 splice，只有线程、没有进程。载体换成 capd 之后，
// 连接池的借还语义完全不变（响应停在完整帧边界才归还；超时/中止/帧不完整一律销毁）。
//
// 换来的是"单条连接成本"：1 次 capability 往返（p50 亚毫秒）+ 1 次 vsock connect + 握手，
// 而不是一次进程 fork。因此池可以开得更大、空闲更久，复用率也随之上来。

/** 预览 HTTP 连接池：每端口最多 12 条（成本已从"fork 进程"降到"两条 capd 线程"）。 */
const PREVIEW_POOL_MAX_PER_PORT = 12;
/** 预览连接的空闲回收时间；必须**小于** guest 的 keep-alive（DSH 回 `timeout=5`）。 */
const PREVIEW_POOL_IDLE_MS = 3_000;

/** 打开 capd 的数据面（token 握手之后就是裸字节流）。没就绪时诚实报错，不退回 fork 那条路。 */
async function openPreviewDataPlane(): Promise<GuestSocket> {
  if (tcpDataPort <= 0) {
    throw new Error(
      "capd's TCP data plane is not ready (the launcher reported no dataPort); " +
        "preview requests cannot reach guest ports",
    );
  }
  return vsockConnect(tcpDataPort);
}

/** 预览连接器：`capdConnect` 负责 `tcp-connect` + token 握手，池负责借还。 */
const connectPreview: GuestConnect = (port) =>
  capdConnect({ control: capabilityWireCall, openData: openPreviewDataPlane }, port);

const previewPool = new GuestConnectionPool({
  connect: connectPreview,
  maxPerPort: PREVIEW_POOL_MAX_PER_PORT,
  // 必须**小于** DSH HTTP server 的 keep-alive（它给 `keep-alive: timeout=5`）：池里空闲太久的
  // 连接会被 guest 端关掉而池子不知道，下一次借出去写请求会"响应头之前就关了（0 B）"——
  // 桥不自动重试，那就是一次 502。3 s 留 2 s 余量。
  idleMs: PREVIEW_POOL_IDLE_MS,
});

/**
 * 预览请求不应透传给 guest 的请求头：hop-by-hop、由 guestFetch 自己写的
 * Host/Content-Length、以及会让响应变成不可解码字节的 Accept-Encoding。
 */
const PREVIEW_SKIP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "accept-encoding",
]);

/** 一条预览响应最多允许多少块"已发未确认"（页面每消费一块回一个 `more`）。 */
const PREVIEW_CHUNK_WINDOW = 4;
/**
 * 页面 relay 的心跳超时：这么久收不到任何帧（`more` / `cancel` / `ping`）就按"消费者消失"处理。
 *
 * 为什么必须有：`MessagePort` 的对端关掉后 `postMessage` 是**静默丢弃**（不抛错），所以 VM
 * 无法从"发不出去"得知页面已经走了。少了这一层，一个被放弃的 SSE / 大响应会永久借走连接池
 * 的一格，累计 `maxPerPort` 次之后该端口的每条请求都只能等 5 s 然后报 pool exhausted —— 而且
 * 只有重建 Worker（硬刷新）才能恢复。
 *
 * **别把它当"SSE 心跳超时"用**：数据流安静多久都没关系（连接被借出时不在空闲计时器上，
 * 见 `GuestConnectionPool`），这里只数"页面还活着"的证据。
 *
 * 5 min 而不是 45 s：页面在后台标签里会被节流，Chrome 的 intensive throttling 把 15 s 的
 * `setInterval` 压到 **1 分钟一次**（隐藏 >5 min 之后），45 s 会误杀仍然活着、只是被节流的
 * 长流。反过来也不能无限等——页面被丢弃后就永远没有下一拍了，这条看门狗是最后一道兜底，
 * 它慢一点只意味着"泄漏的槽位多占几分钟"，而不影响正确性；而页面真被冻结时整条流本来就会
 * 停在窗口上（页面不消费 → 不回 `more`），晚收掉不会丢任何还活着的数据。
 */
const PREVIEW_PEER_TIMEOUT_MS = 300_000;
/** 检查页面心跳的间隔。 */
const PREVIEW_PEER_CHECK_MS = 15_000;

/**
 * `preview-fetch`：把页面 relay 的一条请求翻译成 guest 的真实 HTTP/1.1 交换。
 *
 * 帧方向：VM → 页面 `head` / `chunk…` / `end` | `error`；页面 → VM `more` / `cancel` / `ping`。
 * 背压是**窗口式**：最多 {@link PREVIEW_CHUNK_WINDOW} 块未确认，页面每消费一块回 `more`，
 * 这样 SW 那边慢（长流/大文件）时整条链路一起慢，不在 Worker 里攒整个 body。
 *
 * 页面消失（标签页关掉、Worker 被回收、端口被 SW 弃用）时由心跳看门狗收尾：abort 之后
 * `guestFetch` 的响应体出错 → 连接被 `discard()`，池里的名额立刻归还。
 */
function handlePreviewFetch(message: Extract<MainToWorker, { type: "preview-fetch" }>): void {
  const { port, method, path, headers, body, channel } = message;
  const controller = new AbortController();
  let cancelled = false;
  let inFlight = 0;
  let wake: (() => void) | null = null;
  /** 最后一次收到页面帧的时间（心跳看门狗用）。 */
  let lastPeerFrameAt = Date.now();
  const wakeUp = (): void => {
    const next = wake;
    wake = null;
    next?.();
  };
  /** 异常收尾（心跳超时 / 端口发不出去）：销毁连接，不能只是"不再发送"。 */
  const abortNow = (reason: string): void => {
    if (cancelled) return;
    cancelled = true;
    log(`[proxy] preview ${method} ${path} aborted: ${reason}`);
    controller.abort();
    wakeUp();
  };
  const send = (frame: PreviewFetchFrame, transfer?: Transferable[]): void => {
    try {
      channel.postMessage(frame, transfer ?? []);
    } catch (error) {
      // 页面已经关掉端口：立刻 abort，别让 reader 和池里的租约挂在这里。
      abortNow(`cannot post to the page (${errorText(error)})`);
    }
  };

  channel.onmessage = (event: MessageEvent<PreviewFetchReply>): void => {
    const reply = event.data;
    // 任何帧都算"页面还活着"（`ping` 的唯一作用就是它）。
    lastPeerFrameAt = Date.now();
    if (reply?.t === "more") {
      inFlight = Math.max(0, inFlight - 1);
      wakeUp();
      return;
    }
    if (reply?.t === "cancel") {
      cancelled = true;
      controller.abort();
      wakeUp();
    }
  };

  const peerWatchdog = setInterval(() => {
    if (cancelled) return;
    const silentMs = Date.now() - lastPeerFrameAt;
    if (silentMs <= PREVIEW_PEER_TIMEOUT_MS) return;
    abortNow(`no frame from the page for ${String(Math.round(silentMs))} ms (consumer is gone)`);
  }, PREVIEW_PEER_CHECK_MS);

  void (async () => {
    try {
      if (vm === null) throw new Error("machine is not running; cannot reach the guest port");
      const requestHeaders: Record<string, string> = {};
      for (const [name, value] of headers) {
        const normalized = name.toLowerCase();
        if (PREVIEW_SKIP_REQUEST_HEADERS.has(normalized) || normalized.startsWith("sec-")) continue;
        requestHeaders[name] = value;
      }
      const response = await guestFetch((p, options) => previewPool.connect(p, options), port, {
        method,
        path,
        headers: requestHeaders,
        ...(body === undefined || body.byteLength === 0 ? {} : { body: new Uint8Array(body) }),
        signal: controller.signal,
        timeoutMs: 180_000,
        // 预览不是 capability，重试只对幂等/未写出有意义；交给 guestFetch 的默认策略。
      });
      if (cancelled) return;
      // 原始响应头：浏览器 Response 会丢掉 Fetch 规范的禁止头（最关键是 `set-cookie`，
      // DSH 的 token 交换就靠它）。framing 头不再转发（body 已重新分帧）。
      const rawHeaders =
        rawResponseHeaders(response) ?? Object.fromEntries(response.headers.entries());
      const headerEntries: (readonly [string, string])[] = [];
      for (const [name, value] of Object.entries(rawHeaders)) {
        const normalized = name.toLowerCase();
        if (normalized === "transfer-encoding" || normalized === "content-length") continue;
        if (normalized === "connection" || normalized === "keep-alive") continue;
        headerEntries.push([name, value]);
      }
      send({
        t: "head",
        status: response.status,
        statusText: response.statusText,
        headers: headerEntries,
      });
      const reader = response.body?.getReader();
      if (reader !== undefined) {
        for (;;) {
          while (!cancelled && inFlight >= PREVIEW_CHUNK_WINDOW) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          if (cancelled) {
            void reader.cancel().catch(() => {});
            return;
          }
          const { done, value } = await reader.read();
          if (done === true) break;
          if (value === undefined || value.byteLength === 0) continue;
          // value 可能是宿主/复用的视图：复制成独立 buffer 再 transfer（见 capd-message-channel 的池坑）。
          const copy = new Uint8Array(value.byteLength);
          copy.set(value);
          inFlight += 1;
          send({ t: "chunk", data: copy.buffer }, [copy.buffer]);
        }
      }
      if (!cancelled) send({ t: "end" });
    } catch (error) {
      if (!cancelled) send({ t: "error", message: errorText(error) });
    } finally {
      clearInterval(peerWatchdog);
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
    }
  })();
}

/**
 * `preview-connect`：借一条到 guest 端口的原始 TCP 连接，双向字节直接过端口。
 *
 * 页面侧 `/proxy-ws.js` 在这条字节流上自己完成 RFC 6455 握手/帧编解码，VM 只借连接。
 *
 * 连接同样走 capd 的 TCP 数据面（见 `connectPreview`），与 HTTP 完全相同的一条字节管道：
 * 对端看到的就是一条普通 TCP 连接，"升级请求先写、101 后双向裸帧"这件事在字节层面没有
 * 任何特殊之处，capd 的 splice 两个方向各一个线程，也不需要知道这是 WebSocket。
 */
function handlePreviewConnect(message: Extract<MainToWorker, { type: "preview-connect" }>): void {
  const { port, channel } = message;
  void (async () => {
    let socket: GuestSocket;
    try {
      if (vm === null) throw new Error("machine is not running; cannot reach the guest port");
      socket = await connectPreview(port);
    } catch (error) {
      log(`[proxy] ws connect to guest port ${String(port)} failed: ${errorText(error)}`);
      try {
        channel.postMessage({
          t: "error",
          message: errorText(error),
        } satisfies PreviewSocketFrame);
      } catch {
        // 页面已放弃。
      }
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
      return;
    }
    let closed = false;
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();
    const finish = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(peerWatchdog);
      void writer.abort().catch(() => {});
      void reader.cancel().catch(() => {});
      try {
        socket.close();
      } catch {
        // 已经关了。
      }
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
    };
    /**
     * 页面消失的兜底：它每 15 s 打一拍 `ping`（页面是唯一消费者，没有别的通道告诉我们它
     * 还在）。收不到就按"消费者已消失"收掉 —— 否则 guest 里那条 TCP 连接会跟着一个没人读
     * 的 WebSocket 一直挂着，capd 那边的 splice 线程也不会退出。阈值同样是 5 min，理由见
     * `PREVIEW_PEER_TIMEOUT_MS`（后台标签页的定时器会被节流到 1 分钟一次）。
     */
    let lastPeerFrameAt = Date.now();
    const peerWatchdog = setInterval(() => {
      if (closed) return;
      const silentMs = Date.now() - lastPeerFrameAt;
      if (silentMs <= PREVIEW_PEER_TIMEOUT_MS) return;
      log(
        `[proxy] ws to guest port ${String(port)} closed: no frame from the page for ` +
          `${String(Math.round(silentMs))} ms (consumer is gone)`,
      );
      finish();
    }, PREVIEW_PEER_CHECK_MS);
    channel.onmessage = (event: MessageEvent<PreviewSocketFrame>): void => {
      const frame = event.data;
      // 任何帧都算"页面还活着"（`ping` 的唯一作用就是它）。
      lastPeerFrameAt = Date.now();
      if (frame?.t === "data") {
        void writer.write(new Uint8Array(frame.data)).catch(finish);
        return;
      }
      if (frame?.t === "close") finish();
    };
    // 读循环：guest → 页面。transfer 前复制成独立 buffer（readable 给出的 value 可能是
    // 复用视图，transfer 后原视图失效）。
    let downstreamSeq = 0;
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done === true) break;
          if (value === undefined || value.byteLength === 0) continue;
          // value 可能是宿主/复用的视图：复制成独立 buffer 再 transfer（见 capd-message-channel 的池坑）。
          const copy = new Uint8Array(value.byteLength);
          copy.set(value);
          channel.postMessage(
            {
              t: "data",
              data: copy.buffer,
              seq: downstreamSeq++,
            } satisfies PreviewSocketFrame,
            [copy.buffer],
          );
        }
      } catch (error) {
        log(`[proxy] ws stream from guest port ${String(port)} failed: ${errorText(error)}`);
        if (!closed) {
          try {
            channel.postMessage({
              t: "error",
              message: errorText(error),
            } satisfies PreviewSocketFrame);
          } catch {
            // 页面已放弃。
          }
        }
      } finally {
        finish();
      }
    })();
  })();
}

/**
 * 起机器：冷启动一条路，没有恢复。
 * @returns 只有 `boot`。
 */
async function start(message: Extract<MainToWorker, { type: "start" }>): Promise<"boot"> {
  stopping = false;
  guestExit = undefined;
  dshPid = null;
  resetMetrics();
  // 上一轮机器（stop → start）留下的空闲 vsock 连接已经随 VM 消失；清空池子再起。
  capabilityPool.reset();
  previewPool.reset();
  guestProcess.reset();
  dataDiskMode = message.dataDiskMode ?? "persistent";
  dataDiskSizeMiB =
    message.dataDiskSizeMiB !== undefined &&
    Number.isInteger(message.dataDiskSizeMiB) &&
    message.dataDiskSizeMiB > 0
      ? message.dataDiskSizeMiB
      : 512;
  const networkRoutes = message.network?.routes ?? {};
  const hasRoutes = Object.keys(networkRoutes).length > 0;
  networkConfig =
    message.network?.mode === "wisp" || hasRoutes
      ? {
          mode: message.network?.mode === "wisp" ? "wisp" : "off",
          servers: message.network?.servers ?? [],
          ...(hasRoutes ? { routes: { ...networkRoutes } } : {}),
          ...(message.network?.doh === undefined ? {} : { doh: message.network.doh }),
        }
      : undefined;

  // 数据盘模板在内核 module 里；先编译、再开盘，最后才 createKernel。
  const module = await ensureKernelModule();
  progress("准备数据盘");
  await ensureDataDisk(module);

  await coldBoot(message.memoryMiB, message.cpus);
  // 把 guest 里的 `node` 接到 DSH Worker 的 runtime-host。注册失败只让 node 命令不可用
  // （boot.sh 的软链会悬空 → shell 报 not found/127），不能让整台机器跟着失败：
  // capability 链路与 DSH 主进程不依赖它。
  try {
    const registerStarted = performance.now();
    await installNodeCommand();
    log(
      `[cmd] node command registered (host command / run/kw/bin/node / ` +
        `${(performance.now() - registerStarted).toFixed(0)} ms)`,
    );
  } catch (error) {
    log(
      `[cmd] failed to register the node command (node is unavailable in the guest): ${errorText(error)}`,
    );
  }
  // `xdg-open`：把 guest 的「打开文件」转到页面里的编辑器。失败只影响这个命令。
  try {
    await installOpenCommand();
    log("[cmd] xdg-open command registered (host command / run/kw/bin/xdg-open)");
  } catch (error) {
    log(`[cmd] failed to register the xdg-open command: ${errorText(error)}`);
  }
  return "boot";
}

scope.onmessage = (event: MessageEvent<MainToWorker>): void => {
  const msg = event.data;
  if (msg.type === "cap-port") {
    attachCapabilityPort(msg.port);
    return;
  }
  if (msg.type === "cmd-port") {
    attachCommandPort(msg.port);
    return;
  }
  if (msg.type === "open-path-result") {
    const waiter = openPathWaiters.get(msg.id);
    openPathWaiters.delete(msg.id);
    waiter?.(msg.ok ? { ok: true } : { ok: false, error: msg.error ?? "the page gave no reason" });
    return;
  }
  if (msg.type === "start") {
    if (starting !== null) return;
    const t0 = performance.now();
    starting = start(msg)
      .then((path) =>
        post({
          type: "ready",
          ms: performance.now() - t0,
          path,
          capabilityPort,
          ...(tcpDataPort > 0 ? { tcpDataPort } : {}),
          dataDiskPersistent: dataDisk?.persistent,
          dataDiskIdentity: dataDisk?.identity,
          dataDiskSizeMiB:
            dataDisk?.size === undefined ? undefined : Math.round(dataDisk.size / 1048576),
          dataDiskNotice,
          // 实际值（可能因内存分配回退 / SMP 不可用而与请求不同）：设置页要如实显示。
          ...(vm === null ? {} : { memoryMiB: vm.memoryMiB, cpus: vm.stats().cpus }),
        }),
      )
      .catch((error: unknown) => post({ type: "failed", message: errorText(error) }))
      .finally(() => {
        starting = null;
      });
    return;
  }
  if (msg.type === "sync") {
    const t0 = performance.now();
    void (async () => {
      try {
        if (vm === null) throw new Error("machine is not running; cannot sync");
        await vm.sync();
        post({ type: "synced", ms: performance.now() - t0 });
      } catch (error) {
        post({ type: "sync-error", message: errorText(error) });
      }
    })();
    return;
  }
  if (msg.type === "dsh-spawn") {
    const spawnId = msg.id;
    const spawnArgs = [...msg.args];
    void (async () => {
      try {
        if (vm === null) throw new Error("machine is not running; cannot start dsh");
        // guest 身份由 kernel 分配；DSH Worker 收到该进程的 start 帧后才 spawn runtime-host
        // 子运行时（pid 就是这里的 guest pid，ps 可见、可 kill）。
        // DSH 是普通 guest `node` 进程：页面把 `<tree>/…/bin.js` 作为脚本、`web …` 作为
        // 参数交给同一条 node host command；supervisor 按 exec.script 命中受管启动。
        const proc = await vm.spawn("/run/kw/bin/node", spawnArgs, {
          cwd: "/opt/dsh",
        });
        dshPid = proc.pid;
        post({
          type: "dsh-spawn-result",
          id: spawnId,
          ok: true,
          pid: proc.pid,
        });
      } catch (error) {
        post({
          type: "dsh-spawn-result",
          id: spawnId,
          ok: false,
          message: errorText(error),
        });
      }
    })();
    return;
  }
  if (msg.type === "exec") {
    const id = msg.id;
    void (async () => {
      try {
        if (vm === null) throw new Error("machine is not running");
        const result = await vm.exec("sh", ["-c", msg.command], {
          cwd: "/",
          maxBuffer: 1 << 20,
          signal: AbortSignal.timeout(60_000),
        });
        const text = (value: string | Uint8Array): string =>
          typeof value === "string" ? value : new TextDecoder().decode(value);
        post({
          type: "exec-result",
          id,
          stdout: text(result.stdout),
          stderr: text(result.stderr),
          code: result.exitCode,
        });
      } catch (error) {
        post({
          type: "exec-result",
          id,
          stdout: "",
          stderr: "",
          code: null,
          error: errorText(error),
        });
      }
    })();
    return;
  }
  if (msg.type === "metrics") {
    const id = msg.id;
    void (async () => {
      try {
        const metrics = await requestMetrics();
        post({ type: "metrics-result", id, metrics });
      } catch (error) {
        post({ type: "metrics-result", id, error: errorText(error) });
      }
    })();
    return;
  }
  if (msg.type === "connect-probe") {
    const id = msg.id;
    void (async () => {
      try {
        if (vm === null) throw new Error("machine is not running");
        // 探针走预览用的同一条数据面（capd TCP），不再穿 kwtty：能用它连上，预览就能连上。
        const socket = await connectPreview(msg.port);
        try {
          socket.close();
        } catch {}
        post({ type: "connect-probe-result", id, ok: true, detail: "ok" });
      } catch (error) {
        post({
          type: "connect-probe-result",
          id,
          ok: false,
          detail: errorText(error),
        });
      }
    })();
    return;
  }
  // 预览路由的 guest 后端：HTTP 请求与原始 TCP 连接各一条 MessagePort，端口随请求生灭。
  if (msg.type === "preview-fetch") {
    handlePreviewFetch(msg);
    return;
  }
  if (msg.type === "preview-connect") {
    handlePreviewConnect(msg);
    return;
  }
  if (msg.type === "stop") {
    stopping = true;
    dshPid = null;
    resetMetrics();
    stopCommandHeartbeat();
    capabilityChannel?.close();
    capabilityChannel = null;
    // 数据面连接跟着 VM 一起没意义了；先收掉，别让回调在 vm.stop() 之后跑。
    closeAllNetRelays("VM stopping");
    // 空闲的 vsock 连接跟着 VM 一起没意义了：现在关掉，别让回调在 vm.stop() 之后跑。
    capabilityPool.reset();
    previewPool.reset();
    guestProcess.disposeAll();
    // 还在跑的 guest 进程：先让 DSH 收掉子 Worker，本地记录一并结束（不留 dangling promise）。
    for (const proc of [...guestNodeProcs.values()]) {
      postGuestCommand({
        v: 1,
        kind: "cmd",
        op: "cancel",
        id: proc.id,
        reason: "VM stopping",
      });
      finishGuestProc(proc, 0);
    }
    // 真 PTY 也一样：挂断连接（guest 侧收到 SIGHUP），否则 vm.stop() 后还会留半开终端。
    closeAllPtys("VM stopping");
    try {
      commandChannel?.close();
    } catch {
      // 已经关闭。
    }
    commandChannel = null;
    void (async () => {
      try {
        await vm?.stop();
      } catch {
        // 已经停了
      }
      vm = null;
      guest = null;
      starting = null;
    })();
  }
};
