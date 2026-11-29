/**
 * Node 内建模块源码包（`vendor/node-lib.bundle` + `index.json`）：由
 * `tools/build-node-lib.mjs` 从目标版本 Node 二进制的 `process.binding('natives')` 导出，
 * 版本与二进制一致，不依赖源码树布局。
 */

export interface LibIndex {
  readonly version: string;
  readonly count: number;
  readonly modules: Readonly<Record<string, readonly [number, number]>>;
}

export interface LibParts {
  readonly index: LibIndex;
  readonly bytes: Uint8Array;
}

const decoder = new TextDecoder();

export class LibBundle {
  private readonly index: LibIndex;
  private readonly bytes: Uint8Array;
  private readonly cache = new Map<string, string>();

  constructor(parts: LibParts) {
    this.index = parts.index;
    this.bytes = parts.bytes;
  }

  get version(): string {
    return this.index.version;
  }

  get count(): number {
    return this.index.count;
  }

  has(id: string): boolean {
    return Object.hasOwn(this.index.modules, id);
  }

  ids(): string[] {
    return Object.keys(this.index.modules);
  }

  /** 模块源码（UTF-8）；不存在返回 `undefined`。 */
  source(id: string): string | undefined {
    const cached = this.cache.get(id);
    if (cached !== undefined) return cached;
    const entry = this.index.modules[id];
    if (entry === undefined) return undefined;
    const [offset, length] = entry;
    // `slice()`：bundle 可能由 SharedArrayBuffer 支撑，TextDecoder 只收 ArrayBuffer 视图。
    const text = decoder.decode(this.bytes.slice(offset, offset + length));
    this.cache.set(id, text);
    return text;
  }
}
