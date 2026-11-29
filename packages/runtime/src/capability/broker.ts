/**
 * host-worker ↔ capability Broker ↔ VM Worker ↔ AF_VSOCK ↔ capd。
 * 每个客户端（DSH 主进程、guest `node` 命令、线程、页面）一条独立 MessagePort 与可选的
 * SAB 同步 lane：一个客户端卡在 `Atomics.wait` 上不影响别人；lane 大小有上限，大文件必须用
 * range。lane 由宿主直接注册（`registerLane`），没有"主客户端"特权：宿主建端口，宿主负责
 * 注销，子运行时自己不能注册别的客户端。
 */
import type { CapabilityRequest, CapabilityResponse, NetOpenRequest } from "../protocol.ts";
import { encodeWireResponse, peekWireRequestOp } from "./wire.ts";

export const SYNC_CONTROL_WORDS = 16;
/** 子运行时客户端的同步 data SAB 大小（每条 lane 一份）。 */
export const SYNC_DATA_BYTES_SUB = 2 * 1024 * 1024;
/**
 * 页面主线程在 Broker 里的固定 id。
 *
 * 页面不是子运行时，拿不到（也不该拿）SAB 同步 lane：它只用异步
 * `cap-call`（文件浏览/编辑走这里）。端口由宿主直接 `registerLane("page", port)`。
 */
export const PAGE_CLIENT_ID = "page";
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Broker 视角的往返直方图（**纯诊断**，不参与转发语义）。
 *
 * `vmLatency` = 从 `requestVm` 里 `postMessage(cap-request)` 到 VM Worker 的
 * `cap-response` 回到 Broker 的墙钟，也就是"Broker→VM Worker→vsock→capd→回来"整段。
 * 它**不含** DSH Worker 的编码 / SAB 唤醒 / Broker 解码写回（那些在同步 lane 里）。
 * 数组有上限，不会无限增长；dev 下由 `cap-broker` 入口打一行摘要即可（`capabilityBrokerStats`
 * 是导出对象，诊断默认关闭）。
 */
export const capabilityBrokerStats = {
  /** VM 往返次数。 */
  vmRequests: 0,
  /** 最近 4096 次 VM 往返（ms）。 */
  vmLatency: [] as number[],
};
const BROKER_STATS_CAP = 4096;
const recordBrokerLatency = (ms: number): void => {
  capabilityBrokerStats.vmRequests += 1;
  if (capabilityBrokerStats.vmLatency.length < BROKER_STATS_CAP)
    capabilityBrokerStats.vmLatency.push(ms);
};

/** DSH worker / 子运行时 → Broker: initialize the bounded synchronous lane. */
export interface CapabilitySyncInit {
  readonly type: "sync-init";
  readonly control: SharedArrayBuffer;
  readonly data: SharedArrayBuffer;
  /** fd 属主 realm（运行时一个）；capd 按它分 fd 表，缺省 0。 */
  readonly realm?: number;
}

/**
 * Client → Broker: 一条**已编码**的异步 capability 请求帧。
 *
 * 帧的编码在客户端做（`encodeWireRequest`）；Broker 只做透明转发（见 {@link handleCall}），
 * 不再解析 op/params/body。这样 Broker 不依赖 wire 语义，可以并入 host-worker。
 */
export interface CapabilityCallRequest {
  readonly type: "cap-call";
  readonly id: number;
  readonly frame: ArrayBuffer;
}

/**
 * 客户端（任意子运行时）→ Broker：打开一条 capd TCP 数据面连接。
 *
 * 语义只有"端口转交"：Broker 把 `port` 原样转给 VM Worker 后就再也不碰这条端口上
 * 的字节（数据面帧见 protocol.ts 的 {@link NetDataFrame}）。这样长连接/大文件的
 * 流量不会占用 capability 的同步 lane，也不会经过页面主线程。
 */
export interface CapabilityNetOpen {
  readonly type: "net-open";
  readonly id: number;
  readonly token: string;
  readonly port: MessagePort;
}

export type DshToBroker = CapabilitySyncInit | CapabilityCallRequest | CapabilityNetOpen;

/** Broker → client. */
export type BrokerToDsh =
  | { readonly type: "sync-ready" }
  | {
      readonly type: "cap-response";
      readonly id: number;
      /** 响应帧（客户端用 `decodeResponseFrame` 解析）；传输层失败时为空。 */
      readonly frame?: ArrayBuffer;
      readonly error?: string;
    };

export interface CapabilityBrokerOptions {
  readonly vmPort: MessagePort;
  /** 诊断用：Broker 不做任何文件/网络语义，日志只报注册/超时这类传输事实。 */
  readonly onLog?: (message: string) => void;
}

