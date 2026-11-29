/**
 * capability 传输的客户端半边：子运行时在 boot 帧里拿到 Broker 端口并自己 `sync-init`
 * 一条独立 SAB lane。lane 的注册/注销由宿主直接做（`CapabilityBroker.registerLane`），
 * 客户端不再持有"把别人的端口交给 Broker"的特权。
 * 不得引入任何依赖：官方 DSH worker 在模块加载器启动前就 import 它，并消费 `__dshwebCap`。
 */

import {
  SYNC_CONTROL_WORDS,
  SYNC_DATA_BYTES_SUB,
  type BrokerToDsh,
  type CapabilityCallRequest,
  type CapabilitySyncInit,
} from "./broker.ts";
import { decodeResponseFrame, encodeWireRequest } from "./wire.ts";

/** 复用 broker 的常量：每条同步 lane 的 data SAB 大小。 */
export { SYNC_DATA_BYTES_SUB } from "./broker.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * `Response` 构造函数拒绝带 body 的状态码（Fetch 规范的 null body status）。
 *
 * 103 也被规范列为 null-body，但 `Response` 构造函数的 status 只接受 200–599，
 * 能力通道不会出现；这里按浏览器/undici 的共同行为收口。
 */
const NULL_BODY_STATUS: ReadonlySet<number> = new Set([101, 204, 205, 304]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface PendingFetch {
  readonly resolve: (response: Response) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  /** 发出时刻（诊断：异步 lane 的 p50/p95 从这里算）。 */
  readonly startedAt: number;
}

/** 客户端侧 lane 诊断（只读快照；不含任何转发语义）。 */
export interface DshCapabilityClientStats {
  readonly syncCalls: number;
  readonly syncTimeouts: number;
  readonly syncP50Ms: number;
  readonly syncP95Ms: number;
  readonly syncP99Ms: number;
  readonly asyncCalls: number;
  readonly asyncTimeouts: number;
  readonly asyncP50Ms: number;
  readonly asyncP95Ms: number;
}

/** 延迟样本上限：诊断只留尾部，超限丢一半（与 fs-capd 的 LATENCY_SAMPLES 同口径）。 */
const STATS_SAMPLES = 4096;

/** 分位数（`p` ∈ [0,1]；空样本返回 0）。本文件不允许引入依赖，所以自己带一份。 */
function percentileOf(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? 0;
}

export interface DshCapabilityClientOptions {
  /**
   * 同步 data SAB 大小（默认 `SYNC_DATA_BYTES_SUB`）。
   *
   * 每个子运行时各占一条 lane：8 MiB × N 会把内存吃光，所以默认 2 MiB。
   */
  readonly dataBytes?: number;
  readonly timeoutMs?: number;
  /**
   * fd 属主 realm（= 运行时的 fdOwnerTag）。broker 把它写进 wire 帧头，capd 按
   * realm 分 fd 表；缺省 0（父侧/探针）。
   */
  readonly realm?: number;
}

export interface DshCapabilityClient {
  /** 异步 capability：二进制帧请求（op + JSON params + body），返回 Fetch 形状的响应。 */
  request(op: string, params?: Record<string, unknown>, body?: Uint8Array): Promise<Response>;
  sync(
    method: string,
    params?: Record<string, unknown>,
    body?: Uint8Array,
  ): { value: unknown; body: Uint8Array };
  /** 同步 lane 单次能带的 body 上限（字节）：fs 宿主按它把大 write 分片。 */
  readonly syncBodyLimit: number;
  /**
   * 打开一条 capd TCP 数据面连接：返回运行时侧的 MessagePort。
   *
   * 调用前必须已经用 `tcp-connect` / `tcp-accept` 拿到 token；
   * Broker 只把这条端口的另一端转交给 VM Worker，之后 VM 在 vsock 数据端口上做
   * `token\n → OK\n` 握手并把字节流管道过来。首帧是 `{t:"open-ok"}` 或
   * `{t:"open-error"}`（见 `@dshweb/runtime/protocol` 的 `NetDataFrame`）。
   *
   * 这个方法**不等待** open-ok（调用方在端口上自己收；超时/清理也由调用方负责），
   * 因为它不依赖任何 Duplex 实现，node-runtime 的适配层在这里上面套 `node:stream`。
   */
  openData(token: string): MessagePort;
  /** 是否已经拿到 Broker 端口（主客户端在页面投递之后才为 true）。 */
  readonly connected: boolean;
  /** 本客户端两条 lane 的只读诊断（p50/p95/p99、超时次数）。 */
  readonly stats: DshCapabilityClientStats;
}

type AttachableClient = DshCapabilityClient & {
  attach(port: MessagePort): void;
  /** 通道不可能再建立时（页面明确报失败）让在途 fetch 立刻失败。 */
  fail(error: unknown): void;
};

const bodyBytes = (body: Uint8Array | undefined): Uint8Array | undefined => {
  if (body === undefined || body.byteLength === 0) return undefined;
  // Node 的 Buffer 常是池视图；调用方传进来的 `body` 可能是 Buffer，**不能**把
  // `bytes.slice().buffer` 直接 transfer（slice 在 Buffer 上是 subarray，`buffer` 是
  // 整个 64 KiB 池 → 会多发出池里无关的字节）。统一复制成独立 buffer。
  return new Uint8Array(body);
};

/** 建一个客户端；端口可以稍后 `attach()`（主客户端要等页面投递）。 */
function createCapabilityClient(options: DshCapabilityClientOptions = {}): AttachableClient {
  const dataBytes = options.dataBytes ?? SYNC_DATA_BYTES_SUB;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let port: MessagePort | null = null;
  let nextId = 1;
  let nextSyncId = 1;
  const pending = new Map<number, PendingFetch>();
  let control: Int32Array | null = null;
  let data: Uint8Array | null = null;
  // 诊断计数（不改转发语义）：与 fs-capd 的统计分开，衡量的是 lane 本身（含编码/SAB 唤醒）。
  const diagnostics = {
    syncCalls: 0,
    syncTimeouts: 0,
    asyncCalls: 0,
    asyncTimeouts: 0,
    syncLatency: [] as number[],
    asyncLatency: [] as number[],
  };
  const recordLatency = (samples: number[], startedAt: number): void => {
    samples.push(performance.now() - startedAt);
    if (samples.length > STATS_SAMPLES) samples.splice(0, samples.length - STATS_SAMPLES / 2);
  };
  const statsSnapshot = (): DshCapabilityClientStats => ({
    syncCalls: diagnostics.syncCalls,
    syncTimeouts: diagnostics.syncTimeouts,
    syncP50Ms: percentileOf(diagnostics.syncLatency, 0.5),
    syncP95Ms: percentileOf(diagnostics.syncLatency, 0.95),
    syncP99Ms: percentileOf(diagnostics.syncLatency, 0.99),
    asyncCalls: diagnostics.asyncCalls,
    asyncTimeouts: diagnostics.asyncTimeouts,
    asyncP50Ms: percentileOf(diagnostics.asyncLatency, 0.5),
    asyncP95Ms: percentileOf(diagnostics.asyncLatency, 0.95),
  });

  const failFetch = (error: unknown): void => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error instanceof Error ? error : new Error(String(error)));
    }
    pending.clear();
  };

  const writeResponse = (message: BrokerToDsh): void => {
    if (message.type !== "cap-response") return;
    const entry = pending.get(message.id);
    if (entry === undefined) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    recordLatency(diagnostics.asyncLatency, entry.startedAt);
    if (message.error !== undefined) {
      entry.reject(new Error(message.error));
      return;
    }
    if (!(message.frame instanceof ArrayBuffer)) {
      entry.reject(new Error("capability response is missing its wire frame"));
      return;
    }
    const view = decodeResponseFrame(message.frame);
    const status = view.status;
    // `Response` 构造函数的语义（Fetch 规范 / undici 一致）：**null-body status**
    // 不允许带 body。capd 的空响应（`fd-close`/`mkdir`/`rm`/`chmod` …）是 204 ——
    // 这里按规范把它置 null，而不是放宽构造函数的约束。
    const body =
      NULL_BODY_STATUS.has(status) || view.body.byteLength === 0
        ? null
        : (view.body as unknown as BodyInit);
    entry.resolve(
      new Response(body, {
        status,
        statusText: view.statusText,
        headers: new Headers(view.headers),
      }),
    );
  };

  const attach = (nextPort: MessagePort): void => {
    port = nextPort;
    port.onmessage = (portEvent) => writeResponse(portEvent.data as BrokerToDsh);
    control = new Int32Array(
      new SharedArrayBuffer(SYNC_CONTROL_WORDS * Int32Array.BYTES_PER_ELEMENT),
    );
    data = new Uint8Array(new SharedArrayBuffer(dataBytes));
    const init: CapabilitySyncInit = {
      type: "sync-init",
      // `Int32Array.buffer` 的静态类型是 ArrayBufferLike；这两块一定是 SAB（自己 new 的）。
      control: control.buffer as SharedArrayBuffer,
      data: data.buffer as SharedArrayBuffer,
      ...(options.realm === undefined ? {} : { realm: options.realm }),
    };
    port.postMessage(init);
  };

  const requirePort = (): MessagePort => {
    if (port === null) throw new Error("capability port is not connected");
    return port;
  };

  const requestCapability: DshCapabilityClient["request"] = async (op, params = {}, body) => {
    const target = requirePort();
    const id = nextId++;
    const bytes = bodyBytes(body);
    // 客户端侧编码 wire 帧：Broker 只转发（帧头里的 realm 也在这里落定）。
    const frame = encodeWireRequest({
      id,
      op,
      params,
      ...(options.realm === undefined ? {} : { realm: options.realm }),
      ...(bytes === undefined ? {} : { body: bytes }),
    }).slice();
    const request: CapabilityCallRequest = {
      type: "cap-call",
      id,
      frame: frame.buffer as ArrayBuffer,
    };
    const response = new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        diagnostics.asyncTimeouts += 1;
        reject(
          Object.assign(new Error(`capability request timed out: ${op}`), {
            code: "ERR_DSH_CAP_TIMEOUT",
          }),
        );
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, startedAt: performance.now() });
    });
    diagnostics.asyncCalls += 1;
    target.postMessage(request, [request.frame]);
    return response;
  };

  /**
   * The shared-memory layout is fixed and mirrored by `CapabilityBroker`:
   *
   *   0 state, 1 request JSON length, 2 request body length,
   *   3 response JSON length, 4 response body length, 5 success,
   *   6 request generation.
   */
  const sync: DshCapabilityClient["sync"] = (
    method,
    params = {},
    requestBody = new Uint8Array(),
  ) => {
    requirePort();
    if (control === null || data === null)
      throw new Error("capability sync lane is not initialized");
    // 同步 lane 也发 wire 帧：客户端自己编码（realm/op/params/body 都在帧里），
    // Broker 只做转发；响应帧原样回填后由客户端解码（与异步 lane 同一套语义）。
    const id = nextSyncId++;
    const request = encodeWireRequest({
      id,
      op: method,
      params,
      ...(options.realm === undefined ? {} : { realm: options.realm }),
      ...(requestBody.byteLength === 0 ? {} : { body: requestBody }),
    }).slice();
    if (request.byteLength > data.byteLength) {
      throw Object.assign(
        new Error(`capability sync request frame is too large (${String(request.byteLength)} B)`),
        { code: "ERR_DSH_CAP_SYNC_TOO_LARGE" },
      );
    }

    const startedAt = performance.now();
    diagnostics.syncCalls += 1;
    data.set(request, 0);
    Atomics.store(control, 1, request.byteLength);
    Atomics.store(control, 2, 0);
    Atomics.store(control, 6, id);
    Atomics.store(control, 0, 1);
    Atomics.notify(control, 0);

    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        Atomics.store(control, 6, 0);
        Atomics.store(control, 0, 0);
        Atomics.notify(control, 0);
        diagnostics.syncTimeouts += 1;
        recordLatency(diagnostics.syncLatency, startedAt);
        throw Object.assign(new Error(`capability sync call timed out: ${method}`), {
          code: "ERR_DSH_CAP_SYNC_TIMEOUT",
        });
      }
      const wait = Atomics.wait(control, 0, 1, Math.ceil(remaining));
      const state = Atomics.load(control, 0);
      if (state === 1 && wait === "timed-out") continue;
      if (state !== 2 && state !== 3) continue;

      const frameLength = Atomics.load(control, 3);
      const responseFrame = data.slice(0, frameLength);
      Atomics.store(control, 0, 0);
      Atomics.notify(control, 0);
      recordLatency(diagnostics.syncLatency, startedAt);

      let view;
      try {
        view = decodeResponseFrame(responseFrame);
      } catch (error) {
        throw new Error(`capability sync response frame is invalid: ${String(error)}`);
      }
      if (view.error) {
        let detail: { code?: string; message?: string; path?: string; syscall?: string } = {};
        try {
          detail = JSON.parse(decoder.decode(view.body)) as typeof detail;
        } catch {
          // 非 JSON 错误体：保留 status 信息。
        }
        throw Object.assign(new Error(detail.message ?? `${method} failed`), {
          code: detail.code ?? "EIO",
          ...(detail.path === undefined ? {} : { path: detail.path }),
          ...(detail.syscall === undefined ? {} : { syscall: detail.syscall }),
        });
      }
      const value =
        view.kind === "json" && view.body.byteLength > 0
          ? (JSON.parse(decoder.decode(view.body)) as unknown)
          : null;
      return { value, body: view.kind === "binary" ? view.body : new Uint8Array(0) };
    }
  };

  const openData: DshCapabilityClient["openData"] = (token) => {
    const target = requirePort();
    if (typeof token !== "string" || token === "") {
      throw Object.assign(new Error("openData: token must be a non-empty string"), {
        code: "EINVAL",
      });
    }
    const channel = new MessageChannel();
    target.postMessage({ type: "net-open", id: nextId++, token, port: channel.port2 }, [
      channel.port2,
    ]);
    return channel.port1;
  };

  const client: AttachableClient = {
    request: requestCapability,
    sync,
    /** 同步请求体上限（整块共享内存）：fs 宿主按它分片写大文件。 */
    get syncBodyLimit(): number {
      return dataBytes;
    },
    openData,
    get connected(): boolean {
      return port !== null;
    },
    get stats(): DshCapabilityClientStats {
      return statsSnapshot();
    },
    attach,
    fail: failFetch,
  };
  (globalThis as { __dshwebCap?: DshCapabilityClient }).__dshwebCap = client;
  (
    globalThis as { __dshwebCapClientStats?: () => DshCapabilityClientStats }
  ).__dshwebCapClientStats = statsSnapshot;
  return client;
}

