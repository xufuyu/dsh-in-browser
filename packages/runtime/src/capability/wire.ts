/**
 * capability 二进制帧协议（capd ↔ VM Worker ↔ Broker）。
 *
 *   offset size 字段
 *   0      1    magic 'D' (0x44)
 *   1      1    version 2
 *   2      1    type：0=request，1=response
 *   3      1    flags（response：1=error，2=json body，4=binary body）
 *   4      4    id（u32 LE）
 *   8      2    opLen（u16 LE；response 恒 0）
 *   10     2    status（u16 LE；request 恒 0）
 *   12     4    metaLen（u32 LE）
 *   16     4    bodyLen（u32 LE）
 *   20     4    realm（u32 LE；request 的 fd 属主 realm，response 原样回显）
 *   24     ...  op（request） + meta（JSON params） + body
 *
 * 连接上只跑这个帧格式，没有 method/path/header/状态行语义。元数据是紧凑 JSON
 * （路径/flag/offset 等标量），大块文件内容走二进制 body；批量 op（statv/readv）把 JSON
 * 放在 body、meta 为空。预览代理到 guest 端口的那条路仍是真 HTTP。
 */

export const WIRE_MAGIC = 0x44;
export const WIRE_VERSION = 2;
export const WIRE_HEADER_BYTES = 24;
export const WIRE_TYPE_REQUEST = 0;
export const WIRE_TYPE_RESPONSE = 1;
export const WIRE_FLAG_ERROR = 1;
export const WIRE_FLAG_JSON = 2;
export const WIRE_FLAG_BINARY = 4;
export const WIRE_MAX_OP_BYTES = 0xff;
export const WIRE_MAX_META_BYTES = 16 * 1024 * 1024;
export const WIRE_MAX_BODY_BYTES = 32 * 1024 * 1024;

export type WireBodyKind = "empty" | "json" | "binary";

export interface WireRequest {
  readonly id: number;
  readonly op: string;
  readonly params: Record<string, unknown>;
  readonly body?: Uint8Array;
  /**
   * fd 属主 realm（每个运行时一个，0 = 父侧/探针）。capd 按 realm 分 fd 表，
   * 跨 realm 的 fd 在 capd 侧同样是 EBADF。
   */
  readonly realm?: number;
}

export interface WireResponse {
  readonly id: number;
  readonly status: number;
  readonly error: boolean;
  readonly kind: WireBodyKind;
  readonly body: Uint8Array;
  /** 回显请求的 realm（capd 原样带回；转发层不用改）。 */
  readonly realm?: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const writeU32 = (view: DataView, offset: number, value: number): void => {
  view.setUint32(offset, value >>> 0, true);
};
const writeU16 = (view: DataView, offset: number, value: number): void => {
  view.setUint16(offset, value & 0xffff, true);
};

/** 编码一条 request 帧。params 必须能 JSON.stringify。 */
export function encodeWireRequest(request: WireRequest): Uint8Array {
  const op = encoder.encode(request.op);
  if (op.byteLength === 0 || op.byteLength > WIRE_MAX_OP_BYTES) {
    throw Object.assign(new Error(`invalid capability op length: ${String(op.byteLength)}`), {
      code: "EINVAL",
    });
  }
  const meta =
    request.params === undefined || Object.keys(request.params).length === 0
      ? new Uint8Array(0)
      : encoder.encode(JSON.stringify(request.params));
  const body = request.body ?? new Uint8Array(0);
  if (meta.byteLength > WIRE_MAX_META_BYTES || body.byteLength > WIRE_MAX_BODY_BYTES) {
    throw Object.assign(new Error("capability request exceeds frame size limit"), {
      code: "ERR_DSH_CAP_TOO_LARGE",
    });
  }
  const out = new Uint8Array(WIRE_HEADER_BYTES + op.byteLength + meta.byteLength + body.byteLength);
  out[0] = WIRE_MAGIC;
  out[1] = WIRE_VERSION;
  out[2] = WIRE_TYPE_REQUEST;
  out[3] = 0;
  const view = new DataView(out.buffer);
  writeU32(view, 4, request.id);
  writeU16(view, 8, op.byteLength);
  writeU16(view, 10, 0);
  writeU32(view, 12, meta.byteLength);
  writeU32(view, 16, body.byteLength);
  writeU32(view, 20, request.realm ?? 0);
  out.set(op, WIRE_HEADER_BYTES);
  out.set(meta, WIRE_HEADER_BYTES + op.byteLength);
  out.set(body, WIRE_HEADER_BYTES + op.byteLength + meta.byteLength);
  return out;
}

export interface WireFrameHeader {
  readonly type: number;
  readonly flags: number;
  readonly id: number;
  readonly opLen: number;
  readonly status: number;
  readonly metaLen: number;
  readonly bodyLen: number;
  /** fd 属主 realm（0 = 父侧/探针；capd 按它分 fd 表）。 */
  readonly realm: number;
}

/** 解析 24 字节帧头；magic/version 不对时抛 EINVAL。 */
export function decodeWireHeader(bytes: Uint8Array): WireFrameHeader {
  if (bytes.byteLength < WIRE_HEADER_BYTES) {
    throw Object.assign(new Error("incomplete capability frame header"), { code: "EINVAL" });
  }
  if (bytes[0] !== WIRE_MAGIC) {
    throw Object.assign(new Error(`invalid capability frame magic: 0x${bytes[0].toString(16)}`), {
      code: "EINVAL",
    });
  }
  if (bytes[1] !== WIRE_VERSION) {
    throw Object.assign(new Error(`unsupported capability frame version: ${String(bytes[1])}`), {
      code: "EINVAL",
    });
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    type: bytes[2],
    flags: bytes[3],
    id: view.getUint32(4, true),
    opLen: view.getUint16(8, true),
    status: view.getUint16(10, true),
    metaLen: view.getUint32(12, true),
    bodyLen: view.getUint32(16, true),
    realm: view.getUint32(20, true),
  };
}

export function decodeWireRequest(header: WireFrameHeader, payload: Uint8Array): WireRequest {
  const opBytes = payload.subarray(0, header.opLen);
  const metaBytes = payload.subarray(header.opLen, header.opLen + header.metaLen);
  const body = payload.subarray(header.opLen + header.metaLen);
  const op = decoder.decode(opBytes);
  let params: Record<string, unknown> = {};
  if (metaBytes.byteLength > 0) {
    try {
      const parsed = JSON.parse(decoder.decode(metaBytes)) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("meta is not a JSON object");
      }
      params = parsed as Record<string, unknown>;
    } catch (error) {
      throw Object.assign(
        new Error(
          `capability meta is not a valid JSON object: ${error instanceof Error ? error.message : String(error)}`,
        ),
        {
          code: "EINVAL",
        },
      );
    }
  }
  return { id: header.id, op, params, body, realm: header.realm };
}

