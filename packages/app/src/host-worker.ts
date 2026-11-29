/**
 * DSH Worker：runtime-host supervisor + app 侧 DSH launcher 边界。
 * `/opt/dsh` 用 Worker 内存里的树（同步 fs 不走 capd）；DSH 知识只在本文件的 boot
 * 注册段与 `dsh-launcher.ts`。
 */
import {
  attachDshCapabilityClient,
  SYNC_DATA_BYTES_SUB,
} from "@dshweb/runtime/capability/dsh-client";
import {
  createPageAssetsReceiver,
  createPtyOpenSync,
  decodeGuestCommandFrame,
  encodeGuestCommandFrame,
  GUEST_COMMAND_MAX_PROCS,
  PTY_OPEN_TIMEOUT_MS,
  waitPtyOpenSync,
  type GuestCommandFrame,
  type GuestCommandReply,
  type GuestCommandStartFrame,
  type GuestPtyFrame,
  type GuestPtyOpenFrame,
  type PageRuntimeAssets,
} from "@dshweb/runtime/protocol";
import {
  CapabilityBroker,
  capabilityBrokerStats,
  PAGE_CLIENT_ID,
} from "@dshweb/runtime/capability/broker";
import { ptyChildSeqOf, ptyLocalIdOf, ptyWireId } from "@dshweb/runtime/pty-ids";
import {
  capabilityStats,
  createNodePtyBackend,
  createRuntimeHost,
  type ChildSpawnOptions,
  type NodePtyBackendRuntime,
  type NodePtyOpenRequest,
  type NodePtyOutboundFrame,
  type RuntimeChild,
  type RuntimeHost,
  type RuntimeHostAssets,
  type RuntimeMessagePort,
} from "@dshweb/node-runtime";
import {
  DshLaunchError,
  launchDshProcess,
  previewPathFor,
  type DshLogEntry,
  type DshLlmOptions,
} from "./dsh-launcher.ts";
import { createDshThreadService, type DshThreadService } from "./thread-service.ts";
import { createLogBatcher, createSerialQueue, hostTaskStats, measureTask } from "./host-task.ts";

interface WorkerScope {
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  readonly location: { readonly origin: string };
}

const scope = self as unknown as WorkerScope;

/** 同步通道 + 异步 fetch；握手消息由它自己消费。 */
// 本 Worker 同时是 Broker 宿主（host-worker 拓扑）：DSH 主客户端与 Broker 之间是一条
// 本地 MessageChannel（同线程、不经过页面）；Broker 只把帧转发给 VM Worker 的端口。
// Broker 在这里绝不 `Atomics.wait`（它只 await VM 回帧），所以本线程可以安全地
// 承载同步 lane 的转发循环。
const capabilityLane = new MessageChannel();
const capability = attachDshCapabilityClient(capabilityLane.port2 as unknown as MessagePort);
/** 本 Worker 自己的 lane id（只给 profile 引导的异步 fs 用；不建同步 lane 语义）。 */
const HOST_CLIENT_ID = "host";
let capabilityBroker: CapabilityBroker | null = null;
let brokerVmPort: MessagePort | null = null;
let brokerPagePort: MessagePort | null = null;

/** 等页面把 VM / page 端口送来后建 Broker（两条端口到达顺序不定）。 */
const connectCapabilityBroker = (): void => {
  if (capabilityBroker !== null || brokerVmPort === null) return;
  const broker = new CapabilityBroker({ vmPort: brokerVmPort });
  // 本 Worker 自己的 lane 只给 profile 引导用（异步 request，绝不 Atomics.wait）。
  broker.registerLane(HOST_CLIENT_ID, capabilityLane.port1);
  if (brokerPagePort !== null) broker.registerLane(PAGE_CLIENT_ID, brokerPagePort);
  brokerPagePort = null;
  capabilityBroker = broker;
};

scope.addEventListener("message", (event: MessageEvent<unknown>): void => {
  const data = event.data as { type?: string; role?: string; port?: MessagePort } | null;
  if (data?.type !== "dshweb-cap-port" || !(data.port instanceof MessagePort)) return;
  if (data.role === "vm") {
    brokerVmPort = data.port;
    connectCapabilityBroker();
    return;
  }
  if (data.role === "page") {
    if (capabilityBroker === null) {
      brokerPagePort = data.port;
    } else {
      capabilityBroker.registerLane(PAGE_CLIENT_ID, data.port);
    }
  }
});

// 诊断入口（Stage 0 基线）：Broker 侧 VM 往返样本（含 DSH 子进程与页面 lane）。
(globalThis as { __dshwebBrokerStats?: () => unknown }).__dshwebBrokerStats = () => ({
  vmRequests: capabilityBrokerStats.vmRequests,
  vmLatency: [...capabilityBrokerStats.vmLatency],
});

/**
 * 诊断（仅 dev）：每 200 次 VM 往返打一行摘要，回答"每次 capability 里
 * Broker→VM→vsock→capd→回来"占多少。生产构建里 `import.meta.env.DEV` 为 false，
 * 整段会被 tree-shake 掉；不改任何转发语义。
 */
if (import.meta.env.DEV) {
  let printed = 0;
  const pick = (sorted: readonly number[], p: number): string => {
    if (sorted.length === 0) return "?";
    const index = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
    );
    return (sorted[index] as number).toFixed(3);
  };
  setInterval(() => {
    const stats = capabilityBrokerStats;
    if (stats.vmRequests < printed + 200) return;
    printed = stats.vmRequests;
    const sorted = [...stats.vmLatency].sort((left, right) => left - right);
    console.log(
      `[host-worker] broker: ${String(stats.vmRequests)} VM round trips: p50=${pick(sorted, 50)} ms p90=${pick(sorted, 90)} ms p99=${pick(sorted, 99)} ms`,
    );
  }, 500);
}

/**
 * 事件循环心跳（诊断，不参与控制流）。
 *
 * 合并进 host-worker 之前先量出宿主线程的最大停顿：合并后同一条线程要同时服务
 * capability lane、RuntimeHost 与帧 relay，单次 >50 ms 的同步任务会直接变成所有客户端
 * 的 lane 延迟。
 */
const hostHeartbeat = { maxGapMs: 0, lastAt: performance.now(), stalls: 0, beats: 0 };
const heartbeatTimer = setInterval(() => {
  const now = performance.now();
  const gap = now - hostHeartbeat.lastAt;
  hostHeartbeat.lastAt = now;
  hostHeartbeat.beats += 1;
  if (gap > hostHeartbeat.maxGapMs) hostHeartbeat.maxGapMs = gap;
  if (gap > 50) {
    hostHeartbeat.stalls += 1;
    console.warn(`[host-worker] event loop stalled for ${gap.toFixed(0)} ms`);
  }
}, 10);
(heartbeatTimer as unknown as { unref?: () => void }).unref?.();

