/**
 * DSH 启动器：浏览器壳侧允许知道 DSH 的启动胶水（`host-worker.ts` 的 boot 注册段除外）。
 *
 * 负责进程环境、`/opt/dsh` 树别名、profile 引导（manifest/软链/patch）、经 runtime-host
 * 跑真 CLI、从 stdout 抓 launch URL，并把失败尾部带出去。Node 运行时只留通用原语。
 */
import {
  captureServerUrl,
  captureServerUrls,
  type CapabilitySyncTransport,
  type ChildSpawnOptions,
  type FsAlias,
  type RuntimeChild,
  type ServerUrl,
} from "@dshweb/node-runtime";
import type { GuestCommandStartFrame } from "@dshweb/runtime/protocol";

/** DSH 日志流的来源（stdout/stderr 来自进程假面；console 来自全局 console）。 */
export type DshLogStream = "stdout" | "stderr" | "console" | "loader" | "worker";
export type DshLogLevel = "log" | "info" | "warn" | "error" | "debug";

/** 一条运行期日志：DSH 的输出经 `onLog` 交出去，同时保留有界尾部用于失败诊断。 */
export interface DshLogEntry {
  readonly stream: DshLogStream;
  readonly level: DshLogLevel;
  readonly text: string;
}

/** 本地 OpenAI 兼容 provider（写进 profile patch；API key 只进进程环境，不入文件）。 */
export interface DshLlmOptions {
  readonly baseURL: string;
  readonly apiKey?: string;
  readonly modelId?: string;
  readonly modelName?: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
}

/**
 * 启动失败：带 stdout/stderr 尾部与进程退出码，页面直接显示 `message`。
 * 页面只收到一个字符串，所以尾部必须拼进 message；分字段留给日志用。
 */
export class DshLaunchError extends Error {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | undefined;
  /** 失败发生在哪一步（profile bootstrap / spawn subruntime / CLI start / launch URL）。 */
  readonly stage: string;

  constructor(
    stage: string,
    cause: unknown,
    output: {
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: number | undefined;
    },
  ) {
    const base = errorText(cause);
    const tailChars = 4096;
    const parts: string[] = [];
    parts.push(stage === "" ? base : `DSH failed to start (${stage}): ${base}`);
    if (output.exitCode !== undefined) parts.push(`process.exitCode = ${String(output.exitCode)}`);
    if (output.stdout.trim() !== "") {
      parts.push(`--- DSH stdout tail ---\n${tailText(output.stdout, tailChars)}`);
    }
    if (output.stderr.trim() !== "") {
      parts.push(`--- DSH stderr tail ---\n${tailText(output.stderr, tailChars)}`);
    }
    super(parts.join("\n\n"));
    this.name = "DshLaunchError";
    this.stage = stage;
    this.stdout = output.stdout;
    this.stderr = output.stderr;
    this.exitCode = output.exitCode;
    if (cause instanceof Error) this.cause = cause;
  }
}

const errorText = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error);

const tailText = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `…${text.slice(-maxChars)}`;

/** 输出保留上限：够诊断启动失败，内存有界（DSH 启动日志可能刷屏）。 */
const OUTPUT_LIMIT_CHARS = 1_048_576;

/** 一条流（stdout/stderr）的日志管道：有界缓冲 + 增量 URL 捕获 + 逐行转发。 */
interface OutputPipe {
  readonly write: (chunk: string | Uint8Array) => boolean;
  readonly text: () => string;
}

/** 请求/响应的内部通道：启动期的 token 交换不能和页面请求的 id 混在一起。 */
const INTERNAL_ID_BASE = 1_000_000_000;

interface DispatchResult {
  readonly status: number;
  readonly headers: [string, string][];
  readonly body: Uint8Array;
}

/** DSH 安装树里官方包共用的 npm scope。 */
const DSH_SCOPE = "@deepseek-ai";

/** 默认 profile 名（CLI / 镜像里固定叫 web）。 */
const DSH_DEFAULT_PROFILE = "web";

