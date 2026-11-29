/**
 * 页面主线程 ↔ VM worker 的消息协议。
 *
 * kernel 不能跑在页面主线程（CPU 空闲等待用 `Atomics.wait`，会冻住 UI），所以它在 dedicated
 * worker 里；主线程只起 worker、转发进度与能力请求。DSH 的 JS 在浏览器 Worker 里原生执行，
 * 文件通过 capability 通道回 guest；二进制一律 `ArrayBuffer` + transfer。
 * 运行时资产（树容器 + Node 库）由页面 fetch 一次、放进 SAB 发给两个 Worker，形状在文件末尾。
 */
import type { LibIndex } from "@dshweb/node-runtime";

/** 主线程 → VM worker。 */
export type MainToWorker =
  /**
   * 起机器。没有镜像参数：`/opt/dsh` 的只读树由 VM worker 自己取宿主容器并挂成 9p
   * （capd 与 boot.sh 都在树里）。
   *
   * 没有快照、没有密钥：这台机器是可丢弃的，持久状态只在数据盘上。
   */
  | {
      readonly type: "start";
      readonly memoryMiB: number;
      readonly cpus: number;
      /** 数据盘模式；第二个标签页应传 `snapshot`，避免两个标签页同时写同一块 IndexedDB 盘。 */
      readonly dataDiskMode?: "persistent" | "snapshot";
      /** 数据盘大小（MiB）。默认 512；只在新建或扩容时生效。 */
      readonly dataDiskSizeMiB?: number;
      /** 网络配置；缺省为关闭。只服务 guest 里的命令（curl/apk 等）。 */
      readonly network?: {
        readonly mode: "off" | "wisp";
        readonly servers?: readonly string[];
        /** 没有 wisp 时的明文 HTTP 回退（host → baseURL，unkernel `fetchRoutes`）；只有 HTTP:80。 */
        readonly routes?: Readonly<Record<string, string>>;
        /** DoH JSON endpoint；undefined → 默认 AliDNS，`"off"` 关闭。 */
        readonly doh?: string;
      };
    }
  /** 在 guest 里跑一条 shell 命令（调试用；`session.ts` 的 `Machine.exec` 走这里）。 */
  | { readonly type: "exec"; readonly id: number; readonly command: string }
  /**
   * 采一次机器指标（设置页的监控面板用）。
   *
   * VM Worker 侧合并两类数据：`vm.stats()` 的宿主计数（块 I/O、网络、vsock、JIT），
   * 以及一次 guest `/proc` 采样（CPU 繁忙度、内存、/data 用量）。同一时刻只允许
   * 一个采样在飞，1.5 s 内的重复请求直接复用上一次结果 —— 设置页轮询和别的面板
   * 同时打开时不会把 guest 的 `sh` 打爆。
   */
  | { readonly type: "metrics"; readonly id: number }
  /**
   * 在 guest 里起 DSH 进程（`/run/kw/bin/dsh` host command）。
   *
   * DSH 必须是 guest 进程表里的一员（`ps` 可见、pid 与 runtime 的 `process.pid` 一致、
   * guest `kill <pid>` 能停它），所以由 VM 用 guest 身份 spawn；页面只发这条消息，DSH Worker
   * supervisor 收到该进程的 start 帧后才 spawn runtime-host 子运行时。
   */
  | { readonly type: "dsh-spawn"; readonly id: number; readonly args: readonly string[] }
  /**
   * 页面收到 `guest-open-path` 后的回执。
   *
   * `xdg-open` host command 在 guest 里是**同步等待**的：没有回执就不知道页面有没有把请求
   * 交给 DSH 前端。失败必须带原因（`ok:false`），命令以退出码 4 + stderr 结束，不能静默成功。
   */
  | {
      readonly type: "open-path-result";
      readonly id: number;
      readonly ok: boolean;
      readonly error?: string;
    }
  /** 试连一个 guest 端口，只看成不成（调试用）。 */
  | { readonly type: "connect-probe"; readonly id: number; readonly port: number }
  /**
   * 预览路由（`/proxy/<port>`）的 guest 后端：向 guest 的 `127.0.0.1:<port>` 发一条
   * HTTP/1.1 请求，响应经 `channel` 流式回给页面。
   *
   * 为什么每条请求一条 MessagePort 而不是复用一条大通道：响应是长流（SSE/下载），
   * 背压（`more`/`cancel`）必须按请求表达；端口随请求生灭，SW 侧天然无状态。
   * 页面 relay 把 SW 的 head/chunk/end 与这条端口的帧一一对应，见
   * {@link PreviewFetchFrame} / {@link PreviewFetchReply}。
   */
  | {
      readonly type: "preview-fetch";
      readonly id: number;
      readonly port: number;
      readonly method: string;
      /** 路径 + 查询串（例如 `/api/session?x=1`），由 relay 从 `/proxy/<port>` 后面剥出来。 */
      readonly path: string;
      readonly headers: readonly (readonly [string, string])[];
      readonly body?: ArrayBuffer;
      /** VM → 页面的回复口；请求结束（end/error）后 VM 侧关闭。 */
      readonly channel: MessagePort;
    }
  /**
   * 预览路由的 guest WebSocket 后端：借一条到 guest `127.0.0.1:<port>` 的**原始 TCP**
   * 连接（capd 的 TCP 数据面，与 `preview-fetch` 完全同一条管道），之后页面的
   * `/proxy-ws.js` 在字节流上自己完成 RFC 6455 握手与帧编解码。
   *
   * 帧编解码不在 VM 侧重做一份：VM 只借连接，握手状态机留给页面。
   */
  | {
      readonly type: "preview-connect";
      readonly id: number;
      readonly port: number;
      readonly channel: MessagePort;
    }
  /** 关掉机器。 */
  | { readonly type: "stop" }
  /**
   * 接一条 capability 专用端口。
   *
   * 页面把 MessageChannel 的一端交给 VM worker；另一端由 Broker/DSH Worker
   * 持有。之后 VM worker 只在这条端口上收发能力请求，不经过主线程。
   */
  | { readonly type: "cap-port"; readonly port: MessagePort }
  /**
   * 接一条 guest 命令专用的直连端口（VM Worker ↔ DSH Worker，页面只转端口）。
   *
   * 为什么不让 Broker 转：guest 命令的 stdout 是"guest 收下才 resolve"的流式数据，
   * 与 capability 的请求/响应语义不同；而且 Broker 是同步 SAB lane 的单职责通道，
   * 把命令帧塞进去会和文件调用互相拖住。页面建一条 MessageChannel，两端分别交给
   * 两个 Worker 后就不再参与。
   *
   * 这条端口上跑 {@link GuestCommandFrame}（v1 只有 `kind:"cmd"`：guest 里的
   * `node` 命令 → DSH Worker 的 runtime-host 子 Worker）。
   */
  | { readonly type: "cmd-port"; readonly port: MessagePort }
  /** 把 guest 的脏页刷盘（pagehide 的 best-effort）。 */
  | { readonly type: "sync" }
  /**
   * 页面统一投递的运行时资产（树容器 + Node 库）；VM Worker 用它做 9p 的数据源。
   * 形状与 DSH Worker 收到的完全一致，见文件末尾 {@link PageAssetsMessage}。
   *
   * 这条消息**不是**机器命令：它由页面在创建 Worker 后单独投递，DSH Worker 也收同一份。
   */
  | PageAssetsMessage;

