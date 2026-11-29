/**
 * runtime-host：帧编解码 + supervisor 生命周期 + 父子两端（进程内假管道）。
 * `spawnWorker` 与 capability 传输都是注入的，所以可以纯 Node 测试：两条内存管道接起父子，
 * 子运行时的 capability 后端用宿主 fs，hello/只读树/脚本执行/退出码/自己的 lane 都能走到。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import test from "node:test";

import {
  createRuntimeHost,
  decodeRuntimeFrame,
  encodeRuntimeFrame,
  startRuntimeChild,
} from "../src/index.ts";
import { encodeTreeBlob } from "../src/fs-tree.ts";
import { createHostTransport } from "./host-fs.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const libBytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

/** Uint8Array → SharedArrayBuffer（页面投递资产后 Worker 看到的就是这种视图）。 */
const toShared = (bytes) => {
  const sab = new SharedArrayBuffer(bytes.byteLength);
  new Uint8Array(sab).set(bytes);
  return sab;
};

const TREE_PROBE_CONTENT = "#!/bin/sh\necho fake-dsh\n";
const treeBlob = encodeTreeBlob([
  { path: "dshweb", type: "d", mode: 0o755, size: 0, mtimeMs: 0 },
  {
    path: "dshweb/boot.sh",
    type: "f",
    mode: 0o644,
    size: Buffer.byteLength(TREE_PROBE_CONTENT),
    mtimeMs: 0,
    compressed: gzipSync(Buffer.from(TREE_PROBE_CONTENT)),
  },
]);
const assets = {
  index,
  nodeLib: toShared(libBytes),
  tree: toShared(treeBlob),
};

/**
 * 把子运行时的 posix 虚拟根 `/host` 映射到宿主临时目录。
 *
 * 子运行时按 linux 语义（`process.platform=linux`）工作，路径必须是 posix 绝对路径；
 * 而宿主 fs 在 Windows 上要平台路径。测试用这层映射把两者对上，生产里没有这层
 * （capd 的根就是 `/`，语义天然一致）。
 */
function createMappedTransport(realRoot, extraSync) {
  const inner = createHostTransport();
  const keys = ["path", "from", "to", "existing", "next", "prefix"];
  const map = (value) =>
    typeof value === "string" && (value === "/host" || value.startsWith("/host/"))
      ? `${realRoot}${value.slice("/host".length)}`
      : value;
  /** 反向映射：capability 后端必须回 posix 名字空间（capd 本来就是），否则模块加载器拿到的 realpath 是平台路径。 */
  const unmap = (value) =>
    typeof value === "string" && value.startsWith(realRoot)
      ? `/host${value.slice(realRoot.length).replaceAll("\\", "/")}`
      : value;
  return {
    sync(method, params = {}, body) {
      // 测试注入的额外能力（proc-dump/kill 等）：返回 undefined 表示"没接管，走真实宿主 fs"。
      if (extraSync !== undefined) {
        const extra = extraSync(method, params, body);
        if (extra !== undefined) return extra;
      }
      const next = { ...params };
      for (const key of keys) {
        if (typeof next[key] === "string") next[key] = map(next[key]);
      }
      const result = inner.sync(method, next, body);
      if (method === "realpath" && result.value !== null && typeof result.value === "object") {
        result.value = { ...result.value, path: unmap(result.value.path) };
      }
      return result;
    },
  };
}

/** 进程内假管道：忽略 transfer 语义，直接投递对象（单测不需要真 Worker）。 */
function createInProcessEndpoint(onChildScope) {
  const parentListeners = new Set();
  const childListeners = new Set();
  let terminated = false;
  const endpoint = {
    postMessage(message) {
      queueMicrotask(() => {
        for (const listener of childListeners) listener({ data: message });
      });
    },
    addEventListener(type, listener) {
      if (type === "message") parentListeners.add(listener);
    },
    terminate() {
      terminated = true;
    },
  };
  const childScope = {
    postMessage(message) {
      queueMicrotask(() => {
        for (const listener of parentListeners) listener({ data: message });
      });
    },
    addEventListener(type, listener) {
      if (type === "message") childListeners.add(listener);
    },
  };
  onChildScope(childScope);
  return { endpoint, terminated: () => terminated };
}