/** 默认启动参数。
 *
 * `--port 0`：端口由运行时端口表分配，页面 relay 从启动 URL 的 authority 拿端口；
 * 写死会让 cookie 的 authority 哈希、`host` 头、WebSocket 升级绑在不存在的端口上。
 * `--no-open` 必须给：否则 web-app 会真的 spawn 浏览器子进程。
 */
const DSH_DEFAULT_ARGS = [
  "/opt/dsh/bin/dsh",
  "web",
  "--host",
  "127.0.0.1",
  "--port",
  "0",
  "--no-open",
] as const;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** POSIX 路径拼接（安装树是 guest 的 `/opt/dsh`，与宿主平台无关）。 */
const joinPosix = (...parts: readonly string[]): string => parts.join("/").replace(/\/{2,}/gu, "/");

/** DSH 期望的进程环境表（HOME/USERPROFILE 也指到数据盘）。 */
function bootstrapEnv(input: {
  dshHome: string;
  profile: string;
  llmApiKey: string | undefined;
  env: Record<string, string | undefined> | undefined;
}): Record<string, string | undefined> {
  return {
    DSH_HOME: input.dshHome,
    HOME: input.dshHome,
    USERPROFILE: input.dshHome,
    DSH_PROFILE: input.profile,
    DSH_TELEMETRY: "0",
    TERM: "dumb",
    // 临时文件放 tmpfs；持久盘只放会话/配置/凭证。
    TMPDIR: "/tmp",
    // PATH 与 guest 里 capd exec 用的保持一致：DSH 的 shell/tool 探测、终端里的
    // `node` 解析都按它找。不设置时 Node 会继承宿主 Worker 的 env（浏览器里为空）。
    PATH: "/opt/dsh/bin:/usr/local/bin:/usr/bin:/bin",
    ...(input.llmApiKey === undefined ? {} : { DEEPSEEK_API_KEY: input.llmApiKey }),
    ...input.env,
  };
}

/** profile 的 `node_modules/@deepseek-ai` 软链在路由层的别名（纯词法前缀）。 */
function treeAliases(dshHome: string, profile: string, dshTree: string): readonly FsAlias[] {
  const target = joinPosix(dshTree, "node_modules", DSH_SCOPE);
  return [
    { from: joinPosix(dshHome, "profiles", profile, "node_modules", DSH_SCOPE), to: target },
    { from: joinPosix(dshHome, "node_modules", DSH_SCOPE), to: target },
  ];
}

/**
 * profile 引导需要的 fs 面：**直接走异步 capability lane（capd）**。
 *
 * 父侧运行时已经删除：引导期不再为 DSH 起第二个 Node 运行时，只借用同一条 capd 通道
 * 做目录/软链/patch 写入。错误码保持 capd 的 errno 名（ENOENT/EACCES/...）。
 */
