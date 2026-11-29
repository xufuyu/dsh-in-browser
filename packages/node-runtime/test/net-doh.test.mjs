/**
 * DoH 解析器单测：JSON 形状、缓存、负缓存、in-flight 去重、超时/NXDOMAIN、IP 字面量。
 * 不访问真实网络（fetch 全部注入）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createDohResolver } from "../src/net/doh.ts";

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/dns-json" },
  });

test("resolve：Google/AliDNS 同形 JSON，取 A 记录并忽略 CNAME", async () => {
  const calls = [];
  const resolver = createDohResolver({
    endpoint: "https://dns.example/resolve?existing=1",
    fetch: async (url) => {
      calls.push(String(url));
      return jsonResponse({
        Status: 0,
        Answer: [
          { name: "example.com.", type: 5, TTL: 30, data: "cdn.example.com." },
          { name: "example.com.", type: 1, TTL: 30, data: "93.184.216.34" },
          { name: "example.com.", type: 1, TTL: 20, data: "93.184.216.35" },
        ],
      });
    },
  });
  assert.deepEqual(await resolver.resolve("Example.COM."), ["93.184.216.34", "93.184.216.35"]);
  const parsed = new URL(calls[0]);
  assert.equal(parsed.origin + parsed.pathname, "https://dns.example/resolve");
  assert.equal(parsed.searchParams.get("name"), "example.com");
  assert.equal(parsed.searchParams.get("type"), "A");
  assert.equal(parsed.searchParams.get("existing"), "1");
});

test("缓存：TTL 内不重复请求，命中后返回副本；maxTtlMs 截断", async () => {
  let calls = 0;
  let now = 1_000;
  const resolver = createDohResolver({
    endpoint: "https://dns.example/resolve",
    fetch: async () => {
      calls += 1;
      return jsonResponse({ Status: 0, Answer: [{ type: 1, TTL: 300, data: "1.2.3.4" }] });
    },
    now: () => now,
  });
  const first = await resolver.resolve("a.test");
  const second = await resolver.resolve("a.test");
  assert.equal(calls, 1);
  assert.deepEqual(second, first);
  first.push("9.9.9.9");
  assert.deepEqual(await resolver.resolve("a.test"), ["1.2.3.4"], "缓存不能被调用方改动");
  now += 61_000;
  await resolver.resolve("a.test");
  assert.equal(calls, 2, "超过 maxTtlMs 后应重新查询");
});

test("NXDOMAIN：Status=3 → ENOTFOUND，并进负缓存", async () => {
  let calls = 0;
  let now = 1_000;
  const resolver = createDohResolver({
    endpoint: "https://dns.example/resolve",
    fetch: async () => {
      calls += 1;
      return jsonResponse({ Status: 3 });
    },
    now: () => now,
  });
  await assert.rejects(resolver.resolve("missing.test"), (error) => error.code === "ENOTFOUND");
  await assert.rejects(resolver.resolve("missing.test"), (error) => error.code === "ENOTFOUND");
  assert.equal(calls, 1, "负缓存期内不应重复请求");
  now += 6_000;
  await assert.rejects(resolver.resolve("missing.test"), (error) => error.code === "ENOTFOUND");
  assert.equal(calls, 2);
});

test("无 A 记录（只有 CNAME/AAAA）→ ENOTFOUND", async () => {
  const resolver = createDohResolver({
    endpoint: "https://dns.example/resolve",
    fetch: async () =>
      jsonResponse({
        Status: 0,
        Answer: [
          { type: 5, data: "x.test" },
          { type: 28, data: "2001:db8::1" },
        ],
      }),
  });
  await assert.rejects(resolver.resolve("x.test"), (error) => error.code === "ENOTFOUND");
});

test("HTTP 错误/坏 JSON/超时 → EAI_AGAIN", async () => {
  const http = createDohResolver({
    endpoint: "https://dns.example/resolve",
    fetch: async () => new Response("nope", { status: 500 }),
  });
  await assert.rejects(http.resolve("a.test"), (error) => error.code === "EAI_AGAIN");

  const bad = createDohResolver({
    endpoint: "https://dns.example/resolve",
    fetch: async () => new Response("{", { status: 200 }),
  });
  await assert.rejects(bad.resolve("a.test"), (error) => error.code === "EAI_AGAIN");

  const slow = createDohResolver({
    endpoint: "https://dns.example/resolve",
    timeoutMs: 20,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      }),
  });
  await assert.rejects(slow.resolve("a.test"), (error) => error.code === "EAI_AGAIN");
});

test("in-flight 去重：并发 resolve 同一域名只发一次", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const resolver = createDohResolver({
    endpoint: "https://dns.example/resolve",
    fetch: async () => {
      calls += 1;
      await gate;
      return jsonResponse({ Status: 0, Answer: [{ type: 1, TTL: 60, data: "5.6.7.8" }] });
    },
  });
  const pending = [
    resolver.resolve("same.test"),
    resolver.resolve("same.test"),
    resolver.resolve("same.test"),
  ];
  release();
  const results = await Promise.all(pending);
  assert.equal(calls, 1);
  assert.deepEqual(results[0], ["5.6.7.8"]);
  assert.deepEqual(results[1], ["5.6.7.8"]);
});

test("IP 字面量原样返回，不查 DoH；空主机名 EINVAL", async () => {
  let calls = 0;
  const resolver = createDohResolver({
    endpoint: "https://dns.example/resolve",
    fetch: async () => {
      calls += 1;
      return jsonResponse({ Status: 0, Answer: [] });
    },
  });
  assert.deepEqual(await resolver.resolve("8.8.4.4"), ["8.8.4.4"]);
  assert.equal(calls, 0);
  await assert.rejects(resolver.resolve("   "), (error) => error.code === "EINVAL");
});

test("缓存上限：超过 maxEntries 时淘汰最老条目", async () => {
  let calls = 0;
  const resolver = createDohResolver({
    endpoint: "https://dns.example/resolve",
    maxEntries: 2,
    fetch: async (url) => {
      calls += 1;
      const host = new URL(String(url)).searchParams.get("name");
      return jsonResponse({
        Status: 0,
        Answer: [{ type: 1, TTL: 60, data: `1.2.3.${String(calls)}` }],
      });
    },
  });
  await resolver.resolve("one.test");
  await resolver.resolve("two.test");
  await resolver.resolve("three.test");
  assert.equal(calls, 3);
  // one 已被淘汰；再查会重新请求。
  await resolver.resolve("one.test");
  assert.equal(calls, 4);
});