/**
 * 主客户端：先建好（端口到达前 `fetch` 会明确报错），等页面把 Broker 端口 transfer 进来。
 * 生成的 worker 自己还有普通 `message` 监听器，所以握手帧必须在自己的监听器里消费掉。
 */
export function installDshCapabilityClient(scope: {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown> & { stopImmediatePropagation(): void }) => void,
  ): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}): DshCapabilityClient {
  const client = createCapabilityClient();
  const onMessage = (event: MessageEvent<unknown>): void => {
    const message = event.data as { type?: string; port?: MessagePort };
    if (message?.type !== "dshweb-cap-port" && message?.type !== "dshweb-cap-failed") return;
    // The official worker installed its own `message` listener during the
    // dynamic import. Its tunnel parser rejects unknown tunnel frames, so the
    // handshake must consume the event before that parser sees it.
    event.stopImmediatePropagation();
    if (message?.type === "dshweb-cap-port" && message.port instanceof MessagePort) {
      client.attach(message.port);
      return;
    }
    if (message?.type === "dshweb-cap-failed") {
      // 端口永远不会来了；已发出的 fetch 立刻失败（sync 自己会超时）。
      client.fail(new Error("capability transport failed"));
    }
  };
  scope.addEventListener("message", onMessage);
  return client;
}

/**
 * 子运行时客户端：端口来自 boot 帧，直接接上并 `sync-init`。
 *
 * 子进程用 `SYNC_DATA_BYTES_SUB`（1 MiB）—— 它和 DSH 主客户端各有独立 lane。
 */
export function attachDshCapabilityClient(
  port: MessagePort,
  options: DshCapabilityClientOptions = {},
): DshCapabilityClient {
  const client = createCapabilityClient(options);
  client.attach(port);
  return client;
}
