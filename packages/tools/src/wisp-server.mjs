/**
 * 本地开发/测试用的 Wisp v1 服务器：`pnpm wisp` 起一个只监听回环地址的多路复用明文 TCP
 * 代理，设置页填 `ws://127.0.0.1:6001` 后 guest 就能出网。默认绑回环、出站不限制
 * （`--allow` 收紧），不实现服务端→客户端背压；不是生产级代理。
 */
import { Socket } from "node:net";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";

/**
 * 协议（https://github.com/MercuryWorkshop/wisp-protocol，与
 * `packages/node-runtime/src/net/wisp.ts` 的客户端实现对齐）：包 = [type u8][stream id u32 LE]
 * [payload]，整数小端。
 *   0x01 CONNECT  payload = [stream type u8=1(TCP)][port u16 LE][hostname UTF-8]  client→server
 *   0x02 DATA     任意字节
 *   0x03 CONTINUE payload = [credit u32]（本实现按"重置为该值"的语义发）      server→client
 *   0x04 CLOSE    payload = [reason u8]
 * 握手：连接建立后服务端先在 stream 0 发 CONTINUE，payload 是每条新流的初始 credit。
 */
const PACKET = { CONNECT: 0x01, DATA: 0x02, CONTINUE: 0x03, CLOSE: 0x04 };
const STREAM_TYPE_TCP = 0x01;
const CLOSE_REASON = {
  UNSPECIFIED: 0x01,
  VOLUNTARY: 0x02,
  NETWORK_ERROR: 0x03,
  INVALID_INFO: 0x41,
  HOST_UNREACHABLE: 0x42,
  CONNECT_TIMEOUT: 0x43,
  CONNECTION_REFUSED: 0x44,
  BLOCKED_BY_PROXY: 0x48,
  THROTTLED: 0x49,
};
const HEADER_BYTES = 5;
const DEFAULTS = {
  host: "127.0.0.1",
  port: 6001,
  credit: 64,
  maxPacketBytes: 64 * 1024,
  connectTimeoutMs: 10_000,
};

/** 组一个协议包。 */
function packet(type, id, payload) {
  const frame = Buffer.alloc(HEADER_BYTES + (payload?.length ?? 0));
  frame[0] = type;
  frame.writeUInt32LE(id >>> 0, 1);
  if (payload !== undefined) frame.set(payload, HEADER_BYTES);
  return frame;
}

/** CONTINUE 的 payload 是 u32 credit（本实现把它当"重置为该值"）。 */
function packetContinue(id, credit) {
  const payload = Buffer.alloc(4);
  payload.writeUInt32LE(credit >>> 0, 0);
  return packet(PACKET.CONTINUE, id, payload);
}

function packetData(id, chunk) {
  return packet(PACKET.DATA, id, chunk);
}

function packetClose(id, reason) {
  return packet(PACKET.CLOSE, id, Buffer.from([reason & 0xff]));
}

/** TCP 错误码 → Wisp close reason（客户端会映射回 Node errno）。 */
function closeReasonForError(error) {
  switch (error?.code) {
    case "ECONNREFUSED":
      return CLOSE_REASON.CONNECTION_REFUSED;
    case "ETIMEDOUT":
      return CLOSE_REASON.CONNECT_TIMEOUT;
    case "EHOSTUNREACH":
    case "ENETUNREACH":
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return CLOSE_REASON.HOST_UNREACHABLE;
    case "EACCES":
    case "EPERM":
      return CLOSE_REASON.BLOCKED_BY_PROXY;
    default:
      return CLOSE_REASON.NETWORK_ERROR;
  }
}

function parseAllowList(text) {
  if (text === undefined || text === "") return [];
  return text
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== "");
}

function hostAllowed(host, allow) {
  if (allow.length === 0) return true;
  const target = host.toLowerCase();
  return allow.some((entry) => target === entry || target.endsWith(`.${entry}`));
}