/** VM worker → 主线程。 */
export type WorkerToMain =
  /** 启动进度。`phase` 是给人看的阶段名，`detail` 是可选细节。 */
  | { readonly type: "progress"; readonly phase: string; readonly detail?: string }
  /**
   * 诊断日志（默认关闭；页面按需订阅后转发给调试代码或单测）。
   *
   * Worker 里的 VM 是黑盒：页面只能看到"卡住"，看不到"请求到了 worker / 连接建不起来 /
   * 响应头多久到"，而 Worker 自己的 `console` 在 Playwright 与 DevTools 里都不一定看得到。
   */
  | { readonly type: "log"; readonly message: string }
  /**
   * guest 里的程序请求"打开一个路径"（`xdg-open` host command）。
   *
   * 页面负责把它转给 DSH 前端的文件编辑器（同源 iframe 的 postMessage），并用
   * `open-path-result` 回执；`id` 把两者对上。
   */
  | { readonly type: "guest-open-path"; readonly id: number; readonly path: string }
  /** 一条 shell 命令的结果（`vm.exec`，调试用）。 */
  | {
      readonly type: "exec-result";
      readonly id: number;
      readonly stdout: string;
      readonly stderr: string;
      readonly code: number | null;
      readonly error?: string;
    }
  /**
   * `dsh-spawn` 的结果。`ok` 时 `pid` 是 guest 进程号（= DSH runtime 的 `process.pid`，
   * 也是 `/run/kw/bin/dsh` wrapper 的 pid）；失败 `message` 带真实原因。
   */
  | {
      readonly type: "dsh-spawn-result";
      readonly id: number;
      readonly ok: boolean;
      readonly pid?: number;
      readonly message?: string;
    }
  /** 试连一个 guest 端口的结果：`ok` 或真实错误。 */
  | {
      readonly type: "connect-probe-result";
      readonly id: number;
      readonly ok: boolean;
      readonly detail: string;
    }
  /**
   * 机器就绪：guest 里的 capability server 已经在监听。
   *
   * `capabilityPort` 来自启动器打出的结构化 ready 行。页面不能再用固定端口猜。
   */
  | {
      readonly type: "ready";
      readonly ms: number;
      readonly path: "boot";
      /** guest 里 capability server 的监听端口，给 Worker/Broker 用。 */
      readonly capabilityPort: number;
      /**
       * capd TCP 桥数据面的 vsock 端口（ready 行里 `dataPort` 透传）。
       *
       * `undefined` = 启动器/capd 没给这个字段（此时 `net.Server.listen`/`net.connect` 会
       * 诚实报"数据面没就绪"，而不是假装成功）。
       */
      readonly tcpDataPort?: number;
      /** 数据盘是否真的在 IndexedDB 里（false 表示降级为内存盘）。 */
      readonly dataDiskPersistent?: boolean;
      /** 数据盘身份（诊断用）。 */
      readonly dataDiskIdentity?: string;
      /** 数据盘实际大小（MiB；模板本身可能有下限，因此不一定等于请求值）。 */
      readonly dataDiskSizeMiB?: number;
      /** 为什么不是持久盘（另一个标签页持有、IndexedDB 不可用等）。 */
      readonly dataDiskNotice?: string;
      /** 内核**实际**拿到的内存（MiB）：可能因分配失败回退，不等于请求值。 */
      readonly memoryMiB?: number;
      /** 内核**实际**跑在几个 CPU 上（SMP 不可用时会退回 1）。 */
      readonly cpus?: number;
    }
  /** 起不来。`message` 必须是**真实原因**，不要包装。 */
  | { readonly type: "failed"; readonly message: string }
  /**
   * guest 里的能力进程退出了（运行期崩溃，或启动阶段没起来）。
   *
   * `code` 是真实退出码；`null` 表示被信号终止或状态未知。`message` 是可直接展示的
   * 原因（退出码/信号），`tail` 是退出前的输出尾部 —— 页面必须把它显示出来，只打一条
   * console 会让用户对着白屏猜。
   */
  | {
      readonly type: "guest-exit";
      readonly code: number | null;
      readonly message: string;
      readonly tail: string;
    }
  /** `sync` 的结果。 */
  | { readonly type: "synced"; readonly ms: number }
  /** `sync` 失败；页面应如实记录，但不要因此把整台机器判死。 */
  | { readonly type: "sync-error"; readonly message: string }
  /** `metrics` 的结果；`error` 非空时 `metrics` 缺省（采样失败要如实报原因）。 */
  | {
      readonly type: "metrics-result";
      readonly id: number;
      readonly metrics?: VmMetrics;
      readonly error?: string;
    };

/**
 * 一次机器指标采样。
 *
 * `kernel` 是宿主侧（unkernel）的计数，任何时刻都有；`guest`/`disk` 来自 guest 的
 * `/proc` 与 `df`，采不到时为 null 并把原因放进 `error` —— 监控面板宁可显示"未采样"，
 * 也不要把 0 当成真实值。
 */
export interface VmMetrics {
  /** 采样完成时间（页面时钟，Date.now()）。 */
  readonly timestamp: number;
  readonly kernel: {
    /** 内核启动至今的毫秒数（unkernel 自己量的，不是页面存活时间）。 */
    readonly uptimeMs: number;
    /** 实际 CPU 数。 */
    readonly cpus: number;
    /** 实际分配的内存（MiB）。 */
    readonly memoryMiB: number;
    readonly switches: number;
    readonly idles: number;
    readonly yields: number;
  };
  readonly guest: {
    /** CPU 繁忙百分比（0–100）；两次采样差值，第一次是开机以来均值。 */
    readonly cpuBusyPct: number | null;
    readonly memoryTotalMiB: number | null;
    readonly memoryUsedMiB: number | null;
    /** `/data` 的总量与已用量（MiB）。 */
    readonly diskTotalMiB: number | null;
    readonly diskUsedMiB: number | null;
    /** guest 采样是否成功；false 时上面几个字段为 null，`error` 给原因。 */
    readonly sampled: boolean;
    readonly error: string | null;
  };
  /** 块设备 I/O 累计计数（宿主侧）。 */
  readonly block: {
    readonly reads: number;
    readonly writes: number;
    readonly readBytes: number;
    readonly writeBytes: number;
  };
  /** 网络累计计数；没有网卡时为 null。 */
  readonly net: {
    readonly rx: number;
    readonly tx: number;
    readonly tcpOpened: number;
    readonly dns: number;
  } | null;
  /** vsock 连接计数。 */
  readonly vsock: {
    readonly open: number;
    readonly accepted: number;
    readonly connected: number;
  } | null;
  /** guest 里 DSH 进程的 pid（没有启动时为 null）。 */
  readonly dshPid: number | null;
}

/** Broker → VM：一条到 guest capability server 的帧请求。 */
export interface CapabilityRequest {
  readonly type: "cap-request";
  readonly id: number;
  /** 已编码的 `capability/wire.ts` request 帧（二进制，含 op/meta/body）。 */
  readonly frame: ArrayBuffer;
}

/** VM → Broker：capability server 的二进制 response 帧（原样转发，不解析）。 */
export type CapabilityResponse =
  | {
      readonly type: "cap-response";
      readonly id: number;
      readonly frame: ArrayBuffer;
    }
  | { readonly type: "cap-error"; readonly id: number; readonly message: string };

// capd TCP 桥的数据面。
//
// 控制面复用上面的 capability 通道（`tcp-connect`/`tcp-listen`/`tcp-accept` 等 op）。
// 数据面在 capd 的**第二个 vsock 端口**上：运行时拿到 token 后连上去、首帧写
// `token\n`、收到 `OK\n` 之后同一连接就是原始字节流。只有 VM Worker 能连 vsock，
// 所以运行时先把自己的一条 MessagePort（`MessageChannel` 的一端）交给 Broker，
// Broker 只做一次**端口转交**给 VM Worker；之后字节在两个端点之间直接走，不经过
// Broker、也不经过页面主线程。
//
// 不让 Broker 转字节：能力通道是同步 SAB lane + 请求/响应语义，长连接的原始字节流
// 会把两条 lane 的时序搅在一起（一个 SSE/大文件就会饿死 fs 调用）。

