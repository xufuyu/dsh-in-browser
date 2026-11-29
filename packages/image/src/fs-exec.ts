/**
 * 9p 挂 Windows 目录没有可执行位：`stat` 报 `-rw-rw-rw-`，guest 里执行会直接
 * `Permission denied`。这个包装把 mode 改成 0755。
 *
 * 只服务探针/开发期（把宿主目录挂进 guest）；树容器里的 mode 来自构建产物。
 */
import type { Fs, FsAttr } from "unkernel";

const DIR_MODE = 0o755;
const FILE_MODE = 0o755;

export function execable(inner: Fs): Fs {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "getattr") {
        return async (path: string): Promise<FsAttr> => {
          const attr = await target.getattr(path);
          return { ...attr, mode: attr.type === "dir" ? DIR_MODE : FILE_MODE };
        };
      }
      if (prop === "readdir") {
        return async (path: string) => {
          const entries = await target.readdir(path);
          // readdir 返回的条目也带 mode，同样要修，否则 `ls -l` 与实际不符
          return entries.map((e) => ({ ...e, mode: e.type === "dir" ? DIR_MODE : FILE_MODE }));
        };
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
}
