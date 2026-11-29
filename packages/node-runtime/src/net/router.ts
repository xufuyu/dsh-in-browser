/**
 * 传输路由：把 `net`/`dns` 的地址分成 guest（capd TCP 桥，guest 内核里真 connect/bind）与
 * external（wisp 出网，主机名经假 IP 带过桥）两条路。`localhost`/`*.localhost`/`127.0.0.0/8`/
 * `0.0.0.0`/`::1`/`::` 与配置的 `guestHosts` 走 guest，其余（IP 字面量、域名）走 external。
 * 没配置对应传输时统一 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`，message 写清缺哪条通道、由谁注入。
 */

import { transportError } from "./transport.ts";
import type { NetConnectOptions, NetStream, NetTransport } from "./transport.ts";
import type { CapdListener } from "./capd-transport.ts";

/** `net.Server.listen` 需要的最小参数面。 */
export interface NetListenOptions {
  host?: string;
  port: number;
  backlog?: number;
}

/** 能监听（guest 入站）的传输：capd 桥实现了它；wisp 没有入站能力。 */
export interface ListenerTransport extends NetTransport {
  listen(options: NetListenOptions): CapdListener;
  accept(listener: CapdListener): Promise<NetStream | null>;
  unlisten(listener: CapdListener): void;
}

export type RouteKind = "guest" | "external";

export interface NetworkRouterOptions {
  /** guest 侧传输：capd TCP 桥（`createCapdTransport(...)`）。 */
  readonly guest?: NetTransport;
  /** external 传输：wisp 出网（`createWispTransport(...)`）。 */
  readonly external?: NetTransport;
  /** 额外归 guest 的主机名（精确匹配；以 `.` 开头表示后缀匹配）。 */
  readonly guestHosts?: readonly string[];
  /** 自定义分类（返回 undefined 表示用默认规则）。 */
  readonly isGuestHost?: (host: string) => boolean | undefined;
  readonly log?: (message: string) => void;
}

export interface NetworkRouter {
  readonly guest: NetTransport | undefined;
  readonly external: NetTransport | undefined;
  /** 地址分类（不做 DNS，只看字面量/配置）。 */
  classify(host: string): RouteKind;
  connect(host: string, port: number, options?: NetConnectOptions): Promise<NetStream>;
  resolve(host: string): Promise<string[]>;
  /** 同步监听（libuv bind 语义）——只可能落在 guest 传输上。 */
  listen(options: NetListenOptions): CapdListener;
  accept(listener: CapdListener): Promise<NetStream | null>;
  unlisten(listener: CapdListener): void;
  close(): void;
}

// 地址分类

const GUEST_HOSTS_DEFAULT: readonly string[] = ["localhost", "localhost."];

function stripBrackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) return host.slice(1, -1);
  return host;
}

function isIPv4Literal(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return false;
    if (Number(part) > 255) return false;
  }
  return true;
}

/** `127.0.0.0/8` 与 `0.0.0.0`：在 Node/guest 里都表示"本机"。 */
export function isLoopbackAddress(host: string): boolean {
  const lowered = stripBrackets(host.toLowerCase());
  if (lowered === "localhost" || lowered === "localhost.") return true;
  if (lowered.endsWith(".localhost")) return true;
  if (lowered === "::1" || lowered === "0:0:0:0:0:0:0:1" || lowered === "::") return true;
  if (!isIPv4Literal(lowered)) return false;
  if (lowered === "0.0.0.0") return true;
  return lowered.startsWith("127.");
}

function matchesGuestHost(host: string, extra: readonly string[] | undefined): boolean {
  if (extra === undefined || extra.length === 0) return false;
  const lowered = host.toLowerCase();
  for (const entry of extra) {
    const pattern = entry.toLowerCase();
    if (pattern.startsWith(".")) {
      const suffix = pattern.slice(1);
      if (lowered === suffix || lowered.endsWith(pattern)) return true;
      continue;
    }
    if (lowered === pattern) return true;
  }
  return false;
}

// 错误

function guestUnavailable(
  host: string,
  port: number | undefined,
  syscall: string,
): ReturnType<typeof transportError> {
  return transportError(
    "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
    `net.${syscall}: ${host}${port === undefined ? "" : `:${String(port)}`} is guest loopback, but the host` +
      " injected no guest TCP bridge (capd transport); the host must call" +
      " installNetworkRouter(createNetworkRouter({ guest: createCapdTransport({control, openData}) }))",
    port === undefined ? { host, syscall } : { host, port, syscall },
  );
}

function externalUnavailable(
  host: string,
  port: number,
  syscall: string,
): ReturnType<typeof transportError> {
  return transportError(
    "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
    `net.${syscall}: ${host}:${String(port)} is an external address but the host configured no external` +
      " transport (wisp); the host must call installNetworkRouter(createNetworkRouter({ guest, external: createWispTransport(...) }))",
    { host, port, syscall },
  );
}

function listenUnavailable(
  host: string | undefined,
  port: number,
): ReturnType<typeof transportError> {
  return transportError(
    "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
    `net.Server.listen: only the guest TCP bridge can listen on guest loopback, but the host ` +
      `${host === undefined || isLoopbackAddress(host) ? "injected no guest TCP bridge" : `cannot listen on non-loopback address ${host}`}; ` +
      "inject the createCapdTransport guest transport (its listen needs the control plane sync channel)",
    host === undefined ? { port, syscall: "listen" } : { host, port, syscall: "listen" },
  );
}

// createNetworkRouter

