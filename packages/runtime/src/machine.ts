/**
 * 页面侧的机器：启动 VM worker、上报进度、暴露 capability 端口与预览数据面。
 * unkernel 细节（kernel、vsock、数据盘）不出这个包。
 */
import type { MainToWorker, PreviewFetchRequest, VmMetrics, WorkerToMain } from "./protocol.ts";
import type { MachineState } from "./session.ts";

/** 启动进度：`phase` 是运行时启动阶段名（直接显示给用户），`detail` 是可选细节。 */
export interface StartProgress {
  readonly phase: string;
  readonly detail?: string;
}

/**
 * guest 默认 vCPU 数。
 *
 * guest 只做文件与进程边界（capd、9p、偶尔一条命令），负载远用不到 4 核；多给的从核会
 * 自旋并与延迟敏感的 VM Worker / DSH Worker 抢调度。需要更多时由调用方显式传 `cpus`。
 */
export const DEFAULT_CPUS = 2;

/** 建议的 CPU 数：宿主线程数的一半，最多 {@link DEFAULT_CPUS}，至少 1。 */
export function suggestedCpus(hardwareConcurrency = navigator.hardwareConcurrency): number {
  const half = Math.floor((hardwareConcurrency || 4) / 2);
  return Math.max(1, Math.min(DEFAULT_CPUS, half));
}

export interface MachineOptions {
  /**
   * VM worker 实例。
   *
   * 必须传实例而不是 URL：Vite 只在 `new Worker(new URL("./x.ts", import.meta.url), …)`
   * 字面量出现时才把该文件当 worker 入口打包，从参数传 URL 会让产物少一个文件。
   * 所以创建 worker 留给页面（`app/src/main.ts`），这里只收成品。
   */
  readonly worker: Worker;
  /** 内存（MiB）。 */
  readonly memoryMiB?: number;
  /** CPU 数。默认 {@link DEFAULT_CPUS}。 */
  readonly cpus?: number;
  /** 数据盘模式；第二个标签页用 `snapshot`，避免并发写同一块 IndexedDB 盘。 */
  readonly dataDiskMode?: "persistent" | "snapshot";
  /** 数据盘大小（MiB）。 */
  readonly dataDiskSizeMiB?: number;
  /** 网络配置；缺省关闭。 */
  readonly network?: {
    readonly mode: "off" | "wisp";
    readonly servers?: readonly string[];
    /** DoH JSON endpoint；undefined → 默认 AliDNS，`"off"` 关闭。 */
    readonly doh?: string;
  };
  /** 诊断日志（VM 内部在做什么）；默认关闭，调试代码可直接订阅。 */
  readonly onLog?: (message: string) => void;
  /** 进度回调。 */
  readonly onProgress?: (progress: StartProgress) => void;
  /**
   * guest 里的能力进程退出了（运行期崩溃）。
   *
   * `message` 是原因，`tail` 是最后 200 行输出。页面应直接显示，不要只写 console。
   */
  readonly onGuestExit?: (exit: GuestExit) => void;
  /** guest 里 `dsh-spawn` 的回执（页面用它判断 DSH 进程是否真的起来了）。 */
  readonly onDshSpawnResult?: (result: DshSpawnResult) => void;
  /**
   * guest 里的 `xdg-open` 请求打开一个路径。
   *
   * 页面必须转给 DSH 前端（文件编辑器）并回 `openPathResult()`；不回执时
   * VM 侧 2 s 超时，命令以真实错误结束。DSH 没起来时也要回失败原因。
   */
  readonly onGuestOpenPath?: (request: GuestOpenPathRequest) => void;
}

/** 能力进程退出的可展示现场。 */
export interface GuestExit {
  /** 真实退出码；`null` 表示被信号终止或状态未知。 */
  readonly code: number | null;
  /** 已经格式化好的原因（退出码/信号）。 */
  readonly message: string;
  /** 退出前的输出尾部（最多 200 行）。 */
  readonly tail: string;
}

/** guest 里 `dsh-spawn` 的回执（`pid` = guest 进程号 = DSH 的 `process.pid`）。 */
export interface DshSpawnResult {
  readonly id: number;
  readonly ok: boolean;
  readonly pid?: number;
  readonly message?: string;
}

/** guest `xdg-open` 请求打开一个路径（文件或目录）。 */
export interface GuestOpenPathRequest {
  readonly id: number;
  readonly path: string;
}

