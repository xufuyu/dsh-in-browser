/**
 * 真 PTY 后端（`createNodePtyBackend`）：node-pty 形状 → 注入通道的帧。
 * 覆盖 spawn 同步拿 pid、data/exit 的事件顺序与跨帧 UTF-8 解码、pause/resume 与缓冲上限、
 * resize/kill/destroy 的帧形状、终端数上限（第 5 个报 EAGAIN，退出后释放名额）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createNodePtyBackend, NodePtyUnavailableError } from "../src/pty-shim.ts";

/** 记录后端发出的帧；`open` 由用例替换（模拟同步回执）。 */
function makeChannel(overrides = {}) {
  const frames = [];
  const backend = createNodePtyBackend({
    send: (frame) => frames.push(frame),
    open: (_id, request) => {
      overrides.lastOpen = request;
      return overrides.pid ?? 4242;
    },
    ...overrides.options,
  });
  return { backend, frames };
}

const utf8 = new TextEncoder();

test("spawn：同步拿 pid/尺寸，write/resize/kill/destroy 的帧形状与 node-pty 一致", () => {
  const { backend, frames } = makeChannel();
  const terminal = backend.spawn("/bin/bash", ["-i"], {
    cols: 100,
    rows: 30,
    cwd: "/workspace",
    env: { TERM: "dumb", PS1: "dsh> ", EMPTY: undefined },
    uid: 1000,
  });
  assert.equal(terminal.pid, 4242);
  assert.equal(terminal.cols, 100);
  assert.equal(terminal.rows, 30);
  assert.equal(backend.terminalCount, 1);

  terminal.write("echo hi\r");
  assert.deepEqual(frames.at(-1), {
    type: "data",
    id: terminal.id,
    chunk: utf8.encode("echo hi\r"),
  });

  terminal.resize(120, 40);
  assert.equal(terminal.cols, 120);
  assert.equal(terminal.rows, 40);
  assert.deepEqual(frames.at(-1), { type: "resize", id: terminal.id, cols: 120, rows: 40 });

  terminal.kill("SIGTERM");
  assert.deepEqual(frames.at(-1), { type: "signal", id: terminal.id, signal: "SIGTERM" });
  // node-pty 的 kill() 不带参数 = SIGHUP。
  terminal.kill();
  assert.deepEqual(frames.at(-1), { type: "signal", id: terminal.id, signal: "SIGHUP" });

  terminal.destroy();
  assert.deepEqual(frames.at(-1), { type: "close", id: terminal.id });
  assert.equal(backend.terminalCount, 0);
});

test("spawn 的 open 请求把 node-pty 参数翻成 VM 的 pty-open 字段", () => {
  const { backend } = makeChannel();
  let seen = null;
  const inspected = createNodePtyBackend({
    send: () => {},
    open: (_id, request) => {
      seen = request;
      return 7;
    },
  });
  const terminal = inspected.spawn("/bin/sh", ["-i"], {
    cols: 0,
    rows: 0,
    cwd: "/",
    env: { TERM: "xterm" },
  });
  assert.equal(terminal.pid, 7);
  assert.deepEqual(seen, {
    cols: 80,
    rows: 24,
    shell: "/bin/sh",
    args: ["-i"],
    env: { TERM: "xterm" },
    cwd: "/",
  });
  void backend;
});

test("data：跨块 UTF-8 按流式解码，多个监听者都收到完整文本", () => {
  const { backend } = makeChannel();
  const terminal = backend.spawn("/bin/sh", [], {});
  const seen = [];
  const second = [];
  terminal.onData((text) => seen.push(text));
  terminal.onData((text) => second.push(text));
  const bytes = utf8.encode("中文-output");
  backend.dispatch({ type: "data", id: terminal.id, chunk: bytes.subarray(0, 2) });
  backend.dispatch({ type: "data", id: terminal.id, chunk: bytes.subarray(2) });
  assert.equal(seen.join(""), "中文-output");
  assert.equal(second.join(""), "中文-output");
});

