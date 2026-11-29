/**
 * Node 官方测试子集 runner（Node 宿主模式，无浏览器依赖；测试期不联网）。
 *
 * 做什么：把上游用例逐个放进**我们的 Node 运行时**（vendored Node 24 lib + internalBinding
 * 假面 + ModuleLoader）里执行，输出每个文件的 pass/fail/skip、首个失败（含栈首行）与分档统计。
 * 两种来源：
 *   - `adapted`  ：`test/upstream/node/`，早期"离线转写"的 24 个文件（网络不可用时手写）；
 *   - `vendored` ：`test/upstream/vendored/test/parallel/`，nodejs/node v24.22.3 的**原样文件**，
 *                  由 `tools/fetch-node-tests.mjs` 可复现 vendor。真 `test/common` 在
 *                  `vendored/test/common/`，入口处套一层 harness 适配（见 common-vendored-adapter.js）。
 *
 * 已知差异记在 `expected-failures.json`（每条带 `source`，防止 adapted/vendored 同名串档），
 * 因此"新通过"（XPASS）会显眼地报出来。
 *
 * 三种跑法要点：
 *   1. 每次 `assembleRuntime` 建一个**干净运行时**（模块缓存/全局互不污染）；
 *   2. 用宿主 fs 的 capability 传输，并把 posix 虚拟根映射到真实目录：
 *        /upstream → 本目录（两种来源的用例 + common + fixtures）
 *        /work     → 临时 cwd
 *        /tmp      → 临时 tmpdir（真 test/common 的 NODE_TEST_DIR 指向这里）
 *      运行时按 linux 语义工作（production 就是 linux/arm64），路径必须是 posix 绝对路径，
 *      而宿主 fs 在 Windows 上要平台路径 —— 映射层只做这件事。
 *   3. `node:test` 用 `node-test-shim.mjs` 的替身注入（真 node:test 现在装不上，另立任务）。
 *
 * 为什么 `loader.loadSpecifier` 要补一层：`ModuleLoader.registerVirtual()` 目前只影响宿主侧的
 * `requireFrom()/loadFromUrl()`；用户模块里的 `require()` 走内部 `loadSpecifier()`，它先判内建
 * 模块再走 fs 解析，不查虚拟模块表。所以 `require('node:test')` 会被当成真内建模块加载。
 * 这里在**实例上**包一层（不改 src，注释里写清楚），让注册过的虚拟模块对用户代码可见；
 * vendored 用例的 `require('../common')` 也在这里改投到真 common 的适配层。
 * 如果哪天 module-loader 改了内部结构，下面的守卫会显式报错而不是静默失效。
 *
 * 用法：
 *   node test/upstream/runner.mjs                    # 两种来源全部跑（unsupported 标 skip）
 *   node test/upstream/runner.mjs --source=vendored  # 只跑真上游文件
 *   node test/upstream/runner.mjs --source=adapted   # 只跑离线转写
 *   node test/upstream/runner.mjs --verbose          # 每个用例明细
 *   node test/upstream/runner.mjs --filter=path      # 文件名包含 path
 *   node test/upstream/runner.mjs --file=test/parallel/test-path-basename.js  # 单跑（调试）
 *   node test/upstream/runner.mjs --json             # 末尾多打一行 JSON 结果（给 CI/agent 读）
 */
