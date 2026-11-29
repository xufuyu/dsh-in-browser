/**
 * 真实机器的能力面探针：Alpine + 最终镜像目录（9p 挂载）+ capd，走 AF_VSOCK 与生产同一条路。
 *
 * 用二进制帧直接驱动 capd，把文件能力的语义矩阵跑一遍（含符号链接越界必须被拒、fd 语义），
 * 并量出每条往返的延迟；`/opt/dsh` 从 9p 挂载点执行，顺带验证这条路。
 *
 * 用仓库里的 Node 24（JSPI）跑：
 *   node_modules/.pnpm/node@24.22.3/node_modules/node/bin/node.exe \
 *     packages/image/src/probe/capability.ts
 */
import { fileURLToPath } from "node:url";
import { createKernel, nodeFs } from "unkernel/node";
import type { KernelInstance } from "unkernel";
import { GuestCapabilityClient } from "../../../runtime/src/capability/client.ts";
import { type GuestConnect, type GuestSocket } from "../../../runtime/src/bridge.ts";
import {
  decodeWireHeader,
  decodeWireResponse,
  encodeWireRequest,
  WIRE_HEADER_BYTES,
} from "../../../runtime/src/capability/wire.ts";
import { readWireFrame, writeWireFrame } from "../../../runtime/src/capability/wire-io.ts";
import { execable } from "../fs-exec.ts";
import { IMAGE_DIR } from "../paths.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const alpine = `${root}packages/image/dist/alpine.erofs`;
const PORT = 43110;

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

const time = async <T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> => {
  const started = performance.now();
  const value = await run();
  return { value, ms: performance.now() - started };
};

const bootStarted = performance.now();
const vm: KernelInstance = await createKernel({
  distro: alpine,
  memoryMiB: 2048,
  cpus: 4,
  jit: true,
  vsock: { bufferSize: 1 << 20 },
  // 与生产同一条路：`/opt/dsh` 是 9p 挂载，capd 从挂载点里执行（execable 补回可执行位，
  // Windows 的 9p 没有 exec 位）。
  mounts: {
    "/opt/dsh": { fs: execable(nodeFs(IMAGE_DIR)), readOnly: true },
  },
});
const bootMs = performance.now() - bootStarted;

await vm.exec(
  "/bin/sh",
  ["-c", "mkdir -p /workspace && chown 1000:1000 /workspace && ls -l /opt/dsh/bin"],
  {
    user: "root",
    timeout: 120_000,
  },
);

const serverStarted = performance.now();
const proc = await vm.spawn("/opt/dsh/bin/capd", ["--vsock-port", String(PORT), "--root", "/"], {
  pty: false,
  cwd: "/tmp",
});

const decoder = new TextDecoder();
let stderrText = "";
const stderr = proc.stderr.getReader();
void (async () => {
  for (;;) {
    const { done, value } = await stderr.read();
    if (done) return;
    stderrText += decoder.decode(value, { stream: true });
    process.stderr.write(decoder.decode(value, { stream: true }));
  }
})();

/** 与生产一致：AF_VSOCK 直连（`vm.vsock.connect`）。 */
const connect: GuestConnect = async (port: number) => {
  const host = vm.vsock;
  if (host === undefined) throw new Error("this machine has no vsock enabled");
  const connection = await host.connect(port);
  return {
    readable: connection.readable,
    writable: connection.writable as unknown as WritableStream<Uint8Array>,
    close: () => connection.close(),
  };
};

