/**
 * DoH（DNS over HTTPS）JSON 解析器：给没有 DNS 的 wisp 传输补一个真解析面（`nslookup` 与
 * `getent hosts` 看到真实 A 记录，坏域名在解析阶段就失败）。只返回 IPv4（guest NetStack 只答
 * A/IN）；TTL 正缓存 + 负缓存 + in-flight 去重；超时/非 2xx/NXDOMAIN 映射成带 code 的可读错误，
 * 绝不静默成功。endpoint 必须可配置（不同网络能到的 DoH 提供商不同）。不做 DNSSEC/CNAME/ECS。
 */

export interface DohResolverOptions {
  /** DoH JSON endpoint，例如 `https://dns.alidns.com/resolve`。 */
  readonly endpoint: string;
  /** 测试可注入；默认用全局 fetch。 */
  readonly fetch?: typeof fetch;
  /** 单次查询超时（默认 4 s；DoH 冷启动可能 1–2 s）。 */
  readonly timeoutMs?: number;
  /** 正缓存上限（默认 60 s；guest NetStack 的 TTL 固定 60 s）。 */
  readonly maxTtlMs?: number;
  /** 负缓存（NXDOMAIN/无答案）时长，默认 5 s，避免坏域名打爆 DoH。 */
  readonly negativeTtlMs?: number;
  /** 缓存条目上限，默认 512（防无限增长）。 */
  readonly maxEntries?: number;
  /** 时钟注入（测试用）。 */
  readonly now?: () => number;
}

export interface DohResolver {
  readonly endpoint: string;
  /** 只返回 IPv4；IP 字面量原样返回、不查 DoH。 */
  resolve(host: string): Promise<string[]>;
  /** 清空缓存（测试/配置切换用）。 */
  clear(): void;
}

interface CacheEntry {
  readonly addresses: string[];
  readonly expiresAt: number;
  readonly negative: boolean;
}

const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/u;
const DEFAULT_TIMEOUT_MS = 4_000;
const DEFAULT_MAX_TTL_MS = 60_000;
const DEFAULT_NEGATIVE_TTL_MS = 5_000;
const DEFAULT_MAX_ENTRIES = 512;

const ipv4Of = (value: unknown): string | null => {
  if (typeof value !== "string" || !IPV4_RE.test(value)) return null;
  const parts = value.split(".").map(Number);
  return parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? value : null;
};

const dnsError = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });

interface DohAnswer {
  readonly type?: unknown;
  readonly TTL?: unknown;
  readonly data?: unknown;
}

const answersOf = (payload: unknown): { status: number; addrs: string[]; ttl: number } => {
  if (payload === null || typeof payload !== "object") {
    throw dnsError("EAI_AGAIN", "DoH response is not a JSON object");
  }
  const record = payload as { Status?: unknown; Answer?: unknown };
  const status = typeof record.Status === "number" ? record.Status : 0;
  const answers = Array.isArray(record.Answer) ? (record.Answer as DohAnswer[]) : [];
  const addrs: string[] = [];
  let ttl = Number.POSITIVE_INFINITY;
  for (const answer of answers) {
    const type = typeof answer.type === "number" ? answer.type : Number(answer.type);
    if (type !== 1) continue;
    const address = ipv4Of(answer.data);
    if (address === null) continue;
    if (!addrs.includes(address)) addrs.push(address);
    const answerTtl = typeof answer.TTL === "number" ? answer.TTL : Number(answer.TTL);
    if (Number.isFinite(answerTtl) && answerTtl >= 0) ttl = Math.min(ttl, answerTtl * 1000);
  }
  return { status, addrs, ttl };
};

/**
 * 创建 DoH 解析器。
 */
export function createDohResolver(options: DohResolverOptions): DohResolver {
  const endpoint = options.endpoint;
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxTtlMs = options.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
  const negativeTtlMs = options.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const now = options.now ?? (() => Date.now());
  const cache = new Map<string, CacheEntry>();
  const pending = new Map<string, Promise<string[]>>();

  const trimCache = (): void => {
    if (cache.size <= maxEntries) return;
    // Map 保持插入顺序：优先删最老的条目（不追求 LRU 精确性）。
    for (const key of cache.keys()) {
      cache.delete(key);
      if (cache.size <= maxEntries) break;
    }
  };

  const query = async (host: string): Promise<{ addrs: string[]; ttl: number }> => {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw dnsError("EAI_AGAIN", `DoH endpoint is not a valid URL: ${endpoint}`);
    }
    url.searchParams.set("name", host);
    url.searchParams.set("type", "A");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await doFetch(url.toString(), {
        method: "GET",
        headers: { accept: "application/dns-json" },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw dnsError("EAI_AGAIN", `DoH HTTP ${String(response.status)}`);
      }
      const parsed = answersOf(await response.json());
      if (parsed.status === 3) throw dnsError("ENOTFOUND", `DoH NXDOMAIN: ${host}`);
      if (parsed.status !== 0) throw dnsError("EAI_AGAIN", `DoH Status=${String(parsed.status)}`);
      return { addrs: parsed.addrs, ttl: parsed.ttl };
    } catch (error) {
      if (error instanceof Error && "code" in error) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw dnsError("EAI_AGAIN", `DoH timeout after ${String(timeoutMs)} ms: ${host}`);
      }
      throw dnsError(
        "EAI_AGAIN",
        `DoH request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    endpoint,
    async resolve(host: string): Promise<string[]> {
      const name = host.trim().toLowerCase().replace(/\.$/u, "");
      if (name === "") throw dnsError("EINVAL", "DoH resolve requires a non-empty hostname");
      const literal = ipv4Of(name);
      if (literal !== null) return [literal];
      const cached = cache.get(name);
      if (cached !== undefined && cached.expiresAt > now()) {
        if (cached.negative) throw dnsError("ENOTFOUND", `DoH negative cache hit: ${name}`);
        return [...cached.addresses];
      }
      const existing = pending.get(name);
      if (existing !== undefined) return existing;
      const task = (async () => {
        try {
          const result = await query(name);
          if (result.addrs.length === 0) {
            cache.set(name, { addresses: [], expiresAt: now() + negativeTtlMs, negative: true });
            throw dnsError("ENOTFOUND", `DoH returned no A record: ${name}`);
          }
          cache.set(name, {
            addresses: result.addrs,
            expiresAt: now() + Math.max(1_000, Math.min(maxTtlMs, result.ttl)),
            negative: false,
          });
          trimCache();
          return [...result.addrs];
        } catch (error) {
          if (error instanceof Error && (error as { code?: string }).code === "ENOTFOUND") {
            cache.set(name, { addresses: [], expiresAt: now() + negativeTtlMs, negative: true });
            trimCache();
          }
          throw error;
        } finally {
          pending.delete(name);
        }
      })();
      pending.set(name, task);
      return task;
    },
    clear(): void {
      cache.clear();
      pending.clear();
    },
  };
}
