/**
 * 页面 ↔ guest 的 HTTP/1.1 桥。
 *
 * 不用 unkernel 的 `vm.fetch()`：它内部 `new Request(input, init)` 的 request guard 会静默
 * 丢掉 cookie/host，而 DSH 的认证只走 cookie，于是永远 401。
 * 连接按端口池化（默认每端口最多 4 条、空闲 15 s 关闭），只有响应停在完整帧边界才归还。
 */

/** `reader.read()` 的结果；不依赖 DOM 的 `ReadableStreamReadResult`（image 程序没有 DOM lib）。 */
type ReadResult<T> = { done: false; value: T } | { done: true; value?: T | undefined };
/** 一条到 guest 端口的原始字节连接（capd 数据面 / AF_VSOCK 的 `GuestSocket` 形状子集）。 */
export interface GuestSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): void;
  /** 连接彻底结束（任一方关闭/复位）时 settle；池用它把"空闲期被对端关掉"的连接移除。 */
  readonly closed?: Promise<unknown>;
  /**
   * 池化连接：响应在完整帧边界读完后**交还池子**（不关闭 socket）。
   *
   * 缺席 = 一次性连接：bridge 在读完/出错时自己 `close()`（`packages/image` 的探针走这条）。
   */
  release?(): void;
  /** 池化连接：这次借用失败（超时/中止/帧不完整/对端关闭），整条销毁。 */
  discard?(): void;
  /** 这条连接是从池里复用的（不是新拉的）。只用于诊断与重试策略。 */
  readonly reused?: boolean;
}

/**
 * 借一条 guest 连接。
 *
 * @param options.fresh - 强制新建。给**调用方自己的重试**用：池里另一条空闲连接可能和刚坏掉
 *   的那条一样是死的，重试时不该再赌一次。`guestFetch` 本身不重试。
 */
export interface GuestConnectOptions {
  readonly fresh?: boolean;
}
export type GuestConnect = (port: number, options?: GuestConnectOptions) => Promise<GuestSocket>;

export interface GuestHttpRequest {
  method?: string;
  /** 路径 + 查询串，例如 `/?token=abc`。 */
  path: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
  /**
   * `Host` 头，也就是 DSH 眼里的 authority。
   *
   * **它决定 cookie 校验能否通过**：`dsh-auth-<sha256(authority)>` 的名字和值都绑在
   * authority 上（`requestAudience` 读的就是 Host）。默认 `127.0.0.1:<port>` —— 与
   * 我们签名时用的一致。
   */
  host?: string;
  /**
   * 从发出请求到收到响应头的上限，默认 30 s。
   *
   * 必须明显小于 SW 那条 120 s 兜底：卡住时要在这里报错，而不是等外面吐一句看不出原因的
   * 502。只覆盖"响应头"这一段，SSE 那种永不结束的正文不受影响。
   */
  timeoutMs?: number;
  /** 页面取消响应时用于同时关掉 guest 侧连接。 */
  signal?: AbortSignal;
}

const CRLF = "\r\n";
const HEAD_END = new Uint8Array([13, 10, 13, 10]);

/**
 * `guestFetch` 的分段耗时与连接池计数（**纯诊断**，不改变转发语义）。
 *
 * 一次能力往返能观察到三段：
 *   - `connect`：借连接（池命中 ≈ 0；新建时才是 `vm.vsock.connect()` + guest 里 capd 的 accept）；
 *   - `write`：把请求头/体写进连接（池化连接不半关写端）；
 *   - `head`：从写完到读到响应头 `\r\n\r\n`（含 guest 解析请求、走系统调用、写回响应）。
 *
 * `connectMs` 记"借到连接"的耗时，`freshMs` 只记真正新建连接的耗时，两者之差就是池化省下
 * 的部分。数组有上限（每个阶段最多 4096 个样本）。探针与调试代码读 `guestFetchSummary()`。
 */
export const guestFetchStats = {
  calls: 0,
  /** 真正新建的连接数。 */
  fresh: 0,
  /** 从池里复用的连接数。 */
  reused: 0,
  /** 干净归还池子的次数。 */
  released: 0,
  /** 一次性连接正常关闭的次数（非池化客户端）。 */
  closed: 0,
  /** 借用失败被销毁的次数（超时/中止/对端关闭/帧不完整）。 */
  discarded: 0,
  connectMs: [] as number[],
  freshMs: [] as number[],
  writeMs: [] as number[],
  headMs: [] as number[],
};
const GUEST_FETCH_STATS_CAP = 4096;
const recordPhase = (samples: number[], ms: number): void => {
  if (samples.length < GUEST_FETCH_STATS_CAP) samples.push(ms);
};