/** 本 Worker 建过的 RuntimeHost（诊断只读；不参与任何转发语义）。 */
const runtimeHosts: RuntimeHost[] = [];

/** 诊断入口：`__dshwebHostStats()` 返回心跳、客户端 lane、各 host 的 boot 统计与调度纪律。 */
(globalThis as { __dshwebHostStats?: () => unknown }).__dshwebHostStats = () => {
  const readClientStats = (globalThis as { __dshwebCapClientStats?: () => unknown })
    .__dshwebCapClientStats;
  return {
    heartbeat: { ...hostHeartbeat, now: performance.now() },
    client: typeof readClientStats === "function" ? readClientStats() : null,
    hosts: runtimeHosts.map((host) => host.stats),
    // >5 ms 的同步任务（有界列表；count = 全部 measureTask 次数）。
    tasks: hostTaskStats(),
    scheduling: {
      // spawn / terminate / kill 共用同一条容量 1 的串行队列。
      childQueue: childLifecycleQueue.stats,
      // 日志合批：pending 应为 0 或 <500（一个 tick 的积压）。
      logs: dshLogBatcher.stats,
    },
  };
};

/**
 * 通用受管进程注册表：supervisor 不认识 DSH，只按 start 帧的 `exec.script` 入口匹配。
 * DSH launcher 启动时把 `<tree>/@deepseek-ai/dsh/lib/bin.js` 注册进来；supervisor 对
 * 任何脚本都一视同仁。
 */
type ManagedLaunch = (frame: GuestCommandStartFrame) => Promise<RuntimeChild>;
const managedLaunches = new Map<string, ManagedLaunch>();
/** 正在运行的受管进程：signal/cancel 帧按 guest pid 分发到对应 runtime-host child。 */
const managedProcs = new Map<number, { readonly child: RuntimeChild }>();

/** 注册一个"受管启动"入口（同一脚本重复注册时以最后一次为准）。 */
const registerManagedLaunch = (script: string, launch: ManagedLaunch): void => {
  managedLaunches.set(script, launch);
};

/** 受管进程的生命周期（通用）：start-ok / exit / error 帧与信号分发。 */
const runManagedProcess = (frame: GuestCommandStartFrame, launch: ManagedLaunch): void => {
  void (async () => {
    try {
      const child = await launch(frame);
      managedProcs.set(frame.id, { child });
      sendGuestReply({
        v: 1,
        kind: "cmd",
        op: "start-ok",
        id: frame.id,
        pid: frame.pid,
        hostPid: child.hostPid,
      });
      void child.exited.then((exit) => {
        managedProcs.delete(frame.id);
        sendGuestReply({
          v: 1,
          kind: "cmd",
          op: "exit",
          id: frame.id,
          code: exit.code,
          signal: exit.signal,
        });
      });
    } catch (error) {
      sendGuestReply({
        v: 1,
        kind: "cmd",
        op: "error",
        id: frame.id,
        message: `failed to start managed process: ${errorText(error)}`,
      });
    }
  })();
};

/**
 * 所有 runtime-host 子进程（DSH 主进程 / 普通 guest `node` 命令 / 自检）共用的
 * capability lane 大小。lane 只是同步通道窗口（吞吐/内存取舍），不是 Node 能力，
 * 所以没有 per-spawn 覆盖；同时也是 `createRuntimeHost` 的默认值，要调大只改这一处。
 */
const CAPABILITY_LANE_BYTES = SYNC_DATA_BYTES_SUB;

/**
 * DSH 日志出口：转给页面，由页面打到 console（带 `[dsh]` 前缀）并存一份。
 * 必须保留：Worker 里的 stdout/stderr/console 不进页面时，失败现场只剩前端一句
 * "本轮运行失败"，堆栈完全看不到。
 *
 * 合批：DSH 的 stdout/stderr 按行来，逐行 `postMessage` 会把 Broker 转发循环
 * 切成碎片。这里按 tick 合并成一次任务发送（一次最多 500 条），保序、不丢尾部；终态
 * （DSH 退出 / 启动失败）显式 `flushDshLogs()`，保证失败摘要前日志已经在页面上。
 */
const dshLogBatcher = createLogBatcher<DshLogEntry>({
  send: (entry) => scope.postMessage({ type: "dshweb-dsh-log", ...entry }),
  summary: (dropped) => ({
    stream: "worker",
    level: "warn",
    text: `[host-worker] dropped ${String(dropped)} log line(s): the page bridge could not accept them`,
  }),
});
const forwardDshLog = (entry: DshLogEntry): void => {
  dshLogBatcher.enqueue(entry);
};
/** 终态/失败路径：立刻把积压日志送出去（顺序在后续 postMessage 之前）。 */
const flushDshLogs = (reason: string): void => {
  dshLogBatcher.flush(reason);
};

/** Worker 全局异常（DSH 的异步回调里抛出来的那类）：没接住就只剩一句"运行失败"。 */
const reportWorkerError = (label: string, error: unknown): void => {
  const text =
    error instanceof Error
      ? (error.stack ?? `${error.name}: ${error.message}`)
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error);
  forwardDshLog({ stream: "worker", level: "error", text: `${label}: ${text}` });
  // Worker 全局异常往往是"最后一次能说话的机会"：立刻把错误行送出去，不等下一个 tick。
  flushDshLogs("worker-error");
};

