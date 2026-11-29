/**
 * 通用启动原语：抓启动 URL、cookie jar、进程输出适配。
 * 用例覆盖日志形状（多行、ANSI、chunk 切分、伪地址/伪 token）与 cookie 的域/路径/过期语义。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  CookieJar,
  captureServerUrl,
  createLaunchedProcess,
  createServerUrlCapture,
} from "../src/app-launcher.ts";

const encoder = new TextEncoder();
const ESC = "\u001b";

test("captureServerUrl：多行日志里抓第一个本机启动 URL（ANSI 已剥掉）", () => {
  const text = [
    "dsh starting…",
    `${ESC}[32mstartup: http://127.0.0.1:3080/?token=abc123${ESC}[0m`,
    "later noise http://127.0.0.1:9999/?token=should-not-win",
  ].join("\n");
  assert.deepEqual(captureServerUrl(text), {
    url: "http://127.0.0.1:3080/?token=abc123",
    origin: "http://127.0.0.1:3080",
    port: 3080,
    token: "abc123",
  });
});

test("captureServerUrl：ANSI 正好插在 URL 中间也能拼回来", () => {
  const text = `ready: http://127.0.0.1${ESC}[1m:3080/${ESC}[0m?token=split`;
  assert.equal(captureServerUrl(text)?.url, "http://127.0.0.1:3080/?token=split");
});

test("captureServerUrl：没有 token / token 为空 / 非根路径都不是启动 URL", () => {
  assert.equal(captureServerUrl("visit http://127.0.0.1:3080/ when ready"), undefined);
  assert.equal(captureServerUrl("http://127.0.0.1:3080/?token="), undefined);
  assert.equal(captureServerUrl("http://127.0.0.1:3080/health?token=abc"), undefined);
});

test("captureServerUrl：伪造地址/伪造 token 不被采纳", () => {
  // 后缀攻击：127.0.0.1 只是更长主机名的一部分。
  assert.equal(captureServerUrl("http://127.0.0.1:3080.evil.com/?token=abc"), undefined);
  // 外部 host：不能拿日志里的地址当连接目标。
  assert.equal(captureServerUrl("http://evil.com:3080/?token=abc"), undefined);
  // userinfo 伪装：真正的 host 是 evil.com（"127.0.0.1" 只是用户名）。
  assert.equal(captureServerUrl("http://127.0.0.1:9x@evil.com/?token=abc"), undefined);
  // token 是 HTML/空白片段 → 不是不透明 token。
  assert.equal(captureServerUrl("http://127.0.0.1:3080/?token=%3Cscript%3E"), undefined);
  assert.equal(captureServerUrl('http://127.0.0.1:3080/?token="x y"'), undefined);
});

test("captureServerUrl：多查询参数/末尾标点/未写端口", () => {
  assert.equal(captureServerUrl("http://127.0.0.1:3080/?a=1&token=abc&b=2").token, "abc");
  // 日志里 URL 后面跟逗号：逗号不属于 token。
  assert.equal(
    captureServerUrl("dsh web: http://127.0.0.1:3080/?token=abc, then wait").token,
    "abc",
  );
  // 未写端口按 scheme 取默认端口。
  assert.deepEqual(captureServerUrl("http://127.0.0.1/?token=x"), {
    url: "http://127.0.0.1/?token=x",
    origin: "http://127.0.0.1",
    port: 80,
    token: "x",
  });
});

test("createServerUrlCapture：chunk 在任意位置切分都能命中，命中后保持同一结果", () => {
  const capture = createServerUrlCapture();
  assert.equal(capture.push("starting…\nprefix http://127.0.0."), undefined);
  assert.equal(capture.push("1:3080/?tok"), undefined);
  assert.equal(capture.url, undefined);
  const hit = capture.push("en=abc123\r\nmore");
  assert.equal(hit?.token, "abc123");
  assert.equal(hit?.port, 3080);
  assert.equal(capture.url, hit);
  // 命中后再喂别的 URL 不改口（启动地址只会有一个）。
  assert.equal(capture.push("http://127.0.0.1:9999/?token=other"), hit);
  capture.reset();
  assert.equal(capture.url, undefined);
});

test("captureServerUrl 也能直接吃进程句柄/字节", () => {
  const text = "boot: http://127.0.0.1:4321/?token=from-process\n";
  assert.equal(captureServerUrl(encoder.encode(text))?.port, 4321);
  assert.equal(captureServerUrl({ stdout: () => text })?.token, "from-process");
});

test("CookieJar：按 authority 存 Set-Cookie 并回放 Cookie", () => {
  const jar = new CookieJar();
  jar.store("127.0.0.1:3080", "sid=abc; Path=/; HttpOnly; SameSite=Lax");
  assert.equal(jar.cookieHeader("127.0.0.1:3080"), "sid=abc");
  // cookie 不按端口隔离（RFC 6265）；换 host 才隔离。
  assert.equal(jar.cookieHeader("127.0.0.2:3080"), undefined);
  // authority 也可以带 scheme。
  assert.equal(jar.cookieHeader("http://127.0.0.1:3080"), "sid=abc");
});

test("CookieJar：多域隔离；Domain 属性覆盖子域，host-only 不覆盖子域", () => {
  const jar = new CookieJar();
  jar.store("a.example.com", "hostonly=1");
  jar.store("b.example.com", "b=2");
  assert.equal(jar.cookieHeader("a.example.com"), "hostonly=1");
  assert.equal(jar.cookieHeader("b.example.com"), "b=2");
  assert.equal(jar.cookieHeader("c.example.com"), undefined);

  jar.store("a.example.com", "shared=1; Domain=.example.com");
  assert.equal(jar.cookieHeader("a.example.com"), "hostonly=1; shared=1");
  assert.equal(jar.cookieHeader("sub.a.example.com"), "shared=1");
  assert.equal(jar.cookieHeader("example.com"), "shared=1");
});

test("CookieJar：同 (domain,path,name) 覆盖，不同 path 并存且长路径先回放", () => {
  const jar = new CookieJar();
  jar.store("h.example:80", "p=root; Path=/");
  jar.store("h.example:80", "p=app; Path=/app");
  jar.store("h.example:80", "p=root2; Path=/");
  assert.equal(jar.cookieHeader("h.example:80", { path: "/app/x" }), "p=app; p=root2");
  assert.equal(jar.cookieHeader("h.example:80", { path: "/other" }), "p=root2");
});

test("CookieJar：Max-Age/Expires 过期后不回放，并清理", () => {
  let now = 1_000_000;
  const jar = new CookieJar({ now: () => now });
  jar.store("h:80", "clock=1; Max-Age=60");
  assert.equal(jar.cookieHeader("h:80"), "clock=1");
  now += 61_000;
  assert.equal(jar.cookieHeader("h:80"), undefined);
  assert.equal(jar.size, 0, "过期 cookie 在读取时被清掉");

  // 已过期的 Expires 直接不存。
  assert.equal(jar.store("h:80", "old=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT"), undefined);
  assert.equal(jar.cookieHeader("h:80"), undefined);
  // Max-Age=0 删除已有 cookie。
  jar.store("h:80", "alive=1");
  assert.equal(jar.cookieHeader("h:80"), "alive=1");
  jar.store("h:80", "alive=; Max-Age=0");
  assert.equal(jar.cookieHeader("h:80"), undefined);
});

test("CookieJar：Secure 只在 https（或显式 secure 请求）上回放；域不匹配的 Set-Cookie 丢弃", () => {
  const jar = new CookieJar();
  jar.store("h.example:80", "sec=1; Secure");
  assert.equal(jar.cookieHeader("h.example:80"), undefined);
  assert.equal(jar.cookieHeader("h.example:80", { secure: true }), "sec=1");
  assert.equal(jar.cookieHeader("https://h.example:443"), "sec=1");

  assert.equal(jar.store("h.example:80", "evil=1; Domain=other.example"), undefined);
  assert.equal(jar.cookieHeader("h.example:80"), undefined);
});

test("CookieJar：未写 Path 时按请求路径推导默认路径；值里的 = / 原样回放", () => {
  const jar = new CookieJar();
  jar.store("h:80", "token=v1.abc.def", "/app/x");
  assert.equal(jar.cookieHeader("h:80", { path: "/app/y" }), "token=v1.abc.def");
  assert.equal(jar.cookieHeader("h:80", { path: "/other" }), undefined);

  const jar2 = new CookieJar();
  jar2.store("h:80", "kv=a=b=c");
  assert.equal(jar2.cookieHeader("h:80"), "kv=a=b=c");
  jar2.clear();
  assert.equal(jar2.cookieHeader("h:80"), undefined);
});

const createFakeProcessSource = () => {
  const stdoutListeners = new Set();
  const stderrListeners = new Set();
  const kills = [];
  let settleExit;
  const exited = new Promise((resolve) => {
    settleExit = resolve;
  });
  const source = {
    pid: 4321,
    onStdout: (listener) => {
      stdoutListeners.add(listener);
      return () => stdoutListeners.delete(listener);
    },
    onStderr: (listener) => {
      stderrListeners.add(listener);
      return () => stderrListeners.delete(listener);
    },
    exited,
    kill: (signal) => kills.push(signal),
  };
  return {
    source,
    kills,
    pushStdout: (text) => {
      for (const listener of stdoutListeners) listener(encoder.encode(text));
    },
    pushStderr: (text) => {
      for (const listener of stderrListeners) listener(encoder.encode(text));
    },
    exit: (status) => settleExit(status),
  };
};

test("createLaunchedProcess：逐行输出（跨 chunk 半行拼接）+ stdout/stderr 文本", async () => {
  const fake = createFakeProcessSource();
  const processHandle = createLaunchedProcess(fake.source, { id: "app" });
  const lines = [];
  const unsubscribe = processHandle.onLine((line, stream) => lines.push(`${stream}:${line}`));

  fake.pushStdout("first line\nsecond ");
  fake.pushStdout("line\r\nthird");
  fake.pushStderr("warn: oops\n");
  assert.deepEqual(lines, ["stdout:first line", "stdout:second line", "stderr:warn: oops"]);
  assert.equal(processHandle.stdout(), "first line\nsecond line\r\nthird");
  assert.equal(processHandle.stderr(), "warn: oops\n");
  assert.equal(processHandle.id, "app");
  assert.equal(processHandle.pid, 4321);

  unsubscribe();
  fake.pushStdout("ignored\n");
  assert.equal(lines.length, 3);

  // 退出时最后一行没有 \n 也要补一次。
  const bootLines = [];
  processHandle.onLine((line) => bootLines.push(line));
  fake.pushStdout("last-fragment");
  fake.exit({ code: 0, signal: null });
  assert.deepEqual(await processHandle.waitExit(), { code: 0, signal: null });
  assert.deepEqual(bootLines, ["last-fragment"]);
});

test("createLaunchedProcess：输出保留尾部有上限；kill 转发信号", async () => {
  const fake = createFakeProcessSource();
  const processHandle = createLaunchedProcess(fake.source, { id: "app", outputLimitChars: 16 });
  fake.pushStdout("0123456789abcdefghij");
  assert.equal(processHandle.stdout(), "456789abcdefghij");
  processHandle.kill();
  processHandle.kill("SIGKILL");
  assert.deepEqual(fake.kills, ["SIGTERM", "SIGKILL"]);
  fake.exit({ code: null, signal: "SIGTERM" });
  assert.deepEqual(await processHandle.waitExit(), { code: null, signal: "SIGTERM" });
});
