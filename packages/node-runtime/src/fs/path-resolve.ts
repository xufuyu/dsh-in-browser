/**
 * capd fs 的**路径解析流水线**（只此一份）：normalize → cwd 展开 → `/proc/self` 改写 →
 * 本地只读树路由（别名 + 挂载链祖先）→ 判定这条路径由 `/proc` 虚拟视图、树宿主还是 capd 回答。
 *
 * 为什么单独一份：同步 lane 与异步 lane 必须用**同一套规则**，否则 `fs.promises` 读
 * `/opt/dsh` 或 profile 的 `node_modules/<scope>` 别名时会绕回 capd，比同步路径还慢。
 * 树别名/挂载链祖先的实现仍在 `../fs-local-route.ts`（生产装配把它作为 `local` 注入），
 * 本模块只负责流水线本身；cwd 与 guest pid 都可能变，所以按函数注入。
 */

import type { FsHost } from "../fs-host.ts";
import { normalizeAbsolute } from "../fs-tree.ts";

/** 命中本地只读树时异步宿主实际调用的宿主与路径（别名已经映射到树内）。 */
export interface AsyncFsLocalRoute {
  readonly host: FsHost;
  readonly path: string;
}

/** 一条路径由哪个 backing 回答。 */
export interface ResolvedPath {
  readonly kind: "proc" | "tree" | "capd";
  readonly path: string;
}

export interface PathResolverOptions {
  /**
   * 本地只读树路由：`/opt/dsh`、别名路径与挂载链祖先走内存树（与同步 lane 的
   * overlay 宿主同一套路由规则），不绕 capd。返回 null 表示"走异步 lane"。
   */
  readonly local?: (path: string) => AsyncFsLocalRoute | null;
  /**
   * 树别名的**根路径**本身是宿主侧软链：`readlink` 要返回它的目标，而不是树里的同名
   * 目录（叠加宿主对真实软链的语义）。返回 null 表示不是别名根。
   */
  readonly localLink?: (path: string) => string | null;
  /** `process.cwd()`：相对路径按它展开（与同步链的 cwd 宿主同一规则）。 */
  readonly cwd?: () => string;
  /** 子运行时的 guest pid：`/proc/self` 必须重写到它（否则读到 capd 自己的 stat）。 */
  readonly selfPid?: () => number;
}

/** 一次装配得到的解析器：流水线是纯函数，cwd/pid/别名都由构造参数注入。 */
export interface PathResolver {
  /** normalize → cwd → `/proc/self` 改写，再判定这条路径由哪个 backing 回答。 */
  resolve(path: string): ResolvedPath;
  /** 本地只读树路由（别名已映射到树内路径）；未命中返回 null。 */
  localOf(path: string): AsyncFsLocalRoute | null;
  /** 树别名的根路径本身是宿主侧软链时返回它的目标；不是别名根返回 null。 */
  localLink(path: string): string | null;
}

export function createPathResolver(options: PathResolverOptions = {}): PathResolver {
  const localOf = (path: string): AsyncFsLocalRoute | null =>
    options.local === undefined ? null : options.local(path);

  /** 树别名的根路径本身是宿主侧软链：返回它的目标；不是别名根返回 null。 */
  const localLink = (path: string): string | null =>
    options.localLink === undefined ? null : options.localLink(path);

  /**
   * 异步路径解析：与同步链**同一套规则**。
   *
   * 相对路径 → 按 `process.cwd()` 展开；`/proc/self` → 重写到 guest pid（否则 capd 在
   * 自己的进程里解析，读到的是 capd 的 stat）；`/proc` 前缀 → 虚拟视图；其余交给树本地
   * 路由，未命中才走 capd 异步 lane。
   */
  const cwdOf = options.cwd ?? (() => "/");
  const selfPidOf = options.selfPid ?? (() => 0);
  /**
   * 绝对路径判定：运行时的根是 POSIX `/`；但单测/宿主 transport 会直接传宿主
   * Windows 盘符路径（`C:\...`），不能把它们当相对路径拼到 cwd 上。
   */
  const isAbsolutePath = (path: string): boolean =>
    path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
  const absolutePath = (path: string): string =>
    isAbsolutePath(path) ? path : normalizeAbsolute(`${cwdOf()}/${path}`);
  const rewriteSelfProc = (path: string): string => {
    const pid = selfPidOf();
    if (pid <= 0) return path;
    if (path === "/proc/self") return `/proc/${String(pid)}`;
    if (path.startsWith("/proc/self/")) {
      return `/proc/${String(pid)}${path.slice("/proc/self".length)}`;
    }
    return path;
  };
  const resolve = (path: string): ResolvedPath => {
    const absolute = rewriteSelfProc(absolutePath(path));
    if (absolute === "/proc" || absolute.startsWith("/proc/")) {
      return { kind: "proc", path: absolute };
    }
    return localOf(absolute) === null
      ? { kind: "capd", path: absolute }
      : { kind: "tree", path: absolute };
  };

  return { resolve, localOf, localLink };
}
