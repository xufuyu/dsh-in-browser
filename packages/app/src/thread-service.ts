/**
 * 子运行时的线程服务（宿主侧，跑在 host-worker 里）。
 *
 * 子运行时（node-host-worker）里的 `new Worker(...)` 发控制帧过来，这里用 `ThreadHost`
 * 起真浏览器线程（`node-thread-worker` 入口）：
 *  - boot 资产（lib SAB / 树容器 SAB）由本服务持有并直接给线程；
 *  - 每条线程一条独立 capability lane（Broker 注册）+ 独立 fd realm；
 *  - user lane 一端转移给子运行时，消息双向直连，本服务只做生命周期。
 */
import {
  browserMessagePortEndpoint,
  browserWorkerThreadEndpoint,
  createNodeMessagePort,
  createThreadService,
  ThreadHost,
  type BrowserMessagePortLike,
  type BrowserWorkerLike,
  type ThreadService,
} from "@dshweb/node-runtime";

export interface DshThreadServiceAssets {
  readonly index: unknown;
  readonly nodeLib: SharedArrayBuffer | Uint8Array;
  readonly tree: SharedArrayBuffer | Uint8Array;
}

export interface DshThreadServiceOptions {
  readonly assets: DshThreadServiceAssets;
  /** 树挂载点（boot 里的 tree.mountPath）。 */
  readonly mountPath: string;
  /** 在 Broker 上注册一条独立的 capability lane。 */
  readonly attachClient: (clientId: string, port: MessagePort) => void;
  readonly detachClient?: (clientId: string) => void;
  readonly onLog?: (message: string) => void;
}

export interface DshThreadService {
  /** 把子运行时的 "threads" 控制通道挂到这个服务上（就在 createChannel 里调用）。 */
  attach(channelLocal: MessagePort): void;
  dispose(): void;
}

/** 线程 realm 与 `MAX_FD_TAG=254` 对齐：200 起，避免与子进程的 tag 相撞。 */
const REALM_FIRST = 200;
const REALM_LAST = 250;

export function createDshThreadService(options: DshThreadServiceOptions): DshThreadService {
  const onLog = options.onLog ?? (() => {});
  let realm = REALM_FIRST;
  let laneSeq = 0;
  const laneIds = new Set<string>();
  const host = new ThreadHost({
    spawn: (init) => {
      const worker = new Worker(new URL("./node-thread-worker.ts", import.meta.url), {
        type: "module",
        name: init.workerName ?? init.name,
      });
      return browserWorkerThreadEndpoint(worker as unknown as BrowserWorkerLike);
    },
    environment: () => ({ cwd: "/", env: {}, execArgv: [], pid: 1, hostId: "host-worker" }),
    onLog,
    /** 与 Node 的默认线程上限无关：这是宿主侧的保护阈值（计划要求 64）。 */
    maxThreads: 64,
  });

  let service: ThreadService | null = null;
  let channelLocal: MessagePort | null = null;

  return {
    attach(local) {
      channelLocal = local;
      service = createThreadService({
        threadHost: host,
        boot: {
          assets: { index: options.assets.index, nodeLib: options.assets.nodeLib },
          tree: { mountPath: options.mountPath, volume: options.assets.tree },
        },
        createPortPair: () => {
          const channel = new MessageChannel();
          return { local: channel.port1, remote: channel.port2 };
        },
        wrapPort: (native) =>
          createNodeMessagePort(browserMessagePortEndpoint(native as BrowserMessagePortLike)),
        attachCapabilityLane: (laneLocal, laneRealm) => {
          const clientId = `thr:${String(++laneSeq)}:${String(laneRealm)}`;
          laneIds.add(clientId);
          options.attachClient(clientId, laneLocal as MessagePort);
        },
        nextRealm: () => {
          const value = realm;
          realm = realm >= REALM_LAST ? REALM_FIRST : realm + 1;
          return value;
        },
        postToChild: (message, transfer = []) => {
          local.postMessage(message, transfer as Transferable[]);
        },
        onLog,
      });
      local.onmessage = (event: MessageEvent<unknown>) => {
        service?.handleMessage(event.data);
      };
      local.start?.();
    },
    dispose() {
      service?.dispose();
      host.dispose();
      if (channelLocal !== null) {
        try {
          channelLocal.close();
        } catch {
          // 已关闭。
        }
      }
      if (options.detachClient !== undefined) {
        for (const clientId of laneIds) options.detachClient(clientId);
      }
      laneIds.clear();
    },
  };
}
