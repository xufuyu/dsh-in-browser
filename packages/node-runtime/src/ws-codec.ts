/**
 * RFC 6455 帧编解码（页面预览 relay 用）：relay 在原始 TCP 字节流上自己完成握手/掩码/帧解析。
 * 只支持"单帧消息"（FIN=1）；DSH 的 WebSocket 消息都很小。
 */

export const WS_OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const;

export interface WebSocketFrame {
  readonly opcode: number;
  readonly payload: Uint8Array;
}

/** 编一帧；客户端发出的帧必须 mask。 */
export function encodeWebSocketFrame(
  opcode: number,
  payload: Uint8Array,
  masked: boolean,
): Uint8Array {
  const length = payload.length;
  const header = length < 126 ? 2 : length <= 0xffff ? 4 : 10;
  const maskBytes = masked ? 4 : 0;
  const frame = new Uint8Array(header + maskBytes + length);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (length < 126) {
    frame[1] = (masked ? 0x80 : 0) | length;
  } else if (length <= 0xffff) {
    frame[1] = (masked ? 0x80 : 0) | 126;
    frame[2] = (length >> 8) & 0xff;
    frame[3] = length & 0xff;
    offset = 4;
  } else {
    frame[1] = (masked ? 0x80 : 0) | 127;
    const view = new DataView(frame.buffer);
    view.setUint32(2, Math.floor(length / 2 ** 32));
    view.setUint32(6, length >>> 0);
    offset = 10;
  }
  if (masked) {
    const mask = new Uint8Array(4);
    (
      globalThis.crypto as { getRandomValues<T extends ArrayBufferView>(array: T): T }
    ).getRandomValues(mask);
    frame.set(mask, offset);
    for (let index = 0; index < length; index += 1)
      frame[offset + 4 + index] = payload[index] ^ mask[index % 4];
  } else {
    frame.set(payload, offset);
  }
  return frame;
}

/** 解出所有完整帧；不完整的尾巴通过 `rest` 返回。 */
export function parseWebSocketFrames(buffer: Uint8Array): {
  frames: WebSocketFrame[];
  rest: Uint8Array;
} {
  const frames: WebSocketFrame[] = [];
  let offset = 0;
  for (;;) {
    if (buffer.length - offset < 2) break;
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (buffer.length - cursor < 2) break;
      length = (buffer[cursor] << 8) | buffer[cursor + 1];
      cursor += 2;
    } else if (length === 127) {
      if (buffer.length - cursor < 8) break;
      const view = new DataView(buffer.buffer, buffer.byteOffset + cursor, 8);
      length = Number(view.getBigUint64(0));
      cursor += 8;
    }
    const maskBytes = masked ? 4 : 0;
    if (buffer.length - cursor < maskBytes + length) break;
    let payload = buffer.subarray(cursor + maskBytes, cursor + maskBytes + length);
    if (masked) {
      const mask = buffer.subarray(cursor, cursor + 4);
      payload = payload.map((byte, index) => byte ^ mask[index % 4]);
    }
    frames.push({ opcode, payload });
    offset = cursor + maskBytes + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}