const transport = {
  async fetch(input: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(input);
    const params = Object.fromEntries(url.searchParams.entries());
    const body =
      init.body === undefined || init.body === null
        ? undefined
        : new Uint8Array(init.body as ArrayBufferLike as ArrayBuffer);
    const frame = encodeWireRequest({
      id: 0,
      op: url.pathname.replace(/^\//u, ""),
      params,
      ...(body === undefined ? {} : { body }),
    });
    const socket = (await connect(PORT)) as GuestSocket;
    try {
      await writeWireFrame(socket, frame);
      const responseFrame = await readWireFrame(socket, 25_000);
      const header = decodeWireHeader(responseFrame.subarray(0, WIRE_HEADER_BYTES));
      const response = decodeWireResponse(header, responseFrame.subarray(WIRE_HEADER_BYTES));
      const headers = new Headers();
      if (response.kind === "json") headers.set("content-type", "application/json");
      else if (response.kind === "binary") headers.set("content-type", "application/octet-stream");
      return new Response(response.kind === "empty" ? null : response.body, {
        status: response.status,
        headers,
      });
    } finally {
      socket.close?.();
    }
  },
};

const client = new GuestCapabilityClient("http://capd", transport);

/** capd 起得很快，但 vsock 监听建立与进程调度仍是异步的：就绪前允许重试。 */
let serverMs = 0;
{
  const deadline = performance.now() + 30_000;
  for (;;) {
    try {
      await client.ping();
      serverMs = performance.now() - serverStarted;
      break;
    } catch (error) {
      if (performance.now() > deadline) {
        throw new Error(`capd is not ready: ${String(error)}\n${stderrText}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

const pingMs: number[] = [];
for (let index = 0; index < 8; index += 1) pingMs.push((await time(() => client.ping())).ms);

const connectMs: number[] = [];
for (let index = 0; index < 8; index += 1) {
  connectMs.push(
    (
      await time(async () => {
        const socket = await vm.vsock!.connect(PORT);
        socket.close();
      })
    ).ms,
  );
}

const body = new TextEncoder().encode("hello from the worker boundary\n");
await client.writeFile("/workspace/hello.txt", body);
await client.writeFile("/workspace/hello.txt", body);
const readMs: number[] = [];
let readBack: Uint8Array = new Uint8Array();
for (let index = 0; index < 8; index += 1) {
  const result = await time(() => client.readFile("/workspace/hello.txt"));
  readBack = result.value;
  readMs.push(result.ms);
}

const statMs: number[] = [];
let stats;
for (let index = 0; index < 8; index += 1) {
  const result = await time(() => client.stat("/workspace/hello.txt"));
  stats = result.value;
  statMs.push(result.ms);
}

await client.mkdir("/workspace/nested/deeper", { recursive: true });
await client.writeFile("/workspace/nested/deeper/file.txt", new TextEncoder().encode("nested\n"));
const readdir = await client.readdir("/workspace/nested/deeper");
await client.rename("/workspace/nested/deeper/file.txt", "/workspace/nested/deeper/renamed.txt");
const renamed = await client.readFile("/workspace/nested/deeper/renamed.txt");
await client.chmod("/workspace/nested/deeper/renamed.txt", 0o600);
await client.writeRange("/workspace/range.txt", 5, new TextEncoder().encode("range"), true);
const rangeRead = await client.readRange("/workspace/range.txt", 3, 6);
await client.truncate("/workspace/hello.txt", 5);
const truncated = await client.readFile("/workspace/hello.txt");
await client.access("/workspace/hello.txt");
const real = await client.realpath("/workspace/hello.txt");
await client.writeFile("/workspace/linked.txt", new TextEncoder().encode("linked\n"));
await client.linkFile("/workspace/linked.txt", "/workspace/linked-2.txt");
const linked = await client.readFile("/workspace/linked-2.txt");
await vm.exec(
  "sh",
  ["-c", "rm -f /tmp/dsh-cap-escape && ln -s /tmp/dsh-cap-escape /workspace/escape-link"],
  { user: "root" },
);
let symlinkEscape: string;
try {
  await client.writeFile(
    "/workspace/escape-link/escape.txt",
    new TextEncoder().encode("must not escape"),
  );
  symlinkEscape = "unexpected success";
} catch (error) {
  symlinkEscape = error instanceof Error && "code" in error ? String(error.code) : String(error);
}
await client.rm("/workspace/nested", { recursive: true });
await client.rm("/workspace/escape-link", { force: true });

const fdPath = "/workspace/fd.bin";
const flagsWrite = String(2 | 64 | 512); // O_RDWR | O_CREAT | O_TRUNC（十进制）
const openResponse = await transport.fetch(
  `http://capd/fd-open?${new URLSearchParams({ path: fdPath, flags: flagsWrite, mode: "438" }).toString()}`,
);
const openText = await openResponse.text();
const opened = JSON.parse(openText) as { fd?: number };
const fdDebug = { status: openResponse.status, text: openText };
const fd = opened.fd ?? -1;
const payload = new TextEncoder().encode("fd-hello");
const fdWriteMs: number[] = [];
for (let index = 0; index < 5; index += 1) {
  fdWriteMs.push(
    (
      await time(async () => {
        await transport.fetch(`http://capd/fd-write?fd=${String(fd)}&position=0`, {
          method: "POST",
          body: payload,
        });
      })
    ).ms,
  );
}
const fdReadMs: number[] = [];
let fdText = "";
for (let index = 0; index < 5; index += 1) {
  const result = await time(
    async () =>
      await (
        await transport.fetch(`http://capd/fd-read?fd=${String(fd)}&length=8&position=0`)
      ).text(),
  );
  fdText = result.value;
  fdReadMs.push(result.ms);
}
const fdStat = (await (await transport.fetch(`http://capd/fd-fstat?fd=${String(fd)}`)).json()) as {
  size: string;
  file: boolean;
};
await transport.fetch(`http://capd/fd-close?fd=${String(fd)}`);

const linkPath = "/workspace/link-to-hello";
await transport.fetch(
  `http://capd/symlink?${new URLSearchParams({ path: linkPath, target: "/workspace/hello.txt" }).toString()}`,
);
const linkTarget = (await (
  await transport.fetch(
    `http://capd/readlink?${new URLSearchParams({ path: linkPath }).toString()}`,
  )
).json()) as { target: string };
const tmpDir = (await (
  await transport.fetch(
    `http://capd/mkdtemp?${new URLSearchParams({ prefix: "/workspace/tmp-" }).toString()}`,
  )
).json()) as { path: string };
await transport.fetch(
  `http://capd/rm?${new URLSearchParams({ path: tmpDir.path, recursive: "1", force: "1" }).toString()}`,
);
await transport.fetch(
  `http://capd/rm?${new URLSearchParams({ path: linkPath, force: "1" }).toString()}`,
);
// 目录软链 + 后续路径分量：capd 必须把剩余分量接到软链目标后面。
await transport.fetch(
  `http://capd/mkdir?${new URLSearchParams({ path: "/workspace/realdir" }).toString()}`,
);
await transport.fetch(
  `http://capd/write?${new URLSearchParams({ path: "/workspace/realdir/inner.txt" }).toString()}`,
  { method: "POST", body: new TextEncoder().encode("inner") },
);
await transport.fetch(
  `http://capd/symlink?${new URLSearchParams({ path: "/workspace/dirlink", target: "/workspace/realdir" }).toString()}`,
);
const innerStat = (await (
  await transport.fetch(
    `http://capd/stat?${new URLSearchParams({ path: "/workspace/dirlink/inner.txt" }).toString()}`,
  )
).json()) as { file: boolean; size: string };
const extra = {
  linkTarget: linkTarget.target,
  tmpDir: tmpDir.path,
  dirlinkFile: innerStat.file,
  dirlinkSize: innerStat.size,
};
/** 执行能力不在 capd（由 VM Worker 的 `proc-*` op 提供）：capd 必须明确拒绝，而不是假装支持。 */
let execRefusal = "";
try {
  await client.exec({ file: "/bin/sh", args: ["-c", "true"], cwd: "/workspace" });
  execRefusal = "unexpected success";
} catch (error) {
  execRefusal = error instanceof Error && "code" in error ? String(error.code) : String(error);
}

console.log(
  JSON.stringify(
    {
      bootMs: Math.round(bootMs),
      serverMs: Math.round(serverMs),
      pingMedianMs: Number(median(pingMs).toFixed(2)),
      vsockConnectMedianMs: Number(median(connectMs).toFixed(2)),
      readMedianMs: Number(median(readMs).toFixed(2)),
      statMedianMs: Number(median(statMs).toFixed(2)),
      readBack: new TextDecoder().decode(readBack).trim(),
      readdir,
      renamed: new TextDecoder().decode(renamed).trim(),
      rangeRead: new TextDecoder().decode(rangeRead),
      truncated: new TextDecoder().decode(truncated),
      linked: new TextDecoder().decode(linked).trim(),
      symlinkEscape,
      real,
      stats: {
        size: stats?.size.toString(),
        file: stats?.file,
      },
      extra,
      fdDebug,
      fd: {
        writeMedianMs: Number(median(fdWriteMs).toFixed(2)),
        readMedianMs: Number(median(fdReadMs).toFixed(2)),
        text: fdText,
        size: fdStat.size,
        file: fdStat.file,
      },
      execRefusal,
    },
    null,
    2,
  ),
);

proc.kill("SIGKILL");
await vm.stop();
process.exit(0);