/** 父→子方向自己演的假子进程（不跑真实子运行时，只验 supervisor 状态机）。 */
function createScriptedChild() {
  const inbox = [];
  const parentListeners = new Set();
  let terminated = false;
  const endpoint = {
    postMessage(message) {
      inbox.push(message);
    },
    addEventListener(type, listener) {
      if (type === "message") parentListeners.add(listener);
    },
    terminate() {
      terminated = true;
    },
  };
  const child = {
    inbox,
    terminated: () => terminated,
    send(message) {
      for (const listener of parentListeners) listener({ data: message });
    },
    nextFrame() {
      return inbox[inbox.length - 1];
    },
  };
  return { endpoint, child };
}

test("帧编解码：binary chunk 走 transfer；陌生消息返回 null；坏帧报错", () => {
  const chunk = new ArrayBuffer(4);
  const encoded = encodeRuntimeFrame({ v: 1, k: "stdout", chunk });
  assert.deepEqual(encoded.transfer, [chunk]);
  assert.equal(encoded.message.k, "stdout");

  // 假管道可能给 Uint8Array：解码要归一成独立 ArrayBuffer。
  const decoded = decodeRuntimeFrame({ v: 1, k: "stdout", chunk: new Uint8Array([1, 2, 3]) });
  assert.equal(decoded.k, "stdout");
  assert.deepEqual([...new Uint8Array(decoded.chunk)], [1, 2, 3]);

  // 不属于本协议的消息（Worker 上还有别的消息）→ null，不是错误。
  assert.equal(decodeRuntimeFrame({ type: "dshweb-debug", debug: true }), null);
  assert.equal(decodeRuntimeFrame({ v: 1, k: "nope" }), null);
  // v=1 但字段坏了 → 报错，不能静默吞掉。
  assert.throws(() => decodeRuntimeFrame({ v: 1, k: "hello", pid: 1 }), /hello/);
  assert.throws(
    () => decodeRuntimeFrame({ v: 1, k: "boot", index: {}, pid: 1 }),
    /boot: missing index/,
  );
  assert.throws(
    () => decodeRuntimeFrame({ v: 1, k: "boot", index: { version: "24.22.3" }, pid: 1 }),
    /nodeLib\/tree must be SharedArrayBuffer/,
  );

  // start 帧：script / eval 二选一（eval 是 guest `node -e` 的执行体）。
  const evalStart = decodeRuntimeFrame({
    v: 1,
    k: "start",
    kind: "cmd",
    argv: ["/usr/bin/node"],
    cwd: "/",
    eval: { source: "1+1" },
  });
  assert.equal(evalStart.eval.source, "1+1");
  assert.throws(
    () =>
      decodeRuntimeFrame({
        v: 1,
        k: "start",
        kind: "cmd",
        argv: [],
        cwd: "/",
        script: "/a.js",
        eval: { source: "1" },
      }),
    /exactly one of script \/ eval/,
  );
  // credit 必须按流分开（stdout/stderr 各一个窗口）。
  assert.deepEqual(decodeRuntimeFrame({ v: 1, k: "credit", stream: "stdout", bytes: 16 }), {
    v: 1,
    k: "credit",
    stream: "stdout",
    bytes: 16,
  });
  assert.throws(() => decodeRuntimeFrame({ v: 1, k: "credit", bytes: 16 }), /stream/);
  // 拉模式 stdin：子进程要一帧才给一帧。
  assert.deepEqual(decodeRuntimeFrame({ v: 1, k: "stdin-want", max: 16384 }), {
    v: 1,
    k: "stdin-want",
    max: 16384,
  });
});

