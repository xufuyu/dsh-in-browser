/**
 * Node timer 的 ref/unref 语义：Node 的 `node:timers` 走 binding 的 `toggleTimerRef`，
 * 这里验证它真的驱动 activity（不是只有全局 setTimeout 的包装层在计数）。
 * 必须与真 Node 一致：ref timer 归零后立即退出，否则 keep-alive 调度器 timer 会把进程挂住。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createActivityTracker } from "../src/activity.ts";
import { createNodeRuntime } from "../src/index.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));
const activity = createActivityTracker();
const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform },
  activity,
});
const timers = runtime.require("node:timers");

test("node:timers 的 setTimeout：ref 时活动，unref 后归零，ref 后回来", () => {
  const timer = timers.setTimeout(() => {}, 60_000);
  assert.equal(timer.hasRef(), true);
  assert.equal(activity.isActive(), true);
  timer.unref();
  assert.equal(timer.hasRef(), false);
  assert.equal(activity.isActive(), false);
  timer.ref();
  assert.equal(activity.isActive(), true);
  timers.clearTimeout(timer);
  assert.equal(activity.isActive(), false);
});

test("node:timers 的 setInterval：clear 后释放；重复 unref/ref 幂等", () => {
  const timer = timers.setInterval(() => {}, 60_000);
  assert.equal(activity.isActive(), true);
  timer.unref();
  timer.unref();
  assert.equal(activity.isActive(), false);
  timer.ref();
  timer.ref();
  assert.equal(activity.isActive(), true);
  timers.clearInterval(timer);
  assert.equal(activity.isActive(), false);
});
