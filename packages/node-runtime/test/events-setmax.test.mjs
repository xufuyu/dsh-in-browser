/**
 * `node:events.setMaxListeners(n, ...targets)` 的 Node 语义在浏览器里会撞类：
 * execa 10 每次 spawn 都传 `AbortController.signal`（浏览器原生 EventTarget），Node 的
 * `events` 只认带 `Symbol.for("nodejs.event_target")` 的 Node EventTarget，于是抛
 * `ERR_INVALID_ARG_TYPE` —— plugin-manager 的 `pnpm view` 检查就死在这里。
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

const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform },
  fs: createCapdFsHost(createHostTransport()),
});
const events = runtime.require("node:events");

test("setMaxListeners 接受浏览器 AbortSignal（execa spawn 的 cancelSignal）", () => {
  const controller = new AbortController();
  assert.doesNotThrow(() => events.setMaxListeners(Infinity, controller.signal));
});

test("setMaxListeners 仍按 Node 语义设置 EventEmitter 的上限", () => {
  const emitter = new events.EventEmitter();
  events.setMaxListeners(7, emitter);
  assert.equal(emitter.getMaxListeners(), 7);
});

test("非法 target 仍然报 Node 的错误（不把任何对象都当 EventTarget）", () => {
  assert.throws(
    () => events.setMaxListeners(Infinity, {}),
    (error) => error.code === "ERR_INVALID_ARG_TYPE",
  );
});