/** Broker → VM：打开一条 capd TCP 数据面连接（token 来自 `tcp-connect`/`tcp-accept`）。 */
export interface NetOpenRequest {
  readonly type: "net-open";
  /** 请求方自增 id（只用于日志/诊断；数据面帧不带 id）。 */
  readonly id: number;
  /** capd 给的明文 token（不是凭证；TTL 10 s）。 */
  readonly token: string;
  /** 运行时侧的数据面端点。VM 直接把 vsock 字节流与它双向管道。 */
  readonly port: MessagePort;
}

/**
 * 一条 capd 数据面连接上的帧（运行时 ↔ VM Worker，走上面转交的 MessagePort）。
 *
 * 背压是**信用窗口**：两个方向都最多 `NET_DATA_WINDOW` 字节"已发未确认"，收到
 * `credit` 才继续发下一块。这样慢的一端（浏览器 Worker 的事件循环 / guest 的
 * socket 发送缓冲）会一路把压力传回 capd 的 splice 线程，不会在内存里无限攒。
 */
export type NetDataFrame =
  /** VM → 运行时：vsock 连上了（此后才是数据）。 */
  | { readonly t: "open-ok" }
  /** VM → 运行时：建连失败（没有 dataPort / vsock 不可用 / 5 s 超时）。 */
  | { readonly t: "open-error"; readonly code?: string; readonly message: string }
  /** 双向：一块原始字节（`ArrayBuffer` 一律 transfer）。 */
  | {
      readonly t: "data";
      readonly data: ArrayBuffer;
      /** 诊断：发送端逐帧递增的序号（丢帧时接收端能立刻发现，不静默错位）。 */
      readonly seq?: number;
      /** 诊断：本帧字节数（与 `data.byteLength` 对照，检测 transfer/截断）。 */
      readonly len?: number;
    }
  /** 双向：消费了 `bytes` 字节，放行下一块（信用窗口）。 */
  | { readonly t: "credit"; readonly bytes: number }
  /** 运行时 → VM：写端 FIN（`socket.end()`）；反向仍可继续收。 */
  | { readonly t: "end" }
  /** 双向：连接结束（对端 EOF 之后仍可能先来 `end`；`close` 表示彻底释放）。 */
  | { readonly t: "close" }
  /** VM → 运行时：socket 出错/被复位，带真实 errno 名。 */
  | { readonly t: "error"; readonly code?: string; readonly message: string };

/**
 * 同一条 capd 数据面连接的信用窗口（字节）。
 *
 * 256 KiB 覆盖一条 vsock 往返在途的数据，又远小于"大文件不背压会攒出的量"；
 * 与 `capd` 的 splice 块（64 KiB）搭配时最多 4 块在途。
 */
export const NET_DATA_WINDOW = 256 * 1024;

// 预览路由：页面 relay ↔ VM Worker 的 guest 后端。
//
// 页面 relay 把 `/proxy/<port>/<path>` 交给 VM Worker，VM Worker 用 `guestFetch`
// （AF_VSOCK 上的原始 HTTP/1.1）或一条原始字节连接把它送到 guest 里真实监听的进程。

/** 页面 relay 发起一条预览 guest HTTP 请求的参数（`Machine.openPreviewFetch` 用）。 */
export interface PreviewFetchRequest {
  readonly port: number;
  readonly method: string;
  /** 路径 + 查询串（从 `/proxy/<port>` 后面剥出来，以 `/` 开头）。 */
  readonly path: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body?: ArrayBuffer;
}

/**
 * VM → 页面的预览响应帧（一条 `preview-fetch` 一条 MessagePort）。
 *
 * 流控与 SW↔页面那条协议同构：页面先不设上限地等 `head`（60 s 超时在 SW 侧），
 * 收到后每 post 一个 `more` 才允许 VM 再发一块，保证内存里不会攒下整个大文件。
 */
export type PreviewFetchFrame =
  | {
      readonly t: "head";
      readonly status: number;
      readonly statusText: string;
      readonly headers: readonly (readonly [string, string])[];
    }
  /** 一块响应体（`ArrayBuffer` 一律 transfer）。 */
  | { readonly t: "chunk"; readonly data: ArrayBuffer }
  | { readonly t: "end" }
  /** 真实错误（连不上、超时、协议坏）；页面把它转成 SW 的 502 文案。 */
  | { readonly t: "error"; readonly message: string };

/**
 * 页面 → VM 的预览响应流控：`more` 放行一块，`cancel` 中止整条请求，`ping` 是存活心跳。
 *
 * `ping` 不是可选的礼貌：`MessagePort` 的对端关闭时 `postMessage` 是**静默丢弃**（规范里
 * targetPort 为 null 就直接 return，不抛错），所以 VM 侧无法从"发送失败"得知页面已经走了。
 * 页面每 15 s 打一拍；VM 侧 5 min 收不到任何帧才按"消费者已消失"收掉连接（阈值要留出后台
 * 标签页的定时器节流：隐藏页面里的 15 s 定时器会被压到 1 分钟一次）。没有这一层，被放弃的
 * SSE/大响应会永久占住每端口 6 条的连接池，只有重建 Worker（硬刷新）才能恢复。
 */
export type PreviewFetchReply =
  { readonly t: "more" } | { readonly t: "cancel" } | { readonly t: "ping" };

/**
 * 页面 ↔ VM 的 guest 原始连接帧（一条 `preview-connect` 一条 MessagePort）。
 *
 * 双向字节流：页面写（WS 握手/掩码帧），guest 写（101/未掩码帧）。`close` 后端口关闭。
 */
export type PreviewSocketFrame =
  | { readonly t: "data"; readonly data: ArrayBuffer; readonly seq?: number }
  | { readonly t: "close" }
  /**
   * 页面心跳（VM 只用来判断"消费者还在"，见 `PREVIEW_PEER_TIMEOUT_MS`）。
   *
   * 与 `PreviewFetchReply` 的 `ping` 同一个理由：`MessagePort` 对端消失后 `postMessage`
   * 静默丢弃，VM 没有别的办法知道这条 WS 背后的页面已经没了；少了它，一条被放弃的
   * WebSocket 会永久占着 guest 里的一条 TCP 连接和 capd 的 splice 线程。
   */
  | { readonly t: "ping" }
  /** 连接建立失败/被对端复位：`message` 是真实原因。 */
  | { readonly t: "error"; readonly message: string };

// 页面 → Worker 的运行时资产（VM Worker 与 DSH Worker 共用）。

/**
 * 页面取回、可跨 Worker 共享的运行时资产。
 *
 * 二进制放在 `SharedArrayBuffer` 里：`postMessage` 的结构化克隆对 SAB 是
 * **按引用共享**，两个 Worker 看到同一块内存 —— 33 MB 的树只下载一次、只占一份。
 * 注意 SAB 不能放进 `transfer` 列表（会 `DataCloneError`）；也不需要，不 transfer
 * 就已经是共享的。
 */
export interface PageRuntimeAssets {
  /** `node-runtime/index.json` 的解析结果；很小，直接按值克隆（不是 SAB）。 */
  readonly index: LibIndex;
  /** `node-runtime/node-lib.bundle` 的字节（Node 自己的 lib 源码）。 */
  readonly nodeLib: SharedArrayBuffer;
  /** `images/dsh-tree.bin` 的字节（`DSHTREE1` 容器）。 */
  readonly tree: SharedArrayBuffer;
  /** rustls wasm（可选；缺失时 node:tls 保持不可用）。 */
  readonly tlsWasm?: SharedArrayBuffer;
}

