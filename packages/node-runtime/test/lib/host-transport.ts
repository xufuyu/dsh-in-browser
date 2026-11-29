/**
 * 宿主 fs 上的 capability 传输（开发/探针用）：把生产里的 Broker + AF_VSOCK + capd 换成宿主
 * `node:fs`，所以**不要在浏览器里引用它**（它 import 了 `node:fs`）。
 */
import * as hostFs from "node:fs";
import type { CapabilitySyncTransport } from "../../src/fs-capd.ts";
import { READV_ERRORS } from "../../src/errno.ts";

export const empty = new Uint8Array(0);

export const statJson = (stats: hostFs.Stats): Record<string, string | boolean> => ({
  size: String(stats.size),
  mode: String(stats.mode),
  dev: String(stats.dev),
  ino: String(stats.ino),
  nlink: String(stats.nlink),
  mtimeMs: String(Math.trunc(stats.mtimeMs)),
  ctimeMs: String(Math.trunc(stats.ctimeMs)),
  atimeMs: String(Math.trunc(stats.atimeMs)),
  birthtimeMs: String(Math.trunc(stats.birthtimeMs)),
  file: stats.isFile(),
  directory: stats.isDirectory(),
  symlink: stats.isSymbolicLink(),
});

type Params = Record<string, any>;

/** `/readv` 的错误码下标（表本身在 `errno.ts`，与 capd 的 `READV_ERRORS` 逐字一致）。 */
const readvCode = (code: string): number => {
  const index = READV_ERRORS.indexOf(code as (typeof READV_ERRORS)[number]);
  return index === -1 ? READV_ERRORS.indexOf("EIO") : index;
};

