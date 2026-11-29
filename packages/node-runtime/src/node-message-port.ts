/**
 * 线程间 `MessagePort`（Node 语义）的薄实现。
 *
 * 环境差异只有"端点"一层：
 *  - 浏览器：另一个 Worker 的 `MessagePort`（`onmessage` 事件带 `ports`）；
 *  - Node（单测/宿主）：`node:worker_threads` 的 `MessagePort`（同样只有 `onmessage`
 *    的 MessageEvent 带 `ports`；`on('message')` 会把 transferred ports 丢掉）。
 *
 * 保持 Node 的几条硬语义：
 *  1. `on("message")` 会自动 `start()`（否则消息永远不投递）；
 *  2. `close()` 之后不再投递任何消息，再 `postMessage` 抛 `ERR_MESSAGE_PORT_CLOSED`；
 *  3. 消息里转移的端口以 `NodeMessagePort` 包装交给监听方（第 2 个参数）。
 */

/** 端点的最小面；由环境适配器提供（浏览器/Node）。 */
export interface MessagePortEndpoint {
  postMessage(value: unknown, transfer?: readonly unknown[]): void;
  /**
   * 注册消息监听。**端口必须走 `onmessage`/MessageEvent 形态**（浏览器与 Node 的
   * `'message'` 事件都会丢掉 transferred ports，只有 `onmessage` 的事件对象带 `ports`）。
   */
  onMessage(listener: (value: unknown, ports?: readonly unknown[]) => void): void;
  /** 显式开始投递（Node 的 `port.start()` / 浏览器 `port.start()`）。 */
  start(): void;
  close(): void;
  ref?(): void;
  unref?(): void;
  /** 底层原生端口（转移时用）；没有句柄的端点不能转移。 */
  readonly handle?: unknown;
}

/** 收/发 `MessagePort` 的钩子：环境适配器负责"我们的包装 ↔ 原生端口"。 */
export interface MessagePortTransfer {
  /** 把入站的原生端口包成 Node 形状（`onmessage` 的 `ports`）。 */
  wrap?(native: unknown): NodeMessagePort;
  /** 把 Node 形状端口还原成原生端口（转移列表里用）。 */
  unwrap?(port: NodeMessagePort): unknown;
}

export type MessageListener = (value: unknown, ports?: readonly NodeMessagePort[]) => void;

export interface NodeMessagePort {
  postMessage(value: unknown, transfer?: readonly unknown[]): void;
  on(event: "message", listener: MessageListener): this;
  once(event: "message", listener: MessageListener): this;
  off(event: "message", listener: MessageListener): this;
  start(): void;
  close(): void;
  ref(): void;
  unref(): void;
  readonly closed: boolean;
  /** 转移用的原生句柄；端点没有句柄时抛 `ERR_MESSAGE_PORT_UNTRANSFERABLE`。 */
  transferHandle(): unknown;
}

const closedError = (): Error =>
  Object.assign(new Error("MessagePort is closed"), { code: "ERR_MESSAGE_PORT_CLOSED" });

const untransferable = (): Error =>
  Object.assign(new Error("this MessagePort cannot be transferred by the current adapter"), {
    code: "ERR_MESSAGE_PORT_UNTRANSFERABLE",
  });

/**
 * 包装一个端点。
 *
 * 消息在 `on`/`start` 之前不投递（与 Node 一致：先挂监听再 start，或 on 自动 start）。
 */