interface PendingVmRequest {
  readonly resolve: (response: Extract<CapabilityResponse, { type: "cap-response" }>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  /** 诊断：发出去的时刻（`performance.now()`，同一 Worker 内可比）。 */
  readonly startedAt: number;
}

/** 一个客户端 = 一条 MessagePort + 一条（可选）SAB 同步 lane。 */
interface ClientLane {
  readonly id: string;
  readonly port: MessagePort;
  /** fd 属主 realm（sync-init 带上来；缺省 0）。 */
  realm: number;
  syncStarted: boolean;
  /** 注销之后同步循环必须退出：后台循环不能永远挂在一个已经没人用的 lane 上。 */
  closed: boolean;
  /** `sync-init` 之后才有；注销时用它唤醒 `Atomics.waitAsync`。 */
  control?: Int32Array;
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const jsonBytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

const headerValue = (
  headers: readonly (readonly [string, string])[],
  name: string,
): string | undefined => headers.find(([key]) => key.toLowerCase() === name)?.[1];

/**
 * `Atomics.waitAsync` is available in current Chrome, but the runtime must
 * still work in a browser that only has the synchronous form. This helper
 * never blocks the Broker Worker.
 */
const waitAsync = async (
  control: Int32Array,
  index: number,
  expected: number,
  timeoutMs: number,
): Promise<void> => {
  const atomics = Atomics as unknown as {
    waitAsync?: (
      array: Int32Array,
      index: number,
      value: number,
      timeout?: number,
    ) => { async: boolean; value: Promise<string> | string };
  };
  if (typeof atomics.waitAsync === "function") {
    const result = atomics.waitAsync(control, index, expected, timeoutMs);
    if (result.async) {
      await result.value;
      return;
    }
    if (result.value === "not-equal" || result.value === "timed-out") return;
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, Math.min(10, timeoutMs)));
};

/**
 * 等一条同步请求；`isClosed` 让 lane 被注销后循环能退出。
 *
 * 注意不能只等 `Atomics.load(control, 0) === 1`：detach 时会 notify 唤醒这里，
 * 醒来后如果状态还是 0 就会再 wait 一次、永远退不出。
 */
const waitForRequest = async (control: Int32Array, isClosed: () => boolean): Promise<void> => {
  for (;;) {
    if (isClosed()) return;
    if (Atomics.load(control, 0) === 1) return;
    await waitAsync(control, 0, Atomics.load(control, 0), 1000);
  }
};

export class CapabilityBroker {
  private readonly vmPort: MessagePort;
  private readonly onLog: (message: string) => void;
  private readonly vmPending = new Map<number, PendingVmRequest>();
  /** clientId → lane。lane 全部由宿主注册（宿主建端口、宿主注销）。 */
  private readonly clients = new Map<string, ClientLane>();
  private nextVmId = 1;

  constructor(options: CapabilityBrokerOptions) {
    this.vmPort = options.vmPort;
    this.onLog = options.onLog ?? (() => {});
    this.vmPort.onmessage = (event: MessageEvent<CapabilityResponse>) =>
      this.onVmMessage(event.data);
  }

  /** 当前注册的客户端数（诊断用）。 */
  get clientCount(): number {
    return this.clients.size;
  }

  /**
   * 注册一条客户端 lane（宿主侧调用：端口由宿主建，另一端随 boot 帧 transfer）。
   *
   * 没有"主客户端特权"：DSH 主进程、guest `node` 命令、线程、页面走同一个入口；
   * 子运行时自己拿不到这个能力，也就没法凭空注册别人的 lane。同名重复注册只记日志并
   * 关掉多出来的端口（不静默顶掉一条正在用的 lane）。
   */
  registerLane(id: string, port: MessagePort): void {
    if (id === "") {
      this.onLog("[cap] registerLane: empty client id; closing the port");
      this.closeLoosePort(port);
      return;
    }
    if (this.clients.has(id)) {
      this.onLog(`[cap] duplicate client id ${id}; ignoring the new port`);
      this.closeLoosePort(port);
      return;
    }
    const lane: ClientLane = {
      id,
      port,
      realm: 0,
      syncStarted: false,
      closed: false,
    };
    this.clients.set(id, lane);
    port.onmessage = (event: MessageEvent<DshToBroker>) => this.onClientMessage(lane, event.data);
    this.onLog(`[cap] client attached: ${id} (${String(this.clients.size)} total)`);
  }

