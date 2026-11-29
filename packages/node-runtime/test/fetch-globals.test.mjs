/**
 * `installNodeFetchGlobals`：默认走树内 undici（→ net/tls → router → wisp），
 * 只有"transport 根本不可用"时才回退宿主 fetch，并按 host 记住。
 *
 * 这里用假的 undici/browser fetch + 真 router，避免依赖浏览器全局（宿主 Node 的
 * `undici.globalDispatcher` 符号会污染真实 undici 的路由，见 fetch-globals.ts 注释）。
 */
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import { installNodeFetchGlobals } from "../src/fetch-globals.ts";
import {
  createNetworkRouter,
  installNetworkRouter,
  uninstallNetworkRouter,
} from "../src/net/router.ts";

const transport = {
  async connect() {
    throw new Error("not used in this test");
  },
  async resolve(name) {
    return [name];
  },
  close() {},
};

function withRouter(external) {
  installNetworkRouter(
    external === undefined
      ? createNetworkRouter({ guest: transport })
      : createNetworkRouter({ guest: transport, external }),
  );
}

function makeScope(browserFetch) {
  return { fetch: browserFetch };
}

test("没有 wisp（router 只有 guest）时直接用宿主 fetch", async (t) => {
  t.after(() => uninstallNetworkRouter());
  withRouter(undefined);
  const calls = [];
  const scope = makeScope(async (input) => {
    calls.push(input);
    return { via: "browser" };
  });
  const undiciCalls = [];
  installNodeFetchGlobals({
    scope,
    require: () => ({ fetch: async (...args) => undiciCalls.push(args) }),
  });
  const response = await scope.fetch("https://api.example.test/v1", { method: "POST" });
  assert.deepEqual(response, { via: "browser" });
  assert.equal(undiciCalls.length, 0);
  assert.equal(calls.length, 1);
});

test("有 wisp（external transport）时走 undici，并把 Request 形输入降级成 (url, init)", async (t) => {
  t.after(() => uninstallNetworkRouter());
  withRouter(transport);
  const undiciCalls = [];
  const scope = makeScope(async () => ({ via: "browser" }));
  installNodeFetchGlobals({
    scope,
    require: () => ({
      fetch: async (input, init) => {
        undiciCalls.push([input, init]);
        return { via: "undici" };
      },
    }),
  });
  const request = {
    url: "https://api.example.test/v1/chat",
    method: "POST",
    headers: { authorization: "Bearer x" },
    body: null,
    signal: undefined,
  };
  const response = await scope.fetch(request, { redirect: "manual" });
  assert.deepEqual(response, { via: "undici" });
  assert.equal(undiciCalls.length, 1);
  assert.equal(undiciCalls[0][0], request.url);
  assert.equal(undiciCalls[0][1].method, "POST");
  assert.equal(undiciCalls[0][1].headers, request.headers);
  assert.equal(undiciCalls[0][1].redirect, "manual");
});

test("transport 不可用时回退宿主 fetch，并按 host 记住（不再打 undici）", async (t) => {
  t.after(() => uninstallNetworkRouter());
  withRouter(transport);
  let undiciCalls = 0;
  const browserCalls = [];
  const logs = [];
  const scope = makeScope(async (input) => {
    browserCalls.push(input);
    return { via: "browser" };
  });
  installNodeFetchGlobals({
    scope,
    log: (message) => logs.push(message),
    require: () => ({
      fetch: async () => {
        undiciCalls += 1;
        throw Object.assign(new Error("wisp server unavailable"), {
          code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
        });
      },
    }),
  });
  const first = await scope.fetch("https://api.example.test/a");
  const second = await scope.fetch("https://api.example.test/b");
  const other = await scope.fetch("https://other.example.test/c");
  assert.deepEqual(first, { via: "browser" });
  assert.deepEqual(second, { via: "browser" });
  assert.deepEqual(other, { via: "browser" });
  // 前两次同 host：第一次失败后记住；第三次不同 host 会再试一次 undici。
  assert.equal(undiciCalls, 2);
  assert.equal(browserCalls.length, 3);
  assert.equal(logs.filter((line) => line.includes("api.example.test")).length, 1);
});

