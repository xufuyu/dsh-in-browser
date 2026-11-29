/**
 * `internalBinding('http_parser')` 的单元回归，断言面 = Node v24 的 C++ 绑定契约。
 * 覆盖导出形状、HTTPParser 静态常量与原型、回调顺序/参数、llhttp 语义、错误对象、
 * pause/resume、`_http_common.parsers` 集成，以及 `node:http`/`https`/`http2` 可加载。
 * 整串 trace 对照在 `http-parser-parity.test.mjs`；改坏了先看 parity。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createBindings, createCapdFsHost, createNodeRuntime } from "../src/index.ts";
import { createHttpParserBinding } from "../src/http-parser.ts";
import { createHostTransport } from "./host-fs.mjs";

const HTTP_REQUEST = 1;
const HTTP_RESPONSE = 2;
const K_ON_MESSAGE_BEGIN = 0;
const K_ON_HEADERS = 1;
const K_ON_HEADERS_COMPLETE = 2;
const K_ON_BODY = 3;
const K_ON_MESSAGE_COMPLETE = 4;

const binding = createHttpParserBinding();
const HTTPParser = binding.HTTPParser;

/** 回调 trace 的归一化：body 转 latin1 字符串，undefined 标出来（headers/url 慢路径会用到）。 */
function normalizeArgs(args) {
  return args.map((value) => {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array)
      return { bytes: Buffer.from(value).toString("latin1") };
    if (value === undefined) return { undefined: true };
    return value;
  });
}

function createParser(type, options = {}) {
  const parser = new HTTPParser();
  const log = [];
  const names = ["messageBegin", "headers", "headersComplete", "body", "messageComplete"];
  for (let index = 0; index < 5; index += 1) {
    parser[index] = function callback(...args) {
      log.push([names[index], normalizeArgs(args)]);
      if (index === K_ON_HEADERS_COMPLETE && options.hcReturn !== undefined)
        return options.hcReturn;
      if (index === K_ON_BODY && options.throwOnBody === true) throw new Error("body-throw");
      return undefined;
    };
  }
  if (options.maxHeaderPairs !== undefined) parser.maxHeaderPairs = options.maxHeaderPairs;
  parser.initialize(type, {}, options.maxHeaderSize ?? 0, 0);
  return { parser, log };
}

/** 从 trace 里挑某类回调的参数数组。 */
function callbackArgs(log, name) {
  return log.filter(([entryName]) => entryName === name).map(([, args]) => args);
}

test("http_parser binding 形状：四导出 + Node v24 的 methods/allMethods 映射", () => {
  assert.deepEqual(Object.keys(binding).sort(), [
    "ConnectionsList",
    "HTTPParser",
    "allMethods",
    "methods",
  ]);
  assert.equal(typeof HTTPParser, "function");
  assert.equal(typeof binding.ConnectionsList, "function");

  // methods = llhttp HTTP_METHOD_MAP 顺序（35 个；QUERY 在 llhttp 里编号 46，但数组是 push 顺序）。
  assert.deepEqual(binding.methods, [
    "DELETE",
    "GET",
    "HEAD",
    "POST",
    "PUT",
    "CONNECT",
    "OPTIONS",
    "TRACE",
    "COPY",
    "LOCK",
    "MKCOL",
    "MOVE",
    "PROPFIND",
    "PROPPATCH",
    "SEARCH",
    "UNLOCK",
    "BIND",
    "REBIND",
    "UNBIND",
    "ACL",
    "REPORT",
    "MKACTIVITY",
    "CHECKOUT",
    "MERGE",
    "M-SEARCH",
    "NOTIFY",
    "SUBSCRIBE",
    "UNSUBSCRIBE",
    "PATCH",
    "PURGE",
    "MKCALENDAR",
    "LINK",
    "UNLINK",
    "SOURCE",
    "QUERY",
  ]);
  // allMethods 的**下标**是 llhttp method 数值（`_http_common` 用 `allMethods[method]`）。
  assert.equal(binding.allMethods[HTTPRequestMethod("GET")], "GET");
  assert.equal(binding.allMethods[HTTPRequestMethod("PRI")], "PRI");
  assert.equal(binding.allMethods[HTTPRequestMethod("QUERY")], "QUERY");
  assert.equal(binding.allMethods[HTTPRequestMethod("CONNECT")], "CONNECT");
  assert.equal(binding.allMethods.length, 47);
});