function asListenerTransport(transport: NetTransport | undefined): ListenerTransport | null {
  if (transport === undefined) return null;
  const candidate = transport as Partial<ListenerTransport>;
  if (
    typeof candidate.listen === "function" &&
    typeof candidate.accept === "function" &&
    typeof candidate.unlisten === "function"
  ) {
    return transport as ListenerTransport;
  }
  return null;
}

export function createNetworkRouter(options: NetworkRouterOptions): NetworkRouter {
  if (options === null || typeof options !== "object") {
    throw new TypeError("createNetworkRouter(options): an object is required");
  }
  const guest = options.guest;
  const external = options.external;
  if (guest === undefined && external === undefined) {
    throw new TypeError(
      "createNetworkRouter: at least one of guest or external is required; with neither, do not install a router (net/dns will report the readable unconfigured error)",
    );
  }
  const guestHosts = [...GUEST_HOSTS_DEFAULT, ...(options.guestHosts ?? [])];
  const log = options.log ?? ((): void => {});
  let closed = false;

  const classify = (host: string): RouteKind => {
    const stripped = stripBrackets(host);
    const custom = options.isGuestHost?.(stripped);
    if (custom !== undefined) return custom ? "guest" : "external";
    if (isLoopbackAddress(stripped)) return "guest";
    if (matchesGuestHost(stripped, guestHosts)) return "guest";
    return "external";
  };

  const requireOpen = (syscall: string): void => {
    if (closed) {
      throw transportError(
        "ERR_TRANSPORT_CLOSED",
        "NetworkRouter is closed (unusable after close())",
        {
          syscall,
        },
      );
    }
  };

  return {
    guest,
    external,

    classify,

    async connect(
      host: string,
      port: number,
      connectOptions?: NetConnectOptions,
    ): Promise<NetStream> {
      requireOpen("connect");
      const kind = classify(host);
      if (kind === "guest") {
        if (guest === undefined) throw guestUnavailable(host, port, "connect");
        return guest.connect(host, port, connectOptions);
      }
      if (external === undefined) throw externalUnavailable(host, port, "connect");
      return external.connect(host, port, connectOptions);
    },

    async resolve(host: string): Promise<string[]> {
      requireOpen("lookup");
      const kind = classify(host);
      if (kind === "guest") {
        // guest 侧没有 DNS（只认 localhost/IP 字面量）：交给 guest 传输自己的解析器。
        if (guest === undefined) throw guestUnavailable(host, undefined, "lookup");
        return guest.resolve(host);
      }
      if (external === undefined) {
        throw transportError(
          "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
          `dns.lookup: ${host} is an external hostname but the host configured no external transport (wisp),` +
            " so it cannot be resolved; inject the external transport (wisp carries the hostname over the bridge as a fake IP and resolves it server-side)",
          { host, syscall: "lookup" },
        );
      }
      return external.resolve(host);
    },

    listen(listenOptions: NetListenOptions): CapdListener {
      requireOpen("listen");
      const host = listenOptions.host;
      const listener = asListenerTransport(guest);
      // capd 直接接受 `0.0.0.0`/`localhost`/IPv4 字面量（tcp.rs 的 Params::host）；
      // 这里只做"非 loopback 一律拒绝"的分类，不改写地址（改写会改变 server.address()）。
      if (host !== undefined && host !== "" && !isLoopbackAddress(host)) {
        throw listenUnavailable(host, listenOptions.port);
      }
      if (listener === null) throw listenUnavailable(host, listenOptions.port);
      const result = listener.listen({
        ...(host === undefined || host === "" ? {} : { host }),
        port: listenOptions.port,
        ...(listenOptions.backlog === undefined ? {} : { backlog: listenOptions.backlog }),
      });
      log(`[net] router: listening via guest bridge (${result.address}:${String(result.port)})`);
      return result;
    },

    async accept(listener: CapdListener): Promise<NetStream | null> {
      requireOpen("accept");
      const target = asListenerTransport(guest);
      if (target === null) {
        throw transportError(
          "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
          "net.Server.accept requires the guest TCP bridge",
          {
            syscall: "accept",
          },
        );
      }
      return target.accept(listener);
    },

    unlisten(listener: CapdListener): void {
      const target = asListenerTransport(guest);
      target?.unlisten(listener);
    },

    close(): void {
      if (closed) return;
      closed = true;
      try {
        guest?.close();
      } catch {
        /* 关闭路径 best-effort */
      }
      try {
        external?.close();
      } catch {
        /* 关闭路径 best-effort */
      }
    },
  };
}

// 活动路由注册表

let activeRouter: NetworkRouter | null = null;
let revision = 0;

/**
 * 安装活动路由（宿主在拿到 capd 的 dataPort / 配置好 wisp 之后调用）。
 * 运行时在页面启动早期就建好，而 dataPort 与 wisp 地址晚到，所以绑定层每次建句柄时惰性取
 * 活动路由，不重建运行时。
 */
export function installNetworkRouter(router: NetworkRouter): () => void {
  if (router === null || typeof router !== "object") {
    throw new TypeError("installNetworkRouter(router): a NetworkRouter is required");
  }
  activeRouter = router;
  revision += 1;
  const installedAt = revision;
  return () => {
    if (revision === installedAt) uninstallNetworkRouter();
  };
}

/** 当前活动路由（未安装时 null；绑定层据此诚实报"未配置"）。 */
export function getActiveNetworkRouter(): NetworkRouter | null {
  return activeRouter;
}

/** 反注册并关闭活动路由（幂等）。 */
export function uninstallNetworkRouter(): void {
  revision += 1;
  const router = activeRouter;
  activeRouter = null;
  if (router !== null) {
    try {
      router.close();
    } catch {
      /* 清理失败不影响"未安装"的结论 */
    }
  }
}
