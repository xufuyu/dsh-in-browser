/**
 * 运行时扩展点：安装顺序、重复 id、dispose 逆序与容错。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { installRuntimeExtensions } from "../src/runtime-extension.ts";

const createContext = () => {
  const registered = [];
  const logs = [];
  return {
    registered,
    logs,
    context: {
      registerVirtual: (specifier, exports) => registered.push({ specifier, exports }),
      channels: {},
      fs: {},
      process: {},
      require: () => undefined,
      log: (message) => logs.push(message),
    },
  };
};

const extension = (id, events, options = {}) => ({
  id,
  install(context) {
    events.push(`install:${id}`);
    context.registerVirtual(`virtual:${id}`, { id });
  },
  dispose() {
    events.push(`dispose:${id}`);
    if (options.failDispose === true) throw new Error(`dispose ${id} failed`);
  },
});

test("按顺序安装，dispose 逆序且幂等", () => {
  const { context, registered } = createContext();
  const events = [];
  const dispose = installRuntimeExtensions(context, [
    extension("a", events),
    extension("b", events),
  ]);
  assert.deepEqual(events, ["install:a", "install:b"]);
  assert.deepEqual(
    registered.map((item) => item.specifier),
    ["virtual:a", "virtual:b"],
  );
  dispose();
  dispose();
  assert.deepEqual(events, ["install:a", "install:b", "dispose:b", "dispose:a"]);
});

test("重复 id / 空 id 是程序 bug：EINVAL，且不安装任何扩展", () => {
  const { context, registered } = createContext();
  assert.throws(
    () => installRuntimeExtensions(context, [extension("dup", []), extension("dup", [])]),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () => installRuntimeExtensions(context, [{ id: "", install() {} }]),
    (error) => error.code === "EINVAL",
  );
  assert.deepEqual(registered, []);
});

test("install 抛错会向上传播（不静默半装）", () => {
  const { context } = createContext();
  assert.throws(
    () =>
      installRuntimeExtensions(context, [
        {
          id: "broken",
          install() {
            throw new Error("boom");
          },
        },
      ]),
    /boom/,
  );
});

test("单个 dispose 失败只记日志，其余扩展继续卸载", () => {
  const { context, logs } = createContext();
  const events = [];
  const dispose = installRuntimeExtensions(context, [
    extension("ok", events),
    extension("bad", events, { failDispose: true }),
  ]);
  dispose();
  assert.deepEqual(events, ["install:ok", "install:bad", "dispose:bad", "dispose:ok"]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /bad dispose failed: dispose bad failed/);
});
