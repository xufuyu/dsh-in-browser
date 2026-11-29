/**
 * `internalBinding('fs')`：Node 的 `lib/fs.js` 与 `internal/fs/promises` 直接调用它。
 * 三种调用形态：同步（没有 token）、回调（`FSReqCallback`，`oncomplete(errno, result)` 的 errno
 * 是 `null` 或负 errno）、Promise（`kUsePromises`）。装配了 {@link AsyncFsHost} 时后两种走异步
 * lane，否则退回同步调用；参数校验、Stats/Dirent 包装、streams 全由 Node 源码做，这里只做映射。
 */
import type { AsyncFsHost, FsStatFsExtras } from "./fs-capd.ts";
import { errnoFromCode } from "./errno.ts";
import { encodeString, utf8Decode, utf8Encode } from "./bytes.ts";
import {
  DIRENT_BLOCK,
  DIRENT_CHAR,
  DIRENT_DIR,
  DIRENT_FILE,
  DIRENT_FIFO,
  DIRENT_LINK,
  DIRENT_SOCKET,
  type FsDirent,
  type FsHost,
  type FsStats,
} from "./fs-host.ts";

// Node 的 stat buffer 是 **18** 个字段：前 10 个是数值，后 8 个是 4 组 (秒, 纳秒)。
// 浮点版和 BigInt 版布局一致，只是元素类型不同（见 `internal/fs/utils` 的 getStatsFromBinding）。
const STAT_FIELDS = 18;

const timeSpec = (ms: number): [number, number] => {
  const seconds = Math.trunc(ms / 1000);
  return [seconds, Math.round((ms - seconds * 1000) * 1e6)];
};

function statsBuffer(stats: FsStats): Float64Array {
  const buffer = new Float64Array(STAT_FIELDS);
  const head = [
    stats.dev,
    stats.mode,
    stats.nlink,
    stats.uid,
    stats.gid,
    stats.rdev,
    stats.blksize,
    stats.ino,
    stats.size,
    stats.blocks,
  ];
  head.forEach((value, index) => {
    buffer[index] = value;
  });
  const times = [stats.atimeMs, stats.mtimeMs, stats.ctimeMs, stats.birthtimeMs];
  times.forEach((ms, index) => {
    const [seconds, nanoseconds] = timeSpec(ms);
    buffer[10 + index * 2] = seconds;
    buffer[11 + index * 2] = nanoseconds;
  });
  return buffer;
}

function statsBigBuffer(stats: FsStats): BigInt64Array {
  const buffer = new BigInt64Array(STAT_FIELDS);
  const head = [
    stats.dev,
    stats.mode,
    stats.nlink,
    stats.uid,
    stats.gid,
    stats.rdev,
    stats.blksize,
    stats.ino,
    stats.size,
    stats.blocks,
  ];
  head.forEach((value, index) => {
    buffer[index] = BigInt(Math.trunc(value));
  });
  const times = [stats.atimeMs, stats.mtimeMs, stats.ctimeMs, stats.birthtimeMs];
  times.forEach((ms, index) => {
    const [seconds, nanoseconds] = timeSpec(ms);
    buffer[10 + index * 2] = BigInt(seconds);
    buffer[11 + index * 2] = BigInt(nanoseconds);
  });
  return buffer;
}

function errnoOf(error: unknown): number {
  const value = (error as { errno?: unknown })?.errno;
  const errno = typeof value === "number" ? value : -5;
  return errno < 0 ? errno : -errno;
}

// capd 的错误只有 code（没有数字 errno）；Node 的 fs 代码有时会读 errno，这里补上负 errno。
/** 把宿主/capd 的错误规范成 Node fs 的错误形态（Error + code/errno）。 */
const capabilityError = (error: unknown): Error => {
  if (error instanceof Error) {
    const typed = error as Error & { code?: string; errno?: number };
    if (typeof typed.errno !== "number" && typeof typed.code === "string") {
      typed.errno = errnoFromCode(typed.code);
    }
    return typed;
  }
  return Object.assign(new Error(String(error)), { code: "EIO", errno: -5 });
};

/** Node 的 fs 函数把 path 规范成 string | Buffer 后才交给 binding；binding 收到的两种都要能接。 */
type PathInput = string | Uint8Array;

/**
 * 把 binding 收到的路径规范成字符串。
 *
 * 为什么需要：内建的 rimraf（`internal/fs/rimraf.js`，`fs.rm` 走它）用 Buffer 拼子路径，
 * 再调 `lstat`/`readdir`/`rmdir`/`unlink`；capd 的 capability 协议是 JSON 字符串，
 * Uint8Array 直接进 params 会变成 `{"0":47,…}`，到 capd 就成了缺字段。
 * Node 自己也是按 UTF-8 字节路径处理的；guest 侧 capd 只认 UTF-8 字符串，非 UTF-8
 * 字节名本来也无法表达（这是 capd 协议的限制，不是这里吞掉的）。
 *
 * 注意：`writeFileUtf8`/`readFileUtf8` 的 fast path 会把 **fd 数字**当第一个参数传进来
 * （`lib/fs.js` 先判 `isInt32(path)`），那两条方法自己处理 fd，不走这里。
 */
