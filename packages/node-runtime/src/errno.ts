/**
 * errno 的唯一事实源：Linux/POSIX errno、libuv 的 `uv` 错误码、c-ares 的 EAI 码、
 * 以及 capd `/readv` 的协议错误码表。
 *
 * 为什么两张表必须分开：
 *  - `POSIX_ERRNO` 是 Linux 的**正数** errno（`os.constants.errno` 用的就是它）；
 *  - libuv 在 Unix 上把错误码定义为**负的 errno**（见 <https://docs.libuv.org/en/v1.x/errors.html>
 *    "on Unix error codes are the negated errno"），所以 `UV` 由 `POSIX_ERRNO` 推导；
 *    少数 Linux 没有对应 errno 的名字（`ECHARSET`/`EFTYPE`）用 libuv 自己的固定值，
 *    `EOF`/`UNKNOWN` 是 libuv 自定义码（不是 errno）。
 *  - 反查表 `UV_ERRORS` 同时登记两个域，`util.getSystemErrorName()` 才不会对 fs 错误
 *    给出 "Unknown system error"。
 *
 * 生成来源（不要手改数值）：
 *  - POSIX：libc 0.2.186 的 `src/unix/linux_like/linux/musl/b64/aarch64/mod.rs` +
 *    `linux_l4re_shared.rs`（guest 是 aarch64-musl）；
 *  - 名字/文案/fallback：pinned Node 24 的 `process.binding('uv')`（`UV_*` 与
 *    `getErrorMessage()`）。
 * 升级 pinned Node 或换 guest 架构时重新跑生成器并核对 `linux` 那份 errno 定义。
 */

/** Linux 的 errno（正数）：`name → value`。 */
export const POSIX_ERRNO = {
  EPERM: 1,
  ENOENT: 2,
  ESRCH: 3,
  EINTR: 4,
  EIO: 5,
  ENXIO: 6,
  E2BIG: 7,
  ENOEXEC: 8,
  EBADF: 9,
  ECHILD: 10,
  EAGAIN: 11,
  EWOULDBLOCK: 11,
  ENOMEM: 12,
  EACCES: 13,
  EFAULT: 14,
  ENOTBLK: 15,
  EBUSY: 16,
  EEXIST: 17,
  EXDEV: 18,
  ENODEV: 19,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  ENFILE: 23,
  EMFILE: 24,
  ENOTTY: 25,
  ETXTBSY: 26,
  EFBIG: 27,
  ENOSPC: 28,
  ESPIPE: 29,
  EROFS: 30,
  EMLINK: 31,
  EPIPE: 32,
  EDOM: 33,
  ERANGE: 34,
  EDEADLK: 35,
  EDEADLOCK: 35,
  ENAMETOOLONG: 36,
  ENOLCK: 37,
  ENOSYS: 38,
  ENOTEMPTY: 39,
  ELOOP: 40,
  ENOMSG: 42,
  EIDRM: 43,
  ECHRNG: 44,
  EL2NSYNC: 45,
  EL3HLT: 46,
  EL3RST: 47,
  ELNRNG: 48,
  EUNATCH: 49,
  ENOCSI: 50,
  EL2HLT: 51,
  EBADE: 52,
  EBADR: 53,
  EXFULL: 54,
  ENOANO: 55,
  EBADRQC: 56,
  EBADSLT: 57,
  EBFONT: 59,
  ENOSTR: 60,
  ENODATA: 61,
  ETIME: 62,
  ENOSR: 63,
  ENONET: 64,
  ENOPKG: 65,
  EREMOTE: 66,
  ENOLINK: 67,
  EADV: 68,
  ESRMNT: 69,
  ECOMM: 70,
  EPROTO: 71,
  EMULTIHOP: 72,
  EDOTDOT: 73,
  EBADMSG: 74,
  EOVERFLOW: 75,
  ENOTUNIQ: 76,
  EBADFD: 77,
  EREMCHG: 78,
  ELIBACC: 79,
  ELIBBAD: 80,
  ELIBSCN: 81,
  ELIBMAX: 82,
  ELIBEXEC: 83,
  EILSEQ: 84,
  ERESTART: 85,
  ESTRPIPE: 86,
  EUSERS: 87,
  ENOTSOCK: 88,
  EDESTADDRREQ: 89,
  EMSGSIZE: 90,
  EPROTOTYPE: 91,
  ENOPROTOOPT: 92,
  EPROTONOSUPPORT: 93,
  ESOCKTNOSUPPORT: 94,
  ENOTSUP: 95,
  EOPNOTSUPP: 95,
  EPFNOSUPPORT: 96,
  EAFNOSUPPORT: 97,
  EADDRINUSE: 98,
  EADDRNOTAVAIL: 99,
  ENETDOWN: 100,
  ENETUNREACH: 101,
  ENETRESET: 102,
  ECONNABORTED: 103,
  ECONNRESET: 104,
  ENOBUFS: 105,
  EISCONN: 106,
  ENOTCONN: 107,
  ESHUTDOWN: 108,
  ETOOMANYREFS: 109,
  ETIMEDOUT: 110,
  ECONNREFUSED: 111,
  EHOSTDOWN: 112,
  EHOSTUNREACH: 113,
  EALREADY: 114,
  EINPROGRESS: 115,
  ESTALE: 116,
  EUCLEAN: 117,
  ENOTNAM: 118,
  ENAVAIL: 119,
  EISNAM: 120,
  EREMOTEIO: 121,
  EDQUOT: 122,
  ENOMEDIUM: 123,
  EMEDIUMTYPE: 124,
  ECANCELED: 125,
  ENOKEY: 126,
  EKEYEXPIRED: 127,
  EKEYREVOKED: 128,
  EKEYREJECTED: 129,
  EOWNERDEAD: 130,
  ENOTRECOVERABLE: 131,
  ERFKILL: 132,
  EHWPOISON: 133,
  EFD_CLOEXEC: 524288,
  EPOLL_CLOEXEC: 524288,
} as const;

