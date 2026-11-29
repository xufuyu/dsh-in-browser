/**
 * capd TCP 数据面的**协议知识**（不碰 I/O）：token 行、`OK` / `ERR <code> <message>` 握手行，
 * 以及"行尾之后都是载荷"的切分规则。
 *
 * 为什么单独一个模块：这条握手有两处消费者 —— 浏览器侧的 node 运行时
 * （`net/capd-transport.ts`：同步 capability lane + MessagePort 数据面）和 VM Worker 的预览
 * 连接器（`runtime/src/capd-connect.ts`：异步 capability 帧 + vsock Web Streams）。两边的
 * I/O 形状不同，但**协议细节一样**：capd 改一次要同时改两处，所以常量、切分与错误解析只留一份。
 *
 * 关键约束（`capd/src/tcp.rs` 侧的对应实现）：`OK\n` 很可能与第一条业务数据（例如一个 64 KiB
 * 的 WS 大帧）在**同一次读**里到达。所以必须先找行尾、再判断握手行长度上限，行尾之后的所有
 * 字节都要原样交还给调用方 —— 任何"整块大小检查"都会把合法的带数据 ack 误判成脏 token 行，
 * 或者更糟：直接丢掉整块。
 */

/** 数据面首帧 `token\n` 的长度上限（capd 侧 token 最多 128 B，这里留余量）。 */
export const CAPD_TOKEN_LINE_MAX = 1024;

/** 握手行（`OK` 或一行 `ERR …`）的长度上限。**不含**行尾之后的载荷字节。 */
export const CAPD_HANDSHAKE_MAX_BYTES = 4096;

const NEWLINE = 0x0a;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** 一次 `readCapdHandshake` 的结论：还不够、成功了（附剩余载荷）、或者 capd 拒绝了这次握手。 */
export type CapdHandshake =
  | { readonly kind: "need-more" }
  | { readonly kind: "ok"; readonly rest: Uint8Array }
  | {
      readonly kind: "error";
      /** 原始行（诊断用）。 */
      readonly line: string;
      /**
       * capd 的 errno 名字（`ERR ENOENT …` 的第一段）；**认不出这一行时是 `null`**。
       * 这里不替调用方决定"协议错"该报哪个 errno —— node 侧要 EINVAL、VM 侧要 EPROTO。
       */
      readonly code: string | null;
      /** capd 的错误说明（认不出这一行时是"无法解析"的说明）。 */
      readonly message: string;
    };

/**
 * 把已读到的字节按握手协议切一刀。
 *
 * - 还没有换行 → `need-more`（调用方继续读，并自己判断是否超过 {@link CAPD_HANDSHAKE_MAX_BYTES}）；
 * - 第一行是 `OK` → `ok`，`rest` 是同一批里多读到的载荷，**必须**交还给调用方；
 * - 其它行 → `error`，按 `ERR <code> <message>` 解析（解析不出来就是 `EPROTO`）。
 *
 * 行尾兼容 `\r\n`（capd 现在只发 `\n`，但客户端不该因为它换行风格而炸）。
 */
export function readCapdHandshake(buffer: Uint8Array): CapdHandshake {
  const offset = indexOfNewline(buffer);
  if (offset < 0) return { kind: "need-more" };
  const line = decoder.decode(buffer.subarray(0, offset)).replace(/\r$/u, "");
  const rest = buffer.subarray(offset + 1);
  if (line === "OK") return { kind: "ok", rest };
  return { kind: "error", line, ...parseHandshakeErrorLine(line) };
}

/**
 * 编码数据面的那一行 token。
 *
 * @throws 当 token 超过 {@link CAPD_TOKEN_LINE_MAX}（capd 会把这行当脏数据，连接直接断）。
 */
export function encodeCapdTokenLine(token: string): Uint8Array {
  const bytes = encoder.encode(`${token}\n`);
  if (bytes.byteLength > CAPD_TOKEN_LINE_MAX) {
    throw new Error(
      `data plane token line is ${String(bytes.byteLength)} B, over the ` +
        `${String(CAPD_TOKEN_LINE_MAX)} B limit (capd rejects dirty token lines)`,
    );
  }
  return bytes;
}

/**
 * 解析 `ERR <CODE> <message>`。capd 在握手阶段只用这一种带内错误；解析不出来就返回
 * `code: null`（调用方自己决定报哪个 errno），不把半截文本当 code。
 */
function parseHandshakeErrorLine(line: string): { code: string | null; message: string } {
  const match = /^ERR\s+(\S+)(?:\s+(.*))?$/u.exec(line);
  if (match === null) {
    return {
      code: null,
      message: `unrecognized data plane handshake reply: ${JSON.stringify(line)}`,
    };
  }
  const message = match[2];
  return {
    code: match[1] ?? null,
    message:
      message !== undefined && message.length > 0 ? message : "data plane handshake rejected",
  };
}

function indexOfNewline(bytes: Uint8Array): number {
  for (let index = 0; index < bytes.byteLength; index += 1) {
    if (bytes[index] === NEWLINE) return index;
  }
  return -1;
}
