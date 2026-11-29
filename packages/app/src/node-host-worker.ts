/**
 * 子 Node 运行时 Worker 入口（薄壳）：转 scope、注入 capability 客户端工厂，再按 boot 帧的
 * channels 安装平台扩展。运行时内容与帧协议在 `@dshweb/node-runtime` 的 `runtime-host.ts`；
 * 入口保持薄是因为 Vite 对 worker 入口的 `new Worker(new URL(...))` 字面量要求很硬。
 *
 * 平台差异全部在 `runtime-extensions.ts` 里以 `RuntimeExtension` 声明（网络 /
 * node-addon-system / worker_threads / pty），这里只负责把它们装进运行时。
 */
import {
  installRuntimeExtensions,
  startRuntimeChild,
  type RuntimeMessageEndpoint,
} from "@dshweb/node-runtime";
import {
  attachDshCapabilityClient,
  SYNC_DATA_BYTES_SUB,
  type DshCapabilityClient,
} from "@dshweb/runtime/capability/dsh-client";
import { createDshRuntimeExtensions } from "./runtime-extensions.ts";

interface WorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

const scope = self as unknown as WorkerScope;

/** DSH 安装树固定挂载点（与 boot 帧 features 的别名目标一致）。 */
const TREE_MOUNT = "/opt/dsh";
const DSH_SCOPE = "@deepseek-ai";

/**
 * 子进程自己的 capability 客户端（boot 帧 `capPort` 接上后就绪）。
 *
 * 网络没有独立控制通道：capd 的 `tcp-*` 本来就是控制端口上的 JSON，直接走这个客户端；
 * 数据面由 `openData(token)` 经 Broker 转交给 VM。
 */
let capabilityClient: DshCapabilityClient | null = null;

/**
 * 再起一个自己（嵌套子运行时）。
 *
 * **这条字面量必须写在本文件里**。Vite 8 判断"worker 入口创建自己"时走
 * `isWorker && bundleChain.at(-1) === cleanUrl(id)` → 返回 `self.location.href`；
 * 如果自引用写在别的文件（比如 host-worker.ts），构建会把本入口当作它的依赖递归
 * 打包，报 `Circular worker imports detected`（fork 出的子孙必踩）。
 * chunk 按入口缓存，N 个子 Worker 共用同一份脚本，不会重复打包。
 */
function spawnWorker(): RuntimeMessageEndpoint {
  return new Worker(new URL("./node-host-worker.ts", import.meta.url), {
    type: "module",
    name: "dshweb-node-host",
  }) as unknown as RuntimeMessageEndpoint;
}

startRuntimeChild({
  scope,
  spawnWorker,
  capabilityFromPort: (port, dataBytes, realm) => {
    // 所有子进程共用同一个 capability lane 大小（由 RuntimeHostOptions 决定）；这里
    // 只是壳层适配：node-runtime 不依赖 runtime 包，所以把 SAB 交给 runtime 的客户端建。
    // 没收到 capLaneBytes 时退回 1 MiB（boot 帧没带该字段时的默认值）。
    const client = attachDshCapabilityClient(port as unknown as MessagePort, {
      dataBytes: dataBytes ?? SYNC_DATA_BYTES_SUB,
      ...(realm === undefined ? {} : { realm }),
    });
    capabilityClient = client;
    return client;
  },
  wire: ({ runtime, loader, fs, channels, network }) => {
    const log = (message: string): void => console.log(`[node-host] ${message}`);
    const extensions = createDshRuntimeExtensions({
      runtime,
      channels,
      ...(capabilityClient === null ? {} : { capabilityClient }),
      ...(network === undefined ? {} : { network }),
      treeMount: TREE_MOUNT,
      dshScope: DSH_SCOPE,
      log,
    });
    installRuntimeExtensions(
      {
        registerVirtual: (specifier, exports) => loader.registerVirtual(specifier, exports),
        channels,
        fs,
        process: runtime.process,
        require: runtime.require,
        activity: runtime.activity,
        log,
      },
      extensions,
    );
  },
});