scope.addEventListener("error", (event) => {
  const typed = event as {
    error?: unknown;
    message?: string;
    filename?: string;
    lineno?: number;
    colno?: number;
  };
  reportWorkerError(
    "uncaughtException",
    typed.error ??
      `${typed.message ?? "unknown error"} (${typed.filename ?? "?"}:${String(typed.lineno ?? 0)}:${String(typed.colno ?? 0)})`,
  );
});
scope.addEventListener("unhandledrejection", (event) => {
  reportWorkerError("unhandledRejection", (event as { reason?: unknown }).reason);
});
/** 机器就绪（capability 端口接好、capd 在监听）之前不能碰 `/data`。 */
let resolveMachineReady: (() => void) | undefined;
const machineReady = new Promise<void>((resolve) => {
  resolveMachineReady = resolve;
});
type LlmConfig = DshLlmOptions;
let llmConfig: LlmConfig | undefined;
let resolveLlm: (() => void) | undefined;
/** 页面下发的 host 级外网配置（wisp servers + 可选 DoH）；所有 runtime-host 共用。 */
let networkConfig: { readonly servers: readonly string[]; readonly doh?: string } | undefined;
const llmReady = new Promise<void>((resolve) => {
  resolveLlm = resolve;
});
scope.addEventListener("message", (event) => {
  const data = event.data as {
    type?: string;
    baseURL?: string;
    apiKey?: string;
    modelId?: string;
    modelName?: string;
    port?: MessagePort;
    servers?: readonly string[];
    doh?: string;
  };
  if (data?.type === "dshweb-network" && Array.isArray(data.servers)) {
    networkConfig = {
      servers: data.servers.filter(
        (server): server is string => typeof server === "string" && server !== "",
      ),
      ...(typeof data.doh === "string" ? { doh: data.doh } : {}),
    };
  }
  if (data?.type === "dshweb-machine-ready") resolveMachineReady?.();
  // 页面 teardown 通知（可选协议点位）：dedicated Worker 收不到 `pagehide`，所以页面
  // 若要做优雅收尾只能显式发一条；收到就立刻把积压日志送出去（不等下一个 tick）。
  if (data?.type === "dshweb-page-hide") {
    flushDshLogs("page-hide");
    return;
  }
  // 页面预建的 VM↔DSH 直连端口（guest 命令帧；页面不转数据）。
  if (data?.type === "dshweb-cmd-port" && data.port instanceof MessagePort) {
    attachGuestCommandPort(data.port);
    return;
  }
  if (data?.type === "dshweb-llm" && typeof data.baseURL === "string") {
    llmConfig = {
      baseURL: data.baseURL,
      ...(data.apiKey === undefined ? {} : { apiKey: data.apiKey }),
      ...(data.modelId === undefined ? {} : { modelId: data.modelId }),
      ...(data.modelName === undefined ? {} : { modelName: data.modelName }),
    };
    resolveLlm?.();
  }
});

/**
 * 页面统一投递的运行时资产（树容器 + Node 库；SAB 按引用共享）。
 *
 * `assets` 解析为 `null` = 没有页面投递（探针/单测直接起 Worker）。host-worker 不再
 * 自己 fetch 落盘资产：SAB 是子 Worker 共享字节的唯一来源，缺了就如实标记 guest 命令
 * 不可用、boot 给出明确错误（不伪造 fallback）。
 */
const pageAssets = createPageAssetsReceiver(scope, {
  onPageFailure: (message) => {
    console.warn(
      `[host-worker] page failed to load runtime assets; without page-shared SABs the DSH child cannot boot: ${message}`,
    );
  },
});

// 这里曾经在 boot 里 `parseTreeBlob()` 页面 SAB 里的 28 MB `/opt/dsh` 容器，只为把
// `{ mountPath, volume }` 交给 `launchDshProcess`。该选项在 launcher 里没有任何读者
// （真正的树解析在子运行时的 boot 段，从 node-host-worker.ts 的 SAB 解析），所以 host
// 侧这次同步解析是纯浪费：拿掉后 boot 少一个 15 ms 级的长任务，host 线程不再持有第二份
// 卷。`TRANSFORM_VERSION`/`lv` 的宿主侧告警也一并删除 —— 它依赖的就是这份死卷。

// guest 命令服务（VM Worker 的 `node` 命令 → runtime-host 子 Worker）
//
// 页面预建 VM↔DSH 直连 MessagePort，两端分别交给 VM Worker 与这里。这条端口上跑
// `GuestCommandFrame`（runtime/protocol.ts），本文件把它翻译成 runtime-host 的
// spawn/start/stdin/signal/exit：每个 guest 进程 = 一个子 Node 运行时 Worker
// （各自一条 capability lane）。数据不经过页面主线程，也不经过 Broker。

/** 页面预建的 VM↔DSH 直连端口；到达前不会有 start 请求（VM 侧也会如实报错）。 */
let guestCommandPort: MessagePort | null = null;
/** 子运行时资产（页面 SAB；与 DSH 主进程是同一块内存，不额外拷贝）。 */
let guestCommandAssets: RuntimeHostAssets | null = null;
/** 没有 SAB 资产时的真实原因（宿主不再自己 fetch；SAB 是子 Worker 共享字节的唯一路径）。 */
let guestCommandAssetsError: string | null = null;
/** 唯一的 Node 运行时宿主：DSH 主进程与普通 guest `node` 命令都从这里 spawn（同参数同能力）。 */
let nodeHost: RuntimeHost | null = null;
/** 一次 spawn 里 `createChannel` 建出的线程服务；交接给子进程退出时回收。 */
let pendingThreadServices: DshThreadService[] = [];
let guestCommandServing = false;

/** 服务侧一条 guest 进程。 */
interface GuestCommandProc {
  readonly id: number;
  /** spawn 完成前是 null（start 帧已经到、子 Worker 还在 boot）。 */
  child: RuntimeChild | null;
  /** VM 侧已经取消（guest 进程没了）：spawn 完成时立刻收掉，不要 start。 */
  cancelled: boolean;
}

const guestCommandProcs = new Map<number, GuestCommandProc>();

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// 真 PTY 后端（DSH 的 node-pty → VM Worker 的 unkernel Pty）
//
// node-pty 的 `spawn()` 是同步 API：DSH 在它返回后立刻读 `terminal.pid`，随后拿这个
// pid 去 `/proc` 查进程组、对负 pgid 发信号。所以 `open` 必须同步拿到 guest 的真实
// pid —— 做法是 pty-open 帧里带一块 4 KiB SAB，发帧后在这块内存上 `Atomics.wait`
// （VM Worker 线程不阻塞；被挡住的只有这一次打开调用，DSH Worker 本来就在用同一种
// `Atomics.wait` 等 capability 同步 lane）。失败/超时都抛真实原因，不伪造 pid。

