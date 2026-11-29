/**
 * `node-pty` 的纯 JS 假面：加载永远成功，没有真 PTY 后端时 `spawn()` 立刻抛
 * `NodePtyUnavailableError`（不模拟 echo、行规程、作业控制或信号）。
 * `.node` prebuild 在 Worker 里加载不了，也不能让模块求值期抛错：那会污染 ModuleLoader 的
 * 缓存，重试只拿到半成品模块。注入 `NodePtyBackend`（VM Worker 的 unkernel Pty）后原样转发。
 */

/** node-pty 的失败码：与 `dsh-subprocess-local` 的 `SUBPROCESS_PTY_UNAVAILABLE` 对齐。 */
export const NODE_PTY_UNAVAILABLE_CODE = "SUBPROCESS_PTY_UNAVAILABLE";

/** 可释放的监听句柄（node-pty 的 `IDisposable`）。 */
export interface NodePtyDisposable {
  dispose(): void;
}

/** `onExit` 回调参数（node-pty 的形状：信号是数字，正常退出时没有 signal）。 */
export interface NodePtyExitEvent {
  readonly exitCode: number;
  readonly signal?: number;
}

/**
 * DSH 实际用到的 node-pty 终端面（`dsh-subprocess-local` 的 `Ve` 包装只碰这些）：
 * `pid`、`onData`、`onExit`、`write`、`resize`、`kill`、`pause`、`resume`。
 * `destroy` 是 node-pty 自己的生命周期方法，一并给出形状。
 */
export interface NodePtyTerminal {
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  onData(listener: (data: string) => void): NodePtyDisposable;
  onExit(listener: (event: NodePtyExitEvent) => void): NodePtyDisposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause(): void;
  resume(): void;
  destroy(): void;
}

/** `node-pty.spawn` 的选项子集（DSH 只传 name/rows/cols/cwd/env，Win32 下多一个 useConptyDll）。 */
export interface NodePtySpawnOptions {
  readonly name?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly encoding?: string | null;
  readonly uid?: number;
  readonly gid?: number;
  readonly useConptyDll?: boolean;
  readonly handleFlowControl?: boolean;
}

/** 真 PTY 后端：VM Worker 的 `vm.spawn(..., {pty:true})` 实现见 {@link createNodePtyBackend}。 */
export interface NodePtyBackend {
  spawn(file: string, args: readonly string[], options: NodePtySpawnOptions): NodePtyTerminal;
  /** `node-pty.open()` 对应的 openpty；没有真 PTY 的后端也拿不到。 */
  open?(options: NodePtySpawnOptions): NodePtyTerminal;
}

/** `require("node-pty")` 拿到的模块面（与 node-pty `lib/index.js` 的导出一致）。 */
export interface NodePtyModule {
  /** node-pty 在非 Windows 下会在这里同步加载 pty.node；替身永远给 null。 */
  readonly native: null;
  spawn(file: string, args?: readonly string[], options?: NodePtySpawnOptions): NodePtyTerminal;
  /** @deprecated node-pty 的旧名，等价于 `spawn`。 */
  fork(file: string, args?: readonly string[], options?: NodePtySpawnOptions): NodePtyTerminal;
  /** @deprecated node-pty 的旧名，等价于 `spawn`。 */
  createTerminal(
    file: string,
    args?: readonly string[],
    options?: NodePtySpawnOptions,
  ): NodePtyTerminal;
  /** `UnixTerminal.open()`：没有真 PTY 时同样诚实失败。 */
  open(options?: NodePtySpawnOptions): NodePtyTerminal;
}

export interface NodePtyShimOptions {
  /** 真 PTY 后端；不传时 `spawn`/`open` 一律抛 `NodePtyUnavailableError`（默认、推荐）。 */
  readonly backend?: NodePtyBackend;
  /** 追加到失败信息尾部的诊断（例如底层加载错误），方便排查；不影响错误码。 */
  readonly diagnostic?: string;
}

/**
 * "PTY 不可用"的诚实错误：带机器可读的 code，消息里写清楚缺什么、下一步怎么办。
 *
 * 失败不能发生在**加载期**：`dsh-subprocess-local` 只在加载期包一层
 * "node-pty cannot be loaded"，而模块求值失败会污染 ModuleLoader 的缓存，重试退化成
 * `terminalCtor is not a constructor`。推迟到 `spawn()` 就只有一条错误路径。
 */
export class NodePtyUnavailableError extends Error {
  readonly code = NODE_PTY_UNAVAILABLE_CODE;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "NodePtyUnavailableError";
  }
}

