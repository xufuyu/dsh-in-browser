/**
 * `internalBinding('http_parser')` 的行为对照用例表。
 * 同一份 `CASES` + `runAll()` 在钉住的 Node 24 与我们的 JS 假面上各跑一遍再逐条 diff：
 * C++ 绑定的契约面是一串回调（顺序、参数、返回值、错误对象），整串相等才算对齐。
 */

const CALLBACK_NAMES = [
  "messageBegin",
  "headers",
  "headersComplete",
  "body",
  "messageComplete",
  "execute",
  "timeout",
];

function makeHeaders(count, url = "/") {
  let request = `GET ${url} HTTP/1.1\r\nHost: h\r\n`;
  for (let i = 0; i < count; i += 1) request += `X-${i}: v${i}\r\n`;
  return `${request}\r\n`;
}

export const CASES = [
  { name: "get-simple", type: 1, steps: ["GET /hello?x=1 HTTP/1.1\r\nHost: example.com\r\n\r\n"] },
  {
    name: "get-duplicate-headers",
    type: 1,
    steps: ["GET / HTTP/1.1\r\nHost: h\r\nX-Dup: a\r\nX-Dup: b\r\n\r\n"],
  },
  {
    name: "post-content-length",
    type: 1,
    steps: ["POST /u HTTP/1.1\r\nHost: h\r\nContent-Length: 5\r\n\r\nhello"],
  },
  {
    name: "post-content-length-split",
    type: 1,
    steps: ["POST /u HTTP/1.1\r\nContent-Length: 5\r\n\r\nhe", "llo"],
  },
  { name: "post-zero-length", type: 1, steps: ["POST /u HTTP/1.1\r\nContent-Length: 0\r\n\r\n"] },
  {
    name: "chunked",
    type: 1,
    steps: [
      "POST /u HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nWiki\r\n5\r\npedia\r\n0\r\n\r\n",
    ],
  },
  {
    name: "chunked-split",
    type: 1,
    steps: ["POST /u HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nWi", "ki\r\n0\r\n\r\n"],
  },
  {
    name: "chunked-trailers",
    type: 1,
    steps: [
      "POST /u HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n0\r\nX-Trailer: t\r\n\r\n",
    ],
  },
  { name: "http10", type: 1, steps: ["GET / HTTP/1.0\r\n\r\n"] },
  {
    name: "http10-keepalive",
    type: 1,
    steps: ["GET / HTTP/1.0\r\nConnection: keep-alive\r\n\r\n"],
  },
  { name: "http11-close", type: 1, steps: ["GET / HTTP/1.1\r\nConnection: close\r\n\r\n"] },
  {
    name: "pipelined",
    type: 1,
    steps: [
      "GET /a HTTP/1.1\r\nHost: h\r\n\r\nPOST /b HTTP/1.1\r\nHost: h\r\nContent-Length: 2\r\n\r\nhi",
    ],
  },
  {
    name: "fragmented-request-line",
    type: 1,
    steps: ["GET /abc HT", "TP/1.1\r\nHost: ex", "ample.com\r\nX: y\r\n\r\n"],
  },
  {
    name: "header-value-split",
    type: 1,
    steps: ["GET / HTTP/1.1\r\nX-A: hel", "lo world\r\n\r\n"],
  },
  { name: "flush-33-headers", type: 1, steps: [makeHeaders(33)] },
  { name: "flush-34-headers", type: 1, steps: [makeHeaders(34)] },
  {
    name: "flush-then-pipelined",
    type: 1,
    steps: [makeHeaders(33).replace("\r\n\r\n", "\r\n\r\nGET /b HTTP/1.1\r\nHost: h\r\n\r\n")],
  },
  { name: "ows-trim", type: 1, steps: ["GET / HTTP/1.1\r\nX-A: v1  \t\r\nX-B:  v2\r\n\r\n"] },
  {
    name: "latin1-url",
    type: 1,
    steps: ["GET /caf\u00e9 HTTP/1.1\r\nX-Raw: \u00e9\u00e8\r\n\r\n"],
  },
  { name: "response-status", type: 2, steps: ["HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi"] },
  {
    name: "response-chunked-trailers",
    type: 2,
    steps: ["HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n0\r\nX-T: v\r\n\r\n"],
  },
  { name: "response-no-reason", type: 2, steps: ["HTTP/1.1 200\r\nContent-Length: 0\r\n\r\n"] },
  {
    name: "response-100-then-200",
    type: 2,
    steps: ["HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"],
  },
  { name: "response-204", type: 2, steps: ["HTTP/1.1 204 No Content\r\n\r\n"] },
  {
    name: "upgrade-connect-hc2",
    type: 1,
    hcReturn: 2,
    steps: ["CONNECT a:443 HTTP/1.1\r\nHost: a:443\r\n\r\nBODYHEAD"],
  },
  {
    name: "upgrade-header",
    type: 1,
    steps: ["GET /ws HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nEXTRA"],
  },
  { name: "h2-pri", type: 1, steps: ["PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"] },
  {
    name: "hc-return-1",
    type: 1,
    hcReturn: 1,
    steps: ["POST / HTTP/1.1\r\nContent-Length: 3\r\n\r\nabcGET /next HTTP/1.1\r\n\r\n"],
  },
  { name: "hc-return-21", type: 1, hcReturn: 21, steps: ["GET / HTTP/1.1\r\n\r\n"] },
  { name: "pause-before-execute", type: 1, pauseBefore: true, steps: ["GET / HTTP/1.1\r\n\r\n"] },
  {
    name: "body-throw",
    type: 1,
    throwOnBody: true,
    steps: ["POST / HTTP/1.1\r\nContent-Length: 3\r\n\r\nabc"],
  },
  { name: "error-bad-method", type: 1, steps: ["BOGUS / HTTP/1.1\r\n\r\n"] },
  { name: "error-bad-header-token", type: 1, steps: ["GET / HTTP/1.1\r\nBad Header: x\r\n\r\n"] },
  {
    name: "error-bad-content-length",
    type: 1,
    steps: ["POST / HTTP/1.1\r\nContent-Length: x\r\n\r\n"],
  },
  {
    name: "error-bad-chunk",
    type: 1,
    steps: ["POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\nZZ\r\n"],
  },
  {
    name: "error-header-overflow",
    type: 1,
    steps: [`GET / HTTP/1.1\r\nX: ${"a".repeat(17000)}\r\n\r\n`],
  },
  {
    name: "error-max-pairs",
    type: 1,
    maxHeaderPairs: 4,
    steps: ["GET / HTTP/1.1\r\nA: 1\r\nB: 2\r\nC: 3\r\n\r\n"],
  },
  {
    name: "error-cl-and-te",
    type: 1,
    steps: ["POST / HTTP/1.1\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n"],
  },
  { name: "error-bad-te", type: 1, steps: ["POST / HTTP/1.1\r\nTransfer-Encoding: gzip\r\n\r\n"] },
  { name: "finish-partial", type: 1, finish: true, steps: ["GET / HT"] },
  { name: "finish-after-message", type: 1, finish: true, steps: ["GET / HTTP/1.1\r\n\r\n"] },
  { name: "uint8-input", type: 1, asUint8Array: true, steps: ["GET / HTTP/1.1\r\n\r\n"] },
];