test("wisp 握手超时也按 transport 不可用回退（不让用户白等）", async (t) => {
  t.after(() => uninstallNetworkRouter());
  withRouter(transport);
  const scope = makeScope(async () => ({ via: "browser" }));
  installNodeFetchGlobals({
    scope,
    require: () => ({
      fetch: async () => {
        throw Object.assign(new Error('wisp handshake timed out after 10000 ms: "wss://x/"'), {
          code: "ETIMEDOUT",
        });
      },
    }),
  });
  assert.deepEqual(await scope.fetch("https://api.example.test/x"), { via: "browser" });
});

test("目标自己拒绝连接（wisp: connection refused）不能回退，错误原样抛出（并留下原因日志）", async (t) => {
  t.after(() => uninstallNetworkRouter());
  withRouter(transport);
  let browserCalls = 0;
  const logs = [];
  const scope = makeScope(async () => {
    browserCalls += 1;
    return { via: "browser" };
  });
  installNodeFetchGlobals({
    scope,
    log: (message) => logs.push(message),
    require: () => ({
      fetch: async () => {
        throw Object.assign(new Error("wisp: connection refused"), { code: "ECONNREFUSED" });
      },
    }),
  });
  await assert.rejects(() => scope.fetch("https://api.example.test/x"), /connection refused/u);
  assert.equal(browserCalls, 0);
  // DSH 只会显示 "DeepSeek Messages transport failed"（LlmError.failure 丢掉 cause），
  // 所以这里的日志是唯一能看到真实原因的地方。
  assert.equal(logs.filter((line) => line.includes("api.example.test")).length, 1);
  assert.match(logs.at(-1), /connection refused/u);
});

test("流全局装不上时打一条安装期日志（否则只会看到 SSE 的 brand-check 失败）", () => {
  const logs = [];
  const scope = {
    ReadableStream: class BrowserReadableStream {},
    fetch: async () => ({ via: "browser" }),
  };
  installNodeFetchGlobals({
    scope,
    log: (message) => logs.push(message),
    require: (id) => {
      if (id === "node:stream/web") throw new Error("Cannot find module 'node:stream/web'");
      return { fetch: async () => ({}) };
    },
  });
  const line = logs.find((entry) => entry.includes("Node stream globals"));
  assert.ok(line, "必须留下安装失败的日志");
  assert.match(line, /node:stream\/web/u);
  assert.match(line, /brand check/u);
});

test("undici 加载失败时保持宿主 fetch，并只记一条日志", async (t) => {
  t.after(() => uninstallNetworkRouter());
  // 有 external transport 才会去懒加载 undici（没 wisp 时根本不加载）。
  withRouter(transport);
  const browserCalls = [];
  const logs = [];
  const scope = makeScope(async (input) => {
    browserCalls.push(input);
    return { via: "browser" };
  });
  installNodeFetchGlobals({
    scope,
    log: (message) => logs.push(message),
    require: () => {
      throw new Error("Cannot find module 'internal/deps/undici/undici'");
    },
  });
  assert.deepEqual(await scope.fetch("https://a.test/"), { via: "browser" });
  assert.deepEqual(await scope.fetch("https://b.test/"), { via: "browser" });
  assert.equal(browserCalls.length, 2);
  // 这条测试只关心 undici 失败本身：它必须只记一次（重复请求不再刷屏）。
  // 流全局装不上时另有一条安装期日志，与这里无关。
  assert.equal(
    logs.filter((line) => line.includes("node fetch unavailable")).length,
    1,
    "undici 加载失败只记一条",
  );
});

test("退避窗口内的“wisp server unavailable”同样回退（不是假的目标拒绝）", async (t) => {
  t.after(() => uninstallNetworkRouter());
  withRouter(transport);
  const scope = makeScope(async () => ({ via: "browser" }));
  installNodeFetchGlobals({
    scope,
    require: () => ({
      fetch: async () => {
        throw Object.assign(
          new Error(
            "wisp server unavailable: 12 ms since the last failure, retry window of 30000 ms",
          ),
          { code: "ECONNREFUSED" },
        );
      },
    }),
  });
  assert.deepEqual(await scope.fetch("https://api.example.test/x"), { via: "browser" });
});

