/**
 * 文件面板的 fs 客户端：把 `parent.__dshwebBridge.control("fs.*")` 包成有类型的 API。
 * 控制面在页面主线程（`packages/app/src/main.ts`），经 Broker 的 page lane 到 capd；
 * 插件不碰 Node 的 fs，也不假设自己与 guest 同进程。
 * 跨 realm：`instanceof Uint8Array` 不成立，一律用 `ArrayBuffer.isView` / `toString` 判断。
 */

import type { FsEntry } from "./model.ts";

export type { FsEntry, FsEntryKind } from "./model.ts";

export type Control = (op: string, payload?: unknown) => Promise<unknown>;

export interface FsStat {
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink" | "other";
  readonly size: number;
  readonly mode: number;
  readonly mtimeMs: number;
  /** ino + mtimeNs + size；保存时用于冲突检测。 */
  readonly version: string;
}

export interface FsListResult {
  readonly path: string;
  readonly entries: readonly FsEntry[];
}

export interface FsReadResult {
  readonly stat: FsStat;
  readonly data: Uint8Array;
}

export interface FsRangeResult extends FsReadResult {
  readonly offset: number;
}

export type FsWriteResult =
  | { readonly status: "ok"; readonly stat: FsStat }
  | { readonly status: "conflict"; readonly stat: FsStat | null };

/** 复制/移动的计数；`mode` 只在移动时有意义（同盘 rename / 跨盘 copy+删）。 */
export interface FsTransferResult {
  readonly files: number;
  readonly bytes: number;
  readonly mode?: "rename" | "copy";
}

export interface FsApi {
  list(path: string): Promise<FsListResult>;
  stat(path: string): Promise<FsStat | null>;
  read(path: string): Promise<FsReadResult>;
  /** 分块读（下载大文件用）；`length` 由页面钳到 capd 单帧上限以内。 */
  readRange(path: string, offset: number, length: number): Promise<FsRangeResult>;
  write(path: string, data: Uint8Array, expectedVersion?: string | null): Promise<FsWriteResult>;
  mkdir(path: string, recursive?: boolean): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string, recursive?: boolean): Promise<void>;
  /** 递归复制（目录会建目录）；目标已存在时默认失败（EEXIST）。 */
  copy(from: string, to: string, overwrite?: boolean): Promise<FsTransferResult>;
  /** 移动：同盘 rename，跨盘（EXDEV）自动退化成复制 + 删除源。 */
  move(from: string, to: string): Promise<FsTransferResult>;
}