/** 本 Worker 的 PTY 后端：VM 送来的 pty 回复帧落到这里（guest 侧的 shell 会话）。 */
const ptyBackend: NodePtyBackendRuntime = createNodePtyBackend({
  send: (frame: NodePtyOutboundFrame): void => {
    const port = guestCommandPort;
    if (port === null) {
      throw new Error(
        "the VM-to-DSH guest command port is not connected; cannot operate the terminal (did the page post cmd-port?)",
      );
    }
    let wire: GuestPtyFrame;
    switch (frame.type) {
      case "data":
        wire = { v: 1, kind: "pty", op: "data", id: frame.id, chunk: frame.chunk.slice().buffer };
        break;
      case "resize":
        wire = {
          v: 1,
          kind: "pty",
          op: "resize",
          id: frame.id,
          cols: frame.cols,
          rows: frame.rows,
        };
        break;
      case "signal":
        wire = { v: 1, kind: "pty", op: "signal", id: frame.id, signal: frame.signal };
        break;
      case "close":
        wire = { v: 1, kind: "pty", op: "close", id: frame.id };
        break;
    }
    measureTask("pty-outbound:send", () => {
      const encoded = encodeGuestCommandFrame(wire);
      port.postMessage(encoded.message, encoded.transfer);
    });
  },
  open: (id: number, request: NodePtyOpenRequest): number => {
    const port = guestCommandPort;
    if (port === null) {
      throw new Error(
        "the VM-to-DSH guest command port is not connected; cannot open the terminal (did the page post cmd-port?)",
      );
    }
    const sync = createPtyOpenSync();
    const frame: GuestPtyOpenFrame = {
      v: 1,
      kind: "pty",
      op: "open",
      id,
      cols: request.cols,
      rows: request.rows,
      shell: request.shell,
      args: [...request.args],
      env: { ...request.env },
      cwd: request.cwd,
      ...(request.user === undefined ? {} : { user: request.user }),
      sync,
    };
    measureTask("pty-open:send", () => {
      const encoded = encodeGuestCommandFrame(frame);
      port.postMessage(encoded.message, encoded.transfer);
    });
    // 同步等 VM 写回 pid（成功/失败都会 notify；超时按真实原因抛错，缓冲不复用）。
    // 这段阻塞是 node-pty 同步 open 语义的一部分，故意不放进 measureTask（那会每次都报慢）。
    return waitPtyOpenSync(sync, PTY_OPEN_TIMEOUT_MS);
  },
  onLog: (message: string): void => console.log(`[host-worker] ${message}`),
});

/** VM 送来的 pty 回复帧 → 对应的远端终端（同步派发段记入任务预算）。 */
const handlePtyReply = (frame: GuestPtyFrame): void => {
  measureTask("pty-reply", () => dispatchPtyReply(frame));
};

/** pty 回复帧的实际派发（handlePtyReply 的计时壳只包这一层）。 */
const dispatchPtyReply = (frame: GuestPtyFrame): void => {
  // 终端在 DSH 子进程里（node-pty），回复帧优先转发到子运行时的 pty 通道。
  if (forwardPtyToDsh(frame)) return;
  switch (frame.op) {
    case "data":
      ptyBackend.dispatch({ type: "data", id: frame.id, chunk: new Uint8Array(frame.chunk) });
      return;
    case "exit":
      ptyBackend.dispatch({ type: "exit", id: frame.id, code: frame.code, signal: frame.signal });
      return;
    case "open-fail":
      // 同步 open 已经拿到真实错误；这里只可能是打开超时后迟到的失败回执。
      ptyBackend.dispatch({
        type: "open-fail",
        id: frame.id,
        message: frame.message,
        ...(frame.code === undefined ? {} : { code: frame.code }),
      });
      return;
    case "opened":
      // 同步 open 已经用 SAB 拿到 pid；这一帧只用于诊断。
      return;
    default:
      console.warn(`[host-worker] ignoring a pty frame DSH should not receive: ${frame.op}`);
      return;
  }
};

const sendGuestReply = (frame: GuestCommandReply): void => {
  const port = guestCommandPort;
  if (port === null) return;
  measureTask("cmd-reply:send", () => {
    const encoded = encodeGuestCommandFrame(frame);
    try {
      port.postMessage(encoded.message, encoded.transfer);
    } catch (error) {
      console.warn(`[host-worker] failed to send a guest command reply: ${errorText(error)}`);
    }
  });
};

/** 起一个 guest 进程：spawn 子 Worker → 挂流 → start。失败如实回 error 帧。 */
const startGuestCommand = (frame: GuestCommandStartFrame): void => {
  // 通用 supervisor 分发：脚本入口注册过"受管启动"就走它（DSH launcher 注册自己的
  // bin.js）；其余 start 帧走通用 node 命令路径。这里没有任何名字特判。
  const managed = frame.exec.mode === "script" ? managedLaunches.get(frame.exec.script) : undefined;
  if (managed !== undefined) {
    runManagedProcess(frame, managed);
    return;
  }
  if (nodeHost === null) {
    sendGuestReply({
      v: 1,
      kind: "cmd",
      op: "error",
      id: frame.id,
      message:
        guestCommandAssetsError ??
        "guest command service is not ready (the host worker has not finished booting)",
    });
    return;
  }
  if (guestCommandProcs.size >= GUEST_COMMAND_MAX_PROCS) {
    sendGuestReply({
      v: 1,
      kind: "cmd",
      op: "error",
      id: frame.id,
      message: `concurrent node processes reached the limit ${String(GUEST_COMMAND_MAX_PROCS)} (EAGAIN)`,
    });
    return;
  }
  // 子进程各有自己的 capability lane；Broker 还没接上时注册 lane 会直接抛错。
  // 这里提前给出能看懂的原因，而不是把 "capability broker is not connected" 甩给用户。
  if (!capability.connected || capabilityBroker === null) {
    sendGuestReply({
      v: 1,
      kind: "cmd",
      op: "error",
      id: frame.id,
      message:
        "capability channel is not connected yet (the page has not handed the Broker port to the host worker); the child process cannot read or write files",
    });
    return;
  }
  const proc: GuestCommandProc = { id: frame.id, child: null, cancelled: false };
  guestCommandProcs.set(frame.id, proc);
  void (async () => {
    let child: RuntimeChild | null = null;
    try {
      child = await spawnChild();
      proc.child = child;
      if (proc.cancelled) {
        // spawn 落地时 VM 已经取消：收尾也走同一条串行队列（见 terminateChild）。
        terminateChild(child, "spawn-cancelled");
        return;
      }
      child.onStdout((chunk) => {
        const copy = chunk.slice();
        sendGuestReply({ v: 1, kind: "cmd", op: "stdout", id: frame.id, chunk: copy.buffer });
      });
      child.onStderr((chunk) => {
        const copy = chunk.slice();
        sendGuestReply({ v: 1, kind: "cmd", op: "stderr", id: frame.id, chunk: copy.buffer });
      });
      child.onStdinWant((max) => {
        sendGuestReply({ v: 1, kind: "cmd", op: "stdin-want", id: frame.id, max });
      });
      const exec = frame.exec;
      const started = child;
      await started.start({
        ...(exec.mode === "script"
          ? { script: exec.script }
          : { eval: { source: exec.source, print: exec.print, inputType: exec.inputType } }),
        cwd: frame.cwd,
        env: frame.env,
        argv: frame.argv,
        // 进程身份：VM 从 guest /proc 读到 ppid/pgid，uid/gid 来自 HostCommandContext；
        // 子运行时用它们填 process.ppid / getuid 等（缺省 = 没读到，不伪造）。
        pid: frame.pid,
        ...(frame.ppid === undefined ? {} : { ppid: frame.ppid }),
        ...(frame.pgid === undefined ? {} : { pgid: frame.pgid }),
        uid: frame.uid,
        gid: frame.gid,
        isTTY: frame.isTTY,
        cols: frame.cols,
        rows: frame.rows,
      });
      // start-ok 的 pid 用 **start 帧的 guest pid**（进程身份以 guest 为准）；hostPid 只作诊断。
      sendGuestReply({
        v: 1,
        kind: "cmd",
        op: "start-ok",
        id: frame.id,
        pid: frame.pid,
        hostPid: started.hostPid,
      });
      // start 成功后才注册 exit：start 失败走 catch 的 error 帧（不能先发一个 SIGKILL exit 帧，
      // 让 guest 只看到 137 而不知道原因）。高概率脚本很早就退出 —— `exited` 的结果会保留，
      // 晚注册也能立刻拿到，不丢退出码。
      void started.exited.then((exit) => {
        sendGuestReply({
          v: 1,
          kind: "cmd",
          op: "exit",
          id: frame.id,
          code: exit.code,
          signal: exit.signal,
        });
        guestCommandProcs.delete(frame.id);
      });
    } catch (error) {
      // 收掉半成品子 Worker（boot 成功但 start 失败的路径），别让线程与 capability lane 泄漏。
      if (child !== null) terminateChild(child, "start-failed");
      const wasPending = guestCommandProcs.delete(frame.id);
      if (wasPending) {
        sendGuestReply({
          v: 1,
          kind: "cmd",
          op: "error",
          id: frame.id,
          message: `failed to start child process: ${errorText(error)}`,
        });
      }
    }
  })();
};