/** llhttp 的 method 数值（从 Node binding 的 methods/allMethods 反推不稳定，这里直接按枚举写死）。 */
function HTTPRequestMethod(name) {
  const index = {
    DELETE: 0,
    GET: 1,
    HEAD: 2,
    POST: 3,
    PUT: 4,
    CONNECT: 5,
    OPTIONS: 6,
    TRACE: 7,
    COPY: 8,
    LOCK: 9,
    MKCOL: 10,
    MOVE: 11,
    PROPFIND: 12,
    PROPPATCH: 13,
    SEARCH: 14,
    UNLOCK: 15,
    BIND: 16,
    REBIND: 17,
    UNBIND: 18,
    ACL: 19,
    REPORT: 20,
    MKACTIVITY: 21,
    CHECKOUT: 22,
    MERGE: 23,
    "M-SEARCH": 24,
    NOTIFY: 25,
    SUBSCRIBE: 26,
    UNSUBSCRIBE: 27,
    PATCH: 28,
    PURGE: 29,
    MKCALENDAR: 30,
    LINK: 31,
    UNLINK: 32,
    SOURCE: 33,
    PRI: 34,
    QUERY: 46,
  }[name];
  assert.notEqual(index, undefined, `unknown method ${name}`);
  return index;
}

test("HTTPParser 静态常量与原型方法面（Node v24 逐项对齐）", () => {
  assert.equal(HTTPParser.REQUEST, HTTP_REQUEST);
  assert.equal(HTTPParser.RESPONSE, HTTP_RESPONSE);
  assert.deepEqual(
    [
      HTTPParser.kOnMessageBegin,
      HTTPParser.kOnHeaders,
      HTTPParser.kOnHeadersComplete,
      HTTPParser.kOnBody,
      HTTPParser.kOnMessageComplete,
      HTTPParser.kOnExecute,
      HTTPParser.kOnTimeout,
    ],
    [0, 1, 2, 3, 4, 5, 6],
  );
  assert.equal(HTTPParser.kLenientNone, 0);
  assert.equal(HTTPParser.kLenientHeaders, 1);
  assert.equal(HTTPParser.kLenientChunkedLength, 2);
  assert.equal(HTTPParser.kLenientKeepAlive, 4);
  assert.equal(HTTPParser.kLenientTransferEncoding, 8);
  assert.equal(HTTPParser.kLenientVersion, 16);
  assert.equal(HTTPParser.kLenientDataAfterClose, 32);
  assert.equal(HTTPParser.kLenientOptionalLFAfterCR, 64);
  assert.equal(HTTPParser.kLenientOptionalCRLFAfterChunk, 128);
  assert.equal(HTTPParser.kLenientOptionalCRBeforeLF, 256);
  assert.equal(HTTPParser.kLenientSpacesAfterChunkSize, 512);
  assert.equal(HTTPParser.kLenientHeaderValueRelaxed, 1024);
  assert.equal(HTTPParser.kLenientAll, 1023);

  const protoMethods = Object.getOwnPropertyNames(HTTPParser.prototype)
    .filter((name) => name !== "constructor")
    .sort();
  assert.deepEqual(protoMethods, [
    "close",
    "consume",
    "execute",
    "finish",
    "free",
    "getCurrentBuffer",
    "initialize",
    "pause",
    "remove",
    "resume",
    "unconsume",
  ]);
  // Node 的实例没有自有字段（内部状态在 C++ / 我们的 WeakMap 里）。
  assert.deepEqual(Reflect.ownKeys(new HTTPParser()), []);
});

test("binding 注册表包含 http_parser / http2 / stream_pipe", () => {
  const bindings = createBindings({
    require: (id) => {
      throw new Error(`unexpected require(${id})`);
    },
  });
  assert.equal(bindings.has("http_parser"), true);
  assert.equal(bindings.has("http2"), true);
  assert.equal(bindings.has("stream_pipe"), true);
});

