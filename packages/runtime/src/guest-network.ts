/**
 * guest 网络后端的组装：
 *   - `wisp`：真 TCP（有服务器时）；
 *   - `fetchRoutes`：没有 wisp（或与 wisp 并存）时，把指定 host 的**明文 HTTP:80** 用页面
 *     fetch 代答，其它名字/连接一律拒绝。这是 guest 侧唯一的"无 wisp 回退"，只覆盖 HTTP。
 *   - `doh`：在 `lookup` 外层加真 DoH 解析（成功返回真实 A 记录，失败回退 transport 自己的
 *     假 IP 解析；wisp 的 CONNECT 把主机名交给服务端）。
 *
 * 只包 `lookup`；`connect`/`close` 仍由 unkernel 的后端负责。
 */
import { fetchRoutes, wispBackend } from "unkernel/web";

import { createDohResolver } from "@dshweb/node-runtime/net/doh";

/** 默认 DoH JSON 端点（可配置覆盖）。 */
export const DEFAULT_DOH_ENDPOINT = "https://dns.alidns.com/resolve";

export interface GuestNetworkBackendOptions {
  readonly servers: readonly string[];
  /**
   * `host → baseURL` 的明文 HTTP 路由表（unkernel `fetchRoutes`）。
   * 没有 wisp 时只靠它出网；只有 HTTP:80 生效。
   */
  readonly routes?: Readonly<Record<string, string>>;
  /** DoH endpoint；"auto" → 默认 AliDNS；"off"/空串/undefined → 不启用 DoH。 */
  readonly doh?: string;
  /** 诊断日志（VM Worker 的 `log`）。 */
  readonly log?: (message: string) => void;
}

/** 创建 guest 网络后端（wisp / fetchRoutes + DoH lookup 包装）。 */
export function createGuestNetworkBackend(options: GuestNetworkBackendOptions): {
  connect: ReturnType<typeof wispBackend>["connect"];
  lookup: (name: string) => Promise<string[]>;
  close?: () => void;
} {
  const log = options.log ?? (() => {});
  const wisp = options.servers.length > 0 ? wispBackend(options.servers) : undefined;
  const routeEntries = Object.entries(options.routes ?? {}).filter(
    ([host, base]) => host !== "" && base !== "",
  );
  const backend =
    routeEntries.length > 0 ? fetchRoutes(wisp, Object.fromEntries(routeEntries), { log }) : wisp;
  if (backend === undefined) {
    throw new Error(
      "guest network needs at least one wisp server or one fetch route; " +
        "with neither the guest would silently have no network",
    );
  }
  // `fetchRoutes` 的 lookup 解析路由名（假 IP）；没有 wisp 时其它名字返回 ENOTFOUND。
  const backendLookup = backend.lookup?.bind(backend);

  const endpoint =
    options.doh === undefined || options.doh === "off" || options.doh === ""
      ? null
      : options.doh === "auto"
        ? DEFAULT_DOH_ENDPOINT
        : options.doh;
  if (endpoint === null) {
    return {
      connect: (address, events) => backend.connect(address, events),
      lookup: (name) =>
        backendLookup === undefined
          ? Promise.reject(errnoError("ENOTFOUND", name))
          : backendLookup(name),
      ...(backend.close === undefined ? {} : { close: () => backend.close?.() }),
    };
  }
  const resolver = createDohResolver({ endpoint, fetch: (...args) => fetch(...args) });
  return {
    connect: (address, events) => backend.connect(address, events),
    async lookup(name: string): Promise<string[]> {
      try {
        const addresses = await resolver.resolve(name);
        if (addresses.length > 0) {
          log(`[net] DoH ${name} -> ${addresses.join(", ")} via ${endpoint}`);
          return addresses;
        }
      } catch (error) {
        log(
          `[net] DoH ${name} lookup failed, falling back to the transport resolver: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return backendLookup === undefined
        ? Promise.reject(errnoError("ENOTFOUND", name))
        : backendLookup(name);
    },
    ...(backend.close === undefined ? {} : { close: () => backend.close?.() }),
  };
}

/** 没有 transport 解析器时的诚实错误（Node 的 lookup 也是这个 errno）。 */
function errnoError(code: "ENOTFOUND", host: string): Error {
  return Object.assign(new Error(`getaddrinfo ${code} ${host}`), {
    code,
    host,
    syscall: "getaddrinfo",
  });
}