/** 错误文案：缺什么 + 下一步，一条话说清楚（不暴露 loader 内部栈，不把 prebuild 路径当结论）。 */
const unavailableMessage = (detail: string, diagnostic: string | undefined): string =>
  `no PTY is available in this runtime: ${detail} (node-pty's pty.node is a native module and ` +
  `cannot be loaded in a Worker, and the host has no pseudo-terminal device). Use the bash tool ` +
  `to run commands instead; a real PTY needs the kwtty channel` +
  `${diagnostic === undefined ? "" : ` (diagnostic: ${diagnostic})`}.`;

/**
 * 创建 node-pty 替身。
 *
 * 不传 `backend` 时加载成功、`spawn` 诚实失败，首次与重试行为一致；传入时把 API 直接转给
 * 真 PTY（{@link createNodePtyBackend}，通道由 DSH Worker 注入）。
 */
export function createNodePtyShim(options: NodePtyShimOptions = {}): NodePtyModule {
  const backend = options.backend;
  const diagnostic = options.diagnostic;

  const unavailable = (detail: string): never => {
    throw new NodePtyUnavailableError(unavailableMessage(detail, diagnostic));
  };

  const spawn = (
    file: string,
    args: readonly string[] = [],
    spawnOptions: NodePtySpawnOptions = {},
  ): NodePtyTerminal => {
    if (backend === undefined) {
      // 注意：`file` 可能为空串（node-pty 缺省用 sh），错误信息里照实写。
      return unavailable(`cannot start terminal program ${JSON.stringify(file)}`);
    }
    return backend.spawn(file, [...args], spawnOptions);
  };

  return {
    native: null,
    spawn,
    fork: spawn,
    createTerminal: spawn,
    open: (openOptions: NodePtySpawnOptions = {}): NodePtyTerminal => {
      if (backend?.open === undefined)
        return unavailable("cannot create pseudo-terminal (openpty)");
      return backend.open(openOptions);
    },
  };
}

// 真 PTY 后端：node-pty.spawn → 注入的 send/open → VM Worker 的 PTY 表 → unkernel kwtty。
// `open` 必须**同步**返回真实 pid：node-pty 的 `spawn()` 是同步 API，DSH 返回后立刻读
// `terminal.pid` 去查进程组、对负 pgid 发信号。异步 `opened` 帧赶不上，只能伪造 pid，
// 那会让 /proc 与 process.kill 全部失真。浏览器里的实现是发帧 + 4 KiB SAB + Atomics.wait，
// VM 线程不阻塞。

/** 打开终端时的请求（node-pty 的 spawn 参数 → VM 的 `vm.spawn(...,{pty:true})`）。 */
export interface NodePtyOpenRequest {
  readonly cols: number;
  readonly rows: number;
  /** 可执行文件；空串 = guest 的默认登录 shell。 */
  readonly shell: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** guest 用户（node-pty 的 `uid`）；缺省 = 发行版默认用户。 */
  readonly user?: string | number;
}

/** 本后端 → VM 的帧（宿主把它翻译成协议帧）。 */
export type NodePtyOutboundFrame =
  | { readonly type: "data"; readonly id: number; readonly chunk: Uint8Array }
  | { readonly type: "resize"; readonly id: number; readonly cols: number; readonly rows: number }
  | { readonly type: "signal"; readonly id: number; readonly signal: string | null }
  | { readonly type: "close"; readonly id: number };

/** VM → 本后端的帧（宿主在直连端口上收到 pty 回复后调用 `dispatch`）。 */
export type NodePtyInboundFrame =
  | { readonly type: "data"; readonly id: number; readonly chunk: Uint8Array }
  | {
      readonly type: "exit";
      readonly id: number;
      readonly code: number | null;
      readonly signal: number | null;
    }
  | {
      readonly type: "open-fail";
      readonly id: number;
      readonly message: string;
      readonly code?: string;
    };

export interface NodePtyBackendOptions {
  /** 发一帧给 VM（data/resize/signal/close）。通道没接上时抛错，错误会一路上报到 DSH。 */
  readonly send: (frame: NodePtyOutboundFrame) => void;
  /** 同步打开：发 open 帧并等真实 pid。缺省时 `spawn()` 明确报"后端没有同步打开通道"。 */
  readonly open?: (id: number, request: NodePtyOpenRequest) => number;
  /** 同时存活的终端上限（与 VM 侧一致；默认 8）。超限时诚实报错，不是排队。 */
  readonly maxTerminals?: number;
  /** `pause()` 期间本地最多缓冲多少字节输出（默认 1 MiB；超了丢最旧的并记日志）。 */
  readonly maxBufferedBytes?: number;
  /** 诊断日志出口（可选）。 */
  readonly onLog?: (message: string) => void;
}

