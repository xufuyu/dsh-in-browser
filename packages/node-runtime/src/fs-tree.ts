/**
 * `/opt/dsh` 的宿主侧只读树：容器解析、Node `fs` 宿主实现、与 capd 宿主的叠加。
 * 同步 fs 等不了消息往返，所以容器（`DSHTREE1`，构建期生成、逐文件 gzip）在 Worker 里一次
 * 取回，读文件 = Map 查找 + 解压；guest 侧 9p 挂载用同一份数据。布局只由 `encodeTreeBlob` 定义。
 */
import { gunzipSync } from "fflate";
import { attachFdTable, FdTable, shareFdTable, type FdEntry } from "./fs/fd-table.ts";
import { errnoFromCode, type ErrnoName } from "./errno.ts";
import {
  DIRENT_DIR,
  DIRENT_FILE,
  DIRENT_LINK,
  errnoOf,
  fillReadBatch,
  fillStatBatch,
  type FsDirent,
  type FsHost,
  type FsReadBatchItem,
  type FsStatBatchItem,
  type FsStats,
} from "./fs-host.ts";

export const TREE_MAGIC = "DSHTREE1";
/** 当前编码版本。解析侧同时接受 v1/v2（没有模块格式字段/模块图）。 */
export const TREE_VERSION = 3;
/** v2：文件条目多了 `f`（模块格式）与 `lv`（预降级版本）。 */
export const TREE_VERSION_V2 = 2;
/** v1：没有模块格式与预降级字段，由运行时嗅探。 */
export const TREE_VERSION_V1 = 1;
const CONTENT_ALIGN = 64 * 1024;

/**
 * 构建期模块图（容器 v3 的 `graph` 字段，格式定义在 `packages/image/src/build/module-graph.ts`）。
 *
 * 编码是"字符串表 + 索引引用"的紧凑形态；解析后转成 Map，运行期只做查表。
 */
export interface TreeModuleGraphData {
  /** 运行期挂载点（写清单的构建器知道发布物会被挂到哪）。 */
  readonly root: string;
  readonly str: readonly string[];
  /** [包名索引, 目录索引]；只收录全树唯一的包名。 */
  readonly pk: readonly (readonly [number, number])[];
  /** 树内真实存在的 `node_modules` 目录（目录索引）。 */
  readonly roots: readonly number[];
  /** [包目录索引, [[依赖名索引, 目标目录索引(-1=没有)]…]…]。 */
  readonly deps: readonly (readonly [number, readonly (readonly [number, number])[]])[];
  readonly stats: {
    readonly packages: number;
    readonly ambiguous: number;
    readonly dependencies: number;
    readonly missing: number;
  };
}

/** 解析后的模块图（运行期形态）。 */
export interface TreePackageGraph {
  /** 安装根（树挂载点）。 */
  readonly installRoot: string;
  /** 包名 → 树内目录（只含全树唯一的包名）。 */
  readonly packages: ReadonlyMap<string, string>;
  /** 树内真实存在的 `node_modules` 目录集合。 */
  readonly packageRoots: ReadonlySet<string>;
  /** 包目录 → 依赖名 → 目标包目录（null = 镜像里没有这条依赖）。 */
  readonly dependencies: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
  /** 因重名（嵌套副本）而没收录的包数（诊断）。 */
  readonly ambiguous: number;
}

/** 构建期判定的模块格式（与 `ModuleLoader` 的 `ModuleRecord["format"]` 同形）。 */
export type TreeEntryFormat = "cjs" | "esm" | "json";

/**
 * 解码头部/索引。
 *
 * 容器字节可能来自 `SharedArrayBuffer`（页面单点 fetch 后共享给多个 Worker）。
 * 浏览器规范禁止 `TextDecoder` 直接解码共享缓冲的视图（会抛 "must not be shared"），
 * 头部与索引很小，共享时先拷一份；内容区保持零拷贝。
 */
const decodeText = (view: Uint8Array): string =>
  new TextDecoder().decode(view.buffer instanceof SharedArrayBuffer ? view.slice() : view);

/** 索引条目（短键是为了省索引体积；9 千条 × 字段名会多出几百 KB）。 */
interface RawEntry {
  p: string;
  t: "f" | "d" | "l";
  m: number;
  s: number;
  c?: number;
  o?: number;
  mt: number;
  l?: string;
  /** 模块格式（v2；仅文件）。 */
  f?: TreeEntryFormat;
  /** 构建期降级的 `TRANSFORM_VERSION`（v2；仅预降级的 ESM 文件）。 */
  lv?: number;
}

/** 树里的一个节点。 */
export interface TreeEntry {
  /** 相对路径（无前导 `/`，根是 `""`）。 */
  readonly path: string;
  readonly type: "f" | "d" | "l";
  /** 权限位（不含类型位）。 */
  readonly mode: number;
  readonly size: number;
  /** 内容区偏移与压缩后长度（仅文件）。 */
  readonly offset: number;
  readonly compressed: number;
  readonly mtimeMs: number;
  /** 符号链接目标（仅链接）。 */
  readonly target: string;
  /** 稳定的 inode 号。 */
  readonly ino: number;
  /** 构建期判定的模块格式（v1 容器没有，需要运行时嗅探）。 */
  readonly format?: TreeEntryFormat;
  /** 构建期已按哪个 `TRANSFORM_VERSION` 降级（内容区就是降级后的 function body）。 */
  readonly lowered?: number;
  /** 目录项（仅目录）。 */
  children?: TreeEntry[];
  /** 首次读取时解压出来的内容。 */
  content?: Uint8Array;
}

