/**
 * 页面侧的预览 relay：`/proxy/<port>` 的唯一出口。SW 无状态，每个请求新建 MessagePort
 * 询问顶层页面；HTTP 走 guest 的 `preview-fetch`，WebSocket 走 `preview-connect` 的原始
 * 字节流 + RFC 6455 客户端，并按端口维护 cookie jar（SW 合成的响应种不了 cookie）。
 */
import { encodeWebSocketFrame, parseWebSocketFrames, WS_OPCODE } from "@dshweb/node-runtime";
import type { PreviewFetchFrame, PreviewSocketFrame } from "@dshweb/runtime";
import type { PreviewFetchRequest } from "@dshweb/runtime/protocol";

/** 与 `/proxy-ws.js` 里约定的频道名（每个页面/iframe 同源共享）。 */
const PREVIEW_WS_CHANNEL = "dshweb-preview";
/**
 * 页面 → SW 的响应块流控窗口。
 *
 * 对端（SW）每 pull 一次才回一个 `more`，所以它那边的"窗口"就是一次一块；这里的初值决定
 * 页面在收到第一个 `more` 之前最多先推几块（`sw.ts` 不再维护一份同样的常量）。
 */
const RELAY_CREDITS = 4;
/**
 * 页面 → VM 的存活心跳间隔。
 *
 * 必传项，不是优化：`MessagePort` 对端关闭后 `postMessage` 静默丢弃，VM 没有别的办法知道
 * 这条流背后的页面还在不在（VM 侧 5 min 收不到任何帧就按消费者消失收掉连接，否则被放弃的
 * SSE/大响应会永久占住每端口 6 格的连接池，只能硬刷新恢复）。
 *
 * **跟 SSE 数据无关**：它是定时器打的，不依赖上游有没有数据，所以"服务端 30 s 才发一个
 * 心跳"的长流不会被误杀。反过来注意后台标签页的节流：隐藏页面里这个 15 s 会被压到 1 分钟
 * 一次，VM 的阈值因此是 5 min 而不是几十秒。
 */
const RELAY_PING_MS = 15_000;
/**
 * WebSocket 升级请求写出去之后，等 guest 回第一行响应头的上限。
 *
 * 必须有：guest 侧对这个路径没有任何响应时（比如升级请求落在一个不处理 upgrade 的路由上），
 * 只会一直不吭声。少了这一层，会话会永久停在 CONNECTING —— shim 那边既不 open 也不 error，
 * guest 里那条 TCP 连接和 capd 的 splice 线程也就永远留着（一条被放弃的 WS 就是一个永久泄漏）。
 * 10 s 很宽松：guest 就在本机回环上，正常是毫秒级。
 */
const WS_HANDSHAKE_TIMEOUT_MS = 10_000;

/** 页面 relay 的计数（e2e 用：证明 `/proxy` 真的走了 guest）。 */
export interface PreviewRelayStats {
  /** SW 交来的 `/proxy` 请求数（只算本页接受的）。 */
  requests: number;
  /** 走 guest 后端的请求数（应当等于 requests）。 */
  guest: number;
  /** WebSocket：guest 后端开了几条。 */
  wsGuest: number;
  /** shim 投来的 ws-open 数（BroadcastChannel 是否真的送到页面）。 */
  wsOpen: number;
  /** 已回 `ws-accept` 的数（shim 的 5 s 接管超时以它为准）。 */
  wsAccept: number;
  /** WebSocket 打开/收发失败数。 */
  wsError: number;
  /** 最近 100 条诊断（method path target → status）。 */
  recent: { method: string; path: string; target: string; status: number | null }[];
}

export interface PreviewRelayOptions {
  /**
   * 预览后端的连接面。owner 页面用真实 `WorkerMachine`（同步返回 MessagePort）；
   * follower 用多标签代理（async：向 owner 借一条 VM 端口）。
   */
  readonly machine: PreviewMachine;
  /**
   * 端口 jar 为空时用于播种的会话头。通常为空；cookie 由第一次 303 的 Set-Cookie 建立。
   */
  readonly defaultHeaders: Record<string, string>;
  /**
   * 这个 iframe 的唯一标识（父页面写进 `frame.name`）。BroadcastChannel 是全标签共享的，
   * 没有它 owner/follower 会互相代开 WebSocket（DSH 控制流重复）。
   */
  readonly tabId?: string;
  /**
   * 会话 cookie 的外部来源（只有 follower 传）。
   *
   * 为什么需要：cookie jar 是**每页**的（由本页见过的 `Set-Cookie` 建立），但 SW 只把预览
   * HTTP 问 owner —— follower 的 relay 一条 HTTP 都没见过，jar 永远是空的。它自己的
   * WebSocket 却是在本页开的（数据面直连 VM），升级请求于是不带会话 cookie，DSH 的
   * `admit()` 直接回 401：`remote.mux` 会无限重连，而 HTTP 一切正常（都被 owner 答了）。
   * 这个回调让 follower 在本地 jar 为空时向 owner 借用同一个会话。
   */
  readonly sessionCookie?: (port: number) => Promise<string | null>;
}

