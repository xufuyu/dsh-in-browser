/**
 * 浏览器里的 `node:child_process`：`spawn` 走 VM 的流式进程通道（真 guest pid、实时
 * stdout/stderr、真 stdin/kill）；`exec/execFile` 在它之上收集输出；`execSync` 走同步 `proc-run`。
 */
import type { ExecResult, ExecSpec, ProcessHost, StreamingProcess } from "./process-capd.ts";
import type { ActivityTracker } from "./activity.ts";
import { concatBytes, utf8Decode, utf8Encode } from "./bytes.ts";

export interface ProcessShimOptions {
  readonly require: (id: string) => unknown;
  readonly host: ProcessHost;
  /** 活动句柄计数：未结束的子进程保持事件循环存活（Node 语义）。 */
  readonly activity?: ActivityTracker;
}

interface SpawnOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly shell?: boolean | string;
  readonly timeout?: number;
  readonly input?: string | Uint8Array;
  readonly encoding?: string | null;
  /** `inherit` / `pipe` / `ignore`，或三元素数组（Node 的 `child_process` 语义）。 */
  readonly stdio?: string | readonly (string | null | undefined)[];
}

const toBytes = (value: string | Uint8Array | undefined): Uint8Array => {
  if (value === undefined) return new Uint8Array(0);
  return typeof value === "string" ? utf8Encode(value) : value;
};

const toText = (bytes: Uint8Array): string => utf8Decode(bytes);

/** Node 的输出约定：`encoding` 是字符串（非 "buffer"）时返回字符串，否则返回 Buffer。 */
const encodeOutput = (
  bytes: Uint8Array,
  encoding: string | null | undefined,
): Uint8Array | string =>
  typeof encoding === "string" && encoding !== "buffer" ? toText(bytes) : bytes;