/** p 分位；探针与调试代码共用（样本为空时返回 "?"）。 */
export function guestFetchPercentile(samples: readonly number[], p: number): string {
  if (samples.length === 0) return "?";
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return (sorted[index] as number).toFixed(3);
}

/**
 * 一行摘要：VM 日志通道、e2e 与探针都读它。
 *
 * 各段顺序固定为 `calls=… fresh=… reused=… released=… closed=… discarded=… connect p50=…
 * write p50=… head p50=… ms`：外部脚本按它抓。`discarded` 是连接还在但字节已经不可信的丢弃次数
 * （桥不自动重试，重试由调用方决定）。
 */
export function guestFetchSummary(): string {
  const s = guestFetchStats;
  return (
    `calls=${String(s.calls)} fresh=${String(s.fresh)} ` +
    `reused=${String(s.reused)} released=${String(s.released)} ` +
    `closed=${String(s.closed)} discarded=${String(s.discarded)} ` +
    `connect p50=${guestFetchPercentile(s.connectMs, 50)} write p50=${guestFetchPercentile(s.writeMs, 50)} ` +
    `head p50=${guestFetchPercentile(s.headMs, 50)} ms`
  );
}

/**
 * dev 下每 200 次 guestFetch 打一行分段摘要（生产构建里这段会被
 * `import.meta.env.DEV === false` 静态去掉）。放在这里而不是 vm-worker.ts：
 * 这些计数器属于桥本身，探针（Node 里直接 import bridge.ts）也能安全跳过。
 *
 * VM Worker 另有一条 `[vm] [cap]` 日志（每 5 s 有变化才发），e2e 从页面日志稳定拿计数
 * —— Playwright 抓 Worker 的 console 不如抓页面 console 稳。
 */
const viteEnv = (import.meta as unknown as { env?: { DEV?: boolean } }).env;
if (viteEnv !== undefined && viteEnv.DEV === true) {
  let printedCalls = 0;
  setInterval(() => {
    if (guestFetchStats.calls < printedCalls + 200) return;
    printedCalls = guestFetchStats.calls;
    console.log(`[cap-bridge] guestFetch ${guestFetchSummary()}`);
  }, 500);
}

/** 在字节里找 `\r\n\r\n`。 */
function findHeadEnd(buf: Uint8Array): number {
  outer: for (let i = 0; i + 3 < buf.length; i++) {
    for (let k = 0; k < 4; k++) if (buf[i + k] !== HEAD_END[k]) continue outer;
    return i;
  }
  return -1;
}

/** 总是返回一块独立的 ArrayBuffer，避免 TS7 里 `Uint8Array<ArrayBufferLike>` 与 `Uint8Array<ArrayBuffer>` 的纠缠。 */
function concat(
  a: Uint8Array<ArrayBufferLike>,
  b: Uint8Array<ArrayBufferLike>,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** 解析状态行与头。 */
function parseHead(head: string): {
  status: number;
  statusText: string;
  headers: Record<string, string>;
} {
  const lines = head.split(CRLF);
  const statusLine = lines[0] ?? "";
  const m = /^HTTP\/1\.[01] (\d{3})\s*(.*)$/.exec(statusLine);
  const status = m?.[1] !== undefined ? Number(m[1]) : 0;
  const statusText = m?.[2] ?? "";
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    // set-cookie 会重复，用逗号拼起来对我们够用（客户端只需要把它带回去）
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
  }
  return { status, statusText, headers };
}

/** 一条 `guestFetch` 结果里"浏览器会过滤掉"的原始响应头（目前只用于 `set-cookie`）。 */
const RAW_HEADERS = Symbol("dshweb.rawResponseHeaders");

/**
 * 取 `guestFetch` 响应在线上**真实的**头。
 *
 * 浏览器 Worker 里 `new Response(..., { headers })` 会按 Fetch 规范丢掉禁止的响应头，
 * 最典型的是 `Set-Cookie`；而 DSH 的 launch-token 交换正是"303 + Set-Cookie"，只读
 * `response.headers` 会拿到没有 cookie 的 303，预览页永远 401。所以原始头另存一份。
 */
export function rawResponseHeaders(
  response: Response,
): Readonly<Record<string, string>> | undefined {
  return (response as unknown as { [RAW_HEADERS]?: Readonly<Record<string, string>> })[RAW_HEADERS];
}

