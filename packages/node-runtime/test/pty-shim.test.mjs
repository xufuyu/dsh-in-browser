/**
 * `node-pty` 替身（pty-shim.ts / native-shims.ts 的 registerPtyShim）。
 * 第一次 require 与重试必须得到同一句可读的 `NodePtyUnavailableError`，不能留下半成品模块
 * 让重试报 `terminalCtor is not a constructor`。
 * 假 node-pty 照真实包（node-pty 1.2.0-beta.15）的加载顺序写：先赋 `exports.spawn`，再
 * require unixTerminal；假 `pty.node` 用不可解析为 JS 的字节复现"文件在但加载不了"。
 */
import assert from "node:assert/strict";
import * as hostFs from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createCapdFsHost } from "../src/fs-capd.ts";
import { ModuleLoader } from "../src/module-loader.ts";
import { NodePtyUnavailableError, createNodePtyShim } from "../src/pty-shim.ts";
import { registerPtyShim } from "../src/native-shims.ts";
import { createHostTransport } from "./host-fs.mjs";

const fsHost = createCapdFsHost(createHostTransport());
const hostPath = { join, dirname, resolve, isAbsolute };
// ModuleLoader 只在这条路径上用 aw/awIter（CJS/JSON 不会碰），给最小实现即可。
const als = {
  async aw(value) {
    return value;
  },
  async *awIter(iterable) {
    yield* iterable;
  },
};

const createLoader = () =>
  new ModuleLoader({
    fs: fsHost,
    path: hostPath,
    als,
    builtinRequire: () => {
      throw new Error("this test must not require builtins");
    },
    process: { cwd: () => "/" },
  });

/** 假 node-pty：目录布局与加载顺序对齐真实包（见文件头）。 */
function writeFakeNodePty(root) {
  const packageDir = join(root, "node_modules/node-pty");
  const files = {
    "package.json": `{ "name": "node-pty", "version": "1.2.0-beta.15", "main": "./lib/index.js" }\n`,
    // 顺序是重点：exports.spawn 先赋值，随后 require("./unixTerminal") 抛错，
    // 于是模块缓存里留下 terminalCtor=undefined 的半成品。
    "lib/index.js": `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.spawn = spawn;
exports.fork = fork;
exports.createTerminal = createTerminal;
exports.open = open;
var terminalCtor;
terminalCtor = require("./unixTerminal").UnixTerminal;
function spawn(file, args, opt) { return new terminalCtor(file, args, opt); }
function fork(file, args, opt) { return new terminalCtor(file, args, opt); }
function createTerminal(file, args, opt) { return new terminalCtor(file, args, opt); }
function open(options) { return terminalCtor.open(options); }
exports.native = require("./utils").loadNativeModule("pty").module;
`,
    "lib/unixTerminal.js": `"use strict";
var utils = require("./utils");
var native = utils.loadNativeModule("pty");
var pty = native.module;
var UnixTerminal = function UnixTerminal(file) { this.file = file; };
UnixTerminal.open = function open(opt) { return null; };
exports.UnixTerminal = UnixTerminal;
`,
    // 与 node-pty 1.2.0-beta.15 的 lib/utils.js 同逻辑：dirs × relative。
    "lib/utils.js": `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.loadNativeModule = loadNativeModule;
function loadNativeModule(name) {
  var dirs = ["build/Release", "build/Debug", "prebuilds/".concat(process.platform, "-").concat(process.arch)];
  var relative = ["..", "."];
  var lastError;
  for (var i = 0; i < dirs.length; i++) {
    var d = dirs[i];
    for (var j = 0; j < relative.length; j++) {
      var r = relative[j];
      var dir = "".concat(r, "/").concat(d);
      try {
        return { dir: dir, module: require("".concat(dir, "/").concat(name, ".node")) };
      } catch (e) {
        lastError = e;
      }
    }
  }
  throw new Error("Failed to load native module: ".concat(name, ".node, checked: ").concat(dirs.join(", "), ": ").concat(lastError));
}
`,
  };
  for (const [name, content] of Object.entries(files)) {
    const file = join(packageDir, name);
    hostFs.mkdirSync(dirname(file), { recursive: true });
    hostFs.writeFileSync(file, content);
  }
  // 原生模块"确实在树里"：字节不是合法 JS（浏览器里也永远加载不了）。
  const prebuild = join(packageDir, "prebuilds", `${process.platform}-${process.arch}`, "pty.node");
  hostFs.mkdirSync(dirname(prebuild), { recursive: true });
  hostFs.writeFileSync(
    prebuild,
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0xff, 0xfe, 0xfd]),
  );
  return { packageDir, prebuild };
}