function normalizeValue(value) {
  if (value === undefined) return { undefined: true };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { bytes: Buffer.from(value).toString("latin1") };
  }
  if (Array.isArray(value)) return value.map(normalizeValue);
  return value;
}

function normalizeResult(result) {
  if (result === undefined) return { value: "undefined" };
  if (typeof result === "number") return { value: result };
  if (result instanceof Error) {
    const code = result.code;
    // HPE_PAUSED* 的 bytesParsed 在 C++ 里是 `error_pos - data` 的指针残留（上游行为，
    // 值本身没有语义）；我们的假面给 0，所以这一类不参与比较。
    const pausedOnly = typeof code === "string" && code.startsWith("HPE_PAUSED");
    return {
      error: {
        code,
        reason: result.reason,
        bytesParsed: pausedOnly ? "ignored" : result.bytesParsed,
        message: result.message,
      },
    };
  }
  return { value: String(result) };
}

/**
 * 用给定的 `HTTPParser` 构造器重放全部 case，返回归一化 trace。
 * `HTTPParser` 既可以是真 Node 的 binding 类，也可以是我们假面的类。
 */
export function runAll(HTTPParser) {
  const out = [];
  for (const testCase of CASES) {
    const parser = new HTTPParser();
    const log = [];
    for (let index = 0; index < 7; index += 1) {
      parser[index] = function callback(...args) {
        log.push([CALLBACK_NAMES[index], args.map(normalizeValue)]);
        if (index === 2 && testCase.hcReturn !== undefined) return testCase.hcReturn;
        if (index === 3 && testCase.throwOnBody === true) throw new Error("body-throw");
        return undefined;
      };
    }
    if (testCase.maxHeaderPairs !== undefined) parser.maxHeaderPairs = testCase.maxHeaderPairs;
    parser.initialize(testCase.type, {}, testCase.maxHeaderSize ?? 0, 0);
    if (testCase.pauseBefore === true) parser.pause();
    const results = [];
    for (const step of testCase.steps) {
      const raw = Buffer.from(step, "latin1");
      const input = testCase.asUint8Array === true ? new Uint8Array(raw) : raw;
      try {
        results.push(normalizeResult(parser.execute(input)));
      } catch (error) {
        results.push({ threw: error.message });
      }
    }
    if (testCase.finish === true) {
      try {
        results.push(normalizeResult(parser.finish()));
      } catch (error) {
        results.push({ threw: error.message });
      }
    }
    parser.close();
    out.push({ name: testCase.name, log, results });
  }
  return out;
}
