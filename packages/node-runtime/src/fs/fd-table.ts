/**
 * 每个运行时一张 **FdTable**：扮演内核那张“进程 fd 表”的角色。
 *
 * 为什么需要它：文件世界被切成几块 backing —— capd 里的真实文件（fd 由 guest 发号）、
 * `/opt/dsh` 只读树（内容在 SAB 里）、`/proc` 虚拟视图、stdio（0/1/2 是帧不是文件）、
 * 异步 lane 的预取句柄。没有一张统一的表，同步与异步就会各自发号：`await fsp.open()`
 * 拿到的 fd 传给 `fs.fstatSync()` 会 EBADF，不同 backings 的号段还可能撞车
 * （capd 从 1 开始发号 → 和 stdio 撞）。
 *
 * 设计要点：
 * - **号带属主 tag**：`fd = (ownerTag << 24) | index`。跨运行时误用 fd 时，对方表里
 *   查不到这个号（tag 不匹配）→ 确定性 EBADF，而不是随机读到别的文件。
 * - **只有一张表**：backing 只存“句柄 + kind”，发号/回收/顺序位置都在这张表里；
 *   各宿主不再自己维护 fd 计数器。
 * - **句柄不透明**：`handle` 由各 backing 自己解释（capd 的真实 fd、树条目、proc 虚拟
 *   文件、预取状态……）。表不关心语义，只保证号与生命周期。
 */

/** backing 类型：决定 fd 操作由谁来执行。 */
export type FdKind = "capd" | "tree" | "proc" | "stdio" | "prefetch";

/** 一个打开的 fd。`position` 只在 `position === null` 的顺序读写里使用。 */
export interface FdEntry {
  readonly kind: FdKind;
  /** backing 私有句柄（capd 真实 fd / TreeEntry / proc 虚拟文件 / 预取状态）。 */
  readonly handle: unknown;
  /** 顺序读写位置（`read(fd, buf, off, len, null)` 之后前进）。 */
  position: number;
}

/** tag 位于 fd 的高 8 位；低 24 位是表内下标。 */
const TAG_SHIFT = 24;
const INDEX_MASK = 0xff_ff_ff;
/** 合法 tag：1..254（0 留给“无属主”，255 保留）。 */
export const MAX_FD_TAG = 254;
/**
 * 建表时默认的属主 tag。
 *
 * 单测/宿主 fs 探针只有一张表，用 1 即可；运行时由宿主给每个子进程分配独立 tag
 * （避免两个运行时的 fd 数字意外相等）。
 */
export const DEFAULT_FD_TAG = 1;

/** 表里的号用完了（单进程打开 1600 万个 fd，实际不可达）。 */
export class FdTableFullError extends Error {
  constructor() {
    super("fd table is full");
    this.name = "FdTableFullError";
  }
}

export class FdTable {
  readonly ownerTag: number;
  readonly #entries = new Map<number, FdEntry>();
  #next = 1;

  constructor(ownerTag: number = DEFAULT_FD_TAG) {
    if (!Number.isInteger(ownerTag) || ownerTag < 1 || ownerTag > MAX_FD_TAG) {
      throw Object.assign(
        new Error(`fd owner tag must be an integer in 1..${String(MAX_FD_TAG)}`),
        { code: "EINVAL" },
      );
    }
    this.ownerTag = ownerTag;
  }

  /** 发一个号。`handle` 由 backing 解释；`position` 是顺序读写起点。 */
  alloc(kind: FdKind, handle: unknown, position = 0): number {
    if (this.#next > INDEX_MASK) throw new FdTableFullError();
    const fd = (this.ownerTag << TAG_SHIFT) | this.#next;
    this.#next += 1;
    this.#entries.set(fd, { kind, handle, position });
    return fd;
  }

  /** 查条目；tag 不匹配/号不存在都返回 undefined（调用方按 EBADF 处理）。 */
  get(fd: number): FdEntry | undefined {
    if (!Number.isInteger(fd) || fd < 0) return undefined;
    if (fd >>> TAG_SHIFT !== this.ownerTag) return undefined;
    return this.#entries.get(fd);
  }

  /** 取走并删除（close 语义）。 */
  close(fd: number): FdEntry | undefined {
    const entry = this.get(fd);
    if (entry === undefined) return undefined;
    this.#entries.delete(fd);
    return entry;
  }

  kindOf(fd: number): FdKind | undefined {
    return this.get(fd)?.kind;
  }

  has(fd: number): boolean {
    return this.get(fd) !== undefined;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** 诊断：按 kind 统计打开数。 */
  countByKind(): Record<FdKind, number> {
    const counts: Record<FdKind, number> = {
      capd: 0,
      tree: 0,
      proc: 0,
      stdio: 0,
      prefetch: 0,
    };
    for (const entry of this.#entries.values()) counts[entry.kind] += 1;
    return counts;
  }

  /** 运行时销毁时清空（stdio 的 0/1/2 不在这张表里）。 */
  clear(): void {
    this.#entries.clear();
    this.#next = 1;
  }

  /** 关掉某类 backing 的全部 fd（invalidate/销毁；其它 backing 不受影响）。 */
  closeKind(kind: FdKind): number {
    let closed = 0;
    for (const [fd, entry] of [...this.#entries]) {
      if (entry.kind !== kind) continue;
      this.#entries.delete(fd);
      closed += 1;
    }
    return closed;
  }
}

// 宿主对象上的表访问器：让组合器（overlay/stdio/…）能把同一张表共享给多个宿主，
// 而不需要改一大片构造签名。宿主可能是 Proxy（单测里的假 fs 用 get trap 应答一切属性），
// 所以读访问器时必须校验形状，不能假设属性存在就一定是访问器。

const FD_TABLE_ACCESS = Symbol.for("dshweb.fdTable.access");

export interface FdTableAccess {
  readonly get: () => FdTable;
  readonly set: (table: FdTable) => void;
}

/** 读宿主上的访问器；形状不对（含 Proxy 假应答）时返回 undefined。 */
function accessOf(host: object): FdTableAccess | undefined {
  const value = (host as { [FD_TABLE_ACCESS]?: unknown })[FD_TABLE_ACCESS];
  if (typeof value !== "object" || value === null) return undefined;
  const access = value as Partial<FdTableAccess>;
  if (typeof access.get !== "function" || typeof access.set !== "function") return undefined;
  return access as FdTableAccess;
}

/** 把表访问器挂到宿主对象上（`host` 可以是 FsHost 或 AsyncFsHost）。 */
export function attachFdTable(host: object, access: FdTableAccess): void {
  (host as { [FD_TABLE_ACCESS]?: FdTableAccess })[FD_TABLE_ACCESS] = access;
}

export function fdTableOf(host: object): FdTable | undefined {
  return accessOf(host)?.get();
}

/**
 * 让多个宿主共用一张表，返回它。
 *
 * 已显式传 `preferred`（运行时装配）时用它；否则沿用第一个能给出表，再否则新建。
 * 组合器在**构造时**调用（此时还没有 fd 打开），所以重新绑定是安全的。
 */
export function shareFdTable(hosts: readonly object[], preferred?: FdTable): FdTable {
  const table =
    preferred ?? hosts.map((host) => fdTableOf(host)).find((t) => t !== undefined) ?? new FdTable();
  for (const host of hosts) accessOf(host)?.set(table);
  return table;
}
