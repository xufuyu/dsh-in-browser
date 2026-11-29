/**
 * 通用启动原语：启动 Node 进程、从输出抓服务地址、维护会话 cookie；本文件不含具体应用名词。
 * 只做"输出 → 地址/会话"的纯解析与状态，"拉起进程"和"启动后做什么"都是调用方的事。
 */

/** 子进程退出状态（`code` 为 null 表示被信号终止）。 */
export interface ProcessExit {
  readonly code: number | null;
  readonly signal: string | null;
}

/** 输出流的来源。stdout 通常带启动地址，stderr 通常带失败原因。 */
export type OutputStream = "stdout" | "stderr";

/**
 * 一个已经拉起来的 Node 进程的抽象。
 *
 * 只描述"抓输出 + 等退出 + 杀"这三件通用的事；具体怎么拉起来由宿主决定。
 * `stdout()`/`stderr()` 返回**已经解码的文本尾部**（有上限，见
 * `createLaunchedProcess`），用于失败时把真实输出展示给用户。
 */
export interface LaunchedProcess {
  /** 调用方给的标签（日志/诊断用），不是 pid。 */
  readonly id: string;
  /** 宿主分配的进程号；浏览器 Worker 里没有真实 PID 时由宿主给一个稳定编号。 */
  readonly pid: number;
  /** 目前捕获到的 stdout 文本（保留尾部）。 */
  stdout(): string;
  /** 目前捕获到的 stderr 文本（保留尾部）。 */
  stderr(): string;
  /** 进程退出（被信号终止时 `code === null`）。 */
  waitExit(): Promise<ProcessExit>;
  /** 礼貌终止；默认 SIGTERM（与 `RuntimeChild.kill` 一致）。 */
  kill(signal?: string): void;
  /** 逐行订阅 stdout/stderr；返回取消函数。空行不回调。 */
  onLine(callback: (line: string, stream: OutputStream) => void): () => void;
}

/**
 * `LaunchedProcess` 的宿主侧最小输入面：runtime-host 的 `RuntimeChild` 与
 * 宿主 `child_process` 都能结构化满足它。
 */
export interface LaunchedProcessSource {
  readonly pid: number;
  onStdout(listener: (chunk: Uint8Array) => void): () => void;
  onStderr(listener: (chunk: Uint8Array) => void): () => void;
  readonly exited: Promise<ProcessExit>;
  kill(signal?: string): void;
}

export interface CreateLaunchedProcessOptions {
  readonly id: string;
  /** 每条流保留的输出上限（字符）。默认 1 MiB：够诊断启动失败，内存有界。 */
  readonly outputLimitChars?: number;
}

/** stdout/stderr 各自的默认保留窗口：启动日志的尾部足够诊断，内存有界。 */
export const DEFAULT_OUTPUT_LIMIT_CHARS = 1_048_576;

/**
 * 把宿主的进程句柄适配成 `LaunchedProcess`：解码输出、切行、等退出、转发 kill。
 *
 * 为什么在这里做而不是在宿主侧：切行/保留尾部/退出是三个调用方**共同**要的
 * 行为（尤其"失败时给 stdout/stderr 尾部"），放一份就不会各写一版。
 */