const pathOf = (value: PathInput): string => {
  if (typeof value === "string") return value;
  if (ArrayBuffer.isView(value)) return utf8Decode(value as Uint8Array);
  return String(value);
};

/** 读错误码（宿主/capd 的错误都带 `code`）。 */
const codeOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : undefined;
};

/** `throwIfNoEntry: false` 时要吞掉的错误：ENOENT，以及父路径是文件时的 ENOTDIR。 */
const isNoEntry = (error: unknown): boolean => {
  const code = codeOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
};

/** `mode` 的文件类型位是不是目录（`S_IFMT`/`S_IFDIR`）。 */
const isDirectoryMode = (mode: number): boolean => (mode & 0o170000) === 0o040000;

/** 递归删树时的子路径拼接（宿主 win32 也接受 "/"）。 */
const childOf = (parent: string, name: string): string =>
  parent.endsWith("/") || parent.endsWith("\\") ? `${parent}${name}` : `${parent}/${name}`;

/**
 * `ERR_FS_EISDIR`：Node 的 C++ binding 在"非递归删目录"时抛的错误。
 * 该错误只有 `code`，没有 errno/syscall/path（公开 API 的 `fs.rmSync(dir)` 在 JS 层
 * `validateRmOptionsSync` 就被拦成 SystemError，到不了 binding；这里保持契约同形）。
 */
const eisdirError = (path: string): Error =>
  Object.assign(new Error(`Path is a directory: ${path}`), { code: "ERR_FS_EISDIR" });

/**
 * rmSync 会重试的错误码（与 `internal/fs/rimraf.js` 的 retryErrorCodes 一致）。
 *
 * Node 的 C++ binding 在单次 syscall 内部重试；我们在整次 rm 操作外面重试 ——
 * 已删掉的条目第二次会走 ENOENT 静默路径，对外可见语义相同（最多 maxRetries 次、
 * 每次间隔 retryDelay ms）。
 */
const RM_RETRYABLE = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);

/**
 * 同步 sleep：rmSync 的 retryDelay 在 Node 里是**阻塞线程**的（C++ `uv_sleep`）。
 * 浏览器 Worker 里用 `Atomics.wait` 真睡眠；主线程/无 SharedArrayBuffer 时退回忙等
 * （宁可短暂耗 CPU，也不"假装等过"）。
 */
const sleepSync = (delayMs: number): void => {
  if (!(delayMs > 0)) return;
  if (typeof SharedArrayBuffer === "function" && typeof Atomics === "object") {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      return;
    } catch {
      // 主线程不允许 Atomics.wait：落到忙等。
    }
  }
  const deadline = Date.now() + delayMs;
  while (Date.now() < deadline) {
    // 忙等
  }
};

/** Node 的异步 fs 用这个对象收结果；`fs` 会把自己的回调赋给 `oncomplete`。 */
export class FSReqCallback {
  oncomplete: (err: Error | null, result?: unknown) => void = () => {};
}

/** `fs.promises` 使用的"返回 Promise"标记。 */
export const K_USE_PROMISES = Symbol("kUsePromises");

/**
 * 异步 fs 请求计入活动句柄：`pnpm install` 这类"主 promise 已返回、后台还有 fd/读写在飞"
 * 的进程不能提前退出。只在宿主方法返回 Promise 时计数，settle 即释放。
 */
function trackedAsyncFsHost(
  host: AsyncFsHost | undefined,
  activity?: import("./activity.ts").ActivityTracker,
): AsyncFsHost | undefined {
  if (host === undefined || activity === undefined) return host;
  return new Proxy(host, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || typeof property === "symbol") return value;
      return (...args: unknown[]) => {
        const release = activity.ref("async-fs");
        try {
          const result = value.apply(target, args);
          if (
            result !== null &&
            typeof result === "object" &&
            typeof (result as { then?: unknown }).then === "function"
          ) {
            return (result as Promise<unknown>).finally(release);
          }
          release();
          return result;
        } catch (error) {
          release();
          throw error;
        }
      };
    },
  });
}

type Ctx = { errno?: number };

type Token = FSReqCallback | typeof K_USE_PROMISES | Ctx | undefined;

/** FileHandle 的 fd 操作入口（同步宿主 / 异步宿主各一套）。 */
export interface FileHandleOps {
  close(fd: number): Promise<void> | void;
  closeSync(fd: number): void;
  sync(fd: number): Promise<void> | void;
}