const root = hostFs.mkdtempSync(join(tmpdir(), "dshweb-pty-"));
const fake = writeFakeNodePty(root);
const parent = join(root, "entry.cjs");
after(() => hostFs.rmSync(root, { recursive: true, force: true }));

/** 取抛出的错误（断言类型用）。 */
function captureError(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail("期望抛错，但没有抛");
}

test("加载失败不留半成品：第一次与重试都报 pty.node（不出现 terminalCtor）", () => {
  const loader = createLoader();
  assert.ok(hostFs.existsSync(fake.prebuild), "前提：假 pty.node 真的在树里（不是缺文件）");

  const firstError = captureError(() => loader.requireFrom(parent, "node-pty"));
  assert.match(firstError.message, /Failed to load native module: pty\.node/);
  assert.match(
    firstError.message,
    /Cannot find module '\.\/prebuilds\//,
    "真实包的报错取的是 '.' 那一路的 MODULE_NOT_FOUND",
  );

  // Node 语义（module-loader 里已修）：求值抛错时模块从 cache 删除 → 第二次 require
  // 重新求值，得到**同一条**真实错误。修复前这里拿到的是半成品（`spawn` 已赋值、
  // `terminalCtor` 还是 undefined），用户点第二次重试看到的
  // "terminalCtor is not a constructor" 就是它。
  const secondError = captureError(() => loader.requireFrom(parent, "node-pty"));
  assert.match(secondError.message, /Failed to load native module: pty\.node/);
  assert.doesNotMatch(secondError.message, /terminalCtor/);
});

test("注册替身：require('node-pty') 不抛；spawn 抛可读错误，重试不出现 terminalCtor", () => {
  const loader = createLoader();
  const shim = registerPtyShim(loader);

  const first = loader.requireFrom(parent, "node-pty");
  assert.equal(first, shim, "虚拟模块优先于树里的真实 node-pty（真实包仍在磁盘上）");
  assert.ok(hostFs.existsSync(join(fake.packageDir, "lib/index.js")));

  const firstError = captureError(() =>
    first.spawn("/bin/bash", ["-i"], { name: "dumb", cols: 160, rows: 40, cwd: "/workspace" }),
  );
  assert.ok(firstError instanceof NodePtyUnavailableError);
  assert.equal(firstError.name, "NodePtyUnavailableError");
  assert.equal(firstError.code, "SUBPROCESS_PTY_UNAVAILABLE");
  assert.match(firstError.message, /no PTY is available/);
  assert.match(firstError.message, /bash tool/, "错误信息必须给出可执行的下一步");
  assert.match(firstError.message, /\/bin\/bash/);
  assert.doesNotMatch(firstError.message, /terminalCtor|Failed to load native module/);

  // 点"重试"：require 命中同一替身，错误与第一次**逐字相同**。
  const second = loader.requireFrom(parent, "node-pty");
  assert.equal(second, first);
  const retryError = captureError(() => second.spawn("/bin/bash", ["-i"], { name: "dumb" }));
  assert.equal(retryError.message, firstError.message);
  assert.equal(retryError.code, firstError.code);
});

test("API 形状：native/spawn/fork/createTerminal/open 与 node-pty 一致", () => {
  const shim = createNodePtyShim();
  assert.equal(shim.native, null, "非 Windows 下 node-pty 会在加载期取 pty.node；替身给 null");
  for (const name of ["spawn", "fork", "createTerminal", "open"]) {
    assert.equal(typeof shim[name], "function", `${name} 必须是函数`);
  }
  for (const call of [
    () => shim.spawn("/bin/bash", ["-i"], {}),
    () => shim.fork("/bin/bash", ["-i"], {}),
    () => shim.createTerminal("/bin/bash", ["-i"], {}),
    () => shim.open({ cols: 80, rows: 24 }),
  ]) {
    const error = captureError(call);
    assert.ok(error instanceof NodePtyUnavailableError);
    assert.equal(error.code, "SUBPROCESS_PTY_UNAVAILABLE");
    assert.doesNotMatch(error.message, /terminalCtor/);
  }
});

test("错误信息里的诊断可追加（不改变错误码）", () => {
  const shim = createNodePtyShim({ diagnostic: "native load failed: ELF is not JS" });
  const error = captureError(() => shim.spawn("sh"));
  assert.match(error.message, /diagnostic: native load failed: ELF is not JS/);
  assert.equal(error.code, "SUBPROCESS_PTY_UNAVAILABLE");
});