export function createNodeMessagePort(
  endpoint: MessagePortEndpoint,
  transfer: MessagePortTransfer = {},
): NodeMessagePort {
  const listeners = new Set<MessageListener>();
  const queued: Array<{ value: unknown; ports: readonly NodeMessagePort[] }> = [];
  let started = false;
  let closed = false;
  const wrapPort = (native: unknown): NodeMessagePort => {
    if (transfer.wrap === undefined) {
      throw Object.assign(
        new Error("this MessagePort adapter cannot receive transferred ports (no wrap hook)"),
        { code: "ERR_MESSAGE_PORT_TRANSFER_UNSUPPORTED" },
      );
    }
    return transfer.wrap(native);
  };
  const deliver = (value: unknown, ports: readonly NodeMessagePort[]): void => {
    if (closed) return;
    for (const listener of [...listeners]) listener(value, ports);
  };
  const flush = (): void => {
    started = true;
    for (const item of queued.splice(0)) deliver(item.value, item.ports);
  };
  endpoint.onMessage((value, ports) => {
    if (closed) return;
    const wrapped = (ports ?? []).map(wrapPort);
    if (!started) {
      queued.push({ value, ports: wrapped });
      return;
    }
    deliver(value, wrapped);
  });

  const port: NodeMessagePort = {
    postMessage(value, transferList = []) {
      if (closed) throw closedError();
      const native = transferList.map((item) => {
        const candidate = item as Partial<NodeMessagePort>;
        if (typeof candidate?.transferHandle === "function") {
          return candidate.transferHandle();
        }
        return item;
      });
      endpoint.postMessage(value, native);
    },
    on(event, listener) {
      if (event !== "message") return port;
      listeners.add(listener);
      if (!started) flush();
      return port;
    },
    once(event, listener) {
      if (event !== "message") return port;
      const onceListener: MessageListener = (value, ports) => {
        port.off("message", onceListener);
        listener(value, ports);
      };
      return port.on("message", onceListener);
    },
    off(event, listener) {
      if (event !== "message") return port;
      listeners.delete(listener);
      return port;
    },
    start() {
      if (closed || started) return;
      flush();
      endpoint.start();
    },
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      queued.length = 0;
      endpoint.close();
    },
    ref() {
      endpoint.ref?.();
    },
    unref() {
      endpoint.unref?.();
    },
    get closed() {
      return closed;
    },
    transferHandle() {
      if (endpoint.handle === undefined) throw untransferable();
      return endpoint.handle;
    },
  };
  return port;
}

export interface NodeMessageChannel {
  readonly port1: NodeMessagePort;
  readonly port2: NodeMessagePort;
}

/** 造一对已连通的 Node 形状端口（环境适配器给出两个端点）。 */
export function createNodeMessageChannel(
  endpoint1: MessagePortEndpoint,
  endpoint2: MessagePortEndpoint,
  transfer: MessagePortTransfer = {},
): NodeMessageChannel {
  return {
    port1: createNodeMessagePort(endpoint1, transfer),
    port2: createNodeMessagePort(endpoint2, transfer),
  };
}

/**
 * 浏览器 `MessagePort` 的结构面。
 *
 * node-runtime 的 tsconfig 不含 DOM lib（这个包在 Node 单测里也要编译），所以这里只描述
 * 用到的形状，而不是引用 `MessagePort`/`Transferable` 全局类型。
 */
export interface BrowserMessagePortLike {
  postMessage(value: unknown, transfer?: readonly unknown[]): void;
  onmessage:
    ((event: { readonly data: unknown; readonly ports?: readonly unknown[] }) => void) | null;
  start(): void;
  close(): void;
}

/** 浏览器 `MessagePort` → 端点适配（`onmessage` 事件带 `ports`）。 */
export function browserMessagePortEndpoint(port: BrowserMessagePortLike): MessagePortEndpoint {
  return {
    postMessage: (value, transfer = []) => port.postMessage(value, transfer),
    onMessage: (listener) => {
      port.onmessage = (event) => listener(event.data, event.ports ?? []);
    },
    start: () => port.start(),
    close: () => port.close(),
    handle: port,
  };
}

/** Node `worker_threads` `MessagePort` → 端点适配（单测/宿主侧用）。 */
export function nodeMessagePortEndpoint(port: {
  postMessage(value: unknown, transfer?: readonly unknown[]): void;
  onmessage:
    ((event: { readonly data: unknown; readonly ports?: readonly unknown[] }) => void) | null;
  start(): void;
  close(): void;
  ref?(): void;
  unref?(): void;
}): MessagePortEndpoint {
  return {
    postMessage: (value, transfer = []) => port.postMessage(value, transfer),
    onMessage: (listener) => {
      port.onmessage = (event) => listener(event.data, event.ports ?? []);
    },
    start: () => port.start(),
    close: () => port.close(),
    ...(port.ref === undefined ? {} : { ref: () => port.ref?.() }),
    ...(port.unref === undefined ? {} : { unref: () => port.unref?.() }),
    handle: port,
  };
}

/** 把一组原生端口包装成 `NodeMessagePort`（跨线程适配器用）。 */
export function wrapNodeMessagePorts(
  natives: readonly unknown[],
  wrap: (native: unknown) => NodeMessagePort,
): readonly NodeMessagePort[] {
  return natives.map(wrap);
}