interface ProfileFs {
  mkdir(path: string, recursive: boolean): Promise<void>;
  exists(path: string): Promise<boolean>;
  symlink(target: string, path: string): Promise<void>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

const createProfileFs = (transport: CapabilitySyncTransport): ProfileFs => {
  const call = async (
    method: string,
    params: Record<string, unknown>,
    body?: Uint8Array,
  ): Promise<Response> => {
    const response = await transport.request(method, params, body);
    if (response.ok) return response;
    let detail: { code?: unknown; message?: unknown } = {};
    try {
      detail = (await response.json()) as typeof detail;
    } catch {
      // 非 JSON 错误体（例如未知端点）：按 HTTP 状态给码。
    }
    const code = typeof detail.code === "string" ? detail.code : `E${String(response.status)}`;
    throw Object.assign(
      new Error(
        typeof detail.message === "string"
          ? detail.message
          : `${code}: capd ${method} failed (HTTP ${String(response.status)})`,
      ),
      { code, status: response.status },
    );
  };
  const exists = async (path: string): Promise<boolean> => {
    try {
      await call("stat", { path });
      return true;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  };
  return {
    async mkdir(path, recursive) {
      await call("mkdir", { path, recursive: recursive ? 1 : 0 });
    },
    exists,
    async symlink(target, path) {
      await call("symlink", { path, target });
    },
    async readFile(path) {
      const response = await call("read", { path });
      return new TextDecoder().decode(new Uint8Array(await response.arrayBuffer()));
    },
    async writeFile(path, data) {
      await call("write", { path }, new TextEncoder().encode(data));
    },
    async unlink(path) {
      await call("rm", { path, recursive: 0, force: 0 });
    },
  };
};
/**
 * profile 目录、损坏 manifest、`@deepseek-ai` 软链、本地 LLM patch。
 *
 * 返回 profileDir；所有写入都是宿主侧（capability fs）操作，调用方随后必须让
 * 加载器/fs 缓存失效（`loader.invalidateResolution()`）。
 */
async function prepareProfile(input: {
  fs: ProfileFs;
  dshTree: string;
  dshHome: string;
  profile: string;
  llm: DshLlmOptions | undefined;
  log: (text: string) => void;
}): Promise<{ profileDir: string }> {
  const { fs, dshTree, dshHome, profile } = input;

  const profileDir = joinPosix(dshHome, "profiles", profile);
  await fs.mkdir(joinPosix(profileDir, "node_modules"), true);

  // 标签页被强杀时 `profiles/<name>/package.json` 可能只写了一半甚至是空文件；之后每次
  // 启动都会在 `JSON.parse` 处炸掉，而 DSH 只在文件不存在时才按模板重建。这里只做
  // "损坏就删"——删掉之后它自己会重建，不需要改 DSH。
  const manifestPath = joinPosix(profileDir, "package.json");
  if (await fs.exists(manifestPath)) {
    let valid = false;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(manifestPath));
      valid = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    } catch {
      valid = false;
    }
    if (!valid) {
      await fs.unlink(manifestPath);
      input.log("[launcher] profile manifest is corrupt (empty or not a JSON object); deleted it");
    }
  }

  const target = joinPosix(dshTree, "node_modules", DSH_SCOPE);
  // Node 的模块解析会从 baseDir 逐级向上找 `node_modules`；DSH 的 agent preset（!!js
  // 表达式）有时以 `$DSH_HOME/profiles` 为 baseUrl 解析，所以两层都建软链。
  for (const base of [joinPosix(profileDir, "node_modules"), joinPosix(dshHome, "node_modules")]) {
    await fs.mkdir(base, true);
    const link = joinPosix(base, DSH_SCOPE);
    if (await fs.exists(link)) continue;
    try {
      await fs.symlink(target, link);
    } catch (error) {
      // guest 里是真 Linux 软链；失败只告警，真正的解析失败会在 DSH 启动时以明确错误暴露。
      input.log(`[launcher] symlink unavailable: ${link} ${errorText(error).slice(0, 160)}`);
    }
  }

  // 本地/测试 provider：DSH 的 `llm-deepseek` 支持 baseURL + 模型表。
  // 只在 profile patch 还是空的时候写；已有用户配置不覆盖（后续设置页负责合并）。
  if (input.llm !== undefined) {
    const patchPath = joinPosix(profileDir, "cordis.patch.yml");
    const existing = (await fs.exists(patchPath)) ? (await fs.readFile(patchPath)).trim() : "";
    if (existing === "" || existing === "[]") {
      const modelId = input.llm.modelId ?? "local-model";
      const modelName = input.llm.modelName ?? modelId;
      const patch = [
        "- id: llm-deepseek",
        "  config:",
        `    baseURL: ${JSON.stringify(input.llm.baseURL)}`,
        "    models:",
        `      - id: ${JSON.stringify(modelId)}`,
        `        name: ${JSON.stringify(modelName)}`,
        '        description: "local OpenAI-compatible provider (browser worker test)"',
        `        contextWindow: ${String(input.llm.contextWindow ?? 1_048_576)}`,
        `        maxTokens: ${String(input.llm.maxTokens ?? 8192)}`,
        "",
      ].join("\n");
      await fs.writeFile(patchPath, patch);
      input.log(`[launcher] local llm provider: ${input.llm.baseURL} ${modelId}`);
    } else {
      input.log("[launcher] profile patch already has content; skipped the llm provider write");
    }
  }
  return { profileDir };
}