import { constants as HOST_FS_CONSTANTS, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { assembleRuntime } from "../../src/index.ts";
import { normalizeAbsolute } from "../../src/fs-tree.ts";
import { createHostTransport } from "../host-fs.mjs";
import { createNodeTestShim } from "./node-test-shim.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, "..", "..");
const VENDOR = join(PKG, "vendor");
const VENDORED_ROOT = join(HERE, "vendored");
const ADAPTER_VIRTUAL = "/upstream/common-vendored-adapter.js";
const VENDORED_PARALLEL = "/upstream/vendored/test/parallel";

/** 宿主侧的真全局/模块引用：运行时 installGlobals 会覆盖 globalThis，先存好。 */
const HOST = {
  process,
  Buffer,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  setImmediate: globalThis.setImmediate,
  clearImmediate: globalThis.clearImmediate,
};

/** 每个文件临时换掉、跑完必须还原的全局（否则下一个文件/宿主进程行为漂移）。 */
const RUNTIME_GLOBALS = [
  "process",
  "Buffer",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "setImmediate",
  "clearImmediate",
  "internalBinding",
  "getInternalBinding",
];

const SKIP_CODE = "ERR_UPSTREAM_TEST_SKIP";
const UNSUPPORTED_CODE = "ERR_UPSTREAM_TEST_UNSUPPORTED";

/**
 * 常驻的未捕获错误收集器（**整个 runner 生命周期只注册一次**）。
 *
 * 为什么要常驻而不是每个文件临时挂/摘：上游用例经常把断言放进定时器/回调，文件"判定跑完"
 * 之后还可能有迟到的抛错；如果在文件的 handler 已摘掉、下一个文件的 handler 还没挂上的空窗
 * 里抛出，宿主 Node 会直接以 uncaughtException 退出，整个回归停在那里。这里始终兜住，
 * 有 owner 时记到当前文件，没有时只 warn 不崩。
 */
const UNCAUGHT = { collector: undefined };
HOST.process.on("uncaughtException", (error) => {
  if (UNCAUGHT.collector !== undefined) UNCAUGHT.collector.push(error);
  else console.warn("[upstream] 文件判定结束后收到迟到的异步异常（已忽略）：", error?.message ?? error);
});
HOST.process.on("unhandledRejection", (reason) => {
  if (UNCAUGHT.collector !== undefined) UNCAUGHT.collector.push(reason);
  else console.warn("[upstream] 文件判定结束后收到迟到的 unhandledRejection（已忽略）：", reason?.message ?? reason);
});

const WORK_ROOT = realpathSync(mkdtempSync(join(tmpdir(), "dshweb-upstream-")));
const WORK_CWD = join(WORK_ROOT, "cwd");
const WORK_TMP = join(WORK_ROOT, "tmp");
mkdirSync(WORK_CWD, { recursive: true });
mkdirSync(join(WORK_TMP, "dshweb-upstream-tmp"), { recursive: true });

const MOUNTS = [
  { virtual: "/upstream", real: HERE },
  { virtual: "/work", real: WORK_CWD },
  { virtual: "/tmp", real: WORK_TMP },
].map((mount) => ({ ...mount, real: realpathSync(mount.real) }));

const EMPTY = new Uint8Array(0);
const IS_WINDOWS = process.platform === "win32";

/** 真实路径 => 虚拟 posix 路径（可能没有挂载点，返回 undefined）。 */
function toVirtual(realPath) {
  if (typeof realPath !== "string") return undefined;
  for (const mount of MOUNTS) {
    if (realPath.length < mount.real.length) continue;
    const head = realPath.slice(0, mount.real.length);
    if (IS_WINDOWS ? head.toLowerCase() !== mount.real.toLowerCase() : head !== mount.real) continue;
    const rest = realPath.slice(mount.real.length);
    if (rest !== "" && !rest.startsWith("\\") && !rest.startsWith("/")) continue;
    return `${mount.virtual}${rest.replaceAll("\\", "/")}`;
  }
  return undefined;
}

/**
 * 运行时按 `platform: "linux"` 取 Linux 的 `O_*` 常量（与浏览器里 capd 的语义一致），
 * 但 upstream 的宿主进程可能是 Windows：数字 flags 直接交给宿主 `node:fs` 会被按
 * Windows 常量解释 —— Linux 的 `O_APPEND=1024` 在 Windows 是 `O_EXCL`、`O_CREAT=64`
 * 不是 `O_CREAT`，打开文件表现为 ENOENT/EINVAL。这里按位重映射到宿主取值；
 * Linux 宿主上两个表一致，翻译是恒等。
 *
 * 为什么在 harness 而不是 runtime 里做：数字 flags 是"运行时平台 ↔ 宿主平台"的适配，
 * 浏览器里宿主是 guest 的 Linux capd，不需要翻译；只有 Windows 上的 upstream 回归需要。
 * 在补 `binding.rmSync`（task-37）之前 fs 用例全卡在 `tmpdir.refresh()`，到不了这里。
 */
const LINUX_OPEN_FLAGS = [
  [64, "O_CREAT"], // Linux 0o100 / Windows 0o400
  [128, "O_EXCL"], // Linux 0o200 / Windows 0o2000
  [512, "O_TRUNC"], // 两边都是 0o1000
  [1024, "O_APPEND"], // Linux 0o2000 / Windows 0o10
];
const LINUX_OPEN_ACCESS_MASK = 3; // O_RDONLY/WRONLY/RDWR 的取值两边一致
function translateOpenFlags(flags) {
  if (typeof flags !== "number") return flags;
  let translated = flags & LINUX_OPEN_ACCESS_MASK;
  for (const [linuxFlag, hostName] of LINUX_OPEN_FLAGS) {
    if ((flags & linuxFlag) !== linuxFlag) continue;
    const hostFlag = HOST_FS_CONSTANTS[hostName];
    if (typeof hostFlag === "number") translated |= hostFlag;
  }
  return translated;
}

/**
 * host transport 的路径映射层：posix 虚拟路径 ↔ 宿主平台路径。
 * 只映射"参与路径解析/落盘"的字段（见 `PATH_PARAMS`）；`symlink` 的 target 原样透传，
 * 保持"链接目标相对链接所在目录"的语义不被这层改写。
 */
function createMappedTransport() {
  const inner = createHostTransport();
  const PATH_PARAMS = ["path", "from", "to", "existing", "next", "prefix", "cwd"];
  let cwdPath = "/work";

  const toReal = (value) => {
    if (typeof value !== "string") return value;
    const absolute = value.startsWith("/") ? normalizeAbsolute(value) : normalizeAbsolute(`${cwdPath}/${value}`);
    for (const mount of MOUNTS) {
      if (absolute === mount.virtual) return mount.real;
      if (!absolute.startsWith(`${mount.virtual}/`)) continue;
      const rest = absolute.slice(mount.virtual.length).replaceAll("/", sep);
      return `${mount.real}${rest}`;
    }
    throw Object.assign(new Error(`ENOENT: no such file or directory, open '${value}'`), {
      code: "ENOENT",
      errno: -4058,
      syscall: "open",
      path: value,
    });
  };

  return {
    sync(method, params = {}, body = EMPTY) {
      const mapped = { ...params };
      for (const key of PATH_PARAMS) {
        if (typeof mapped[key] === "string") mapped[key] = toReal(mapped[key]);
      }
      // 数字 open flags 是 Linux 语义（运行时 platform=linux）：Windows 宿主上必须翻译。
      if (method === "fd-open") mapped.flags = translateOpenFlags(mapped.flags);
      let result;
      try {
        result = inner.sync(method, mapped, body);
      } catch (error) {
        // 宿主错误把真实平台路径带出来（如 EEXIST 的 `error.path`）；posix 名字空间要还回去，
        // 否则用例里 `assert.strictEqual(err.path, d)` 拿虚拟路径比不过。
        if (error !== null && typeof error === "object") {
          for (const key of ["path", "dest"]) {
            if (typeof error[key] !== "string") continue;
            const virtual = toVirtual(error[key]);
            if (virtual !== undefined) error[key] = virtual;
          }
        }
        throw error;
      }
      // 宿主要把 posix 名字空间还回去：模块加载器拿 realpath 当模块缓存键，平台路径会让
      // 同一个文件出现两份模块（Node 语义要求同一 realpath 只有一份）。
      if ((method === "realpath" || method === "mkdtemp") && result.value !== null && typeof result.value === "object") {
        const value = result.value;
        if (typeof value.path === "string") {
          const virtual = toVirtual(value.path);
          if (virtual !== undefined) result.value = { ...value, path: virtual };
        }
      }
      return result;
    },
    setCwd(next) {
      cwdPath = next;
    },
  };
}

function saveGlobals() {
  return Object.fromEntries(RUNTIME_GLOBALS.map((key) => [key, globalThis[key]]));
}

function restoreGlobals(saved) {
  // 注意：清理路径**不能用 for...of / spread**（它们会走 %ArrayIteratorPrototype%.next，
  // 而这正是某些上游用例故意 monkeypatch 的东西）。下面全部走下标循环。
  const entries = Object.entries(saved);
  for (let index = 0; index < entries.length; index += 1) {
    const key = entries[index][0];
    const value = entries[index][1];
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
}

/**
 * 用户代码与 runner 同 realm：上游用例会**故意** monkeypatch 内建（CallTracker 用例把
 * `%ArrayIteratorPrototype%.next` 换成 mustNotCall 来验证库不触发迭代器）。文件失败时这些
 * 补丁来不及还原，会漏到 runner 自己的 `for...of`/`console.log` 上 —— 上面那次
 * "runner 自身失败"就是这么来的（报错栈落在 runner.mjs 的 for 循环）。
 *
 * 防御：模块加载时给常用内建对象拍一份描述符快照，每个文件跑完把"新增/被改"的属性还原。
 * 这不是沙箱（做不到完全隔离），只把泄漏面压到"测试故意改的内建不会污染后续文件/runner"。
 */
function intrinsicTargets() {
  const targets = [
    Object.prototype, Function.prototype, Array.prototype, String.prototype, Number.prototype,
    Boolean.prototype, BigInt.prototype, Symbol.prototype, Promise.prototype, RegExp.prototype,
    Error.prototype, Map.prototype, Set.prototype, WeakMap.prototype, WeakSet.prototype,
    ArrayBuffer.prototype, DataView.prototype, Uint8Array.prototype, Buffer.prototype,
    Object, Array, String, Number, Boolean, Symbol, Promise, Reflect, JSON, Math, Date, RegExp, Error,
    Object.getPrototypeOf(async function () {}), Object.getPrototypeOf(function* () {}),
  ];
  const addIteratorPrototype = (iterator) => {
    const prototype = Reflect.getPrototypeOf(iterator);
    if (prototype !== null && prototype !== undefined) targets.push(prototype);
  };
  addIteratorPrototype([][Symbol.iterator]());
  addIteratorPrototype([].values());
  addIteratorPrototype([].entries());
  addIteratorPrototype(new Map()[Symbol.iterator]());
  addIteratorPrototype(new Map().entries());
  addIteratorPrototype(new Set()[Symbol.iterator]());
  addIteratorPrototype(new Set().values());
  addIteratorPrototype(""[Symbol.iterator]());
  addIteratorPrototype(/a/u[Symbol.matchAll]("a")[Symbol.iterator]());
  addIteratorPrototype(new Uint8Array()[Symbol.iterator]());
  return [...new Set(targets)];
}

function snapshotDescriptors(target) {
  const descriptors = new Map();
  const keys = Reflect.ownKeys(target);
  for (let index = 0; index < keys.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(target, keys[index]);
    if (descriptor !== undefined) descriptors.set(keys[index], descriptor);
  }
  return descriptors;
}

function sameDescriptor(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return (
    Object.is(a.value, b.value) &&
    a.get === b.get &&
    a.set === b.set &&
    a.writable === b.writable &&
    a.enumerable === b.enumerable &&
    a.configurable === b.configurable
  );
}

function restoreDescriptors(target, snapshot) {
  const keys = Reflect.ownKeys(target);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    const original = snapshot.get(key);
    if (original === undefined) {
      // 用例新加的属性：删掉（不可配置就留着，但至少不再新增）。
      try {
        delete target[key];
      } catch {
        /* 不可配置的属性删不掉，留给下个文件；至少不再让 runner 崩。 */
      }
      continue;
    }
    const current = Object.getOwnPropertyDescriptor(target, key);
    if (!sameDescriptor(current, original)) {
      try {
        Object.defineProperty(target, key, original);
      } catch {
        /* 同上：尽力而为，不因为清理失败中断整轮回归。 */
      }
    }
  }
  // 快照里有、现在被删掉的属性：补回来（Map.forEach 不走 ArrayIterator，避免再踩 monkeypatch）。
  snapshot.forEach((descriptor, key) => {
    if (Object.getOwnPropertyDescriptor(target, key) === undefined) {
      try {
        Object.defineProperty(target, key, descriptor);
      } catch {
        /* ignore */
      }
    }
  });
}

const INTRINSIC_SNAPSHOT = intrinsicTargets().map((target) => [target, snapshotDescriptors(target)]);
const GLOBAL_SNAPSHOT = snapshotDescriptors(globalThis);

/** 每个文件跑完后清理用户代码留下的内建/全局污染（见 INTRINSIC_SNAPSHOT 注释）。 */
function restoreIntrinsics() {
  // 下标循环：清理路径自身不能走 ArrayIterator（可能正是被用例 patch 的对象）。
  for (let index = 0; index < INTRINSIC_SNAPSHOT.length; index += 1) {
    restoreDescriptors(INTRINSIC_SNAPSHOT[index][0], INTRINSIC_SNAPSHOT[index][1]);
  }
  restoreDescriptors(globalThis, GLOBAL_SNAPSHOT);
}

/**
 * 让 `registerVirtual()` 注册的模块对用户代码的 `require()` 也可见，
 * 并把 vendored 用例的 `../common` 改投到真 common 的适配层（见文件头）。
 * 见文件头的"为什么 loader.loadSpecifier 要补一层"。
 */
function installVirtualForUserCode(loader, virtuals, options = {}) {
  const original = loader.loadSpecifier;
  if (typeof original !== "function") {
    throw new Error("upstream runner: ModuleLoader 没有 loadSpecifier（内部结构变了，runner 要跟着更新）");
  }
  const vendoredCommon = options.vendoredCommon;
  loader.loadSpecifier = function patchedLoadSpecifier(parentFilename, specifier, edge) {
    if (typeof specifier === "string") {
      if (virtuals.has(specifier)) return virtuals.get(specifier);
      // vendored/test/parallel 里的 `require('../common')`：真 common 需要一个 tracker/skip 适配层，
      // 否则上游 mustCall 账本永远不结算（进程 exit 不会发生）。
      if (
        vendoredCommon !== undefined &&
        specifier === "../common" &&
        typeof parentFilename === "string" &&
        parentFilename.startsWith(VENDORED_PARALLEL)
      ) {
        return vendoredCommon;
      }
    }
    return original.call(this, parentFilename, specifier, edge);
  };
}

function sleep(ms) {
  return new Promise((resolveSleep) => HOST.setTimeout(resolveSleep, ms));
}

function activeHandleCount() {
  const probe = HOST.process._getActiveHandles;
  if (typeof probe !== "function") return 0;
  try {
    return probe
      .call(HOST.process)
      .filter((handle) => handle !== HOST.process.stdout && handle !== HOST.process.stderr && handle !== HOST.process.stdin)
      .length;
  } catch {
    return 0;
  }
}

/** 把错误归纳成 "名字: 消息" 与栈里第一条指向用例文件的帧。 */
function describeError(error) {
  const isError = error instanceof Error;
  const name = isError ? error.name : typeof error;
  const message = isError ? error.message : String(error);
  const stack = isError && typeof error.stack === "string" ? error.stack.split("\n") : [];
  const frame =
    stack.find((line) => /^\s+at /.test(line) && !/node:internal|runner\.mjs|node-test-shim\.mjs|common-vendored-adapter\.js/.test(line)) ??
    stack[1];
  return {
    firstLine: `${name}: ${message}`,
    frame: typeof frame === "string" ? frame.trim() : "",
    stackText: typeof error?.stack === "string" ? error.stack : "",
  };
}

/** 错误分类：替身/adapter 主动 skip 或 unsupported → skip，其余是失败。 */
function classifyError(error) {
  const code = error !== null && typeof error === "object" ? error.code : undefined;
  if (code === SKIP_CODE || code === UNSUPPORTED_CODE) {
    return { status: "skip", reason: `${error.name}: ${error.message}` };
  }
  // 上游 `common.skip()` 的语义是 process.exit(0)（TAP "1..0 # Skipped"）。运行时里 exit 是
  // 抛 ERR_PROCESS_EXIT；退出码 0 的按 skip 处理（我们无法区分"跑完退出"与"主动跳过"，
  // 保守记为 skip 并写清原因，不伪造通过）。
  if (code === "ERR_PROCESS_EXIT") {
    if (error.exitCode === 0) {
      return { status: "skip", reason: "用例调用 process.exit(0)（上游以进程退出表示跳过/结束）" };
    }
    return { status: "fail", ...describeError(error) };
  }
  if (error !== null && typeof error === "object" && error.name === "SkipTest") {
    return { status: "skip", reason: `${error.name}: ${error.message}` };
  }
  return { status: "fail", ...describeError(error) };
}

/**
 * 老式上游用例（不 import node:test，靠顶层断言 + 回调）的"跑完了"判定：
 * 既要求 `common.mustCall` 账本结清，也要求宿主事件循环里没有遗留句柄（setTimeout 回调
 * 里做断言的老式用例必须等它执行完）。
 */
async function settleOldStyle(common, uncaught, baselineHandles, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  let quiet = 0;
  while (performance.now() < deadline) {
    if (uncaught.length > 0) return false;
    const pending = typeof common.__pending === "function" ? common.__pending() : 0;
    const handles = activeHandleCount();
    if (pending === 0 && handles <= baselineHandles) {
      quiet += 1;
      if (quiet >= 3) return true;
    } else {
      quiet = 0;
    }
    await sleep(10);
  }
  return false;
}

async function runRuntimeFile(entry, options) {
  const savedGlobals = saveGlobals();
  // installGlobals 用 `??=` 装 Buffer；Node 宿主里全局已有 Buffer，先置空才能换成运行时的。
  globalThis.Buffer = undefined;
  const uncaught = [];
  // 交给常驻收集器（见 UNCAUGHT 注释）；文件结束后清空归属，迟到错误只 warn。
  UNCAUGHT.collector = uncaught;
  const startedAt = performance.now();
  const transport = createMappedTransport();
  try {
    const bootstrap = assembleRuntime({
      transport,
      assets: options.assets,
      cwd: "/work",
      platform: "linux",
      arch: "arm64",
      env: {
        HOME: "/work",
        USERPROFILE: "/work",
        DSH_HOME: "/work/dsh-home",
        TMPDIR: "/tmp",
        TEMP: "/tmp",
        TMP: "/tmp",
        PATH: "/usr/bin:/bin",
        // 真 test/common/tmpdir.js 用 NODE_TEST_DIR 决定写哪里；不指向 /tmp 会写进 vendored 树。
        NODE_TEST_DIR: "/tmp",
        // 上游 common 加载期会解析用例头部的 `// Flags:` 并 spawn 子进程重跑；harness 不注入
        // CLI flags，直接关掉这段检查（带 Flags 的文件不进第一版清单）。
        NODE_SKIP_FLAG_CHECK: "1",
        TEST_SERIAL_ID: String(options.serialId),
      },
      argv: ["/usr/bin/node", entry.virtual],
      installGlobals: true,
      stdout: { write: () => true },
      stderr: { write: () => true },
    });
    const { loader } = bootstrap;
    const shim = createNodeTestShim();
    const virtuals = new Map([["node:test", shim.api]]);

    // 先建 common：adapted 用离线替身；vendored 用"真 common + harness 适配层"。
    let common;
    let vendoredCommon;
    if (entry.source === "vendored") {
      // 适配层会先补 process.config/process.umask，再 require 真 common（加载期就依赖它们）。
      vendoredCommon = loader.load(ADAPTER_VIRTUAL, "cjs");
      common = vendoredCommon;
    } else {
      common = loader.load("/upstream/common.js", "cjs");
    }
    installVirtualForUserCode(loader, virtuals, { vendoredCommon });
    for (const [specifier, exports] of virtuals) loader.registerVirtual(specifier, exports);
    const baselineHandles = activeHandleCount();

    let loadFailure;
    try {
      loader.load(entry.virtual, "cjs");
    } catch (error) {
      loadFailure = error;
    }
    if (loadFailure !== undefined) {
      const classified = classifyError(loadFailure);
      if (classified.status === "skip") {
        return { status: "skip", reason: classified.reason, testResults: [], durationMs: performance.now() - startedAt };
      }
      return { ...classified, durationMs: performance.now() - startedAt, tests: [] };
    }

    const testResults = [];
    if (shim.hasTests()) {
      const { results } = await shim.run();
      testResults.push(...results);
      const failed = results.filter((result) => !result.ok);
      const skipped = results.filter((result) => result.ok && result.skipped);
      if (failed.length > 0) {
        const first = failed[0];
        const details = describeError(first.error);
        return {
          status: "fail",
          ...details,
          firstTest: first.name,
          testResults,
          durationMs: performance.now() - startedAt,
        };
      }
      if (uncaught.length > 0) {
        const details = describeError(uncaught[0]);
        return { status: "fail", ...details, reasonHint: "用例之外的异步回调抛错", testResults, durationMs: performance.now() - startedAt };
      }
      const problems = typeof common.__check === "function" ? common.__check() : [];
      if (problems.length > 0) {
        return {
          status: "fail",
          firstLine: `mustCall 账本未结清：${problems[0]}`,
          frame: "",
          testResults,
          durationMs: performance.now() - startedAt,
        };
      }
      if (skipped.length > 0 && skipped.length === results.length) {
        return { status: "skip", reason: "所有子用例都被跳过", testResults, durationMs: performance.now() - startedAt };
      }
      return { status: "pass", testResults, durationMs: performance.now() - startedAt };
    }

    const settled = await settleOldStyle(common, uncaught, baselineHandles, options.asyncTimeoutMs);
    if (uncaught.length > 0) {
      const details = describeError(uncaught[0]);
      return { status: "fail", ...details, durationMs: performance.now() - startedAt };
    }
    if (!settled) {
      const pending = typeof common.__pending === "function" ? common.__pending() : 0;
      return {
        status: "fail",
        firstLine:
          pending > 0
            ? `mustCall 期望的回调没有在 ${String(options.asyncTimeoutMs)} ms 内被调用（未满足 ${String(pending)} 条）`
            : `异步用例在 ${String(options.asyncTimeoutMs)} ms 内没有跑完（事件循环仍有句柄）`,
        frame: "",
        durationMs: performance.now() - startedAt,
      };
    }
    const problems = typeof common.__check === "function" ? common.__check() : [];
    if (problems.length > 0) {
      return {
        status: "fail",
        firstLine: `mustCall 账本未结清：${problems[0]}`,
        frame: "",
        durationMs: performance.now() - startedAt,
      };
    }
    return { status: "pass", durationMs: performance.now() - startedAt };
  } finally {
    UNCAUGHT.collector = undefined;
    try {
      restoreGlobals(savedGlobals);
      // 用户代码与 runner 同 realm：把用例 monkeypatch 过的内建/全局还原（见 INTRINSIC_SNAPSHOT）。
      restoreIntrinsics();
    } catch (error) {
      // 清理失败不能拖垮整轮回归（否则一个坏用例让后面全部跑不了）：记一行，继续下一个。
      HOST.process.stderr.write(`[upstream] 还原全局/内建失败（继续下一个文件）：${error?.message ?? error}\n`);
    }
  }
}

/** 读资产（vendor 里的 Node lib bundle）：只读一次，所有文件共用。 */
function readAssets() {
  const index = JSON.parse(readFileSync(join(VENDOR, "index.json"), "utf8"));
  const bytes = new Uint8Array(readFileSync(join(VENDOR, "node-lib.bundle")));
  return { index, bytes };
}

function parseArgs(argv) {
  const options = {
    verbose: false,
    json: false,
    filter: undefined,
    file: undefined,
    source: "all",
    asyncTimeoutMs: 5000,
  };
  for (const arg of argv) {
    if (arg === "--verbose") options.verbose = true;
    else if (arg === "--json") options.json = true;
    else if (arg.startsWith("--filter=")) options.filter = arg.slice("--filter=".length);
    else if (arg.startsWith("--file=")) options.file = arg.slice("--file=".length);
    else if (arg.startsWith("--source=")) {
      const source = arg.slice("--source=".length);
      if (source !== "all" && source !== "adapted" && source !== "vendored") {
        console.error(`--source 只支持 all/adapted/vendored，收到：${source}`);
        process.exit(2);
      }
      options.source = source;
    } else if (arg.startsWith("--async-timeout=")) options.asyncTimeoutMs = Number(arg.slice("--async-timeout=".length));
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "用法：node test/upstream/runner.mjs [--verbose] [--json] [--source=all|adapted|vendored] " +
          "[--filter=<substr>] [--file=<adapted 文件名 | test/parallel/xxx.js>] [--async-timeout=<ms>]",
      );
      process.exit(0);
    } else {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
  }
  return options;
}

