/**
 * 按 Node 语义补 `Headers` / `Request` / `Response` 三个 Web 全局。
 * 浏览器原生实现按 Fetch 规范过滤 **forbidden header**（请求侧 `Host`、响应侧 `Set-Cookie`），
 * Node/undici 不丢；DSH 的 `authorizeIndex` 用 `request.headers.get("host")` 推 authority，
 * 丢了就恒 401，303 的会话 cookie 也会消失。`instanceof` 必须双向成立；`fetch` 不包不改。
 */

export interface NodeWebGlobals {
  readonly Headers: typeof globalThis.Headers;
  readonly Request: typeof globalThis.Request;
  readonly Response: typeof globalThis.Response;
}

/**
 * 不需要依赖 lib.dom 的构造签名（本包与 app 的 tsconfig 对 DOM 类型的版本不完全一致；
 * 这里只要运行时行为，用结构化类型表达就够）。
 */
interface RequestLike {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  clone(): RequestLike;
}
interface ResponseLike {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly ok: boolean;
}
type RequestCtor = new (input: never, init?: never) => RequestLike;
type ResponseCtor = new (body?: never, init?: never) => ResponseLike;

/**
 * 用浏览器原生 `Headers`/`Request`/`Response` 做底座，构造 Node 语义的版本。
 *
 * 只在**浏览器 Worker**里安装（`installGlobals`）；宿主 Node 探针的原生全局本来就
 * 是 undici 实现，不需要也不应该重复包装。
 */
