/**
 * `installHttpFetchFallback`：没有 wisp 时把 `http(s).request` 接到宿主 fetch；
 * 有 external transport 时保持原实现；请求体缓冲到 `end()`，响应合成 `IncomingMessage`。
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";

import { installHttpFetchFallback } from "../src/net/http-fetch.ts";
import {
  createNetworkRouter,
  installNetworkRouter,
  uninstallNetworkRouter,
} from "../src/net/router.ts";

const encoder = new TextEncoder();

const transport = {
  async connect() {
    throw new Error("not used in this test");
  },
  async resolve(name) {
    return [name];
  },
  close() {},
};

function responseWith(bodyText) {
  return {
    status: 201,
    statusText: "Created",
    headers: {
      forEach(callback) {
        callback("1", "x-test");
        callback("a=1", "set-cookie");
      },
    },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: encoder.encode(bodyText) };
          },
        };
      },
    },
  };
}

function makeModules() {
  const httpModule = {
    request() {
      return { sentinel: "native-http" };
    },
    get() {
      return { sentinel: "native-http" };
    },
  };
  const httpsModule = {
    request() {
      return { sentinel: "native-https" };
    },
    get() {
      return { sentinel: "native-https" };
    },
  };
  const requireFn = (id) => {
    if (id === "http") return httpModule;
    if (id === "https") return httpsModule;
    if (id === "events") return EventEmitter;
    if (id === "stream") return { Readable };
    throw new Error(`unexpected module ${id}`);
  };
  return { httpModule, httpsModule, requireFn };
}

function collect(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString()));
    stream.on("error", reject);
  });
}

test("没有 wisp 时 https.request 走宿主 fetch，并合成 status/headers/body", async (t) => {
  t.after(() => uninstallNetworkRouter());
  uninstallNetworkRouter();
  const { httpsModule, requireFn } = makeModules();
  const calls = [];
  assert.equal(
    installHttpFetchFallback({
      require: requireFn,
      fetch: async (url, init) => {
        calls.push([url, init]);
        return responseWith("hello");
      },
    }),
    true,
  );

  const request = httpsModule.request({
    hostname: "api.example.test",
    port: 8443,
    path: "/v1/chat",
    method: "POST",
    headers: { authorization: "Bearer x" },
  });
  request.write("body-");
  request.end("part");
  const response = await new Promise((resolve, reject) => {
    request.on("response", resolve);
    request.on("error", reject);
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "https://api.example.test:8443/v1/chat");
  assert.equal(calls[0][1].method, "POST");
  assert.equal(calls[0][1].headers.authorization, "Bearer x");
  assert.equal(new TextDecoder().decode(calls[0][1].body), "body-part");
  assert.equal(response.statusCode, 201);
  assert.equal(response.statusMessage, "Created");
  assert.equal(response.headers["x-test"], "1");
  assert.deepEqual(response.headers["set-cookie"], ["a=1"]);
  assert.equal(await collect(response), "hello");
});

test("有 external transport 时保持原生实现", async (t) => {
  t.after(() => uninstallNetworkRouter());
  installNetworkRouter(createNetworkRouter({ guest: transport, external: transport }));
  const { httpModule, requireFn } = makeModules();
  let fetchCalls = 0;
  installHttpFetchFallback({
    require: requireFn,
    fetch: async () => {
      fetchCalls += 1;
      return responseWith("nope");
    },
  });
  const request = httpModule.request({ hostname: "api.example.test", path: "/x" });
  assert.deepEqual(request, { sentinel: "native-http" });
  assert.equal(fetchCalls, 0);
});

test("loopback 目标保持原生实现（guest 真路径）", async (t) => {
  t.after(() => uninstallNetworkRouter());
  uninstallNetworkRouter();
  const { httpModule, requireFn } = makeModules();
  let fetchCalls = 0;
  installHttpFetchFallback({
    require: requireFn,
    fetch: async () => {
      fetchCalls += 1;
      return responseWith("nope");
    },
  });
  const request = httpModule.request({ hostname: "127.0.0.1", port: 3000, path: "/" });
  assert.deepEqual(request, { sentinel: "native-http" });
  assert.equal(fetchCalls, 0);
});

test("宿主 fetch 失败时抛出可区分的 ERR_FETCH_FALLBACK", async (t) => {
  t.after(() => uninstallNetworkRouter());
  uninstallNetworkRouter();
  const { httpsModule, requireFn } = makeModules();
  installHttpFetchFallback({
    require: requireFn,
    fetch: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  const request = httpsModule.request({ hostname: "cors.example.test", path: "/x" });
  request.end();
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        request.on("response", resolve);
        request.on("error", reject);
      }),
    (error) => error.code === "ERR_FETCH_FALLBACK" && /CORS/u.test(error.message),
  );
});