/**
 * 文件句柄：`fs.promises.open()` 的结果。
 *
 * Node 的 FileHandle 类在 JS 里，只从 handle 上取 `fd` 并调用它的几个方法；其余操作
 * 以 `fd` 为第一个参数打回 binding。这里必须按**建句柄时**的宿主决定 close/sync 形态：
 * fs.promises 的句柄 close 是异步的（异步 lane），而同一进程里可能还有同步宿主建的句柄。
 */
export class FileHandleHandle {
  readonly fd: number;
  readonly #ops: FileHandleOps;

  constructor(fd: number, ops: FileHandleOps) {
    this.fd = fd;
    this.#ops = ops;
  }

  getAsyncId(): number {
    return 1;
  }

  close(): Promise<void> {
    const ops = this.#ops;
    return new Promise<void>((resolve, reject) => {
      try {
        Promise.resolve(ops.close(this.fd)).then(() => {
          resolve();
        }, reject);
      } catch (error) {
        reject(error);
      }
    });
  }

  closeSync(): void {
    this.#ops.closeSync(this.fd);
  }

  sync(): Promise<void> {
    const ops = this.#ops;
    return new Promise<void>((resolve, reject) => {
      try {
        Promise.resolve(ops.sync(this.fd)).then(() => {
          resolve();
        }, reject);
      } catch (error) {
        reject(error);
      }
    });
  }
}

export interface FsBinding {
  readonly FSReqCallback: typeof FSReqCallback;
  readonly kUsePromises: typeof K_USE_PROMISES;
  [name: string]: unknown;
}