export interface NodePtyBackendRuntime extends NodePtyBackend {
  /** 直连端口上收到的 pty 回复 → 对应终端。 */
  dispatch(frame: NodePtyInboundFrame): void;
  /** 当前存活的终端数（诊断）。 */
  readonly terminalCount: number;
  /** 挂断全部终端（命令端口被替换 / VM 停止时调用）。 */
  dispose(reason?: string): void;
}

/** node-pty 的 pause() 在本地能缓冲的输出上限：终端输出不做无限队列（AGENTS §8）。 */
const DEFAULT_MAX_BUFFERED_BYTES = 1 << 20;
/** node-pty 的 `kill()` 不带参数时发 SIGHUP。 */
const DEFAULT_KILL_SIGNAL = "SIGHUP";

const utf8 = new TextEncoder();

/**
 * 建一个"真 PTY"的 node-pty 后端：`spawn` 同步拿 pid，之后的 data/resize/signal/close
 * 走注入的 `send`，VM 的 data/exit 由宿主交给 `dispatch`。
 */
export function createNodePtyBackend(options: NodePtyBackendOptions): NodePtyBackendRuntime {
  const maxTerminals = options.maxTerminals ?? 8;
  const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const log = options.onLog;
  let nextId = 1;
  const terminals = new Map<number, RemoteTerminal>();

  /** 一条远端 PTY 的 node-pty 形状。 */
  class RemoteTerminal implements NodePtyTerminal {
    readonly id: number;
    readonly pid: number;
    cols: number;
    rows: number;
    private readonly dataListeners = new Set<(data: string) => void>();
    private readonly exitListeners = new Set<(event: NodePtyExitEvent) => void>();
    private readonly decoder = new TextDecoder();
    /** `pause()` 之后暂存的未解码字节块（保持到达顺序）。 */
    private paused = false;
    private buffered: Uint8Array[] = [];
    private bufferedBytes = 0;
    private droppedBytes = 0;
    private exited = false;
    private disposed = false;

    constructor(id: number, pid: number, cols: number, rows: number) {
      this.id = id;
      this.pid = pid;
      this.cols = cols;
      this.rows = rows;
    }

    onData(listener: (data: string) => void): NodePtyDisposable {
      this.dataListeners.add(listener);
      return { dispose: () => void this.dataListeners.delete(listener) };
    }

    onExit(listener: (event: NodePtyExitEvent) => void): NodePtyDisposable {
      this.exitListeners.add(listener);
      return { dispose: () => void this.exitListeners.delete(listener) };
    }

    write(data: string): void {
      if (this.exited || this.disposed) throw new Error(`terminal ${String(this.id)} has exited`);
      if (data.length === 0) return;
      options.send({ type: "data", id: this.id, chunk: utf8.encode(data) });
    }

    resize(cols: number, rows: number): void {
      if (cols <= 0 || rows <= 0)
        throw new RangeError(`invalid terminal size ${String(cols)}x${String(rows)}`);
      this.cols = cols;
      this.rows = rows;
      if (this.exited || this.disposed) return; // node-pty 在退出后 resize 是 no-op
      options.send({ type: "resize", id: this.id, cols, rows });
    }

    kill(signal?: string): void {
      if (this.exited || this.disposed) return;
      options.send({ type: "signal", id: this.id, signal: signal ?? DEFAULT_KILL_SIGNAL });
    }

    pause(): void {
      this.paused = true;
    }

    resume(): void {
      if (!this.paused) return;
      this.paused = false;
      const pending = this.buffered;
      this.buffered = [];
      const bytes = this.bufferedBytes;
      this.bufferedBytes = 0;
      for (const chunk of pending) this.deliver(chunk);
      if (this.droppedBytes > 0) {
        log?.(
          `[pty] terminal ${String(this.id)} output exceeded the ${String(bytes)} B pause buffer; dropped ${String(this.droppedBytes)} B rather than fabricating output`,
        );
        this.droppedBytes = 0;
      }
    }

    destroy(): void {
      if (this.disposed) return;
      this.disposed = true;
      try {
        options.send({ type: "close", id: this.id });
      } catch {
        // 通道已经没了（页面卸载/VM 停止）：本地清理照做。
      }
      this.cleanup();
      terminals.delete(this.id);
    }

    /** VM 送来一段输出：暂停时按上限缓冲，否则立刻解码给监听者。 */
    emitData(chunk: Uint8Array): void {
      if (this.exited || this.disposed) return;
      if (!this.paused) {
        this.deliver(chunk);
        return;
      }
      this.buffered.push(chunk);
      this.bufferedBytes += chunk.byteLength;
      // 有界缓冲：超上限丢最旧的一块。终端输出丢了比无限吃内存好，但必须记日志。
      while (this.bufferedBytes > maxBufferedBytes && this.buffered.length > 1) {
        const dropped = this.buffered.shift() as Uint8Array;
        this.bufferedBytes -= dropped.byteLength;
        this.droppedBytes += dropped.byteLength;
      }
    }

    /** VM 送来 exit：先把已解码的尾巴交给监听者，再通知退出。 */
    emitExit(code: number | null, signal: number | null): void {
      if (this.exited || this.disposed) {
        this.cleanup();
        return;
      }
      // 暂停期间还压着的输出：退出意味着不会再有 resume()，直接按顺序交出去。
      if (this.paused) this.resume();
      const tail = this.decoder.decode();
      if (tail.length > 0) this.emitText(tail);
      this.exited = true;
      const event: NodePtyExitEvent =
        signal === null || signal === 0 ? { exitCode: code ?? 0 } : { exitCode: code ?? 0, signal };
      for (const listener of [...this.exitListeners]) {
        try {
          listener(event);
        } catch (error) {
          log?.(
            `[pty] onExit listener threw for terminal ${String(this.id)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      this.cleanup();
      terminals.delete(this.id);
    }

    private deliver(chunk: Uint8Array): void {
      const text = this.decoder.decode(chunk, { stream: true });
      if (text.length > 0) this.emitText(text);
    }

    private emitText(text: string): void {
      for (const listener of [...this.dataListeners]) {
        try {
          listener(text);
        } catch (error) {
          // 一个监听者抛错不能把后续输出/退出事件带偏。
          log?.(
            `[pty] onData listener threw for terminal ${String(this.id)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    private cleanup(): void {
      this.dataListeners.clear();
      this.exitListeners.clear();
      this.buffered = [];
      this.bufferedBytes = 0;
      this.paused = false;
    }
  }

  const toRequest = (
    file: string,
    args: readonly string[],
    spawnOptions: NodePtySpawnOptions,
  ): NodePtyOpenRequest => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(spawnOptions.env ?? {})) {
      if (typeof value === "string") env[key] = value;
    }
    return {
      cols: spawnOptions.cols !== undefined && spawnOptions.cols > 0 ? spawnOptions.cols : 80,
      rows: spawnOptions.rows !== undefined && spawnOptions.rows > 0 ? spawnOptions.rows : 24,
      shell: file,
      args: [...args],
      env,
      cwd: spawnOptions.cwd ?? "/",
      ...(spawnOptions.uid === undefined ? {} : { user: spawnOptions.uid }),
    };
  };

  const backend: NodePtyBackendRuntime = {
    spawn(
      file: string,
      args: readonly string[],
      spawnOptions: NodePtySpawnOptions = {},
    ): NodePtyTerminal {
      if (options.open === undefined) {
        throw new NodePtyUnavailableError(
          "the real PTY backend has no synchronous open channel: node-pty's spawn() is a " +
            "synchronous API and must return the guest pid synchronously. In the browser DSH " +
            "Worker implements it with the pty-open SAB reply (see runtime/protocol.ts waitPtyOpenSync).",
        );
      }
      if (terminals.size >= maxTerminals) {
        throw Object.assign(
          new Error(
            `terminal limit reached (${String(maxTerminals)}, EAGAIN); close an unused terminal and retry`,
          ),
          { code: "EAGAIN" },
        );
      }
      const id = nextId++;
      const request = toRequest(file, args, spawnOptions);
      // 同步等真实 pid：失败（guest 没有该 shell / 通道断了 / 超时）直接抛出真原因。
      const pid = options.open(id, request);
      const terminal = new RemoteTerminal(id, pid, request.cols, request.rows);
      terminals.set(id, terminal);
      return terminal;
    },
    dispatch(frame: NodePtyInboundFrame): void {
      const terminal = terminals.get(frame.id);
      if (terminal === undefined) {
        // 已结束/已关闭终端的迟到帧（或者同步打开已经失败的那次）：丢掉即可。
        if (frame.type === "open-fail")
          log?.(`[pty] open-fail for ${String(frame.id)}: ${frame.message}`);
        return;
      }
      switch (frame.type) {
        case "data":
          terminal.emitData(frame.chunk);
          return;
        case "exit":
          terminal.emitExit(frame.code, frame.signal);
          return;
        case "open-fail":
          // 同步 open 已经抛错，这里不会再有活终端；防御性处理。
          terminal.emitExit(null, null);
          return;
      }
    },
    get terminalCount(): number {
      return terminals.size;
    },
    dispose(reason?: string): void {
      for (const terminal of [...terminals.values()]) {
        try {
          terminal.destroy();
        } catch (error) {
          log?.(
            `[pty] failed to close terminal ${String(terminal.id)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      terminals.clear();
      if (reason !== undefined) log?.(`[pty] dropped all terminals (${reason})`);
    },
  };
  return backend;
}