function createFakeTerminal(pid) {
  const dataListeners = new Set();
  const exitListeners = new Set();
  const state = { writes: [], resizes: [], kills: [], paused: 0, resumed: 0, destroyed: 0 };
  const terminal = {
    pid,
    cols: 80,
    rows: 24,
    onData(listener) {
      dataListeners.add(listener);
      return { dispose: () => dataListeners.delete(listener) };
    },
    onExit(listener) {
      exitListeners.add(listener);
      return { dispose: () => exitListeners.delete(listener) };
    },
    write(data) {
      state.writes.push(data);
    },
    resize(cols, rows) {
      state.resizes.push([cols, rows]);
    },
    kill(signal) {
      state.kills.push(signal ?? null);
    },
    pause() {
      state.paused += 1;
    },
    resume() {
      state.resumed += 1;
    },
    destroy() {
      state.destroyed += 1;
    },
    emitData(text) {
      for (const listener of dataListeners) listener(text);
    },
    emitExit(event) {
      for (const listener of exitListeners) listener(event);
    },
    state,
  };
  return terminal;
}

test("backend 接线口：spawn/fork/createTerminal 把参数原样转发，返回 node-pty 形状的终端", () => {
  const terminal = createFakeTerminal(4321);
  const calls = [];
  const backend = {
    spawn(file, args, options) {
      calls.push({ file, args, options });
      return terminal;
    },
  };
  const shim = createNodePtyShim({ backend });
  const args = ["-i", "--rcfile", "/tmp/dsh-bashrc"];
  const options = { name: "dumb", cols: 160, rows: 40, cwd: "/workspace", env: { TERM: "dumb" } };

  assert.equal(shim.spawn("/bin/bash", args, options), terminal);
  assert.equal(shim.fork("/bin/bash", args, options), terminal);
  assert.equal(shim.createTerminal("/bin/bash", args, options), terminal);
  assert.deepEqual(
    calls.map((call) => call.file),
    ["/bin/bash", "/bin/bash", "/bin/bash"],
  );
  assert.deepEqual(calls[0].args, args);
  assert.notEqual(calls[0].args, args, "args 要拷贝，不能把调用方的数组直接交给后端");
  assert.equal(calls[0].options, options);

  // DSH 的 Ve 包装只碰这些方法；顺带验证替身给出的对象形状够用。
  const seen = [];
  const disposable = terminal.onData((data) => seen.push(["data", data]));
  terminal.emitData("hello");
  assert.deepEqual(seen, [["data", "hello"]]);
  disposable.dispose();
  terminal.emitData("after-dispose");
  assert.equal(seen.length, 1, "dispose 之后不收数据");
  terminal.write("echo hi\r");
  terminal.resize(120, 30);
  terminal.kill("SIGTERM");
  terminal.pause();
  terminal.resume();
  terminal.destroy();
  assert.deepEqual(terminal.state.writes, ["echo hi\r"]);
  assert.deepEqual(terminal.state.resizes, [[120, 30]]);
  assert.deepEqual(terminal.state.kills, ["SIGTERM"]);
  assert.equal(terminal.state.paused, 1);
  assert.equal(terminal.state.resumed, 1);
  assert.equal(terminal.state.destroyed, 1);
});

test("backend 没有 open() 时 open 仍然诚实失败；有 open() 时转给后端", () => {
  const terminal = createFakeTerminal(7);
  const backend = { spawn: () => terminal };
  const shim = createNodePtyShim({ backend });
  const error = captureError(() => shim.open({ cols: 80, rows: 24 }));
  assert.ok(error instanceof NodePtyUnavailableError);

  const opened = [];
  backend.open = (options) => {
    opened.push(options);
    return terminal;
  };
  assert.equal(shim.open({ cols: 100, rows: 30 }), terminal);
  assert.deepEqual(opened, [{ cols: 100, rows: 30 }]);
});

test("registerPtyShim：只注册 node-pty 一个虚拟模块，并返回注册的实例", () => {
  const registered = new Map();
  const registry = {
    registerVirtual(specifier, exports) {
      registered.set(specifier, exports);
    },
  };
  const shim = registerPtyShim(registry, { diagnostic: "unit test" });
  assert.deepEqual([...registered.keys()], ["node-pty"]);
  assert.equal(registered.get("node-pty"), shim);
  const error = captureError(() => shim.spawn("sh"));
  assert.match(error.message, /diagnostic: unit test/);
});