/** 简单 shell 引用：够用即可，不追求完整 POSIX 规则。 */
const shellQuote = (value: string): string =>
  /^[A-Za-z0-9_./:=@%+-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

export function createProcessShim(options: ProcessShimOptions): { api: Record<string, unknown> } {
  const { EventEmitter } = options.require("node:events") as { EventEmitter: new () => any };
  const { PassThrough } = options.require("node:stream") as { PassThrough: new () => any };
  const host = options.host;
  const activity = options.activity;
  let nextPid = 1000;

  const combinedEnv = (
    env: Record<string, string | undefined> | undefined,
  ): Record<string, string> => {
    const processEnv =
      (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const merged: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...processEnv, ...env })) {
      if (value !== undefined) merged[key] = value;
    }
    return merged;
  };

  const buildSpec = (
    command: string,
    args: readonly string[],
    options_: SpawnOptions,
  ): ExecSpec => {
    let cmd = command;
    let finalArgs = [...args];
    if (options_.shell !== undefined && options_.shell !== false) {
      const shell = typeof options_.shell === "string" ? options_.shell : "/bin/sh";
      const script = [command, ...args.map(shellQuote)].join(" ");
      cmd = shell;
      finalArgs = ["-c", script];
    }
    return {
      cmd,
      args: finalArgs,
      ...(options_.cwd === undefined ? {} : { cwd: options_.cwd }),
      env: combinedEnv(options_.env),
      ...(options_.timeout === undefined ? {} : { timeoutMs: options_.timeout }),
      ...(options_.input === undefined ? {} : { input: toBytes(options_.input) }),
    };
  };

  interface StdioSink {
    write(chunk: Uint8Array): unknown;
  }

  /** `PassThrough` 是宿主 require 进来的构造器（值，不是类型），这里只列用到的面。 */
  interface ChildStdioStream {
    write(chunk: Uint8Array): unknown;
    end(chunk?: Uint8Array): unknown;
    on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
  }

  /**
   * 把一个 fd 的 stdio 选项翻译成"子进程流 + 额外落点"。
   *
   * Node 的 `child.stdio` 必须真的存在：execa 10 在 `subprocess.stdio === undefined` 时
   * 把它当成 EMFILE/ENFILE，`await once(child, 'error')` 等一个永远不会来的 error 事件。
   * 同时 `stdin: 'ignore'` 必须得到 `null`，否则 execa 会 `finished(child.stdin)` 等一个
   * 永远不结束的管道。
   */
  const stdioEntry = (
    stdio: SpawnOptions["stdio"],
    fd: 0 | 1 | 2,
  ): { stream: ChildStdioStream | null; sink: StdioSink | null; entry: unknown } => {
    const value: unknown =
      stdio === undefined || stdio === null
        ? "pipe"
        : typeof stdio === "string"
          ? stdio
          : Array.isArray(stdio)
            ? (stdio[fd] ?? "pipe")
            : "pipe";
    if (value === "pipe") {
      const stream = new PassThrough();
      return { stream, sink: null, entry: stream };
    }
    if (value === "inherit") {
      const parent = (
        globalThis as {
          process?: {
            stdout?: StdioSink;
            stderr?: StdioSink;
          };
        }
      ).process;
      const sink = fd === 1 ? (parent?.stdout ?? null) : (parent?.stderr ?? null);
      return { stream: null, sink, entry: null };
    }
    if (value === "ignore" || value === null || value === undefined) {
      return { stream: null, sink: null, entry: null };
    }
    if (typeof value === "object") {
      // execa 的 transform / 用户提供的目标流：数据写进去，但流归调用方所有，不替它 end。
      const candidate = value as { write?: unknown };
      const sink = typeof candidate.write === "function" ? (value as StdioSink) : null;
      return { stream: null, sink, entry: value };
    }
    // 未知的字符串模式（'ipc' 等）：按 pipe 暴露流，至少让调用方拿到数据而不是挂住。
    const stream = new PassThrough();
    return { stream, sink: null, entry: stream };
  };

  class ChildProcess extends EventEmitter {
    pid = nextPid++;
    readonly stdout: ChildStdioStream | null;
    readonly stderr: ChildStdioStream | null;
    readonly stdin: ChildStdioStream | null;
    /** Node 的 `child.stdio`（execa 依赖它判断 EMFILE；缺失会永久等待 error 事件）。 */
    readonly stdio: readonly unknown[];
    exitCode: number | null = null;
    signalCode: string | null = null;
    killed = false;
    readonly #spec: ExecSpec;
    readonly #stdoutSink: StdioSink | null;
    readonly #stderrSink: StdioSink | null;
    #stdinChunks: Uint8Array[] = [];
    #started = false;
    #activityRelease: (() => void) | null = null;
    #streaming: StreamingProcess | null = null;
    #settled = false;

    constructor(spec: ExecSpec, stdio: SpawnOptions["stdio"]) {
      super();
      this.#spec = spec;
      const input = stdioEntry(stdio, 0);
      const output = stdioEntry(stdio, 1);
      const error = stdioEntry(stdio, 2);
      this.stdin = input.stream;
      this.stdout = output.stream;
      this.stderr = error.stream;
      this.#stdoutSink = output.sink;
      this.#stderrSink = error.sink;
      this.stdio = [input.entry, output.entry, error.entry];
      if (this.stdin !== null) {
        this.stdin.on("data", (chunk: Uint8Array) => {
          if (this.#streaming !== null) void this.#streaming.write(chunk).catch(() => {});
          else this.#stdinChunks.push(chunk);
        });
      }
    }

    /** 子进程数据落点：pipe 流、inherit 的父进程 stdout/stderr，或调用方给的流。 */
    #emitData(kind: "stdout" | "stderr", chunk: Uint8Array): void {
      if (kind === "stdout") {
        this.stdout?.write(chunk);
        this.#stdoutSink?.write(chunk);
      } else {
        this.stderr?.write(chunk);
        this.#stderrSink?.write(chunk);
      }
    }

    start(): void {
      if (this.#started) return;
      this.#started = true;
      // 子进程没结束时保持事件循环（Node 语义）；finish/错误都要释放。
      this.#activityRelease = activity?.ref("child_process") ?? null;
      const collected =
        this.#stdinChunks.length === 0 ? new Uint8Array(0) : concat(this.#stdinChunks);
      const spec: ExecSpec =
        collected.length > 0 && (this.#spec.input === undefined || this.#spec.input.length === 0)
          ? { ...this.#spec, input: collected }
          : this.#spec;
      this.#stdinChunks = [];
      // 优先走 VM 的流式进程通道（真 pid、真 kill、实时 stdout/stderr）；`spawn()` 在
      // 同步 lane 上拿 pid，所以这里返回时 `child.pid` 已经是 guest pid。
      if (host.spawn !== undefined) {
        try {
          const stream = host.spawn(spec);
          this.#streaming = stream;
          this.pid = stream.pid;
          stream.onData((kind, chunk) => {
            this.#emitData(kind, chunk);
          });
          stream.onExit((result) => this.#finishStream(result));
          if (spec.input !== undefined && spec.input.byteLength > 0) {
            void stream
              .write(spec.input)
              .then(() => stream.endInput())
              .catch(() => {});
          }
          queueMicrotask(() => this.emit("spawn"));
          return;
        } catch (error) {
          queueMicrotask(() => {
            const failure = error instanceof Error ? error : new Error(String(error));
            this.emit("error", failure);
            this.#finish({ code: 1, stdout: new Uint8Array(0), stderr: new Uint8Array(0) });
          });
          return;
        }
      }
      queueMicrotask(() => this.emit("spawn"));
      void host
        .run(spec)
        .then((result) => this.#finish(result))
        .catch((error: unknown) => {
          this.emit("error", error instanceof Error ? error : new Error(String(error)));
          this.#finish({ code: 1, stdout: new Uint8Array(0), stderr: new Uint8Array(0) });
        });
    }

    #finishStream(result: { code: number | null; signal: string | null; error?: string }): void {
      if (this.#settled) return;
      this.#settled = true;
      this.#activityRelease?.();
      this.#activityRelease = null;
      this.exitCode = result.code;
      this.signalCode = result.signal;
      if (result.error !== undefined) {
        this.emit("error", Object.assign(new Error(result.error), { code: "ECHILD" }));
      }
      this.stdout?.end();
      this.stderr?.end();
      this.emit("exit", result.code, result.signal);
      this.emit("close", result.code, result.signal);
    }

    #finish(result: ExecResult): void {
      if (this.#settled) return;
      this.#settled = true;
      this.#activityRelease?.();
      this.#activityRelease = null;
      if (this.stdout !== null) this.stdout.end(result.stdout);
      else this.#stdoutSink?.write(result.stdout);
      if (this.stderr !== null) this.stderr.end(result.stderr);
      else this.#stderrSink?.write(result.stderr);
      this.exitCode = result.code;
      this.emit("exit", result.code, null);
      this.emit("close", result.code, null);
    }

    kill(signal = "SIGTERM"): boolean {
      if (this.#settled) return false;
      if (this.#streaming !== null) {
        this.#streaming.kill(signal);
        this.killed = true;
        return true;
      }
      // 缓冲实现杀不掉 guest 里的子进程；如实返回 false（不要假装成功）。
      this.killed = false;
      return false;
    }
  }

  const concat = (chunks: readonly Uint8Array[]): Uint8Array => concatBytes(chunks);

  const normalizeArgs = (
    args: unknown,
    options_: unknown,
  ): { args: string[]; options: SpawnOptions } => {
    if (Array.isArray(args))
      return { args: args.map(String), options: (options_ ?? {}) as SpawnOptions };
    if (args !== null && typeof args === "object")
      return { args: [], options: args as SpawnOptions };
    return { args: [], options: (options_ ?? {}) as SpawnOptions };
  };

  const spawn = (command: string, args?: unknown, options_?: unknown): ChildProcess => {
    const normalized = normalizeArgs(args, options_);
    const child = new ChildProcess(
      buildSpec(command, normalized.args, normalized.options),
      normalized.options.stdio,
    );
    child.start();
    return child;
  };

  const collect = (child: ChildProcess): { stdout: Uint8Array[]; stderr: Uint8Array[] } => {
    const buffers = { stdout: [] as Uint8Array[], stderr: [] as Uint8Array[] };
    child.stdout?.on("data", (chunk: Uint8Array) => buffers.stdout.push(chunk));
    child.stderr?.on("data", (chunk: Uint8Array) => buffers.stderr.push(chunk));
    return buffers;
  };

  const exec = (command: string, options_?: unknown, callback_?: unknown): ChildProcess => {
    const callback = (typeof options_ === "function" ? options_ : callback_) as
      ((error: Error | null, stdout: string, stderr: string) => void) | undefined;
    const options = (typeof options_ === "function" ? {} : (options_ ?? {})) as SpawnOptions;
    const child = spawn(command, [], { ...options, shell: options.shell ?? true });
    const buffers = collect(child);
    // callback 只能调用一次：错误路径已经回调过，后面的 close 不能再调（真 Node 同样如此）。
    let settled = false;
    const settle = (error: Error | null, code: number): void => {
      if (settled) return;
      settled = true;
      if (callback === undefined) return;
      const stdout = toText(concat(buffers.stdout));
      const stderr = toText(concat(buffers.stderr));
      if (error !== null) {
        // 保留原始 errno 码（真 Node 的 execFile 回调 error.code 是 "ENOENT" 等），
        // 只在没有 code 时补一个退出码；stdout/stderr 照 Node 的失败形状带上。
        const failure = Object.assign(error, { stdout, stderr });
        if (typeof (failure as { code?: unknown }).code !== "string") {
          Object.assign(failure, { code, status: code });
        }
        callback(failure, stdout, stderr);
        return;
      }
      callback(null, stdout, stderr);
    };
    child.on("close", (code: number) =>
      settle(
        code === 0
          ? null
          : new Error(`Command failed: ${command}\n${toText(concat(buffers.stderr))}`),
        code,
      ),
    );
    child.on("error", (error: Error) => settle(error, 1));
    return child;
  };

  const execFile = (
    file: string,
    args?: unknown,
    options_?: unknown,
    callback_?: unknown,
  ): ChildProcess => {
    const normalized = normalizeArgs(args, options_);
    const callback = (typeof options_ === "function" ? options_ : callback_) as
      | ((error: Error | null, stdout: Uint8Array | string, stderr: Uint8Array | string) => void)
      | undefined;
    const options = (typeof options_ === "function" ? {} : normalized.options) as SpawnOptions;
    const child = spawn(file, normalized.args, { ...options, shell: options.shell ?? false });
    const buffers = collect(child);
    /**
     * 真 Node 的 `execFile` 在 spawn 失败（ENOENT/EACCES…）时把错误交给 callback，
     * **不会**让 ChildProcess 的 `error` 事件没人接而抛成 uncaughtException。必须监听 `error`，
     * 否则一次 ENOENT 就能把整个进程带走（连带页面 502）。
     */
    let settled = false;
    const settle = (error: Error | null, code: number): void => {
      if (settled) return;
      settled = true;
      if (callback === undefined) return;
      const stdout = encodeOutput(concat(buffers.stdout), options.encoding);
      const stderr = encodeOutput(concat(buffers.stderr), options.encoding);
      if (error !== null) {
        // 同 exec：保留 ENOENT/EACCES 等原始字符串 code，别用退出码 1 覆盖。
        const failure = Object.assign(error, { stdout, stderr });
        if (typeof (failure as { code?: unknown }).code !== "string") {
          Object.assign(failure, { code, status: code });
        }
        callback(failure, stdout, stderr);
        return;
      }
      callback(null, stdout, stderr);
    };
    child.on("close", (code: number) =>
      settle(
        code === 0
          ? null
          : Object.assign(new Error(`Command failed: ${file}`), { code, status: code }),
        code,
      ),
    );
    // 错误必须交给 callback（或由调用方显式监听）；这里始终监听，避免 uncaught 'error'。
    child.on("error", (error: Error) => settle(error, 1));
    return child;
  };

  const runSyncOrThrow = (spec: ExecSpec): ExecResult => host.runSync(spec);

  const execSync = (command: string, options_?: SpawnOptions): Uint8Array | string => {
    const options = options_ ?? {};
    const result = runSyncOrThrow(
      buildSpec(command, [], { ...options, shell: options.shell ?? true }),
    );
    if (result.code !== 0) {
      throw Object.assign(new Error(`Command failed: ${command}\n${toText(result.stderr)}`), {
        status: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }
    return encodeOutput(result.stdout, options.encoding);
  };

  const execFileSync = (file: string, args?: unknown, options_?: unknown): Uint8Array | string => {
    const normalized = normalizeArgs(args, options_);
    const options = (typeof options_ === "function" ? {} : normalized.options) as SpawnOptions;
    const result = runSyncOrThrow(
      buildSpec(file, normalized.args, { ...options, shell: options.shell ?? false }),
    );
    if (result.code !== 0) {
      throw Object.assign(new Error(`Command failed: ${file}\n${toText(result.stderr)}`), {
        status: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }
    return encodeOutput(result.stdout, options.encoding);
  };

  const spawnSync = (
    command: string,
    args?: unknown,
    options_?: unknown,
  ): Record<string, unknown> => {
    const normalized = normalizeArgs(args, options_);
    const options = (typeof options_ === "function" ? {} : normalized.options) as SpawnOptions;
    // `stdio: "inherit"`：子进程的输出必须写到**父进程的** stdout/stderr，并且返回值里
    // 对应的流是 null（Node 语义：没有 pipe 就没有 Buffer）。
    // 不处理的话 `cross-spawn.sync("npm", …, { stdio: "inherit" })`（pnpm 的 pass-through）
    // 会"跑成功但一个字符都不输出"——插件安装的第一步 `pnpm view` 看不到任何结果。
    const stdioMode = (fd: 1 | 2): string => {
      const stdio = options.stdio;
      if (typeof stdio === "string") return stdio;
      if (Array.isArray(stdio)) {
        const item = stdio[fd];
        return typeof item === "string" ? item : "pipe";
      }
      return "pipe";
    };
    const stdoutMode = stdioMode(1);
    const stderrMode = stdioMode(2);
    const forward = (mode: string, fd: 1 | 2, bytes: Uint8Array): void => {
      if (mode !== "inherit" || bytes.byteLength === 0) return;
      // 宿主里全局 `process` 就是当前运行时的 process 假面（installGlobals 装上去的）；
      // 探针/单测里是 Node 自己的 process —— 两种都符合 `stdio: "inherit"` 的语义。
      const globalProcess = (
        globalThis as {
          process?: {
            stdout?: { write?: (chunk: Uint8Array) => unknown };
            stderr?: { write?: (chunk: Uint8Array) => unknown };
          };
        }
      ).process;
      const sink = fd === 1 ? globalProcess?.stdout : globalProcess?.stderr;
      sink?.write?.(bytes);
    };
    try {
      const result = runSyncOrThrow(buildSpec(command, normalized.args, options));
      forward(stdoutMode, 1, result.stdout);
      forward(stderrMode, 2, result.stderr);
      const inherited = (mode: string): boolean => mode === "inherit" || mode === "ignore";
      return {
        pid: nextPid++,
        status: result.code,
        signal: null,
        stdout: inherited(stdoutMode) ? null : result.stdout,
        stderr: inherited(stderrMode) ? null : result.stderr,
        output: [
          null,
          inherited(stdoutMode) ? null : result.stdout,
          inherited(stderrMode) ? null : result.stderr,
        ],
      };
    } catch (error) {
      return {
        pid: nextPid++,
        status: null,
        signal: null,
        stdout: null,
        stderr: null,
        output: [null, null, null],
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  };

  return {
    api: {
      ChildProcess,
      spawn,
      exec,
      execFile,
      execSync,
      execFileSync,
      spawnSync,
      fork: () => {
        throw Object.assign(new Error("child_process.fork is not available in this runtime"), {
          code: "ENOTSUP",
        });
      },
    },
  };
}