/** 解析后的只读卷。 */
export interface TreeVolume {
  readonly entries: ReadonlyMap<string, TreeEntry>;
  readonly root: TreeEntry;
  readonly content: Uint8Array;
  readonly bytes: number;
  readonly indexBytes: number;
  readonly files: number;
  /** 容器版本（v3 起带模块图）。 */
  readonly version: number;
  /** 构建期模块图（v3 容器才有；v1/v2 容器为 undefined，加载器走常规解析）。 */
  readonly graph?: TreePackageGraph;
}

export interface TreeBlobRecord {
  /** 相对路径（posix，无前导 `/`）。 */
  readonly path: string;
  readonly type: "f" | "d" | "l";
  readonly mode: number;
  readonly size: number;
  readonly mtimeMs: number;
  /** 符号链接目标。 */
  readonly target?: string;
  /** gzip 之后的字节（仅文件）。 */
  readonly compressed?: Uint8Array;
  /** 构建期判定的模块格式（仅文件；不填 = 运行时嗅探）。 */
  readonly format?: TreeEntryFormat;
  /** 构建期降级的 `TRANSFORM_VERSION`（内容区已经是降级后的 function body）。 */
  readonly lowered?: number;
}

/**
 * 生成容器：索引 + 内容区。打包器（Node 侧）与测试共用，保证格式只有一处定义。
 *
 * 压缩由调用方做（宿主的 `node:zlib` 比 JS 快得多），这里只负责布局。
 *
 * @param graph - v3 的构建期模块图（可选；不传就是 v2 兼容容器，运行期走常规解析）。
 */
export function encodeTreeBlob(
  records: readonly TreeBlobRecord[],
  graph?: TreeModuleGraphData,
): Uint8Array {
  const sorted = [...records].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const chunks: Uint8Array[] = [];
  let contentBytes = 0;
  const entries: RawEntry[] = [];
  for (const record of sorted) {
    if (record.type === "f") {
      const compressed = record.compressed ?? new Uint8Array(0);
      entries.push({
        p: record.path,
        t: "f",
        m: record.mode,
        s: record.size,
        c: compressed.length,
        o: contentBytes,
        mt: Math.trunc(record.mtimeMs),
        ...(record.format === undefined ? {} : { f: record.format }),
        ...(record.lowered === undefined ? {} : { lv: record.lowered }),
      });
      chunks.push(compressed);
      contentBytes += compressed.length;
    } else if (record.type === "l") {
      entries.push({
        p: record.path,
        t: "l",
        m: record.mode,
        s: 0,
        mt: Math.trunc(record.mtimeMs),
        l: record.target ?? "",
      });
    } else {
      entries.push({
        p: record.path,
        t: "d",
        m: record.mode,
        s: 0,
        mt: Math.trunc(record.mtimeMs),
      });
    }
  }
  const index = new TextEncoder().encode(
    JSON.stringify(graph === undefined ? { entries } : { entries, graph }),
  );
  const contentOffset = Math.ceil((32 + index.length) / CONTENT_ALIGN) * CONTENT_ALIGN;
  const total = contentOffset + contentBytes;
  const blob = new Uint8Array(total);
  const header = new DataView(blob.buffer);
  blob.set(new TextEncoder().encode(TREE_MAGIC), 0);
  header.setUint32(8, TREE_VERSION, true);
  header.setUint32(12, 1, true);
  header.setUint32(16, entries.length, true);
  header.setUint32(20, index.length, true);
  header.setUint32(24, contentOffset, true);
  header.setUint32(28, total, true);
  blob.set(index, 32);
  let cursor = contentOffset;
  for (const chunk of chunks) {
    blob.set(chunk, cursor);
    cursor += chunk.length;
  }
  return blob;
}