  /** 注销一条客户端 lane（子进程退出/页面断开时调用）。 */
  detachLane(id: string): void {
    const lane = this.clients.get(id);
    if (lane === undefined) return;
    this.removeLane(lane);
    this.onLog(`[cap] client detached: ${id} (${String(this.clients.size)} total)`);
  }

  private removeLane(lane: ClientLane): void {
    lane.closed = true;
    this.clients.delete(lane.id);
    // 同步循环可能正等在这个 lane 的 control 上：notify 一次让它看到 closed。
    if (lane.control !== undefined) Atomics.notify(lane.control, 0);
    lane.port.onmessage = null;
    try {
      lane.port.close();
    } catch {
      // 端口已经被另一端关掉时 close 会抛 InvalidStateError；注销语义已经达成。
    }
  }

  private onClientMessage(lane: ClientLane, message: DshToBroker): void {
    switch (message?.type) {
      case "sync-init":
        this.startSyncLoop(lane, message);
        return;
      case "cap-call":
        void this.handleCall(lane, message);
        return;
      case "net-open":
        this.forwardNetOpen(message);
        return;
      default:
        return;
    }
  }

  private closeLoosePort(port: MessagePort | undefined): void {
    if (!(port instanceof MessagePort)) return;
    try {
      port.close();
    } catch {
      // 同一端已经关过，忽略。
    }
  }

  /**
   * 把一条数据面端点转交给 VM Worker。
   *
   * 转交失败（VM 已经停了/端口不可 transfer）时不能把客户端晾在"等 open-ok 到 5 s
   * 超时"上：直接在原端口上回一帧 `open-error` 再关掉，错误里写清 Broker 这一步。
   */
  private forwardNetOpen(message: CapabilityNetOpen): void {
    const port = message.port;
    if (!(port instanceof MessagePort)) {
      this.onLog("[net] net-open is missing a MessagePort; ignoring");
      return;
    }
    if (typeof message.token !== "string" || message.token === "") {
      this.failNetOpen(
        port,
        "EINVAL",
        "net-open is missing a token (the data plane needs the token from tcp-connect or tcp-accept)",
      );
      return;
    }
    const frame: NetOpenRequest = {
      type: "net-open",
      id: typeof message.id === "number" ? message.id : 0,
      token: message.token,
      port,
    };
    try {
      this.vmPort.postMessage(frame, [port]);
    } catch (error) {
      this.failNetOpen(
        port,
        "ENODEV",
        `cannot transfer the capd data-plane endpoint to the VM Worker: ${errorText(error)}`,
      );
    }
  }

  /** 建连失败的兜底：在原端口上回一帧 open-error（端口随后由客户端关闭）。 */
  private failNetOpen(port: MessagePort, code: string, message: string): void {
    try {
      port.postMessage({ t: "open-error", code, message });
    } catch {
      // 端口已经坏了：客户端自己的超时会给出可读错误。
    }
    this.closeLoosePort(port);
  }

  private onVmMessage(message: CapabilityResponse): void {
    if (message?.type === "cap-response") {
      const pending = this.vmPending.get(message.id);
      if (pending === undefined) return;
      this.vmPending.delete(message.id);
      clearTimeout(pending.timer);
      recordBrokerLatency(performance.now() - pending.startedAt);
      pending.resolve(message);
      return;
    }
    if (message?.type === "cap-error") {
      const pending = this.vmPending.get(message.id);
      if (pending === undefined) return;
      this.vmPending.delete(message.id);
      clearTimeout(pending.timer);
      recordBrokerLatency(performance.now() - pending.startedAt);
      pending.reject(new Error(message.message));
    }
  }