function asUint(value, fallback, name, { min = 0, max = 65535 } = {}) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got ${String(value)}`);
  }
  return parsed;
}

/**
 * 启动一个 Wisp 服务器。`port: 0` 表示随机端口，`allow` 为空表示不限制目标主机
 * （精确匹配或域名后缀）。
 * @returns 实际监听地址与关闭函数。
 */
export async function startWispServer(options = {}) {
  const host = options.host ?? DEFAULTS.host;
  const port = options.port ?? DEFAULTS.port;
  const credit = options.credit ?? DEFAULTS.credit;
  const maxPacketBytes = options.maxPacketBytes ?? DEFAULTS.maxPacketBytes;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs;
  const allow = options.allow ?? [];
  const log = options.log ?? (() => {});
  let nextConnectionId = 1;

  const wss = new WebSocketServer({
    host,
    port,
    maxPayload: maxPacketBytes + HEADER_BYTES,
    perMessageDeflate: false,
  });

  wss.on("connection", (ws, request) => {
    const connectionId = nextConnectionId++;
    const peer = request.socket.remoteAddress ?? "?";
    const streams = new Map();
    log(`[wisp] #${connectionId} connection from ${peer}`);

    const send = (frame) => {
      try {
        ws.send(frame, { binary: true });
      } catch (error) {
        log(
          `[wisp] #${connectionId} send failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };

    // 握手：stream 0 上的第一个 CONTINUE 携带每条新流的初始 credit。
    send(packetContinue(0, credit));

    const destroyStream = (id, state) => {
      if (state.closed) return;
      state.closed = true;
      streams.delete(id);
      try {
        state.socket.destroy();
      } catch {
        // 已经断了。
      }
    };

    const sendClose = (id, state, reason) => {
      if (!state.closeSent) {
        state.closeSent = true;
        send(packetClose(id, reason));
      }
      destroyStream(id, state);
    };

    const openStream = (id, targetHost, targetPort) => {
      if (!hostAllowed(targetHost, allow)) {
        log(
          `[wisp] #${connectionId} stream ${id}: target ${targetHost}:${targetPort} is not in the --allow list`,
        );
        send(packetClose(id, CLOSE_REASON.BLOCKED_BY_PROXY));
        return;
      }
      if (streams.has(id) || streams.size >= 256) {
        send(packetClose(id, CLOSE_REASON.BLOCKED_BY_PROXY));
        return;
      }
      const socket = createTcpConnection(targetHost, targetPort, connectTimeoutMs);
      const state = {
        socket,
        closed: false,
        closeSent: false,
        connected: false,
        pendingContinue: false,
      };
      streams.set(id, state);
      log(`[wisp] #${connectionId} stream ${id}: CONNECT ${targetHost}:${targetPort}`);

      socket.on("connect", () => {
        state.connected = true;
        log(`[wisp] #${connectionId} stream ${id}: connected ${targetHost}:${targetPort}`);
      });
      socket.on("data", (chunk) => {
        for (let offset = 0; offset < chunk.length; offset += maxPacketBytes) {
          send(
            packetData(id, chunk.subarray(offset, Math.min(chunk.length, offset + maxPacketBytes))),
          );
        }
      });
      socket.on("drain", () => {
        if (!state.closed) send(packetContinue(id, credit));
      });
      socket.on("error", (error) => {
        log(
          `[wisp] #${connectionId} stream ${id}: TCP error ${error?.code ?? error?.message ?? String(error)}`,
        );
        sendClose(id, state, closeReasonForError(error));
      });
      socket.on("end", () => {
        // 对端 FIN：按正常关闭处理（Wisp 没有半关，客户端会当作 EOF）。
        sendClose(id, state, CLOSE_REASON.VOLUNTARY);
      });
      socket.on("close", () => {
        sendClose(id, state, state.connected ? CLOSE_REASON.VOLUNTARY : CLOSE_REASON.NETWORK_ERROR);
      });
    };

    ws.on("message", (data, isBinary) => {
      try {
        if (!isBinary) return;
        const bytes = Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.isBuffer(data)
            ? data
            : Buffer.from(data);
        if (bytes.length < HEADER_BYTES) return;
        const type = bytes[0];
        const id = bytes.readUInt32LE(1);
        const payload = bytes.subarray(HEADER_BYTES);
        if (type === PACKET.CONNECT) {
          if (payload.length < 4) {
            send(packetClose(id, CLOSE_REASON.INVALID_INFO));
            return;
          }
          if (payload[0] !== STREAM_TYPE_TCP) {
            send(packetClose(id, CLOSE_REASON.INVALID_INFO));
            return;
          }
          const targetPort = payload.readUInt16LE(1);
          const targetHost = payload.subarray(3).toString("utf8");
          if (targetHost === "") {
            send(packetClose(id, CLOSE_REASON.INVALID_INFO));
            return;
          }
          try {
            openStream(id, targetHost, targetPort);
          } catch (error) {
            log(
              `[wisp] #${connectionId} stream ${id}: connect failed: ${error?.message ?? String(error)}`,
            );
            send(packetClose(id, CLOSE_REASON.INVALID_INFO));
          }
          return;
        }
        const state = streams.get(id);
        if (state === undefined) return;
        if (type === PACKET.DATA) {
          if (state.closed || payload.length === 0) return;
          let wrote = false;
          try {
            wrote = state.socket.write(payload);
          } catch (error) {
            sendClose(id, state, closeReasonForError(error));
            return;
          }
          // credit 是绝对重置语义：写完立即补满；写缓冲满则等 drain 再补。
          if (wrote) send(packetContinue(id, credit));
          return;
        }
        if (type === PACKET.CLOSE) {
          const reason = payload.length > 0 ? payload[0] : CLOSE_REASON.UNSPECIFIED;
          log(
            `[wisp] #${connectionId} stream ${id}: client closed, reason=0x${reason.toString(16)}`,
          );
          state.closeSent = true;
          state.closed = true;
          streams.delete(id);
          try {
            state.socket.end();
          } catch {
            // ignore
          }
        }
      } catch (error) {
        // 单条坏帧不能打挂服务器：记日志，丢弃这条消息（连接仍可用）。
        log(
          `[wisp] #${connectionId} message handling failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });

    ws.on("close", () => {
      log(`[wisp] #${connectionId} closed (${streams.size} streams)`);
      for (const [id, state] of streams) destroyStream(id, state);
      streams.clear();
    });
    ws.on("error", (error) => {
      log(
        `[wisp] #${connectionId} WebSocket error: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  });

  await new Promise((resolve, reject) => {
    wss.once("listening", resolve);
    wss.once("error", reject);
  });
  const address = wss.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  const url = `ws://${displayHost}:${actualPort}`;
  log(
    `[wisp] listening ${url} (initial credit ${credit} packets, max packet ${maxPacketBytes} B${allow.length > 0 ? `, allow=${allow.join(",")}` : ", outbound unrestricted"})`,
  );

  return {
    url,
    host,
    port: actualPort,
    close: async () => {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => wss.close(() => resolve()));
    },
  };
}

/** 建一条带**连接**超时的 TCP 连接（连接失败用 close frame 报错，不抛到服务器全局）。 */
function createTcpConnection(host, port, timeoutMs) {
  const socket = new Socket();
  socket.setNoDelay(true);
  let connected = false;
  const timer = setTimeout(() => {
    if (!connected)
      socket.destroy(Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" }));
  }, timeoutMs);
  socket.once("connect", () => {
    connected = true;
    clearTimeout(timer);
  });
  socket.once("close", () => clearTimeout(timer));
  socket.connect({ host, port });
  return socket;
}

/** CLI 入口。 */
async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`usage: pnpm wisp [--host 127.0.0.1] [--port 6001] [--credit 64] [--allow a.com,b.com] [--verbose]

Binds loopback by default; outbound targets are unrestricted unless --allow is given
(local development proxy: do not expose it to untrusted networks).
Set it in DSHWeb settings -> network as ws://127.0.0.1:6001, restart, and the guest can reach the network.`);
    return;
  }
  let host = DEFAULTS.host;
  let port = DEFAULTS.port;
  let credit = DEFAULTS.credit;
  let allow = [];
  let verbose = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    switch (arg) {
      case "--host":
        host = value ?? host;
        index += 1;
        break;
      case "--port":
        port = asUint(value, port, "--port");
        index += 1;
        break;
      case "--credit":
        credit = asUint(value, credit, "--credit", { min: 1, max: 65535 });
        index += 1;
        break;
      case "--allow":
        allow = parseAllowList(value);
        index += 1;
        break;
      case "--verbose":
        verbose = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg} (see --help)`);
    }
  }
  const server = await startWispServer({
    host,
    port,
    credit,
    allow,
    log: verbose ? (message) => console.error(message) : () => {},
  });
  console.log(`[wisp] ${server.url}`);
  console.log("[wisp] set this URL in DSHWeb settings -> network and restart; Ctrl+C to stop");
  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(
      `[wisp] failed to start: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
