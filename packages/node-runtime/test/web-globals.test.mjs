/**
 * Node 语义的 Web 全局垫片（`Headers`/`Request`/`Response`）。
 * 浏览器原生实现会过滤 forbidden headers（`Host`/`Set-Cookie`），Node（undici）不会；
 * DSH 用 `request.headers.get("host")` 认证、`headers.getSetCookie()` 写 cookie，缺一就 401/丢 cookie。
 * 用例用宿主 Node 的 undici 全局模拟"原生实现"，浏览器差异由 e2e 覆盖。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createNodeWebGlobals, installNodeWebGlobals } from "../src/web-globals.ts";

const live = globalThis;

test("Headers 垫片：保留 host/cookie/set-cookie，大小写不敏感，append/delete/entries 与 Node 一致", () => {
  const { Headers } = createNodeWebGlobals({
    Headers: live.Headers,
    Request: live.Request,
    Response: live.Response,
  });
  const headers = new Headers({
    Host: "127.0.0.1:49152",
    cookie: "a=1",
    "set-cookie": ["x=1", "y=2"],
  });

  assert.equal(headers.get("host"), "127.0.0.1:49152", "Host 是 forbidden header，必须保留");
  assert.equal(headers.get("HOST"), "127.0.0.1:49152", "名字大小写不敏感");
  assert.equal(headers.has("Cookie"), true);
  assert.deepEqual(
    headers.getSetCookie(),
    ["x=1", "y=2"],
    "set-cookie 多值必须能完整取出（webserver 写回时用）",
  );
  assert.equal(headers.get("set-cookie"), "x=1", "get 只回第一个 set-cookie（Node 语义）");

  headers.append("set-cookie", "z=3");
  assert.deepEqual(headers.getSetCookie(), ["x=1", "y=2", "z=3"]);
  headers.append("accept", "text/html");
  headers.append("accept", "text/plain");
  assert.equal(headers.get("accept"), "text/html, text/plain", "普通头逗号拼接（Node 语义）");
  headers.delete("HOST");
  assert.equal(headers.has("host"), false);

  const entries = [...headers.entries()];
  assert.equal(
    entries.some(([name, value]) => name === "accept" && value === "text/html, text/plain"),
    true,
  );
  assert.deepEqual(
    [
      ...new Headers([
        ["a", "1"],
        ["b", "2"],
      ]),
    ],
    [
      ["a", "1"],
      ["b", "2"],
    ],
    "可迭代 [name, value] 对",
  );
  assert.equal(String(headers[Symbol.toStringTag]), "Headers");
});

test("Request 垫片：Host / Content-Length 等 forbidden headers 保留，url/method/body/clone 正常", async () => {
  const { Request } = createNodeWebGlobals({
    Headers: live.Headers,
    Request: live.Request,
    Response: live.Response,
  });
  const request = new Request("http://127.0.0.1:49152/?token=abc", {
    method: "POST",
    headers: { host: "127.0.0.1:49152", "content-length": "2", cookie: "a=1" },
    body: "hi",
  });
  assert.equal(request.url, "http://127.0.0.1:49152/?token=abc");
  assert.equal(request.method, "POST");
  assert.equal(request.headers.get("host"), "127.0.0.1:49152");
  assert.equal(request.headers.get("content-length"), "2");
  assert.equal(request.headers.get("cookie"), "a=1");
  const cloned = request.clone();
  assert.equal(cloned.headers.get("host"), "127.0.0.1:49152", "clone 也要保留 forbidden headers");
  assert.equal(await cloned.text(), "hi");
  assert.equal(await request.text(), "hi", "body 语义仍由原生实现提供");
});

test("Response 垫片：Set-Cookie 保留（getSetCookie），status/body 正常", async () => {
  const { Response } = createNodeWebGlobals({
    Headers: live.Headers,
    Request: live.Request,
    Response: live.Response,
  });
  const response = new Response("hello", {
    status: 303,
    headers: { location: "./", "set-cookie": "dsh-auth-x=v1.a.b", "cache-control": "no-store" },
  });
  assert.equal(response.status, 303);
  assert.equal(
    response.headers.get("set-cookie"),
    "dsh-auth-x=v1.a.b",
    "Set-Cookie 是 forbidden response header，必须保留",
  );
  assert.deepEqual(response.headers.getSetCookie(), ["dsh-auth-x=v1.a.b"]);
  assert.equal(await response.text(), "hello");
});

test("instanceof 对称性：原生实例与垫片实例互认（fetch 的返回也算垫片 Response）", async () => {
  const native = { Headers: live.Headers, Request: live.Request, Response: live.Response };
  const shim = createNodeWebGlobals(native);

  const nativeHeaders = new native.Headers({ "x-native": "1" });
  const nativeRequest = new native.Request("http://x/");
  const nativeResponse = new native.Response("x");

  assert.equal(nativeHeaders instanceof shim.Headers, true, "原生 Headers instanceof 垫片");
  assert.equal(nativeRequest instanceof shim.Request, true, "原生 Request instanceof 垫片");
  assert.equal(nativeResponse instanceof shim.Response, true, "原生 Response instanceof 垫片");

  const shimHeaders = new shim.Headers();
  const shimRequest = new shim.Request("http://x/");
  const shimResponse = new shim.Response("x");
  assert.equal(shimHeaders instanceof shim.Headers, true);
  assert.equal(shimRequest instanceof shim.Request, true);
  assert.equal(shimResponse instanceof shim.Response, true);
  assert.equal(
    shimRequest instanceof native.Request,
    true,
    "垫片 Request 仍继承原生构造（body/signal 语义）",
  );
  assert.equal(shimResponse instanceof native.Response, true);

  // 浏览器里 fetch 返回原生 Response：代码写 `x instanceof Response`（全局已是垫片）必须成立。
  const fetched = await live.fetch("data:text/plain,hello");
  assert.equal(fetched instanceof shim.Response, true, "fetch() 的返回值 instanceof 垫片 Response");
  assert.equal(fetched instanceof native.Response, true);
  assert.equal(await fetched.text(), "hello");
});

test("installNodeWebGlobals：只替换三个构造面、fetch 原样、可重复安装", () => {
  const nativeFetch = live.fetch;
  const scope = {
    Headers: live.Headers,
    Request: live.Request,
    Response: live.Response,
    fetch: nativeFetch,
  };
  installNodeWebGlobals(scope);
  assert.notEqual(scope.Headers, live.Headers, "Headers 被替换成垫片");
  assert.notEqual(scope.Request, live.Request);
  assert.notEqual(scope.Response, live.Response);
  assert.equal(scope.fetch, nativeFetch, "fetch 必须仍是原生实现（不包不改）");
  const installed = { ...scope };
  installNodeWebGlobals(scope);
  assert.equal(scope.Headers, installed.Headers, "重复安装幂等");
  assert.equal(scope.fetch, nativeFetch);
});

test("Request 垫片：把外来（node-lib）ReadableStream body 桥接成原生流", async () => {
  // 模拟浏览器里 DSH 的写法：body 来自 node-lib 的 `Readable.toWeb()`（不是原生
  // ReadableStream 实例）。垫片必须桥接，否则浏览器原生 Request 会 brand-check 拒绝，
  // 导致 dsh-client-connection 的 streaming 路由（文件上传）在写出响应前就挂掉。
  const { Request } = createNodeWebGlobals({
    Headers: live.Headers,
    Request: live.Request,
    Response: live.Response,
  });
  const chunks = [new TextEncoder().encode("hello "), new TextEncoder().encode("upload")];
  const foreign = {
    getReader() {
      let index = 0;
      return {
        async read() {
          if (index >= chunks.length) return { done: true, value: undefined };
          return { done: false, value: chunks[index++] };
        },
      };
    },
  };
  const request = new Request("http://dsh.internal/api/session/uploadFileBinary?sessionId=x", {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: foreign,
    duplex: "half",
  });
  assert.equal(request instanceof Request, true);
  assert.equal(await request.text(), "hello upload");
});

test("Response 垫片：把外来 ReadableStream body 桥接成原生流（插件 bundle 交付）", async () => {
  // 回归：运行时的 `ReadableStream` 全局已换成 `node:stream/web`（undici 的 fetch 需要）。
  // DSH 的 client-modules 用 `new Response(stream)` 交付插件 bundle；不桥接的话浏览器原生
  // Response 按 WebIDL 的 BodyInit 把外来流当字符串，body 变成 "[object ReadableStream]",
  // 前端当 JS 解析就报 `Unexpected identifier 'ReadableStream'`。
  const { Response } = createNodeWebGlobals({
    Headers: live.Headers,
    Request: live.Request,
    Response: live.Response,
  });
  const encoder = new TextEncoder();
  const chunks = [encoder.encode("window.__ModuleLoader__.load("), encoder.encode("{})")];
  const foreign = {
    getReader() {
      let index = 0;
      return {
        async read() {
          if (index >= chunks.length) return { done: true, value: undefined };
          return { done: false, value: chunks[index++] };
        },
      };
    },
  };
  const response = new Response(foreign, {
    headers: { "content-type": "text/javascript; charset=utf-8" },
  });
  assert.equal(response.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(await response.text(), "window.__ModuleLoader__.load({})");
});

test("Response/Request 保留原生自动头（multipart boundary / body content-type）", async () => {
  const { Request, Response } = createNodeWebGlobals({
    Headers: live.Headers,
    Request: live.Request,
    Response: live.Response,
  });
  const form = new live.FormData();
  form.set("metadata", "{}");
  form.set("bytes-0", new live.Blob([new Uint8Array([1, 2, 3])]));
  const multipart = new Response(form);
  const contentType = multipart.headers.get("content-type") ?? "";
  assert.match(
    contentType,
    /^multipart\/form-data; boundary=/u,
    "FormData 响应的 multipart 头不能丢",
  );
  assert.equal((await multipart.formData()).getAll("metadata").length, 1);

  const request = new Request("http://dsh.internal/x", { method: "POST", body: "hello" });
  assert.match(
    request.headers.get("content-type") ?? "",
    /^text\/plain/u,
    "字符串 body 的自动 content-type 不能丢",
  );

  // 显式头覆盖自动头（Node/undici 语义）。
  const overridden = new Response("x", {
    headers: { "content-type": "application/json; charset=utf-8" },
  });
  assert.equal(overridden.headers.get("content-type"), "application/json; charset=utf-8");
});