/** 把原始响应头挂到 Response 上（不可枚举，不改变 Response 的可见行为）。 */
function withRawHeaders<T extends Response>(
  response: T,
  headers: Readonly<Record<string, string>>,
): T {
  try {
    Object.defineProperty(response, RAW_HEADERS, {
      value: headers,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // 对象不可扩展：调用方回退到 response.headers（会缺 set-cookie，如实降级）。
  }
  return response;
}

/** 幂等方法：调用方重试不会产生副作用（POST 在"请求已完整写出"后不该被重试）。 */
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE"]);
/** 这个方法是否幂等（导出给单测锁"要不要建议调用方重试"的判定）。 */
export function isIdempotentMethod(method: string): boolean {
  return IDEMPOTENT_METHODS.has(method.trim().toUpperCase());
}

/**
 * 这一趟"一个字节都没收到"（或连接在读到响应前就断了）：调用方可以整条重来。
 *
 * `retryable` 由 `attempt` 按"方法是否幂等 + 请求有没有完整写出去"判定：建连/写失败时
 * 请求根本没到 guest，任何方法重试都安全；请求已完整写出后再重试 POST 可能重复执行
 * （写文件、rename…），所以只有幂等方法才建议重试。桥自己**不重试**，它只把这个判断
 * 写进错误信息里，替调用方省掉一次推理。
 */
class EmptyExchange extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = true) {
    super(message);
    this.retryable = retryable;
  }
}