/**
 * 页面 → Worker 的运行时资产消息。
 *
 * 先发 `page-assets-pending`：Worker 一启动就要树和 Node 库，而页面这时才开始下载
 * （树 33 MB）。Worker 必须能区分"有页面在投递，等它的 SAB"（只下载一次）和"没有页面，
 * 自己 fetch"（探针/单测）；没有 pending 就只能猜超时，猜短了会和页面重复下载 33 MB。
 */
export type PageAssetsMessage =
  | { readonly type: "page-assets-pending" }
  | ({ readonly type: "page-assets" } & PageRuntimeAssets)
  | {
      /** 页面自己都没取到（HTTP 失败/超时）；Worker 按"没有资产"处理，走各自的 fetch fallback。 */
      readonly type: "page-assets-failed";
      readonly message: string;
    };

/** Worker 全局消息口的最小形状：资产通道自己注册 listener，不抢 `onmessage` 的所有权。 */
export interface PageMessageScope {
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

export interface PageAssetsReceiver {
  /**
   * 页面投递的资产。`null` = 没有页面投递（探针/单测），调用方自己 fetch。
   * 只在启动期 await 一次；之后再来的资产消息不会改变结果。
   */
  readonly assets: Promise<PageRuntimeAssets | null>;
}

export interface PageAssetsReceiverOptions {
  /**
   * 页面投递失败时的回调（参数是页面侧的真实错误）。
   *
   * 只做诊断：资产仍按"没有"处理，调用方照常走 fallback fetch —— 这样才能拿到
   * Worker 所在位置的真实错误（例如树的 404 会提示先跑 `pnpm image:blob`）。
   */
  readonly onPageFailure?: (message: string) => void;
}

/**
 * 判定"没有页面"的宽限：页面在 `new Worker` 后同步发 pending，正常情况下消息任务
 * 一定先于这个定时器被派发。留 1.5 s 是给冷启动（dev 下 Worker 的模块图要逐个拉，
 * 慢机器上首帧可能超过 500 ms）；没有页面的调用方只是多等这一会儿。
 */
const PAGE_ASSETS_ANNOUNCE_GRACE_MS = 1500;
/** 已宣布投递后的等待上限：只防"页面脚本死了/消息丢了"的死等，正常路径不会触发。 */
const PAGE_ASSETS_DELIVERY_TIMEOUT_MS = 5 * 60_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * 创建 Worker 侧的资产接收器。
 *
 * 用法：Worker 启动时 `const receiver = createPageAssetsReceiver(scope)`，然后在需要
 * 树/Node 库的地方 `await receiver.assets`。页面没投递时返回 `null`，调用方走 **fetch
 * fallback**（探针、单测、没有页面的 Worker 都靠它）。
 */
export function createPageAssetsReceiver(
  scope: PageMessageScope,
  options: PageAssetsReceiverOptions = {},
): PageAssetsReceiver {
  let announceSeen = false;
  let resolveAnnounce: (() => void) | null = null;
  const announced = new Promise<void>((resolve) => {
    resolveAnnounce = resolve;
  });
  let settle: ((assets: PageRuntimeAssets | null) => void) | null = null;
  const delivered = new Promise<PageRuntimeAssets | null>((resolve) => {
    settle = resolve;
  });

  const markAnnounced = (): void => {
    announceSeen = true;
    resolveAnnounce?.();
    resolveAnnounce = null;
  };

  scope.addEventListener("message", (event) => {
    const message = event.data as PageAssetsMessage | null | undefined;
    switch (message?.type) {
      case "page-assets-pending":
        markAnnounced();
        return;
      case "page-assets":
        // 顺序上 pending 在先，但这里不依赖它：直接送资产也算"页面在投递"。
        markAnnounced();
        settle?.({
          index: message.index,
          nodeLib: message.nodeLib,
          tree: message.tree,
          ...(message.tlsWasm === undefined ? {} : { tlsWasm: message.tlsWasm }),
        });
        settle = null;
        return;
      case "page-assets-failed":
        // 页面取失败时不要把它的错误当最终错误：让调用方走 fallback fetch，
        // 那边的报错（HTTP 状态 / "先跑 pnpm image:blob"）才是各自位置的真相。
        options.onPageFailure?.(message.message);
        settle?.(null);
        settle = null;
        return;
      default:
        return;
    }
  });

  const assets = (async (): Promise<PageRuntimeAssets | null> => {
    // message 事件是宏任务：Worker 顶层启动时，页面同步发的 pending 可能还没派发。
    // 宽限内没等到 = 没有页面在投递，立刻放弃等待、交给 fallback。
    if (!announceSeen) await Promise.race([announced, sleep(PAGE_ASSETS_ANNOUNCE_GRACE_MS)]);
    if (!announceSeen) return null;
    // 已宣布由页面投递：等实际字节。超时只作死锁保护，到时返回 null 让调用方 fallback。
    return await Promise.race([
      delivered,
      sleep(PAGE_ASSETS_DELIVERY_TIMEOUT_MS).then((): null => null),
    ]);
  })();
  return { assets };
}

// guest 命令通道（VM Worker ↔ DSH Worker 直连，页面只转端口）。
//
// flag 解析留在 VM 侧：`-v/--version`、未知 flag、`--inspect` 是 guest 命令自己的 CLI
// 语义，能本地回答的就不占用子 Worker（`node -v` 不进子 Worker 是硬要求）；DSH 侧只收
// "跑脚本"或"跑 -e 源码"两种执行体。

/** guest 命令通道协议版本；两端必须同时升级，不兼容改动必须改它。 */
export const GUEST_COMMAND_VERSION = 1;
/** 单帧 stdout/stderr/stdin 的最大字节数（与 kwtty 的 16 KiB 上限对齐）。 */
export const GUEST_COMMAND_MAX_CHUNK = 16 * 1024;
/** 同时存活的 guest 命令进程上限：一个进程 = 一个子 Worker = 一个线程，不能无限开。 */
export const GUEST_COMMAND_MAX_PROCS = 16;

/**
 * 帧族：
 *
 *  - `cmd`：guest 里的 `node` 命令（VM Worker 的 addCommand handler）；
 *  - `pty`：真 PTY（DSH 的终端面板 → VM Worker 的 `vm.spawn(...,{pty:true})`）。
 *
 * 两族复用同一条页面预建的 VM↔DSH 直连端口，靠 `kind` 区分。**解码方遇到不认识的
 * kind 返回 `null`**，不要当成坏帧。
 */
export type GuestCommandKind = "cmd" | "pty";

/**
 * 执行体：脚本文件，或 `-e/-p` 的源码。
 *
 * `argv` 里的名字由 VM 侧按 Node CLI 语义算好（`-e` 时没有 script 槽位），DSH 侧
 * 原样写进子运行的 `process.argv`，不重复实现一遍 Node CLI。
 */
export type GuestCommandExec =
  | { readonly mode: "script"; readonly script: string }
  | {
      readonly mode: "eval";
      readonly source: string;
      /** `-p/--print`：把表达式的值 inspect 后写到 stdout。 */
      readonly print: boolean;
      /** `--input-type`：`module` 时子运行时写临时 .mjs 走 ESM lowering。 */
      readonly inputType: "commonjs" | "module";
    };

/** VM → DSH：起一个 guest 命令进程。 */
export interface GuestCommandStartFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "start";
  /** VM Worker 进程表 id（同一端口上唯一；退出前不会复用）。 */
  readonly id: number;
  readonly exec: GuestCommandExec;
  /** 子进程的 `process.argv`（`[execPath, ...]`）。 */
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** guest 里的 pid：子运行时 `process.pid` 报它（`node -p process.pid` 应等于 shell 的 `$$` 子进程 pid）。 */
  readonly pid: number;
  readonly uid: number;
  readonly gid: number;
  /**
   * 宿主命令名（`HostCommandContext.name`）。
   *
   * `node` 命令可以代表普通脚本，也可能代表应用主进程；缺省 = 普通 node 命令。
   */
  readonly name?: string;
  /**
   * guest 里父进程的 pid（`/proc/<pid>/stat` 第 4 字段）。
   *
   * 为什么要 VM 侧读：`HostCommandContext` 只给 pid/uid/gid，没有 ppid；而 `process.ppid`
   * 是脚本可观察值（子进程要能报出"我是谁的孩子"）。读不到就缺省（不伪造 0 —— 0 表示
   * 内核，语义会反）。
   */
  readonly ppid?: number;
  /** guest 里的进程组 id（`/proc/<pid>/stat` 第 5 字段）；`process.kill(-pgid)` 用。 */
  readonly pgid?: number;
  readonly isTTY: { readonly stdin: boolean; readonly stdout: boolean; readonly stderr: boolean };
  readonly cols: number;
  readonly rows: number;
}