// `captureServerUrl(s)` 是 node-runtime 的通用原语；这里 re-export，调用方不必同时从
// 两个包导入。

/** 启动器参数（supervisor 注入 runtime-host 的 spawn 与 http relay）。 */
export interface DshProcessOptions {
  /**
   * 起一个子运行时。能力（capability lane、pty/threads 通道、外网）是 host 级配置，
   * 由宿主的 spawn 统一给出；这里只传进程自己的覆盖项（profile 的 treeAliases）。
   */
  readonly spawn: (options?: ChildSpawnOptions) => Promise<RuntimeChild>;
  /** 进程身份：guest start 帧（pid/ppid/pgid/uid/gid 来自 guest /proc 与 HostCommandContext）。 */
  readonly frame: GuestCommandStartFrame;
  readonly transport: CapabilitySyncTransport;
  readonly dshTree?: string;
  readonly dshHome?: string;
  readonly profile?: string;
  readonly env?: Record<string, string | undefined>;
  readonly llm?: DshLlmOptions;
  readonly onLog?: (entry: DshLogEntry) => void;
  readonly launchUrlTimeoutMs?: number;
}

export interface DshProcessResult {
  /** 子运行时（生命周期/信号由 host-worker 管理）。 */
  readonly child: RuntimeChild;
  readonly launchUrl: ServerUrl;
  readonly authority: string;
  readonly port: number;
  /** 会话 cookie 由页面首跳的 303 + Set-Cookie 建立；launcher 这里恒为空。 */
  readonly cookie: string;
  readonly profileDir: string;
  readonly stdout: () => string;
  readonly stderr: () => string;
}

/**
 * 经 runtime-host 启动真 CLI 形态的 DSH。
 *
 * 顺序是硬性的：profile 引导（父侧 fs）→ spawn 子运行时 → start（真 CLI 入口 + guest
 * 身份）→ 从子进程 stdout 抓 launch URL。失败带 stdout/stderr 尾部。
 */
