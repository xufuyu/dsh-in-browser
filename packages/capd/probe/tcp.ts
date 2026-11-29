/**
 * 真机探针：capd 的 TCP 桥（入站 listener / 出站 connect / 数据面 splice / 性能）。
 *
 * 与生产同一条路：Alpine + 最终镜像目录（9p 挂到 `/opt/dsh`）+ capd，控制面与数据面都走
 * AF_VSOCK 直连（`vm.vsock.connect`）。这里扮演浏览器里的 Node 运行时：控制面拿 token 与
 * 端口，数据面连第二个 vsock 端口、首帧发 token、然后收发字节；guest 侧用 Alpine 里真有的
 * 工具（busybox `nc` / `wget`）。入站、出站、并发三条路都在这里量。
 *
 * guest 的应答器用 `nc -lk -e <脚本>`：这份 Alpine 的 busybox 没编 httpd applet。
 *
 * 跑法（仓库里的 Node 24，需要 JSPI）：
 *   node_modules/.pnpm/node@24.22.3/node_modules/node/bin/node.exe packages/capd/probe/tcp.ts
 *
 * 退出码 0 = 全部断言通过。探针不改仓库、不留文件：guest 里的 /workspace 是内存盘。
 */
import { fileURLToPath } from "node:url";
import { createKernel, nodeFs } from "unkernel/node";
import type { KernelInstance } from "unkernel";
import { execable } from "../../image/src/fs-exec.ts";
import { IMAGE_DIR } from "../../image/src/paths.ts";
import { guestFetch, type GuestConnect } from "../../runtime/src/bridge.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const alpine = `${root}packages/image/dist/alpine.erofs`;

const CONTROL_PORT = 43110;
const DATA_PORT = 43111;

const sleep = async (ms: number): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms));
};

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** `vm.exec` 的 stdout 默认是 string（ut8 解码后），探针里两种都可能，统一取文本。 */
function execText(result: { stdout: string | Uint8Array; stderr: string | Uint8Array }): string {
  return typeof result.stdout === "string" ? result.stdout : decode(result.stdout);
}

const assert = (condition: unknown, message: string): void => {
  if (!condition) throw new Error(message);
};

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

const percentile = (values: readonly number[], p: number): number => {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
};

const round = (value: number, digits = 2): number => Number(value.toFixed(digits));

/** 有期限的 Promise：用来把"对端既不回也不关"变成可诊断的超时。 */
async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

interface ControlReply {
  status: number;
  text: string;
}

/**
 * 一条已接入的数据面连接。
 *
 * 有缓冲：一次 vsock read 可能把"guest 的响应头 + 响应体 + 下一段"一起送上来，
 * 调用方按行/按字节取时不能假定一次 read 就是一条消息。
 */
class Channel {
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  #writer: WritableStreamDefaultWriter<Uint8Array | string>;
  #connection: { close(): void; readonly closed: Promise<unknown> };
  #chunks: Uint8Array[] = [];
  #buffered = 0;
  #eof = false;

  constructor(
    connection: { close(): void; readonly closed: Promise<unknown> },
    reader: ReadableStreamDefaultReader<Uint8Array>,
    writer: WritableStreamDefaultWriter<Uint8Array | string>,
  ) {
    this.#connection = connection;
    this.#reader = reader;
    this.#writer = writer;
  }

  /** 连数据面、发 token、等 capd 的 `OK`；失败那一行原样带进错误。 */
  static async attach(dataPort: number, token: string): Promise<Channel> {
    const host = vm.vsock;
    if (host === undefined) throw new Error("this machine has no vsock enabled");
    const connection = await host.connect(dataPort, { timeout: 10_000 });
    const channel = new Channel(
      connection,
      connection.readable.getReader(),
      connection.writable.getWriter(),
    );
    await channel.#writer.write(encode(`${token}\n`));
    const ack = await channel.readLine(5_000);
    if (ack !== "OK") {
      channel.close();
      throw new Error(`data plane handshake failed: ${ack}`);
    }
    return channel;
  }