/** 预览后端需要的能力；同步（owner）与异步（follower 代理）实现都可以。 */
export interface PreviewMachine {
  openPreviewConnect(port: number): MessagePort | Promise<MessagePort>;
  openPreviewFetch(request: PreviewFetchRequest): MessagePort | Promise<MessagePort>;
  /** owner 的真实 WorkerMachine 有状态；follower 代理没有，缺省视为可用。 */
  readonly state?: string;
}

export interface PreviewRelay {
  dispose(): void;
  readonly stats: PreviewRelayStats;
  /** 本页对这个端口持有的 `Cookie` 头（没有就是 null）。follower 用它借用 owner 的会话。 */
  cookieHeader(port: number): string | null;
}

/** SW → 页面的预览请求消息。 */
interface PreviewFetchMessage {
  readonly t: "dshweb-preview-fetch";
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers: [string, string][];
  readonly body?: ArrayBuffer;
}

/** 页面 → SW 的响应头帧。 */
interface RelayHeadFrame {
  readonly t: "head";
  readonly status: number;
  readonly statusText: string;
  readonly headers: [string, string][];
  readonly target: "runtime" | "guest";
}

/**
 * 安装预览 relay：监听 SW 的询问、维护 cookie jar、把请求转给后端。
 *
 * 幂等性由调用方保证（页面只装一次）；返回的 `dispose` 关掉端口与频道。
 */