export function createLaunchedProcess(
  source: LaunchedProcessSource,
  options: CreateLaunchedProcessOptions,
): LaunchedProcess {
  const limit = options.outputLimitChars ?? DEFAULT_OUTPUT_LIMIT_CHARS;
  const decoder = new TextDecoder();
  const buffers: Record<OutputStream, string> = { stdout: "", stderr: "" };
  // 每个流各自攒半行：一个 chunk 可能横跨多行，也可能在半行处截断。
  const tails: Record<OutputStream, string> = { stdout: "", stderr: "" };
  const lineListeners = new Set<(line: string, stream: OutputStream) => void>();

  const emitLine = (stream: OutputStream, line: string): void => {
    // 拷贝一份再遍历：回调里取消订阅不应该漏掉本轮已经排队的监听者。
    for (const listener of [...lineListeners]) listener(line, stream);
  };

  const consume = (stream: OutputStream, text: string): void => {
    if (text === "") return;
    buffers[stream] += text;
    if (buffers[stream].length > limit) buffers[stream] = buffers[stream].slice(-limit);
    const lines = (tails[stream] + text).split("\n");
    tails[stream] = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line !== "") emitLine(stream, line);
    }
  };

  const flushLines = (): void => {
    for (const stream of ["stdout", "stderr"] as const) {
      const tail = tails[stream];
      tails[stream] = "";
      if (tail !== "") emitLine(stream, tail);
    }
  };

  source.onStdout((chunk) => consume("stdout", decoder.decode(chunk)));
  source.onStderr((chunk) => consume("stderr", decoder.decode(chunk)));

  // 退出后再补一次半行：最后一行没有 `\n` 时（失败信息常见）不能丢。
  const exitPromise: Promise<ProcessExit> = source.exited.then((exit) => {
    flushLines();
    return exit;
  });

  return {
    id: options.id,
    pid: source.pid,
    stdout: () => buffers.stdout,
    stderr: () => buffers.stderr,
    waitExit: () => exitPromise,
    kill: (signal = "SIGTERM") => source.kill(signal),
    onLine: (callback) => {
      lineListeners.add(callback);
      return () => {
        lineListeners.delete(callback);
      };
    },
  };
}

/** 从启动输出里抓到的服务地址。 */
export interface ServerUrl {
  /** 完整 URL（规范化后，保留原始 query）。 */
  readonly url: string;
  /** `scheme://host:port`，给页面/relay 当 authority 基准。 */
  readonly origin: string;
  /** 明确端口（URL 没写端口时按 scheme 取 80/443）。 */
  readonly port: number;
  /** URL 里 `token` 查询参数（已按 URL 语义解码，不透明字符串）。 */
  readonly token: string;
}

export interface ServerUrlCaptureOptions {
  /** 累计缓冲的尾部上限（字符）。默认 1 MiB。 */
  readonly maxChars?: number;
}

/** 增量捕获器：把任意切分的输出块喂进来，命中一次后固定返回同一个结果。 */
export interface ServerUrlCapture {
  push(chunk: string | Uint8Array): ServerUrl | undefined;
  /** 当前已命中的结果（未命中为 undefined）。 */
  readonly url: ServerUrl | undefined;
  /** 当前累计的（已剥 ANSI、保留尾部的）文本，供诊断。 */
  readonly text: string;
  reset(): void;
}

/** 累计缓冲上限：启动 URL 出现在开头附近，尾部足够；再长说明这个进程在刷屏。 */
const DEFAULT_CAPTURE_CHARS = 1_048_576;

const textDecoder = new TextDecoder();

/** ANSI 转义序列（彩色日志/TTY 进度条）：不剥掉会把 URL 切成两段。 */
const ANSI_OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const ANSI_CSI = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/gu;
const ANSI_OTHER = /\u001b[()#][0-9A-Za-z]/gu;

/** 剥掉 ANSI 并把 CRLF/裸 CR 归一成换行（`\r` 进度覆盖不能吞掉后面的行）。 */
function normalizeOutput(text: string): string {
  return text
    .replaceAll(ANSI_OSC, "")
    .replaceAll(ANSI_CSI, "")
    .replaceAll(ANSI_OTHER, "")
    .replace(/\r\n?/gu, "\n");
}

/**
 * 候选 URL：只认本机（127.0.0.1 / localhost / [::1]）+ 根路径。
 *
 * 为什么不认别的 host：这个地址会被页面拿去当 iframe 入口/relay 目标，
 * 从日志里捡到外部地址等于让别人的输出决定我们的连接目标。
 */
const SERVER_URL_CANDIDATE =
  /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?\/[^\s"'<>`\u0000-\u001f]*/giu;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** `token` 值必须是可打印、无分隔/引号/尖括号的不透明串；空值或 HTML 片段一律不认。 */
const OPAQUE_TOKEN = /^[\x21-\x7e]+$/u;
const TOKEN_FORBIDDEN = /[\s"'<>\\`]/u;

/** 解析一个候选 URL；不是"本机根路径 + 合法 token"就返回 undefined。 */
function parseCandidate(raw: string): ServerUrl | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
  // 只认根路径：启动地址就是"打开首页"的那条 URL，别的路径不是入口。
  if (parsed.pathname !== "/") return undefined;
  const token = parsed.searchParams.get("token");
  if (token === null || token === "") return undefined;
  if (!OPAQUE_TOKEN.test(token) || TOKEN_FORBIDDEN.test(token)) return undefined;
  const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  return { url: parsed.href, origin: parsed.origin, port, token };
}

/** 从一段文本里抓**所有**合法的本机启动 URL（按出现顺序）。 */
function findServerUrls(text: string): ServerUrl[] {
  const normalized = normalizeOutput(text);
  const results: ServerUrl[] = [];
  SERVER_URL_CANDIDATE.lastIndex = 0;
  for (const match of normalized.matchAll(SERVER_URL_CANDIDATE)) {
    const candidate = match[0].replace(/[)\]}>,;:!?]+$/u, "");
    const parsed = parseCandidate(candidate);
    if (parsed !== undefined) results.push(parsed);
  }
  return results;
}