export type ErrnoName = keyof typeof POSIX_ERRNO;

/** libuv 的 `UV_E*` 文案（`uv.getErrorMap()` 的第二列，与平台无关）。 */
const UV_MESSAGES: Readonly<Record<string, string>> = {
  E2BIG: "argument list too long",
  EACCES: "permission denied",
  EADDRINUSE: "address already in use",
  EADDRNOTAVAIL: "address not available",
  EAFNOSUPPORT: "address family not supported",
  EAGAIN: "resource temporarily unavailable",
  EALREADY: "connection already in progress",
  EBADF: "bad file descriptor",
  EBUSY: "resource busy or locked",
  ECANCELED: "operation canceled",
  ECHARSET: "invalid Unicode character",
  ECONNABORTED: "software caused connection abort",
  ECONNREFUSED: "connection refused",
  ECONNRESET: "connection reset by peer",
  EDESTADDRREQ: "destination address required",
  EEXIST: "file already exists",
  EFAULT: "bad address in system call argument",
  EFBIG: "file too large",
  EHOSTUNREACH: "host is unreachable",
  EINTR: "interrupted system call",
  EINVAL: "invalid argument",
  EIO: "i/o error",
  EISCONN: "socket is already connected",
  EISDIR: "illegal operation on a directory",
  ELOOP: "too many symbolic links encountered",
  EMFILE: "too many open files",
  EMSGSIZE: "message too long",
  ENAMETOOLONG: "name too long",
  ENETDOWN: "network is down",
  ENETUNREACH: "network is unreachable",
  ENFILE: "file table overflow",
  ENOBUFS: "no buffer space available",
  ENODEV: "no such device",
  ENOENT: "no such file or directory",
  ENOMEM: "not enough memory",
  ENONET: "machine is not on the network",
  ENOPROTOOPT: "protocol not available",
  ENOSPC: "no space left on device",
  ENOSYS: "function not implemented",
  ENOTCONN: "socket is not connected",
  ENOTDIR: "not a directory",
  ENOTEMPTY: "directory not empty",
  ENOTSOCK: "socket operation on non-socket",
  ENOTSUP: "operation not supported on socket",
  EOVERFLOW: "value too large for defined data type",
  EPERM: "operation not permitted",
  EPIPE: "broken pipe",
  EPROTO: "protocol error",
  EPROTONOSUPPORT: "protocol not supported",
  EPROTOTYPE: "protocol wrong type for socket",
  ERANGE: "result too large",
  EROFS: "read-only file system",
  ESHUTDOWN: "cannot send after transport endpoint shutdown",
  ESPIPE: "invalid seek",
  ESRCH: "no such process",
  ETIMEDOUT: "connection timed out",
  ETXTBSY: "text file is busy",
  EXDEV: "cross-device link not permitted",
  UNKNOWN: "unknown error",
  EOF: "end of file",
  ENXIO: "no such device or address",
  EMLINK: "too many links",
  EHOSTDOWN: "host is down",
  EREMOTEIO: "remote I/O error",
  ENOTTY: "inappropriate ioctl for device",
  EFTYPE: "inappropriate file type or format",
  EILSEQ: "illegal byte sequence",
  ESOCKTNOSUPPORT: "socket type not supported",
  ENODATA: "no data available",
  EUNATCH: "protocol driver not attached",
  ENOEXEC: "exec format error",
};