export function installPreviewRelay(options: PreviewRelayOptions): PreviewRelay {
  const stats: PreviewRelayStats = {
    requests: 0,
    guest: 0,
    wsGuest: 0,
    wsOpen: 0,
    wsAccept: 0,
    wsError: 0,
    recent: [],
  };
  const cookieJars = new Map<number, Map<string, string>>();
  const previewWsSockets = new Map<string, PreviewWsSession>();
  const wsChannel = new BroadcastChannel(PREVIEW_WS_CHANNEL);
  /**
   * 在途请求的 VM 侧端口。
   *
   * `dispose()`（页面卸载/SW 换代）必须把它们显式取消：页面收尾之后没人再消费这些响应，
   * 只靠 VM 侧的心跳要等 45 s 才回收，期间每条都占着连接池的一格。
   */
  const liveUpstreams = new Set<MessagePort>();
  /** 已经 dispose：不再接管新的预览请求。 */
  let disposed = false;

  // cookie jar（每个端口一份）

  const jarFor = (port: number): Map<string, string> => {
    let jar = cookieJars.get(port);
    if (jar === undefined) {
      jar = new Map();
      cookieJars.set(port, jar);
    }
    return jar;
  };

  /** 把一条 `Set-Cookie` 抄进端口 jar（只取 name=value，属性忽略）。 */
  const absorbCookie = (port: number, setCookie: string): void => {
    const pair = setCookie.split(";", 1)[0] ?? "";
    const equals = pair.indexOf("=");
    if (equals <= 0) return;
    jarFor(port).set(pair.slice(0, equals).trim(), pair.slice(equals + 1).trim());
  };

  /** 响应里的全部 Set-Cookie（原始响应头里可能有重复项）。 */
  const absorbGuestSetCookieHeader = (port: number, setCookie: string): void => {
    // 兼容"多个 Set-Cookie 被 comma 拼成一条"的实现（见 bridge.ts parseHead）：
    // DSH 的认证 cookie 只有一个，这里按 ``, <name>=`` 边界拆一下即可。
    for (const part of setCookie.split(/, (?=[A-Za-z0-9_\-]+=)/u)) absorbCookie(port, part);
  };

  /** 当前端口的 `Cookie` 头；jar 为空时退回页面启动时建立的会话 cookie。 */
  const cookieHeader = (port: number): string | null => {
    const jar = jarFor(port);
    const seeded = options.defaultHeaders.cookie;
    if (jar.size === 0 && seeded !== undefined && seeded !== "") {
      for (const part of seeded.split(";")) absorbCookie(port, part.trim());
    }
    if (jar.size === 0) return null;
    return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  };

  /**
   * 真正要发出去的 `Cookie`：本地 jar 优先；本地为空时向 owner 借一次，并抄进本地 jar。
   *
   * 本地非空就说明本页自己见过 `Set-Cookie`（owner 恒为这种情况），不用再问。
   * follower 问到的 cookie 抄进本地 jar 之后，后续请求与这条 WS 的续用都不再跨标签。
   */
  const resolveCookieHeader = async (port: number): Promise<string | null> => {
    const local = cookieHeader(port);
    if (local !== null || options.sessionCookie === undefined) return local;
    let borrowed: string | null;
    try {
      borrowed = await options.sessionCookie(port);
    } catch {
      // owner 还没起好/已经走了：按无会话继续，让 guest 自己回 401（不要伪造成别的错误）。
      borrowed = null;
    }
    if (borrowed === null || borrowed === "") return null;
    for (const part of borrowed.split(";")) absorbCookie(port, part.trim());
    return cookieHeader(port);
  };

  // 请求/响应头规范化

  /** 页面 → SW 的通用转发：head 之后按 credit 边收边发。 */
  const pumpResponse = async (
    channel: MessagePort,
    head: RelayHeadFrame,
    body: ReadableStream<Uint8Array> | null,
    controller: AbortController,
  ): Promise<void> => {
    channel.postMessage(head);
    const reader = body?.getReader();
    if (reader === undefined) {
      channel.postMessage({ t: "end" });
      // 端口必须一起关：`MessagePort` 不会因为对端拿到 `end` 就自己回收，留着就是泄漏。
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
      return;
    }
    let credits = RELAY_CREDITS;
    let wake: (() => void) | null = null;
    let cancelled = false;
    channel.addEventListener("message", (event: MessageEvent<{ t?: string }>) => {
      const frame = event.data;
      if (frame?.t === "more") {
        credits += 1;
      } else if (frame?.t === "cancel") {
        cancelled = true;
        controller.abort();
      } else {
        return;
      }
      const resume = wake;
      wake = null;
      resume?.();
    });
    try {
      for (;;) {
        while (credits <= 0 && !cancelled) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        if (cancelled) {
          void reader.cancel().catch(() => {});
          return;
        }
        const { done, value } = await reader.read();
        if (done === true) break;
        if (value === undefined || value.byteLength === 0) continue;
        credits -= 1;
        const copy = value.slice();
        channel.postMessage({ t: "chunk", data: copy.buffer }, [copy.buffer]);
      }
      if (!cancelled) channel.postMessage({ t: "end" });
    } catch (error) {
      if (!cancelled) channel.postMessage({ t: "error", status: 502, message: errorText(error) });
    } finally {
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
    }
  };

  // guest 后端（HTTP）

  const serveGuest = async (message: PreviewFetchMessage, channel: MessagePort): Promise<void> => {
    const controller = new AbortController();
    const cookie = await resolveCookieHeader(message.port);
    let upstream: MessagePort | null;
    try {
      upstream = await options.machine.openPreviewFetch({
        port: message.port,
        method: message.method,
        path: message.path,
        headers: guestRequestHeaders(message.headers, message.port, cookie),
        ...(message.body === undefined ? {} : { body: message.body }),
      });
    } catch (error) {
      // 借不到后端连接（VM 没起 / owner 走了 / 跨标签 RPC 超时）：把真实原因交给 SW。
      // 端口不能悬着——SW 那边会一直等到 180 s 的响应头超时。
      record(message.method, message.path, "guest", 502);
      safePost(channel, { t: "error", status: 502, message: errorText(error) });
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
      return;
    }
    if (disposed) {
      // 页面正在收尾：这条请求已经没人要了，别再去借 guest 连接。
      safePost(upstream, { t: "cancel" });
      try {
        upstream.close();
      } catch {
        // 已经关了。
      }
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
      return;
    }
    // 在途登记的必须是同一条端口：`dispose()` 靠它把没人消费的请求显式取消掉。
    const upstreamPort = upstream;
    liveUpstreams.add(upstreamPort);
    // 存活心跳：VM 侧 45 s 收不到任何帧就按"消费者消失"收掉连接（回收连接池名额）。
    const keepAlive = setInterval(() => safePost(upstreamPort, { t: "ping" }), RELAY_PING_MS);
    // 页面 → VM 的取消也一并传下去。
    const onReply = (event: MessageEvent<{ t?: string }>): void => {
      if (event.data?.t === "cancel") {
        safePost(upstream, { t: "cancel" });
        controller.abort();
      }
    };
    channel.addEventListener("message", onReply);

    let bodyController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let upstreamBody: ReadableStream<Uint8Array> | null = null;
    let headSettled = false;
    try {
      const head = await new Promise<{
        status: number;
        statusText: string;
        headers: [string, string][];
      }>((resolve, reject) => {
        const timeout = setTimeout(
          () =>
            reject(
              new Error(`no response head within 180 s from guest port ${String(message.port)}`),
            ),
          180_000,
        );
        const settleHead = (): void => {
          if (headSettled) return;
          headSettled = true;
          clearTimeout(timeout);
        };
        upstream!.onmessage = (event: MessageEvent<PreviewFetchFrame>): void => {
          const frame = event.data;
          switch (frame.t) {
            case "head": {
              const body = new ReadableStream<Uint8Array>({
                start(next) {
                  bodyController = next;
                },
                // 每消费一块才向 VM 要下一块（VM 侧窗口 PREVIEW_CHUNK_WINDOW）。
                pull() {
                  safePost(upstream, { t: "more" });
                },
                cancel() {
                  safePost(upstream, { t: "cancel" });
                  controller.abort();
                },
              });
              upstreamBody = body;
              settleHead();
              resolve({
                status: frame.status,
                statusText: frame.statusText,
                headers: frame.headers.map(([name, value]) => [name, value] as [string, string]),
              });
              return;
            }
            case "chunk": {
              const data = new Uint8Array(frame.data);
              bodyController?.enqueue(data);
              return;
            }
            case "end":
              settleHead();
              try {
                bodyController?.close();
              } catch {
                // 已关闭。
              }
              return;
            case "error":
              settleHead();
              if (bodyController !== null) {
                try {
                  bodyController.error(new Error(frame.message));
                } catch {
                  // 已关闭。
                }
              } else {
                reject(new Error(frame.message));
              }
              return;
            default:
              return;
          }
        };
      });
      absorbGuestSetCookies(message.port, head.headers);
      stats.requests += 1;
      stats.guest += 1;
      record(message.method, message.path, "guest", head.status);
      await pumpResponse(
        channel,
        {
          t: "head",
          status: head.status,
          statusText: head.statusText,
          headers: head.headers,
          target: "guest",
        },
        upstreamBody,
        controller,
      );
    } catch (error) {
      if (!controller.signal.aborted) {
        record(message.method, message.path, "guest", 502);
        console.warn(
          `[preview] ${message.method} ${message.path} failed (502): ${errorText(error)}`,
        );
        safePost(channel, { t: "error", status: 502, message: errorText(error) });
      }
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
    } finally {
      channel.removeEventListener("message", onReply);
      clearInterval(keepAlive);
      liveUpstreams.delete(upstreamPort);
      if (upstream !== null) {
        safePost(upstream, { t: "cancel" });
        try {
          upstream.close();
        } catch {
          // 已经关了。
        }
        upstream = null;
      }
    }
  };

  /** guest Set-Cookie → 端口 jar（浏览器的 `Response` 会按规范丢掉 set-cookie，所以用原始头）。 */
  const absorbGuestSetCookies = (port: number, headers: [string, string][]): void => {
    for (const [name, value] of headers) {
      if (name.toLowerCase() === "set-cookie") absorbGuestSetCookieHeader(port, value);
    }
  };

  // WebSocket

  /** 打开一条被预览页面的 WebSocket；页面的 shim 已经把 URL 解析成 port + path。 */
  const openPreviewWebSocket = (incoming: PreviewWsIncoming): void => {
    if (disposed) return;
    if (typeof incoming.port !== "number") return;
    if (options.tabId !== undefined && incoming.tab !== undefined && incoming.tab !== options.tabId)
      return;
    const message = {
      id: incoming.id,
      port: incoming.port,
      path:
        typeof incoming.path === "string" && incoming.path.startsWith("/") ? incoming.path : "/",
      protocols: Array.isArray(incoming.protocols)
        ? incoming.protocols.filter((value): value is string => typeof value === "string")
        : [],
    };
    if (options.machine.state !== undefined && options.machine.state !== "running") return;
    const session = new GuestPreviewWebSocket(
      message,
      options,
      wsChannel,
      () => resolveCookieHeader(message.port),
      // guest 401 = 本页记的会话不被承认。只有 follower 会缓存借来的 cookie，清掉它，
      // 下一次握手就会重新向 owner 要一份 —— 否则一个轮换过的会话会让这条 WS 永远 401
      // （表现就是"只能硬刷新重开"）。owner 不动它的 jar：那是它自己见过的 `Set-Cookie`。
      () => {
        if (options.sessionCookie !== undefined) cookieJars.delete(message.port);
      },
      () => {
        stats.wsGuest += 1;
      },
      // 任何终止路径（对端关闭/握手失败/主动 close）都要把表项删掉：`ws-closed` 是发给
      // shim 的，shim 不会再回一条 `ws-close`，只靠那条消息删表会永久留下一条会话。
      () => {
        if (previewWsSockets.get(message.id) === session) previewWsSockets.delete(message.id);
      },
    );
    previewWsSockets.set(message.id, session);
    session.start();
    // start() 里同步回 `ws-accept`：shim 的 5 s"没人接管"超时以它为准，
    // 漏发会让一条本来打开成功的连接在 5 s 后被判死（DSH 的 remote.mux 会因此疯狂重连）。
    stats.wsAccept += 1;
  };

  wsChannel.onmessage = (event: MessageEvent<PreviewWsIncoming | null>): void => {
    const data = event.data;
    if (data === null || typeof data !== "object") return;
    if (data.t === "ws-open") {
      stats.wsOpen += 1;
      try {
        openPreviewWebSocket(data);
      } catch (error) {
        stats.wsError += 1;
        postToShim({ t: "ws-error", id: data.id, message: errorText(error) });
      }
      return;
    }
    if (typeof data.id !== "string") return;
    const session = previewWsSockets.get(data.id);
    if (session === undefined) return;
    try {
      session.handle(data);
    } catch (error) {
      stats.wsError += 1;
      postToShim({ t: "ws-error", id: data.id, message: errorText(error) });
    }
    if (data.t === "ws-close") previewWsSockets.delete(data.id);
  };

  /** 直接往 shim 发一条 WS 控制帧；端口级错误不能让 relay 自己抛。 */
  function postToShim(message: unknown): void {
    try {
      wsChannel.postMessage(message);
    } catch {
      // 频道已关。
    }
  }

  // SW 询问

  const onServiceWorkerMessage = (event: MessageEvent): void => {
    if (disposed) return;
    const data = event.data as PreviewFetchMessage | null;
    const channel = event.ports[0];
    if (data?.t !== "dshweb-preview-fetch" || channel === undefined) return;
    // 不能服务这个端口的页面不 accept（另一个标签页可能持有它）。都接不了时 SW 5 s 后 502。
    if (options.machine.state !== undefined && options.machine.state !== "running") return;
    channel.postMessage({ t: "accept" });
    // **必须 start()**：SW `client.postMessage(…, [port])` 转移过来的端口初始是暂停的。
    // 只用 `addEventListener("message")` 不会自动启动（只有 `onmessage` 赋值才会），于是
    // SW → 页面方向的帧（`more` 放行、`cancel` 取消）全部在队列里永远不投递：超过初始
    // credit 的响应会永久停住（前端一直转圈、正文被截断）。
    channel.start();
    void serveGuest(data, channel);
  };
  navigator.serviceWorker?.addEventListener("message", onServiceWorkerMessage);

  /**
   * 向 SW 登记"这个页面能服务预览"，并声明自己是不是持有 VM 的 owner。
   *
   * SW 据此只问 owner（`sw.ts` 的 `PREVIEW_OWNER_ACCEPT_MS`）：两个顶层页面同时被问时，
   * 输的那一页也会真的开一条 guest 连接，而它无从得知自己输了（端口关闭不可观测），那条
   * 连接会永久占住连接池的一格。
   */
  const announceAsServer = (): void => {
    if (disposed) return;
    try {
      navigator.serviceWorker?.controller?.postMessage({
        type: "dshweb-preview-ready",
        owner: options.machine.state === "running",
      });
    } catch {
      // 还没有 controller（首启/被绕过 SW）：SW 会按"问所有页面"处理，不影响正确性。
    }
  };
  announceAsServer();
  navigator.serviceWorker?.addEventListener("controllerchange", announceAsServer);

  /** 诊断记录。 */
  function record(method: string, path: string, target: string, status: number | null): void {
    if (stats.recent.length >= 100) stats.recent.shift();
    stats.recent.push({ method, path, target, status });
  }

  return {
    stats,
    cookieHeader,
    dispose(): void {
      disposed = true;
      navigator.serviceWorker?.removeEventListener("message", onServiceWorkerMessage);
      navigator.serviceWorker?.removeEventListener("controllerchange", announceAsServer);
      // 在途请求必须显式取消（见 liveUpstreams 的注释）。
      for (const upstream of liveUpstreams) {
        safePost(upstream, { t: "cancel" });
        try {
          upstream.close();
        } catch {
          // 已经关了。
        }
      }
      liveUpstreams.clear();
      wsChannel.close();
      for (const session of previewWsSockets.values()) session.close();
      previewWsSockets.clear();
    },
  };
}