function abortedError(): Error {
  const error = new Error("request aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortedError();
}

/** 让一条可能永不结束的读取也能被 `http-cancel` 立即打断。 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(abortedError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortedError());
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * 一次有期限的读。
 *
 * `reader.read()` 本身不超时 —— 连接既不给数据也不关闭时它会永远挂着。这里和计时器
 * 赛跑，超时就抛；调用方负责销毁/归还连接（关掉之后那个还挂着的 read 会自己结束）。
 */
async function readWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  deadline: number,
  what: string,
  signal?: AbortSignal,
): Promise<ReadResult<Uint8Array>> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new EmptyExchange(`${what}: timed out with zero bytes received`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new EmptyExchange(`${what}: timed out with zero bytes received`)),
      remaining,
    );
  });
  try {
    return await raceAbort(Promise.race([reader.read(), timeout]), signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 用一条原始 HTTP/1.1 请求访问 guest 里的某个端口，返回可流式读取的 `Response`。
 *
 * 连接由 `connect` 借出：响应在完整帧边界读完后归还池子（池化连接）或关闭（一次性）。
 * `Response.body` 被取消/出错时销毁连接，不归还。
 */
export async function guestFetch(
  connect: GuestConnect,
  port: number,
  req: GuestHttpRequest,
): Promise<Response> {
  guestFetchStats.calls += 1;
  const what = `${req.method ?? "GET"} ${req.path}`;
  try {
    return await attempt(connect, port, req);
  } catch (error) {
    if (!(error instanceof EmptyExchange)) throw error;
    const detail = error.retryable
      ? "the request did not reach the guest; it can be retried on a fresh connection"
      : "the request was fully written, so a retry could repeat it";
    throw new Error(`guestFetch: ${what}: ${error.message} (${detail})`);
  }
}

/** 一次完整的"借到连接 → 发请求 → 读到响应头"。可能是空趟（抛 `EmptyExchange`）。 */
async function attempt(
  connect: GuestConnect,
  port: number,
  req: GuestHttpRequest,
): Promise<Response> {
  const method = req.method ?? "GET";
  const timeoutMs = req.timeoutMs ?? 30_000;
  const what = `${method} ${req.path}`;
  const signal = req.signal;
  const expectsEventStream = /text\/event-stream/iu.test(req.headers?.accept ?? "");
  throwIfAborted(signal);

  let sock: GuestSocket;
  const connectStarted = performance.now();
  try {
    sock = await connect(port);
  } catch (error) {
    // 建连失败：请求一个字节都没发出去，任何方法重试都安全。
    throw new EmptyExchange(
      `${what}: cannot connect to guest port ${String(port)} (${(error as Error).message})`,
    );
  }
  const connectMs = performance.now() - connectStarted;
  recordPhase(guestFetchStats.connectMs, connectMs);
  if (sock.reused === true) {
    guestFetchStats.reused += 1;
  } else {
    guestFetchStats.fresh += 1;
    recordPhase(guestFetchStats.freshMs, connectMs);
  }
  /** 池化连接（有归还入口）；一次性连接（探针）读完就 close。 */
  const pooled = sock.release !== undefined;
  const writer = sock.writable.getWriter();
  const reader = sock.readable.getReader();

  let finished = false;
  let removeAbort = (): void => {};
  /**
   * 结束这次借用。
   * @param reusable - true = 响应停在干净的帧边界上、连接可以给下一条请求；只有池化连接
   *   才真的归还，一次性连接在这里 close。false = 销毁/丢弃，永不归还。
   */
  const finish = (reusable: boolean): void => {
    if (finished) return;
    finished = true;
    removeAbort();
    try {
      writer.releaseLock();
    } catch {}
    try {
      reader.releaseLock();
    } catch {}
    if (reusable) {
      if (pooled) {
        guestFetchStats.released += 1;
        try {
          sock.release?.();
        } catch {}
      } else {
        guestFetchStats.closed += 1;
        try {
          sock.close();
        } catch {}
      }
      return;
    }
    guestFetchStats.discarded += 1;
    try {
      if (sock.discard !== undefined) sock.discard();
      else sock.close();
    } catch {}
  };
  if (signal !== undefined) {
    const onAbort = (): void => finish(false);
    signal.addEventListener("abort", onAbort, { once: true });
    removeAbort = (): void => signal.removeEventListener("abort", onAbort);
  }
  // connect() 等待期间可能已经被取消；此时连接刚借到，仍然要立刻销毁。
  if (signal?.aborted === true) {
    finish(false);
    throw abortedError();
  }

  const head = [
    `${method} ${req.path} HTTP/1.1`,
    `Host: ${req.host ?? `127.0.0.1:${port}`}`,
    ...Object.entries(req.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
    ...(req.body !== undefined && req.body.length > 0
      ? [`Content-Length: ${req.body.length}`]
      : []),
    "",
    "",
  ].join(CRLF);

  try {
    const writeStarted = performance.now();
    await writer.write(new TextEncoder().encode(head));
    if (req.body !== undefined && req.body.length > 0) await writer.write(req.body);
    // 池化连接**不能**半关写端：capd 的 `read_request` 把请求侧 FIN 读成 EOF，于是它
    // 写完这一条响应就退出循环，连接再也复用不了。请求边界由头里的 Content-Length 表达。
    // 一次性连接可以半关让对端在响应后收尾，但 SSE 例外：DSH 把请求侧 FIN 当整条连接
    // 关闭，事件流只发首帧就断。
    if (!pooled && !expectsEventStream) await writer.close();
    recordPhase(guestFetchStats.writeMs, performance.now() - writeStarted);
  } catch {
    // 写失败 = 请求没完整发出去（capd 读到半个请求会直接丢弃），任何方法重试都安全。
    finish(false);
    throw new EmptyExchange(`${what}: request was not written (connection closed early)`);
  }

  /** 读响应头阶段请求一定已完整写出：空趟只有幂等方法才值得重试（POST 可能已执行）。 */
  const emptyRetryable = (): boolean => isIdempotentMethod(method);

  // 读到响应头为止
  const headStarted = performance.now();
  let buf: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  const deadline = Date.now() + timeoutMs;
  let headEnd = -1;
  while (headEnd < 0) {
    let chunk: ReadResult<Uint8Array>;
    try {
      chunk = await readWithin(reader, deadline, what, signal);
    } catch (error) {
      finish(false);
      if (error instanceof EmptyExchange && buf.length > 0) {
        // 已经收到半个头再超时就不是"空趟"了，是真的坏了
        throw new Error(
          `${what}: timed out before the response head completed (${String(buf.length)} B received)`,
        );
      }
      if (error instanceof EmptyExchange) throw new EmptyExchange(error.message, emptyRetryable());
      throw error;
    }
    if (chunk.done) {
      finish(false);
      if (buf.length === 0)
        throw new EmptyExchange(
          `${what}: connection closed before the response head (0 B)`,
          emptyRetryable(),
        );
      throw new Error(
        `${what}: connection closed before the response head (${String(buf.length)} B received)`,
      );
    }
    if (chunk.value !== undefined && chunk.value.length > 0) buf = concat(buf, chunk.value);
    headEnd = findHeadEnd(buf);
  }
  recordPhase(guestFetchStats.headMs, performance.now() - headStarted);

  const headText = new TextDecoder().decode(buf.subarray(0, headEnd));
  const { status, statusText, headers } = parseHead(headText);
  if (status === 0) {
    finish(false);
    throw new Error(
      `guestFetch: response is not HTTP/1.x: ${JSON.stringify(headText.slice(0, 80))}`,
    );
  }

  const rest = buf.subarray(headEnd + 4);
  /**
   * 连接能不能复用：池化 + 不是事件流 + 对端没说 Connection: close。
   * 具体还要看响应有没有明确帧边界（下面的分支各自判断）。
   */
  const baseReusable = (): boolean =>
    pooled && !expectsEventStream && !/(^|,)\s*close\s*($|,)/iu.test(headers["connection"] ?? "");
  /**
   * 帧边界干净：池化连接还要满足"可复用"；一次性连接（探针）在帧边界上直接正常关闭。
   * false 表示只能销毁（超时/中止/截断/错位）。
   */
  const cleanBoundary = (): boolean => !pooled || baseReusable();

  // 无响应体：直接结束。HEAD 的 Content-Length 只描述"本会有多大"，后面没有字节。
  if (method === "HEAD" || status === 204 || status === 304) {
    finish(cleanBoundary());
    return withRawHeaders(new Response(null, { status, statusText, headers }), headers);
  }

  // 解过块之后不能再把 `transfer-encoding: chunked` 交给浏览器（它会试图再解一次）。
  const outHeaders = { ...headers };
  delete outHeaders["transfer-encoding"];
  delete outHeaders["content-length"];

  const chunked = /chunked/i.test(headers["transfer-encoding"] ?? "");
  const lengthText = headers["content-length"];
  const contentLength =
    !chunked && lengthText !== undefined && /^\d+$/u.test(lengthText) ? Number(lengthText) : null;

  // content-length：读到正好 N 字节就是帧边界，可以归还连接。
  if (contentLength !== null) {
    let remaining = contentLength;
    if (remaining === 0) {
      finish(cleanBoundary());
      return withRawHeaders(
        new Response(null, { status, statusText, headers: outHeaders }),
        headers,
      );
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        try {
          throwIfAborted(signal);
          let piece = rest;
          let overflow = false;
          if (piece.length > remaining) {
            overflow = true;
            piece = piece.subarray(0, remaining);
          }
          remaining -= piece.length;
          if (piece.length > 0) controller.enqueue(piece);
          if (remaining === 0) {
            controller.close();
            // 多出来的字节不属于这条响应（我们从不 pipeline）：流错位了，销毁连接。
            finish(cleanBoundary() && !overflow);
          }
        } catch (error) {
          finish(false);
          controller.error(error);
        }
      },
      async pull(controller) {
        try {
          throwIfAborted(signal);
          // 空 chunk 不能让 pull 空手返回（见 chunked 分支的注释），继续读到有数据为止。
          for (;;) {
            const { done, value } = await raceAbort(reader.read(), signal);
            if (done)
              throw new Error(
                `${what}: body ended before content-length (${String(remaining)} B short)`,
              );
            let piece: Uint8Array = value;
            let overflow = false;
            if (piece.length > remaining) {
              overflow = true;
              piece = piece.subarray(0, remaining);
            }
            remaining -= piece.length;
            if (piece.length > 0) controller.enqueue(piece);
            if (remaining === 0) {
              controller.close();
              finish(cleanBoundary() && !overflow);
              return;
            }
            if (piece.length > 0) return;
          }
        } catch (error) {
          finish(false);
          if (signal?.aborted === true) {
            try {
              controller.close();
            } catch {}
          } else {
            controller.error(error);
          }
        }
      },
      cancel() {
        finish(false);
      },
    });
    return withRawHeaders(new Response(body, { status, statusText, headers: outHeaders }), headers);
  }

  // chunked：增量解码到终止块，终止块即帧边界。
  if (chunked) {
    const decoded = new ChunkedDecoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        try {
          throwIfAborted(signal);
          if (rest.length > 0) {
            for (const part of decoded.push(rest)) controller.enqueue(part);
            if (decoded.finished) {
              controller.close();
              finish(cleanBoundary());
            }
          }
        } catch (error) {
          finish(false);
          controller.error(error);
        }
      },
      async pull(controller) {
        try {
          throwIfAborted(signal);
          // 只读到块长/CRLF 时解不出数据，**不能空手返回**：ReadableStream 在 pull 没
          // enqueue 的情况下不会再调度下一次 pull（读请求会永远挂着）。这里一直读到
          // "有数据可交 / 终止块 / 对端关闭" 为止。
          for (;;) {
            const { done, value } = await raceAbort(reader.read(), signal);
            if (done) {
              // 分块流没收到终止块就断了：那是截断，不是正常结束
              if (decoded.finished) {
                controller.close();
                finish(cleanBoundary());
                return;
              }
              if (signal?.aborted !== true)
                throw new Error(`${what}: chunked response ended before the terminating chunk`);
              controller.close();
              finish(false);
              return;
            }
            const parts = decoded.push(value);
            for (const part of parts) controller.enqueue(part);
            if (decoded.finished) {
              controller.close();
              finish(cleanBoundary());
              return;
            }
            if (parts.length > 0) return;
          }
        } catch (error) {
          finish(false);
          if (signal?.aborted === true) {
            try {
              controller.close();
            } catch {}
          } else {
            controller.error(error);
          }
        }
      },
      cancel() {
        finish(false);
      },
    });
    return withRawHeaders(new Response(body, { status, statusText, headers: outHeaders }), headers);
  }

  // 既无 content-length 也无 chunked：只能读到对端关闭为止。
  // 读完连接就没了（EOF 就是正文边界），池化连接只能销毁；一次性连接正常 close。
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      try {
        throwIfAborted(signal);
        if (rest.length > 0) controller.enqueue(rest);
      } catch (error) {
        finish(false);
        controller.error(error);
      }
    },
    async pull(controller) {
      try {
        throwIfAborted(signal);
        // 空 chunk 不能让 pull 空手返回（见 chunked 分支的注释）。
        for (;;) {
          const { done, value } = await raceAbort(reader.read(), signal);
          if (done) {
            finish(!pooled);
            controller.close();
            return;
          }
          if (value.length > 0) {
            controller.enqueue(value);
            return;
          }
        }
      } catch (error) {
        finish(false);
        if (signal?.aborted === true) {
          try {
            controller.close();
          } catch {}
        } else {
          controller.error(error);
        }
      }
    },
    cancel() {
      finish(false);
    },
  });
  return withRawHeaders(new Response(body, { status, statusText, headers: outHeaders }), headers);
}