/**
 * 手动拆开的 Promise。
 *
 * 为什么不用 `Promise.withResolvers()`：它要 ES2024 的 lib，而本仓库的 tsc 配置下拿不到，
 * 为了两个调用点去动全局 lib 不值得。
 */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export class WorkerMachine {
  /** 当前状态。只由这个类改。 */
  state: MachineState = "cold";

  private readonly worker: Worker;
  private readonly options: MachineOptions;
  private started: Promise<{ path: "boot"; ms: number }> | null = null;
  private startResolve: ((value: { path: "boot"; ms: number }) => void) | null = null;
  private startReject: ((error: Error) => void) | null = null;
  private syncResult: ReturnType<typeof deferred<void>> | null = null;
  /** 启动失败的原因（`state === "failed"` 时有效）。 */
  failure: string | null = null;

  constructor(options: MachineOptions) {
    this.options = options;
    this.worker = options.worker;
    this.worker.onmessage = (event: MessageEvent<WorkerToMain>) => this.onMessage(event.data);
    this.worker.onerror = (event) => {
      const message = event.message === "" ? "VM worker crashed" : event.message;
      this.failure = message;
      this.state = "failed";
      this.rejectStart(new Error(message));
      this.rejectSync(new Error(message));
    };
  }

  /**
   * 起机器。幂等：并发的调用共享同一次启动。
   * @throws 起不来时抛出真实原因，并把 `state` 置为 `failed`。
   */
  async start(): Promise<{ path: "boot"; ms: number }> {
    if (this.started !== null) return this.started;
    this.state = "booting";
    this.started = new Promise<{ path: "boot"; ms: number }>((resolve, reject) => {
      this.startResolve = resolve;
      this.startReject = reject;
      const message: MainToWorker = {
        type: "start",
        memoryMiB: this.options.memoryMiB ?? 3072,
        cpus: this.options.cpus ?? DEFAULT_CPUS,
        ...(this.options.dataDiskMode === undefined
          ? {}
          : { dataDiskMode: this.options.dataDiskMode }),
        ...(this.options.dataDiskSizeMiB === undefined
          ? {}
          : { dataDiskSizeMiB: this.options.dataDiskSizeMiB }),
        ...(this.options.network === undefined ? {} : { network: this.options.network }),
      };
      this.worker.postMessage(message);
    });
    return this.started;
  }

  /**
   * 把 capability 专用端口交给 VM worker。
   *
   * 页面只做端口转移，不参与后续请求；Broker Worker 直接在这条端口上与 guest
   * capability server 通信。
   */
  attachCapability(port: MessagePort): void {
    this.worker.postMessage({ type: "cap-port", port } satisfies MainToWorker, [port]);
  }

  /**
   * 回执 guest 的 `xdg-open` 请求。
   *
   * 页面把请求转给 DSH 前端后调用；前端不可用/转发失败时传 `ok:false` 与
   * 真实原因，命令会以退出码 4 结束，而不是假装打开成功。
   */
  openPathResult(id: number, ok: boolean, error?: string): void {
    this.worker.postMessage({
      type: "open-path-result",
      id,
      ok,
      ...(error === undefined ? {} : { error }),
    } satisfies MainToWorker);
  }

  /** guest 里 capability server 的端口；启动完成前是 `undefined`。 */
  capabilityPort: number | undefined;
  /**
   * capd TCP 桥数据面的 vsock 端口（诊断用）。
   * `undefined` = 当前 capd/boot.sh 没给 dataPort，net 数据面会诚实报不可用。
   */
  tcpDataPort: number | undefined;
  /** 当前数据盘是否持久化；只用于诊断和 UI 提示。 */
  dataDiskPersistent: boolean | undefined;
  /** 数据盘身份；快照不匹配时可展示真实原因。 */
  dataDiskIdentity: string | undefined;
  /** 数据盘实际大小（MiB）。 */
  dataDiskSizeMiB: number | undefined;
  /** 数据盘不是持久盘时的真实原因。 */
  dataDiskNotice: string | undefined;
  /** 内核实际分配的内存（MiB）；ready 之前为 undefined。 */
  memoryMiB: number | undefined;
  /** 内核实际使用的 CPU 数；ready 之前为 undefined。 */
  cpus: number | undefined;

  /** 让 guest 把脏页刷盘；pagehide 用，不等页面可见性保证。 */
  async sync(): Promise<void> {
    if (this.state !== "running") return;
    if (this.syncResult !== null) return this.syncResult.promise;
    const result = deferred<void>();
    this.syncResult = result;
    const timer = setTimeout(() => {
      if (this.syncResult !== result) return;
      this.syncResult = null;
      result.reject(new Error("sync timed out after 30 s"));
    }, 30_000);
    this.worker.postMessage({ type: "sync" } satisfies MainToWorker);
    try {
      await result.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 在 guest 里跑一条 shell 命令（调试用）。
   *
   * 走的是 vsock 的命令通道，和 capability 那条路分开 —— 所以"命令能跑、capability 不通"
   * 能直接区分出是 guest 本身坏了还是端口转发坏了。
   */
  async exec(
    command: string,
  ): Promise<{ stdout: string; stderr: string; code: number | null; error?: string }> {
    const id = this.nextId++;
    const result = deferred<{
      stdout: string;
      stderr: string;
      code: number | null;
      error?: string;
    }>();
    this.execs.set(id, result.resolve);
    const message: MainToWorker = { type: "exec", id, command };
    this.worker.postMessage(message);
    return result.promise;
  }

  /** 试连一个 guest 端口，报告成不成（调试用）。 */
  async probeConnect(port: number): Promise<{ ok: boolean; detail: string }> {
    const id = this.nextId++;
    const result = deferred<{ ok: boolean; detail: string }>();
    this.probes.set(id, result.resolve);
    const message: MainToWorker = { type: "connect-probe", id, port };
    this.worker.postMessage(message);
    return result.promise;
  }

  /**
   * 采一次机器指标（监控面板用）。
   *
   * 走 VM Worker 的 `metrics` 消息：宿主计数每次都有，guest `/proc` 采样可能失败
   * （VM 正在忙/还没起完），此时 `guest.sampled === false` 且 `guest.error` 给原因。
   * 失败是**数据的一部分**，所以这里 reject 的只有"VM 根本没响应/机器起不来"。
   */
  async metrics(): Promise<VmMetrics> {
    if (this.state !== "running") throw new Error("machine is not running; no metrics available");
    const id = this.nextId++;
    const result = deferred<VmMetrics>();
    this.metricsRequests.set(id, result);
    this.worker.postMessage({ type: "metrics", id } satisfies MainToWorker);
    return result.promise;
  }

  /**
   * 在 guest 里起 DSH（`/run/kw/bin/dsh` host command）。
   *
   * VM 用 guest 身份 spawn 真进程，DSH Worker supervisor 收到 start 帧后才 spawn
   * runtime-host 子运行时；回执走 {@link MachineOptions.onDshSpawnResult}（`pid` 是 guest pid）。
   */
  spawnDsh(id: number, args: readonly string[]): void {
    const message: MainToWorker = { type: "dsh-spawn", id, args };
    this.worker.postMessage(message);
  }

  /**
   * 预览路由（`/proxy/<port>`）的 guest HTTP 后端：开一条请求，返回与 VM Worker 对话的
   * MessagePort。页面 relay 在这条端口上自己跑 {@link PreviewFetchFrame} 协议
   * （head / chunk / end / error，反向 more / cancel 做背压）。
   *
   * 为什么端口由页面持有、协议不封进 Machine：流控与 SW 那条协议一一对应，封两层只会
   * 多一次拷贝；而且 SW 随时可能取消（页面切走/组件卸载），页面关端口最直接。
   */
  openPreviewFetch(request: PreviewFetchRequest): MessagePort {
    const channel = new MessageChannel();
    const message: MainToWorker = {
      type: "preview-fetch",
      id: this.nextId++,
      port: request.port,
      method: request.method,
      path: request.path,
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: request.body }),
      channel: channel.port2,
    };
    this.worker.postMessage(message, [channel.port2]);
    return channel.port1;
  }

  /**
   * 预览路由的 guest WebSocket 后端：借一条原始 TCP 连接，返回字节双向的 MessagePort。
   * 页面侧的 `/proxy-ws.js` 客户端在这条流上完成 RFC 6455 握手/帧编解码。
   */
  openPreviewConnect(port: number): MessagePort {
    const channel = new MessageChannel();
    const message: MainToWorker = {
      type: "preview-connect",
      id: this.nextId++,
      port,
      channel: channel.port2,
    };
    this.worker.postMessage(message, [channel.port2]);
    return channel.port1;
  }

  private nextId = 1;
  private readonly execs = new Map<
    number,
    (value: { stdout: string; stderr: string; code: number | null; error?: string }) => void
  >();
  private readonly probes = new Map<number, (value: { ok: boolean; detail: string }) => void>();
  private readonly metricsRequests = new Map<number, ReturnType<typeof deferred<VmMetrics>>>();

  /** 关掉机器（释放内存）。 */
  stop(): void {
    const message: MainToWorker = { type: "stop" };
    this.worker.postMessage(message);
    this.rejectMetrics(new Error("machine stopped"));
    this.state = "cold";
    this.started = null;
    this.capabilityPort = undefined;
    this.tcpDataPort = undefined;
  }

  /** 机器倒下时，等着指标采样的调用方不能永远挂着。 */
  private rejectMetrics(error: Error): void {
    for (const pending of this.metricsRequests.values()) pending.reject(error);
    this.metricsRequests.clear();
  }

  private rejectStart(error: Error): void {
    this.rejectMetrics(error);
    this.startReject?.(error);
    this.startResolve = null;
    this.startReject = null;
  }

  private rejectSync(error: Error): void {
    this.syncResult?.reject(error);
    this.syncResult = null;
  }

  private onMessage(message: WorkerToMain): void {
    switch (message.type) {
      case "progress":
        this.options.onProgress?.(
          message.detail === undefined
            ? { phase: message.phase }
            : { phase: message.phase, detail: message.detail },
        );
        return;
      case "log":
        this.options.onLog?.(message.message);
        return;
      case "exec-result": {
        const resolve = this.execs.get(message.id);
        this.execs.delete(message.id);
        resolve?.(
          message.error === undefined
            ? { stdout: message.stdout, stderr: message.stderr, code: message.code }
            : {
                stdout: message.stdout,
                stderr: message.stderr,
                code: message.code,
                error: message.error,
              },
        );
        return;
      }
      case "connect-probe-result": {
        const resolve = this.probes.get(message.id);
        this.probes.delete(message.id);
        resolve?.({ ok: message.ok, detail: message.detail });
        return;
      }
      case "dsh-spawn-result":
        this.options.onDshSpawnResult?.(message);
        return;
      case "guest-open-path":
        this.options.onGuestOpenPath?.({ id: message.id, path: message.path });
        return;
      case "ready":
        this.state = "running";
        this.capabilityPort = message.capabilityPort;
        this.tcpDataPort = message.tcpDataPort;
        this.dataDiskPersistent = message.dataDiskPersistent;
        this.dataDiskIdentity = message.dataDiskIdentity;
        this.dataDiskSizeMiB = message.dataDiskSizeMiB;
        this.dataDiskNotice = message.dataDiskNotice;
        this.memoryMiB = message.memoryMiB;
        this.cpus = message.cpus;
        this.startResolve?.({ path: message.path, ms: message.ms });
        this.startResolve = null;
        this.startReject = null;
        return;
      case "metrics-result": {
        const pending = this.metricsRequests.get(message.id);
        this.metricsRequests.delete(message.id);
        if (pending === undefined) return;
        if (message.metrics === undefined) {
          pending.reject(new Error(message.error ?? "VM did not return metrics"));
        } else {
          pending.resolve(message.metrics);
        }
        return;
      }
      case "sync-error": {
        const result = this.syncResult;
        this.syncResult = null;
        result?.reject(new Error(message.message));
        return;
      }
      case "synced": {
        const result = this.syncResult;
        this.syncResult = null;
        result?.resolve();
        return;
      }
      case "failed":
        this.state = "failed";
        this.failure = message.message;
        this.rejectStart(new Error(message.message));
        this.rejectSync(new Error(message.message));
        return;
      case "guest-exit":
        this.state = "failed";
        this.failure =
          message.tail === "" ? message.message : `${message.message}\n${message.tail}`;
        this.rejectStart(new Error(this.failure));
        this.rejectSync(new Error(this.failure));
        this.options.onGuestExit?.({
          code: message.code,
          message: message.message,
          tail: message.tail,
        });
        return;
    }
  }
}
