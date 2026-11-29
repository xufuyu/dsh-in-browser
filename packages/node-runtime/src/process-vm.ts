/**
 * `child_process` 的 VM 后端：`proc-spawn`/`proc-poll`/`proc-stdin`/`proc-kill`/`proc-run` 由
 * VM Worker 直接服务（见 `packages/runtime/src/guest-process.ts`）。spawn 用同步 lane 拿真 guest
 * pid，10 ms poll 把 stdout/stderr 交给 Node 的 PassThrough，execSync 走同步 `proc-run`；每次
 * poll 合并两条流，进程退出后取最后一块并停表。
 */
import type { CapabilitySyncTransport } from "./fs-capd.ts";
import type { ExecResult, ProcessHost, StreamingProcess } from "./process-capd.ts";
import { execQueryParams } from "./process-capd.ts";
import { bytesFromBase64 } from "./bytes.ts";

const POLL_INTERVAL_MS = 10;

const decodeBase64 = (value: string): Uint8Array => bytesFromBase64(value, false);

interface RawExecResult {
  readonly pid?: number | null;
  readonly code?: number | null;
  readonly signal?: string | number | null;
  readonly stdout?: string;
  readonly stderr?: string;
}

interface RawPollResult {
  readonly pid?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exited?: boolean;
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly error?: string | null;
}

const toExecResult = (raw: RawExecResult): ExecResult => ({
  code: typeof raw.code === "number" ? raw.code : raw.code === null ? -1 : Number(raw.code ?? -1),
  stdout: decodeBase64(raw.stdout ?? ""),
  stderr: decodeBase64(raw.stderr ?? ""),
});

/** 把 `StreamingProcess` 包成"有缓冲的 poll 句柄"。 */
class PolledProcess implements StreamingProcess {
  readonly pid: number;
  private readonly transport: CapabilitySyncTransport;
  private readonly dataListeners: ((stream: "stdout" | "stderr", chunk: Uint8Array) => void)[] = [];
  private readonly exitListeners: ((result: {
    code: number | null;
    signal: string | null;
    error?: string;
  }) => void)[] = [];
  private readonly pending: { stream: "stdout" | "stderr"; chunk: Uint8Array }[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private exited = false;
  private exitResult: { code: number | null; signal: string | null; error?: string } | undefined;
  private polling = false;
  private disposed = false;

  constructor(transport: CapabilitySyncTransport, pid: number) {
    this.transport = transport;
    this.pid = pid;
    this.schedule();
  }

  private schedule(): void {
    if (this.exited || this.disposed) return;
    this.timer = setTimeout(() => void this.poll(), POLL_INTERVAL_MS);
    // 进程存活期间它自己保活；poll 定时器不要额外算一个 ref 句柄（避免 kill 后泄漏）。
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  private emit(stream: "stdout" | "stderr", chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    if (this.dataListeners.length === 0) {
      this.pending.push({ stream, chunk });
      return;
    }
    for (const listener of this.dataListeners) listener(stream, chunk);
  }

  private finish(result: { code: number | null; signal: string | null; error?: string }): void {
    if (this.exited || this.disposed) return;
    this.exited = true;
    this.exitResult = result;
    for (const listener of this.exitListeners) listener(result);
  }

  private async poll(): Promise<void> {
    if (this.exited || this.disposed || this.polling) return;
    this.polling = true;
    try {
      const request = this.transport.request;
      if (typeof request !== "function")
        throw new Error("proc-poll requires the capability async channel");
      const response = await request("proc-poll", { id: this.pid });
      if (!response.ok) {
        this.finish({
          code: null,
          signal: null,
          error: `proc-poll status ${String(response.status)}`,
        });
        return;
      }
      const raw = (await response.json()) as RawPollResult;
      this.emit("stdout", decodeBase64(raw.stdout ?? ""));
      this.emit("stderr", decodeBase64(raw.stderr ?? ""));
      if (raw.error !== undefined && raw.error !== null) {
        this.finish({ code: null, signal: null, error: raw.error });
        return;
      }
      if (raw.exited === true) {
        this.finish({
          code:
            typeof raw.code === "number" ? raw.code : raw.code === null ? null : Number(raw.code),
          signal: raw.signal ?? null,
        });
        return;
      }
      this.schedule();
    } catch (error) {
      this.finish({
        code: null,
        signal: null,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.polling = false;
    }
  }

  onData(listener: (stream: "stdout" | "stderr", chunk: Uint8Array) => void): void {
    this.dataListeners.push(listener);
    for (const item of this.pending.splice(0)) listener(item.stream, item.chunk);
  }

  onExit(
    listener: (result: { code: number | null; signal: string | null; error?: string }) => void,
  ): void {
    this.exitListeners.push(listener);
    if (this.exitResult !== undefined) listener(this.exitResult);
  }

  async write(data: Uint8Array): Promise<void> {
    const request = this.transport.request;
    if (typeof request !== "function")
      throw new Error("proc-stdin requires the capability async channel");
    const response = await request("proc-stdin", { id: this.pid }, data);
    if (!response.ok) throw new Error(`proc-stdin status ${String(response.status)}`);
  }

  async endInput(): Promise<void> {
    const request = this.transport.request;
    if (typeof request !== "function") return;
    await request("proc-stdin-eof", { id: this.pid });
  }

  kill(signal = "SIGTERM"): void {
    if (this.exited) return;
    try {
      this.transport.sync("proc-kill", { id: this.pid, signal });
    } catch {
      // 进程可能刚好退出；poll 会给出真实结果。
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.exitListeners.length = 0;
    this.dataListeners.length = 0;
  }
}

/** 用子运行时的 capability 传输（同步 lane + 可选异步 fetch）创建 VM 进程宿主。 */
export function createVmProcessHost(transport: CapabilitySyncTransport): ProcessHost {
  return {
    runSync(spec) {
      const { value } = transport.sync(
        "proc-run",
        Object.fromEntries(execQueryParams(spec)),
        spec.input ?? new Uint8Array(0),
      );
      if (value === null || typeof value !== "object") {
        throw Object.assign(new Error("proc-run response is not JSON"), { code: "EIO" });
      }
      return toExecResult(value as RawExecResult);
    },
    async run(spec) {
      if (typeof transport.request !== "function") {
        throw Object.assign(
          new Error(
            "async exec requires the capability async channel; the current backend only has a sync lane",
          ),
          {
            code: "ENOTSUP",
          },
        );
      }
      const response = await transport.request(
        "proc-run",
        Object.fromEntries(execQueryParams(spec)),
        spec.input,
      );
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw Object.assign(
          new Error(`proc-run failed: status ${String(response.status)} ${detail.slice(0, 200)}`),
          {
            code: "EIO",
          },
        );
      }
      return toExecResult((await response.json()) as RawExecResult);
    },
    spawn(spec) {
      const { value } = transport.sync(
        "proc-spawn",
        Object.fromEntries(execQueryParams(spec)),
        new Uint8Array(0),
      );
      if (value === null || typeof value !== "object") {
        throw Object.assign(new Error("proc-spawn response is not JSON"), { code: "ESPAWN" });
      }
      const pid = (value as { pid?: unknown }).pid;
      if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
        throw Object.assign(new Error("proc-spawn did not return a real guest pid"), {
          code: "ESPAWN",
        });
      }
      const stream = new PolledProcess(transport, pid);
      if (spec.input !== undefined && spec.input.byteLength > 0) {
        void stream
          .write(spec.input)
          .then(() => stream.endInput())
          .catch(() => {});
      }
      return stream;
    },
  };
}