/**
 * `Transfer-Encoding: chunked` 的增量解码。
 *
 * 必须"有多少先吐多少"：DSH 可以把一个 1 MB 文件发成单个分块，比 vsock 接收窗口大；
 * 攒够整块再交会与 guest 的发送窗口互相等待，响应头 200 到了正文却一个字节都不来。
 * 读多少交多少，顺便把 credit 还回去。
 */
class ChunkedDecoder {
  finished = false;
  /** 当前块里还剩多少数据没吐。 */
  private remaining = 0;
  /** 数据吐完了，等那个收尾的 CRLF。 */
  private needCrlf = false;
  private buf: Uint8Array<ArrayBuffer> = new Uint8Array(0);

  /** 吃一块原始字节，吐出其中已经可以交出去的数据。 */
  push(input: Uint8Array): Uint8Array[] {
    if (this.finished) return [];
    this.buf = concat(this.buf, input);
    const out: Uint8Array[] = [];
    for (;;) {
      if (this.needCrlf) {
        if (this.buf.length < 2) return out;
        if (this.buf[0] !== 13 || this.buf[1] !== 10)
          throw new Error("chunk data is not followed by CRLF");
        this.buf = this.buf.subarray(2);
        this.needCrlf = false;
        continue;
      }
      if (this.remaining === 0) {
        const lineEnd = findCrlf(this.buf, 0);
        if (lineEnd < 0) return out;
        const sizeText =
          new TextDecoder().decode(this.buf.subarray(0, lineEnd)).split(";")[0]?.trim() ?? "";
        const size = Number.parseInt(sizeText, 16);
        if (!Number.isFinite(size))
          throw new Error(
            `chunk size is not hexadecimal: ${JSON.stringify(sizeText.slice(0, 20))}`,
          );
        this.buf = this.buf.subarray(lineEnd + 2);
        if (size === 0) {
          this.finished = true;
          this.buf = new Uint8Array(0);
          return out;
        }
        this.remaining = size;
        continue;
      }
      if (this.buf.length === 0) return out;
      // 有多少先吐多少：这块可能还有几 MB 在路上，等它齐了就死锁
      const take = Math.min(this.remaining, this.buf.length);
      out.push(this.buf.subarray(0, take));
      this.buf = this.buf.subarray(take);
      this.remaining -= take;
      if (this.remaining === 0) this.needCrlf = true;
      if (this.buf.length === 0) return out;
    }
  }
}