function loadJson(file) {
  return JSON.parse(readFileSync(join(HERE, file), "utf8"));
}

/** 一行统计：pass/fail/skip/todo 数。 */
function testCounts(testResults) {
  if (testResults === undefined || testResults.length === 0) return undefined;
  return {
    passed: testResults.filter((result) => result.ok && !result.skipped && !result.todo).length,
    failed: testResults.filter((result) => !result.ok).length,
    skipped: testResults.filter((result) => result.ok && result.skipped).length,
    todo: testResults.filter((result) => result.ok && result.todo).length,
  };
}

/** manifest 条目 → 统一形态（adapted/vendored 的路径与展示名）。 */
function normalizeEntry(entry) {
  if (entry.source === "vendored") {
    const upstreamPath = entry.upstreamPath;
    return {
      source: "vendored",
      file: upstreamPath,
      display: `vendored/${upstreamPath}`,
      virtual: `/upstream/vendored/${upstreamPath}`,
      tier: entry.tier ?? "pure",
      reason: entry.reason,
      category: entry.category,
    };
  }
  return {
    source: "adapted",
    file: entry.file,
    display: entry.file,
    virtual: `/upstream/node/${entry.file}`,
    tier: entry.tier ?? "pure",
    reason: entry.reason,
    category: entry.category,
  };
}