test("GET：回调顺序、onHeadersComplete 九参数、execute 返回消耗字节数", () => {
  const { parser, log } = createParser(HTTP_REQUEST);
  const request = "GET /hello?x=1 HTTP/1.1\r\nHost: example.com\r\n\r\n";
  const ret = parser.execute(Buffer.from(request));
  assert.equal(ret, request.length);
  assert.deepEqual(
    log.map(([name]) => name),
    ["messageBegin", "headersComplete", "messageComplete"],
  );
  assert.deepEqual(callbackArgs(log, "headersComplete")[0], [
    1,
    1,
    ["Host", "example.com"],
    HTTPRequestMethod("GET"),
    "/hello?x=1",
    { undefined: true },
    { undefined: true },
    false,
    true,
  ]);
});

test("POST + Content-Length：body 回调拿到拷贝缓冲，顺序与返回字节数正确", () => {
  const { parser, log } = createParser(HTTP_REQUEST);
  const request = "POST /u HTTP/1.1\r\nContent-Length: 5\r\n\r\nhello";
  assert.equal(parser.execute(Buffer.from(request)), request.length);
  assert.deepEqual(
    log.map(([name]) => name),
    ["messageBegin", "headersComplete", "body", "messageComplete"],
  );
  assert.deepEqual(callbackArgs(log, "body"), [[{ bytes: "hello" }]]);
  assert.deepEqual(callbackArgs(log, "headersComplete")[0][3], HTTPRequestMethod("POST"));
});

test("chunked：分块 body 逐段回调、trailer 走慢路径 headers 回调", () => {
  const { parser, log } = createParser(HTTP_REQUEST);
  const request =
    "POST /u HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nWiki\r\n5\r\npedia\r\n0\r\nX-Trailer: t\r\n\r\n";
  assert.equal(parser.execute(Buffer.from(request)), request.length);
  assert.deepEqual(callbackArgs(log, "body"), [[{ bytes: "Wiki" }], [{ bytes: "pedia" }]]);
  // trailer 通过 kOnHeaders 慢路径交给 JS（_http_common.parserOnHeaders 收集）；
  // url 是上一条消息遗留的 "/u"（C++ 的 headers_complete 快路径不 reset url_，
  // 只有 Flush 才 reset —— 与宿主 Node 24 实测一致）。
  assert.deepEqual(callbackArgs(log, "headers"), [[["X-Trailer", "t"], "/u"]]);
  assert.equal(log.at(-1)[0], "messageComplete");
});

test("重复 header：headers 扁平数组保留全部对（由 _http_common 负责 join）", () => {
  const { parser, log } = createParser(HTTP_REQUEST);
  parser.execute(Buffer.from("GET / HTTP/1.1\r\nHost: h\r\nX-Dup: a\r\nX-Dup: b\r\n\r\n"));
  assert.deepEqual(callbackArgs(log, "headersComplete")[0][2], [
    "Host",
    "h",
    "X-Dup",
    "a",
    "X-Dup",
    "b",
  ]);
});

test("HTTP/1.0 与 Connection 语义：shouldKeepAlive 由 llhttp 判定", () => {
  for (const [request, expected] of [
    ["GET / HTTP/1.0\r\n\r\n", false],
    ["GET / HTTP/1.0\r\nConnection: keep-alive\r\n\r\n", true],
    ["GET / HTTP/1.1\r\nConnection: close\r\n\r\n", false],
    ["GET / HTTP/1.1\r\n\r\n", true],
  ]) {
    const { parser, log } = createParser(HTTP_REQUEST);
    parser.execute(Buffer.from(request));
    assert.equal(callbackArgs(log, "headersComplete")[0][8], expected, request);
  }
});

test("分片 execute：请求行/header 跨调用拼接，慢路径只在 >32 对时出现", () => {
  const { parser, log } = createParser(HTTP_REQUEST);
  assert.equal(parser.execute(Buffer.from("GET /abc HT")), 11);
  assert.equal(parser.execute(Buffer.from("TP/1.1\r\nHost: ex")), 16);
  assert.equal(parser.execute(Buffer.from("ample.com\r\nX: y\r\n\r\n")), 19);
  assert.deepEqual(
    log.map(([name]) => name),
    ["messageBegin", "headersComplete", "messageComplete"],
  );
  assert.deepEqual(callbackArgs(log, "headersComplete")[0][2], ["Host", "example.com", "X", "y"]);
});