/** 从一段文本里抓**第一个**合法的本机启动 URL（没有就返回 undefined）。 */
function findServerUrl(text: string): ServerUrl | undefined {
  return findServerUrls(text)[0];
}

/**
 * 增量捕获启动 URL：喂 chunk，命中后返回 `{url, origin, port, token}`。
 *
 * 调用方拿它接 stdout：`capture.push(chunk)`；或直接对已有文本用
 * `captureServerUrl(text)`。命中一次后停止扫描（启动地址只会有一个）。
 */
export function createServerUrlCapture(options: ServerUrlCaptureOptions = {}): ServerUrlCapture {
  const maxChars = options.maxChars ?? DEFAULT_CAPTURE_CHARS;
  let buffer = "";
  let found: ServerUrl | undefined;
  return {
    push(chunk: string | Uint8Array): ServerUrl | undefined {
      if (found !== undefined) return found;
      buffer += typeof chunk === "string" ? chunk : textDecoder.decode(chunk);
      if (buffer.length > maxChars) buffer = buffer.slice(-maxChars);
      found = findServerUrl(buffer);
      return found;
    },
    get url(): ServerUrl | undefined {
      return found;
    },
    get text(): string {
      return buffer;
    },
    reset(): void {
      buffer = "";
      found = undefined;
    },
  };
}

/**
 * 一次性解析启动 URL。
 *
 * 接受整段文本、字节，或任何有 `stdout()` 的进程句柄（`LaunchedProcess`），
 * 也接受增量捕获器（返回它已命中的结果）。
 */
export function captureServerUrl(
  source: string | Uint8Array | ServerUrlCapture | { stdout(): string },
): ServerUrl | undefined {
  if (typeof source === "string") return findServerUrl(source);
  if (source instanceof Uint8Array) return findServerUrl(textDecoder.decode(source));
  if (typeof (source as { stdout?: unknown }).stdout === "function") {
    return findServerUrl((source as { stdout(): string }).stdout());
  }
  const capture = source as ServerUrlCapture;
  return typeof capture.push === "function" ? capture.url : undefined;
}

/**
 * 一次性解析启动输出里的所有服务地址（按出现顺序）。
 *
 * 进程可能打印多次启动地址（插件/根重建会换 launch token），调用方应取最后一个，
 * 只取第一个会拿到过期 token；重试/回退需要完整候选列表。
 */
export function captureServerUrls(
  source: string | Uint8Array | ServerUrlCapture | { stdout(): string },
): ServerUrl[] {
  if (typeof source === "string") return findServerUrls(source);
  if (source instanceof Uint8Array) return findServerUrls(textDecoder.decode(source));
  if (typeof (source as { stdout?: unknown }).stdout === "function") {
    return findServerUrls((source as { stdout(): string }).stdout());
  }
  const capture = source as ServerUrlCapture;
  return typeof capture.push === "function" && capture.url !== undefined ? [capture.url] : [];
}