/** 解析容器；形状不对时抛带字段的错误（不要静默当成空树）。 */
export function parseTreeBlob(bytes: Uint8Array): TreeVolume {
  if (bytes.byteLength < 32)
    throw new Error(`DSH tree container too small: ${String(bytes.byteLength)} B`);
  const magic = decodeText(bytes.subarray(0, 8));
  if (magic !== TREE_MAGIC)
    throw new Error(
      `DSH tree container magic mismatch: ${JSON.stringify(magic)} (expected ${TREE_MAGIC})`,
    );
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(8, true);
  // v1/v2 容器没有模块图（v1 也没有模块格式字段），必须继续可读。
  if (version !== TREE_VERSION && version !== TREE_VERSION_V2 && version !== TREE_VERSION_V1) {
    throw new Error(
      `DSH tree container version not supported: ${String(version)} (expected ${String(TREE_VERSION_V1)} / ${String(TREE_VERSION_V2)} / ${String(TREE_VERSION)})`,
    );
  }
  const count = view.getUint32(16, true);
  const indexBytes = view.getUint32(20, true);
  const contentOffset = view.getUint32(24, true);
  const total = view.getUint32(28, true);
  if (total !== bytes.byteLength) {
    throw new Error(
      `DSH tree container length mismatch: header says ${String(total)} B, actual ${String(bytes.byteLength)} B`,
    );
  }
  const index = JSON.parse(decodeText(bytes.subarray(32, 32 + indexBytes))) as {
    entries: RawEntry[];
    graph?: TreeModuleGraphData;
  };
  if (!Array.isArray(index.entries) || index.entries.length !== count) {
    throw new Error(
      `DSH tree container entry count mismatch: header says ${String(count)}, index has ${String(index.entries?.length ?? 0)}`,
    );
  }

  const entries = new Map<string, TreeEntry>();
  let nextIno = 1;
  for (const raw of index.entries) {
    if (raw.f !== undefined && raw.f !== "cjs" && raw.f !== "esm" && raw.f !== "json") {
      throw new Error(
        `DSH tree container index has unknown format: ${JSON.stringify(raw.f)} (${raw.p})`,
      );
    }
    const entry: TreeEntry = {
      path: raw.p,
      type: raw.t,
      mode: raw.t === "d" ? 0o755 : raw.t === "l" ? 0o777 : raw.m,
      size: raw.s,
      offset: raw.o ?? 0,
      compressed: raw.c ?? 0,
      mtimeMs: raw.mt,
      target: raw.l ?? "",
      ino: nextIno++,
      ...(raw.f === undefined ? {} : { format: raw.f }),
      ...(raw.lv === undefined ? {} : { lowered: raw.lv }),
    };
    entries.set(entry.path, entry);
  }

  const root: TreeEntry = {
    path: "",
    type: "d",
    mode: 0o755,
    size: 0,
    offset: 0,
    compressed: 0,
    mtimeMs: Date.now(),
    target: "",
    ino: nextIno++,
    children: [],
  };
  for (const entry of entries.values()) {
    const slash = entry.path.lastIndexOf("/");
    const parent = slash < 0 ? root : entries.get(entry.path.slice(0, slash));
    if (parent === undefined)
      throw new Error(`DSH tree container entry has no parent directory: ${entry.path}`);
    (parent.children ??= []).push(entry);
  }

  let files = 0;
  for (const entry of entries.values()) if (entry.type === "f") files += 1;

  const graph = index.graph === undefined ? undefined : parseModuleGraph(index.graph);
  return {
    entries,
    root,
    content: bytes.subarray(contentOffset),
    bytes: bytes.byteLength,
    indexBytes,
    files,
    version,
    ...(graph === undefined ? {} : { graph }),
  };
}

/**
 * 解析模块图：编码是"字符串表 + 索引引用"，这里校验索引并把字符串换回来。
 *
 * 校验从严（索引越界就抛）：容器是发布物，坏索引意味着"路径/依赖表错位"，静默当成
 * 空清单会让运行时退化成逐条探测——那正是这张清单要消除的成本。
 */
function parseModuleGraph(raw: TreeModuleGraphData): TreePackageGraph {
  const text = (index: number, field: string): string => {
    const value = raw.str[index];
    if (typeof value !== "string") {
      throw new Error(
        `DSH tree container module graph ${field} index out of range: ${String(index)} (string table has ${String(raw.str.length)} entries)`,
      );
    }
    return value;
  };
  if (!Array.isArray(raw.pk) || !Array.isArray(raw.deps) || !Array.isArray(raw.roots)) {
    throw new Error("DSH tree container module graph is missing pk/roots/deps");
  }
  const packages = new Map<string, string>();
  for (const pair of raw.pk)
    packages.set(text(pair[0], "package name"), text(pair[1], "package directory"));
  const packageRoots = new Set<string>();
  for (const index of raw.roots) packageRoots.add(text(index, "node_modules root"));
  const dependencies = new Map<string, Map<string, string | null>>();
  for (const edge of raw.deps) {
    const dir = text(edge[0], "dependency source directory");
    const map = new Map<string, string | null>();
    for (const [nameIndex, targetIndex] of edge[1]) {
      map.set(
        text(nameIndex, "dependency name"),
        targetIndex < 0 ? null : text(targetIndex, "dependency target directory"),
      );
    }
    dependencies.set(dir, map);
  }
  return {
    installRoot: normalizeAbsolute(raw.root),
    packages,
    packageRoots,
    dependencies,
    ambiguous: typeof raw.stats?.ambiguous === "number" ? raw.stats.ambiguous : 0,
  };
}

/** 容器索引给模块加载器的提示：格式，以及（可选的）已预降级的版本号。 */
export interface TreeModuleHint {
  readonly format: TreeEntryFormat;
  readonly lowered?: number;
}

/**
 * 查一个**绝对路径**在容器索引里的模块信息；不在挂载点下 / 没标格式时返回 undefined。
 *
 * 只做词法路径归一化（不触盘、不跟随软链）：`/opt/dsh` 是只读树，路径就是索引键。
 * 调用方会先 `realpath`，所以这里拿到的一定是树内真实路径。
 */