/** VM → DSH：guest stdin 的一帧。子进程要了（stdin-want）才给，不预读（不偷 typeahead/管道数据）。 */
export interface GuestCommandStdinFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "stdin";
  readonly id: number;
  readonly chunk: ArrayBuffer;
}

/** VM → DSH：guest stdin 结束。 */
export interface GuestCommandStdinEofFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "stdin-eof";
  readonly id: number;
}

/** VM → DSH：guest 进程被杀（Ctrl-C / 管道关闭 / 内核退出）；子 Worker 必须收掉。 */
export interface GuestCommandSignalFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "signal";
  readonly id: number;
  /**
   * 已知信号名（`SIGINT` 等）；`null` = **只知道进程没了**。
   *
   * 通常是 null：guest 侧跑命令的是 kwcmd，它不接信号（`kwcmd.c`：被杀就断开 vsock），
   * VM 侧只看到连接结束，拿不到终止它的信号名。所以 VM 的策略是**先礼后兵**：先发本帧
   * 让 supervisor 对子运行时走优雅关停（`child.kill("SIGTERM")` + `killGraceMs`），宽限后
   * 由 runtime-host terminate（等价 SIGKILL，并记日志）；`cancel` 只用于立刻收掉
   * （start 超时/端口替换/VM 停止）。
   */
  readonly signal: string | null;
  readonly reason?: string;
}

/** VM → DSH：guest 进程已消失，立刻取消；与 signal 的区别是"不必再等礼貌退出"。 */
export interface GuestCommandCancelFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "cancel";
  readonly id: number;
  readonly reason?: string;
}

/**
 * VM → DSH：cmd 端口心跳探测（`id` 固定 0，不属于任何进程）。
 *
 * DSH Worker 整个死掉时 MessagePort 没有 close 事件，VM 侧只能看到一个永远安静的端口，
 * 还在跑的 guest `node` 进程会永久挂着。心跳让 VM 在超时后主动 cancel 全部进程并如实写
 * guest stderr。
 */
export interface GuestCommandPingFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "ping";
  /** 固定 0（心跳不绑进程；保留 id 是为了与其它 cmd 帧共用一套解码约束）。 */
  readonly id: number;
  /** 发送时刻（`Date.now()`）；pong 原样回，便于日志/诊断。 */
  readonly at: number;
}

/** DSH → VM：心跳回执（原样回 `at`）。VM 用"最近一次 pong"判断 DSH Worker 是否还活着。 */
export interface GuestCommandPongFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "pong";
  readonly id: number;
  readonly at: number;
}

/** VM → DSH：guest 已经收下一帧输出，归还窗口（背压：不做无限队列）。 */
export interface GuestCommandCreditFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "credit";
  readonly id: number;
  readonly stream: "stdout" | "stderr";
  readonly bytes: number;
}

export type GuestCommandRequest =
  | GuestCommandStartFrame
  | GuestCommandStdinFrame
  | GuestCommandStdinEofFrame
  | GuestCommandSignalFrame
  | GuestCommandCancelFrame
  | GuestCommandCreditFrame
  | GuestCommandPingFrame;

/** DSH → VM：子进程起来了。 */
export interface GuestCommandStartOkFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "start-ok";
  readonly id: number;
  /**
   * 子运行的 `process.pid`，也就是 **start 帧里那个 guest pid**（不是宿主合成 pid）。
   *
   * VM 侧要靠它做 `ps`/`/proc` 与进程表的核对；宿主合成 pid 只在 spawn 早期有意义，
   * 不能当成进程身份。
   */
  readonly pid: number;
  /** 宿主侧合成的诊断 pid（`RuntimeChild` spawn 时分配）；真正的进程身份是上面的 `pid`。 */
  readonly hostPid?: number;
}

export interface GuestCommandStdoutFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "stdout";
  readonly id: number;
  readonly chunk: ArrayBuffer;
}

export interface GuestCommandStderrFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "stderr";
  readonly id: number;
  readonly chunk: ArrayBuffer;
}

/** DSH → VM：子进程要 stdin（一帧一帧拉，避免把 guest 管道/终端的其余数据吸进来）。 */
export interface GuestCommandStdinWantFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "stdin-want";
  readonly id: number;
  readonly max: number;
}

/** DSH → VM：子进程退出。`signal` 非空时 shell 应得 128+n（由 handler 返回 `{signal}`）。 */
export interface GuestCommandExitFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "exit";
  readonly id: number;
  readonly code: number | null;
  readonly signal: string | null;
}

/** DSH → VM：命令服务起不来/子进程崩溃的真实原因。VM 侧写到 guest stderr 并退 1。 */
export interface GuestCommandErrorFrame {
  readonly v: 1;
  readonly kind: "cmd";
  readonly op: "error";
  readonly id: number;
  readonly message: string;
  readonly code?: string;
}

export type GuestCommandReply =
  | GuestCommandStartOkFrame
  | GuestCommandStdoutFrame
  | GuestCommandStderrFrame
  | GuestCommandStdinWantFrame
  | GuestCommandExitFrame
  | GuestCommandErrorFrame
  | GuestCommandPongFrame;

// `kind:"pty"`：真 PTY 帧（DSH 的 node-pty → VM Worker 的 `vm.spawn(pty:true)`）。
//
// `id` 由 DSH 侧分配（node-pty 的 `spawn()` 是同步 API，返回时就必须有 id 与 pid），VM 侧
// 原样复用；同一条端口上不会和 `cmd` 帧的 id 冲突（两族各自查表）。`data.chunk` 一律
// ArrayBuffer + transfer。
//
// 背压：终端输出不做 credit 窗口（一次打开的终端只有一个读者，按 node-pty 的
// `pause()/resume()` 形状在 DSH 侧本地缓冲，上限见 pty-shim.ts）；键盘输入由 guest 的
// PTY 接收缓冲吸收，写端用 `Pty.write()` 的 Promise 串行化。

/** 同时存活的终端上限（一个终端 = guest 里一个 shell 进程 + VM 侧一条 pty）。 */
export const GUEST_PTY_MAX = 8;
/** `pty-open.sync` 的缓冲字节数（Int32 控制字 + UTF-8 错误文本）。 */
export const PTY_OPEN_SYNC_BYTES = 4096;
/** 等 `pty-open.sync` 的上限：只在打开终端时阻塞 DSH Worker，不能无限等。 */
export const PTY_OPEN_TIMEOUT_MS = 10_000;