  async #fill(ms: number): Promise<void> {
    if (this.#eof) throw new Error("EOF");
    const { done, value } = await withTimeout(this.#reader.read(), ms, "data plane read");
    if (done) {
      this.#eof = true;
      throw new Error("EOF");
    }
    if (value !== undefined && value.length > 0) {
      this.#chunks.push(value);
      this.#buffered += value.length;
    }
  }

  #take(length: number): Uint8Array {
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const head = this.#chunks[0];
      if (head === undefined) throw new Error("internal error: take() on an empty buffer");
      const needed = length - offset;
      if (head.length <= needed) {
        out.set(head, offset);
        offset += head.length;
        this.#chunks.shift();
      } else {
        out.set(head.subarray(0, needed), offset);
        this.#chunks[0] = head.subarray(needed);
        offset += needed;
      }
    }
    this.#buffered -= length;
    return out;
  }

  async readExactly(length: number, ms = 5_000): Promise<Uint8Array> {
    while (this.#buffered < length) await this.#fill(ms);
    return this.#take(length);
  }

  async readText(length: number, ms = 5_000): Promise<string> {
    return decode(await this.readExactly(length, ms));
  }

  /** 读到 `\n` 为止（返回不含换行；`\r` 去掉）。 */
  async readLine(ms = 5_000): Promise<string> {
    for (;;) {
      // 在已缓冲的字节里找换行。
      let offset = 0;
      for (const chunk of this.#chunks) {
        const index = chunk.indexOf(0x0a);
        if (index >= 0) {
          const length = offset + index;
          const line = this.#take(length);
          this.#take(1); // 吃掉 '\n'
          return decode(line).replace(/\r$/u, "");
        }
        offset += chunk.length;
      }
      await this.#fill(ms);
    }
  }

  /** 把当前缓冲拼成一块（只读用途；`readUntil` 在里面找分隔符）。 */
  #peekAll(): Uint8Array {
    if (this.#chunks.length === 1) return this.#chunks[0]!;
    const merged = new Uint8Array(this.#buffered);
    let offset = 0;
    for (const chunk of this.#chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return merged;
  }

  /** 一直读到给定分隔符（含分隔符）。 */
  async readUntil(separator: string, ms = 5_000): Promise<string> {
    const needle = encode(separator);
    for (;;) {
      const merged = this.#peekAll();
      const index = indexOfBytes(merged, needle);
      if (index >= 0) {
        const length = index + needle.length;
        return decode(this.#take(length));
      }
      await this.#fill(ms);
    }
  }

  /** 非阻塞取出当前所有已缓冲字节（没有就返回空）；用于诊断/收尾。 */
  async drain(ms = 500): Promise<Uint8Array> {
    if (this.#buffered === 0 && !this.#eof) {
      try {
        await this.#fill(ms);
      } catch {
        // EOF/超时都是预期的：drain 是尽力而为。
      }
    }
    return this.#buffered === 0 ? new Uint8Array(0) : this.#take(this.#buffered);
  }

  /** 等对端关闭（读到 EOF）；已经 EOF 立即返回。 */
  async readEof(ms = 5_000): Promise<void> {
    if (this.#buffered > 0) {
      throw new Error(`expected EOF but ${this.#buffered} bytes are still buffered`);
    }
    if (this.#eof) return;
    try {
      await this.#fill(ms);
    } catch (error) {
      if (String(error).includes("EOF")) return;
      throw error;
    }
    throw new Error("expected EOF but the peer still has data");
  }

  async write(bytes: Uint8Array | string): Promise<void> {
    await this.#writer.write(bytes);
  }

  /** 半关写端：guest 读到 FIN，自己还能继续发（Node 的 `socket.end()` 语义）。 */
  async endWrite(): Promise<void> {
    await this.#writer.close();
  }

  close(): void {
    try {
      this.#connection.close();
    } catch {
      // 已经关掉的连接再关一次不是错误。
    }
  }
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  if (needle.length === 0) return 0;
  outer: for (let index = 0; index + needle.length <= haystack.length; index += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[index + offset] !== needle[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

type Spawned = Awaited<ReturnType<KernelInstance["spawn"]>>;

/** 后台跟住一个 guest 进程的 stdout/stderr，保留尾部供错误诊断。 */
function follow(proc: Spawned, name: string): { tail(): string } {
  let tail = "";
  const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (done) return;
      if (value !== undefined) tail = (tail + decoder.decode(value, { stream: true })).slice(-4096);
    }
  };
  void pump(proc.stdout);
  void pump(proc.stderr);
  return { tail: () => (tail === "" ? `${name}: no output` : tail) };
}

/**
 * 收集一个 guest 进程的 stdout/stderr 并等它退出。
 *
 * 必须**同时**读两个流再等 `ended`：unkernel 的 `ended` 只在 stdout/stderr 被读到
 * EXIT（或 close）之后才 settle，先 `await ended` 再读流会互相等死。
 */
function collectProcess(
  proc: Spawned,
  name: string,
): { done: Promise<{ stdout: string; stderr: string }>; tail(): string } {
  let tail = "";
  const decoder = new TextDecoder();
  const collect = async (
    stream: ReadableStream<Uint8Array>,
    keepTail: boolean,
  ): Promise<string> => {
    const reader = stream.getReader();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      const chunk = decoder.decode(value, { stream: true });
      text += chunk;
      if (keepTail) tail = (tail + chunk).slice(-2048);
    }
    return text;
  };
  const done = (async (): Promise<{ stdout: string; stderr: string }> => {
    const [stdout, stderr] = await Promise.all([
      collect(proc.stdout, false),
      collect(proc.stderr, true),
    ]);
    await withTimeout(proc.ended, 30_000, `waiting for ${name} to exit`).catch(() => undefined);
    return { stdout, stderr };
  })();
  return { done, tail: () => (tail === "" ? `${name}: no stderr` : tail) };
}

const results: Array<{ name: string; ok: boolean; detail?: unknown }> = [];
const metrics: Record<string, unknown> = {};

async function step<T>(name: string, run: () => Promise<T>): Promise<T | undefined> {
  const started = performance.now();
  try {
    const value = await run();
    results.push({ name, ok: true });
    console.log(`PASS ${name} (${round(performance.now() - started)}ms)`);
    return value;
  } catch (error) {
    results.push({
      name,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

const bootStarted = performance.now();
const vm: KernelInstance = await createKernel({
  distro: alpine,
  memoryMiB: 2048,
  cpus: 4,
  jit: true,
  vsock: { bufferSize: 1 << 20 },
  // 与生产同一条路：/opt/dsh 是 9p 挂载，capd 从挂载点执行（execable 补可执行位）。
  mounts: {
    "/opt/dsh": { fs: execable(nodeFs(IMAGE_DIR)), readOnly: true },
  },
});
const bootMs = round(performance.now() - bootStarted);
metrics.bootMs = bootMs;
console.log(`VM boot ${bootMs}ms`);

await vm.exec(
  "/bin/sh",
  ["-c", "mkdir -p /workspace && chown 1000:1000 /workspace && ls -l /opt/dsh/bin"],
  {
    user: "root",
    timeout: 120_000,
  },
);

/** 与生产一致：`guestFetch` + AF_VSOCK 直连（不是 `vm.connect`）。 */
const connect: GuestConnect = async (port) => {
  const host = vm.vsock;
  if (host === undefined) throw new Error("this machine has no vsock enabled");
  const connection = await host.connect(port);
  return {
    readable: connection.readable,
    writable: connection.writable as unknown as WritableStream<Uint8Array>,
    close: () => connection.close(),
    closed: connection.closed,
  };
};

async function control(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<ControlReply> {
  const body = init.body === undefined ? undefined : encode(JSON.stringify(init.body));
  const response = await guestFetch(connect, CONTROL_PORT, {
    method: init.method ?? "GET",
    path,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body }),
    timeoutMs: 45_000,
  });
  return { status: response.status, text: await response.text() };
}

const query = (params: Record<string, string | number>): string =>
  new URLSearchParams(
    Object.entries(params).map(([key, value]) => [key, String(value)]),
  ).toString();

interface ControlError {
  code: string;
  message: string;
}

function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${what}: response is not JSON: ${text.slice(0, 200)}`);
  }
}

/** 断言控制面返回错误码（不是把错误当成功）。 */
async function expectErrorCode(
  path: string,
  init: { method?: string; body?: unknown },
  expected: string,
): Promise<void> {
  const reply = await control(path, init);
  assert(
    reply.status >= 400,
    `${path} should fail but returned HTTP ${reply.status}: ${reply.text.slice(0, 200)}`,
  );
  const body = parseJson<ControlError>(reply.text, path);
  assert(body.code === expected, `${path} expected ${expected}, got ${body.code}: ${body.message}`);
}

async function tcpConnect(host: string, port: number): Promise<string> {
  const reply = await control("/tcp-connect", { method: "POST", body: { host, port } });
  assert(
    reply.status === 200,
    `/tcp-connect ${host}:${port} failed: HTTP ${reply.status} ${reply.text.slice(0, 300)}`,
  );
  return parseJson<{ token: string }>(reply.text, "/tcp-connect").token;
}

async function tcpListen(
  port: number,
  host = "127.0.0.1",
): Promise<{ listener: number; port: number }> {
  const reply = await control("/tcp-listen", { method: "POST", body: { host, port } });
  assert(
    reply.status === 200,
    `/tcp-listen ${port} failed: HTTP ${reply.status} ${reply.text.slice(0, 300)}`,
  );
  return parseJson<{ listener: number; port: number }>(reply.text, "/tcp-listen");
}

interface AcceptToken {
  token?: string;
  closed?: boolean;
}

async function tcpAccept(listener: number, waitMs = 15_000): Promise<AcceptToken> {
  const reply = await control(`/tcp-accept?${query({ listener, waitMs })}`);
  assert(
    reply.status === 200 || reply.status === 204,
    `/tcp-accept failed: HTTP ${reply.status} ${reply.text.slice(0, 300)}`,
  );
  return reply.status === 204 ? {} : parseJson<AcceptToken>(reply.text, "/tcp-accept");
}

async function tcpClose(token: string): Promise<void> {
  await control("/tcp-close", { method: "POST", body: { token } });
}

async function tcpUnlisten(listener: number): Promise<void> {
  await control("/tcp-unlisten", { method: "POST", body: { listener } });
}

const capdStarted = performance.now();
const capd = await vm.spawn(
  "/opt/dsh/bin/capd",
  ["--vsock-port", String(CONTROL_PORT), "--data-port", String(DATA_PORT), "--root", "/"],
  { pty: false, cwd: "/tmp" },
);
// capd 的 stdout 只能有一个 reader：ready 行由下面的解析循环独占；stderr 单独跟。
let capdTail = "";
{
  const reader = capd.stderr.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (done) return;
      if (value !== undefined)
        capdTail = (capdTail + decoder.decode(value, { stream: true })).slice(-4096);
    }
  })();
}
const capdLog = { tail: (): string => (capdTail === "" ? "capd: no stderr" : capdTail) };

interface ReadyLine {
  capabilityPort: number;
  dataPort?: number;
}
let readyInfo: ReadyLine | undefined;
let stdoutBuffer = "";
const readyPromise = (async (): Promise<ReadyLine> => {
  const reader = capd.stdout.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`capd exited early (stderr tail: ${capdLog.tail()})`);
    stdoutBuffer += decoder.decode(value, { stream: true });
    let index = stdoutBuffer.indexOf("\n");
    while (index >= 0) {
      const line = stdoutBuffer.slice(0, index).replace(/\r$/u, "");
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (line.startsWith("##dshweb ready ")) {
        return parseJson<ReadyLine>(line.slice("##dshweb ready ".length), "ready line");
      }
      index = stdoutBuffer.indexOf("\n");
    }
  }
})();
readyInfo = await withTimeout(readyPromise, 30_000, "waiting for the capd ready line");
metrics.capdReadyMs = round(performance.now() - capdStarted);
console.log(`capd ready: ${JSON.stringify(readyInfo)} (${metrics.capdReadyMs}ms)`);

/** capd 起得快，但 vsock 监听建立与进程调度仍是异步的：就绪前允许重试。 */
await step("控制面 /ping 就绪", async () => {
  const deadline = performance.now() + 30_000;
  for (;;) {
    try {
      const reply = await control("/ping");
      assert(
        reply.status === 200 && reply.text.trim() === "pong",
        `/ping returned ${reply.status} ${reply.text}`,
      );
      return;
    } catch (error) {
      if (performance.now() > deadline)
        throw new Error(`capd is not ready: ${String(error)}\n${capdLog.tail()}`);
      await sleep(100);
    }
  }
});

await step("ready 行带 dataPort 且与控制面端口不同", async () => {
  assert(readyInfo !== undefined, "the ready line was not received");
  assert(readyInfo.capabilityPort === CONTROL_PORT, `capabilityPort=${readyInfo.capabilityPort}`);
  assert(
    readyInfo.dataPort === DATA_PORT,
    `dataPort=${String(readyInfo.dataPort)} (expected ${DATA_PORT})`,
  );
});

const serverStarted = performance.now();
const echoServer = await vm.spawn("/usr/bin/nc", ["-lk", "-p", "9099", "-e", "/bin/cat"], {
  pty: false,
});
const echoLog = follow(echoServer, "echo-server");
void echoLog;

// sink / minimal-http 脚本：busybox nc -e 会把 socket 当 stdin/stdout 交给程序。
await vm.exec(
  "/bin/sh",
  [
    "-c",
    [
      "cat > /workspace/sink.sh <<'EOF'",
      "#!/bin/sh",
      "# 吞掉一条连接上的所有字节（吞吐测试的接收端）。",
      "cat > /dev/null",
      "EOF",
      "cat > /workspace/httpd.sh <<'EOF'",
      "#!/bin/sh",
      "# 最小 HTTP/1.1 应答器：读请求行 + 头，回一个固定响应（busybox nc -e 每连接跑一次）。",
      "read -r request",
      "while IFS= read -r header; do",
      '  line=$(printf "%s" "$header" | tr -d "\\r")',
      '  [ -z "$line" ] && break',
      "done",
      "body=hello-from-guest-http",
      'printf "HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s" "${#body}" "$body"',
      "EOF",
      "chmod 755 /workspace/sink.sh /workspace/httpd.sh",
      "ls -l /workspace",
    ].join("\n"),
  ],
  { user: "root", timeout: 60_000 },
);
const sinkServer = await vm.spawn(
  "/usr/bin/nc",
  ["-lk", "-p", "9098", "-e", "/workspace/sink.sh"],
  { pty: false },
);
const httpServer = await vm.spawn(
  "/usr/bin/nc",
  ["-lk", "-p", "8080", "-e", "/workspace/httpd.sh"],
  { pty: false },
);
const serverLogs = [follow(sinkServer, "sink"), follow(httpServer, "http")];
metrics.serverStartMs = round(performance.now() - serverStarted);

/** 等 guest 里某个 TCP 端口真的在 listen（用 capd 自己的 connect 探测，再关掉 pending）。 */
async function waitGuestPort(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const reply = await control("/tcp-connect", {
      method: "POST",
      body: { host: "127.0.0.1", port },
    });
    if (reply.status === 200) {
      const token = parseJson<{ token: string }>(reply.text, "/tcp-connect").token;
      await tcpClose(token);
      return;
    }
    if (performance.now() > deadline) {
      throw new Error(
        `guest port ${port} is not ready: ${reply.text.slice(0, 200)} (${serverLogs.map((log) => log.tail()).join("; ")})`,
      );
    }
    await sleep(50);
  }
}

await step("guest 侧 9099/9098/8080 端口就绪", async () => {
  await waitGuestPort(9099);
  await waitGuestPort(9098);
  await waitGuestPort(8080);
});

//
// 用 wget 而不是 curl：这份 Alpine 的 `/usr/local/bin/curl` 只是占位脚本（运行时尝试
// `apk add curl`），busybox wget 才是真 HTTP 客户端，且同样走"guest 进程 → 真实 listener"。

await step("入站：guest wget 连上 capd 绑定的真实 listener，收到 JS 写的 HTTP 响应", async () => {
  const listen = await tcpListen(0);
  assert(listen.port > 0, `port=0 must return a real port, got ${listen.port}`);
  metrics.inboundAssignedPort = listen.port;
  try {
    const body = "hello-from-node-bridge\n";
    const client = collectProcess(
      await vm.spawn(
        "/bin/sh",
        ["-c", `/usr/bin/wget -q -O - 'http://127.0.0.1:${listen.port}/inbound?q=1'`],
        { pty: false },
      ),
      "guest wget",
    );

    const accept = await tcpAccept(listen.listener, 15_000);
    assert(accept.token !== undefined, `no accept token (closed=${String(accept.closed)})`);
    const channel = await Channel.attach(DATA_PORT, accept.token);
    const requestHead = await channel.readUntil("\r\n\r\n");
    assert(
      /^GET \/inbound\?q=1 HTTP\/1\.[01]\r\n/u.test(requestHead),
      `unexpected request line: ${requestHead.slice(0, 120)}`,
    );
    assert(
      /Host: 127\.0\.0\.1:/u.test(requestHead),
      `missing the expected Host header: ${requestHead.slice(0, 300)}`,
    );

    await channel.write(
      `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
    );
    // 半关写端：wget 读完响应会关连接，数据面随后读到 EOF。
    await channel.endWrite();
    await channel.readEof(10_000);
    channel.close();

    const result = await withTimeout(client.done, 30_000, "waiting for guest wget to exit");
    assert(result.stderr.trim() === "", `wget wrote to stderr: ${result.stderr}`);
    assert(
      result.stdout.endsWith(body),
      `wget did not receive the full body: ${JSON.stringify(result.stdout.slice(-80))}`,
    );
  } finally {
    await tcpUnlisten(listen.listener);
  }
});

await step("入站：端口冲突返回真实 EADDRINUSE，且原 listener 仍被 guest 连得上", async () => {
  const first = await tcpListen(0);
  try {
    await expectErrorCode(
      "/tcp-listen",
      { method: "POST", body: { port: first.port } },
      "EADDRINUSE",
    );
    // 原 listener 必须还在工作：guest nc 连上去，token 能 accept 到。
    const client = collectProcess(
      await vm.spawn(
        "/bin/sh",
        [
          "-c",
          `{ printf 'RAW-PING\\n'; sleep 2; } | /usr/bin/nc -w 10 127.0.0.1 ${first.port} > /workspace/raw-in.out`,
        ],
        { pty: false },
      ),
      "guest nc client",
    );
    const accept = await tcpAccept(first.listener, 15_000);
    assert(accept.token !== undefined, "the listener stopped accepting after EADDRINUSE");
    const channel = await Channel.attach(DATA_PORT, accept.token);
    const line = await channel.readLine();
    assert(line === "RAW-PING", `unexpected bytes from guest nc: ${line}`);
    await channel.write("RAW-PONG\n");
    await channel.endWrite();
    await channel.readEof(10_000);
    channel.close();
    await withTimeout(client.done, 30_000, "waiting for the guest nc client to exit");
    const saved = await vm.exec("/bin/sh", ["-c", "cat /workspace/raw-in.out"], {
      user: "root",
      timeout: 10_000,
    });
    assert(
      execText(saved).includes("RAW-PONG"),
      `guest nc did not receive the echo: ${execText(saved)}`,
    );
  } finally {
    await tcpUnlisten(first.listener);
  }
});

await step("出站：/tcp-connect 连到 guest 进程，数据面双向收发（echo）", async () => {
  const token = await tcpConnect("127.0.0.1", 9099);
  const channel = await Channel.attach(DATA_PORT, token);
  await channel.write("PING");
  const echo = await channel.readText(4);
  assert(echo === "PING", `unexpected echo: ${echo}`);
  // 半关闭：写端 FIN 后 guest 的 cat 读到 EOF 退出，读端应当看到 EOF。
  await channel.write("LAST");
  assert(
    (await channel.readText(4)) === "LAST",
    "data sent before the half close did not come back",
  );
  await channel.endWrite();
  await channel.readEof(10_000);
  channel.close();
});

await step("出站：拒绝的端口返回真实 ECONNREFUSED", async () => {
  // guest 里拿一个没人监听的端口：先让 capd listen 一个再 unlisten，端口立即空出来。
  const scratch = await tcpListen(0);
  await tcpUnlisten(scratch.listener);
  await sleep(100);
  await expectErrorCode(
    "/tcp-connect",
    { method: "POST", body: { host: "127.0.0.1", port: scratch.port } },
    "ECONNREFUSED",
  );
});

await step("出站：非 guest 回环的目标地址如实报 EINVAL", async () => {
  await expectErrorCode(
    "/tcp-connect",
    { method: "POST", body: { host: "example.com", port: 80 } },
    "EINVAL",
  );
  await expectErrorCode(
    "/tcp-connect",
    { method: "POST", body: { host: "127.0.0.1", port: 0 } },
    "EINVAL",
  );
});

await step("出站：数据面发 HTTP 请求，guest 里的服务回真实响应", async () => {
  const token = await tcpConnect("127.0.0.1", 8080);
  const channel = await Channel.attach(DATA_PORT, token);
  await channel.write("GET /outbound HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
  const response = await channel.readUntil("\r\n\r\n");
  assert(/^HTTP\/1\.1 200 OK/u.test(response), `unexpected status line: ${response.slice(0, 120)}`);
  // guest 脚本发完就关连接 → 数据面读到 EOF，把 body 一起收完。
  const leftover = decode(await channel.drain(2_000));
  const body =
    leftover.length > 0
      ? leftover
      : decode(await channel.readExactly(21).catch(() => new Uint8Array(0)));
  await channel.readEof(10_000).catch(() => undefined);
  channel.close();
  assert(
    body.includes("hello-from-guest-http"),
    `unexpected response body: ${JSON.stringify(leftover)}`,
  );
});

await step("数据面：未知 token 返回 ERR ENOENT 并关闭连接", async () => {
  const host = vm.vsock;
  assert(host !== undefined, "no vsock available");
  const connection = await host.connect(DATA_PORT, { timeout: 10_000 });
  const reader = connection.readable.getReader();
  const writer = connection.writable.getWriter();
  await writer.write(encode("deadbeefdeadbeefdeadbeefdeadbeef\n"));
  const chunks: Uint8Array[] = [];
  let text = "";
  for (;;) {
    const { done, value } = await withTimeout(reader.read(), 5_000, "waiting for the ERR line");
    if (done) break;
    if (value !== undefined) {
      chunks.push(value);
      text += decode(value);
      if (text.includes("\n")) break;
    }
  }
  connection.close();
  assert(text.startsWith("ERR ENOENT"), `expected ERR ENOENT, got ${JSON.stringify(text)}`);
});

await step("/tcp-close 取消 pending：之后数据面 attach 得到 ENOENT", async () => {
  const token = await tcpConnect("127.0.0.1", 9099);
  await tcpClose(token);
  let failed = "";
  try {
    await Channel.attach(DATA_PORT, token);
  } catch (error) {
    failed = String(error);
  }
  assert(failed.includes("ERR ENOENT"), `expected attach to fail with ENOENT, got ${failed}`);
  // 同一个 token 再 close 一次要如实报不存在。
  await expectErrorCode("/tcp-close", { method: "POST", body: { token } }, "ENOENT");
});

await step("控制面参数校验：缺 port / 越界 / 非法 listener", async () => {
  await expectErrorCode("/tcp-connect", { method: "POST", body: { host: "127.0.0.1" } }, "EINVAL");
  await expectErrorCode("/tcp-listen", { method: "POST", body: { port: 70000 } }, "EINVAL");
  await expectErrorCode(`/tcp-accept?${query({ listener: 999999, waitMs: 10 })}`, {}, "ENOENT");
  await expectErrorCode("/tcp-close", { method: "POST", body: {} }, "EINVAL");
});

const vsockConnectMs: number[] = [];
for (let index = 0; index < 10; index += 1) {
  const started = performance.now();
  const connection = await vm.vsock!.connect(CONTROL_PORT);
  connection.close();
  vsockConnectMs.push(performance.now() - started);
}
metrics.vsockConnectMedianMs = round(median(vsockConnectMs));
console.log(`baseline: vsock direct control-port connect median ${metrics.vsockConnectMedianMs}ms`);

await step("性能：splice 上的 ping-pong RTT（16B × 100）", async () => {
  const token = await tcpConnect("127.0.0.1", 9099);
  const channel = await Channel.attach(DATA_PORT, token);
  const payload = encode("0123456789abcdef");
  const samples: number[] = [];
  for (let index = 0; index < 100; index += 1) {
    const started = performance.now();
    await channel.write(payload);
    const echo = await channel.readExactly(payload.length);
    samples.push(performance.now() - started);
    assert(decode(echo) === "0123456789abcdef", "echo payload mismatch");
  }
  await channel.endWrite();
  await channel.readEof(10_000);
  channel.close();
  metrics.spliceRttMedianMs = round(median(samples), 3);
  metrics.spliceRttP95Ms = round(percentile(samples, 95), 3);
  console.log(`RTT median ${metrics.spliceRttMedianMs}ms / p95 ${metrics.spliceRttP95Ms}ms`);
});

const MIB = 1024 * 1024;

await step("性能：数据面单向吞吐（16 MiB 写入 guest sink）", async () => {
  const total = 16 * MIB;
  const chunkSize = 64 * 1024;
  const chunk = new Uint8Array(chunkSize);
  for (let index = 0; index < chunkSize; index += 1) chunk[index] = index & 0xff;
  const token = await tcpConnect("127.0.0.1", 9098);
  const channel = await Channel.attach(DATA_PORT, token);
  const started = performance.now();
  for (let sent = 0; sent < total; sent += chunkSize) await channel.write(chunk);
  const elapsed = performance.now() - started;
  await channel.endWrite();
  channel.close();
  const mibPerSecond = round(total / MIB / (elapsed / 1000), 1);
  metrics.uplinkMiBps = mibPerSecond;
  metrics.uplinkMs = round(elapsed);
  console.log(`uplink throughput ${mibPerSecond} MiB/s (16 MiB / ${round(elapsed)}ms)`);
});

await step("性能：echo 双工吞吐（4 MiB 写入并读回）", async () => {
  const total = 4 * MIB;
  const chunkSize = 64 * 1024;
  const chunk = new Uint8Array(chunkSize);
  for (let index = 0; index < chunkSize; index += 1) chunk[index] = index & 0xff;
  const token = await tcpConnect("127.0.0.1", 9099);
  const channel = await Channel.attach(DATA_PORT, token);
  const started = performance.now();
  const writer = (async (): Promise<void> => {
    for (let sent = 0; sent < total; sent += chunkSize) await channel.write(chunk);
    await channel.endWrite();
  })();
  let received = 0;
  while (received < total) {
    const bytes = await channel.readExactly(Math.min(chunkSize, total - received), 30_000);
    received += bytes.length;
  }
  await writer;
  const elapsed = performance.now() - started;
  await channel.readEof(10_000);
  channel.close();
  const mibPerSecond = round(total / MIB / (elapsed / 1000), 1);
  metrics.duplexEchoMiBps = mibPerSecond;
  metrics.duplexEchoMs = round(elapsed);
  console.log(`echo duplex throughput ${mibPerSecond} MiB/s (4 MiB / ${round(elapsed)}ms)`);
});

await step("并发：32 条入站连接（guest 32 个 nc 客户端）", async () => {
  const listen = await tcpListen(0);
  try {
    const clientScript = [
      "cd /workspace",
      "for i in $(seq 1 32); do",
      `  ( { printf 'HELLO-%02d\\n' "$i"; sleep 2; } | /usr/bin/nc -w 20 127.0.0.1 ${listen.port} > /workspace/in-$i.out ) &`,
      "done",
      "wait",
      "echo CLIENTS-DONE",
    ].join("\n");
    // exec 内部自己会读输出，不会出现"等 ended 前没读流"的死锁。
    const clients = vm.exec("/bin/sh", ["-c", clientScript], { user: "root", timeout: 120_000 });
    const started = performance.now();

    // 先把 32 条连接都 accept + 接入数据面，让它们同时保持打开。
    const channels: Array<{ index: number; channel: Channel }> = [];
    for (let index = 0; index < 32; index += 1) {
      const accept = await tcpAccept(listen.listener, 20_000);
      assert(accept.token !== undefined, `inbound accept #${index} timed out`);
      channels.push({ index, channel: await Channel.attach(DATA_PORT, accept.token) });
    }
    const live = parseJson<{ liveConnections: number }>(
      (await control("/tcp-stats")).text,
      "/tcp-stats",
    );
    assert(
      live.liveConnections === 32,
      `liveConnections=${live.liveConnections} after 32 inbound attaches`,
    );

    // 再在这 32 条连接上并发收请求、回响应、半关。
    const received: string[] = [];
    await Promise.all(
      channels.map(async ({ index, channel }) => {
        const line = (await channel.readLine(10_000)).trim();
        received.push(line);
        await channel.write(`PONG-${line.slice("HELLO-".length)}`);
        await channel.endWrite();
        await channel.readEof(20_000).catch(() => undefined);
        channel.close();
        assert(
          line.startsWith("HELLO-"),
          `inbound connection ${index} sent unexpected data: ${line}`,
        );
      }),
    );
    const clientsResult = await clients;
    assert(
      execText(clientsResult).includes("CLIENTS-DONE"),
      "the guest client script did not finish",
    );
    assert(received.length === 32, `received only ${received.length} inbound connections`);
    const output = await vm.exec(
      "/bin/sh",
      [
        "-c",
        "cd /workspace && for i in $(seq 1 32); do printf 'F:%s:' \"$i\"; cat in-$i.out; echo; done",
      ],
      { user: "root", timeout: 30_000 },
    );
    const text = execText(output);
    let matched = 0;
    for (let index = 1; index <= 32; index += 1) {
      const marker = `F:${index}:PONG-`;
      assert(
        text.includes(marker),
        `guest client ${index} did not receive the echo: ${text.slice(0, 400)}`,
      );
      matched += 1;
    }
    metrics.inboundConcurrent = {
      connections: 32,
      matched,
      peakLive: 32,
      elapsedMs: round(performance.now() - started),
    };
    console.log(
      `32 concurrent inbound connections done (${String(matched)}/32 echoes matched, ${metrics.inboundConcurrent.elapsedMs}ms)`,
    );
  } finally {
    await tcpUnlisten(listen.listener);
  }
});

await step("并发：32 条出站连接（同一个 guest echo 服务并发服务）", async () => {
  // 9099 的 `nc -lk -e /bin/cat` 每条连接 fork 一个 cat，可并发服务。
  //
  // 建连要稍微错开（每 10ms 一条）：32 个 SYN 同时打到 busybox nc 的小 backlog 上会丢
  // SYN，让其中一条撞 5s 的 connect 超时（与被测的 capd 桥无关）。错开之后 32 条连接
  // 仍然**同时保持打开**，并发语义不变。
  const started = performance.now();
  const channels: Array<{ id: number; channel: Channel }> = [];
  for (let id = 1; id <= 32; id += 1) {
    const token = await tcpConnect("127.0.0.1", 9099);
    channels.push({ id, channel: await Channel.attach(DATA_PORT, token) });
    await sleep(10);
  }
  const live = parseJson<{ liveConnections: number }>(
    (await control("/tcp-stats")).text,
    "/tcp-stats",
  );
  assert(
    live.liveConnections === 32,
    `liveConnections=${live.liveConnections} after 32 outbound attaches`,
  );

  let matched = 0;
  await Promise.all(
    channels.map(async ({ id, channel }) => {
      const payload = `OUT-${id}`;
      await channel.write(payload);
      const echo = await channel.readText(payload.length, 20_000);
      assert(echo === payload, `outbound ${id} echo mismatch: ${echo}`);
      await channel.endWrite();
      await channel.readEof(10_000).catch(() => undefined);
      channel.close();
      matched += 1;
    }),
  );
  metrics.outboundConcurrent = {
    connections: 32,
    matched,
    peakLive: 32,
    elapsedMs: round(performance.now() - started),
  };
  assert(matched === 32, `only ${matched}/32 outbound connections succeeded`);
  console.log(
    `32 concurrent outbound connections done (32/32, ${metrics.outboundConcurrent.elapsedMs}ms)`,
  );
});

await step("/tcp-stats 计数器与注册表状态一致", async () => {
  // splice/accept 线程收尾是异步的：给 reaper/线程一个小窗口再断言"已清零"。
  const deadline = performance.now() + 5_000;
  for (;;) {
    const reply = await control("/tcp-stats");
    assert(reply.status === 200, `/tcp-stats returned ${reply.status}`);
    const stats = parseJson<{
      dataPort: number;
      pending: number;
      listeners: number;
      liveConnections: number;
      stats: Record<string, number>;
    }>(reply.text, "/tcp-stats");
    assert(stats.dataPort === DATA_PORT, `dataPort=${stats.dataPort}`);
    assert(stats.pending === 0, `pending should be 0 after teardown, got ${stats.pending}`);
    if (stats.listeners === 0 && stats.liveConnections === 0) {
      assert(stats.stats.connectRequests >= 40, `connectRequests=${stats.stats.connectRequests}`);
      assert(stats.stats.attached >= 70, `attached=${stats.stats.attached}`);
      assert(stats.stats.bytesToGuest > 20 * MIB, `bytesToGuest=${stats.stats.bytesToGuest}`);
      assert(stats.stats.bytesFromGuest > 3 * MIB, `bytesFromGuest=${stats.stats.bytesFromGuest}`);
      metrics.stats = stats.stats;
      console.log(`stats: ${JSON.stringify(stats.stats)}`);
      return;
    }
    assert(
      performance.now() < deadline,
      `listeners=${stats.listeners} live=${stats.liveConnections} still present after teardown`,
    );
    await sleep(100);
  }
});

for (const proc of [echoServer, sinkServer, httpServer, capd]) {
  try {
    proc.kill("SIGKILL");
  } catch {
    // 已经退出就算了。
  }
}
await vm
  .exec("/bin/sh", ["-c", "pkill -f '/usr/bin/nc' || true; pkill -f '/bin/cat' || true"], {
    user: "root",
    timeout: 10_000,
  })
  .catch(() => undefined);

const passed = results.filter((entry) => entry.ok).length;
const failed = results.length - passed;
const summary = {
  passed,
  failed,
  failedSteps: results.filter((entry) => !entry.ok),
  metrics,
};
console.log(`\n===== TCP bridge probe results =====`);
console.log(JSON.stringify(summary, null, 2));

await vm.stop().catch(() => undefined);
process.exit(failed === 0 ? 0 : 1);