/** 端口上的一条请求帧 → runtime-host 操作。 */
const handleGuestCommandRequest = (data: unknown): void => {
  let frame: GuestCommandFrame | null;
  try {
    frame = measureTask("cmd-frame:decode", () => decodeGuestCommandFrame(data));
  } catch (error) {
    console.warn(`[host-worker] guest command received a bad frame: ${errorText(error)}`);
    return;
  }
  if (frame === null) return;
  if (frame.kind === "pty") {
    handlePtyReply(frame);
    return;
  }
  switch (frame.op) {
    case "start":
      startGuestCommand(frame);
      return;
    case "stdin": {
      const proc = guestCommandProcs.get(frame.id);
      proc?.child?.writeStdin(new Uint8Array(frame.chunk));
      return;
    }
    case "stdin-eof":
      guestCommandProcs.get(frame.id)?.child?.endStdin();
      return;
    case "signal": {
      // 受管进程（DSH 等）：guest kill 让 VM 发 SignalFrame → 按 guest 语义优雅关停。
      const managed = managedProcs.get(frame.id);
      if (managed !== undefined) {
        killChild(managed.child, frame.signal ?? "SIGTERM", "managed");
        return;
      }
      // 通用 node 命令：先发 SIGTERM，killGraceMs 宽限后再强杀。
      const proc = guestCommandProcs.get(frame.id);
      if (proc?.child != null) killChild(proc.child, frame.signal ?? "SIGTERM", "guest");
      return;
    }
    case "ping":
      // cmd 端口心跳：原样回 at。VM 用最近一次 pong 判断 DSH Worker 是否还活着；
      // 不回 pong 意味着 DSH Worker 挂了/事件循环卡死，VM 30 s 后会 cancel 全部 guest 进程。
      sendGuestReply({ v: 1, kind: "cmd", op: "pong", id: frame.id, at: frame.at });
      return;
    case "cancel": {
      // 受管进程：VM 取消/失联 → terminate（SIGKILL 语义），与 spawn 串行。
      const managed = managedProcs.get(frame.id);
      if (managed !== undefined) {
        terminateChild(managed.child, "cancel-managed");
        return;
      }
      const proc = guestCommandProcs.get(frame.id);
      if (proc === undefined) return;
      proc.cancelled = true;
      if (proc.child !== null) terminateChild(proc.child, "cancel-guest");
      // spawn 还没回来：只标记，等它落地时立刻 terminate（见 startGuestCommand）。
      if (proc.child === null) guestCommandProcs.delete(frame.id);
      return;
    }
    case "credit": {
      guestCommandProcs.get(frame.id)?.child?.grantCredit(frame.stream, frame.bytes);
      return;
    }
    default:
      // reply 帧不该从 VM 过来；忽略（不是坏帧）。
      return;
  }
};

/**
 * 给一个子运行时的 `threads` 控制通道建线程服务。
 *
 * 每个子进程一份 `ThreadHost`（独立线程表/上限），线程的 capability lane 仍注册在同一个
 * Broker 上（realm 段由服务自己分配）。线程生命周期由子进程退出驱动：`spawnChild` 在
 * `child.exited` 时 dispose。
 */
const createChildThreadService = (
  channelLocal: MessagePort,
  assets: RuntimeHostAssets,
): DshThreadService => {
  const service = createDshThreadService({
    assets: { index: assets.index, nodeLib: assets.nodeLib, tree: assets.tree },
    mountPath: DSH_TREE,
    attachClient: (clientId, port) => {
      const broker = capabilityBroker;
      if (broker === null) {
        throw new Error(
          "the capability broker is not connected; cannot register a thread capability lane",
        );
      }
      broker.registerLane(clientId, port);
    },
    detachClient: (clientId) => capabilityBroker?.detachLane(clientId),
    onLog: (message) => console.log(`[host-worker] thread: ${message}`),
  });
  service.attach(channelLocal);
  return service;
};

