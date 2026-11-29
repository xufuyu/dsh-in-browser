/**
 * `node:timers/promises` 的事件循环阶段：`setImmediate()` / `scheduler.yield()` 必须 settle。
 * Node 的 `internal/timers` 只维护 JS 队列，"Immediate 在当前宏任务之后执行"由 libuv 的 check
 * 阶段驱动；JS-only 运行时不接这两个阶段，Promise 会静默永不 resolve（无异常、无日志）。
 * 用例用与生产同构的 `createAuditRuntime()`，并挂超时看门狗。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createAuditRuntime } from "./lib/binding-audit.mjs";

/** 看门狗：挂起时给出"阶段没被驱动"的明确失败，而不是让 node --test 一直等。 */
const withWatchdog = (promise, label, ms = 3000) =>
  Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(
        () =>
          reject(
            new Error(
              `${label}: did not settle within ${String(ms)} ms (timer/immediate phase not driven)`,
            ),
          ),
        ms,
      );
    }),
  ]);

const runtimeWithTimers = (t) => {
  const audited = createAuditRuntime();
  t.after(() => audited.dispose());
  return { audited, runtime: audited.runtime };
};

test("node:timers/promises：setImmediate / scheduler.yield 会 settle", async (t) => {
  const { runtime } = runtimeWithTimers(t);
  const timers = runtime.require("node:timers/promises");
  assert.equal(typeof timers.setImmediate, "function");
  assert.equal(
    typeof timers.scheduler?.yield,
    "function",
    "Node 24 的 timers/promises 应带 scheduler",
  );

  const values = await withWatchdog(
    Promise.all([
      timers.setImmediate("immediate-value"),
      timers.scheduler.yield().then(() => "yielded"),
    ]),
    "timers/promises.setImmediate + scheduler.yield",
  );
  assert.deepEqual(values, ["immediate-value", "yielded"]);
});

test("node:timers/promises：setTimeout 按延时才 resolve（不是立刻）", async (t) => {
  const { runtime } = runtimeWithTimers(t);
  const timers = runtime.require("node:timers/promises");
  const started = Date.now();
  await withWatchdog(timers.setTimeout(25, "later"), "timers/promises.setTimeout", 4000);
  const elapsed = Date.now() - started;
  assert.ok(
    elapsed >= 10,
    `setTimeout(25) 只等了 ${String(elapsed)} ms（应该 ≥10ms，否则 processTimers 的 now/重排有问题）`,
  );
});

test("node:timers：setImmediate 回调会执行（内部 Immediate 队列同样依赖 check 阶段）", async (t) => {
  const { runtime } = runtimeWithTimers(t);
  const timers = runtime.require("node:timers");
  const order = [];
  const done = new Promise((resolve) => {
    timers.setImmediate(() => {
      order.push("immediate");
      resolve();
    });
  });
  await withWatchdog(done, "node:timers.setImmediate");
  assert.deepEqual(order, ["immediate"]);
});

test("定时器阶段接线成功（诊断位）", async (t) => {
  runtimeWithTimers(t);
  const diagnostics = globalThis.__dshwebTimerPhases;
  assert.equal(
    diagnostics?.installed,
    true,
    `installTimerPhases 未成功：${String(diagnostics?.error ?? "unknown")}`,
  );
});
