/**
 * 地址解析：本机地址（localhost / 127.0.0.1 / [::1] / 0.0.0.0 / *.localhost）必须带显式
 * 端口，映射成同源 `/proxy/<port><path>`（内部实现，不出现在 UI 文案里）；外部 http(s)
 * 直接作为 iframe src，站点用 X-Frame-Options/CSP 拒绝时只能失败，不伪造成功。
 * 纯函数：不读 DOM，单测可以直接跑。
 */

export interface PreviewTarget {
  /** 本机地址走 `/proxy`，外部地址直连。 */
  readonly kind: "local" | "external";
  /** 地址栏显示给用户的规范 URL。 */
  readonly url: string;
  /** 真正交给 iframe 的 src。 */
  readonly src: string;
  /** 本机目标才有。 */
  readonly port?: number;
}

export type PreviewResolveResult =
  | { readonly ok: true; readonly target: PreviewTarget }
  | { readonly ok: false; readonly reason: string };

const MAX_URL_LENGTH = 16 * 1024;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0", "::1"]);

function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return LOCAL_HOSTS.has(host) || host.endsWith(".localhost");
}

function looksLikeLocalAddress(value: string): boolean {
  return /^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::|\/|$)/iu.test(value);
}

/** 裸端口（`8080` / `8080/api`）也接受，等价于 `http://localhost:8080/...`。 */
function expandBarePort(value: string): string | undefined {
  const match = /^(\d{1,5})([/?#].*)?$/u.exec(value);
  if (match === null) return undefined;
  return `http://localhost:${match[1]}${match[2] ?? "/"}`;
}

export function resolvePreviewAddress(
  input: string,
  applicationOrigin: string,
): PreviewResolveResult {
  const trimmed = input.trim();
  if (trimmed === "") return { ok: false, reason: "请输入地址。" };
  if (trimmed.length > MAX_URL_LENGTH) return { ok: false, reason: "这个地址无效或过长。" };

  const withPort = expandBarePort(trimmed);
  const candidate =
    withPort ??
    (looksLikeLocalAddress(trimmed) && !/^[a-z][a-z\d+.-]*:\/\//iu.test(trimmed)
      ? `http://${trimmed}`
      : undefined) ??
    (/^[a-z][a-z\d+.-]*:/iu.test(trimmed) && !/^[a-z][a-z\d+.-]*:\d+(?:[/?#]|$)/iu.test(trimmed)
      ? trimmed
      : `https://${trimmed}`);

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, reason: "这个地址无效。" };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "地址不能包含用户名或密码。" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "只支持 HTTP 和 HTTPS 地址。" };
  }
  try {
    if (url.origin === new URL(applicationOrigin).origin) {
      return { ok: false, reason: "不能在预览里打开 DSH 应用自身。" };
    }
  } catch {
    // origin 不可用时不做同源判断；iframe 仍受浏览器自身限制。
  }

  const local = isLocalHostname(url.hostname);
  if (!local) {
    return { ok: true, target: { kind: "external", url: url.href, src: url.href } };
  }

  if (url.protocol !== "http:") {
    return { ok: false, reason: "本机地址只支持 http://（预览通道是明文端口转发）。" };
  }
  if (url.port === "") {
    return { ok: false, reason: "本机地址需要显式端口，例如 http://localhost:3000/。" };
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: `端口无效：${url.port}` };
  }
  const path = `${url.pathname}${url.search}${url.hash}`;
  return {
    ok: true,
    target: {
      kind: "local",
      url: `http://${url.hostname}:${String(port)}${path}`,
      src: `/proxy/${String(port)}${path}`,
      port,
    },
  };
}

/**
 * 把 iframe 里读到的 `/proxy/<port>/...` 还原成用户输入的 `http://host:port/...`。
 * 地址栏永远不显示 `/proxy`（那是内部实现）。
 */
export function displayUrlForLocal(
  target: PreviewTarget,
  pathname: string,
  search: string,
  hash: string,
): string {
  const prefix = `/proxy/${String(target.port ?? "")}`;
  const rest = pathname.startsWith(prefix) ? pathname.slice(prefix.length) || "/" : pathname;
  try {
    // 拼接而不是给 URL 赋 pathname：location.pathname 已经是百分号编码的，
    // 再走 setter 会把 `%20` 二次编码成 `%2520`。
    return `${new URL(target.url).origin}${rest}${search}${hash}`;
  } catch {
    return target.url;
  }
}

/** 从 `sidebarRight.openTab(..., { params: { url } })` 里读初始地址。 */
export function initialUrlFromParams(params: unknown): string | undefined {
  if (params === null || typeof params !== "object") return undefined;
  const url = (params as { url?: unknown }).url;
  return typeof url === "string" && url.trim() !== "" ? url : undefined;
}