/** c-ares / `uv_getaddrinfo` 的错误码（`uv` binding 的 `UV_EAI_*`）。 */
export const EAI = {
  ADDRFAMILY: -3000,
  AGAIN: -3001,
  BADFLAGS: -3002,
  BADHINTS: -3013,
  CANCELED: -3003,
  FAIL: -3004,
  FAMILY: -3005,
  MEMORY: -3006,
  NODATA: -3007,
  NONAME: -3008,
  OVERFLOW: -3009,
  PROTOCOL: -3014,
  SERVICE: -3010,
  SOCKTYPE: -3011,
} as const;

export type EaiName = keyof typeof EAI;

const EAI_MESSAGES: Readonly<Record<string, string>> = {
  ADDRFAMILY: "address family not supported",
  AGAIN: "temporary failure",
  BADFLAGS: "bad ai_flags value",
  BADHINTS: "invalid value for hints",
  CANCELED: "request canceled",
  FAIL: "permanent failure",
  FAMILY: "ai_family not supported",
  MEMORY: "out of memory",
  NODATA: "no address",
  NONAME: "unknown node or service",
  OVERFLOW: "argument buffer overflow",
  PROTOCOL: "resolved protocol is unknown",
  SERVICE: "service not available for socket type",
  SOCKTYPE: "socket type not supported",
};

/** Linux 上没有对应 errno 的名字：libuv 用固定值（与 Windows 上的 `UV_E*` 一致）。 */
const UV_FALLBACK: Readonly<Record<string, number>> = {
  ECHARSET: -4080,
  EFTYPE: -4028,
  /** libuv 的读端 EOF，不是 errno（`stream_base_commons` 用它判断读结束）。 */
  EOF: -4095,
  UNKNOWN: -4094,
};

const POSIX_BY_NAME: Readonly<Record<string, number>> = POSIX_ERRNO;

/**
 * `process.binding('uv')` 的 `UV_E*`：Unix 语义 = 负的 POSIX errno。
 *
 * Node 的 lib 会把这些常量当数值比较（`errno === UV_ENOENT`），所以它们必须和
 * fs/net binding 抛出的 errno 同域 —— 我们喂进去的是 `-POSIX_ERRNO[name]`。
 */
export const UV: Readonly<Record<string, number>> = (() => {
  const out: Record<string, number> = {};
  for (const name of Object.keys(UV_MESSAGES)) {
    const value = POSIX_BY_NAME[name];
    out[name] = value === undefined ? (UV_FALLBACK[name] ?? -5) : -value;
  }
  for (const [name, value] of Object.entries(UV_FALLBACK)) {
    if (out[name] === undefined) out[name] = value;
  }
  return out;
})();

/** `/readv` 响应里的错误码表（v1，下标即 code；与 capd 的 `READV_ERRORS` 逐字一致）。 */
export const READV_ERRORS = [
  "OK",
  "ENOENT",
  "EACCES",
  "EEXIST",
  "ENOTDIR",
  "EISDIR",
  "ENOTEMPTY",
  "EINVAL",
  "ELOOP",
  "EXDEV",
  "EPERM",
  "EROFS",
  "ENOSPC",
  "ENAMETOOLONG",
  "ESRCH",
  "EIO",
  "EFBIG",
  "ENOBUFS",
] as const;