/** 一条已经解析出来的 cookie（回放时只需要 name/value，其余是匹配/诊断信息）。 */
export interface CookieRecord {
  readonly name: string;
  readonly value: string;
  /** cookie 的域：host-only cookie 是精确 host；带 Domain 属性的是后缀匹配。 */
  readonly domain: string;
  /** 没有 Domain 属性（只能回放给设置它的那个 host）。 */
  readonly hostOnly: boolean;
  readonly path: string;
  /** 过期时间（epoch ms）；undefined 表示会话 cookie（不落盘、关进程即失）。 */
  readonly expiresAt: number | undefined;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: string | undefined;
}

export interface CookieJarOptions {
  /** 当前时间来源（测试可注入）。默认 `Date.now`。 */
  readonly now?: () => number;
}

export interface CookieRequestOptions {
  /** 请求路径，用于 Path 匹配；默认 "/"。 */
  readonly path?: string;
  /** 请求是否走 TLS（Secure cookie 只在 https 上回放）。默认 false。 */
  readonly secure?: boolean;
  /** 覆盖当前时间（epoch ms）。 */
  readonly now?: number;
}

interface ParsedAuthority {
  readonly host: string;
  readonly secure: boolean;
}

/** 解析 authority（`127.0.0.1:3080` / `http://127.0.0.1:3080`），只留 host 与是否 TLS。 */
function parseAuthority(authority: string): ParsedAuthority {
  const value = authority.trim();
  if (value === "") throw new TypeError("CookieJar: authority must not be empty");
  if (value.includes("://")) {
    const url = new URL(value);
    return { host: url.hostname.toLowerCase(), secure: url.protocol === "https:" };
  }
  // 去掉路径/查询；`[::1]:3080` 的端口在最后一个 `:` 之后，IPv6 字面量本身不拆。
  const target = value.split(/[/?#]/u, 1)[0] ?? value;
  if (target.startsWith("[")) {
    const end = target.indexOf("]");
    return { host: (end < 0 ? target : target.slice(0, end + 1)).toLowerCase(), secure: false };
  }
  const colon = target.lastIndexOf(":");
  const hasPort = colon > 0 && target.indexOf(":") === colon;
  return {
    host: (hasPort ? target.slice(0, colon) : target).toLowerCase().replace(/\.$/u, ""),
    secure: false,
  };
}

/** RFC 6265 的域匹配：host 等于域，或是域的子域。 */
function domainMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** RFC 6265 的路径匹配。 */
function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath.charAt(cookiePath.length) === "/";
}

/** RFC 6265 §5.1.4 的默认路径：请求路径去掉最后一段。 */
function defaultCookiePath(requestPath: string): string {
  if (!requestPath.startsWith("/")) return "/";
  const last = requestPath.lastIndexOf("/");
  return last <= 0 ? "/" : requestPath.slice(0, last);
}

interface StoredCookie extends CookieRecord {
  readonly sequence: number;
}

const COOKIE_KEY_SEPARATOR = "\u0000";

const cookieKey = (hostOnly: boolean, domain: string, path: string, name: string): string =>
  `${hostOnly ? "host" : "domain"}${COOKIE_KEY_SEPARATOR}${domain}${COOKIE_KEY_SEPARATOR}${path}${COOKIE_KEY_SEPARATOR}${name}`;

/**
 * 最小但语义正确的 cookie jar：按 authority 存 `Set-Cookie`、按请求回放 `Cookie`。
 *
 * 只做 HTTP cookie 的通用规则（域/路径/过期/Secure），不知道任何登录态或用例；
 * 具体应用把服务端给的 `Set-Cookie` 原样喂进来、把 `cookieHeader()` 原样带出去。
 */
export class CookieJar {
  readonly #cookies = new Map<string, StoredCookie>();
  readonly #now: () => number;
  #sequence = 0;

  constructor(options: CookieJarOptions = {}) {
    this.#now = options.now ?? Date.now;
  }

  /**
   * 存一条 `Set-Cookie`（原样，含属性）。
   *
   * - `Max-Age<=0` 或已过期的 `Expires` 视为删除同名 cookie；
   * - `Domain` 与响应 host 不匹配（含公共后缀这类无法判断的情况）时丢弃这条 cookie；
   * - 同样的 (host-only, domain, path, name) 覆盖既有值（RFC 6265 §5.3）。
   *
   * 被丢弃/删除时返回 undefined。
   */
  store(authority: string, setCookie: string, requestPath = "/"): CookieRecord | undefined {
    const { host } = parseAuthority(authority);
    const segments = setCookie.split(";");
    const pair = segments[0] ?? "";
    const equals = pair.indexOf("=");
    if (equals <= 0) return undefined;
    const name = pair.slice(0, equals).trim();
    const value = pair.slice(equals + 1).trim();
    if (name === "" || /[\s"'<>]/u.test(name)) return undefined;

    let domain = host;
    let hostOnly = true;
    let path = defaultCookiePath(requestPath.startsWith("/") ? requestPath : "/");
    let expiresAt: number | undefined;
    let secure = false;
    let httpOnly = false;
    let sameSite: string | undefined;

    for (const segment of segments.slice(1)) {
      const at = segment.indexOf("=");
      const key = (at < 0 ? segment : segment.slice(0, at)).trim().toLowerCase();
      const raw = at < 0 ? "" : segment.slice(at + 1).trim();
      if (key === "") continue;
      if (key === "domain") {
        const candidate = raw.replace(/^\./u, "").toLowerCase();
        if (candidate === "" || !domainMatches(host, candidate)) return undefined;
        domain = candidate;
        hostOnly = false;
      } else if (key === "path") {
        if (raw.startsWith("/")) path = raw;
      } else if (key === "max-age") {
        const seconds = Number(raw);
        if (Number.isFinite(seconds)) expiresAt = this.#now() + Math.trunc(seconds) * 1000;
      } else if (key === "expires") {
        const parsed = Date.parse(raw);
        // Max-Age 优先于 Expires（RFC 6265 §5.2.2）：已经有 Max-Age 就不覆盖。
        if (!Number.isNaN(parsed) && expiresAt === undefined) expiresAt = parsed;
      } else if (key === "secure") {
        secure = true;
      } else if (key === "httponly") {
        httpOnly = true;
      } else if (key === "samesite") {
        sameSite = raw;
      }
    }

    const key = cookieKey(hostOnly, domain, path, name);
    if (expiresAt !== undefined && expiresAt <= this.#now()) {
      this.#cookies.delete(key);
      return undefined;
    }
    const record: StoredCookie = {
      name,
      value,
      domain,
      hostOnly,
      path,
      expiresAt,
      secure,
      httpOnly,
      sameSite,
      sequence: (this.#sequence += 1),
    };
    this.#cookies.set(key, record);
    return record;
  }

  /** 回放给这个 authority 的候选 cookie（未过期、域/路径/Secure 匹配，长路径优先）。 */
  cookies(authority: string, options: CookieRequestOptions = {}): CookieRecord[] {
    const { host, secure: authoritySecure } = parseAuthority(authority);
    const requestPath = options.path ?? "/";
    const secure = options.secure ?? authoritySecure;
    const now = options.now ?? this.#now();
    const matched: StoredCookie[] = [];
    for (const [key, cookie] of this.#cookies) {
      if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) {
        this.#cookies.delete(key);
        continue;
      }
      if (cookie.secure && !secure) continue;
      if (cookie.hostOnly ? host !== cookie.domain : !domainMatches(host, cookie.domain)) continue;
      if (!pathMatches(requestPath, cookie.path)) continue;
      matched.push(cookie);
    }
    // RFC 6265 §5.4：路径长的先发；同长度按创建顺序。
    matched.sort(
      (left, right) => right.path.length - left.path.length || left.sequence - right.sequence,
    );
    return matched.map(({ sequence: _sequence, ...cookie }) => cookie);
  }

  /** 回放用的 `Cookie` 头；没有可回放的 cookie 时 undefined（不要发空头）。 */
  cookieHeader(authority: string, options: CookieRequestOptions = {}): string | undefined {
    const pairs = this.cookies(authority, options).map(
      (cookie) => `${cookie.name}=${cookie.value}`,
    );
    return pairs.length === 0 ? undefined : pairs.join("; ");
  }

  /** 清空（换应用/换会话时用；会话 cookie 本来就只活在内存里）。 */
  clear(): void {
    this.#cookies.clear();
  }

  /** 当前保存的 cookie 数（含未过期与过期未清理的）。 */
  get size(): number {
    return this.#cookies.size;
  }
}
