/**
 * 多标签 broker（SharedWorker）。
 *
 * 它**不是** VM/DSH 的宿主：Chrome 的 SharedWorker 里没有 `Worker` 构造器
 * （Chromium 明确未实现 shared/service worker 创建 dedicated worker），所以这里只做
 * 三件事：
 *   1. 记住当前 owner 标签页（数据盘 Web Lock 的持有者）；
 *   2. 给 follower 和 owner 各发一个 `MessageChannel` 端口，之后它们直接通信；
 *   3. 用 ping/pong 发现 owner 标签页被关闭/冻结，通知 follower 诚实失败。
 *
 * 为什么需要 broker 而不是 BroadcastChannel：BC 不能 transfer `MessagePort`，也不能
 * 做 per-follower 的端口交换；SharedWorker 的 port 可以。
 */

"use strict";

interface Owner {
  readonly port: MessagePort;
  info: unknown;
  lastPong: number;
}

interface Follower {
  readonly port: MessagePort;
  connected: boolean;
}

interface BrokerMessage {
  readonly type?: unknown;
  readonly info?: unknown;
  readonly id?: unknown;
}

const HEARTBEAT_MS = 1000;
const OWNER_TIMEOUT_MS = 5000;

let owner: Owner | null = null;
const followers: Follower[] = [];
let heartbeat: ReturnType<typeof setInterval> | null = null;
let nextPeer = 1;

function post(port: MessagePort, message: unknown, transfer?: Transferable[]): void {
  try {
    if (transfer === undefined || transfer.length === 0) port.postMessage(message);
    else port.postMessage(message, { transfer });
  } catch {
    // 页面已经关掉：下一次心跳/owner 消息时自然清理。
  }
}

function connectFollower(follower: Follower): void {
  if (owner === null || owner.info === null || follower.connected) return;
  const channel = new MessageChannel();
  const id = nextPeer++;
  follower.connected = true;
  post(owner.port, { type: "peer", id, port: channel.port1 }, [channel.port1]);
  post(follower.port, { type: "peer", id, port: channel.port2 }, [channel.port2]);
}

function loseOwner(reason: string): void {
  if (owner === null) return;
  owner = null;
  for (const follower of followers) {
    follower.connected = false;
    post(follower.port, { type: "owner-lost", reason });
  }
}

function startHeartbeat(): void {
  if (heartbeat !== null) return;
  heartbeat = setInterval(() => {
    if (owner === null) return;
    // owner 启动期间主线程可能长时间忙于 VM/DSH 启动：ready 之前不判死，避免把正在
    // boot 的 owner 踢掉；ready 之后才用 pong 超时发现关闭/冻结。
    if (owner.info !== null && Date.now() - owner.lastPong > OWNER_TIMEOUT_MS) {
      loseOwner("heartbeat");
      return;
    }
    post(owner.port, { type: "ping" });
  }, HEARTBEAT_MS);
}

(globalThis as { onconnect?: (event: MessageEvent) => void }).onconnect = (
  event: MessageEvent,
): void => {
  const port = event.ports[0];
  if (port === undefined) return;
  port.start();
  port.onmessage = (messageEvent: MessageEvent): void => {
    const message = messageEvent.data as BrokerMessage | null;
    if (message === null || typeof message !== "object") return;
    switch (message.type) {
      case "owner-online":
        if (owner !== null) loseOwner("replaced");
        owner = { port, info: null, lastPong: Date.now() };
        startHeartbeat();
        return;
      case "owner-ready":
        if (owner === null || owner.port !== port) return;
        owner.info = message.info;
        owner.lastPong = Date.now();
        for (const follower of followers) connectFollower(follower);
        return;
      case "owner-pong":
        if (owner !== null && owner.port === port) owner.lastPong = Date.now();
        return;
      case "owner-bye":
        if (owner !== null && owner.port === port) loseOwner("bye");
        return;
      case "connect": {
        const follower: Follower = { port, connected: false };
        followers.push(follower);
        if (owner !== null && owner.info !== null) {
          // 晚到的 follower 没经历过 owner-ready 广播，必须补发一次。
          post(follower.port, { type: "owner-ready", info: owner.info });
          connectFollower(follower);
        }
        return;
      }
      default:
        return;
    }
  };
};
