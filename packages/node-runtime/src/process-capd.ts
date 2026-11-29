/**
 * `child_process` 的宿主契约与两个后端共用的 `exec` 参数编码。
 *
 * 真正的实现有两个：
 *  - `process-vm.ts`：命令在 guest 里执行（VM Worker 的 `proc-*` op），生产走这条；
 *  - 探针/上游用例的宿主，它们直接实现下面的 `ProcessHost`。
 */

export interface ExecSpec {
  readonly cmd: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly input?: Uint8Array;
  readonly timeoutMs?: number;
}

export interface ExecResult {
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

export interface ProcessHost {
  run(spec: ExecSpec): Promise<ExecResult>;
  runSync(spec: ExecSpec): ExecResult;
  /**
   * 流式 spawn（可选）：`child_process.spawn` 用它同步拿真 pid + 实时 stdout/stderr/stdin。
   * 用同步 capability lane（VM 侧 `proc-spawn` 内部 await unkernel 的 spawn 后写回 pid），
   * 这样 `child.pid` 在 spawn 返回时就是真实的 guest pid（kill/进程组才有意义）。
   */
  spawn?(spec: ExecSpec): StreamingProcess;
}

/** 一个正在运行的 guest 进程（宿主侧句柄）。 */
export interface StreamingProcess {
  readonly pid: number;
  /** 写 stdin；`endInput()` 发 EOF。 */
  write(data: Uint8Array): Promise<void>;
  endInput(): Promise<void>;
  /** 发信号（默认 SIGTERM）；真实 guest pid，不是伪造的。 */
  kill(signal?: string): void;
  /** 收到的 stdout/stderr（可能在注册监听前就有数据：实现要缓冲）。 */
  onData(listener: (stream: "stdout" | "stderr", chunk: Uint8Array) => void): void;
  onExit(
    listener: (result: { code: number | null; signal: string | null; error?: string }) => void,
  ): void;
}

/**
 * guest 进程 op 的查询参数（`proc-run`/`proc-spawn`/`exec` 共用同一份 wire 形态）。
 *
 * `args`/`env` 用 `\0` 连接，`timeoutMs` 只在正数时出现 —— 这是 capd 与 VM Worker 的
 * 既有契约，参数名不能改。
 */
export const execQueryParams = (spec: ExecSpec): URLSearchParams => {
  const params = new URLSearchParams();
  params.set("cmd", spec.cmd);
  if (spec.args !== undefined && spec.args.length > 0) params.set("args", spec.args.join("\0"));
  if (spec.cwd !== undefined) params.set("cwd", spec.cwd);
  if (spec.env !== undefined) {
    const pairs = Object.entries(spec.env)
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
      .map(([key, value]) => `${key}=${value}`);
    if (pairs.length > 0) params.set("env", pairs.join("\0"));
  }
  if (spec.timeoutMs !== undefined && spec.timeoutMs > 0)
    params.set("timeoutMs", String(spec.timeoutMs));
  return params;
};
