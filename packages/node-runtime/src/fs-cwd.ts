/**
 * 子进程的 `FsHost`：把相对路径按该进程的 cwd 解析成绝对路径。
 * `fs-binding.ts` 把 path 原样透传给宿主，而 `node script.js` 里的用户代码一定用相对路径。
 * 只做路径归一，其余语义原样交给宿主；符号链接的 target 不归一（它相对链接所在目录解析）。
 */
import { mapFsPaths, type FsHost } from "./fs-host.ts";
import { normalizeAbsolute } from "./fs-tree.ts";

/** 相对路径 → 绝对路径（`normalizeAbsolute` 折叠 `.`/`..`/`//`）。 */
const absolute = (cwd: string, path: string): string =>
  path.startsWith("/") ? normalizeAbsolute(path) : normalizeAbsolute(`${cwd}/${path}`);

/** `cwd` 做成函数：子进程可能在运行期 `process.chdir()`。 */
export function createCwdFsHost(host: FsHost, cwd: () => string): FsHost {
  return mapFsPaths(host, (value) => absolute(cwd(), value));
}
