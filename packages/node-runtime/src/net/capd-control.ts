/**
 * `CapdControlPlane` 的能力通道适配器：把 capd 的 `/tcp-*` JSON 请求交给现有的 capability lane
 * （异步 fetch + 同步 SAB lane），不新增控制通道。`listen` 必须走同步 lane（libuv 的 bind/listen
 * 要立刻拿到 errno 或真实端口）。这里只如实返回 status/headers/body，错误映射留给
 * `capd-transport.ts`（capd 的 errno 名要原样到达 net.js）。
 */

import { isTransportError, transportError } from "./transport.ts";
import type { TransportError } from "./transport.ts";
import type {
  CapdControlPlane,
  CapdControlRequest,
  CapdControlResponse,
} from "./capd-transport.ts";

/** capability 客户端里本适配器真正用到的面（dsh-client 的实现结构上满足它）。 */
export interface CapdCapabilityClient {
  request(
    op: string,
    params?: Readonly<Record<string, string | number | boolean>>,
    body?: Uint8Array,
  ): Promise<{
    readonly status: number;
    readonly headers: { forEach(callback: (value: string, key: string) => void): void };
    text(): Promise<string>;
  }>;
  sync(
    method: string,
    params?: Readonly<Record<string, string | number | boolean>>,
  ): { readonly value?: unknown };
}

const ROUTE_HINT = "capd tcp bridge";

/** `?a=1&b=2`；值为 undefined 的项跳过（与 capd 的合并语义一致）。 */
function queryString(query: CapdControlRequest["query"]): string {
  if (query === undefined) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

/** capd 端点的 body 参数（同步 lane 只支持标量；对象在这里就要说清）。 */
function scalarParams(body: Readonly<Record<string, unknown>> | undefined): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(body ?? {})) {
    if (value === undefined || value === null) continue;
    if (typeof value === "object") {
      throw transportError(
        "EINVAL",
        `${ROUTE_HINT}: sync control parameter ${key} must be a scalar (number/string/boolean), got ${JSON.stringify(value)}`,
        { syscall: "listen" },
      );
    }
    params[key] = typeof value === "boolean" ? (value ? "1" : "0") : String(value);
  }
  return params;
}

export function createCapdCapabilityControl(client: CapdCapabilityClient): CapdControlPlane {
  if (client === null || typeof client !== "object" || typeof client.request !== "function") {
    throw new TypeError("createCapdCapabilityControl(client): client must be a capability client");
  }
  return {
    async request(request: CapdControlRequest): Promise<CapdControlResponse> {
      const params = {
        ...scalarParams(request.body),
        ...scalarParams(request.query as Record<string, unknown> | undefined),
      };
      const op = request.path.replace(/^\//u, "");
      let response: Awaited<ReturnType<CapdCapabilityClient["request"]>>;
      try {
        response = await client.request(op, params);
      } catch (error) {
        throw controlFailure(request, error);
      }
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        throw controlFailure(request, error);
      }
      let parsed: unknown;
      if (text !== "") {
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          // 非 JSON（例如 capd 的 404 文本）：原样当 message 交给错误映射。
          parsed = text;
        }
      }
      return {
        status: response.status,
        headers: responseHeaders,
        ...(parsed === undefined ? {} : { body: parsed }),
      };
    },

    requestSync(request: CapdControlRequest): CapdControlResponse {
      if (client === null || typeof client.sync !== "function") {
        throw transportError(
          "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
          "capd control plane has no sync channel (capability client provides no sync)",
          { syscall: "listen" },
        );
      }
      // `sync(method)` 会被 Broker 拼成 `/<method>?<params>`：path 去掉前导 `/`。
      const method = request.path.replace(/^\//u, "");
      if (method === "" || method.includes("/")) {
        throw transportError(
          "EINVAL",
          `${ROUTE_HINT}: invalid sync control path: ${request.path}`,
          {
            syscall: "listen",
          },
        );
      }
      const params = {
        ...scalarParams(request.body),
        ...scalarParams(request.query as Record<string, unknown> | undefined),
      };
      let result: { readonly value?: unknown };
      try {
        result = client.sync(method, params);
      } catch (error) {
        throw controlFailure(request, error);
      }
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        ...(result.value === undefined ? {} : { body: result.value }),
      };
    },
  };
}

/** 把同步 lane 抛出的 `{code,message}` 原样变成 TransportError（capd-transport 会再归一次）。 */
function controlFailure(request: CapdControlRequest, error: unknown): TransportError {
  if (isTransportError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  return transportError(
    typeof code === "string" ? code : "ENODEV",
    `${ROUTE_HINT}: control request failed (${request.path}): ${message}`,
    {
      syscall: request.path.includes("listen") ? "listen" : "connect",
    },
  );
}