test("没有 external transport 时用宿主 fetch（为了流世界一致会加载 undici 的 Response）", async (t) => {
  t.after(() => uninstallNetworkRouter());
  // 只装 guest 传输：外网没有可用通道，fetch 直接用宿主实现。
  withRouter(undefined);
  const scope = makeScope(async () => ({ via: "browser" }));
  let undiciLoads = 0;
  installNodeFetchGlobals({
    scope,
    require: (id) => {
      if (id.includes("undici")) undiciLoads += 1;
      // 没有 `Response` 类：宿主响应原样返回（测试宿主里就是这种形状）。
      return { fetch: async () => ({ via: "node" }) };
    },
  });
  assert.deepEqual(await scope.fetch("https://api.example.test/x"), { via: "browser" });
  assert.equal(undiciLoads, 1, "要拿 undici 的 Response 来重建宿主响应（统一流世界）");
});

test("回退到宿主 fetch 时把浏览器 Response 重建成 Node 世界的 Response", async (t) => {
  t.after(() => uninstallNetworkRouter());
  withRouter(undefined);
  const parts = [new TextEncoder().encode("hello ")];
  const browserBody = {
    getReader() {
      let index = 0;
      return {
        async read() {
          if (index >= parts.length) return { done: true, value: undefined };
          return { done: false, value: parts[index++] };
        },
        async cancel() {},
      };
    },
  };
  const browserResponse = {
    status: 207,
    statusText: "Multi-Status",
    headers: [["content-type", "text/event-stream"]],
    body: browserBody,
  };
  const scope = makeScope(async () => browserResponse);
  let built;
  class FakeResponse {
    constructor(body, init) {
      built = { body, init };
    }
  }
  installNodeFetchGlobals({
    scope,
    require: (id) => {
      if (id === "node:stream") return { Readable };
      return { fetch: async () => ({}), Response: FakeResponse };
    },
  });
  const response = await scope.fetch("https://api.example.test/x");
  assert.equal(response instanceof FakeResponse, true);
  assert.equal(built.init.status, 207, "状态原样搬过来");
  assert.equal(built.init.statusText, "Multi-Status");
  assert.deepEqual(built.init.headers, [["content-type", "text/event-stream"]]);
  // body 是 Node Readable：宿主 fetch 的浏览器流被泵成了 Node 流。
  const chunks = [];
  for await (const chunk of built.body) chunks.push(Buffer.from(chunk).toString());
  assert.equal(chunks.join(""), "hello ");
});

test("把 Web Streams 全局换成 Node 实现（undici 的响应体靠它才能流式交付）", () => {
  const scope = makeScope(async () => ({ via: "browser" }));
  const browserReadable = class BrowserReadableStream {};
  const nodeReadable = class NodeReadableStream {};
  const nodeWritable = class NodeWritableStream {};
  scope.ReadableStream = browserReadable;
  installNodeFetchGlobals({
    scope,
    require: (id) =>
      id === "node:stream/web"
        ? { ReadableStream: nodeReadable, WritableStream: nodeWritable }
        : { fetch: async () => ({ via: "node" }) },
  });
  assert.equal(scope.ReadableStream, nodeReadable);
  assert.equal(scope.WritableStream, nodeWritable);
});

test("重复安装只包一次", async () => {
  let wrapped = 0;
  const scope = makeScope(async () => {
    wrapped += 1;
    return { via: "browser" };
  });
  installNodeFetchGlobals({ scope, require: () => ({ fetch: async () => ({}) }) });
  const first = scope.fetch;
  installNodeFetchGlobals({ scope, require: () => ({ fetch: async () => ({}) }) });
  assert.equal(scope.fetch, first);
  await scope.fetch("https://a.test/");
  assert.equal(wrapped, 1);
});