export function encodeWireResponse(response: WireResponse): Uint8Array {
  const flags =
    (response.error ? WIRE_FLAG_ERROR : 0) |
    (response.kind === "json" ? WIRE_FLAG_JSON : 0) |
    (response.kind === "binary" ? WIRE_FLAG_BINARY : 0);
  const body = response.body;
  if (body.byteLength > WIRE_MAX_BODY_BYTES) {
    throw Object.assign(new Error("capability response exceeds frame size limit"), {
      code: "ERR_DSH_CAP_TOO_LARGE",
    });
  }
  const out = new Uint8Array(WIRE_HEADER_BYTES + body.byteLength);
  out[0] = WIRE_MAGIC;
  out[1] = WIRE_VERSION;
  out[2] = WIRE_TYPE_RESPONSE;
  out[3] = flags;
  const view = new DataView(out.buffer);
  writeU32(view, 4, response.id);
  writeU16(view, 8, 0);
  writeU16(view, 10, response.status);
  writeU32(view, 12, 0);
  writeU32(view, 16, body.byteLength);
  writeU32(view, 20, response.realm ?? 0);
  out.set(body, WIRE_HEADER_BYTES);
  return out;
}

export function decodeWireResponse(header: WireFrameHeader, body: Uint8Array): WireResponse {
  const flags = header.flags;
  return {
    id: header.id,
    status: header.status,
    error: (flags & WIRE_FLAG_ERROR) !== 0,
    kind:
      (flags & WIRE_FLAG_JSON) !== 0
        ? "json"
        : (flags & WIRE_FLAG_BINARY) !== 0
          ? "binary"
          : "empty",
    body,
    realm: header.realm,
  };
}

/** 只读地 peek 一个 request 的 op（VM Worker 判断是否 `proc-*` 拦截用）。 */
export function peekWireRequestOp(bytes: Uint8Array): string | null {
  try {
    const header = decodeWireHeader(bytes);
    return decoder.decode(bytes.subarray(WIRE_HEADER_BYTES, WIRE_HEADER_BYTES + header.opLen));
  } catch {
    return null;
  }
}

/**
 * 客户端侧：Broker 回传的响应帧 → Fetch 形状。
 *
 * 帧解析只在客户端做一次（Broker 只做透明转发），两条客户端（DSH Worker / 页面）
 * 用同一份实现，避免"Broker 解一遍、客户端再猜一遍"的语义分叉。
 */
export interface WireResponseView {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
  readonly error: boolean;
  /** body 的语义（json/binary/empty）：同步 lane 的客户端按它决定返回值还是原始 body。 */
  readonly kind: WireBodyKind;
}

export function decodeResponseFrame(frame: ArrayBuffer | Uint8Array): WireResponseView {
  const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
  const header = decodeWireHeader(bytes.subarray(0, WIRE_HEADER_BYTES));
  const response = decodeWireResponse(header, bytes.subarray(WIRE_HEADER_BYTES));
  const headers: Record<string, string> =
    response.kind === "json"
      ? { "content-type": "application/json" }
      : response.kind === "binary"
        ? { "content-type": "application/octet-stream" }
        : {};
  return {
    status: response.status,
    statusText: "",
    headers,
    body: response.body,
    error: response.error,
    kind: response.kind,
  };
}