/** 从 `from` 开始找 `\r\n`。 */
function findCrlf(bytes: Uint8Array, from: number): number {
  for (let i = from; i + 1 < bytes.length; i++)
    if (bytes[i] === 13 && bytes[i + 1] === 10) return i;
  return -1;
}

/** 池满时等一条空闲连接的上限（超过就报错，让调用方决定要不要自己重试）。 */
const DEFAULT_POOL_WAIT_MS = 5_000;

export interface GuestConnectionPoolOptions {
  /** 真正新建一条连接（通常是 `vm.vsock.connect()` 的包装）。 */
  readonly connect: GuestConnect;
  /** 每个端口最多同时存在几条连接（含借出与空闲）。默认 4。 */
  readonly maxPerPort?: number;
  /** 空闲多久后自动关闭。默认 15 s。 */
  readonly idleMs?: number;
  /** 池满时等空闲连接的上限。默认 5 s。 */
  readonly waitMs?: number;
}

export interface GuestConnectionPoolStats {
  /** 新建的底层连接数。 */
  created: number;
  /** 从空闲列表借出的次数。 */
  reused: number;
  /** 归还进池的次数。 */
  released: number;
  /** 借出后被销毁的次数（超时/中止/对端关闭/帧不完整）。 */
  discarded: number;
  /** 空闲超时（或空闲期被对端关掉）而关掉的连接数。 */
  idleClosed: number;
  /** 池满等待次数 / 等待超时次数。 */
  waits: number;
  waitTimeouts: number;
}