test("supervisor：boot 带 SAB 资产 → hello → start-ok → stdout/stderr → exit", async () => {
  const scripted = createScriptedChild();
  const detached = [];
  const host = createRuntimeHost({
    spawnWorker: () => scripted.endpoint,
    assets,
    transport: {
      attach: () => ({ fake: "port" }),
      detach: (clientId) => detached.push(clientId),
    },
  });
  const childPromise = host.spawn();
  // boot 帧：SAB 按引用转交（不进 transfer），capPort 是 transfer。
  const boot = scripted.child.inbox[0];
  assert.equal(boot.k, "boot");
  assert.equal(boot.index.version, index.version);
  assert.ok(boot.nodeLib instanceof SharedArrayBuffer);
  assert.ok(boot.tree instanceof SharedArrayBuffer);
  assert.deepEqual(boot.capPort, { fake: "port" });
  assert.equal(typeof boot.pid, "number");

  scripted.child.send({
    v: 1,
    k: "hello",
    pid: boot.pid,
    nodeVersion: index.version,
    ms: 5,
    treeProbeBytes: Buffer.byteLength(TREE_PROBE_CONTENT),
  });
  const child = await childPromise;
  assert.equal(child.hello.treeProbeBytes, Buffer.byteLength(TREE_PROBE_CONTENT));

  const startPromise = child.start({ script: "/opt/dsh/x.js", cwd: "/opt/dsh" });
  // start() 内部先 await hello.promise：start 帧在微任务里才投出去。
  await new Promise((resolve) => setImmediate(resolve));
  const startFrame = scripted.child.nextFrame();
  assert.equal(startFrame.k, "start");
  assert.equal(startFrame.script, "/opt/dsh/x.js");
  scripted.child.send({ v: 1, k: "start-ok", pid: boot.pid });
  await startPromise;

  const stdout = [];
  const stderr = [];
  child.onStdout((chunk) => stdout.push(new TextDecoder().decode(chunk)));
  child.onStderr((chunk) => stderr.push(new TextDecoder().decode(chunk)));
  scripted.child.send({ v: 1, k: "stdout", chunk: new TextEncoder().encode("out").buffer });
  scripted.child.send({ v: 1, k: "stderr", chunk: new TextEncoder().encode("err").buffer });
  scripted.child.send({ v: 1, k: "exit", code: 7, signal: null });

  const exit = await child.exited;
  assert.deepEqual(exit, { code: 7, signal: null });
  assert.equal(stdout.join(""), "out");
  assert.equal(stderr.join(""), "err");
  // 退出后注销 Broker 客户端（否则 lane/端口泄漏）。
  assert.deepEqual(detached, ["proc-1"]);
  host.dispose();
});

test("supervisor：boot 超时要说真话并终止子 Worker", async () => {
  let terminated = false;
  const host = createRuntimeHost({
    spawnWorker: () => ({
      postMessage() {},
      addEventListener() {},
      terminate() {
        terminated = true;
      },
    }),
    assets,
    bootTimeoutMs: 30,
  });
  await assert.rejects(host.spawn(), /did not return hello within 30 ms/);
  assert.equal(terminated, true);
});

test("supervisor：boot-fail / 坏帧不静默", async () => {
  const scripted = createScriptedChild();
  const logs = [];
  const host = createRuntimeHost({
    spawnWorker: () => scripted.endpoint,
    assets,
    onLog: (message) => logs.push(message),
  });
  const pending = host.spawn();
  scripted.child.send({ v: 1, k: "bogus-frame" }); // 陌生帧：忽略
  scripted.child.send({
    v: 1,
    k: "boot-fail",
    message: "DSH tree container magic mismatch",
    code: "ERR_TREE_BAD",
  });
  await assert.rejects(pending, /tree container magic mismatch/);
  host.dispose();
});