  private requestVmFrame(
    frame: ArrayBuffer,
    label: string,
  ): Promise<Extract<CapabilityResponse, { type: "cap-response" }>> {
    const id = this.nextVmId++;
    const startedAt = performance.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.vmPending.delete(id);
        reject(new Error(`capability request timed out: ${label}`));
      }, DEFAULT_TIMEOUT_MS);
      this.vmPending.set(id, { resolve, reject, timer, startedAt });
      const request: CapabilityRequest = { type: "cap-request", id, frame };
      this.vmPort.postMessage(request, [frame]);
    });
  }

  private async handleCall(lane: ClientLane, message: CapabilityCallRequest): Promise<void> {
    try {
      const frame = message.frame;
      if (!(frame instanceof ArrayBuffer)) {
        throw new Error("cap-call is missing its wire frame");
      }
      const label = peekWireRequestOp(new Uint8Array(frame)) ?? "cap-call";
      // 透明转发：Broker 不解帧，只按 id 把响应帧原样送回（客户端自己解码）。
      const responseFrame = await this.requestVmFrame(frame, label);
      lane.port.postMessage(
        { type: "cap-response", id: message.id, frame: responseFrame.frame } satisfies BrokerToDsh,
        [responseFrame.frame],
      );
    } catch (error) {
      this.onLog(`[cap] cap-call failed: ${errorText(error)}`);
      lane.port.postMessage({
        type: "cap-response",
        id: message.id,
        error: errorText(error),
      } satisfies BrokerToDsh);
    }
  }

  /**
   * 为一个客户端启动同步 lane 循环。
   *
   * 每条 lane 有自己的 control/data SAB 和独立循环：一个客户端卡在自己的请求上
   * （`Atomics.wait`）不影响别的客户端。后端 `vmPort` 是共享的，响应按请求 id 回填。
   */
  private startSyncLoop(lane: ClientLane, init: CapabilitySyncInit): void {
    if (lane.syncStarted || lane.closed) return;
    lane.syncStarted = true;
    const control = new Int32Array(init.control);
    const data = new Uint8Array(init.data);
    lane.realm = typeof init.realm === "number" ? init.realm >>> 0 : 0;
    lane.control = control;

    void (async () => {
      // `lane.closed` 在注销时改，循环因此能退出。
      while (!lane.closed) {
        await waitForRequest(control, () => lane.closed);
        if (lane.closed) break;
        const requestId = Atomics.load(control, 6);
        const frameLength = Atomics.load(control, 1);
        const bodyLength = Atomics.load(control, 2);
        if (frameLength <= 0 || frameLength > data.byteLength || bodyLength !== 0) {
          this.writeSyncFrame(
            control,
            data,
            requestId,
            this.syncErrorFrame("EINVAL", "capability sync request frame is invalid"),
          );
          continue;
        }
        const requestFrame = data.slice(0, frameLength);
        const label = peekWireRequestOp(requestFrame);
        if (label === null) {
          this.writeSyncFrame(
            control,
            data,
            requestId,
            this.syncErrorFrame("EINVAL", "capability sync request frame is malformed"),
          );
          continue;
        }
        try {
          // 同步 lane 与异步 lane 同一种帧：Broker 只按 id 转发，不解 meta/body。
          const responseFrame = await this.requestVmFrame(
            requestFrame.buffer as ArrayBuffer,
            label,
          );
          if (lane.closed || Atomics.load(control, 6) !== requestId) {
            // The client timed out, detached, or started a new request. Do not
            // publish this late answer into its new request's buffers.
            continue;
          }
          this.writeSyncFrame(control, data, requestId, new Uint8Array(responseFrame.frame));
        } catch (error) {
          this.writeSyncFrame(
            control,
            data,
            requestId,
            this.syncErrorFrame("EIO", errorText(error)),
          );
        }
      }
    })().catch((error: unknown) => {
      this.onLog(`[cap] sync loop failed (${lane.id}): ${errorText(error)}`);
    });

    lane.port.postMessage({ type: "sync-ready" } satisfies BrokerToDsh);
  }

  /** 同步 lane 的传输层错误也以响应帧交付（客户端只认帧）。 */
  private syncErrorFrame(code: string, message: string): Uint8Array {
    return encodeWireResponse({
      id: 0,
      status: 500,
      error: true,
      kind: "json",
      body: jsonBytes({ code, message }),
    }).slice();
  }

  /** 把响应帧原样写回客户端的共享缓冲；装不下时退回固定大小的错误帧。 */
  private writeSyncFrame(
    control: Int32Array,
    data: Uint8Array,
    requestId: number,
    frame: Uint8Array,
  ): void {
    if (frame.byteLength > data.byteLength) {
      frame = this.syncErrorFrame(
        "ERR_DSH_CAP_SYNC_TOO_LARGE",
        "capability sync response exceeded its shared buffer",
      );
    }
    data.set(frame, 0);
    Atomics.store(control, 3, frame.byteLength);
    Atomics.store(control, 4, 0);
    Atomics.store(control, 5, 1);
    this.publishSyncResponse(control, requestId);
  }
  private publishSyncResponse(control: Int32Array, requestId: number): void {
    if (Atomics.load(control, 6) !== requestId) return;
    Atomics.store(control, 0, 2);
    Atomics.notify(control, 0);
    // The outer loop waits for the next REQUEST. Do not spin here waiting for
    // the client to reset to IDLE: a timed-out/broken client must not pin the
    // Broker in a background loop.
  }
}

const methodOf = (message: CapabilityCallRequest): string => {
  try {
    return peekWireRequestOp(new Uint8Array(message.frame)) ?? "cap-call";
  } catch {
    return "cap-call";
  }
};