export function createFsBinding(
  host: FsHost,
  activity?: import("./activity.ts").ActivityTracker,
  asyncFs?: AsyncFsHost,
): FsBinding {
  // 传了异步宿主（异步 lane）就用它；没有（探针/宿主 fs 单测）走同步形态。
  const asyncHost = trackedAsyncFsHost(asyncFs, activity);
  const handleOps: FileHandleOps =
    asyncHost === undefined
      ? {
          close: (fd) => host.close(fd),
          closeSync: (fd) => host.close(fd),
          sync: (fd) => host.fsync(fd),
        }
      : {
          close: (fd) => asyncHost.close(fd),
          closeSync: (fd) => host.close(fd),
          sync: (fd) => asyncHost.fsync(fd),
        };

  /**
   * 三种调用形态的公共入口。
   *
   * `runAsync` 只有装配了异步宿主才有；promise/回调形态优先用它。
   * 注意 promise 形态**同步调用** `runAsync()`：批量调度要求同一 tick 的请求在同一
   * 个 microtask 之前全部入队，不能先包一层 `Promise.resolve().then()`。
   */
  const maybe = <T>(
    token: Token,
    run: () => T,
    runAsync?: () => Promise<T>,
  ): T | Promise<T> | undefined => {
    const asyncRun = asyncHost === undefined ? undefined : runAsync;
    if (token === K_USE_PROMISES) {
      if (asyncRun !== undefined) {
        try {
          return asyncRun();
        } catch (error) {
          // 异步宿主的约定是"错误只走 rejection"；这里兜住万一的同步抛错。
          return Promise.reject(capabilityError(error));
        }
      }
      return new Promise<T>((resolve, reject) => {
        queueMicrotask(() => {
          try {
            resolve(run());
          } catch (error) {
            reject(error);
          }
        });
      });
    }
    if (token instanceof FSReqCallback) {
      if (asyncRun !== undefined) {
        let promise: Promise<T>;
        try {
          promise = asyncRun();
        } catch (error) {
          token.oncomplete(capabilityError(error));
          return undefined;
        }
        void promise.then(
          (result) => {
            token.oncomplete(null, result);
          },
          (error: unknown) => {
            // Node 的 C++ binding 在回调形态里传的是**已经包好的 Error**（见 lib/fs.js 的
            // `req.oncomplete = callback`），不是 errno；直接传数字会让 rimraf 之类的代码
            // 把 `-4051` 当成错误抛出去。
            token.oncomplete(capabilityError(error));
          },
        );
        return undefined;
      }
      queueMicrotask(() => {
        try {
          token.oncomplete(null, run());
        } catch (error) {
          token.oncomplete(capabilityError(error));
        }
      });
      return undefined;
    }
    if (token !== undefined && typeof token === "object" && !(token instanceof FSReqCallback)) {
      // `internal/fs/promises` 的 writeSyncAll 用 `ctx = {}` 收错误：成功返回值，
      // 失败把负 errno 写进 `ctx.errno` 并返回 undefined（不抛）。
      try {
        return run();
      } catch (error) {
        token.errno = errnoOf(capabilityError(error));
        return undefined;
      }
    }
    return run();
  };

  /**
   * 构造"异步形态"的 runner：装配过异步宿主才有。
   *
   * 用 `build(host)` 的形式是为了让 TS 在闭包里拿到非 undefined 的宿主类型，
   * 同时保证每方法只在真正需要时构造闭包。
   */
  const withAsync = <T>(
    build: (asyncFs: AsyncFsHost) => () => Promise<T>,
  ): (() => Promise<T>) | undefined => {
    const asyncFs = asyncHost;
    return asyncFs === undefined ? undefined : build(asyncFs);
  };

  const fdOf = (target: number | { fd: number }): number =>
    typeof target === "number" ? target : target.fd;
  const posOf = (position: number | null | undefined): number | null =>
    position === undefined || position === null || position < 0 ? null : position;

  /** `readdir` 的绑定层形状：`[names, types]` 或 `names`；新增的异步路径复用。 */
  const direntsResult = (
    entries: readonly FsDirent[],
    withFileTypes: boolean,
    encoding?: string,
  ): unknown => {
    // rimraf 用 `readdir(path, "buffer")`，名字必须是 Buffer（它直接 Buffer.concat）。
    const BufferCtor = (globalThis as { Buffer?: { from(value: string): unknown } }).Buffer;
    const names =
      encoding === "buffer" && BufferCtor !== undefined
        ? entries.map((entry) => BufferCtor.from(entry.name))
        : entries.map((entry) => entry.name);
    if (!withFileTypes) return names;
    return [names, entries.map((entry) => entry.type)];
  };

  const encode = (value: string, encoding: string | undefined): Uint8Array =>
    encodeString(value, encoding);

  // rmSync（Node 的 `fs.rmSync` / `fs.rmdirSync({recursive:true})` 的后端）。
  // capd 的 `/rm` 只有 recursive 一档：Node 的语义（软链不跟随、ERR_FS_EISDIR、
  // ENOTEMPTY 重试）必须在 FsHost 这一层用 stat+readdir+unlink+rmdir 组合出来，才能同时适配
  // 宿主 `node:fs`（单测/探针）与 capd。代价是每个条目一次同步往返；大目录的一次性删除
  // 需要 capd 侧递归 `/rm` 的快路径（要扩 FsHost 接口），目前没有。

  /** 非目录条目：unlink；期间消失静默（与 C++ binding 一致）。 */
  const removeFileEntry = (target: string, recursive: boolean): void => {
    try {
      host.unlink(target);
    } catch (error) {
      const code = codeOf(error);
      // 与 C++ binding 一致：操作期间目标消失不算失败。
      if (code === "ENOENT") return;
      // readdir 的 entry 类型是快照：目录被换成文件（或宿主把目录报成文件）时，
      // 按真实类型再走一遍目录删除（不做类型预判，避免 stat 与 readdir 打架时死循环）。
      if (code === "EISDIR" && recursive) {
        removeChildren(target, false);
        return;
      }
      throw error;
    }
  };

  /** 删一个已确认是目录的路径的**内容**，最后 rmdir 目录本身。 */
  const removeChildren = (target: string, allowFileFallback = true): void => {
    let entries: FsDirent[];
    try {
      entries = host.readdir(target);
    } catch (error) {
      const code = codeOf(error);
      if (code === "ENOENT") return;
      // 快照说是目录、实际已变成文件：按文件删（只在正常递归路径兜底一次）。
      if (code === "ENOTDIR" && allowFileFallback) {
        removeFileEntry(target, true);
        return;
      }
      throw error;
    }
    for (const entry of entries) {
      const child = childOf(target, entry.name);
      // DIRENT_* 已经给出类型：目录直接递归，其余（文件/软链/FIFO/socket…）一律 unlink。
      // 软链在 readdir 里是 LINK，unlink 删链接本身、不跟随目标 —— 与 rm 语义一致。
      if (entry.type === DIRENT_DIR) removeEntry(child, true);
      else removeFileEntry(child, true);
    }
    try {
      host.rmdir(target);
    } catch (error) {
      const code = codeOf(error);
      if (code === "ENOENT") return;
      throw error;
    }
  };

  /** rm 的单个条目：lstat 判类型（软链不跟随），目录递归，非递归删目录抛 ERR_FS_EISDIR。 */
  const removeEntry = (target: string, recursive: boolean): void => {
    let stats: FsStats;
    try {
      stats = host.stat(target, false);
    } catch (error) {
      if (codeOf(error) === "ENOENT") return;
      throw error;
    }
    if (!isDirectoryMode(stats.mode)) {
      removeFileEntry(target, recursive);
      return;
    }
    if (!recursive) throw eisdirError(target);
    removeChildren(target);
  };

  return {
    FSReqCallback,
    kUsePromises: K_USE_PROMISES,

    open(path: PathInput, flags: number, mode: number, token?: Token) {
      return maybe(
        token,
        () => host.open(pathOf(path), flags, mode),
        withAsync((asyncFs) => () => asyncFs.open(pathOf(path), flags, mode)),
      );
    },
    openFileHandle(path: PathInput, flags: number, mode: number, token?: Token) {
      return maybe(
        token,
        () => new FileHandleHandle(host.open(pathOf(path), flags, mode), handleOps),
        withAsync(
          (asyncFs) => () =>
            asyncFs
              .open(pathOf(path), flags, mode)
              .then((fd) => new FileHandleHandle(fd, handleOps)),
        ),
      );
    },
    close(target: number | FileHandleHandle, token?: Token) {
      return maybe(
        token,
        () => host.close(fdOf(target)),
        withAsync((asyncFs) => () => asyncFs.close(fdOf(target))),
      );
    },
    read(
      target: number | FileHandleHandle,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
      token?: Token,
    ) {
      return maybe(
        token,
        () => host.read(fdOf(target), buffer, offset, length, posOf(position)),
        withAsync(
          (asyncFs) => () => asyncFs.read(fdOf(target), buffer, offset, length, posOf(position)),
        ),
      );
    },
    writeBuffer(
      target: number | FileHandleHandle,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
      token?: Token,
    ) {
      return maybe(
        token,
        () => host.write(fdOf(target), buffer, offset, length, posOf(position)),
        withAsync(
          (asyncFs) => () => asyncFs.write(fdOf(target), buffer, offset, length, posOf(position)),
        ),
      );
    },
    writeBuffers(
      target: number | FileHandleHandle,
      buffers: readonly Uint8Array[],
      position: number | null,
      token?: Token,
    ) {
      return maybe(
        token,
        () => {
          const fd = fdOf(target);
          const base = posOf(position);
          let written = 0;
          let offset = 0;
          for (const buffer of buffers) {
            written += host.write(
              fd,
              buffer,
              0,
              buffer.length,
              base === null ? null : base + offset,
            );
            offset += buffer.length;
          }
          return written;
        },
        withAsync((asyncFs) => async () => {
          const fd = fdOf(target);
          const base = posOf(position);
          let written = 0;
          let offset = 0;
          for (const buffer of buffers) {
            // 逐块 await：writev 的语义是"按顺序写"，异步 lane 上不能并发发（顺序不可保证）。
            written += await asyncFs.write(
              fd,
              buffer,
              0,
              buffer.length,
              base === null ? null : base + offset,
            );
            offset += buffer.length;
          }
          return written;
        }),
      );
    },
    writeString(
      target: number | FileHandleHandle,
      value: string,
      position: number | null,
      encoding: string,
      token?: Token,
    ) {
      const bytes = encode(value, encoding);
      return maybe(
        token,
        () => host.write(fdOf(target), bytes, 0, bytes.length, posOf(position)),
        withAsync(
          (asyncFs) => () => asyncFs.write(fdOf(target), bytes, 0, bytes.length, posOf(position)),
        ),
      );
    },
    fstat(target: number | FileHandleHandle, bigint: boolean, token?: Token) {
      return maybe(
        token,
        () =>
          bigint ? statsBigBuffer(host.fstat(fdOf(target))) : statsBuffer(host.fstat(fdOf(target))),
        withAsync(
          (asyncFs) => () =>
            asyncFs
              .fstat(fdOf(target))
              .then((stats) => (bigint ? statsBigBuffer(stats) : statsBuffer(stats))),
        ),
      );
    },
    stat(path: PathInput, bigint: boolean, token?: Token, throwIfNoEntry?: boolean) {
      // Node 24 的签名是 `binding.stat(path, bigint, req|undefined, throwIfNoEntry)`
      // （`fs.statSync`/异步 `fs.stat`/`fs.promises.stat` 都会传第 4 个参数）。
      // `throwIfNoEntry === false` 时 C++ 对 ENOENT（以及父路径是文件的 ENOTDIR）
      // 返回 undefined 而不是错误。
      return maybe(
        token,
        () => {
          try {
            return bigint
              ? statsBigBuffer(host.stat(pathOf(path), true))
              : statsBuffer(host.stat(pathOf(path), true));
          } catch (error) {
            if (throwIfNoEntry === false && isNoEntry(error)) return undefined;
            throw error;
          }
        },
        withAsync((asyncFs) => async () => {
          try {
            const stats = await asyncFs.stat(pathOf(path), true);
            return bigint ? statsBigBuffer(stats) : statsBuffer(stats);
          } catch (error) {
            if (throwIfNoEntry === false && isNoEntry(error)) return undefined;
            throw error;
          }
        }),
      );
    },
    lstat(path: PathInput, bigint: boolean, token?: Token, throwIfNoEntry?: boolean) {
      return maybe(
        token,
        () => {
          try {
            return bigint
              ? statsBigBuffer(host.stat(pathOf(path), false))
              : statsBuffer(host.stat(pathOf(path), false));
          } catch (error) {
            if (throwIfNoEntry === false && isNoEntry(error)) return undefined;
            throw error;
          }
        },
        withAsync((asyncFs) => async () => {
          try {
            const stats = await asyncFs.stat(pathOf(path), false);
            return bigint ? statsBigBuffer(stats) : statsBuffer(stats);
          } catch (error) {
            if (throwIfNoEntry === false && isNoEntry(error)) return undefined;
            throw error;
          }
        }),
      );
    },
    fchmod(target: number | FileHandleHandle, mode: number, token?: Token) {
      return maybe(
        token,
        () => host.fchmod(fdOf(target), mode),
        withAsync((asyncFs) => () => asyncFs.fchmod(fdOf(target), mode)),
      );
    },
    fchown(target: number | FileHandleHandle, uid: number, gid: number, token?: Token) {
      return maybe(
        token,
        () => host.fchown(fdOf(target), uid, gid),
        withAsync((asyncFs) => () => asyncFs.fchown(fdOf(target), uid, gid)),
      );
    },
    ftruncate(target: number | FileHandleHandle, length: number, token?: Token) {
      return maybe(
        token,
        () => host.ftruncate(fdOf(target), length),
        withAsync((asyncFs) => () => asyncFs.ftruncate(fdOf(target), length)),
      );
    },
    fsync(target: number | FileHandleHandle, token?: Token) {
      return maybe(
        token,
        () => host.fsync(fdOf(target)),
        withAsync((asyncFs) => () => asyncFs.fsync(fdOf(target))),
      );
    },
    fdatasync(target: number | FileHandleHandle, token?: Token) {
      return maybe(
        token,
        () => host.fdatasync(fdOf(target)),
        withAsync((asyncFs) => () => asyncFs.fdatasync(fdOf(target))),
      );
    },
    mkdir(path: PathInput, mode: number, recursive: boolean, token?: Token) {
      return maybe(
        token,
        () => host.mkdir(pathOf(path), mode, recursive === true),
        withAsync((asyncFs) => () => asyncFs.mkdir(pathOf(path), mode, recursive === true)),
      );
    },
    rmdir(path: PathInput, token?: Token) {
      return maybe(
        token,
        () => host.rmdir(pathOf(path)),
        withAsync((asyncFs) => () => asyncFs.rmdir(pathOf(path))),
      );
    },
    unlink(path: PathInput, token?: Token) {
      return maybe(
        token,
        () => host.unlink(pathOf(path)),
        withAsync((asyncFs) => () => asyncFs.unlink(pathOf(path))),
      );
    },
    /**
     * `fs.rmSync` / `fs.rmdirSync({recursive:true})` 的后端。
     *
     * Node 24 的调用形状（`lib/fs.js`）：`binding.rmSync(path, maxRetries, recursive, retryDelay)`
     * —— 只有同步形态，没有 token；`force` 不在签名里（`validateRmOptionsSync` 已经处理：
     * force 且缺失时不会走到这里）。C++ binding 对 ENOENT 一律静默，这里保持一致。
     */
    rmSync(path: PathInput, maxRetries?: number, recursive?: boolean, retryDelay?: number) {
      const target = pathOf(path);
      // 空路径：C++ binding 按"不存在"静默返回（公开 API 在 JS 层用 lstatSync 校验，
      // force 时才可能把空路径传到这里）。
      if (target === "") return undefined;
      const retries =
        typeof maxRetries === "number" && Number.isFinite(maxRetries)
          ? Math.max(0, Math.trunc(maxRetries))
          : 0;
      const delay =
        typeof retryDelay === "number" && Number.isFinite(retryDelay) ? Math.max(0, retryDelay) : 0;
      let remaining = retries;
      for (;;) {
        try {
          removeEntry(target, recursive === true);
          return undefined;
        } catch (error) {
          const code = codeOf(error);
          if (remaining > 0 && code !== undefined && RM_RETRYABLE.has(code)) {
            remaining -= 1;
            sleepSync(delay);
            continue;
          }
          // capd 的错误只有 code 没有数字 errno，而 Node 的 fs 代码/用户会读 errno：
          // 统一补成 libuv 的负值（`capabilityError` 对已带 errno 的错误不重复处理）。
          throw capabilityError(error);
        }
      }
    },
    rename(from: PathInput, to: PathInput, token?: Token) {
      return maybe(
        token,
        () => host.rename(pathOf(from), pathOf(to)),
        withAsync((asyncFs) => () => asyncFs.rename(pathOf(from), pathOf(to))),
      );
    },
    readdir(path: PathInput, encoding: string, withFileTypes: boolean, token?: Token) {
      return maybe(
        token,
        () => direntsResult(host.readdir(pathOf(path)), withFileTypes, encoding),
        withAsync(
          (asyncFs) => async () =>
            direntsResult(await asyncFs.readdir(pathOf(path)), withFileTypes, encoding),
        ),
      );
    },
    realpath(path: PathInput, _encoding: string, token?: Token) {
      return maybe(
        token,
        () => host.realpath(pathOf(path)),
        withAsync((asyncFs) => () => asyncFs.realpath(pathOf(path))),
      );
    },
    readlink(path: PathInput, _encoding: string, token?: Token) {
      return maybe(
        token,
        () => host.readlink(pathOf(path)),
        withAsync((asyncFs) => () => asyncFs.readlink(pathOf(path))),
      );
    },
    symlink(target: PathInput, path: PathInput, _type: string, token?: Token) {
      return maybe(
        token,
        () => host.symlink(pathOf(target), pathOf(path)),
        withAsync((asyncFs) => () => asyncFs.symlink(pathOf(target), pathOf(path))),
      );
    },
    link(existing: PathInput, next: PathInput, token?: Token) {
      return maybe(
        token,
        () => host.link(pathOf(existing), pathOf(next)),
        withAsync((asyncFs) => () => asyncFs.link(pathOf(existing), pathOf(next))),
      );
    },
    chmod(path: PathInput, mode: number, token?: Token) {
      return maybe(
        token,
        () => host.chmod(pathOf(path), mode),
        withAsync((asyncFs) => () => asyncFs.chmod(pathOf(path), mode)),
      );
    },
    chown(path: PathInput, uid: number, gid: number, token?: Token) {
      return maybe(
        token,
        () => host.chown(pathOf(path), uid, gid),
        withAsync((asyncFs) => () => asyncFs.chown(pathOf(path), uid, gid)),
      );
    },
    utimes(path: PathInput, atime: number, mtime: number, token?: Token) {
      return maybe(
        token,
        () => host.utimes(pathOf(path), atime, mtime),
        withAsync((asyncFs) => () => asyncFs.utimes(pathOf(path), atime, mtime)),
      );
    },
    futimes(target: number | FileHandleHandle, atime: number, mtime: number, token?: Token) {
      return maybe(
        token,
        () => host.futimes(fdOf(target), atime, mtime),
        withAsync((asyncFs) => () => asyncFs.futimes(fdOf(target), atime, mtime)),
      );
    },
    access(path: PathInput, mode: number, token?: Token) {
      return maybe(
        token,
        () => host.access(pathOf(path), mode),
        withAsync((asyncFs) => () => asyncFs.access(pathOf(path), mode)),
      );
    },
    truncate(path: PathInput, length: number, token?: Token) {
      return maybe(
        token,
        () => host.truncate(pathOf(path), length),
        withAsync((asyncFs) => () => asyncFs.truncate(pathOf(path), length)),
      );
    },
    copyFile(from: PathInput, to: PathInput, mode: number, token?: Token) {
      return maybe(
        token,
        () => host.copyFile(pathOf(from), pathOf(to), mode),
        withAsync((asyncFs) => () => asyncFs.copyFile(pathOf(from), pathOf(to), mode)),
      );
    },
    mkdtemp(prefix: PathInput, _encoding: string, token?: Token) {
      return maybe(
        token,
        () => host.mkdtemp(pathOf(prefix)),
        withAsync((asyncFs) => () => asyncFs.mkdtemp(pathOf(prefix))),
      );
    },
    statfs(path: PathInput, bigint: boolean, token?: Token) {
      /**
       * Node 24 的 binding 回调是 **8 个数**：`[type, bsize, frsize, blocks, bfree,
       * bavail, files, ffree]`（`internal/fs/utils.getStatFsFromBinding`）。
       * FsStats 只承载其中一部分，`bfree/bavail/ffree` 等由宿主作为额外字段带回来
       *（capd 的 `/statfs` 本来就有，见 fs-capd 的 `FsStatFs`）。
       */
      const statfsBuffer = (stats: FsStats): Float64Array | BigInt64Array => {
        const extended = stats as FsStats & FsStatFsExtras;
        const bsize = extended.bsize ?? stats.blksize;
        const values = [
          extended.type ?? 0,
          bsize,
          extended.frsize ?? bsize,
          stats.blocks,
          extended.bfree ?? 0,
          extended.bavail ?? 0,
          extended.files ?? stats.nlink,
          extended.ffree ?? 0,
        ];
        return bigint
          ? BigInt64Array.from(values.map((value) => BigInt(Math.trunc(value))))
          : Float64Array.from(values);
      };
      return maybe(
        token,
        () => statfsBuffer(host.statfs(pathOf(path))),
        withAsync((asyncFs) => async () => statfsBuffer(await asyncFs.statfs(pathOf(path)))),
      );
    },
    existsSync(path: PathInput): boolean {
      try {
        host.stat(pathOf(path), true);
        return true;
      } catch {
        return false;
      }
    },
    internalModuleStat(path: PathInput): number {
      try {
        const stats = host.stat(pathOf(path), true);
        return (stats.mode & 0o170000) === 0o040000 ? 1 : 0;
      } catch {
        return -2;
      }
    },
    /**
     * Node 24 的 `writeFileSync`/`appendFileSync` 快路径（同步专用）。
     *
     * 第一个参数可能是 fd 数字：`lib/fs.js` 在 `writeFileSync(fd, data)` 时直接
     * `binding.writeFileUtf8(fd, …)`（先 `isInt32(path)` 判断）。fd 归调用方所有，
     * 这里不能 close。
     */
    writeFileUtf8(target: PathInput | number, data: string, flags: number, mode: number) {
      const bytes = utf8Encode(data);
      // 一律"当前文件位置"写（position=null）：open 的 flags 已经决定起点（'w' 截断为 0、
      // 'a' 追加），不用显式 offset（显式 pwrite 在 O_APPEND fd 上的语义还依赖平台）。
      const writeAll = (fd: number): void => {
        let offset = 0;
        while (offset < bytes.length)
          offset += host.write(fd, bytes, offset, bytes.length - offset, null);
      };
      if (typeof target === "number") {
        writeAll(target);
        return;
      }
      const fd = host.open(pathOf(target), flags, mode);
      try {
        writeAll(fd);
      } finally {
        host.close(fd);
      }
    },
    /** `readFileSync` 的 utf8 快路径；第一个参数同样可能是 fd 数字（fd 不 close）。 */
    readFileUtf8(target: PathInput | number, flags: number) {
      const readAll = (fd: number): string => {
        // 按块读到 EOF（不用 fstat 预分配：/proc 这类 size=0 的文件也要能读）。
        const chunks: Uint8Array[] = [];
        const buffer = new Uint8Array(64 * 1024);
        for (;;) {
          const read = host.read(fd, buffer, 0, buffer.length, null);
          if (read <= 0) break;
          chunks.push(buffer.slice(0, read));
        }
        const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        return utf8Decode(bytes);
      };
      if (typeof target === "number") return readAll(target);
      const fd = host.open(pathOf(target), flags, 0o666);
      try {
        return readAll(fd);
      } finally {
        host.close(fd);
      }
    },
  };
}

