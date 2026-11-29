/**
 * capability 二进制帧的 socket 读写：给 VM Worker 的 capd 连接池用。
 * 帧是固定 {@link WIRE_HEADER_BYTES} 字节头 + op/meta/body，请求一问一答、连接上没有
 * 多余字节，所以只需 `readExactly`，不需要按空行/边界找包的状态机。
 */
import type { GuestSocket } from "../bridge.ts";
import { WIRE_HEADER_BYTES, WIRE_MAGIC } from "./wire.ts";

const HEADER_BYTES = WIRE_HEADER_BYTES;

const readExactly = async (
  socket: GuestSocket,
  length: number,
  deadline: number,
): Promise<Uint8Array> => {
  const reader = socket.readable.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (received < length) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("capability frame read timed out");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("capability frame read timed out")), remaining);
      });
      let result: { done: boolean; value?: Uint8Array };
      try {
        result = await Promise.race([reader.read(), timeout]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (result.done === true) throw new Error("capability connection closed mid-frame");
      if (result.value !== undefined && result.value.byteLength > 0) {
        chunks.push(result.value);
        received += result.value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/** 读一条完整 response 帧（header + payload）。 */
export async function readWireFrame(socket: GuestSocket, timeoutMs: number): Promise<Uint8Array> {
  const deadline = Date.now() + timeoutMs;
  const header = await readExactly(socket, HEADER_BYTES, deadline);
  if (header[0] !== WIRE_MAGIC) throw new Error("invalid capability response frame magic");
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const opLen = view.getUint16(8, true);
  const metaLen = view.getUint32(12, true);
  const bodyLen = view.getUint32(16, true);
  const payload = await readExactly(socket, opLen + metaLen + bodyLen, deadline);
  const out = new Uint8Array(HEADER_BYTES + payload.byteLength);
  out.set(header, 0);
  out.set(payload, HEADER_BYTES);
  return out;
}

/** 写一整帧（header + payload）。 */
export async function writeWireFrame(socket: GuestSocket, frame: Uint8Array): Promise<void> {
  const writer = socket.writable.getWriter();
  try {
    await writer.write(frame);
    await writer.ready;
  } finally {
    writer.releaseLock();
  }
}
