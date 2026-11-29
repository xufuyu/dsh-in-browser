/**
 * 异步 fs 宿主的本地只读树路由：决定哪些路径可以就地由树宿主回答、哪些必须走 capd 异步 lane。
 *
 * 同步 lane 的规则在 `createOverlayFsHost` 里；异步 lane 必须用**同一套规则**，否则
 * `fs.promises` 读 `/opt/dsh` 或 profile 的 `node_modules/<scope>` 别名时会绕回 capd，
 * 比同步路径还慢。bootstrap（父侧）与 runtime-host（子进程）共用这一份。
 */
import type { FsHost } from "./fs-host.ts";
import type { AsyncFsLocalRoute } from "./fs-capd.ts";
import { isUnderMount, mountAncestors, normalizeAbsolute, type FsAlias } from "./fs-tree.ts";

export interface TreeLocalRouteOptions {
  /** 树的挂载点（`/opt/dsh`）。 */
  readonly mountPath: string;
  /** 已经建好的树宿主（异步 lane 与同步 lane 共用同一个 `TreeVolume`）。 */
  readonly host: FsHost;
  /** 宿主侧软链路径 → 树内路径（profile 的 `node_modules/<官方 scope>`）。 */
  readonly aliases?: readonly FsAlias[];
}

export interface TreeLocalRoute {
  readonly route: (path: string) => AsyncFsLocalRoute | null;
  readonly link: (path: string) => string | null;
}

export function createTreeLocalRoute(options: TreeLocalRouteOptions): TreeLocalRoute {
  const mount = normalizeAbsolute(options.mountPath);
  const host = options.host;
  const normalizedAliases = (options.aliases ?? [])
    .map((alias) => ({ from: normalizeAbsolute(alias.from), to: normalizeAbsolute(alias.to) }))
    // 目标必须在挂载点下：否则别名会把请求发给一个读不到它的宿主（与 overlay 同规则）。
    .filter((alias) => alias.from !== alias.to && isUnderMount(mount, alias.to))
    .sort((a, b) => b.from.length - a.from.length);
  /** 挂载链祖先（`/`、`/opt`）：存在性是挂载语义给的，树宿主直接回答。 */
  const mountChain = new Set(mountAncestors(mount));

  const route = (path: string): AsyncFsLocalRoute | null => {
    const normalized = normalizeAbsolute(path);
    for (const alias of normalizedAliases) {
      if (normalized === alias.from) return { host, path: alias.to };
      if (normalized.startsWith(`${alias.from}/`)) {
        return { host, path: alias.to + normalized.slice(alias.from.length) };
      }
    }
    if (isUnderMount(mount, path)) return { host, path };
    if (mountChain.has(normalized)) return { host, path };
    return null;
  };
  /** 别名根本身是宿主侧软链：readlink 要返回真实目标（overlay 的语义）。 */
  const link = (path: string): string | null => {
    const normalized = normalizeAbsolute(path);
    const exact = normalizedAliases.find((alias) => alias.from === normalized);
    return exact === undefined ? null : exact.to;
  };
  return { route, link };
}
