/**
 * 线程 `process` 的语义：同进程身份、独立线程身份、env 合并副本、exit 只退线程。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  ThreadExitSignal,
  createThreadProcess,
  serializeThreadEnvironment,
} from "../src/thread-environment.ts";

const source = () => ({
  pid: 42,
  ppid: 7,
  platform: "linux",
  arch: "arm64",
  versions: { node: "24.22.3" },
  env: { DSH_HOME: "/data/dshhome", HOME: "/data/dshhome", KEEP: "1" },
  argv: ["/usr/bin/node", "/opt/dsh/bin.js"],
  execArgv: [],
  release: { name: "node" },
  features: { worker_threads: true },
  cwd: () => "/data/work",
  chdir: (directory) => {
    throw Object.assign(new Error(`chdir ${directory} should be delegated`), { code: "EINVAL" });
  },
});

test("线程与主运行时同 pid，但 threadId/isMainThread 是线程身份", () => {
  const process = createThreadProcess({ source: source(), threadId: 2 });
  assert.equal(process.pid, 42);
  assert.equal(process.ppid, 7);
  assert.equal(process.threadId, 2);
  assert.equal(process.isMainThread, false);
  assert.equal(process.platform, "linux");
  assert.equal(process.arch, "arm64");
  assert.equal(process.versions.node, "24.22.3");
  assert.equal(process.cwd(), "/data/work");
});

test("env 是合并后的副本：线程覆盖生效，改线程 env 不影响父运行时", () => {
  const parent = source();
  const process = createThreadProcess({
    source: parent,
    threadId: 3,
    envOverrides: { DSH_HOME: "/data/thread-home", NEW: "x" },
  });
  assert.equal(process.env.DSH_HOME, "/data/thread-home");
  assert.equal(process.env.HOME, "/data/dshhome");
  assert.equal(process.env.NEW, "x");
  process.env.KEEP = "2";
  assert.equal(parent.env.KEEP, "1", "线程 env 必须是副本");
});

test("execArgv：线程可覆盖，argv 继承", () => {
  const process = createThreadProcess({
    source: source(),
    threadId: 4,
    execArgv: ["--no-warnings"],
  });
  assert.deepEqual(process.execArgv, ["--no-warnings"]);
  assert.deepEqual(process.argv, ["/usr/bin/node", "/opt/dsh/bin.js"]);
});

test("exit 只抛线程退出信号，绝不调用进程级 exit", () => {
  const process = createThreadProcess({ source: source(), threadId: 5 });
  assert.throws(
    () => process.exit(3),
    (error) => error instanceof ThreadExitSignal && error.code === 3,
  );
  assert.throws(
    () => process.exit(),
    (error) => error.code === 0,
  );
});

test("非法来源/线程号必须 EINVAL（不猜默认值）", () => {
  const bad = [{ threadId: 0 }, { threadId: -1 }, { threadId: 1.5 }];
  for (const variant of bad) {
    assert.throws(
      () => createThreadProcess({ source: source(), threadId: variant.threadId }),
      (error) => error.code === "EINVAL",
    );
  }
  assert.throws(
    () => createThreadProcess({ source: { ...source(), pid: 0 }, threadId: 1 }),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () => createThreadProcess({ source: { ...source(), cwd: undefined }, threadId: 1 }),
    (error) => error.code === "EINVAL",
  );
});

test("serializeThreadEnvironment：cwd 必须是绝对 guest 路径、pid 正整数", () => {
  const good = serializeThreadEnvironment({
    cwd: "/data/work",
    env: { A: "1" },
    execArgv: [],
    pid: 42,
    hostId: "host-1",
  });
  assert.deepEqual(good, {
    cwd: "/data/work",
    env: { A: "1" },
    execArgv: [],
    pid: 42,
    hostId: "host-1",
  });
  assert.throws(
    () =>
      serializeThreadEnvironment({ cwd: "relative", env: {}, execArgv: [], pid: 1, hostId: "h" }),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () => serializeThreadEnvironment({ cwd: "/", env: {}, execArgv: [], pid: 0, hostId: "h" }),
    (error) => error.code === "EINVAL",
  );
});