test(">32 对 header：C++ 的 flush 慢路径（kOnHeaders 两次 + headersComplete 收到 undefined）", () => {
  const { parser, log } = createParser(HTTP_REQUEST);
  let request = "GET / HTTP/1.1\r\nHost: h\r\n";
  for (let i = 0; i < 33; i += 1) request += `X-${i}: v${i}\r\n`;
  request += "\r\n";
  parser.execute(Buffer.from(request));
  const flushes = callbackArgs(log, "headers");
  assert.equal(flushes.length, 2);
  // 第 32 个字段开始前 flush 前 31 对；剩余 3 对在 headers_complete 之前 flush。
  assert.equal(flushes[0][0].length / 2, 31);
  assert.equal(flushes[1][0].length / 2, 3);
  const headersComplete = callbackArgs(log, "headersComplete")[0];
  assert.deepEqual(headersComplete[2], { undefined: true });
  assert.deepEqual(headersComplete[4], { undefined: true });
});

test("pipelined：一次 execute 解析两个请求，两轮完整回调", () => {
  const { parser, log } = createParser(HTTP_REQUEST);
  const payload =
    "GET /a HTTP/1.1\r\nHost: h\r\n\r\nPOST /b HTTP/1.1\r\nHost: h\r\nContent-Length: 2\r\n\r\nhi";
  assert.equal(parser.execute(Buffer.from(payload)), payload.length);
  assert.deepEqual(
    log.map(([name]) => name),
    [
      "messageBegin",
      "headersComplete",
      "messageComplete",
      "messageBegin",
      "headersComplete",
      "body",
      "messageComplete",
    ],
  );
});

test("upgrade：CONNECT 返回 2 时 execute 停在 header 末尾，剩余字节留给调用方", () => {
  const { parser, log } = createParser(HTTP_REQUEST, { hcReturn: 2 });
  const request = "CONNECT a:443 HTTP/1.1\r\nHost: a:443\r\n\r\nBODYHEAD";
  const headerEnd = request.indexOf("\r\n\r\n") + 4;
  assert.equal(parser.execute(Buffer.from(request)), headerEnd);
  const headersComplete = callbackArgs(log, "headersComplete")[0];
  assert.equal(headersComplete[3], HTTPRequestMethod("CONNECT"));
  assert.equal(headersComplete[7], true);
  assert.equal(log.at(-1)[0], "messageComplete");
});

test("响应解析：状态码/状态行文本、Content-Length body", () => {
  const { parser, log } = createParser(HTTP_RESPONSE);
  const response = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi";
  assert.equal(parser.execute(Buffer.from(response)), response.length);
  const headersComplete = callbackArgs(log, "headersComplete")[0];
  assert.deepEqual(headersComplete[2], ["Content-Length", "2"]);
  assert.deepEqual(headersComplete[3], { undefined: true });
  assert.deepEqual(headersComplete[4], { undefined: true });
  assert.equal(headersComplete[5], 200);
  assert.equal(headersComplete[6], "OK");
});

test("getCurrentBuffer：execute 同步回调期间返回当前缓冲区拷贝", () => {
  const parser = new HTTPParser();
  const request = "POST / HTTP/1.1\r\nContent-Length: 3\r\n\r\nabc";
  let current = null;
  parser[K_ON_BODY] = () => {
    current = parser.getCurrentBuffer().toString("latin1");
  };
  parser.initialize(HTTP_REQUEST, {}, 0, 0);
  parser.execute(Buffer.from(request));
  assert.equal(current, request);
  // 回调外没有当前缓冲区（C++ current_buffer_data_ 已复位）。
  assert.equal(parser.getCurrentBuffer().length, 0);
});

test("解析错误：execute 返回（不抛）带 code/reason/bytesParsed/message 的 Error", () => {
  const { parser } = createParser(HTTP_REQUEST);
  const err = parser.execute(Buffer.from("GET / HTTP/1.1\r\nBad Header: x\r\n\r\n"));
  assert.ok(err instanceof Error);
  assert.equal(err.message, "Parse Error");
  assert.equal(err.code, "HPE_INVALID_HEADER_TOKEN");
  assert.equal(err.reason, "Invalid header token");
  assert.equal(err.bytesParsed, 19);

  const overflow = createParser(HTTP_REQUEST).parser.execute(
    Buffer.from(`GET / HTTP/1.1\r\nX: ${"a".repeat(17000)}\r\n\r\n`),
  );
  assert.equal(overflow.code, "HPE_HEADER_OVERFLOW");
  assert.equal(overflow.reason, "Header overflow");

  const maxPairs = createParser(HTTP_REQUEST, { maxHeaderPairs: 4 }).parser.execute(
    Buffer.from("GET / HTTP/1.1\r\nA: 1\r\nB: 2\r\nC: 3\r\n\r\n"),
  );
  assert.equal(maxPairs.code, "HPE_HEADER_OVERFLOW");
});