export function createHostTransport(): CapabilitySyncTransport {
  const runSync = (method: string, params: Params = {}, body: Uint8Array = empty) => {
    switch (method) {
      case "fd-open":
        return {
          value: { fd: hostFs.openSync(params.path, params.flags, params.mode) },
          body: empty,
        };
      case "fd-close":
        hostFs.closeSync(params.fd);
        return { value: null, body: empty };
      case "fd-read": {
        const buffer = Buffer.alloc(params.length);
        const read = hostFs.readSync(
          params.fd,
          buffer,
          0,
          params.length,
          params.position < 0 ? null : params.position,
        );
        return { value: null, body: buffer.subarray(0, read) };
      }
      case "fd-write": {
        const written = hostFs.writeSync(
          params.fd,
          body,
          0,
          body.length,
          params.position < 0 ? null : params.position,
        );
        return { value: { bytesWritten: written }, body: empty };
      }
      case "fd-fstat":
        return { value: statJson(hostFs.fstatSync(params.fd)), body: empty };
      case "fd-truncate":
        hostFs.ftruncateSync(params.fd, params.length);
        return { value: null, body: empty };
      case "fd-sync":
        hostFs.fsyncSync(params.fd);
        return { value: null, body: empty };
      case "fd-datasync":
        hostFs.fdatasyncSync(params.fd);
        return { value: null, body: empty };
      case "stat":
        return { value: statJson(hostFs.statSync(params.path)), body: empty };
      case "lstat":
        return { value: statJson(hostFs.lstatSync(params.path)), body: empty };
      case "statv": {
        // 与 capd `/statv` 同形状：请求体 {"paths":[…],"follow":bool}，响应 {items:[{path,stat,error}]}
        const request = JSON.parse(new TextDecoder().decode(body)) as {
          paths?: string[];
          follow?: boolean;
        };
        const paths = Array.isArray(request.paths) ? request.paths : [];
        const follow = request.follow !== false;
        const items = paths.map((path) => {
          try {
            const stats = follow ? hostFs.statSync(path) : hostFs.lstatSync(path);
            return { path, stat: statJson(stats), error: null };
          } catch (error) {
            const code = (error as { code?: unknown }).code;
            return { path, stat: null, error: typeof code === "string" ? code : "EIO" };
          }
        });
        return { value: { items }, body: empty };
      }
      case "readv": {
        // 与 capd `/readv` 同形状（v1）：u8 version | u16 count | count×[u32 len, u8 code] | payload
        const request = JSON.parse(new TextDecoder().decode(body)) as { paths?: string[] };
        const paths = Array.isArray(request.paths) ? request.paths : [];
        const chunks: Array<{ content: Uint8Array } | { code: number }> = paths.map((path) => {
          try {
            return { content: new Uint8Array(hostFs.readFileSync(path)) };
          } catch (error) {
            const code = (error as { code?: unknown }).code;
            return { code: readvCode(typeof code === "string" ? code : "EIO") };
          }
        });
        const payload = chunks.reduce(
          (sum, chunk) => sum + ("content" in chunk ? chunk.content.byteLength : 0),
          0,
        );
        const out = new Uint8Array(3 + chunks.length * 5 + payload);
        const view = new DataView(out.buffer);
        out[0] = 1;
        view.setUint16(1, chunks.length, true);
        let offset = 3 + chunks.length * 5;
        chunks.forEach((chunk, index) => {
          const at = 3 + index * 5;
          if ("code" in chunk) {
            view.setUint32(at, 0, true);
            out[at + 4] = chunk.code;
            return;
          }
          view.setUint32(at, chunk.content.byteLength, true);
          out[at + 4] = 0;
          out.set(chunk.content, offset);
          offset += chunk.content.byteLength;
        });
        return { value: null, body: out };
      }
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
        hostFs.symlinkSync(params.target, params.path, params.type);
        return { value: null, body: empty };
      case "link":
        hostFs.linkSync(params.existing, params.next);
        return { value: null, body: empty };
      case "rename":
        hostFs.renameSync(params.from, params.to);
        return { value: null, body: empty };
      case "mkdir":
        if (params.recursive === 1) hostFs.mkdirSync(params.path, { recursive: true });
        else hostFs.mkdirSync(params.path, params.mode);
        return { value: null, body: empty };
      case "rm":
        hostFs.rmSync(params.path, { recursive: true, force: true });
        return { value: null, body: empty };
      case "chmod":
        hostFs.chmodSync(params.path, params.mode);
        return { value: null, body: empty };
      case "chown":
        hostFs.chownSync(params.path, params.uid, params.gid);
        return { value: null, body: empty };
      case "utimes":
        hostFs.utimesSync(params.path, params.atime, params.mtime);
        return { value: null, body: empty };
      case "access":
        hostFs.accessSync(params.path, params.mode);
        return { value: null, body: empty };
      case "truncate":
        hostFs.truncateSync(params.path, params.length);
        return { value: null, body: empty };
      case "copy-file":
        hostFs.copyFileSync(params.from, params.to, params.mode);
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

  return {
    sync: runSync,
    /**
     * 异步 lane：把同一套宿主 fs 操作包成 Fetch 形状响应（与 capd 的形状一致）。
     *
     * 有 `value` → JSON 200；只有 body → 二进制 200；两者都空 → 204；抛错 → 非 2xx +
     * `{code,message,path,syscall}` JSON（async 宿主按这个造 Node 形状错误）。
     * 这是测试/探针后端：没有真实的并发与超时语义，只为让异步栈能被构造出来。
     */
    async request(
      method: string,
      params: Params = {},
      body: Uint8Array = empty,
    ): Promise<Response> {
      try {
        const result = runSync(method, params, body);
        if (result.body.byteLength > 0 && result.value === null) {
          return new Response(result.body, {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        }
        if (result.value === null || result.value === undefined) {
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify(result.value), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      } catch (error) {
        const detail = error as {
          code?: unknown;
          message?: unknown;
          path?: unknown;
          syscall?: unknown;
        };
        return new Response(
          JSON.stringify({
            code: typeof detail.code === "string" ? detail.code : "EIO",
            message: typeof detail.message === "string" ? detail.message : String(error),
            ...(typeof detail.path === "string" ? { path: detail.path } : {}),
            ...(typeof detail.syscall === "string" ? { syscall: detail.syscall } : {}),
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
    },
  } as CapabilitySyncTransport;
}
