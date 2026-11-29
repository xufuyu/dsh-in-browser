/**
 * `cares_wrap.getaddrinfo` 的 JS 实现：`getaddrinfo` 同步返回 errno（0 = 已受理），受理后异步调用
 * `req.oncomplete(errno, addresses)`，失败时 errno 是 libuv EAI_* 负值。解析必须走 `NetworkRouter`：
 * guest 桥没有 DNS，external 传输用假 IP 把主机名带过桥，`dns.lookup` 与 `connect` 必须看到同一份映射。
 * 限制：`oncomplete` 只带数字 errno，平台缺失压成 `EAI_FAIL`（不要报 ENOTFOUND），原文在 `diagnostics.lastError`。
 */

import { isTransportError } from "./transport.ts";
import { EAI } from "../errno.ts";
import type { NetworkRouter } from "./router.ts";

/** getaddrinfo 的诊断计数（供单测或调试读取）。 */
export interface CaresWrapDiagnostics {
  lookups: number;
  failures: number;
  /** 最近一次失败的原始错误（dns 回调只能带 errno，原文留在这里）。 */
  lastError: Error | null;
}

export interface CaresWrapOptions {
  /** 当前活动路由；null 时 `dns.lookup` 诚实报"未配置"。 */
  getRouter(): NetworkRouter | null;
  /** 没有路由时抛的可读错误（与其它未实现能力同一条 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`）。 */
  unconfigured(): never;
  readonly diagnostics?: CaresWrapDiagnostics;
}

/** `cares_wrap` 里 DNS 查询请求包装类的最小面（dns.js 会塞 callback/hostname/family）。 */
export interface CaresLookupRequest {
  callback?: (error: Error | null, ...args: unknown[]) => void;
  oncomplete?: (errno: number | null, addresses?: string[]) => void;
  family?: number | string;
  hostname?: string;
}

const DNS_ORDER_IPV4_FIRST = 1;
const DNS_ORDER_IPV6_FIRST = 2;

function isIPLiteral(host: string): 4 | 6 | 0 {
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(host)) return 4;
  if (host.includes(":")) return 6;
  return 0;
}

function familyNumber(family: number | string | undefined): 0 | 4 | 6 {
  if (family === 4 || family === "IPv4") return 4;
  if (family === 6 || family === "IPv6") return 6;
  return 0;
}

function orderAddresses(addresses: string[], order: number): string[] {
  if (order !== DNS_ORDER_IPV4_FIRST && order !== DNS_ORDER_IPV6_FIRST) return addresses;
  const ipv4: string[] = [];
  const ipv6: string[] = [];
  const other: string[] = [];
  for (const address of addresses) {
    const kind = isIPLiteral(address);
    if (kind === 4) ipv4.push(address);
    else if (kind === 6) ipv6.push(address);
    else other.push(address);
  }
  return order === DNS_ORDER_IPV4_FIRST
    ? [...ipv4, ...ipv6, ...other]
    : [...ipv6, ...ipv4, ...other];
}

/**
 * router 的错误 → libuv EAI errno。
 *
 * `ENOTFOUND` 表示这个名字真的解析不出来；平台缺解析通道不能报 ENOTFOUND（域名可能存在），
 * 一律 EAI_FAIL。
 */
function eaiFromError(error: unknown): number {
  const code: unknown = isTransportError(error)
    ? error.code
    : error !== null && typeof error === "object"
      ? (error as { code?: unknown }).code
      : undefined;
  switch (typeof code === "string" ? code : "") {
    case "ENOTFOUND":
    case "EAI_NONAME":
    case "EAI_NODATA":
      return EAI.NONAME;
    case "EAI_AGAIN":
    case "ETIMEDOUT":
    case "EAGAIN":
      return EAI.AGAIN;
    case "EAI_ADDRFAMILY":
      return EAI.ADDRFAMILY;
    case "EAI_FAIL":
      return EAI.FAIL;
    default:
      return EAI.FAIL;
  }
}

/**
 * 创建 `getaddrinfo` 实现。
 *
 * 注意：没有安装路由时**同步抛** `unconfigured()`（`ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`）
 * ——单测锁的就是这条可读错误，不要改成返回假地址。
 */
export function createCaresGetAddrInfo(options: CaresWrapOptions): {
  getaddrinfo: (
    req: CaresLookupRequest,
    hostname: string,
    family?: number | string,
    hints?: number,
    order?: number,
  ) => number;
  diagnostics: CaresWrapDiagnostics;
} {
  const diagnostics =
    options.diagnostics ??
    ({
      lookups: 0,
      failures: 0,
      lastError: null,
    } satisfies CaresWrapDiagnostics);

  const getaddrinfo = (
    req: CaresLookupRequest,
    hostname: string,
    family?: number | string,
    hints?: number,
    order?: number,
  ): number => {
    const router = options.getRouter();
    if (router === null) options.unconfigured();
    void hints;
    diagnostics.lookups += 1;
    const host = String(hostname);
    const wanted = familyNumber(family);
    const callback = (errno: number | null, addresses?: string[]): void => {
      const target = req as {
        oncomplete?: ((errno: number | null, addresses?: string[]) => void) | null;
      };
      const oncomplete = target.oncomplete;
      if (typeof oncomplete === "function") {
        oncomplete.call(req, errno, addresses);
        return;
      }
      // 没有 oncomplete 的调用方走 callback(err, addresses)。
      const direct = req.callback;
      if (typeof direct === "function") {
        if (errno !== null) {
          direct(Object.assign(new Error(`getaddrinfo failed: ${String(errno)}`), { errno }));
        } else {
          direct(null, addresses);
        }
      }
    };

    let pending: Promise<string[]>;
    try {
      pending = Promise.resolve(router.resolve(host));
    } catch (error) {
      pending = Promise.reject(error);
    }
    void pending.then(
      (addresses) => {
        if (typeof addresses !== "string" && !Array.isArray(addresses)) {
          diagnostics.failures += 1;
          callback(EAI.FAIL);
          return;
        }
        const list = addresses as string[];
        const filtered =
          wanted === 0 ? list : list.filter((address) => isIPLiteral(address) === wanted);
        if (filtered.length === 0) {
          diagnostics.failures += 1;
          callback(EAI.NONAME);
          return;
        }
        callback(null, orderAddresses(filtered, order ?? 0));
      },
      (error: unknown) => {
        diagnostics.failures += 1;
        diagnostics.lastError = error instanceof Error ? error : new Error(String(error));
        callback(eaiFromError(error));
      },
    );
    return 0;
  };

  return { getaddrinfo, diagnostics };
}