// 工具

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 端口可能已经关了：postMessage 的异常不能拖垮整条流。 */
function safePost(port: MessagePort | null, message: unknown): void {
  if (port === null) return;
  try {
    port.postMessage(message);
  } catch {
    // 对端已关闭。
  }
}

/** guest 后端的请求头：Host 固定 127.0.0.1:<port>，Cookie 用 jar，编码用 identity。 */
function guestRequestHeaders(
  incoming: [string, string][],
  port: number,
  cookie: string | null,
): [string, string][] {
  const out: [string, string][] = [];
  for (const [name, value] of incoming) {
    const normalized = name.toLowerCase();
    if (
      normalized === "host" ||
      normalized === "cookie" ||
      normalized === "origin" ||
      normalized === "referer"
    )
      continue;
    if (
      normalized === "connection" ||
      normalized === "keep-alive" ||
      normalized === "transfer-encoding" ||
      normalized === "upgrade"
    )
      continue;
    if (normalized === "content-length" || normalized === "accept-encoding") continue;
    if (normalized.startsWith("sec-") || normalized.startsWith(":")) continue;
    out.push([name, value]);
  }
  out.push(["host", `127.0.0.1:${String(port)}`]);
  out.push(["accept-encoding", "identity"]);
  if (cookie !== null) out.push(["cookie", cookie]);
  return out;
}

