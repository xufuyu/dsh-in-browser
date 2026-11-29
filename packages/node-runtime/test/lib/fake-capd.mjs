/**
 * 测试用的"假 capd"：同时实现同步 lane（`sync()`）与异步 lane（`fetch()`），端点形状、
 * 错误体、`/statv` 与 `/readv` 的二进制协议都按 `packages/capd/src/fs.rs` 的真实契约来。
 * 同步 lane 用 `Atomics.wait` 真阻塞，异步 lane 用 `setTimeout` 让出事件循环，
 * "心跳"测试才有意义（microtask 包同步会饿死定时器）。
 */
import * as hostFs from "node:fs";
import { READV_ERRORS } from "../../src/errno.ts";

/** capd `/readv` 的错误码表（协议唯一定义在 src/errno.ts，这里只做测试夹具的透传）。 */
export { READV_ERRORS };

const MAX_RANGE_BYTES = 8 * 1024 * 1024;
const NUMERIC_QUERY = new Set([
  "fd",
  "flags",
  "mode",
  "position",
  "length",
  "offset",
  "uid",
  "gid",
  "atime",
  "mtime",
  "recursive",
  "force",
]);

const sleepSync = (delayMs) => {
  if (!(delayMs > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
};

/**
 * Node 的 fs binding 传进来的是 **Linux 数值 flags**（Node 内建模块按 linux 常量拼），
 * 而单测宿主可能是 Windows。capd 在真实 guest 里是 linux，不需要翻译；这里在宿主
 * 侧把"access 位 + CREAT/EXCL/TRUNC/APPEND"重组成宿主自己的 `fs.constants`，否则
 * Windows 上 Linux 的 O_CREAT=64 会被当成别的位（EINVAL）。
 */
const hostFlagsOf = (linuxFlags) => {
  const access = linuxFlags & 3;
  let flags =
    access === 1
      ? hostFs.constants.O_WRONLY
      : access === 2
        ? hostFs.constants.O_RDWR
        : hostFs.constants.O_RDONLY;
  if ((linuxFlags & 64) !== 0) flags |= hostFs.constants.O_CREAT;
  if ((linuxFlags & 128) !== 0) flags |= hostFs.constants.O_EXCL;
  if ((linuxFlags & 512) !== 0) flags |= hostFs.constants.O_TRUNC;
  if ((linuxFlags & 1024) !== 0) flags |= hostFs.constants.O_APPEND;
  return flags;
};

const delay = (delayMs) => new Promise((resolve) => setTimeout(resolve, Math.max(0, delayMs)));

const empty = new Uint8Array(0);

const errorOf = (error) =>
  Object.assign(error instanceof Error ? error : new Error(String(error)), {
    code: typeof error?.code === "string" ? error.code : "EIO",
  });

const errorIndex = (code) => {
  const index = READV_ERRORS.indexOf(code);
  return index < 0 ? 15 : index;
};

const statJson = (stats) => ({
  size: String(stats.size),
  mode: String(stats.mode),
  dev: String(stats.dev),
  rdev: String(stats.rdev ?? 0),
  ino: String(stats.ino),
  nlink: String(stats.nlink),
  uid: String(stats.uid ?? 0),
  gid: String(stats.gid ?? 0),
  mtimeMs: String(Math.trunc(stats.mtimeMs)),
  mtimeNs: String(Math.trunc(stats.mtimeMs * 1e6)),
  ctimeMs: String(Math.trunc(stats.ctimeMs)),
  ctimeNs: String(Math.trunc(stats.ctimeMs * 1e6)),
  atimeMs: String(Math.trunc(stats.atimeMs)),
  atimeNs: String(Math.trunc(stats.atimeMs * 1e6)),
  birthtimeMs: String(Math.trunc(stats.birthtimeMs)),
  birthtimeNs: "0",
  file: stats.isFile(),
  directory: stats.isDirectory(),
  symlink: stats.isSymbolicLink(),
  fifo: stats.isFIFO(),
  socket: stats.isSocket(),
  block: stats.isBlockDevice(),
  character: stats.isCharacterDevice(),
});

/**
 * 建一个假 capd 传输。
 *
 * @param {{
 *   asyncLatencyMs?: number,   // 每次异步请求的模拟往返（真实 setTimeout，让出事件循环）
 *   syncLatencyMs?: number,    // 每次同步请求的模拟往返（Atomics.wait 真阻塞）
 *   failFetch?: boolean,       // 让异步 lane 直接失败（测回退/错误路径）
 * }} [options]
 */
export function createFakeCapdTransport(options = {}) {
  const asyncLatencyMs = options.asyncLatencyMs ?? 0;
  const syncLatencyMs = options.syncLatencyMs ?? 0;
  /** 调用计数（测试断言用）：同步/异步/批量各多少次、覆盖多少路径。 */
  const calls = {
    sync: 0,
    async: 0,
    statv: 0,
    statvPaths: 0,
    readv: 0,
    readvPaths: 0,
    readvBytes: 0,
    byMethod: {},
  };
  const fds = new Map();
  let nextFd = 1;

  const fdOf = (fd) => {
    const handle = fds.get(fd);
    if (handle === undefined) throw Object.assign(new Error("unknown fd"), { code: "EBADF" });
    return handle.hostFd;
  };

  /** 同步 lane 的一条请求：返回 `{value, body}`（与 `CapabilitySyncTransport` 契约一致）。 */
  const dispatch = (method, params = {}, body = empty) => {
    switch (method) {
      case "fd-open": {
        const hostFd = hostFs.openSync(
          params.path,
          hostFlagsOf(Number(params.flags ?? 0)),
          Number(params.mode ?? 0o666),
        );
        const fd = nextFd++;
        fds.set(fd, { hostFd });
        return { value: { fd }, body: empty };
      }
      case "fd-close": {
        const handle = fds.get(Number(params.fd));
        if (handle === undefined) throw Object.assign(new Error("unknown fd"), { code: "EBADF" });
        fds.delete(Number(params.fd));
        hostFs.closeSync(handle.hostFd);
        return { value: null, body: empty };
      }
      case "fd-read": {
        const length = Number(params.length ?? 0);
        const position = Number(params.position ?? -1);
        const buffer = Buffer.alloc(length);
        const read = hostFs.readSync(
          fdOf(Number(params.fd)),
          buffer,
          0,
          length,
          position < 0 ? null : position,
        );
        return { value: null, body: new Uint8Array(buffer.subarray(0, read)) };
      }
      case "fd-write": {
        const position = Number(params.position ?? -1);
        const written = hostFs.writeSync(
          fdOf(Number(params.fd)),
          body,
          0,
          body.length,
          position < 0 ? null : position,
        );
        return { value: { bytesWritten: written }, body: empty };
      }
      case "fd-fstat":
        return { value: statJson(hostFs.fstatSync(fdOf(Number(params.fd)))), body: empty };
      case "fd-truncate":
        hostFs.ftruncateSync(fdOf(Number(params.fd)), Number(params.length ?? 0));
        return { value: null, body: empty };
      case "fd-sync":
        hostFs.fsyncSync(fdOf(Number(params.fd)));
        return { value: null, body: empty };
      case "fd-datasync":
        hostFs.fdatasyncSync(fdOf(Number(params.fd)));
        return { value: null, body: empty };
      case "fd-chmod":
        hostFs.fchmodSync(fdOf(Number(params.fd)), Number(params.mode ?? 0o644));
        return { value: null, body: empty };
      case "fd-chown":
        hostFs.fchownSync(
          fdOf(Number(params.fd)),
          Number(params.uid ?? 0),
          Number(params.gid ?? 0),
        );
        return { value: null, body: empty };
      case "fd-futimes":
        hostFs.futimesSync(
          fdOf(Number(params.fd)),
          Number(params.atime ?? 0),
          Number(params.mtime ?? 0),
        );
        return { value: null, body: empty };
      case "stat":
        return { value: statJson(hostFs.statSync(params.path)), body: empty };
      case "lstat":
        return { value: statJson(hostFs.lstatSync(params.path)), body: empty };
      case "readdir":
        return {
          value: hostFs.readdirSync(params.path, { withFileTypes: true }).map((entry) => ({
            name: entry.name,
            file: entry.isFile(),
            directory: entry.isDirectory(),
            symlink: entry.isSymbolicLink(),
          })),
          body: empty,
        };
      case "realpath":
        return { value: { path: hostFs.realpathSync(params.path) }, body: empty };
      case "readlink":
        return { value: { target: hostFs.readlinkSync(params.path) }, body: empty };
      case "symlink":
        hostFs.symlinkSync(params.target, params.path);
        return { value: null, body: empty };
      case "link":
        hostFs.linkSync(params.existing, params.next);
        return { value: null, body: empty };
      case "rename":
        hostFs.renameSync(params.from, params.to);
        return { value: null, body: empty };
      case "mkdir":
        if (Number(params.recursive ?? 0) === 1) hostFs.mkdirSync(params.path, { recursive: true });
        else hostFs.mkdirSync(params.path, Number(params.mode ?? 0o777));
        return { value: null, body: empty };
      case "rm": {
        const recursive = Number(params.recursive ?? 0) === 1;
        const force = Number(params.force ?? 0) === 1;
        hostFs.rmSync(params.path, { recursive, force });
        return { value: null, body: empty };
      }
      case "chmod":
        hostFs.chmodSync(params.path, Number(params.mode ?? 0o644));
        return { value: null, body: empty };
      case "chown":
        hostFs.chownSync(params.path, Number(params.uid ?? 0), Number(params.gid ?? 0));
        return { value: null, body: empty };
      case "utimes":
        hostFs.utimesSync(params.path, Number(params.atime ?? 0), Number(params.mtime ?? 0));
        return { value: null, body: empty };
      case "access":
        hostFs.accessSync(params.path, Number(params.mode ?? 0));
        return { value: null, body: empty };
      case "truncate":
        hostFs.truncateSync(params.path, Number(params.length ?? 0));
        return { value: null, body: empty };
      case "copy-file":
        hostFs.copyFileSync(params.from, params.to, Number(params.mode ?? 0));
        return { value: null, body: empty };
      case "mkdtemp":
        return { value: { path: hostFs.mkdtempSync(params.prefix) }, body: empty };
      case "statfs":
        return {
          value: {
            type: 0,
            bsize: 4096,
            blocks: 1024,
            bfree: 512,
            bavail: 512,
            files: 100,
            ffree: 50,
          },
          body: empty,
        };
      default:
        throw Object.assign(new Error(`unexpected capability method ${method}`), {
          code: "ENOSYS",
        });
    }
  };

  /** POST /statv：保序、单条失败只填 error（capd 的契约）。 */
  const statv = (requestBody) => {
    const value = JSON.parse(new TextDecoder().decode(requestBody));
    const paths = Array.isArray(value.paths) ? value.paths : [];
    const follow = value.follow !== false;
    const items = paths.map((path) => {
      try {
        const stats = follow ? hostFs.statSync(path) : hostFs.lstatSync(path);
        return { path, stat: statJson(stats), error: null };
      } catch (error) {
        return { path, stat: null, error: errorOf(error).code };
      }
    });
    return new Response(JSON.stringify({ items }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  /** POST /readv：紧凑二进制 v1（u8 version | u16 count | count×[u32 length,u8 code] | payload）。 */
  const readv = (requestBody) => {
    const value = JSON.parse(new TextDecoder().decode(requestBody));
    const paths = Array.isArray(value.paths) ? value.paths : [];
    const records = [];
    const payloads = [];
    let payloadBytes = 0;
    for (const path of paths) {
      try {
        const data = hostFs.readFileSync(path);
        if (data.byteLength > MAX_RANGE_BYTES) {
          records.push([0, errorIndex("EFBIG")]);
          continue;
        }
        if (payloadBytes + data.byteLength > MAX_RANGE_BYTES) {
          records.push([0, errorIndex("ENOBUFS")]);
          continue;
        }
        records.push([data.byteLength, 0]);
        payloads.push(data);
        payloadBytes += data.byteLength;
      } catch (error) {
        records.push([0, errorIndex(errorOf(error).code)]);
      }
    }
    const body = new Uint8Array(3 + records.length * 5 + payloadBytes);
    const view = new DataView(body.buffer);
    body[0] = 1;
    view.setUint16(1, records.length, true);
    let offset = 3;
    for (const [length, code] of records) {
      view.setUint32(offset, length, true);
      body[offset + 4] = code;
      offset += 5;
    }
    for (const payload of payloads) {
      body.set(payload, offset);
      offset += payload.byteLength;
    }
    return new Response(body, {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
  };

  /** 异步 lane：capd 的 HTTP 形状（path 直接是端点名）。 */
  const fetchLane = async (input, init = {}) => {
    calls.async += 1;
    const url = new URL(input, "http://capd");
    const method = url.pathname.replace(/^\//u, "");
    const body = init.body === undefined ? empty : new Uint8Array(init.body);
    calls.byMethod[method] = (calls.byMethod[method] ?? 0) + 1;
    // 真 setTimeout：等待期间事件循环可以跑定时器（这正是异步 lane 与同步 lane 的区别）。
    await delay(asyncLatencyMs);
    if (options.failFetch === true) {
      return new Response(
        JSON.stringify({ code: "EIO", message: "fake capd fetch 失败（测试注入）" }),
        {
          status: 500,
          headers: { "content-type": "application/json" },
        },
      );
    }
    if (method === "statv") {
      calls.statv += 1;
      calls.statvPaths += (JSON.parse(new TextDecoder().decode(body)).paths ?? []).length;
      return statv(body);
    }
    if (method === "readv") {
      calls.readv += 1;
      const paths = JSON.parse(new TextDecoder().decode(body)).paths ?? [];
      calls.readvPaths += paths.length;
      return readv(body);
    }
    const params = {};
    for (const [key, value] of url.searchParams.entries()) {
      params[key] = NUMERIC_QUERY.has(key) ? Number(value) : value;
    }
    try {
      const result = dispatch(method, params, body);
      if (result.body.byteLength > 0) {
        return new Response(result.body, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      if (result.value === null) return new Response(null, { status: 204 });
      return new Response(JSON.stringify(result.value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    } catch (error) {
      const failure = errorOf(error);
      return new Response(JSON.stringify({ code: failure.code, message: failure.message }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
  };

  return {
    calls,
    sync(method, params = {}, body = empty) {
      calls.sync += 1;
      calls.byMethod[method] = (calls.byMethod[method] ?? 0) + 1;
      // 同步 lane：Atomics.wait 真阻塞（与生产里 DSH Worker 等待 SAB 通道的行为同构）。
      sleepSync(syncLatencyMs);
      return dispatch(method, params, body);
    },
    fetch: fetchLane,
    /** 二进制 transport 的测试适配：把 op/params/body 翻成假 capd 的 URL 形状。 */
    request(op, params = {}, body) {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) query.set(key, String(value));
      }
      const init =
        body === undefined || body.byteLength === 0 ? { method: "GET" } : { method: "POST", body };
      return fetchLane(`http://capd/${op}${query.size === 0 ? "" : `?${query.toString()}`}`, init);
    },
  };
}