test("pause/resume：暂停只缓冲不回调，恢复后按到达顺序补发；exit 前清空尾巴", () => {
  const { backend } = makeChannel();
  const terminal = backend.spawn("/bin/sh", [], {});
  const seen = [];
  terminal.onData((text) => seen.push(text));
  terminal.pause();
  backend.dispatch({ type: "data", id: terminal.id, chunk: utf8.encode("a") });
  backend.dispatch({ type: "data", id: terminal.id, chunk: utf8.encode("b") });
  assert.deepEqual(seen, []);
  terminal.resume();
  assert.deepEqual(seen, ["a", "b"]);

  // 退出时还被暂停着：先交尾巴（resume 语义），再 onExit。
  const events = [];
  const recording = makeChannel();
  const exitedTerminal = recording.backend.spawn("/bin/sh", [], {});
  exitedTerminal.onData((text) => events.push(["data", text]));
  exitedTerminal.onExit((event) => events.push(["exit", event]));
  exitedTerminal.pause();
  recording.backend.dispatch({ type: "data", id: exitedTerminal.id, chunk: utf8.encode("tail") });
  recording.backend.dispatch({ type: "exit", id: exitedTerminal.id, code: 0, signal: null });
  assert.deepEqual(events, [
    ["data", "tail"],
    ["exit", { exitCode: 0 }],
  ]);
  assert.equal(recording.backend.terminalCount, 0);
});

test("pause 缓冲有硬上限：超了丢最旧并记日志，不无限吃内存", () => {
  const logs = [];
  const { backend } = makeChannel({
    options: { maxBufferedBytes: 8, onLog: (line) => logs.push(line) },
  });
  const terminal = backend.spawn("/bin/sh", [], {});
  const seen = [];
  terminal.onData((text) => seen.push(text));
  terminal.pause();
  backend.dispatch({ type: "data", id: terminal.id, chunk: utf8.encode("1111") });
  backend.dispatch({ type: "data", id: terminal.id, chunk: utf8.encode("2222") });
  backend.dispatch({ type: "data", id: terminal.id, chunk: utf8.encode("3333") });
  terminal.resume();
  // 上限 8 B：保留最近的 8 B，最早的 4 B 被丢弃。
  assert.equal(seen.join(""), "22223333");
  assert.match(logs.join("\n"), /dropped 4 B/u);
});

test("exit：code/signal 映射成 node-pty 的 onExit 形状；退出后终端从表里移除", () => {
  const { backend } = makeChannel();
  const terminal = backend.spawn("/bin/sh", [], {});
  let exit = null;
  terminal.onExit((event) => {
    exit = event;
  });
  backend.dispatch({ type: "exit", id: terminal.id, code: null, signal: 15 });
  assert.deepEqual(exit, { exitCode: 0, signal: 15 });
  assert.equal(backend.terminalCount, 0);
  // 退出后的迟到 data 不会再进监听者。
  const late = [];
  terminal.onData((text) => late.push(text));
  backend.dispatch({ type: "data", id: terminal.id, chunk: utf8.encode("late") });
  assert.deepEqual(late, []);
});

test("上限 4 个终端：第 5 个明确 EAGAIN；一个退出后名额释放", () => {
  // 上限显式传，避免和默认值（8）耦合：这个用例验的是"到上限报 EAGAIN + 退出释放名额"。
  const { backend } = makeChannel({ options: { maxTerminals: 4 } });
  const terminals = [];
  for (let index = 0; index < 4; index += 1) terminals.push(backend.spawn("/bin/sh", [], {}));
  assert.throws(
    () => backend.spawn("/bin/sh", [], {}),
    (error) => error.code === "EAGAIN" && /terminal limit/u.test(error.message),
  );
  backend.dispatch({ type: "exit", id: terminals[0].id, code: 0, signal: null });
  assert.equal(backend.spawn("/bin/sh", [], {}).pid, 4242);
});

test("没有同步 open 通道 / open 抛错：spawn 诚实失败且不占名额", () => {
  const frames = [];
  const noOpen = createNodePtyBackend({ send: (frame) => frames.push(frame) });
  assert.throws(
    () => noOpen.spawn("/bin/bash", ["-i"], {}),
    (error) =>
      error instanceof NodePtyUnavailableError &&
      /no synchronous open channel/u.test(error.message),
  );
  assert.equal(noOpen.terminalCount, 0);

  const failing = createNodePtyBackend({
    send: (frame) => frames.push(frame),
    open: () => {
      throw Object.assign(new Error("kwtty: exec /bin/bash: No such file or directory"), {
        code: "EREMOTE",
      });
    },
  });
  assert.throws(() => failing.spawn("/bin/bash", ["-i"], {}), /No such file or directory/u);
  assert.equal(failing.terminalCount, 0);
});

test("dispose：挂断全部终端（每个一条 close 帧）", () => {
  const { backend, frames } = makeChannel();
  backend.spawn("/bin/sh", [], {});
  backend.spawn("/bin/sh", [], {});
  backend.dispose("命令端口被替换");
  assert.equal(backend.terminalCount, 0);
  assert.equal(frames.filter((frame) => frame.type === "close").length, 2);
});
