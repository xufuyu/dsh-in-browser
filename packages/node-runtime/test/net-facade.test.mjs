/**
 * `net` / `tls` / `dns` 的"诚实假面"：不伪造能力，错误说真话。
 * 浏览器 Worker 里没有出站 socket、没有 OpenSSL、没有 c-ares，一调用的报错必须指到缺什么，
 * 而不是 undefined 属性 / not a constructor；这里锁住三条可读错误，以及 http 假面的两个缺口。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createCapdFsHost } from "../src/fs-capd.ts";
import { createNodeRuntime } from "../src/index.ts";
import { createHostTransport } from "./host-fs.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

const FEATURE = "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM";

/** net/tls 的 lib 在加载期就要 fs binding 里的 writeBuffer（`internal/net`）。 */
const createRuntime = () =>
  createNodeRuntime({
    parts: { index, bytes },
    process: { version: index.version, platform: process.platform },
    fs: createCapdFsHost(createHostTransport()),
  });

const runtime = createRuntime();
const net = runtime.require("node:net");
const dns = runtime.require("node:dns");
const tls = runtime.require("node:tls");
const http = runtime.require("node:http");

/** 断言是"平台能力缺失"的可读错误，而不是 TypeError。 */
const assertFeatureUnavailable = (fn, pattern) =>
  assert.throws(fn, (error) => {
    assert.equal(error.code, FEATURE, `code 应为 ${FEATURE}，实际 ${error.code}`);
    assert.match(error.message, pattern);
    return true;
  });

test("net.connect：没有 transport → 可读错误（不是 reading 'SOCKET' 的 TypeError）", () => {
  // IP 和域名都试：句柄创建发生在 dns 解析之前，两者都该是 net 的 transport 错误。
  // TCP 已是真实现（capd 桥 / wisp），缺的是宿主注入的路由：错误必须点明"没安装路由 +
  // 下一步 installNetworkRouter"，而不是笼统的"还没实现"。
  assertFeatureUnavailable(
    () => net.connect(80, "127.0.0.1"),
    /^net\.Socket requires a transport:/u,
  );
  assertFeatureUnavailable(
    () => net.connect(80, "example.com"),
    /^net\.Socket requires a transport/u,
  );
  assertFeatureUnavailable(
    () => net.connect({ port: 80, host: "127.0.0.1" }),
    /^net\.Socket requires a transport/u,
  );
  // 监听端口同样不可用，且文案点明是 listen（不是笼统的 "net 不可用"）。
  assertFeatureUnavailable(
    () => net.createServer().listen(3080),
    /^net\.Server\.listen requires a transport/u,
  );
});

test("dns.lookup / dns.resolve4：没有路由/c-ares → 可读错误（不是 is not a constructor）", () => {
  // dns.lookup 接 NetworkRouter（guest 桥 / external wisp）；没装路由时报"需要网络路由"。
  assertFeatureUnavailable(
    () => dns.lookup("example.com", () => {}),
    /^dns\.lookup requires a network router:/u,
  );
  assertFeatureUnavailable(
    () => dns.resolve4("example.com", () => {}),
    /^dns\.resolve4 requires a DNS resolver/u,
  );
  assertFeatureUnavailable(
    () => dns.resolve6("example.com", () => {}),
    /^dns\.resolve6 requires a DNS resolver/u,
  );
  assertFeatureUnavailable(
    () => dns.reverse("127.0.0.1", () => {}),
    /^dns\.reverse requires a DNS resolver/u,
  );
  // 加载期形状没坏：默认 resolver 建得出来（`require('dns')` 就会建），
  // 而且 getServers() 是真状态（一个 server 都没配），不是假成功。
  assert.deepEqual(dns.getServers(), []);
});

test("tls.connect：没有 OpenSSL → 可读错误（不是 NativeSecureContext is not a constructor）", () => {
  assertFeatureUnavailable(
    () => tls.connect(443, "127.0.0.1"),
    /^tls requires a TLS implementation: the browser Worker has no OpenSSL or native TLS support/u,
  );
  assertFeatureUnavailable(
    () => tls.createSecureContext({}),
    /^tls requires a TLS implementation/u,
  );
  // TLS 的类形状还在（dsh 的插件面会 import 它们，加载期不能炸）。
  assert.equal(typeof tls.TLSSocket, "function");
  assert.equal(typeof tls.createServer, "function");
});

test("cares_wrap 的纯文本辅助函数与 Node 24 一致（不是网络能力，所以真实现）", () => {
  const cares = runtime.bindings("cares_wrap");
  // 期望值取自 Node 24 `process.binding('cares_wrap')` 的实际输出。
  assert.equal(cares.canonicalizeIP("0:0:0:0:0:0:0:1"), "::1");
  assert.equal(cares.canonicalizeIP("2001:DB8::1"), "2001:db8::1");
  assert.equal(cares.canonicalizeIP("fe80::1%eth0"), "fe80::1");
  assert.equal(cares.canonicalizeIP("127.0.0.1"), "127.0.0.1");
  assert.equal(
    Buffer.from(cares.convertIpv6StringToBuffer("::ffff:1.2.3.4")).toString("hex"),
    "00000000000000000000ffff01020304",
  );
  assert.throws(() => cares.convertIpv6StringToBuffer("127.0.0.1"), TypeError);
});

test("validateHeaderValue：非法头名 → ERR_INVALID_HTTP_TOKEN，非法值 → ERR_INVALID_CHAR", () => {
  assert.throws(
    () => http.validateHeaderName("bad name"),
    (error) => error.code === "ERR_INVALID_HTTP_TOKEN",
  );
  assert.throws(
    () => http.validateHeaderValue("x-test", "bad\nvalue"),
    (error) => error.code === "ERR_INVALID_CHAR",
  );
  // 合法值（字符串/数字/数组）与 Node 一样放行。
  assert.doesNotThrow(() => http.validateHeaderValue("x-test", "ok"));
  assert.doesNotThrow(() => http.validateHeaderValue("content-length", 5));
  assert.doesNotThrow(() => http.validateHeaderValue("set-cookie", ["a=1", "b=2"]));
});

test("http 真模块：明文 server 的 closeAllConnections/closeIdleConnections 都可用", () => {
  // 明文 server 照常；webserver dispose 会调的 closeAllConnections()/closeIdleConnections()
  // 必须存在且可用（之前是 TypeError）。
  const server = http.createServer(() => {});
  assert.equal(typeof server.closeAllConnections, "function");
  assert.equal(typeof server.closeIdleConnections, "function");
  assert.doesNotThrow(() => {
    server.closeAllConnections();
    server.closeIdleConnections();
  });
});