/** 资产与端口都到齐后启动服务（两边到达顺序不确定，谁后到谁触发）。 */
const ensureGuestCommandService = (): void => {
  if (guestCommandServing || guestCommandPort === null) return;
  if (guestCommandAssets === null && guestCommandAssetsError === null) return;
  guestCommandServing = true;
  guestCommandPort.onmessage = (event: MessageEvent<unknown>): void =>
    handleGuestCommandRequest(event.data);
  if (guestCommandAssets === null) {
    console.warn(
      `[host-worker] guest commands unavailable: ${guestCommandAssetsError ?? "no runtime assets"}`,
    );
    return;
  }
  const assets = guestCommandAssets;
  // 建 host 是纯同步段（建表、装配 transport 回调），计入 <=5 ms 预算。
  nodeHost = measureTask("host:create", () =>
    createRuntimeHost({
      // 字面量必须写在这里：Vite 只把 `new Worker(new URL(...))` 字面量当 worker 入口。
      spawnWorker: () =>
        new Worker(new URL("./node-host-worker.ts", import.meta.url), {
          type: "module",
          name: "dshweb-node-host",
        }),
      assets,
      capabilityDataBytes: CAPABILITY_LANE_BYTES,
      // host 级：DSH 主进程与普通 guest `node` 命令拿到同一组通道、同一份外网配置。
      channels: ["pty", "threads"],
      ...(networkConfig === undefined ? {} : { network: networkConfig }),
      createChannel: (name) => {
        const channel = new MessageChannel();
        // 线程服务按子进程一份：每个子运行时（DSH / guest node）有自己的线程表与 realm 段。
        if (name === "threads") {
          pendingThreadServices.push(
            measureTask("thread-service:create", () =>
              createChildThreadService(channel.port1, assets),
            ),
          );
        }
        return {
          local: channel.port1 as unknown as RuntimeMessagePort,
          remote: channel.port2 as unknown as RuntimeMessagePort,
        };
      },
      transport: {
        attach: (clientId) => {
          const broker = capabilityBroker;
          if (broker === null) {
            throw new Error(
              "the capability broker is not connected yet; the child process cannot read or write files",
            );
          }
          const channel = new MessageChannel();
          // 端口一端在 Broker 注册成独立 lane；另一端随 boot 帧转给子 Worker。
          broker.registerLane(clientId, channel.port2);
          // DOM MessagePort 的 onmessage 事件类型（MessageEvent）比 RuntimeMessagePort 的
          // 结构类型（RuntimeMessageEvent）更宽，运行时形状一致；这里只做边界类型归一。
          return channel.port1 as unknown as RuntimeMessagePort;
        },
        detach: (clientId) => capabilityBroker?.detachLane(clientId),
      },
      onLog: (message) => console.log(`[host-worker] node-runtime: ${message}`),
    }),
  );
  runtimeHosts.push(nodeHost);
  console.log("[host-worker] node runtime host ready: DSH + guest node → runtime-host sub-workers");
};

/**
 * spawn / terminate / kill 共用一条容量 1 的串行队列。
 *
 * 为什么必须串行：
 * - `pendingThreadServices` 是"本次 spawn 建出的线程服务"的模块级暂存，两个 spawn 交错会
 *   互相覆盖（线程服务挂到别人的子进程上）；
 * - terminate 撞上正在 boot 的 spawn 会把子 Worker 拆到一半（boot 帧与终止帧交错）。
 *
 * 为什么不会死锁：队内任务彼此单向 —— spawn 不等待 terminate，terminate 也不需要 spawn
 * 的结果（它拿的是已经存在的 `RuntimeChild`）；队列 tail 用双分支 `then` 吞掉前一个任务的
 * 失败，所以 spawn reject / 子进程提前退出都不影响后续任务。错误仍从 `run()` 的返回值
 * 原样抛给调用方（spawnChild 的调用方 await 到同一个错误对象）。
 */
const childLifecycleQueue = createSerialQueue("child");

/** 入队终止一个子进程；错误只记日志（帧处理器没有可回传的 await 点）。 */
const terminateChild = (child: RuntimeChild, reason: string): void => {
  void childLifecycleQueue
    .run(`terminate:${reason}`, () => child.terminate())
    .catch((error: unknown) => {
      console.warn(
        `[host-worker] failed to terminate a child process (${reason}): ${errorText(error)}`,
      );
    });
};

/** 入队给子进程发信号（SIGTERM 等）；与 spawn / terminate 同队列，避免与 boot 交错。 */
const killChild = (child: RuntimeChild, signal: string, reason: string): void => {
  void childLifecycleQueue
    .run(`kill:${reason}:${signal}`, () => child.kill(signal))
    .catch((error: unknown) => {
      console.warn(
        `[host-worker] failed to signal a child process (${reason}, ${signal}): ${errorText(error)}`,
      );
    });
};

/**
 * 真正的 spawn（只在 `childLifecycleQueue` 里跑）。
 *
 * 串行保证 `pendingThreadServices` 的读写不会和另一次 spawn 交错：从 `host.spawn()` 到
 * `attachChildPty()` 的整段都在同一个队内任务里。
 */
const doSpawnChild = async (options: ChildSpawnOptions): Promise<RuntimeChild> => {
  const host = nodeHost;
  if (host === null) {
    throw new Error(
      "the node runtime host is not ready yet (the page has not delivered the runtime assets)",
    );
  }
  pendingThreadServices = [];
  let child: RuntimeChild;
  try {
    child = await host.spawn(options);
  } catch (error) {
    for (const service of pendingThreadServices) service.dispose();
    pendingThreadServices = [];
    throw error;
  }
  const services = pendingThreadServices;
  pendingThreadServices = [];
  // spawn 之后挂 pty 通道/线程服务是同步段，计入任务预算。
  measureTask("spawn:attach", () => attachChildPty(child));
  if (services.length > 0) {
    const disposeAll = (): void => {
      for (const service of services) service.dispose();
    };
    void child.exited.then(disposeAll, disposeAll);
  }
  return child;
};

/**
 * 起一个子运行时（DSH 主进程、guest `node` 命令、线程宿主共用这一个入口）。
 *
 * 所有 spawn 走 `childLifecycleQueue`：受管 DSH 与普通 guest `node` 共享同一条队列
 * （能力仍是 host 级配置，队列只是调度纪律）。
 */
const spawnChild = (options: ChildSpawnOptions = {}): Promise<RuntimeChild> =>
  childLifecycleQueue.run("spawn", () => doSpawnChild(options));

/** 页面投递了 SAB 资产 / 或明确没有：配置子运行时资产（在 boot 里调用）。 */
const configureGuestCommands = (page: PageRuntimeAssets | null): void => {
  if (page === null) {
    guestCommandAssetsError =
      "the DSH Worker has no page-shared runtime assets (SAB); node commands are unavailable";
  } else {
    guestCommandAssets = {
      index: page.index,
      nodeLib: page.nodeLib,
      tree: page.tree,
      ...(page.tlsWasm === undefined ? {} : { tlsWasm: page.tlsWasm }),
    };
  }
  ensureGuestCommandService();
};