test("父子两端（进程内）：hello 自检读只读树 + 脚本经自己的 lane 读 /tmp + exit 码", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dshweb-runtime-host-"));
  const work = join(dir, "work");
  mkdirSync(work);
  const scriptPath = join(work, "a.js");
  writeFileSync(
    scriptPath,
    [
      'const { readFileSync } = require("node:fs");',
      'const bytes = readFileSync("/opt/dsh/dshweb/boot.sh");',
      'process.stdout.write("hello probe=" + bytes.length + " pid=" + process.pid + " cwd=" + process.cwd() + "\\n");',
      // 4 = 只由 exit 帧能得到的值：证明 ERR_PROCESS_EXIT → exit code 的映射成立。
      "process.exit(4);",
    ].join("\n"),
  );
  // 子运行时 installGlobals 会覆盖宿主进程的 process/定时器；测试结束必须还原。
  const savedGlobals = {
    process: globalThis.process,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setImmediate: globalThis.setImmediate,
    clearImmediate: globalThis.clearImmediate,
    internalBinding: globalThis.internalBinding,
    getInternalBinding: globalThis.getInternalBinding,
  };
  const logs = [];
  try {
    const host = createRuntimeHost({
      spawnWorker: () =>
        createInProcessEndpoint((childScope) => {
          startRuntimeChild({
            scope: childScope,
            capability: createMappedTransport(dir),
            // 宿主进程里不覆盖 globalThis.console（测试框架的输出不能被劫持进 stdout 帧）。
            installConsole: false,
          });
        }).endpoint,
      assets,
      onLog: (message) => logs.push(message),
    });
    const result = await host.run({
      script: "/host/work/a.js",
      cwd: "/host/work",
      argv: ["/usr/bin/node", "/host/work/a.js"],
    });
    assert.equal(result.code, 4);
    assert.equal(result.signal, null);
    const stdout = new TextDecoder().decode(result.stdout);
    assert.match(stdout, /hello probe=/);
    assert.match(stdout, /cwd=\/host\/work/);
    // 只读树（/opt/dsh）在子运行时里真的能读。
    assert.equal(result.hello.treeProbeBytes, Buffer.byteLength(TREE_PROBE_CONTENT));
    assert.equal(new TextDecoder().decode(result.stderr), "");
    host.dispose();
  } finally {
    for (const [key, value] of Object.entries(savedGlobals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
  // 子运行时的 stderr 诊断（如果有）只允许是明确的失败说明，不能有"静默成功"。
  assert.equal(logs.filter((line) => /失败|错误/.test(line)).length, 0, logs.join("\n"));
});

test("父子两端（进程内）：没有 capability 传输时 boot-fail，不假装成功", async () => {
  const host = createRuntimeHost({
    spawnWorker: () =>
      createInProcessEndpoint((childScope) => {
        startRuntimeChild({ scope: childScope });
      }).endpoint,
    assets,
  });
  await assert.rejects(host.spawn(), /capability transport/);
  host.dispose();
});

/** 子运行时 installGlobals 会覆盖宿主全局；跑真实子运行时的用例结束必须还原。 */
const CHILD_GLOBALS = [
  "process",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "setImmediate",
  "clearImmediate",
  "internalBinding",
  "getInternalBinding",
];
const saveChildGlobals = () =>
  Object.fromEntries(CHILD_GLOBALS.map((key) => [key, globalThis[key]]));
const restoreChildGlobals = (saved) => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
};

/**
 * 起一个只装监听的子运行时（不 boot）：拿到它注册到 scope 的 error/unhandledrejection
 * 监听器与它发出去的帧。用来验"退出哨兵 vs 真实异步错误"的分流。
 */
function startBareChild() {
  const listeners = new Map();
  const frames = [];
  const scope = {
    postMessage(message) {
      frames.push(message);
    },
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
  };
  const saved = saveChildGlobals();
  startRuntimeChild({ scope, installConsole: false });
  return {
    frames,
    dispatch(type, event) {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
    dispose() {
      restoreChildGlobals(saved);
    },
  };
}

test("unhandledrejection 里的 exit 哨兵：按 code 退出并 preventDefault（日志里不出现假的 Error）", () => {
  const child = startBareChild();
  try {
    let prevented = false;
    child.dispatch("unhandledrejection", {
      reason: Object.assign(new Error("process.exit(0)"), {
        code: "ERR_PROCESS_EXIT",
        exitCode: 0,
      }),
      preventDefault() {
        prevented = true;
      },
    });
    // Node 里 process.exit() 不产生异常；不 preventDefault 的话 Chromium 会打
    // "Uncaught (in promise) Error: process.exit(0)"，看起来像崩溃，实际是正常退出。
    assert.equal(prevented, true, "exit 哨兵必须 preventDefault");
    const exit = child.frames.find((frame) => frame?.k === "exit");
    assert.equal(exit?.code, 0);
  } finally {
    child.dispose();
  }
});

test("unhandledrejection 里的真实异步错误：不 preventDefault（浏览器照常报），按 exit 1", () => {
  const child = startBareChild();
  try {
    let prevented = false;
    child.dispatch("unhandledrejection", {
      reason: new Error("boom"),
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, false, "真实错误不能被吞掉");
    const exit = child.frames.find((frame) => frame?.k === "exit");
    assert.equal(exit?.code, 1);
  } finally {
    child.dispose();
  }
});

/** 起一个「父 + 进程内子运行时」并交给回调；退出时还原宿主全局。 */
async function withInProcessRuntime(fn, transportFor = (dir) => createMappedTransport(dir)) {
  const dir = mkdtempSync(join(tmpdir(), "dshweb-runtime-host-"));
  const saved = saveChildGlobals();
  try {
    const host = createRuntimeHost({
      spawnWorker: () =>
        createInProcessEndpoint((childScope) => {
          startRuntimeChild({
            scope: childScope,
            capability: transportFor(dir),
            // 宿主进程里不能覆盖 globalThis.console（会把测试框架自己的输出也劫持走）。
            installConsole: false,
          });
        }).endpoint,
      assets,
      onLog: () => {},
    });
    await fn(host, dir);
    host.dispose();
  } finally {
    restoreChildGlobals(saved);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("父子两端（进程内）：eval 的 pid/cwd/退出码（-e 语义，console 在浏览器 e2e 验证）", async () => {
  await withInProcessRuntime(async (host) => {
    const result = await host.run({
      eval: {
        source:
          'process.stdout.write("pid=" + process.pid + " cwd=" + process.cwd() + "\\n"); process.exit(3);',
      },
      cwd: "/host/work",
      pid: 4242,
      argv: ["/usr/bin/node"],
    });
    assert.equal(result.code, 3);
    assert.equal(result.signal, null);
    assert.equal(new TextDecoder().decode(result.stdout), "pid=4242 cwd=/host/work\n");
  });
});

test("TTY 的 stdout/stderr 带 tty.WriteStream 的光标 API（npm 进度条直接调用）", async () => {
  await withInProcessRuntime(async (host) => {
    const result = await host.run({
      eval: {
        source:
          'process.stdout.write([typeof process.stdout.cursorTo, typeof process.stderr.clearLine, typeof process.stdout.getWindowSize, typeof process.stdout.moveCursor, typeof process.stderr.clearScreenDown].join(",") + "\\n");',
      },
      cwd: "/host/work",
      argv: ["/usr/bin/node"],
      isTTY: { stdin: false, stdout: true, stderr: true },
    });
    // npm 的 Display/Progress 在 isTTY 时直接调 `stderr.cursorTo(0)` / `clearLine(1)`；
    // 缺了就是 "cursorTo is not a function"，整个 CLI 崩在输出层。
    assert.equal(
      new TextDecoder().decode(result.stdout).trim(),
      "function,function,function,function,function",
    );
  });
});

test("父子两端（进程内）：stdin → pipe → stdout 回环（拉模式 + eof）", async () => {
  await withInProcessRuntime(async (host) => {
    const child = await host.spawn();
    const stdout = [];
    child.onStdout((chunk) => stdout.push(new TextDecoder().decode(chunk)));
    const pending = [Buffer.from("hi\n"), Buffer.from("there\n")];
    const wants = [];
    child.onStdinWant((max) => {
      wants.push(max);
      const next = pending.shift();
      if (next === undefined) child.endStdin();
      else child.writeStdin(next);
    });
    await child.start({
      eval: { source: "process.stdin.pipe(process.stdout);" },
      cwd: "/host/work",
      argv: ["/usr/bin/node"],
    });
    const exit = await child.exited;
    assert.equal(exit.code, 0);
    assert.equal(stdout.join(""), "hi\nthere\n");
    // 拉模式：脚本读一次 stdin 才要一帧，不能一次把 guest 的数据全吸过来。
    assert.ok(wants.length >= 1);
    assert.ok(wants.every((max) => max > 0));
  });
});

test("帧编解码：start 的 ppid/pgid/uid/gid 与 start-ok 的 hostPid", () => {
  // 注：`name` 属于 guest 命令协议（runtime/protocol.ts），在 guest-command-protocol.test.mjs 里测。
  const base = {
    v: 1,
    k: "start",
    kind: "cmd",
    argv: ["/usr/bin/node"],
    cwd: "/",
    eval: { source: "1" },
    isTTY: { stdin: false, stdout: false, stderr: false },
    cols: 0,
    rows: 0,
  };
  const decoded = decodeRuntimeFrame({
    ...base,
    pid: 4242,
    ppid: 111,
    pgid: 4242,
    uid: 1000,
    gid: 1001,
  });
  assert.equal(decoded.pid, 4242);
  assert.equal(decoded.ppid, 111);
  assert.equal(decoded.pgid, 4242);
  assert.equal(decoded.uid, 1000);
  assert.equal(decoded.gid, 1001);
  // 不填这些字段时仍然能解（v=1 向后兼容），不会变成 0。
  const legacy = decodeRuntimeFrame({ ...base, pid: 4242 });
  assert.equal(legacy.ppid, undefined);
  // 坏值必须报错（静默吞掉会让进程表永远等/拿到假身份）。
  for (const [field, value] of [
    ["ppid", "111"],
    ["pgid", "4242"],
    ["uid", "1000"],
    ["gid", "1001"],
  ]) {
    assert.throws(
      () => decodeRuntimeFrame({ ...base, pid: 1, [field]: value }),
      new RegExp(field),
      `${field} 坏值必须报错`,
    );
  }
  // start-ok：pid 就是 guest pid（宿主合成 pid 是 child.hostPid，父侧本地记录，不经帧）。
  const ok = decodeRuntimeFrame({ v: 1, k: "start-ok", pid: 4242 });
  assert.equal(ok.pid, 4242);
  assert.throws(() => decodeRuntimeFrame({ v: 1, k: "start-ok", pid: "4242" }), /pid/);
});

/** 起一个 scripted 假子进程（boot→hello→start 就绪），返回父侧句柄。 */
async function bootScriptedChild(hostOptions = {}) {
  const scripted = createScriptedChild();
  const host = createRuntimeHost({ spawnWorker: () => scripted.endpoint, assets, ...hostOptions });
  const childPromise = host.spawn();
  const boot = scripted.child.inbox[0];
  scripted.child.send({
    v: 1,
    k: "hello",
    pid: boot.pid,
    nodeVersion: index.version,
    ms: 1,
    treeProbeBytes: Buffer.byteLength(TREE_PROBE_CONTENT),
  });
  const child = await childPromise;
  return { host, scripted, child, bootPid: boot.pid };
}

test("supervisor：start 下发 ppid/pgid/uid/gid；start-ok.pid 就是 guest pid", async () => {
  const { host, scripted, child, bootPid } = await bootScriptedChild();
  // start 之前：只有宿主合成 pid（诊断用）。
  assert.equal(child.pid, bootPid);
  assert.equal(child.hostPid, bootPid);
  const startPromise = child.start({
    eval: { source: "1" },
    cwd: "/",
    argv: ["/usr/bin/node"],
    pid: 4242,
    ppid: 111,
    pgid: 4242,
    uid: 1000,
    gid: 1001,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const startFrame = scripted.child.nextFrame();
  assert.equal(startFrame.k, "start");
  assert.equal(startFrame.pid, 4242);
  assert.equal(startFrame.ppid, 111);
  assert.equal(startFrame.pgid, 4242);
  assert.equal(startFrame.uid, 1000);
  assert.equal(startFrame.gid, 1001);
  scripted.child.send({ v: 1, k: "start-ok", pid: 4242, hostPid: bootPid });
  await startPromise;
  // 1:1 绑定：start 之后 pid 是 guest 里的真实 pid，宿主 pid 只留作诊断。
  assert.equal(child.pid, 4242);
  assert.equal(child.hostPid, bootPid);
  scripted.child.send({ v: 1, k: "exit", code: 0, signal: null });
  assert.deepEqual(await child.exited, { code: 0, signal: null });
  host.dispose();
});

test("supervisor：kill 先发 signal 帧；宽限内退出不硬杀，宽限用完才 terminate", async () => {
  // 宽限内优雅退出：kill 后子进程自己回 exit，父侧不能提前 terminate。
  {
    const { host, scripted, child } = await bootScriptedChild({ killGraceMs: 25 });
    const startPromise = child.start({
      eval: { source: "1" },
      cwd: "/",
      argv: ["/usr/bin/node"],
      pid: 4242,
    });
    await new Promise((resolve) => setImmediate(resolve));
    scripted.child.send({ v: 1, k: "start-ok", pid: 4242 });
    await startPromise;
    child.kill("SIGTERM");
    const signalFrame = scripted.child.nextFrame();
    assert.equal(signalFrame.k, "signal");
    assert.equal(signalFrame.signal, "SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 10)); // < killGraceMs
    assert.equal(scripted.child.terminated(), false, "宽限内不能硬杀");
    scripted.child.send({ v: 1, k: "exit", code: 0, signal: null });
    assert.deepEqual(await child.exited, { code: 0, signal: null });
    host.dispose();
  }
  // 宽限用完：子进程没响应 → terminate，退出状态按 signal 报（这是优雅失败的下界）。
  {
    const { host, scripted, child } = await bootScriptedChild({ killGraceMs: 10 });
    const startPromise = child.start({
      eval: { source: "1" },
      cwd: "/",
      argv: ["/usr/bin/node"],
      pid: 4242,
    });
    await new Promise((resolve) => setImmediate(resolve));
    scripted.child.send({ v: 1, k: "start-ok", pid: 4242 });
    await startPromise;
    child.kill("SIGTERM");
    assert.deepEqual(await child.exited, { code: null, signal: "SIGTERM" });
    assert.equal(scripted.child.terminated(), true);
    host.dispose();
  }
});

test("身份：pid/ppid/uid/gid 来自 start 帧（process.getuid 等实时反映 guest 值）", async () => {
  await withInProcessRuntime(async (host) => {
    const result = await host.run({
      eval: {
        source:
          'process.stdout.write([process.pid, process.ppid, process.getuid(), process.geteuid(), process.getgid(), process.getegid()].join(",") + "\\n");',
      },
      cwd: "/host/work",
      pid: 4242,
      ppid: 111,
      pgid: 4242,
      uid: 1000,
      gid: 1001,
      argv: ["/usr/bin/node"],
    });
    assert.equal(result.code, 0);
    assert.equal(new TextDecoder().decode(result.stdout), "4242,111,1000,1000,1001,1001\n");
    // 父侧 run() 的结果 pid 也必须是 guest pid（不是宿主合成 pid）。
    assert.equal(result.pid, 4242);
  });
});

test("信号：有 process.on('SIGTERM') 监听者 → emit，由监听者 process.exit(0)", async () => {
  await withInProcessRuntime(async (host) => {
    const child = await host.spawn();
    const stdout = [];
    child.onStdout((chunk) => stdout.push(new TextDecoder().decode(chunk)));
    await child.start({
      eval: {
        source:
          'process.on("SIGTERM", () => { process.stdout.write("graceful\\n"); process.exit(0); }); process.stdin.resume();',
      },
      cwd: "/host/work",
      pid: 4242,
      argv: ["/usr/bin/node"],
    });
    child.kill("SIGTERM");
    const exit = await child.exited;
    assert.equal(exit.code, 0);
    assert.equal(exit.signal, null);
    assert.match(stdout.join(""), /graceful/);
  });
});

test("信号：没有监听者 → 按 Node 默认动作 exit by signal（code=null + 信号名）", async () => {
  await withInProcessRuntime(async (host) => {
    const child = await host.spawn();
    await child.start({
      eval: { source: "process.stdin.resume();" },
      cwd: "/host/work",
      pid: 4242,
      argv: ["/usr/bin/node"],
    });
    child.kill("SIGINT");
    assert.deepEqual(await child.exited, { code: null, signal: "SIGINT" });
  });
});

test("stdio fd：fs.writeSync(1/2) 进 stdout/stderr 帧；fstat 是 FIFO/字符设备；fd0 空读不阻塞", async () => {
  await withInProcessRuntime(async (host) => {
    const script = [
      'const fs = require("node:fs");',
      'fs.writeSync(1, "fd1\\n");',
      'fs.writeSync(2, "fd2\\n");',
      "const st = fs.fstatSync(1);",
      'const kind = (st.mode & 0o170000) === 0o010000 ? "fifo" : (st.mode & 0o170000) === 0o020000 ? "char" : "other";',
      // 没有已到达的 stdin：同步读返回 0（不能阻塞 Worker 线程等帧）。
      "const n = fs.readSync(0, Buffer.alloc(4), 0, 4, null);",
      'process.stdout.write("kind=" + kind + " read0=" + n + "\\n");',
    ].join("\n");
    const piped = await host.run({
      eval: { source: script },
      cwd: "/host/work",
      pid: 4242,
      argv: ["/usr/bin/node"],
    });
    assert.equal(piped.code, 0);
    const stdout = new TextDecoder().decode(piped.stdout);
    assert.match(stdout, /fd1/);
    assert.match(stdout, /kind=fifo read0=0/);
    assert.equal(new TextDecoder().decode(piped.stderr).trim(), "fd2");

    // isTTY 时 fstat 是字符设备（Node 的颜色/tty 判断依赖它）。
    const tty = await host.run({
      eval: {
        source:
          'process.stdout.write("kind=" + ((require("node:fs").fstatSync(1).mode & 0o170000) === 0o020000 ? "char" : "fifo") + "\\n");',
      },
      cwd: "/host/work",
      pid: 4243,
      isTTY: { stdin: false, stdout: true, stderr: false },
      argv: ["/usr/bin/node"],
    });
    assert.equal(new TextDecoder().decode(tty.stdout), "kind=char\n");
  });
});

test("/proc：/proc/self 重映射到 guest pid（不会读到 capd 自己的 self）", async () => {
  const guestPid = 4242;
  const transportFor = (dir) =>
    createMappedTransport(dir, (method) => {
      if (method !== "proc-dump") return undefined;
      const stat = `${String(guestPid)} (node) R 111 4242 4242 0 -1 4194304 0 0 0 0 0 0 0 0 0 0 0 0 100 0 0`;
      return {
        value: { pids: [guestPid], stats: { [String(guestPid)]: stat } },
        body: new Uint8Array(0),
      };
    });
  await withInProcessRuntime(async (host) => {
    const result = await host.run({
      eval: {
        source:
          'const fs = require("node:fs"); const text = fs.readFileSync("/proc/self/stat", "utf8"); const link = fs.readlinkSync("/proc/self"); process.stdout.write("self=" + text.split(" ")[0] + " link=" + link + "\\n");',
      },
      cwd: "/host/work",
      pid: guestPid,
      argv: ["/usr/bin/node"],
    });
    assert.equal(result.code, 0);
    assert.equal(
      new TextDecoder().decode(result.stdout),
      `self=${String(guestPid)} link=${String(guestPid)}\n`,
    );
  }, transportFor);
});

test("kill host：其他 pid 原样转 capd /kill（负 pid/信号 0 透传），自指走优雅退出", async () => {
  const killCalls = [];
  const transportFor = (dir) =>
    createMappedTransport(dir, (method, params) => {
      if (method !== "kill") return undefined;
      killCalls.push(params);
      return { value: { ok: true }, body: new Uint8Array(0) };
    });
  await withInProcessRuntime(async (host) => {
    // 其他 pid：capd /kill 的真实语义（负数 = 进程组，signal 0 = 存在性探测）。
    const other = await host.run({
      eval: {
        source:
          'process.stdout.write("r=" + process.kill(4321, "SIGTERM") + "," + process.kill(-4321, 15) + "," + process.kill(4321, 0) + "\\n");',
      },
      cwd: "/host/work",
      pid: 4242,
      argv: ["/usr/bin/node"],
    });
    assert.equal(other.code, 0);
    assert.equal(new TextDecoder().decode(other.stdout), "r=true,true,true\n");
    // 自指：没有监听者 → exit by signal；非法信号按 Node 语义抛 EINVAL。
    const self = await host.run({
      eval: {
        source:
          'try { process.kill(process.pid, "SIGFOO"); } catch (error) { process.stdout.write("bad=" + error.code + "\\n"); } process.kill(process.pid, "SIGTERM");',
      },
      cwd: "/host/work",
      pid: 4242,
      argv: ["/usr/bin/node"],
    });
    assert.equal(self.code, null);
    assert.equal(self.signal, "SIGTERM");
    assert.match(new TextDecoder().decode(self.stdout), /bad=EINVAL/);
  }, transportFor);
  assert.deepEqual(killCalls, [
    { pid: 4321, signal: "SIGTERM" },
    { pid: -4321, signal: "15" },
    { pid: 4321, signal: "0" },
  ]);
});

test("退出码：exitCode=5 / process.exit(9) / 未捕获异常=1", async () => {
  await withInProcessRuntime(async (host) => {
    const five = await host.run({
      eval: { source: "process.exitCode = 5;" },
      cwd: "/host/work",
      argv: ["/usr/bin/node"],
    });
    assert.equal(five.code, 5);
    assert.equal(five.signal, null);
    const nine = await host.run({
      eval: { source: "process.exit(9);" },
      cwd: "/host/work",
      argv: ["/usr/bin/node"],
    });
    assert.equal(nine.code, 9);
    const boom = await host.run({
      eval: { source: 'throw new Error("boom");' },
      cwd: "/host/work",
      argv: ["/usr/bin/node"],
    });
    assert.equal(boom.code, 1);
    assert.match(new TextDecoder().decode(boom.stderr), /Uncaught Error: boom/);
  });
});
