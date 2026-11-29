/**
 * 多标签页协作：SharedWorker 只当"端口交换机"，VM/DSH 只由持锁的 owner 标签页托管。
 *
 * SharedWorker 里没有 `Worker`，不能当宿主；它记住 owner、把 `MessageChannel` 两端
 * 分别 transfer 给 owner/follower，并用 ping/pong 发现 owner 关闭/冻结。follower 的
 * `openPreviewFetch`/`openPreviewConnect` 只是借一条 VM 端口，数据面不经过 owner 主线程。
 */
import type { PreviewFetchRequest } from "@dshweb/runtime/protocol";

/** owner 交给 follower 的启动信息：DSH 真实地址与会话头。 */
export interface MultiTabOwnerInfo {
  /** `/proxy/<port>/…`：iframe 同源预览地址。 */
  readonly previewPath: string;
  /** DSH 的 guest 端口（`createGuestFetch` 的 `/plugins/**` 映射要用）。 */
  readonly dshPort: number;
  readonly authority: string;
  /** owner 已拿到的 host/cookie；follower 的请求要沿用同一个会话。 */
  readonly defaultHeaders: Record<string, string>;
}

interface BrokerMessage {
  readonly type?: string;
  readonly info?: MultiTabOwnerInfo;
  readonly port?: MessagePort;
  readonly reason?: string;
  readonly id?: number;
  readonly value?: unknown;
  readonly message?: string;
}

type PeerHandler = (port: MessagePort) => void;

/** 页面侧对 SharedWorker broker 的薄封装。 */
export class MultiTabHub {
  readonly #worker: SharedWorker;
  #registeredOwner = false;
  #peerHandler: PeerHandler | null = null;
  #ownerReady: ((info: MultiTabOwnerInfo) => void) | null = null;
  #ownerLost: ((reason: string) => void) | null = null;

  constructor() {
    this.#worker = new SharedWorker("/multi-tab-broker.js", { name: "dshweb-multi-tab" });
    this.#worker.port.start();
    this.#worker.port.onmessage = (event: MessageEvent<BrokerMessage>) => {
      const message = event.data;
      if (message === null || typeof message !== "object") return;
      if (message.type === "ping") {
        this.#worker.port.postMessage({ type: "owner-pong" });
        return;
      }
      if (message.type === "peer" && message.port instanceof MessagePort) {
        this.#peerHandler?.(message.port);
        return;
      }
      if (message.type === "owner-ready" && message.info !== undefined) {
        this.#ownerReady?.(message.info);
        return;
      }
      if (message.type === "owner-lost") {
        this.#ownerLost?.(message.reason ?? "owner left");
      }
    };
  }

  /** owner 在拿到数据盘锁之后调用；broker 从这里开始把连接交给它。 */
  registerOwner(): void {
    if (this.#registeredOwner) return;
    this.#registeredOwner = true;
    this.#worker.port.postMessage({ type: "owner-online" });
  }

  /** DSH ready 后调用：broker 收到后才给等待中的 follower 发端口。 */
  publishReady(info: MultiTabOwnerInfo): void {
    this.#worker.port.postMessage({ type: "owner-ready", info });
  }

  /** follower 启动时调用。 */
  connectFollower(): void {
    this.#worker.port.postMessage({ type: "connect" });
  }

  onPeer(handler: PeerHandler): void {
    this.#peerHandler = handler;
  }

  onOwnerReady(handler: (info: MultiTabOwnerInfo) => void): void {
    this.#ownerReady = handler;
  }

  onOwnerLost(handler: (reason: string) => void): void {
    this.#ownerLost = handler;
  }

  dispose(): void {
    if (!this.#registeredOwner) return;
    this.#registeredOwner = false;
    this.#worker.port.postMessage({ type: "owner-bye" });
  }
}

/**
 * follower 侧的 owner 代理。
 *
 * 每个请求一条 `MessageChannel`：owner 把真实 VM 端口 transfer 回来，之后 follower
 * 直接和 VM 通信。`control` 走同一套 RPC，但返回的是值而不是端口。
 */
export class RemoteOwner {
  readonly #port: MessagePort;
  readonly #pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: number }
  >();
  #nextId = 1;

  constructor(port: MessagePort) {
    this.#port = port;
    this.#port.start();
    this.#port.onmessage = (event: MessageEvent<BrokerMessage>) => {
      const message = event.data;
      if (message === null || typeof message !== "object" || typeof message.id !== "number") return;
      const pending = this.#pending.get(message.id);
      if (pending === undefined) return;
      this.#pending.delete(message.id);
      window.clearTimeout(pending.timer);
      if (message.type === "error") {
        pending.reject(new Error(message.message ?? "owner request failed"));
        return;
      }
      pending.resolve(message.type === "port" ? message.port : message.value);
    };
  }

  #rpc(type: string, fields: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`cross-tab request timed out (${type})`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#port.postMessage({ type, id, ...fields });
      } catch (error) {
        window.clearTimeout(timer);
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async openPreviewFetch(request: PreviewFetchRequest): Promise<MessagePort> {
    const port = await this.#rpc("open-preview-fetch", { request });
    if (!(port instanceof MessagePort))
      throw new Error("owner did not return a preview fetch port");
    return port;
  }

  async openPreviewConnect(port: number): Promise<MessagePort> {
    const channel = await this.#rpc("open-preview-connect", { port });
    if (!(channel instanceof MessagePort))
      throw new Error("owner did not return a preview WebSocket port");
    return channel;
  }

  /**
   * 借 owner 的会话 cookie（本页的 cookie jar 是空的，见 `PreviewRelayOptions.sessionCookie`）。
   *
   * 预览 HTTP 由 SW 全送给 owner，follower 的 relay 一条响应都没见过，所以它自己开的
   * WebSocket 必须显式带上 owner 的会话 —— 否则 guest 回 401，`remote.mux` 无限重连。
   */
  async previewCookie(port: number): Promise<string | null> {
    const value = await this.#rpc("preview-cookie", { port });
    return typeof value === "string" && value !== "" ? value : null;
  }

  async control(op: string, payload: unknown): Promise<unknown> {
    return await this.#rpc("control", { op, payload });
  }
}