/** 接上页面预建的 VM↔DSH 命令端口（页面在创建两个 Worker 后立刻投递）。 */
const attachGuestCommandPort = (port: MessagePort): void => {
  measureTask("cmd-port:attach", () => {
    if (guestCommandPort !== null && guestCommandPort !== port) {
      try {
        guestCommandPort.close();
      } catch {
        // 已经关闭。
      }
      for (const proc of [...guestCommandProcs.values()]) {
        proc.cancelled = true;
        if (proc.child !== null) terminateChild(proc.child, "cmd-port-replaced");
      }
      guestCommandProcs.clear();
      // 端口换人 = 上一个 VM Worker 已经没了：真 PTY 也一起挂断，别让 terminal 面板停在半开。
      ptyBackend.dispose("VM-to-DSH command port was replaced");
    }
    guestCommandPort = port;
    // 资产可能比端口先到（服务此时已经启动）：新端口也要挂上同一个处理函数。
    port.onmessage = (event: MessageEvent<unknown>): void => handleGuestCommandRequest(event.data);
    console.log("[host-worker] guest command port connected (pty frames → real PTY backend)");
    ensureGuestCommandService();
  });
};

// 受管子运行时（runtime-host 真 CLI）↔ 页面 bridge / VM pty 表
const DSH_TREE = "/opt/dsh";
const DSH_BIN = `${DSH_TREE}/node_modules/@deepseek-ai/dsh/lib/bin.js`;

/** 父侧按 attach 顺序分配的子运行时序号 → pty 通道。 */
const ptyChannels = new Map<number, MessagePort>();
let nextPtySeq = 1;

/**
 * VM→子运行时的 pty 回复帧：按线上 id 的 childSeq 路由回对应通道，并把 id 还原成
 * 子运行时内部的局部 id（子侧 pty 表是局部号；线上号见 `@dshweb/runtime/pty-ids`）。
 */
const forwardPtyToDsh = (frame: GuestPtyFrame): boolean => {
  const seq = ptyChildSeqOf(frame.id);
  const channel = ptyChannels.get(seq);
  if (channel === undefined) return false;
  const localId = ptyLocalIdOf(frame.id);
  switch (frame.op) {
    case "data":
      channel.postMessage({
        t: "pty-in",
        frame: { type: "data", id: localId, chunk: new Uint8Array(frame.chunk) },
      });
      return true;
    case "exit":
      channel.postMessage({
        t: "pty-in",
        frame: { type: "exit", id: localId, code: frame.code, signal: frame.signal },
      });
      return true;
    case "open-fail":
      channel.postMessage({
        t: "pty-in",
        frame: {
          type: "open-fail",
          id: localId,
          message: frame.message,
          ...(frame.code === undefined ? {} : { code: frame.code }),
        },
      });
      return true;
    default:
      // opened 由 pty-open 的 SAB 回执（VM 直接写子侧 SAB），不需要转发。
      return true;
  }
};

/** 子运行时 pty 帧 → VM 的 pty 族（op 与 runtime/protocol 的 GuestPtyFrame 对齐）。 */
const attachChildPty = (child: RuntimeChild): void => {
  const channel = child.channel("pty");
  if (channel === undefined) {
    console.warn("[host-worker] the subruntime has no pty channel (page terminal unavailable)");
    return;
  }
  const port = channel as unknown as MessagePort;
  const seq = nextPtySeq++;
  ptyChannels.set(seq, port);
  /** 子运行时 pty 帧的同步派发（编码 + 转发；计时壳在 onmessage 上）。 */
  const handlePtyChildMessage = (raw: unknown): void => {
    const data = raw as {
      t?: string;
      id?: number;
      frame?: {
        type?: string;
        id?: number;
        chunk?: Uint8Array;
        cols?: number;
        rows?: number;
        signal?: string | null;
      };
      request?: {
        cols?: number;
        rows?: number;
        shell?: string;
        args?: string[];
        env?: Record<string, string>;
        cwd?: string;
        user?: string | number;
      };
      sync?: SharedArrayBuffer;
    };
    if (guestCommandPort === null) return;
    if (data?.t === "pty-out" && data.frame !== undefined) {
      const f = data.frame;
      let wire: GuestPtyFrame | null = null;
      if (f.type === "data" && f.chunk !== undefined && typeof f.id === "number") {
        wire = {
          v: 1,
          kind: "pty",
          op: "data",
          id: ptyWireId(seq, f.id),
          chunk: f.chunk.slice().buffer,
        };
      } else if (f.type === "resize" && typeof f.id === "number") {
        wire = {
          v: 1,
          kind: "pty",
          op: "resize",
          id: ptyWireId(seq, f.id),
          cols: f.cols ?? 80,
          rows: f.rows ?? 24,
        };
      } else if (f.type === "signal" && typeof f.id === "number") {
        wire = {
          v: 1,
          kind: "pty",
          op: "signal",
          id: ptyWireId(seq, f.id),
          signal: f.signal ?? null,
        };
      } else if (f.type === "close" && typeof f.id === "number") {
        wire = { v: 1, kind: "pty", op: "close", id: ptyWireId(seq, f.id) };
      }
      if (wire !== null) {
        const encoded = encodeGuestCommandFrame(wire);
        guestCommandPort.postMessage(encoded.message, encoded.transfer);
      }
      return;
    }
    if (
      data?.t === "pty-open" &&
      data.request !== undefined &&
      data.sync instanceof SharedArrayBuffer
    ) {
      const request = data.request;
      const frame: GuestPtyOpenFrame = {
        v: 1,
        kind: "pty",
        op: "open",
        id: ptyWireId(seq, data.id as number),
        cols: request.cols ?? 80,
        rows: request.rows ?? 24,
        shell: request.shell ?? "",
        args: [...(request.args ?? [])],
        env: { ...(request.env ?? {}) },
        cwd: request.cwd ?? "/",
        ...(request.user === undefined ? {} : { user: request.user }),
        sync: data.sync,
      };
      const encoded = encodeGuestCommandFrame(frame);
      guestCommandPort.postMessage(encoded.message, encoded.transfer);
    }
  };
  port.onmessage = (event): void => {
    measureTask("pty-child-frame", () => handlePtyChildMessage(event.data));
  };
  port.start();
  // 子进程退出后回收它的命名空间，避免 id 表泄漏/长期占用 childSeq。
  void child.exited.then(() => {
    if (ptyChannels.get(seq) === port) ptyChannels.delete(seq);
  });
};

