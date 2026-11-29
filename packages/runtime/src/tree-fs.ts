/**
 * `/opt/dsh` 的 9p 数据源（VM Worker 侧）：把宿主预构建的只读树挂进 guest。
 * 9p 服务端必须用本 Worker 自己的树：DSH Worker 的同步 `fs` 调用会停在 `Atomics.wait`
 * 上、冻住它的事件循环，由它应答 guest 的 9p 请求会让读 `/opt/dsh` 的进程（含 capd）超时死锁。
 */
import { createTreeFsHost, parseTreeBlob, type TreeVolume } from "@dshweb/node-runtime/fs-tree";
import type { FsHost } from "@dshweb/node-runtime";

type FsFileType = "file" | "dir" | "symlink";

interface UnkernelAttr {
  readonly type: FsFileType;
  readonly mode: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly nlink: number;
}

interface UnkernelDirEntry {
  readonly name: string;
  readonly type: FsFileType;
}

interface UnkernelOpenFlags {
  readonly read: boolean;
  readonly write: boolean;
  readonly truncate: boolean;
  readonly append: boolean;
}

interface UnkernelFile {
  read(offset: number, length: number): Promise<Uint8Array>;
  getattr(): Promise<UnkernelAttr>;
  close(): Promise<void>;
}

/** unkernel `Fs` 的结构形状（`vm.mount()` 收它）。 */
export interface UnkernelTreeFs {
  getattr(path: string): Promise<UnkernelAttr>;
  readdir(path: string): Promise<UnkernelDirEntry[]>;
  readlink(path: string): Promise<string>;
  open(path: string, flags: UnkernelOpenFlags): Promise<UnkernelFile>;
}

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

const DIRENT_DIR = 2;
const DIRENT_LINK = 3;

function typeOfMode(mode: number): FsFileType {
  const bits = mode & S_IFMT;
  return bits === S_IFDIR ? "dir" : bits === S_IFLNK ? "symlink" : "file";
}

function typeOfDirent(type: number): FsFileType {
  if (type === DIRENT_DIR) return "dir";
  if (type === DIRENT_LINK) return "symlink";
  return "file";
}

/** `FsHost`（Node 侧的形状）→ unkernel `Fs`（9p 服务端用的形状）。 */
export function createUnkernelTreeFs(host: FsHost): UnkernelTreeFs {
  const attrOf = (path: string): UnkernelAttr => {
    // 9p 的 walk/getattr 语义是 lstat：符号链接本身要作为链接返回，由 guest 内核解析。
    const stats = host.stat(path, false);
    return {
      type: typeOfMode(stats.mode),
      mode: stats.mode & 0o7777,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      nlink: stats.nlink,
    };
  };
  return {
    async getattr(path) {
      return attrOf(path);
    },
    async readdir(path) {
      return host
        .readdir(path)
        .map((entry) => ({ name: entry.name, type: typeOfDirent(entry.type) }));
    },
    async readlink(path) {
      return host.readlink(path);
    },
    async open(path, flags) {
      const fd = host.open(path, flags.write || flags.truncate || flags.append ? 1 : 0, 0o644);
      return {
        async read(offset, length) {
          const buffer = new Uint8Array(length);
          const count = host.read(fd, buffer, 0, length, offset);
          return buffer.subarray(0, count);
        },
        async getattr() {
          return attrOf(path);
        },
        async close() {
          host.close(fd);
        },
      };
    },
  };
}

/** 取回并解析树容器；出错时给一条能照着做的错误。 */
export async function loadTreeVolume(url: URL | string): Promise<TreeVolume> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Failed to load /opt/dsh tree container: HTTP ${String(response.status)}. ` +
        "Run `pnpm image:blob` (writes dist/dsh-tree.bin) at the repository root, then retry.",
    );
  }
  return parseTreeBlob(new Uint8Array(await response.arrayBuffer()));
}

/** 容器 → 可挂载的只读 `Fs`（根就是挂载点）。 */
export function createTreeFs(volume: TreeVolume): UnkernelTreeFs {
  return createUnkernelTreeFs(createTreeFsHost(volume, "/"));
}