interface IdleEntry {
  readonly socket: GuestSocket;
  /** true = 已经从空闲列表移除（借出或销毁），定时器/closed 回调不再处理它。 */
  dead: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface Waiter {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface PortState {
  /** 空闲连接（LIFO：最近归还的先借出，缓存更热）。 */
  readonly idle: IdleEntry[];
  /** 存活连接数（空闲 + 借出）。上限 `maxPerPort`。 */
  total: number;
  readonly waiters: Waiter[];
}

/**
 * `GuestConnect` 连接池：按端口借/还连接。
 *
 * 池化是因为 capd 的 `handle_connection` 本来就在循环读请求，一条连接只服务一条请求等于
 * 每次都白付一次 `vm.vsock.connect()` + guest accept。放在 bridge 是为了与传输无关，能用
 * 假 vsock 在单测/探针里验借还、上限、空闲回收与失败销毁。
 *
 * 语义：`connect()` 优先空闲、其次新建、池满排队等还（超时报错）；借出的 socket 带
 * `release()`（帧边界干净 → 归还）与 `discard()`（失败 → 销毁）；空闲超过 `idleMs` 或空闲期
 * 被对端关掉 → 移除并关闭；`reset()` 作废全部连接（含借出中的）并放开等待，`stop()` 之后
 * 不再借出。
 *
 * **`reset()` 必须是"整代作废"**：它之后 VM 已经换了，还挂在外面没归还的租约属于上一代。
 * 如果只是清空闲列表，那些租约的 `total` 会跨代留在计数里（泄漏一次少一格，累计 6 次就
 * 永久报 "connection pool exhausted"，连重启机器都不恢复）。所以每次 reset 递增
 * {@link generation}，旧租约回来时只关 socket、不再碰这一代的计数。
 */
export class GuestConnectionPool {
  readonly stats: GuestConnectionPoolStats = {
    created: 0,
    reused: 0,
    released: 0,
    discarded: 0,
    idleClosed: 0,
    waits: 0,
    waitTimeouts: 0,
  };
  private readonly connectNew: GuestConnect;
  private readonly maxPerPort: number;
  private readonly idleMs: number;
  private readonly waitMs: number;
  private readonly ports = new Map<number, PortState>();
  /** 池的代号：`reset()` 递增一次，之前借出的租约即视为"上一代 VM 的连接"。 */
  private generation = 0;
  private stopped = false;

  constructor(options: GuestConnectionPoolOptions) {
    this.connectNew = options.connect;
    this.maxPerPort = Math.max(1, options.maxPerPort ?? 4);
    this.idleMs = Math.max(1, options.idleMs ?? 15_000);
    this.waitMs = Math.max(1, options.waitMs ?? DEFAULT_POOL_WAIT_MS);
  }

  async connect(port: number, options: GuestConnectOptions = {}): Promise<GuestSocket> {
    if (this.stopped) throw new Error("connection pool is stopped");
    const state = this.stateFor(port);
    for (;;) {
      if (options.fresh !== true) {
        const entry = state.idle.pop();
        if (entry !== undefined) {
          // 队列里可能残留一个已经销毁的条目（旧实现里 reset 会留下它）。借出死连接只会
          // 让调用方白跑一趟，所以跳过它继续找。
          if (entry.dead) continue;
          this.detachIdle(entry);
          this.stats.reused += 1;
          return this.lease(state, entry.socket, true);
        }
      }
      if (state.total < this.maxPerPort) {
        state.total += 1;
        let socket: GuestSocket;
        try {
          socket = await this.connectNew(port);
        } catch (error) {
          state.total -= 1;
          this.pump(state);
          throw error;
        }
        this.stats.created += 1;
        return this.lease(state, socket, false);
      }
      this.stats.waits += 1;
      await this.waitForCapacity(port, state);
    }
  }

  /** 作废整代连接（含借出中的）、拒绝所有等待者；之后仍可借出新连接（VM 重启用）。 */
  reset(): void {
    this.generation += 1;
    for (const [port, state] of [...this.ports]) {
      for (const waiter of state.waiters.splice(0))
        waiter.reject(new Error("connection pool was reset"));
      for (const entry of state.idle.splice(0)) {
        if (entry.dead) continue;
        this.detachIdle(entry);
        this.stats.idleClosed += 1;
        try {
          entry.socket.close();
        } catch {}
      }
      // 借出中的租约已经换了代号，回来时只关 socket：这一代不再为它们留名额。
      state.total = 0;
      if (state.waiters.length === 0) this.ports.delete(port);
    }
    this.stopped = false;
  }

  /** 永久停用：`reset()` 之外再把新借出也挡掉（Worker 收尾用）。 */
  stop(): void {
    this.reset();
    this.stopped = true;
  }

  private stateFor(port: number): PortState {
    let state = this.ports.get(port);
    if (state === undefined) {
      state = { idle: [], total: 0, waiters: [] };
      this.ports.set(port, state);
    }
    return state;
  }

  /** 从空闲列表摘掉并清掉它的空闲定时器。 */
  private detachIdle(entry: IdleEntry): void {
    entry.dead = true;
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  private lease(state: PortState, socket: GuestSocket, reused: boolean): GuestSocket {
    const generation = this.generation;
    let settled = false;
    const finish = (reusable: boolean): void => {
      if (settled) return;
      settled = true;
      // reset() 之后才归还的租约属于上一代 VM：只关 socket，不改这一代的计数（否则 total
      // 会被减成负数、池会超额建连；反过来"借出的名额永不归还"就是池永久占满）。
      if (generation !== this.generation) {
        this.stats.discarded += 1;
        try {
          socket.close();
        } catch {}
        return;
      }
      if (reusable && !this.stopped) {
        this.stats.released += 1;
        this.putIdle(state, socket);
        return;
      }
      this.stats.discarded += 1;
      this.destroy(state, socket);
    };
    return {
      readable: socket.readable,
      writable: socket.writable,
      closed: socket.closed,
      reused,
      release: () => finish(true),
      discard: () => finish(false),
      // 保底：调用方直接 close() 等价于销毁（不能假定对端还能复用）。
      close: () => finish(false),
    };
  }

  private putIdle(state: PortState, socket: GuestSocket): void {
    const entry: IdleEntry = { socket, dead: false, timer: undefined };
    entry.timer = setTimeout(() => {
      if (entry.dead) return;
      const index = state.idle.indexOf(entry);
      if (index < 0) return;
      this.detachIdle(entry);
      state.idle.splice(index, 1);
      this.stats.idleClosed += 1;
      this.destroy(state, socket);
    }, this.idleMs);
    // 空闲期被对端关掉（capd 退出/重置）：从池里移除，别把死连接借出去。
    // `closed` 在复位时可能 reject（`"reset"`），两个 handler 都要挂，否则是 unhandled
    // rejection 且条目要等 idleMs 才回收。
    const onClosed = (): void => {
      if (entry.dead) return;
      const index = state.idle.indexOf(entry);
      if (index < 0) return;
      this.detachIdle(entry);
      state.idle.splice(index, 1);
      this.stats.idleClosed += 1;
      this.destroy(state, socket);
    };
    void socket.closed?.then(onClosed, onClosed);
    state.idle.push(entry);
    this.pump(state);
  }

  /** 销毁一条连接并释放名额。 */
  private destroy(state: PortState, socket: GuestSocket): void {
    state.total -= 1;
    try {
      socket.close();
    } catch {}
    this.pump(state);
  }

  /** 有空闲或空名额就唤醒等待者（FIFO）。 */
  private pump(state: PortState): void {
    if (this.stopped) return;
    while (state.waiters.length > 0 && (state.idle.length > 0 || state.total < this.maxPerPort)) {
      const waiter = state.waiters.shift();
      waiter?.resolve();
    }
  }

  private waitForCapacity(port: number, state: PortState): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        timer: undefined,
        resolve: () => {
          if (waiter.timer !== undefined) clearTimeout(waiter.timer);
          resolve();
        },
        reject: (error: Error) => {
          if (waiter.timer !== undefined) clearTimeout(waiter.timer);
          reject(error);
        },
      };
      waiter.timer = setTimeout(() => {
        const index = state.waiters.indexOf(waiter);
        if (index >= 0) state.waiters.splice(index, 1);
        this.stats.waitTimeouts += 1;
        // 报错要把"有多少条被借出、有多少条空闲"一起说出来：这是区分"瞬时并发打满"和
        // "6 条被永久借出"的唯一线索（后者只能重建 Worker 恢复）。
        reject(
          new Error(
            `connection pool exhausted on guest port ${String(port)} ` +
              `(at most ${String(this.maxPerPort)} connections per port; ` +
              `borrowed=${String(Math.max(0, state.total - state.idle.length))}, ` +
              `idle=${String(state.idle.length)}, waiting=${String(state.waiters.length)}); ` +
              "timed out waiting for an idle connection",
          ),
        );
      }, this.waitMs);
      state.waiters.push(waiter);
    });
  }
}