/**
 * errno 名 → Node 错误对象上的**负** errno（Linux 语义），未知名字回退 EIO。
 *
 * 所有 fs 宿主（capd / 树容器 / /proc）都用它，避免每处再养一张 POSIX 子集表。
 */
export function errnoFromCode(code: string | undefined): number {
  if (code === undefined) return -5;
  const value = POSIX_BY_NAME[code];
  return value === undefined ? -5 : -value;
}

/**
 * `uv.getErrorMap()`：errno（负值）→ [code, message]。
 *
 * 同时登记 libuv 域（`UV[name]`）和 POSIX 域（`-POSIX_ERRNO[name]`）；本运行时里
 * fs 错误是后者、net 错误是前者，两张都必须在，否则 `UVException` /
 * `util.getSystemErrorName()` 会把其中一个域翻译成 UNKNOWN。
 */
let cachedMap: Map<number, readonly [string, string]> | null = null;

export function uvErrorMap(): Map<number, readonly [string, string]> {
  if (cachedMap !== null) return cachedMap;
  const map = new Map<number, readonly [string, string]>();
  for (const [name, message] of Object.entries(UV_MESSAGES)) {
    map.set(UV[name] ?? -5, [name, message]);
    const posix = POSIX_BY_NAME[name];
    if (posix !== undefined) map.set(-posix, [name, message]);
  }
  for (const [name, message] of Object.entries(EAI_MESSAGES)) {
    map.set(EAI[name as EaiName], [`EAI_${name}`, message]);
  }
  cachedMap = map;
  return map;
}

/** `uv.errname(errno)`：没有映射时返回 "Unknown system error <n>"（与 Node 的 util 一致）。 */
export function uvErrname(errno: number): string {
  return uvErrorMap().get(errno)?.[0] ?? `Unknown system error ${String(errno)}`;
}

/**
 * `NetTransport` 的错误码 → libuv errno（`net` 的 lib 用负 errno 判断/上抛）。
 *
 * 未知错误码给 `EINVAL`：它确实是"transport 给了一个 net.js 不认识的错误码"，
 * 不假装是网络错误。
 */
export function uvErrnoFromNetCode(code: string | undefined): number {
  switch (code) {
    case "ECONNREFUSED":
      return UV.ECONNREFUSED!;
    case "ECONNRESET":
      return UV.ECONNRESET!;
    case "ETIMEDOUT":
      return UV.ETIMEDOUT!;
    case "EHOSTUNREACH":
      return UV.EHOSTUNREACH!;
    case "ENETUNREACH":
      return UV.ENETUNREACH!;
    case "EADDRINUSE":
      return UV.EADDRINUSE!;
    case "EADDRNOTAVAIL":
      return UV.EADDRNOTAVAIL!;
    case "ENOBUFS":
      return UV.ENOBUFS!;
    case "ENODEV":
      return UV.ENODEV!;
    case "ENOENT":
      return UV.ENOENT!;
    case "EMFILE":
      return UV.EMFILE!;
    case "ENFILE":
      return UV.ENFILE!;
    case "ENOSYS":
      return UV.ENOSYS!;
    case "ENOTCONN":
      return UV.ENOTCONN!;
    case "ENOTSUP":
      return UV.ENOTSUP!;
    case "EACCES":
      return UV.EACCES!;
    case "EPIPE":
      return UV.EPIPE!;
    case "EAGAIN":
      return UV.EAGAIN!;
    case "ESRCH":
      return UV.ESRCH!;
    // wisp 的限流（THROTTLED）映射成 EBUSY：不降级成 EINVAL，否则看起来像参数错误。
    case "EBUSY":
      return UV.EBUSY!;
    case "ABORT_ERR":
      return UV.ECANCELED!;
    case "EINVAL":
      return UV.EINVAL!;
    case "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM":
      return UV.ENOTSUP!;
    case "ERR_TRANSPORT_CLOSED":
      return UV.ENOTCONN!;
    default:
      return UV.EINVAL!;
  }
}