/** `internalBinding('fs_dir')`：`fs.opendir` / `fs.readdir(dir)` 的句柄。 */
export function createFsDirBinding(host: FsHost, asyncFs?: AsyncFsHost): Record<string, unknown> {
  // `fs.promises.opendir` 走回调形态（promisify）；有异步宿主时首次 readdir 不该阻塞。
  const asyncHost = asyncFs;

  class DirHandle {
    #entries: readonly FsDirent[];
    #index = 0;
    #closed = false;

    constructor(entries: readonly FsDirent[]) {
      this.#entries = entries;
    }

    /** Node 期望一个扁平数组 `[name, type, name, type, …]`，读空后返回 null。 */
    readSync(): unknown[] | null {
      if (this.#closed) return null;
      const remaining = this.#entries.slice(this.#index);
      if (remaining.length === 0) return null;
      this.#index = this.#entries.length;
      const out: unknown[] = [];
      for (const entry of remaining) out.push(entry.name, entry.type);
      return out;
    }

    read(
      _encoding?: string,
      _bufferSize?: number,
      req?: FSReqCallback,
    ): unknown[] | null | undefined {
      if (req === undefined) return this.readSync();
      queueMicrotask(() => {
        try {
          req.oncomplete(null, this.readSync());
        } catch (error) {
          req.oncomplete(capabilityError(error));
        }
      });
      return undefined;
    }

    closeSync(): void {
      this.#closed = true;
    }

    close(req?: FSReqCallback): void {
      this.#closed = true;
      if (req !== undefined) queueMicrotask(() => req.oncomplete(null));
    }
  }

  const open = (path: string): DirHandle => new DirHandle(host.readdir(path));

  return {
    opendirSync: (path: string) => open(path),
    opendir(path: string, _encoding?: string, req?: FSReqCallback) {
      if (req === undefined) return open(path);
      if (asyncHost === undefined) {
        queueMicrotask(() => {
          try {
            req.oncomplete(null, open(path));
          } catch (error) {
            req.oncomplete(capabilityError(error));
          }
        });
        return undefined;
      }
      // 真异步：目录项来自异步 lane（命中只读树时是内存树），回调照 Node 的形状
      // `oncomplete(err, handle)` 交回。
      void asyncHost.readdir(path).then(
        (entries) => {
          req.oncomplete(null, new DirHandle(entries));
        },
        (error: unknown) => {
          req.oncomplete(capabilityError(error));
        },
      );
      return undefined;
    },
  };
}

export const DIRENT = {
  FILE: DIRENT_FILE,
  DIR: DIRENT_DIR,
  LINK: DIRENT_LINK,
  FIFO: DIRENT_FIFO,
  SOCKET: DIRENT_SOCKET,
  CHAR: DIRENT_CHAR,
  BLOCK: DIRENT_BLOCK,
};