// WebSocket 会话

interface PreviewWsIncoming {
  readonly t: string;
  readonly id: string;
  /** 发消息的 iframe 的 `window.name`；跨标签 BC 用它隔离。 */
  readonly tab?: string;
  readonly port?: number;
  readonly path?: string;
  readonly protocols?: string[];
  readonly data?: unknown;
  readonly code?: number;
  readonly reason?: string;
  readonly n?: number;
}

/** 一条被预览页面的 WebSocket 会话的公共面。 */
interface PreviewWsSession {
  start(): void;
  handle(message: PreviewWsIncoming): void;
  close(): void;
}

/**
 * guest 后端的 WebSocket：原始 TCP 字节流 + 本文件里的 RFC 6455 客户端。
 *
 * 后端给的是到 guest 回环的真实 TCP（capd 的 TCP 数据面，见 `runtime/src/capd-connect.ts`），
 * 没有 HTTP 层；浏览器原生 WebSocket 只能连我们 origin。握手/掩码/PING-PONG/close 是必要语义，
 * 帧编解码复用 `node-runtime` 的 `ws-codec`，避免两份魔数。
 */
class GuestPreviewWebSocket implements PreviewWsSession {
  private readonly message: { id: string; port: number; path: string; protocols: string[] };
  private readonly options: PreviewRelayOptions;
  private readonly channel: BroadcastChannel;
  private readonly cookie: () => Promise<string | null>;
  /** guest 因为没认出会话而拒绝（401）时通知 relay 丢掉本页缓存的 cookie。 */
  private readonly staleCookie: () => void;
  /** 升级响应的等待计时器（0 = 没在等）。 */
  private handshakeTimer = 0;
  /** 页面心跳（VM 靠它判断消费者是否还在，见 `RELAY_PING_MS`）。 */
  private pingTimer = 0;
  private readonly count: () => void;
  /** 会话终止时把 relay 表里的这一项删掉（任何终止路径都必须走到）。 */
  private readonly forget: () => void;
  private socket: MessagePort | null = null;
  private incoming = new Uint8Array(0);
  private handshakeDone = false;
  private opened = false;
  private closed = false;
  /** 下行帧序号期望值（诊断：VM 端逐帧递增；跳号 = guest→VM 之间丢字节）。 */
  private expectedDownstreamSeq: number | null = null;