export function treeModuleHint(
  volume: TreeVolume,
  mountPath: string,
  filename: string,
): TreeModuleHint | undefined {
  const relative = relativeToMount(mountPath, filename);
  if (relative === null) return undefined;
  const entry = volume.entries.get(relative);
  if (entry === undefined || entry.type !== "f" || entry.format === undefined) return undefined;
  return entry.lowered === undefined
    ? { format: entry.format }
    : { format: entry.format, lowered: entry.lowered };
}

// 路径与错误

/** Node fs 的错误形态：`code` + 负 `errno` + `syscall`/`path`（rimraf 这类代码会读）。 */
function fsError(code: ErrnoName, syscall: string, path: string, message?: string): Error {
  const error = new Error(message ?? `${code}: ${syscall} '${path}'`) as Error & {
    errno: number;
    code: string;
    syscall: string;
    path: string;
  };
  error.code = code;
  error.errno = errnoFromCode(code);
  error.syscall = syscall;
  error.path = path;
  return error;
}

/** 词法归一化：折叠 `//`、去掉 `.`、处理 `..`（不触盘、不跟随链接）。 */
export function normalizeAbsolute(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return `/${out.join("/")}`;
}

/** `path` 在挂载点下时返回相对路径（`""` = 挂载根），否则 null。 */
export function relativeToMount(mountPath: string, path: string): string | null {
  const normalized = normalizeAbsolute(path);
  const mount = normalizeAbsolute(mountPath);
  if (normalized === mount) return "";
  const prefix = mount === "/" ? "/" : `${mount}/`;
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : null;
}

/** 路径是否在挂载点下（叠加宿主用它路由）。 */
export function isUnderMount(mountPath: string, path: string): boolean {
  return relativeToMount(mountPath, path) !== null;
}

/**
 * 挂载点的**祖先目录**（从根到挂载点，不含挂载点本身），例如 `/opt/dsh` → `["/", "/opt"]`。
 *
 * Node 的 `fs.realpathSync`（非 `.native`）是 JS 实现，解析时逐段 lstat，第一步就 lstat 到
 * 挂载点外的祖先（`/opt`），于是每条路径都多绕一次 capd。挂载点存在本身就说明这些祖先目录
 * 存在（挂载语义），由树宿主直接回答，语义没有放宽。
 */
export function mountAncestors(mountPath: string): string[] {
  const parts = normalizeAbsolute(mountPath)
    .split("/")
    .filter((part) => part !== "");
  const ancestors: string[] = [];
  for (let depth = 0; depth < parts.length; depth += 1) {
    ancestors.push(depth === 0 ? "/" : `/${parts.slice(0, depth).join("/")}`);
  }
  return ancestors;
}

/** 挂载链上的一个合成目录（`/opt`、`/` 这类祖先）。 */
interface MountAncestor {
  readonly path: string;
  /** 它下面通往挂载点的那一段名字（`/opt` → `dsh`；`/` → `opt`）。 */
  readonly child: string;
}

// 只读 FsHost

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

/**
 * 只读卷 → `FsHost`（Node 的 fs binding 直接用）。
 *
 * 所有写操作返回 `EROFS`（`link` 是 `EPERM`，与 Linux 对 9p/只读卷的行为一致）。
 * 打开的文件按 inode 保存，改名/删除不影响已打开的句柄（本卷不可改，语义天然满足）。
 *
 * `table` 是运行时的单张 fd 表：树 fd 与 capd/proc/stdio/预取共用一个号空间，
 * 顺序读位置存在表项上。
 */