const boot = async (): Promise<void> => {
  const t0 = performance.now();
  // 页面统一投递的资产；`null` 表示没有页面投递（探针/单测直接起 Worker）。
  // host 不再自己 fetch：树容器与 Node 库的 SAB 是子 Worker 共享字节的唯一来源；
  // `/opt/dsh` 的解析也不再在宿主线程做（子运行时从 boot 帧里的 SAB 自己解析）。
  const page = await pageAssets.assets;
  // guest 命令服务要的子运行时资产（SAB）此刻才齐（端口可能早就到了）。
  // 没有页面投递时如实标记不可用：子 Worker 无法共享字节，不能假装 node 能跑。
  measureTask("boot:configure-guest-commands", () => configureGuestCommands(page));
  // 页面在 Worker 创建后立刻 post 配置；给最多 400 ms，避免启动时序把配置漏掉。
  await Promise.race([llmReady, new Promise((resolve) => setTimeout(resolve, 400))]);
  // `/data` 是 guest 里的持久盘，capd 起来之前不能碰。
  await machineReady;
  // DSH 作为普通 guest 进程（runtime-host 子运行时）：supervisor 侧没有 "dsh" 名字特判，
  // 只按 start 帧的 `exec.script` 查受管启动注册表。下面这段是 app 的入口/launcher 边界
  // （允许出现 DSH 知识）：注册 bin.js 的 launch 回调，然后请页面经 VM 在 guest 里 spawn。
  if (page === null) {
    throw new Error(
      "DSH requires page-delivered SAB assets (node-lib/tree); the host no longer keeps a parsed copy of the /opt/dsh container",
    );
  }
  // 线程服务不再单独建：DSH 子运行时与 guest `node` 命令都从同一个 host spawn，
  // `createChannel("threads")` 会给每个子进程建一份线程服务（见 createChildThreadService）。

  /**
   * launcher 边界：DSH 的 profile 引导 / http 端口表 / pty / URL / Cookie 都在这里接。
   * supervisor 只负责"这是某个脚本的受管进程"（start-ok/exit/error/信号），不认识 DSH。
   */
  const launchDshFromGuest = async (frame: GuestCommandStartFrame): Promise<RuntimeChild> => {
    if (frame.exec.mode !== "script") throw new Error("DSH start frame exec must be script");
    const launchedResult = await launchDshProcess({
      spawn: spawnChild,
      frame,
      transport: capability,
      dshTree: DSH_TREE,
      dshHome: "/data/dshhome",
      onLog: forwardDshLog,
      ...(llmConfig === undefined ? {} : { llm: llmConfig }),
    });
    // pty 转发已由 spawnChild 统一挂上（DSH 与 guest node 一样走 host 级 pty 通道）。
    // 运行期退出（崩溃/guest kill）：页面显示真实 stdout/stderr 尾部；exit 帧由 supervisor
    // 的通用路径回给 VM。
    void launchedResult.child.exited.then((exit) => {
      forwardDshLog({
        stream: "worker",
        level: "log",
        text: `[host-worker] dsh subruntime exited: code=${String(exit.code)} signal=${String(exit.signal)}`,
      });
      const tail = `stdout tail:\n${launchedResult.stdout().slice(-4000)}\n\nstderr tail:\n${launchedResult.stderr().slice(-4000)}`;
      // 终态：先把积压日志送出去，页面上失败摘要之前能看到最后的 stdout/stderr。
      flushDshLogs("dsh-exit");
      scope.postMessage({
        type: "dshweb-worker-failed",
        message: `DSH child process exited (code=${String(exit.code)} signal=${String(exit.signal)})\n\n${tail}`,
        stage: "dsh-exit",
        exitCode: exit.code,
        stdout: launchedResult.stdout(),
        stderr: launchedResult.stderr(),
      });
    });
    // e2e 断言用：证明这次是 runtime-host 子运行时的真 CLI。
    forwardDshLog({
      stream: "worker",
      level: "log",
      text: `[host-worker] real CLI child started: pid=${String(launchedResult.child.pid)} authority=${launchedResult.authority} boot=${((performance.now() - t0) / 1000).toFixed(1)}s`,
    });
    // ready：页面 relay 需要的事实（真实 authority/端口/cookie/launchUrl）。
    // 先把启动阶段积压的日志 flush 掉，页面看到的顺序才是 "日志 → ready"。
    flushDshLogs("worker-ready");
    scope.postMessage({
      type: "dshweb-worker-ready",
      authority: launchedResult.authority,
      port: launchedResult.port,
      launchUrl: launchedResult.launchUrl.url,
      // cookie 为空 = token 交换交给浏览器首跳。首跳地址必须**保留 token**
      // （DSH 自己回 303 + Set-Cookie，预览 relay 的 guest cookie jar 记下来即可）。
      previewPath:
        launchedResult.cookie === ""
          ? (() => {
              const target = new URL(launchedResult.launchUrl.url);
              return `/proxy/${String(launchedResult.port)}${target.pathname}${target.search}`;
            })()
          : previewPathFor(launchedResult.launchUrl),
      cookie: launchedResult.cookie,
      launchToken: launchedResult.launchUrl.token,
    });
    return launchedResult.child;
  };

  // 启动顺序：先注册受管入口 → 再请页面在 guest 里 spawn。DSH 只是"注册了 launch 回调
  // 的一个脚本"，supervisor 用 start 帧里的 guest pid/ppid/pgid 起 runtime-host 子运行时。
  const launched = new Promise<void>((resolve, reject) => {
    registerManagedLaunch(DSH_BIN, async (frame) => {
      try {
        const child = await launchDshFromGuest(frame);
        resolve();
        return child;
      } catch (error) {
        reject(error);
        throw error;
      }
    });
  });
  scope.postMessage({
    type: "dshweb-start-guest",
    args: [DSH_BIN, "web", "--host", "127.0.0.1", "--port", "0", "--no-open"],
  });
  // 失败经 deferred 冒泡到 boot 的统一 catch（页面显示真实 stdout/stderr 尾部）。
  await Promise.race([
    launched,
    new Promise<never>((_resolve, reject) => {
      setTimeout(
        () =>
          reject(
            new Error(
              "the dsh process did not start in the guest within 30 s (host command not registered or vm.spawn failed)",
            ),
          ),
        30_000,
      );
    }),
  ]);
  console.log(
    `[host-worker] DSH real CLI child started in ${((performance.now() - t0) / 1000).toFixed(1)} s`,
  );
  // 同步 capability 的护栏：数字应保持在一个数量级以内；反弹说明又有路径绕过了内存树
  // （例如新加的 profile 软链）。
  console.log(
    `[host-worker] sync capability: ${String(capabilityStats.syncCalls)} calls / ${(capabilityStats.syncMs / 1000).toFixed(1)} s`,
  );
};

void boot().catch((error: unknown) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error("[dshweb] DSH Worker failed to start", error);
  // 终态：先把积压日志送出去，页面上失败摘要之前能看到最后一段启动日志。
  flushDshLogs("boot-failed");
  // 失败要真话：启动器把 stdout/stderr 尾部拼进 message；结构化字段留给日志/页面。
  scope.postMessage({
    type: "dshweb-worker-failed",
    message,
    ...(error instanceof DshLaunchError
      ? { stage: error.stage, exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr }
      : {}),
  });
});