/** DSH → VM：打开一个终端（node-pty 的 `spawn`）。 */
export interface GuestPtyOpenFrame {
  readonly v: 1;
  readonly kind: "pty";
  readonly op: "open";
  readonly id: number;
  readonly cols: number;
  readonly rows: number;
  /** 可执行文件（node-pty 的 `file`；空串 = guest 的默认登录 shell）。 */
  readonly shell: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** guest 用户（名字或 uid）；缺省 = 发行版默认用户（Alpine 里是 1000）。 */
  readonly user?: string | number;
  /**
   * 打开结果的**同步**回执缓冲（4 KiB SharedArrayBuffer，见 {@link createPtyOpenSync}）。
   *
   * 为什么必须同步：node-pty 的 `spawn()` 是同步 API，DSH 在它返回后立刻读
   * `terminal.pid`，随后拿这个 pid 去 `/proc` 查进程组、对负 pgid 发信号。纯异步的
   * `opened` 帧到不了那一步，只能伪造 pid —— 那会让 /proc 与 process.kill 全部失真。
   * 所以 DSH 发完本帧后在缓冲上 `Atomics.wait`，VM spawn 完成（成功或失败）都
   * 写入结果并 `Atomics.notify`。VM Worker 线程不阻塞；被挡住的只有这一次打开调用
   * （正常 10–80 ms，上限 {@link PTY_OPEN_TIMEOUT_MS}）。
   *
   * 缺省时退回纯异步：`opened`/`open-fail` 帧是唯一回执（测试与非 node-pty 客户端）。
   */
  readonly sync?: SharedArrayBuffer;
}

/** DSH → VM：键盘输入（UTF-8 字节）。 */
export interface GuestPtyDataFrame {
  readonly v: 1;
  readonly kind: "pty";
  readonly op: "data";
  readonly id: number;
  readonly chunk: ArrayBuffer;
}

/** DSH → VM：终端尺寸变化（node-pty `resize`；guest 前台进程收到 SIGWINCH）。 */
export interface GuestPtyResizeFrame {
  readonly v: 1;
  readonly kind: "pty";
  readonly op: "resize";
  readonly id: number;
  readonly cols: number;
  readonly rows: number;
}

/** DSH → VM：给终端程序发信号（node-pty `kill`；`null` = node-pty 缺省的 SIGHUP）。 */
export interface GuestPtySignalFrame {
  readonly v: 1;
  readonly kind: "pty";
  readonly op: "signal";
  readonly id: number;
  readonly signal: string | null;
}

/** DSH → VM：挂断并释放终端（node-pty `destroy`；不是 kill：连接也一起关）。 */
export interface GuestPtyCloseFrame {
  readonly v: 1;
  readonly kind: "pty";
  readonly op: "close";
  readonly id: number;
}

/** VM → DSH：终端起来了（`pid` 是 guest 里的真实 pid）。 */
export interface GuestPtyOpenedFrame {
  readonly v: 1;
  readonly kind: "pty";
  readonly op: "opened";
  readonly id: number;
  readonly pid: number;
}

/** VM → DSH：终端打不开（真原因；DSH 侧原样展示）。 */
export interface GuestPtyOpenFailFrame {
  readonly v: 1;
  readonly kind: "pty";
  readonly op: "open-fail";
  readonly id: number;
  readonly message: string;
  readonly code?: string;
}

/** VM → DSH：终端输出（可合并的 16–64 KiB 块）。 */
export interface GuestPtyOutputFrame {
  readonly v: 1;
  readonly kind: "pty";
  readonly op: "data";
  readonly id: number;
  readonly chunk: ArrayBuffer;
}

/**
 * VM → DSH：终端结束。
 *
 * `signal` 是 **guest 信号编号**（node-pty 的 `onExit({signal})` 就是数字）；
 * 正常退出时 `code` 有值、`signal` 为 null。
 */
export interface GuestPtyExitFrame {
  readonly v: 1;
  readonly kind: "pty";
  readonly op: "exit";
  readonly id: number;
  readonly code: number | null;
  readonly signal: number | null;
}

export type GuestPtyRequest =
  | GuestPtyOpenFrame
  | GuestPtyDataFrame
  | GuestPtyResizeFrame
  | GuestPtySignalFrame
  | GuestPtyCloseFrame;

export type GuestPtyReply =
  GuestPtyOpenedFrame | GuestPtyOpenFailFrame | GuestPtyOutputFrame | GuestPtyExitFrame;

/** 直连端口上的一条 pty 帧（两个方向同属一个联合类型，按 `op` 区分）。 */
export type GuestPtyFrame = GuestPtyRequest | GuestPtyReply;

export type GuestCommandFrame = GuestCommandRequest | GuestCommandReply | GuestPtyFrame;

export interface EncodedGuestCommandFrame {
  readonly message: GuestCommandFrame;
  readonly transfer: Transferable[];
}

/** 帧 → postMessage 参数；二进制 chunk 一律 transfer（16 KiB 一帧不值得再拷一次）。 */
export function encodeGuestCommandFrame(frame: GuestCommandFrame): EncodedGuestCommandFrame {
  const transfer: Transferable[] = [];
  if (frame.op === "stdin" || frame.op === "stdout" || frame.op === "stderr")
    transfer.push(frame.chunk);
  if (frame.kind === "pty" && frame.op === "data") transfer.push(frame.chunk);
  return { message: frame, transfer };
}

// pty-open 的同步回执缓冲。
//
// 布局（全部在同一个 4 KiB SAB 上，发起方和 VM 侧都用这里的函数，避免两份偏移量）：
//
//   Int32Array(words, 0) = 状态：0 = 还没回，1 = 成功，2 = 失败
//   Int32Array(words, 1) = pid（状态 1）
//   Int32Array(words, 2) = 错误文本字节数（状态 2）
//   Uint8Array(bytes, 64, …) = UTF-8 的 {"message":…,"code":…?}
//
// **一次性**：VM 侧只写一次并 `notify`，等待方读走后把状态清零；每次打开都新建缓冲
// （{@link createPtyOpenSync}），不复用。

const PTY_OPEN_SYNC_STATE = 0;
const PTY_OPEN_SYNC_PID = 1;
const PTY_OPEN_SYNC_LENGTH = 2;
const PTY_OPEN_SYNC_TEXT_OFFSET = 64;

/** 建一个 pty-open 同步缓冲（`spawn()` 每次打开一个新的）。 */
export function createPtyOpenSync(): SharedArrayBuffer {
  return new SharedArrayBuffer(PTY_OPEN_SYNC_BYTES);
}

const ptyOpenWords = (buffer: SharedArrayBuffer): Int32Array =>
  new Int32Array(buffer, 0, PTY_OPEN_SYNC_TEXT_OFFSET / 4);
const ptyOpenText = (buffer: SharedArrayBuffer): Uint8Array =>
  new Uint8Array(
    buffer,
    PTY_OPEN_SYNC_TEXT_OFFSET,
    PTY_OPEN_SYNC_BYTES - PTY_OPEN_SYNC_TEXT_OFFSET,
  );

/**
 * VM 侧：写入打开结果并唤醒等待者（**成功、失败都必须调用**，否则 DSH 白等到超时）。
 *
 * 参数是判别联合：`{pid}` = 成功；`{message, code?}` = 失败。
 */
export function completePtyOpenSync(
  buffer: SharedArrayBuffer,
  result: { readonly pid: number } | { readonly message: string; readonly code?: string },
): void {
  const words = ptyOpenWords(buffer);
  if ("pid" in result) {
    Atomics.store(words, PTY_OPEN_SYNC_PID, result.pid);
    Atomics.store(words, PTY_OPEN_SYNC_LENGTH, 0);
    Atomics.store(words, PTY_OPEN_SYNC_STATE, 1);
  } else {
    const text = new TextEncoder().encode(
      JSON.stringify({
        message: result.message,
        ...(result.code === undefined ? {} : { code: result.code }),
      }),
    );
    ptyOpenText(buffer).set(text.subarray(0, PTY_OPEN_SYNC_BYTES - PTY_OPEN_SYNC_TEXT_OFFSET));
    Atomics.store(
      words,
      PTY_OPEN_SYNC_LENGTH,
      Math.min(text.byteLength, PTY_OPEN_SYNC_BYTES - PTY_OPEN_SYNC_TEXT_OFFSET),
    );
    Atomics.store(words, PTY_OPEN_SYNC_STATE, 2);
  }
  Atomics.notify(words, PTY_OPEN_SYNC_STATE);
}