  constructor(
    message: { id: string; port: number; path: string; protocols: string[] },
    options: PreviewRelayOptions,
    channel: BroadcastChannel,
    cookie: () => Promise<string | null>,
    staleCookie: () => void,
    count: () => void,
    forget: () => void,
  ) {
    this.message = message;
    this.options = options;
    this.channel = channel;
    this.cookie = cookie;
    this.staleCookie = staleCookie;
    this.count = count;
    this.forget = forget;
  }

  start(): void {
    this.post({ t: "ws-accept", id: this.message.id });
    void this.openSocket();
  }

  private async openSocket(): Promise<void> {
    try {
      const socket = await this.options.machine.openPreviewConnect(this.message.port);
      if (this.closed) {
        try {
          socket.close();
        } catch {
          // 已经关了。
        }
        return;
      }
      this.socket = socket;
      this.count();
      this.attach(socket);
      // 这条 WS 可能几小时没有业务帧，但页面必须持续证明自己还在（VM 5 min 收不到任何帧
      // 就按消费者消失收掉连接）。跟数据无关：只是 `ping` 帧，不写 socket。
      this.pingTimer = window.setInterval(() => {
        if (this.socket !== null) safePost(this.socket, { t: "ping" });
      }, RELAY_PING_MS);
      // cookie 在握手之前解析（follower 要向 owner 借会话，是一次异步 RPC）。
      this.write(this.handshake(await this.cookie()));
      // 写出去之后开始等响应头：没人应答时必须由我们收掉，不能停在 CONNECTING。
      this.handshakeTimer = window.setTimeout(() => {
        this.handshakeTimer = 0;
        if (this.closed || this.handshakeDone) return;
        this.fail(
          `WebSocket handshake timed out after ${String(WS_HANDSHAKE_TIMEOUT_MS)} ms ` +
            `(the guest port accepted the connection but never answered ` +
            `${this.message.path})`,
        );
      }, WS_HANDSHAKE_TIMEOUT_MS);
    } catch (error) {
      this.fail(
        `WebSocket backend connection failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private attach(socket: MessagePort): void {
    socket.onmessage = (event: MessageEvent<PreviewSocketFrame>): void => {
      const frame = event.data;
      if (frame.t === "data") {
        if (typeof frame.seq === "number") {
          if (this.expectedDownstreamSeq !== null && frame.seq !== this.expectedDownstreamSeq) {
            console.warn(
              `[preview] ws downstream frame gap: seq=${String(frame.seq)} expected=${String(this.expectedDownstreamSeq)} len=${String(frame.data.byteLength)}`,
            );
          }
          this.expectedDownstreamSeq = frame.seq + 1;
        }
        this.receive(new Uint8Array(frame.data));
        return;
      }
      if (frame.t === "error") {
        this.fail(frame.message);
        return;
      }
      // close：guest 端关闭。
      if (!this.closed) {
        this.closed = true;
        this.post({ t: "ws-closed", id: this.message.id, code: 1006, reason: "", wasClean: false });
      }
      // 同样要收掉端口并删表：这条路径以前只发 `ws-closed`（shim 不会再回 `ws-close`），
      // 于是会话表项和 MessagePort 一直留着 —— DSH 的 remote.mux 每次重连都会漏一条。
      this.disposeSocket();
    };
  }

  handle(message: PreviewWsIncoming): void {
    if (message.t === "ws-send") {
      const data = message.data;
      if (typeof data === "string") {
        const bytes = new TextEncoder().encode(data);
        this.writeFrame(WS_OPCODE.TEXT, bytes);
        this.post({ t: "ws-sent", id: this.message.id, n: bytes.byteLength });
      } else if (data instanceof ArrayBuffer) {
        this.writeFrame(WS_OPCODE.BINARY, new Uint8Array(data));
        this.post({ t: "ws-sent", id: this.message.id, n: data.byteLength });
      }
      return;
    }
    if (message.t === "ws-close") {
      this.closeFrame(message.code ?? 1000, message.reason ?? "");
    }
  }

  close(): void {
    this.closeFrame(1000, "page disposed");
  }

  /** 生成 HTTP/1.1 升级请求（客户端帧要 mask，key 是 16 字节随机数的 base64）。 */
  private handshake(cookie: string | null): Uint8Array {
    const key = base64(randomBytes(16));
    const lines = [
      `GET ${this.message.path} HTTP/1.1`,
      `Host: 127.0.0.1:${String(this.message.port)}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      `Origin: http://127.0.0.1:${String(this.message.port)}`,
    ];
    if (cookie !== null) lines.push(`Cookie: ${cookie}`);
    if (this.message.protocols.length > 0)
      lines.push(`Sec-WebSocket-Protocol: ${this.message.protocols.join(", ")}`);
    return new TextEncoder().encode(`${lines.join("\r\n")}\r\n\r\n`);
  }

  private receive(chunk: Uint8Array): void {
    const merged = new Uint8Array(this.incoming.length + chunk.length);
    merged.set(this.incoming);
    merged.set(chunk, this.incoming.length);
    this.incoming = merged;
    if (!this.handshakeDone) {
      const marker = new TextDecoder().decode(
        this.incoming.subarray(0, Math.min(this.incoming.length, 8192)),
      );
      const end = marker.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = marker.slice(0, end);
      const statusLine = head.split("\r\n")[0] ?? "";
      if (!/^HTTP\/1\.1 101\b/u.test(statusLine)) {
        if (/^HTTP\/1\.1 401\b/u.test(statusLine)) this.staleCookie();
        this.fail(`WebSocket handshake failed: ${statusLine}`);
        return;
      }
      this.handshakeDone = true;
      if (this.handshakeTimer !== 0) {
        window.clearTimeout(this.handshakeTimer);
        this.handshakeTimer = 0;
      }
      this.incoming = this.incoming.subarray(end + 4);
      const protocol = /\r\nsec-websocket-protocol:\s*([^\r\n]+)/iu.exec(head)?.[1]?.trim() ?? "";
      this.opened = true;
      this.post({ t: "ws-opened", id: this.message.id, protocol });
    }
    const { frames, rest } = parseWebSocketFrames(this.incoming);
    this.incoming = new Uint8Array(rest);
    for (const frame of frames) this.dispatch(frame.opcode, frame.payload);
  }

  private dispatch(opcode: number, payload: Uint8Array): void {
    switch (opcode) {
      case WS_OPCODE.TEXT:
        this.post({ t: "ws-msg", id: this.message.id, data: new TextDecoder().decode(payload) });
        return;
      case WS_OPCODE.BINARY: {
        const copy = payload.slice();
        this.post({ t: "ws-msg", id: this.message.id, data: copy.buffer }, copy.buffer);
        return;
      }
      case WS_OPCODE.PING:
        this.writeFrame(WS_OPCODE.PONG, payload);
        return;
      case WS_OPCODE.CLOSE: {
        const code = payload.length >= 2 ? (payload[0] << 8) | payload[1] : 1005;
        const reason = payload.length > 2 ? new TextDecoder().decode(payload.subarray(2)) : "";
        if (!this.closed) {
          this.closed = true;
          this.post({ t: "ws-closed", id: this.message.id, code, reason, wasClean: true });
        }
        this.disposeSocket();
        return;
      }
      default:
        return;
    }
  }

  private writeFrame(opcode: number, payload: Uint8Array): void {
    if (!this.opened) return;
    const frame = encodeWebSocketFrame(opcode, payload, true);
    this.write(frame);
  }

  private closeFrame(code: number, reason: string): void {
    if (this.closed) return;
    const reasonBytes = new TextEncoder().encode(reason);
    const payload = new Uint8Array(2 + reasonBytes.length);
    payload[0] = (code >> 8) & 0xff;
    payload[1] = code & 0xff;
    payload.set(reasonBytes, 2);
    this.writeFrame(WS_OPCODE.CLOSE, payload);
    this.closed = true;
    // 给 close 帧一点时间写出，然后释放连接。
    setTimeout(() => this.disposeSocket(), 100);
  }

  private write(bytes: Uint8Array): void {
    if (this.socket === null) return;
    // `bytes` 有可能是 Node Buffer 视图：只有**独立 buffer** 才能安全 transfer。
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    safePost(this.socket, { t: "data", data: copy.buffer });
  }

  private fail(message: string): void {
    if (!this.closed) {
      this.closed = true;
      this.post({ t: "ws-error", id: this.message.id, message });
    }
    this.disposeSocket();
  }

  private disposeSocket(): void {
    // 表项先删：不管下面关端口是否抛错，这条会话都不该再被 shim 的消息找到。
    this.forget();
    if (this.handshakeTimer !== 0) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = 0;
    }
    if (this.pingTimer !== 0) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = 0;
    }
    if (this.socket === null) return;
    const socket = this.socket;
    this.socket = null;
    safePost(socket, { t: "close" });
    try {
      socket.close();
    } catch {
      // 已经关了。
    }
  }

  private post(message: unknown, transfer?: Transferable): void {
    try {
      const envelope =
        this.options.tabId === undefined || message === null || typeof message !== "object"
          ? message
          : { ...(message as Record<string, unknown>), tab: this.options.tabId };
      (
        this.channel as unknown as { postMessage(value: unknown, transfer?: Transferable[]): void }
      ).postMessage(envelope, transfer === undefined ? [] : [transfer]);
    } catch {
      // 频道已关。
    }
  }
}

const randomBytes = (length: number): Uint8Array => {
  const bytes = new Uint8Array(length);
  (
    globalThis.crypto as { getRandomValues<T extends ArrayBufferView>(array: T): T }
  ).getRandomValues(bytes);
  return bytes;
};

const base64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