test("pause/resume：暂停时 execute 返回 HPE_PAUSED，resume 后可继续", () => {
  const { parser } = createParser(HTTP_REQUEST);
  parser.pause();
  const paused = parser.execute(Buffer.from("GET / HTTP/1.1\r\n\r\n"));
  assert.ok(paused instanceof Error);
  assert.equal(paused.code, "HPE_PAUSED");
  parser.resume();
  assert.equal(parser.execute(Buffer.from("GET / HTTP/1.1\r\n\r\n")), 18);
});

test("finish：不完整请求报 HPE_INVALID_EOF_STATE；完整消息后返回 undefined", () => {
  const partial = createParser(HTTP_REQUEST).parser;
  partial.execute(Buffer.from("GET / HT"));
  const err = partial.finish();
  assert.ok(err instanceof Error);
  assert.equal(err.code, "HPE_INVALID_EOF_STATE");
  assert.equal(err.reason, "Invalid EOF state");

  const complete = createParser(HTTP_REQUEST).parser;
  complete.execute(Buffer.from("GET / HTTP/1.1\r\n\r\n"));
  assert.equal(complete.finish(), undefined);
});

test("JS 回调异常从 execute 原样抛出（Node C++ 的挂起异常语义）", () => {
  const { parser } = createParser(HTTP_REQUEST, { throwOnBody: true });
  assert.throws(
    () => parser.execute(Buffer.from("POST / HTTP/1.1\r\nContent-Length: 3\r\n\r\nabc")),
    { message: "body-throw" },
  );
});

