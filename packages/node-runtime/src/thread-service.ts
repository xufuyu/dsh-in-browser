/**
 * 线程服务：把子运行时的 `thread-spawn` 控制帧接成真线程（宿主侧实现）。
 *
 * 数据面设计：每条线程有两条通道
 *  - capability lane：线程的 fs 能力（端点给线程，宿主一侧在 Broker 注册）；
 *  - user lane：普通 `postMessage` 面。一端转移给子运行时的 Worker 代理，另一端留在宿主，
 *    由本服务在"真线程 ↔ 子运行时"之间**原样转发**（不做结构化解释）。
 *
 * 生命周期（退出/错误）走 `RemoteThreadHost` 的控制帧。
 */
import {
  createRemoteThreadHost,
  type RemoteThreadHost,
  type RemoteThreadHandle,
  type RemoteThreadSpawn,
} from "./remote-threads.ts";
import { type NodeMessagePort } from "./node-message-port.ts";
import type { HostThread, ThreadHost } from "./thread-host.ts";

export interface ThreadServicePortPair {
  /** 留给宿主/子运行时的一端（不转移）。 */
  readonly local: unknown;
  /** 转移给线程的一端。 */
  readonly remote: unknown;
}

export interface ThreadServiceOptions {
  readonly threadHost: ThreadHost;
  /** 每个线程的启动载荷（资产 SAB/树容器）；由线程服务持有，不经过子运行时。 */
  readonly boot: unknown;
  /** 造一对端口（浏览器 `new MessageChannel()`；单测用 Node MessageChannel）。 */
  readonly createPortPair: () => ThreadServicePortPair;
  /** 包 user lane 的宿主端（NodeMessagePort 形状）。 */
  readonly wrapPort: (native: unknown) => NodeMessagePort;
  /** 在 Broker 注册线程的 capability lane（`local` 端）。 */
  readonly attachCapabilityLane: (local: unknown, realm: number) => void;
  /** 每条线程独立的 fd realm（与子运行时/其它线程隔离）。 */
  readonly nextRealm: () => number;
  /** 往子运行时的控制端口发消息（thread-spawn-ok/exit/error）。 */
  readonly postToChild: (message: unknown, transfer?: readonly unknown[]) => void;
  readonly onLog?: (message: string) => void;
}

export interface ThreadService {
  /** 处理子运行时的控制帧；认领的返回 true。 */
  handleMessage(message: unknown): boolean;
  dispose(): void;
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** 端口转移列表：把 NodeMessagePort 包装还原成原生端口（未知值原样保留）。 */
const nativePorts = (ports: readonly unknown[] | undefined): unknown[] =>
  (ports ?? []).map((port) => {
    const candidate = port as Partial<NodeMessagePort>;
    return typeof candidate?.transferHandle === "function" ? candidate.transferHandle() : port;
  });

export function createThreadService(options: ThreadServiceOptions): ThreadService {
  const onLog = options.onLog ?? (() => {});
  const threads = new Map<number, HostThread>();

  const host: RemoteThreadHost = createRemoteThreadHost({
    postToChild: options.postToChild,
    onLog,
    spawnThread: (request: RemoteThreadSpawn): RemoteThreadHandle => {
      const realm = options.nextRealm();
      const capabilityLane = options.createPortPair();
      options.attachCapabilityLane(capabilityLane.local, realm);
      const userLane = options.createPortPair();
      const userLocal = options.wrapPort(userLane.local);

      const thread = options.threadHost.spawn({
        filename: request.filename,
        ...(request.eval === true ? { eval: true } : {}),
        workerData: request.workerData,
        ...(request.name === undefined ? {} : { name: request.name }),
        ...(request.environment === undefined ? {} : { environment: request.environment }),
        boot: options.boot,
        ports: [capabilityLane.remote],
      });
      threads.set(thread.threadId, thread);
      // 线程 → 子运行时：原样转发（端口保持转移语义）。
      thread.onMessage((data, ports) => {
        userLocal.postMessage(data, nativePorts(ports));
      });
      // 子运行时 → 线程：user lane 的 native 端口放进 transfer list。
      userLocal.on("message", (value, ports) => {
        thread.postMessage(value, nativePorts(ports));
      });
      thread.onExit(() => {
        threads.delete(thread.threadId);
      });

      return {
        threadId: thread.threadId,
        port: userLane.remote,
        onExit: (listener) => {
          thread.onExit((exit) => listener(exit.code));
        },
        onError: (listener) => {
          thread.onError((error) => listener(error.message));
        },
        terminate: (code = 1) => {
          thread.terminate(code);
        },
      };
    },
  });

  return {
    handleMessage: (message) => host.handleMessage(message),
    dispose: () => {
      host.dispose();
      for (const thread of threads.values()) thread.terminate(1);
      threads.clear();
    },
  };
}