function wrapControl(call: (op: string, payload?: unknown) => unknown): Control {
  return (op, payload) => {
    try {
      return Promise.resolve(call(op, payload));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

/**
 * 沿同源父窗口链找控制面（最多 8 层）。
 *
 * 与 `@dshweb/status` 的探测保持一致：预览 DSH 自身时会多嵌一层，桥在更外层；
 * 跨源读取会抛错，直接断开。控制面不存在时返回 undefined，由 UI 显示真实原因。
 */
export function resolveControl(): Control | undefined {
  let win: Window | undefined = typeof window === "undefined" ? undefined : window;
  let depth = 0;
  while (win !== undefined && depth < 8) {
    let bridge: { control?: unknown } | undefined;
    try {
      bridge = (win as Window & { __dshwebBridge?: { control?: unknown } }).__dshwebBridge;
    } catch {
      bridge = undefined;
    }
    if (bridge !== undefined && typeof bridge.control === "function") {
      const call = (bridge.control as (op: string, payload?: unknown) => unknown).bind(bridge);
      return wrapControl(call);
    }
    let alias: unknown;
    try {
      alias = (win as Window & { __dshwebControl?: unknown }).__dshwebControl;
    } catch {
      alias = undefined;
    }
    if (typeof alias === "function")
      return wrapControl(alias as (op: string, payload?: unknown) => unknown);
    let parent: Window | undefined;
    try {
      parent = win.parent;
    } catch {
      parent = undefined;
    }
    if (parent === undefined || parent === win) break;
    win = parent;
    depth += 1;
  }
  return undefined;
}

export function errorText(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
    try {
      const json = JSON.stringify(error);
      if (typeof json === "string" && json !== "{}") return json;
    } catch {
      // 循环对象：落到 String()。
    }
  }
  return String(error);
}

/** 跨 realm 的二进制 → 本地 Uint8Array（复制一份，避免持有别的 realm 的 buffer）。 */
export function toBytes(value: unknown): Uint8Array {
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    return new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
  }
  if (Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
    return new Uint8Array(value as ArrayBuffer);
  }
  throw new Error("capability returned binary data that is neither Uint8Array nor ArrayBuffer");
}

/** 只做形状校验：页面已经校验过一次，这里防的是协议漂移。 */
function asStat(value: unknown): FsStat {
  if (value === null || typeof value !== "object") throw new Error("fs.stat returned a non-object");
  const stat = value as Partial<FsStat>;
  if (typeof stat.path !== "string" || typeof stat.version !== "string") {
    throw new Error("fs.stat result is missing path/version");
  }
  return stat as FsStat;
}

function asEntry(value: unknown): FsEntry {
  if (value === null || typeof value !== "object")
    throw new Error("fs.list entry is not an object");
  const entry = value as Partial<FsEntry>;
  if (typeof entry.name !== "string" || entry.name === "")
    throw new Error("fs.list entry is missing name");
  const kind =
    entry.kind === "directory" ||
    entry.kind === "file" ||
    entry.kind === "symlink" ||
    entry.kind === "other"
      ? entry.kind
      : "other";
  return {
    name: entry.name,
    kind,
    link: entry.link === true,
    size: typeof entry.size === "number" && Number.isFinite(entry.size) ? entry.size : null,
    mtimeMs:
      typeof entry.mtimeMs === "number" && Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : null,
  };
}

function asTransfer(value: unknown): FsTransferResult {
  const result = (value ?? {}) as Partial<FsTransferResult>;
  return {
    files: typeof result.files === "number" ? result.files : 0,
    bytes: typeof result.bytes === "number" ? result.bytes : 0,
    ...(result.mode === "rename" || result.mode === "copy" ? { mode: result.mode } : {}),
  };
}

export function createFs(control: Control): FsApi {
  return {
    async list(path) {
      const result = (await control("fs.list", { path })) as Partial<FsListResult> | undefined;
      if (result === undefined || !Array.isArray(result.entries)) {
        throw new Error("fs.list entries are not an array");
      }
      return {
        path: typeof result.path === "string" ? result.path : path,
        entries: result.entries.map(asEntry),
      };
    },

    async stat(path) {
      const result = await control("fs.stat", { path });
      return result === null || result === undefined ? null : asStat(result);
    },

    async read(path) {
      const result = (await control("fs.read", { path })) as
        { readonly stat?: unknown; readonly data?: unknown } | undefined;
      if (result === undefined || result.stat === undefined)
        throw new Error("fs.read did not return stat");
      return { stat: asStat(result.stat), data: toBytes(result.data) };
    },

    async readRange(path, offset, length) {
      const result = (await control("fs.read", { path, offset, length })) as
        { readonly stat?: unknown; readonly offset?: unknown; readonly data?: unknown } | undefined;
      if (result === undefined || result.stat === undefined)
        throw new Error("fs.read did not return stat");
      return {
        stat: asStat(result.stat),
        offset: typeof result.offset === "number" ? result.offset : offset,
        data: toBytes(result.data),
      };
    },

    async write(path, data, expectedVersion) {
      const result = (await control("fs.write", {
        path,
        data,
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      })) as Partial<FsWriteResult> | undefined;
      if (result === undefined || (result.status !== "ok" && result.status !== "conflict")) {
        throw new Error("fs.write returned an unknown result");
      }
      if (result.status === "ok") return { status: "ok", stat: asStat(result.stat) };
      return { status: "conflict", stat: result.stat === null ? null : asStat(result.stat) };
    },

    async mkdir(path, recursive = false) {
      await control("fs.mkdir", { path, recursive });
    },

    async rename(from, to) {
      await control("fs.rename", { from, to });
    },

    async remove(path, recursive = false) {
      await control("fs.remove", { path, recursive });
    },

    async copy(from, to, overwrite = false) {
      return asTransfer(await control("fs.copy", { from, to, overwrite }));
    },

    async move(from, to) {
      return asTransfer(await control("fs.move", { from, to }));
    },
  };
}