export function createTreeFsHost(
  volume: TreeVolume,
  mountPath = "/opt/dsh",
  table?: FdTable,
): FsHost {
  let fdTable = table ?? new FdTable();
  const mount = normalizeAbsolute(mountPath);
  /** 挂载链上的祖先目录：存在性是挂载语义给的，不必问宿主（见 {@link mountAncestors}）。 */
  const ancestorOf = new Map<string, MountAncestor>();
  {
    const parts = mount === "/" ? [] : mount.slice(1).split("/");
    const ancestors = mountAncestors(mount);
    for (let index = 0; index < ancestors.length; index += 1) {
      ancestorOf.set(ancestors[index] as string, {
        path: ancestors[index] as string,
        child: parts[index] ?? "",
      });
    }
  }
  /** 祖先目录的 stat：普通可读目录，ino 用挂载链位置（稳定且与卷内 inode 不冲突）。 */
  const ancestorStats = (abs: string): FsStats => {
    const depth = mountAncestors(mount).indexOf(abs);
    return {
      dev: 0x44534857,
      mode: S_IFDIR | 0o755,
      nlink: 2,
      uid: 0,
      gid: 0,
      rdev: 0,
      blksize: 4096,
      ino: 0x7fff_0000 + depth,
      size: 4096,
      blocks: 8,
      atimeMs: 0,
      mtimeMs: 0,
      ctimeMs: 0,
      birthtimeMs: 0,
    };
  };

  const relative = (path: string, syscall: string): string => {
    const rel = relativeToMount(mount, path);
    if (rel === null)
      throw fsError(
        "ENOENT",
        syscall,
        path,
        `ENOENT: ${syscall} '${path}' (not under read-only tree ${mount})`,
      );
    return rel;
  };

  const resolve = (rel: string, follow: boolean, syscall: string, path: string): TreeEntry => {
    const parts = rel === "" ? [] : rel.split("/");
    const resolved: string[] = [];
    const pending = [...parts];
    let hops = 0;
    while (pending.length > 0) {
      const part = pending.shift() as string;
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (resolved.length === 0) throw fsError("ENOENT", syscall, path);
        resolved.pop();
        continue;
      }
      const candidate = [...resolved, part].join("/");
      const entry = volume.entries.get(candidate);
      if (entry === undefined) throw fsError("ENOENT", syscall, path);
      const last = pending.length === 0;
      if (entry.type === "l" && (follow || !last)) {
        hops += 1;
        if (hops > 40) throw fsError("ELOOP", syscall, path);
        if (entry.target.startsWith("/")) {
          const target = relativeToMount(mount, entry.target);
          if (target === null) {
            throw fsError(
              "ENOENT",
              syscall,
              path,
              `ENOENT: ${syscall} '${path}' (link target escapes the volume: ${entry.target})`,
            );
          }
          resolved.length = 0;
          pending.unshift(...target.split("/").filter((value) => value !== ""));
        } else {
          pending.unshift(...entry.target.split("/"));
        }
        continue;
      }
      resolved.push(part);
    }
    if (resolved.length === 0) return volume.root;
    const entry = volume.entries.get(resolved.join("/"));
    if (entry === undefined) throw fsError("ENOENT", syscall, path);
    return entry;
  };

  const absolute = (entry: TreeEntry): string =>
    entry.path === "" ? mount : `${mount}/${entry.path}`;

  const statsOf = (entry: TreeEntry): FsStats => {
    const typeBits = entry.type === "d" ? S_IFDIR : entry.type === "l" ? S_IFLNK : S_IFREG;
    const size = entry.type === "f" ? entry.size : entry.type === "l" ? entry.target.length : 4096;
    return {
      dev: 0x44534857,
      mode: typeBits | (entry.mode & 0o7777),
      nlink: entry.type === "d" ? 2 : 1,
      uid: 0,
      gid: 0,
      rdev: 0,
      blksize: 4096,
      ino: entry.ino,
      size,
      blocks: Math.ceil(size / 512),
      atimeMs: entry.mtimeMs,
      mtimeMs: entry.mtimeMs,
      ctimeMs: entry.mtimeMs,
      birthtimeMs: entry.mtimeMs,
    };
  };

  const contentOf = (entry: TreeEntry): Uint8Array => {
    if (entry.content !== undefined) return entry.content;
    if (entry.type !== "f") throw fsError("EISDIR", "read", absolute(entry));
    entry.content =
      entry.compressed === 0
        ? new Uint8Array(0)
        : gunzipSync(volume.content.subarray(entry.offset, entry.offset + entry.compressed));
    return entry.content;
  };

  const fdOf = (fd: number, syscall: string): FdEntry => {
    const entry = fdTable.get(fd);
    if (entry === undefined || entry.kind !== "tree") throw fsError("EBADF", syscall, String(fd));
    return entry;
  };
  const treeEntryOf = (fd: number, syscall: string): TreeEntry =>
    fdOf(fd, syscall).handle as TreeEntry;

  const treeHost: FsHost = {
    open(path, flags, mode) {
      // Node 的数值 flags：O_WRONLY=1, O_RDWR=2, O_CREAT=64, O_TRUNC=512, O_APPEND=1024。
      if ((flags & (1 | 2 | 64 | 512 | 1024)) !== 0) {
        throw fsError("EROFS", "open", path, `EROFS: cannot write to read-only tree '${path}'`);
      }
      if (ancestorOf.has(normalizeAbsolute(path)))
        throw fsError("EISDIR", "open", path, `EISDIR: open on directory '${path}'`);
      const entry = resolve(relative(path, "open"), true, "open", path);
      if (entry.type === "d")
        throw fsError("EISDIR", "open", path, `EISDIR: open on directory '${path}'`);
      void mode;
      return fdTable.alloc("tree", entry);
    },
    close(fd) {
      const entry = fdTable.get(fd);
      if (entry === undefined || entry.kind !== "tree") throw fsError("EBADF", "close", String(fd));
      fdTable.close(fd);
    },
    read(fd, buffer, offset, length, position) {
      const entry = fdOf(fd, "read");
      const bytes = contentOf(entry.handle as TreeEntry);
      const start = position === null ? entry.position : position;
      const end = Math.min(bytes.length, start + length);
      const count = Math.max(0, end - start);
      buffer.set(bytes.subarray(start, end), offset);
      if (position === null) entry.position = start + count;
      return count;
    },
    write(fd) {
      throw fsError("EROFS", "write", absolute(treeEntryOf(fd, "write")));
    },
    fstat(fd) {
      return statsOf(treeEntryOf(fd, "fstat"));
    },
    stat(path, follow) {
      const ancestor = ancestorOf.get(normalizeAbsolute(path));
      if (ancestor !== undefined) return ancestorStats(ancestor.path);
      return statsOf(resolve(relative(path, "stat"), follow, follow ? "stat" : "lstat", path));
    },
    /**
     * 批量 stat：树里就是 Map 查找，逐条跑即可 —— 关键是**保持接口存在**，否则批量化在
     * 叠加宿主那一层就退化成"对 capd 逐条 stat"，`/opt/dsh` 反而变慢。
     */
    statv(paths, follow) {
      return paths.map((path): FsStatBatchItem => {
        try {
          const ancestor = ancestorOf.get(normalizeAbsolute(path));
          if (ancestor !== undefined) return { stats: ancestorStats(ancestor.path) };
          return {
            stats: statsOf(
              resolve(relative(path, "stat"), follow, follow ? "stat" : "lstat", path),
            ),
          };
        } catch (error) {
          return { code: errnoOf(error) };
        }
      });
    },
    /** 批量读整文件：解压一次就拿到内容（`contentOf` 会缓存解压结果）。 */
    readv(paths) {
      return paths.map((path): FsReadBatchItem => {
        try {
          if (ancestorOf.has(normalizeAbsolute(path))) return { code: "EISDIR" };
          const entry = resolve(relative(path, "read"), true, "read", path);
          if (entry.type === "d") return { code: "EISDIR" };
          return { content: contentOf(entry) };
        } catch (error) {
          return { code: errnoOf(error) };
        }
      });
    },
    fchmod(fd) {
      throw fsError("EROFS", "fchmod", absolute(treeEntryOf(fd, "fchmod")));
    },
    fchown(fd) {
      throw fsError("EROFS", "fchown", absolute(treeEntryOf(fd, "fchown")));
    },
    ftruncate(fd) {
      throw fsError("EROFS", "ftruncate", absolute(treeEntryOf(fd, "ftruncate")));
    },
    fsync() {
      // 只读卷：没有待落盘的东西。
    },
    fdatasync() {
      // 同上。
    },
    mkdir(path, _mode, recursive) {
      // `recursive: true` 对已存在的目录应当成功（Node 的语义）；挂载链祖先也是已存在目录。
      if (ancestorOf.has(normalizeAbsolute(path))) {
        if (recursive === true) return;
        throw fsError("EEXIST", "mkdir", path);
      }
      try {
        const entry = resolve(relative(path, "mkdir"), true, "mkdir", path);
        if (entry.type === "d") return;
      } catch {
        // 不存在 → 下面按只读卷拒绝。
      }
      throw fsError("EROFS", "mkdir", path);
    },
    rmdir(path) {
      throw fsError("EROFS", "rmdir", path);
    },
    unlink(path) {
      throw fsError("EROFS", "unlink", path);
    },
    rename(from, to) {
      throw fsError(
        "EROFS",
        "rename",
        from,
        `EROFS: cannot rename in read-only tree '${from}' -> '${to}'`,
      );
    },
    readdir(path): FsDirent[] {
      const ancestor = ancestorOf.get(normalizeAbsolute(path));
      if (ancestor !== undefined) {
        return ancestor.child === "" ? [] : [{ name: ancestor.child, type: DIRENT_DIR }];
      }
      const entry = resolve(relative(path, "readdir"), true, "readdir", path);
      if (entry.type !== "d") throw fsError("ENOTDIR", "readdir", path);
      return (entry.children ?? []).map((child) => ({
        name: child.path.slice(child.path.lastIndexOf("/") + 1),
        type: child.type === "d" ? DIRENT_DIR : child.type === "l" ? DIRENT_LINK : DIRENT_FILE,
      }));
    },
    realpath(path) {
      const normalized = normalizeAbsolute(path);
      if (ancestorOf.has(normalized)) return normalized;
      return absolute(resolve(relative(path, "realpath"), true, "realpath", path));
    },
    readlink(path) {
      if (ancestorOf.has(normalizeAbsolute(path))) {
        throw fsError("EINVAL", "readlink", path, `EINVAL: not a symbolic link '${path}'`);
      }
      const entry = resolve(relative(path, "readlink"), false, "readlink", path);
      if (entry.type !== "l")
        throw fsError("EINVAL", "readlink", path, `EINVAL: not a symbolic link '${path}'`);
      return entry.target;
    },
    symlink(_target, path) {
      throw fsError("EROFS", "symlink", path);
    },
    link(_existing, next) {
      throw fsError(
        "EPERM",
        "link",
        next,
        `EPERM: read-only tree does not support hard links '${next}'`,
      );
    },
    chmod(path) {
      throw fsError("EROFS", "chmod", path);
    },
    chown(path) {
      throw fsError("EROFS", "chown", path);
    },
    utimes(path) {
      throw fsError("EROFS", "utimes", path);
    },
    futimes(fd) {
      throw fsError("EROFS", "futimes", absolute(treeEntryOf(fd, "futimes")));
    },
    access(path, mode) {
      if (ancestorOf.has(normalizeAbsolute(path))) {
        if ((mode & 2) !== 0) throw fsError("EACCES", "access", path);
        return;
      }
      const entry = resolve(relative(path, "access"), true, "access", path);
      if ((mode & 2) !== 0) throw fsError("EACCES", "access", path);
      if ((mode & 1) !== 0 && (entry.mode & 0o111) === 0) throw fsError("EACCES", "access", path);
    },
    truncate(path) {
      throw fsError("EROFS", "truncate", path);
    },
    copyFile(from, to) {
      throw fsError(
        "EROFS",
        "copyfile",
        from,
        `EROFS: cannot copyFile into read-only tree '${from}' -> '${to}'`,
      );
    },
    mkdtemp(prefix) {
      throw fsError("EROFS", "mkdtemp", prefix);
    },
    statfs(path) {
      void path;
      return {
        dev: 0x44534857,
        mode: 0o040755,
        nlink: volume.files,
        uid: 0,
        gid: 0,
        rdev: 0,
        blksize: 4096,
        ino: 0,
        size: 0,
        blocks: Math.ceil(volume.bytes / 4096),
        atimeMs: 0,
        mtimeMs: 0,
        ctimeMs: 0,
        birthtimeMs: 0,
      };
    },
  };
  attachFdTable(treeHost, {
    get: () => fdTable,
    set: (next) => {
      fdTable = next;
    },
  });
  return treeHost;
}

