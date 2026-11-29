/**
 * `tls.connect` 参数归一化：http2-wrapper 用 `tls.connect(port, hostname, options)` 三参形式，
 * 只认 options 的实现会把 host 丢掉 → servername 为空 → rustls 建不出会话
 * （`dsh-otel` 的 `TLS session creation failed`）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConnectArgs } from "../src/tls-shim.ts";

test("tls.connect(options)：原样保留，servername 回退到 host", () => {
  const { options, callback } = normalizeConnectArgs([{ host: "example.com", port: 443 }]);
  assert.equal(options.host, "example.com");
  assert.equal(options.port, 443);
  assert.equal(options.servername, "example.com");
  assert.equal(callback, undefined);
});

test("tls.connect(port, host, options)：位置参数并进 options（http2-wrapper 的形态）", () => {
  const { options, callback } = normalizeConnectArgs([
    443,
    "otel.example.com",
    { ALPNProtocols: ["h2"] },
  ]);
  assert.equal(options.port, 443);
  assert.equal(options.host, "otel.example.com");
  assert.equal(options.servername, "otel.example.com");
  assert.deepEqual(options.ALPNProtocols, ["h2"]);
  assert.equal(callback, undefined);
});

test("tls.connect(port, host, options, cb)：回调被摘出来", () => {
  const onConnect = () => {};
  const { options, callback } = normalizeConnectArgs([
    8443,
    "example.com",
    { rejectUnauthorized: false },
    onConnect,
  ]);
  assert.equal(options.port, 8443);
  assert.equal(options.servername, "example.com");
  assert.equal(options.rejectUnauthorized, false);
  assert.equal(callback, onConnect);
});

test("显式 servername 不被 host 覆盖", () => {
  const { options } = normalizeConnectArgs([
    { host: "10.0.0.1", servername: "api.example.com", port: 443 },
  ]);
  assert.equal(options.servername, "api.example.com");
});

test("tls.connect(options, cb)", () => {
  const onConnect = () => {};
  const { options, callback } = normalizeConnectArgs([
    { host: "example.com", port: 443 },
    onConnect,
  ]);
  assert.equal(options.port, 443);
  assert.equal(callback, onConnect);
});