/**
 * DSH 侧：等 VM 写回 pid（**同步阻塞**，只在 node-pty 的 `spawn()` 里用）。
 *
 * 为什么能阻塞：DSH Worker 已经在用同一种 `Atomics.wait` 等 capability 同步 lane，
 * 这里只是把等待对象换成一块跨线程回执。VM Worker 线程不被阻塞（它 async spawn）。
 * 超时按真实原因报错，并让调用方把缓冲丢掉（不能复用）。
 */
export function waitPtyOpenSync(
  buffer: SharedArrayBuffer,
  timeoutMs = PTY_OPEN_TIMEOUT_MS,
): number {
  const words = ptyOpenWords(buffer);
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const state = Atomics.load(words, PTY_OPEN_SYNC_STATE);
    if (state === 1) {
      const pid = Atomics.load(words, PTY_OPEN_SYNC_PID);
      Atomics.store(words, PTY_OPEN_SYNC_STATE, 0);
      if (!Number.isInteger(pid) || pid <= 0)
        throw new Error(`pty-open returned an invalid pid: ${String(pid)}`);
      return pid;
    }
    if (state === 2) {
      const length = Math.min(
        Atomics.load(words, PTY_OPEN_SYNC_LENGTH),
        PTY_OPEN_SYNC_BYTES - PTY_OPEN_SYNC_TEXT_OFFSET,
      );
      let detail: { message?: string; code?: string } = {};
      try {
        detail = JSON.parse(
          new TextDecoder().decode(ptyOpenText(buffer).subarray(0, length)),
        ) as typeof detail;
      } catch {
        // 文本坏掉也把状态说清楚（不能假装成功）。
      }
      Atomics.store(words, PTY_OPEN_SYNC_STATE, 0);
      throw Object.assign(new Error(detail.message ?? "pty-open failed (the VM gave no reason)"), {
        ...(detail.code === undefined ? {} : { code: detail.code }),
      });
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw Object.assign(
        new Error(
          `pty-open timed out: no reply from the VM Worker within ${String(timeoutMs)} ms ` +
            "(the VM may have stopped responding)",
        ),
        { code: "ETIMEDOUT" },
      );
    }
    Atomics.wait(words, PTY_OPEN_SYNC_STATE, 0, Math.ceil(remaining));
  }
}

export class GuestCommandFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuestCommandFrameError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** 二进制 chunk 归一成独立 ArrayBuffer（假管道/单测可能给视图）。 */
const guestChunkOf = (value: unknown, op: string): ArrayBuffer => {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
  }
  throw new GuestCommandFrameError(`guest command frame ${op}: chunk is not an ArrayBuffer`);
};

const stringRecord = (value: unknown, op: string): Readonly<Record<string, string>> => {
  if (!isRecord(value))
    throw new GuestCommandFrameError(`guest command frame ${op}: env must be an object`);
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string")
      throw new GuestCommandFrameError(`guest command frame ${op}: env values must be strings`);
    result[key] = item;
  }
  return result;
};

const boolRecord = (
  value: unknown,
  op: string,
): { stdin: boolean; stdout: boolean; stderr: boolean } => {
  if (!isRecord(value))
    throw new GuestCommandFrameError(`guest command frame ${op}: isTTY must be an object`);
  const pick = (key: string): boolean => {
    const item = value[key];
    if (typeof item !== "boolean")
      throw new GuestCommandFrameError(`guest command frame ${op}: isTTY.${key} must be a boolean`);
    return item;
  };
  return { stdin: pick("stdin"), stdout: pick("stdout"), stderr: pick("stderr") };
};

/** 解一帧 `kind:"pty"`；未知/未来 op 返回 null（与 cmd 帧同一约定）。 */
function decodeGuestPtyFrame(data: Record<string, unknown>): GuestPtyFrame | null {
  const op = data.op;
  if (typeof op !== "string") return null;
  if (typeof data.id !== "number") throw new GuestCommandFrameError("pty frame is missing id");
  const id = data.id;
  const numberField = (name: string): number => {
    const value = data[name];
    if (typeof value !== "number")
      throw new GuestCommandFrameError(`pty frame ${op}: ${name} must be a number`);
    return value;
  };
  switch (op) {
    case "open": {
      const shell = data.shell;
      if (typeof shell !== "string")
        throw new GuestCommandFrameError("pty frame open: shell must be a string");
      if (
        !Array.isArray(data.args) ||
        !data.args.every((arg): arg is string => typeof arg === "string")
      ) {
        throw new GuestCommandFrameError("pty frame open: args must be an array of strings");
      }
      if (typeof data.cwd !== "string")
        throw new GuestCommandFrameError("pty frame open: cwd must be a string");
      const user = data.user;
      if (user !== undefined && typeof user !== "string" && typeof user !== "number") {
        throw new GuestCommandFrameError("pty frame open: user must be a string or number");
      }
      const sync = data.sync;
      if (
        sync !== undefined &&
        !(typeof SharedArrayBuffer !== "undefined" && sync instanceof SharedArrayBuffer)
      ) {
        throw new GuestCommandFrameError("pty frame open: sync must be a SharedArrayBuffer");
      }
      return {
        v: 1,
        kind: "pty",
        op: "open",
        id,
        cols: numberField("cols"),
        rows: numberField("rows"),
        shell,
        args: [...data.args],
        env: stringRecord(data.env ?? {}, op),
        cwd: data.cwd,
        ...(user === undefined ? {} : { user }),
        ...(sync === undefined ? {} : { sync }),
      };
    }
    case "data":
      return { v: 1, kind: "pty", op: "data", id, chunk: guestChunkOf(data.chunk, op) };
    case "resize":
      return {
        v: 1,
        kind: "pty",
        op: "resize",
        id,
        cols: numberField("cols"),
        rows: numberField("rows"),
      };
    case "signal": {
      const signal = data.signal;
      if (signal !== null && typeof signal !== "string")
        throw new GuestCommandFrameError("pty frame signal: signal must be string|null");
      return { v: 1, kind: "pty", op: "signal", id, signal };
    }
    case "close":
      return { v: 1, kind: "pty", op: "close", id };
    case "opened":
      return { v: 1, kind: "pty", op: "opened", id, pid: numberField("pid") };
    case "open-fail": {
      if (typeof data.message !== "string")
        throw new GuestCommandFrameError("pty frame open-fail is missing message");
      const code = data.code;
      if (code !== undefined && typeof code !== "string")
        throw new GuestCommandFrameError("pty frame open-fail: code must be a string");
      return {
        v: 1,
        kind: "pty",
        op: "open-fail",
        id,
        message: data.message,
        ...(code === undefined ? {} : { code }),
      };
    }
    case "exit": {
      const code = data.code;
      if (code !== null && typeof code !== "number")
        throw new GuestCommandFrameError("pty frame exit: code must be number|null");
      const signal = data.signal;
      if (signal !== null && typeof signal !== "number")
        throw new GuestCommandFrameError("pty frame exit: signal must be number|null");
      return { v: 1, kind: "pty", op: "exit", id, code, signal };
    }
    default:
      return null;
  }
}

/**
 * 解一帧。
 *
 * 返回 `null` = "这条消息不属于 guest 命令通道，或属于未来的帧族（kind 不认识）"，
 * 调用方忽略即可；抛错 = v=1 但字段坏了，静默吞掉会让进程表永远等下去。
 */