test("consume()：没有 StreamBase 时抛诚实的平台限制错误，不返回假装成功的空实现", () => {
  const { parser } = createParser(HTTP_REQUEST);
  assert.throws(
    () => parser.consume({}),
    (error) => {
      assert.equal(error.code, "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
      assert.match(error.message, /http_parser\.consume/u);
      assert.match(error.message, /StreamBase/u);
      return true;
    },
  );
  // unconsume 在没 consume 时是 no-op（`_http_common.freeParser` 会无条件调）。
  assert.equal(parser.unconsume(), undefined);
});

test("ConnectionsList：all/idle/active/expired 语义与 Node v24 一致（http server 连接跟踪）", () => {
  const ConnectionsList = binding.ConnectionsList;
  const list = new ConnectionsList();
  const parser = new HTTPParser();
  for (let index = 0; index < 5; index += 1) {
    parser[index] = function callback() {
      return index === K_ON_HEADERS_COMPLETE ? 0 : undefined;
    };
  }
  const snapshot = () => ({
    all: list.all().length,
    idle: list.idle().length,
    active: list.active().length,
    expiredZero: list.expired(0, 0).length,
  });
  parser.initialize(HTTP_REQUEST, {}, 0, 0, list);
  assert.deepEqual(snapshot(), { all: 1, idle: 0, active: 1, expiredZero: 0 });
  parser.execute(Buffer.from("GET / HTTP/1.1\r\n\r\n"));
  // 消息完成后 parser 从 active 移到 idle（C++ 在 on_message_complete 里 Pop/Push）。
  assert.deepEqual(snapshot(), { all: 1, idle: 1, active: 0, expiredZero: 0 });
  parser.execute(Buffer.from("GET /x HTTP/1.1\r\n"));
  assert.deepEqual(snapshot(), { all: 1, idle: 0, active: 1, expiredZero: 0 });
  const started = Date.now();
  while (Date.now() - started < 5) {
    // 等待超过 headersTimeout（1ms）让 active 连接过期。
  }
  assert.equal(list.expired(1, 0).length, 1);
  assert.equal(list.active().length, 0);
  assert.deepEqual(snapshot(), { all: 1, idle: 0, active: 0, expiredZero: 0 });
});

test("execute 接受 SharedArrayBuffer 视图（浏览器 Worker 里桥接帧可能来自 SAB）", () => {
  const { parser, log } = createParser(HTTP_REQUEST);
  const request = Buffer.from("GET /sab HTTP/1.1\r\n\r\n");
  const shared = new SharedArrayBuffer(request.length);
  new Uint8Array(shared).set(request);
  assert.equal(parser.execute(new Uint8Array(shared)), request.length);
  assert.equal(callbackArgs(log, "headersComplete")[0][4], "/sab");
});

const vendor = join(import.meta.dirname, "..", "vendor");
const libIndex = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const libBytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

const runtime = createNodeRuntime({
  parts: { index: libIndex, bytes: libBytes },
  process: { version: libIndex.version, platform: process.platform },
  fs: createCapdFsHost(createHostTransport()),
});

test("_http_common.parsers：IncomingMessage 字段与宿主 Node v24 快照一致 + FreeList 复用", () => {
  const common = runtime.require("node:_http_common");
  let parser;
  for (let round = 0; round < 3; round += 1) {
    parser = common.parsers.alloc();
    parser.initialize(common.HTTPParser.REQUEST, {}, 0, 0);
    let keepAlive;
    parser.onIncoming = function onIncoming(_incoming, shouldKeepAlive) {
      keepAlive = shouldKeepAlive;
      return 0;
    };
    parser.socket = { on() {}, removeListener() {}, pause() {} };
    const request = `POST /path?q=${round} HTTP/1.1\r\nHost: ex\r\nX-Dup: a\r\nX-Dup: b\r\nContent-Length: 5\r\n\r\nhello`;
    assert.equal(parser.execute(Buffer.from(request)), request.length);
    const incoming = parser.incoming;
    assert.deepEqual(
      {
        url: incoming.url,
        method: incoming.method,
        httpVersion: incoming.httpVersion,
        major: incoming.httpVersionMajor,
        minor: incoming.httpVersionMinor,
        upgrade: incoming.upgrade,
        headers: incoming.headers,
        rawHeaders: incoming.rawHeaders,
        keepAlive,
      },
      {
        url: `/path?q=${round}`,
        method: "POST",
        httpVersion: "1.1",
        major: 1,
        minor: 1,
        upgrade: false,
        headers: { host: "ex", "x-dup": "a, b", "content-length": "5" },
        rawHeaders: ["Host", "ex", "X-Dup", "a", "X-Dup", "b", "Content-Length", "5"],
        keepAlive: true,
      },
    );
    // freeParser 走 unconsume/remove/cleanParser + FreeList；下一轮 alloc 复用同一个 parser。
    common.freeParser(parser);
  }
});

test("node:http / node:https 的真实内建模块能加载（依赖 http_parser binding）", () => {
  const http = runtime.require("node:http");
  assert.equal(typeof http.createServer, "function");
  assert.equal(http.STATUS_CODES[404], "Not Found");
  assert.equal(typeof http._connectionListener, "function");
  const https = runtime.require("node:https");
  assert.equal(typeof https.createServer, "function");
  assert.equal(typeof https.request, "function");
});

test("node:http2 能加载；真用时报诚实 unsupported（不抛 http_parser 缺 binding）", () => {
  const http2 = runtime.require("node:http2");
  assert.equal(typeof http2.connect, "function");
  assert.equal(typeof http2.createServer, "function");
  assert.equal(typeof http2.getDefaultSettings, "function");
  // 公开 constants 面就是 binding.constants（Node v24 是 240 个：nghttp2 数值 + header 字符串）。
  assert.equal(Object.keys(http2.constants).length, 240);
  assert.equal(http2.constants.NGHTTP2_SESSION_SERVER, 0);
  assert.equal(http2.constants.NGHTTP2_SETTINGS_ENABLE_PUSH, 2);
  assert.equal(http2.constants.HTTP2_HEADER_STATUS, ":status");
  // 真用：没有任何一条能"假装成功"。
  assert.throws(
    () => http2.getDefaultSettings(),
    (error) => {
      assert.equal(error.code, "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
      assert.match(error.message, /HTTP\/2/u);
      return true;
    },
  );
  assert.throws(() => http2.createServer().listen(0), {
    code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  });
});