export async function launchDshProcess(options: DshProcessOptions): Promise<DshProcessResult> {
  const dshTree = options.dshTree ?? "/opt/dsh";
  const dshHome = options.dshHome ?? "/data/dshhome";
  const profile = options.profile ?? DSH_DEFAULT_PROFILE;
  const launchUrlTimeoutMs = options.launchUrlTimeoutMs ?? 110_000;
  const onLog = options.onLog;
  const emitLog = (stream: DshLogStream, level: DshLogLevel, text: string): void => {
    onLog?.({ stream, level, text });
  };

  /** 有界输出缓冲 + 半行转发：子进程 stdout/stderr 帧可能横跨多行或半行截断。 */
  const createPipe = (stream: "stdout" | "stderr") => {
    let buffer = "";
    let lineTail = "";
    const append = (text: string): void => {
      if (text === "") return;
      buffer += text;
      if (buffer.length > OUTPUT_LIMIT_CHARS) buffer = buffer.slice(-OUTPUT_LIMIT_CHARS);
      const lines = (lineTail + text).split("\n");
      lineTail = lines.pop() ?? "";
      const level: DshLogLevel = stream === "stderr" ? "error" : "log";
      for (const line of lines) {
        if (line !== "") emitLog(stream, level, line);
      }
    };
    return {
      write(chunk: string | Uint8Array): boolean {
        append(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        return true;
      },
      text: () => buffer,
    };
  };
  const stdoutPipe = createPipe("stdout");
  const stderrPipe = createPipe("stderr");
  let exitInfo: { code: number | null; signal: string | null } | undefined;
  const outputState = (): { stdout: string; stderr: string; exitCode: number | undefined } => ({
    stdout: stdoutPipe.text(),
    stderr: stderrPipe.text(),
    exitCode: exitInfo?.code ?? undefined,
  });
  const fail = (stage: string, cause: unknown): DshLaunchError =>
    cause instanceof DshLaunchError ? cause : new DshLaunchError(stage, cause, outputState());

  const env = bootstrapEnv({ dshHome, profile, llmApiKey: options.llm?.apiKey, env: options.env });
  const aliases = treeAliases(dshHome, profile, dshTree);
  const binJs = joinPosix(dshTree, "node_modules", DSH_SCOPE, "dsh", "lib", "bin.js");
  const officePatch = joinPosix(dshTree, "dshweb", "office.patch.yml");
  const statusPatch = joinPosix(dshTree, "dshweb", "status.patch.yml");
  const previewPatch = joinPosix(dshTree, "dshweb", "preview.patch.yml");
  const filesPatch = joinPosix(dshTree, "dshweb", "files.patch.yml");

  // 1) profile 引导：不再为引导起父侧 Node 运行时（已删除）——直接走异步 capability
  //    lane 做目录/软链/patch 写入；子进程拿到的是写好的 profile。
  let profileDir: string;
  let patchFiles: string[] = [];
  try {
    const profileFs = createProfileFs(options.transport);
    ({ profileDir } = await prepareProfile({
      fs: profileFs,
      dshTree,
      dshHome,
      profile,
      llm: options.llm,
      log: (text) => emitLog("worker", "log", text),
    }));
    // 我们自己的 overlay patch（office 关闭层，以及 @dshweb/status、@dshweb/preview、
    // @dshweb/files；均存在才加）。
    const ownPatches: ReadonlyArray<{ path: string; label: string }> = [
      { path: officePatch, label: "office disable patch" },
      { path: statusPatch, label: "status plugin" },
      { path: previewPatch, label: "preview plugin" },
      { path: filesPatch, label: "files plugin" },
    ];
    for (const { path, label } of ownPatches) {
      if (await profileFs.exists(path)) patchFiles.push(path);
      else
        emitLog(
          "worker",
          "warn",
          `[launcher] ${label} patch is missing: ${path} (rebuild the tree)`,
        );
    }
  } catch (error) {
    throw fail("profile bootstrap", error);
  }

  // 2) 启动子运行时：能力全部继承 host 级配置（与普通 guest `node` 命令同一套，见
  //    host-worker 的 nodeHost）；这里只叠加过程性差异 treeAliases（profile 的
  //    `node_modules/<scope>` 别名）。pty / threads 通道与外网都在 host 上。
  let child: RuntimeChild;
  try {
    child = await options.spawn({
      features: {
        treeAliases: aliases,
      },
    });
  } catch (error) {
    throw fail("spawn subruntime", error);
  }
  child.onStdout((chunk) => {
    stdoutPipe.write(chunk);
    // 必须归还输出信用（RuntimeHost 的 64 KiB 窗口）：不还的话 DSH 启动日志打满窗口后
    // process.stdout.write 的回调永远不触发，CLI 会在启动末尾静默卡住。
    child.grantCredit("stdout", chunk.byteLength);
  });
  child.onStderr((chunk) => {
    stderrPipe.write(chunk);
    child.grantCredit("stderr", chunk.byteLength);
  });
  void child.exited.then(
    (exit) => {
      exitInfo = exit;
    },
    () => {
      exitInfo = { code: null, signal: null };
    },
  );

  // 3) 真 CLI：`node bin.js web [--patch P] --host 127.0.0.1 --port 0 --no-open`。
  //    parseDshArgs 把首个非 flag 当 profile；`--patch` 是 launcher flag（repeatable）。
  const argv = [
    "/usr/bin/node",
    binJs,
    "web",
    ...patchFiles.flatMap((file) => ["--patch", file]),
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--no-open",
  ];
  try {
    await child.start({
      script: binJs,
      argv,
      cwd: dshTree,
      env,
      pid: options.frame.pid,
      ...(options.frame.ppid === undefined ? {} : { ppid: options.frame.ppid }),
      ...(options.frame.pgid === undefined ? {} : { pgid: options.frame.pgid }),
      uid: options.frame.uid,
      gid: options.frame.gid,
      isTTY: options.frame.isTTY,
      cols: options.frame.cols,
      rows: options.frame.rows,
    });
  } catch (error) {
    throw fail("start CLI child", error);
  }

  // 4) launch URL：CLI 自己打印 `dsh web: http://127.0.0.1:<port>/?token=…`。token 交给
  //    浏览器首跳：`/proxy/<port>/?token=…` 由 guest 真 server 回 303 + Set-Cookie，页面
  //    relay 的 cookie jar 记下后，后续请求就带上。
  const attempted = new Set<string>();
  const candidates: ServerUrl[] = [];
  let launchUrl: ServerUrl | undefined;
  const cookie = "";
  let lastFailure = "no launch URL printed yet (?token=…)";
  const exchangeDeadline = Date.now() + launchUrlTimeoutMs;
  while (launchUrl === undefined) {
    // 子进程退出/崩溃：立刻带尾部报错，不等满超时。
    if (exitInfo !== undefined) {
      throw fail(
        "wait for launch URL",
        new Error(
          `DSH child exited (code=${String(exitInfo.code)} signal=${String(exitInfo.signal)}) without a launch URL (${lastFailure})`,
        ),
      );
    }
    for (const candidate of captureServerUrls(stdoutPipe.text())) {
      if (!candidates.some((known) => known.url === candidate.url)) candidates.push(candidate);
    }
    for (let index = candidates.length - 1; index >= 0 && launchUrl === undefined; index -= 1) {
      const candidate = candidates[index] as ServerUrl;
      if (attempted.has(candidate.url)) continue;
      attempted.add(candidate.url);
      const candidateAuthority = candidate.origin.replace(/^[a-z]+:\/\//u, "");
      const candidatePort = Number(candidate.port);
      launchUrl = candidate;
      emitLog(
        "worker",
        "log",
        `[launcher] launch URL: authority=${candidateAuthority} · port ${String(candidatePort)} (token exchange handled by the browser's first hop)`,
      );
      break;
    }
    if (launchUrl !== undefined) break;
    if (Date.now() > exchangeDeadline) {
      throw fail(
        "token exchange",
        new Error(
          `no usable launch URL (candidates: ${String(candidates.length)}; last error: ${lastFailure})`,
        ),
      );
    }
    await sleep(100);
  }
  const authority = launchUrl.origin.replace(/^[a-z]+:\/\//u, "");
  const port = Number(launchUrl.port);
  emitLog(
    "worker",
    "log",
    `[launcher] DSH child started: pid=${String(child.pid)} authority=${authority} (token exchange handled by the browser's first hop)`,
  );
  return {
    child,
    launchUrl,
    authority,
    port,
    cookie,
    profileDir,
    stdout: () => stdoutPipe.text(),
    stderr: () => stderrPipe.text(),
  };
}

export { captureServerUrl, captureServerUrls };

/**
 * 预览 iframe 的 same-origin 路径：`/proxy/<port>/<pathname?search>`。
 *
 * 必须去掉 `token`：一次性启动凭证不能留在地址栏/历史里；cookie 由页面首跳的 303 建立，
 * token 留在 iframe URL 里会让 DSH 再走一次交换。`pathname` 一般是 `/`。
 */
export function previewPathFor(launchUrl: ServerUrl): string {
  const target = new URL(launchUrl.url);
  const params = new URLSearchParams(target.search);
  params.delete("token");
  const search = params.toString();
  return `/proxy/${String(launchUrl.port)}${target.pathname}${search === "" ? "" : `?${search}`}`;
}