export function decodeGuestCommandFrame(data: unknown): GuestCommandFrame | null {
  if (!isRecord(data) || data.v !== GUEST_COMMAND_VERSION) return null;
  // pty 与 cmd 复用同一端口，靠 kind 分流；更远的帧族仍返回 null（不能当坏帧）。
  if (data.kind === "pty") return decodeGuestPtyFrame(data);
  if (data.kind !== "cmd") return null;
  const op = data.op;
  if (typeof op !== "string") return null;
  // 所有 cmd 帧都有进程 id：先在这里窄化一次，各分支不必重复检查。
  if (typeof data.id !== "number")
    throw new GuestCommandFrameError("guest command frame is missing id");
  switch (op) {
    case "start": {
      if (typeof data.id !== "number")
        throw new GuestCommandFrameError("guest command frame start is missing id");
      const exec = data.exec;
      if (!isRecord(exec))
        throw new GuestCommandFrameError("guest command frame start is missing exec");
      let normalizedExec: GuestCommandExec;
      if (exec.mode === "script") {
        if (typeof exec.script !== "string")
          throw new GuestCommandFrameError("guest command frame start: script must be a string");
        normalizedExec = { mode: "script", script: exec.script };
      } else if (exec.mode === "eval") {
        if (typeof exec.source !== "string")
          throw new GuestCommandFrameError("guest command frame start: source must be a string");
        const print = exec.print;
        if (print !== undefined && typeof print !== "boolean")
          throw new GuestCommandFrameError("guest command frame start: print must be a boolean");
        const inputType = exec.inputType;
        if (inputType !== undefined && inputType !== "commonjs" && inputType !== "module") {
          throw new GuestCommandFrameError(
            `guest command frame start: inputType is invalid: ${String(inputType)}`,
          );
        }
        normalizedExec = {
          mode: "eval",
          source: exec.source,
          print: print === true,
          inputType: inputType === "module" ? "module" : "commonjs",
        };
      } else {
        throw new GuestCommandFrameError(
          `guest command frame start: exec.mode is invalid: ${String(exec.mode)}`,
        );
      }
      if (
        !Array.isArray(data.argv) ||
        !data.argv.every((arg): arg is string => typeof arg === "string")
      ) {
        throw new GuestCommandFrameError(
          "guest command frame start: argv must be an array of strings",
        );
      }
      if (typeof data.cwd !== "string")
        throw new GuestCommandFrameError("guest command frame start: cwd must be a string");
      if (typeof data.pid !== "number")
        throw new GuestCommandFrameError("guest command frame start: pid must be a number");
      if (typeof data.uid !== "number")
        throw new GuestCommandFrameError("guest command frame start: uid must be a number");
      if (typeof data.gid !== "number")
        throw new GuestCommandFrameError("guest command frame start: gid must be a number");
      if (typeof data.cols !== "number")
        throw new GuestCommandFrameError("guest command frame start: cols must be a number");
      if (typeof data.rows !== "number")
        throw new GuestCommandFrameError("guest command frame start: rows must be a number");
      // 可选字段：缺省就不出现，坏值仍然必须报错（不能静默降级成 0）。
      const name = data.name;
      if (name !== undefined && typeof name !== "string") {
        throw new GuestCommandFrameError("guest command frame start: name must be a string");
      }
      const ppid = data.ppid;
      if (ppid !== undefined && typeof ppid !== "number") {
        throw new GuestCommandFrameError("guest command frame start: ppid must be a number");
      }
      const pgid = data.pgid;
      if (pgid !== undefined && typeof pgid !== "number") {
        throw new GuestCommandFrameError("guest command frame start: pgid must be a number");
      }
      return {
        v: 1,
        kind: "cmd",
        op: "start",
        id: data.id,
        exec: normalizedExec,
        argv: [...data.argv],
        cwd: data.cwd,
        env: stringRecord(data.env, op),
        pid: data.pid,
        uid: data.uid,
        gid: data.gid,
        ...(name === undefined ? {} : { name }),
        ...(ppid === undefined ? {} : { ppid }),
        ...(pgid === undefined ? {} : { pgid }),
        isTTY: boolRecord(data.isTTY, op),
        cols: data.cols,
        rows: data.rows,
      };
    }
    case "stdin":
    case "stdout":
    case "stderr": {
      if (typeof data.id !== "number")
        throw new GuestCommandFrameError(`guest command frame ${op} is missing id`);
      const chunk = guestChunkOf(data.chunk, op);
      return { v: 1, kind: "cmd", op, id: data.id, chunk } as GuestCommandFrame;
    }
    case "stdin-eof":
      return { v: 1, kind: "cmd", op: "stdin-eof", id: data.id };
    case "stdin-want": {
      if (typeof data.max !== "number")
        throw new GuestCommandFrameError("guest command frame stdin-want: max must be a number");
      return { v: 1, kind: "cmd", op: "stdin-want", id: data.id, max: data.max };
    }
    case "start-ok": {
      if (typeof data.pid !== "number")
        throw new GuestCommandFrameError("guest command frame start-ok: pid must be a number");
      const hostPid = data.hostPid;
      if (hostPid !== undefined && typeof hostPid !== "number") {
        throw new GuestCommandFrameError("guest command frame start-ok: hostPid must be a number");
      }
      return {
        v: 1,
        kind: "cmd",
        op: "start-ok",
        id: data.id,
        pid: data.pid,
        ...(hostPid === undefined ? {} : { hostPid }),
      };
    }
    case "exit": {
      const code = data.code;
      if (code !== null && typeof code !== "number")
        throw new GuestCommandFrameError("guest command frame exit: code must be number|null");
      const signal = data.signal;
      if (signal !== null && typeof signal !== "string")
        throw new GuestCommandFrameError("guest command frame exit: signal must be string|null");
      return { v: 1, kind: "cmd", op: "exit", id: data.id, code, signal };
    }
    case "error": {
      if (typeof data.message !== "string")
        throw new GuestCommandFrameError("guest command frame error is missing message");
      const code = data.code;
      if (code !== undefined && typeof code !== "string")
        throw new GuestCommandFrameError("guest command frame error: code must be a string");
      return {
        v: 1,
        kind: "cmd",
        op: "error",
        id: data.id,
        message: data.message,
        ...(code === undefined ? {} : { code }),
      };
    }
    case "signal": {
      const signal = data.signal;
      if (signal !== null && typeof signal !== "string")
        throw new GuestCommandFrameError("guest command frame signal: signal must be string|null");
      const reason = data.reason;
      if (reason !== undefined && typeof reason !== "string")
        throw new GuestCommandFrameError("guest command frame signal: reason must be a string");
      return {
        v: 1,
        kind: "cmd",
        op: "signal",
        id: data.id,
        signal,
        ...(reason === undefined ? {} : { reason }),
      };
    }
    case "cancel": {
      const reason = data.reason;
      if (reason !== undefined && typeof reason !== "string")
        throw new GuestCommandFrameError("guest command frame cancel: reason must be a string");
      return {
        v: 1,
        kind: "cmd",
        op: "cancel",
        id: data.id,
        ...(reason === undefined ? {} : { reason }),
      };
    }
    case "credit": {
      const stream = data.stream;
      if (stream !== "stdout" && stream !== "stderr")
        throw new GuestCommandFrameError(
          `guest command frame credit: stream is invalid: ${String(stream)}`,
        );
      if (typeof data.bytes !== "number")
        throw new GuestCommandFrameError("guest command frame credit: bytes must be a number");
      return { v: 1, kind: "cmd", op: "credit", id: data.id, stream, bytes: data.bytes };
    }
    case "ping":
    case "pong": {
      // 心跳帧：`at` 只在两端做日志/判活用，但仍要校验形状（坏帧不能静默）。
      if (typeof data.at !== "number")
        throw new GuestCommandFrameError(`guest command frame ${op}: at must be a number`);
      return { v: 1, kind: "cmd", op, id: data.id, at: data.at } as GuestCommandFrame;
    }
    default:
      return null;
  }
}