export function createNodeWebGlobals(native: {
  readonly Headers: typeof globalThis.Headers;
  readonly Request: typeof globalThis.Request;
  readonly Response: typeof globalThis.Response;
}): NodeWebGlobals {
  const NativeHeaders = native.Headers;
  const NativeRequest = native.Request as unknown as RequestCtor;
  const NativeResponse = native.Response as unknown as ResponseCtor;

  /**
   * 大小写不敏感、保留全部名字（含 Host / Set-Cookie）的头表。
   *
   * 只实现服务端路由真正用到的方法；构造入参接受 Headers 形对象、可迭代的
   * `[name, value]` 对、普通对象（与 `HeadersInit` 一致）。
   */
  class NodeHeaders {
    readonly #values = new Map<string, string[]>();

    constructor(init?: unknown) {
      if (init === undefined || init === null) return;
      const source = init as Record<string, unknown>;
      // 已是 Headers 形状（原生或本类）：用 forEach 逐条抄。
      if (typeof source.forEach === "function" && typeof source.get === "function") {
        (source as { forEach(callback: (value: string, name: string) => void): void }).forEach(
          (value, name) => {
            this.append(name, value);
          },
        );
        return;
      }
      // 可迭代的 [name, value] 对（数组/Map/entries()）。
      if (typeof (init as Iterable<readonly [string, string]>)[Symbol.iterator] === "function") {
        for (const pair of init as Iterable<readonly [string, string]>) {
          if (pair === null || pair === undefined) continue;
          const [name, value] = pair as readonly [string, string];
          this.append(String(name), String(value));
        }
        return;
      }
      // 普通对象。
      for (const [name, value] of Object.entries(source)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) this.append(name, String(item));
        } else {
          this.append(name, String(value));
        }
      }
    }

    append(name: string, value: string): void {
      const key = String(name).toLowerCase();
      const list = this.#values.get(key);
      if (list === undefined) this.#values.set(key, [String(value)]);
      else list.push(String(value));
    }

    set(name: string, value: string): void {
      this.#values.set(String(name).toLowerCase(), [String(value)]);
    }

    get(name: string): string | null {
      const key = String(name).toLowerCase();
      const list = this.#values.get(key);
      if (list === undefined) return null;
      // Node 的 Headers.get 对普通头是逗号拼接；set-cookie 只回第一个（getSetCookie 才有全部）。
      if (list.length === 1 || key === "set-cookie") return list[0] ?? null;
      return list.join(", ");
    }

    getAll(name: string): string[] {
      return [...(this.#values.get(String(name).toLowerCase()) ?? [])];
    }

    has(name: string): boolean {
      return this.#values.has(String(name).toLowerCase());
    }

    delete(name: string): void {
      this.#values.delete(String(name).toLowerCase());
    }

    getSetCookie(): string[] {
      return [...(this.#values.get("set-cookie") ?? [])];
    }

    forEach(
      callback: (value: string, name: string, headers: NodeHeaders) => void,
      thisArg?: unknown,
    ): void {
      for (const [name, value] of this.entries()) {
        callback.call(thisArg, value, name, this);
      }
    }

    *entries(): IterableIterator<[string, string]> {
      for (const [name, list] of this.#values) {
        if (name === "set-cookie") {
          for (const value of list) yield [name, value];
        } else {
          yield [name, list.join(", ")];
        }
      }
    }

    *keys(): IterableIterator<string> {
      for (const [name] of this.entries()) yield name;
    }

    *values(): IterableIterator<string> {
      for (const [, value] of this.entries()) yield value;
    }

    [Symbol.iterator](): IterableIterator<[string, string]> {
      return this.entries();
    }

    get [Symbol.toStringTag](): string {
      return "Headers";
    }

    /** 原生 Headers 与垫片实例都算 `instanceof Headers`。 */
    static [Symbol.hasInstance](value: unknown): boolean {
      if (value === null || typeof value !== "object") return false;
      try {
        if (#values in value) return true;
      } catch {
        // 极端情况下 `in` 也会抛（Proxy）；当作不是本类实例。
      }
      return value instanceof NativeHeaders;
    }
  }

  // Request：超类构造仍用原生（拿 url/method/body/signal 的完整语义）。
  //
  // body 必须特殊处理：Node 的 `Readable.toWeb()` 返回 **node-lib 自己的** ReadableStream
  // 实现（vendored `internal/webstreams`），原生 `Request` 构造时做 realm/brand-check 会拒绝
  // 外来流，`new Request(url, { body: Readable.toWeb(req), duplex: "half" })` 直接抛 TypeError
  // （表现为文件上传卡住、预览连接池被占满）。这里把外来流桥接成原生 ReadableStream；Node
  // 宿主（探针/单测）两者是同一实现，不会走这条分支。
  const NativeReadableStream = (globalThis as { ReadableStream?: typeof ReadableStream })
    .ReadableStream;
  const isNativeStream = (value: unknown): boolean =>
    NativeReadableStream !== undefined && value instanceof NativeReadableStream;
  /** 把"有 getReader 且不是原生 ReadableStream"的 body 包成原生流（其它 body 原样）。 */
  const toNativeBody = (body: unknown): unknown => {
    if (body === null || body === undefined) return body;
    if (isNativeStream(body)) return body;
    const source = body as {
      getReader?: () => { read(): Promise<{ done: boolean; value?: unknown }> };
    };
    if (typeof source.getReader !== "function" || NativeReadableStream === undefined) return body;
    return new NativeReadableStream({
      start(controller: ReadableStreamDefaultController<Uint8Array>): void {
        const reader = source.getReader!();
        void (async () => {
          try {
            for (;;) {
              const next = await reader.read();
              if (next.done === true) break;
              if (next.value !== undefined) controller.enqueue(next.value as Uint8Array);
            }
            controller.close();
          } catch (error) {
            controller.error(error);
          }
        })();
      },
    });
  };

  /**
   * 合并"原生构造自动算出的头"与调用方显式传入的头（后者优先）。
   *
   * 原生 `Headers` 会过滤 forbidden headers（Host/Set-Cookie），所以不能直接用；但原生构造
   * 同时会**自动补** content-type 等头（FormData → multipart+boundary、字符串 body →
   * text/plain），这些必须保留：丢了 `multipart/form-data` 会让客户端按 JSON 解析
   * `--boundary`，报 `No number after minus sign in JSON at position 1`。
   */
  const mergeComputedHeaders = (computed: Headers, explicit: unknown): NodeHeaders => {
    const merged = new NodeHeaders();
    computed.forEach((value, name) => merged.append(name, value));
    if (explicit === undefined || explicit === null) return merged;
    const extra = new NodeHeaders(explicit);
    const replaced = new Set<string>();
    for (const [name, value] of extra.entries()) {
      if (!replaced.has(name)) {
        replaced.add(name);
        merged.delete(name);
      }
      merged.append(name, value);
    }
    return merged;
  };

  // Request：超类构造仍用原生，但 `headers` 用 Shadowing 属性换掉（原生构造时 Host 已被过滤）。
  class NodeRequest extends NativeRequest {
    constructor(
      input: unknown,
      init?: { headers?: unknown; body?: unknown } & Record<string, unknown>,
    ) {
      // 只有显式给了 body 才替换（`input` 本身是 Request 的情形由原生处理）。
      const forwarded =
        init !== undefined && "body" in init ? { ...init, body: toNativeBody(init.body) } : init;
      super(input as never, forwarded as never);
      // 原生构造会**自动补**一些头（例如字符串 body → content-type: text/plain；
      // 从另一个 Request 复制时继承它的头）。不能只留 init.headers，否则这些自动头
      // 会丢（DSH 的 multipart/attachment 请求/响应都依赖它们）。
      Object.defineProperty(this, "headers", {
        value: mergeComputedHeaders(
          (this as unknown as { headers: Headers }).headers,
          init?.headers,
        ) as unknown as Headers,
        enumerable: true,
        configurable: true,
      });
    }

    override clone(): RequestLike {
      // 原生 clone 保留 body/signal，但头会退回被过滤过的原生表；用本类重建。
      const nativeClone = (
        NativeRequest as unknown as { prototype: { clone(): unknown } }
      ).prototype.clone.call(this);
      return new NodeRequest(nativeClone, {
        headers: (this as unknown as { headers: Headers }).headers as unknown as Record<
          string,
          unknown
        >,
      });
    }

    /** 原生 Request 实例与垫片实例都算 `instanceof Request`。 */
    static override [Symbol.hasInstance](value: unknown): boolean {
      return (
        typeof value === "object" && value !== null && value instanceof (NativeRequest as never)
      );
    }
  }

  // Response：同理，`Set-Cookie` 在原生构造时会被丢掉。
  class NodeResponse extends NativeResponse {
    constructor(body?: unknown, init?: Record<string, unknown> & { headers?: unknown }) {
      // body 也要换成原生流：DSH 的 client-modules 用 `new Response(stream)` 交付插件 bundle，
      // 而运行时的 `ReadableStream` 全局已经被换成 `node:stream/web`（undici 的 fetch 需要，
      // 见 fetch-globals 的 installNodeWebStreams）。不转换的话原生 Response 按 WebIDL 的
      // BodyInit 把外来流当成字符串，body 变成 `"[object ReadableStream]"` —— 前端拿到它当
      // JS 解析，报 `Unexpected identifier 'ReadableStream'`。
      super(toNativeBody(body) as never, init as never);
      // 原生 Response 会根据 body 自动写 `content-type`（FormData → multipart +
      // boundary、Blob 的 type、string → text/plain）。DSH 的 binary attachment
      // 响应就是 `new Response(FormData)`，客户端靠 content-type 判断走 multipart；
      // 丢了这个头就会拿 `--boundary` 当 JSON 解析（"No number after minus sign..."）。
      Object.defineProperty(this, "headers", {
        value: mergeComputedHeaders(
          (this as unknown as { headers: Headers }).headers,
          init?.headers,
        ) as unknown as Headers,
        enumerable: true,
        configurable: true,
      });
    }

    static override [Symbol.hasInstance](value: unknown): boolean {
      if (typeof value !== "object" || value === null) return false;
      if (value instanceof (NativeResponse as never)) return true;
      // 宿主 fetch 回退路径会把浏览器 Response 重建成 undici 的 Response（Node 世界的流，
      // 见 fetch-globals 的 hostResponse）：它不是原生实例，但仍然是规范里的 Response。
      return Object.prototype.toString.call(value) === "[object Response]";
    }
  }

  return {
    Headers: NodeHeaders as unknown as typeof globalThis.Headers,
    Request: NodeRequest as unknown as typeof globalThis.Request,
    Response: NodeResponse as unknown as typeof globalThis.Response,
  };
}

/**
 * 在宿主全局上安装 Node 语义的 Web 对象（浏览器 Worker 用）。
 *
 * 原生全局不存在时什么都不做（探针/宿主 Node 路径）。安装是幂等的：已经装过
 * （`__dshwebNodeWebGlobals` 标记）就跳过，避免多实例运行时重复包装。
 * `fetch` 不在这里替换：网络语义仍归浏览器。
 */
export function installNodeWebGlobals(scope: typeof globalThis): void {
  const native = scope as unknown as {
    Headers?: typeof globalThis.Headers;
    Request?: typeof globalThis.Request;
    Response?: typeof globalThis.Response;
    __dshwebNodeWebGlobals?: unknown;
  };
  if (native.Headers === undefined || native.Request === undefined || native.Response === undefined)
    return;
  if (native.__dshwebNodeWebGlobals === true) return;
  const globals = createNodeWebGlobals({
    Headers: native.Headers,
    Request: native.Request,
    Response: native.Response,
  });
  native.Headers = globals.Headers;
  native.Request = globals.Request;
  native.Response = globals.Response;
  native.__dshwebNodeWebGlobals = true;
}