/** expected-failures.json 的索引键：source + 文件，两种来源同名也不串。 */
function expectedKey(source, file) {
  return `${source}:${file}`;
}

function emptySummary() {
  return { pass: 0, fail: 0, skip: 0, xfail: 0, xpass: 0 };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const manifest = loadJson("manifest.json");
  const expectedRaw = loadJson("expected-failures.json");
  const expected = new Map();
  for (const entry of expectedRaw.expectedFailures) {
    if (entry.source !== "adapted" && entry.source !== "vendored") {
      console.error(`[upstream] expected-failures.json 的条目缺 source（adapted|vendored）：${JSON.stringify(entry)}`);
      process.exit(2);
    }
    expected.set(expectedKey(entry.source, entry.file), entry);
  }

  // vendored 目录缺失（没跑过 fetch）时提前失败，给出可执行命令。
  if (manifest.files.some((entry) => entry.source === "vendored") && !existsSync(join(VENDORED_ROOT, "vendored-manifest.json"))) {
    console.error(
      "[upstream] vendored/ 缺失或不完整：先运行 `pnpm --filter @dshweb/node-runtime fetch:node-tests`（需要网络）" +
        "，或用已提交的 vendored 文件离线校验 `fetch:node-tests:check`。",
    );
    process.exit(2);
  }

  // --file=<name>：单独跑一个文件（调试用；不在 manifest 里也能跑，tier 记为 debug）。
  let entries;
  if (options.file === undefined) {
    entries = manifest.files
      .map(normalizeEntry)
      .filter((entry) => options.source === "all" || entry.source === options.source)
      .filter((entry) => options.filter === undefined || entry.file.includes(options.filter));
  } else {
    const isVendored = options.file.startsWith("test/") || options.file.startsWith("vendored/");
    const file = options.file.replace(/^vendored\//u, "").replace(/^test\/upstream\/node\//u, "");
    entries = [
      normalizeEntry(
        isVendored
          ? { source: "vendored", upstreamPath: file, tier: "debug" }
          : { source: "adapted", file, tier: "debug" },
      ),
    ];
  }
  if (entries.length === 0) {
    console.error(`没有匹配 --filter=${String(options.filter)} / --source=${options.source} 的用例`);
    process.exit(2);
  }

  const assets = readAssets();
  const countsOf = (source) => entries.filter((entry) => entry.source === source).length;
  console.log(
    `[upstream] Node 官方测试子集 · ${String(entries.length)} 个文件` +
      `（adapted ${String(countsOf("adapted"))} / vendored ${String(countsOf("vendored"))}` +
      ` · pure ${String(entries.filter((entry) => entry.tier === "pure").length)}` +
      ` / shim ${String(entries.filter((entry) => entry.tier === "shim").length)}` +
      ` / unsupported ${String(entries.filter((entry) => entry.tier === "unsupported").length)}）` +
      ` · Node lib ${manifest.sources.vendored.upstream.nodeVersion}`,
  );
  console.log(`[upstream] 运行时 platform=linux arch=arm64（与浏览器里一致）；用例目录：${HERE}`);

  const summary = { adapted: emptySummary(), vendored: emptySummary() };
  const failures = [];
  const startedAll = performance.now();
  const report = [];

  for (const [index, entry] of entries.entries()) {
    const bucket = summary[entry.source];
    const expectedEntry = expected.get(expectedKey(entry.source, entry.file));
    const expectedNote = expectedEntry === undefined ? "" : `（expected-failures 记录中）`;
    if (entry.tier === "unsupported") {
      bucket.skip += 1;
      const reason = entry.reason ?? "manifest 标为 unsupported";
      report.push({ ...entry, status: "skip", reason, counts: undefined, durationMs: 0 });
      console.log(`SKIP   ${entry.display.padEnd(52)} ${entry.tier.padEnd(12)} ${reason}`);
      continue;
    }

    let result;
    try {
      result = await runRuntimeFile(entry, { assets, asyncTimeoutMs: options.asyncTimeoutMs, serialId: index + 1 });
    } catch (error) {
      // 单个文件把 runner 自己搞崩（例如用例改了全局、异步晚抛）：记 fail，继续跑后面的。
      result = { status: "fail", ...describeError(error), durationMs: 0 };
    }
    const counts = testCounts(result.testResults);
    const pad = result.status === "pass" ? "PASS  " : result.status === "skip" ? "SKIP  " : "FAIL  ";
    const countsText =
      counts === undefined
        ? ""
        : `${String(counts.passed)}/${String(counts.passed + counts.failed + counts.skipped + counts.todo)} 用例` +
          (counts.skipped > 0 ? `（skip ${String(counts.skipped)}）` : "") +
          (counts.todo > 0 ? `（todo ${String(counts.todo)}）` : "");

    let label = pad;
    let detail = "";
    if (result.status === "fail" && expectedEntry !== undefined) {
      const match = expectedEntry.match;
      const matches = match === undefined || new RegExp(match, "u").test(result.firstLine);
      if (matches) {
        bucket.xfail += 1;
        label = "XFAIL ";
        detail = `已知差异：${expectedEntry.reason}`;
      } else {
        label = "FAIL  ";
        bucket.fail += 1;
        detail = `期望的失败原因已变化（expected-failures.json 里是「${expectedEntry.reason}」；实际：${result.firstLine}）`;
        failures.push({ source: entry.source, file: entry.file, line: result.firstLine, frame: result.frame });
      }
    } else if (result.status === "pass" && expectedEntry !== undefined) {
      bucket.xpass += 1;
      label = "XPASS ";
      detail = `已通过！可以从 expected-failures.json 删掉这条（原记录：${expectedEntry.reason}）`;
    } else if (result.status === "pass") {
      bucket.pass += 1;
    } else if (result.status === "skip") {
      bucket.skip += 1;
      detail = result.reason ?? "";
    } else {
      bucket.fail += 1;
      detail = `${result.firstLine}${result.firstTest === undefined ? "" : `（首个失败用例：${result.firstTest}）`}`;
      failures.push({ source: entry.source, file: entry.file, line: result.firstLine, frame: result.frame });
    }

    report.push({
      ...entry,
      status: result.status,
      label: label.trim().toLowerCase(),
      detail: detail === "" ? expectedNote : detail,
      counts,
      durationMs: result.durationMs,
    });
    console.log(
      `${label} ${entry.display.padEnd(52)} ${entry.tier.padEnd(12)} ${countsText.padEnd(18)} ${String(Math.round(result.durationMs)).padStart(6)} ms` +
        (detail === "" ? "" : `  ${detail}`),
    );
    if (result.status === "fail" && detail !== "") {
      if (result.frame !== undefined && result.frame !== "") console.log(`       ↳ ${result.frame}`);
      if (options.verbose && result.stackText !== undefined && result.stackText !== "") {
        for (const line of result.stackText.split("\n").slice(0, 12)) console.log(`       | ${line}`);
      }
    }
    if (options.verbose && result.testResults !== undefined) {
      for (const testResult of result.testResults) {
        const mark = !testResult.ok ? "  FAIL" : testResult.skipped ? "  skip" : testResult.todo ? "  todo" : "  ok";
        console.log(
          `       ${mark}  ${testResult.name}` +
            (testResult.error === undefined ? "" : ` — ${describeError(testResult.error).firstLine}`),
        );
      }
    }
  }

  // expected-failures.json 里指向不存在/未跑文件的条目：也要让人看到（否则"新通过"会被漏掉）。
  const allEntries = manifest.files.map(normalizeEntry);
  for (const entry of expectedRaw.expectedFailures) {
    const manifestEntry = allEntries.find((item) => item.source === entry.source && item.file === entry.file);
    if (manifestEntry === undefined) {
      console.log(`WARN   expected-failures.json 里的 [${entry.source}] ${entry.file} 不在 manifest 中`);
    } else if (manifestEntry.tier === "unsupported") {
      console.log(`WARN   expected-failures.json 里的 [${entry.source}] ${entry.file} 已标 unsupported（不再是"失败"）`);
    }
  }

  const elapsed = performance.now() - startedAll;
  const total = emptySummary();
  for (const bucket of Object.values(summary)) {
    for (const key of Object.keys(total)) total[key] += bucket[key];
  }
  const totalFiles = total.pass + total.xpass + total.xfail + total.fail + total.skip;
  const formatBucket = (bucket) =>
    `pass ${String(bucket.pass)} / xfail ${String(bucket.xfail)} / xpass ${String(bucket.xpass)} / ` +
    `skip ${String(bucket.skip)} / fail ${String(bucket.fail)}`;
  console.log("");
  for (const source of ["adapted", "vendored"]) {
    const count = entries.filter((entry) => entry.source === source).length;
    if (count > 0) console.log(`[upstream] ${source.padEnd(9)} ${String(count)} 个文件 · ${formatBucket(summary[source])}`);
  }
  console.log(`[upstream] 汇总：${String(totalFiles)} 个文件 · ${formatBucket(total)} · ${(elapsed / 1000).toFixed(1)} s`);
  if (failures.length > 0) {
    console.log(`[upstream] 未预期失败 ${String(failures.length)} 个：`);
    for (const failure of failures) {
      console.log(`  - [${failure.source}] ${failure.file}: ${failure.line}${failure.frame === "" ? "" : `\n    ${failure.frame}`}`);
    }
  }
  if (total.xpass > 0) {
    console.log(`[upstream] 有 ${String(total.xpass)} 个 XPASS：把对应条目从 expected-failures.json 删掉。`);
  }

  if (options.json) {
    console.log(
      JSON.stringify({
        source: manifest.sources.vendored.upstream,
        summary,
        totals: total,
        report: report.map((item) => ({
          source: item.source,
          file: item.file,
          tier: item.tier,
          status: item.status,
          detail: item.detail,
          counts: item.counts,
          durationMs: item.durationMs === undefined ? undefined : Math.round(item.durationMs),
        })),
        elapsedMs: Math.round(elapsed),
      }),
    );
  }

  rmSync(WORK_ROOT, { recursive: true, force: true });
  // 有未预期失败时非 0，CI 才能拦住回归；xfail/xpass 不算失败（改进只提示）。
  process.exit(total.fail === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("[upstream] runner 自身失败：", error);
  rmSync(WORK_ROOT, { recursive: true, force: true });
  process.exit(1);
});