// 与 capd 宿主叠加

/**
 * 路径别名：把宿主侧的软链路径改写成树内路径。
 *
 * DSH 启动器把 `$DSH_HOME/.../node_modules/<官方 scope>` 软链到 `/opt/dsh`，模块解析从
 * profile 目录出发，候选路径拼成 `/data/...`；而路由是**纯词法前缀**（不跟随软链），这些
 * 探测会全部绕回 capd。别名让"软链路径"在路由层直接落进树。
 */
export interface FsAlias {
  /** 软链所在的路径（绝对路径）。 */
  readonly from: string;
  /** 树内的真实目标（必须在挂载点下）。 */
  readonly to: string;
}

/**
 * 把只读树叠在 capd 宿主前面：`/opt/dsh`（含别名）走树，其余（`/data`、`/tmp`、
 * `/workspace`）原样走 capd。
 *
 * fd 类方法按 fd 归属路由——不能按"当前目录"猜，Node 的 `read(fd)` 不带路径。
 */
export function createOverlayFsHost(
  mountPath: string,
  tree: FsHost,
  base: FsHost,
  aliases: readonly FsAlias[] = [],
  table?: FdTable,
): FsHost {
  // 两个 backing 必须共用同一张 fd 表：树的 fd 与 capd 的 fd 在同一个号空间里，
  // 靠表项的 kind 路由（不再用"高位区间"猜归属）。
  let fdTable = table ?? shareFdTable([tree, base]);

  const normalizedAliases = aliases
    .map((alias) => ({ from: normalizeAbsolute(alias.from), to: normalizeAbsolute(alias.to) }))
    // 目标必须在挂载点下：否则别名会把请求发给一个读不到它的宿主。
    .filter((alias) => alias.from !== alias.to && isUnderMount(mountPath, alias.to))
    // 最长前缀优先：有嵌套别名时不能先命中短的那个。
    .sort((a, b) => b.from.length - a.from.length);

  /**
   * 挂载链上的祖先目录（`/opt`、`/`）：路由给树宿主回答。
   *
   * 原因是挂载语义（见 {@link mountAncestors}）：逐段 lstat 的 JS `realpathSync` 每个文件
   * 都要问一次 `/opt`。**只路由祖先目录本身**：祖先下面的其它路径（`/opt/node_modules`
   * 之类）仍按原样走 base，树宿主不替宿主文件系统编造内容。
   */
  const mountChain = new Set(mountAncestors(mountPath));

  /** 命中别名时返回树内路径，否则 null。 */
  const aliasPath = (path: string): string | null => {
    const normalized = normalizeAbsolute(path);
    for (const alias of normalizedAliases) {
      if (normalized === alias.from) return alias.to;
      if (normalized.startsWith(`${alias.from}/`))
        return alias.to + normalized.slice(alias.from.length);
    }
    return null;
  };

  /**
   * 路径 → (宿主, 实际下发的路径)。
   *
   * 别名命中时下发的必须是树内绝对路径；普通树路径保留原始写法（树宿主自己归一化），
   * 这样 capd 侧的相对路径语义不受影响。
   */
  const route = (path: string): { host: FsHost; path: string } => {
    const mapped = aliasPath(path);
    if (mapped !== null) return { host: tree, path: mapped };
    if (isUnderMount(mountPath, path)) return { host: tree, path };
    if (mountChain.has(normalizeAbsolute(path))) return { host: tree, path };
    return { host: base, path };
  };
  /** fd 归属由共享表的表项 kind 决定（不按区间猜）。 */
  const hostOfFd = (fd: number): FsHost => (fdTable.kindOf(fd) === "tree" ? tree : base);

  const overlayHost: FsHost = {
    flock(fd, op) {
      // 只读树没有文件锁：EROFS 比"静默成功"诚实（tryLock 会如实失败）。
      const host = hostOfFd(fd);
      if (host.flock === undefined) {
        throw fsError("EROFS", "flock", String(fd), "read-only tree has no file locks");
      }
      host.flock(fd, op);
    },
    open(path, flags, mode) {
      const target = route(path);
      return target.host.open(target.path, flags, mode);
    },
    close(fd) {
      hostOfFd(fd).close(fd);
    },
    read(fd, buffer, offset, length, position) {
      return hostOfFd(fd).read(fd, buffer, offset, length, position);
    },
    write(fd, buffer, offset, length, position) {
      return hostOfFd(fd).write(fd, buffer, offset, length, position);
    },
    fstat(fd) {
      return hostOfFd(fd).fstat(fd);
    },
    stat(path, follow) {
      const target = route(path);
      return target.host.stat(target.path, follow);
    },
    /**
     * 批量 stat：按路由把路径分组（树 / 宿主），每组只发**一次**批量请求，再按原始顺序
     * 拼回去。这样跨挂载点的候选列表（`/opt/dsh` 与 `/data` 混着问）仍然是一次往返。
     */
    statv(paths, follow) {
      const out: FsStatBatchItem[] = new Array(paths.length);
      const groups = new Map<FsHost, Array<{ index: number; path: string }>>();
      paths.forEach((path, index) => {
        const target = route(path);
        const item = { index, path: target.path };
        const list = groups.get(target.host);
        if (list === undefined) groups.set(target.host, [item]);
        else list.push(item);
      });
      for (const [host, items] of groups) {
        fillStatBatch(out, host, items, follow);
      }
      return out;
    },
    /** 批量读整文件：同 `statv`，按路由分组后各发一次。 */
    readv(paths) {
      const out: FsReadBatchItem[] = new Array(paths.length);
      const groups = new Map<FsHost, Array<{ index: number; path: string }>>();
      paths.forEach((path, index) => {
        const target = route(path);
        const item = { index, path: target.path };
        const list = groups.get(target.host);
        if (list === undefined) groups.set(target.host, [item]);
        else list.push(item);
      });
      for (const [host, items] of groups) {
        fillReadBatch(out, host, items);
      }
      return out;
    },
    fchmod(fd, mode) {
      hostOfFd(fd).fchmod(fd, mode);
    },
    fchown(fd, uid, gid) {
      hostOfFd(fd).fchown(fd, uid, gid);
    },
    ftruncate(fd, length) {
      hostOfFd(fd).ftruncate(fd, length);
    },
    fsync(fd) {
      hostOfFd(fd).fsync(fd);
    },
    fdatasync(fd) {
      hostOfFd(fd).fdatasync(fd);
    },
    mkdir(path, mode, recursive) {
      const target = route(path);
      target.host.mkdir(target.path, mode, recursive);
    },
    rmdir(path) {
      const target = route(path);
      target.host.rmdir(target.path);
    },
    unlink(path) {
      const target = route(path);
      target.host.unlink(target.path);
    },
    rename(from, to) {
      // 任一端在只读树里都必须按只读失败，不能真动另一端的文件。
      const source = route(from);
      const destination = route(to);
      if (source.host === tree || destination.host === tree) {
        tree.rename(source.path, destination.path);
        return;
      }
      base.rename(from, to);
    },
    readdir(path) {
      const target = route(path);
      return target.host.readdir(target.path);
    },
    realpath(path) {
      const target = route(path);
      return target.host.realpath(target.path);
    },
    readlink(path) {
      // 别名根本身是宿主侧软链：真实语义应返回它的目标，而不是树里同名目录。
      const normalized = normalizeAbsolute(path);
      const exact = normalizedAliases.find((alias) => alias.from === normalized);
      if (exact !== undefined) return exact.to;
      const target = route(path);
      return target.host.readlink(target.path);
    },
    symlink(target, path, type) {
      const destination = route(path);
      destination.host.symlink(target, destination.path, type);
    },
    link(existing, next) {
      const source = route(existing);
      const destination = route(next);
      if (source.host === tree || destination.host === tree) {
        tree.link(source.path, destination.path);
        return;
      }
      base.link(existing, next);
    },
    chmod(path, mode) {
      const target = route(path);
      target.host.chmod(target.path, mode);
    },
    chown(path, uid, gid) {
      const target = route(path);
      target.host.chown(target.path, uid, gid);
    },
    utimes(path, atime, mtime) {
      const target = route(path);
      target.host.utimes(target.path, atime, mtime);
    },
    futimes(fd, atime, mtime) {
      hostOfFd(fd).futimes(fd, atime, mtime);
    },
    access(path, mode) {
      const target = route(path);
      target.host.access(target.path, mode);
    },
    truncate(path, length) {
      const target = route(path);
      target.host.truncate(target.path, length);
    },
    copyFile(from, to, mode) {
      const source = route(from);
      const destination = route(to);
      if (source.host === tree || destination.host === tree) {
        tree.copyFile(source.path, destination.path, mode);
        return;
      }
      base.copyFile(from, to, mode);
    },
    mkdtemp(prefix) {
      const target = route(prefix);
      return target.host.mkdtemp(target.path);
    },
    statfs(path) {
      const target = route(path);
      return target.host.statfs(target.path);
    },
  };
  attachFdTable(overlayHost, {
    get: () => fdTable,
    set: (next) => {
      fdTable = next;
      shareFdTable([tree, base], next);
    },
  });
  return overlayHost;
}
