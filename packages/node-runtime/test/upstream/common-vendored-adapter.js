'use strict';

/**
 * vendored（真上游）用例的 `../common` 适配层 —— **harness 的一部分，不是上游文件**。
 *
 * 背景：`vendored/test/common/**` 是 nodejs/node v24.22.3 的原样文件，上游用例的
 * `require('../common')` 会命中 `vendored/test/common/index.js`。但上游 common 有三块
 * 语义依赖 Node 的"真进程"模型，浏览器 Worker 里的运行时没有：
 *
 *   1. `common.mustCall*` 在**进程 exit** 时结算（`process.on('exit', runCallChecks)`），
 *      我们的 `process.exit` 只是抛出 ERR_PROCESS_EXIT，exit 事件永远不会来 —— 账本
 *      永远不会被检查，等于假通过。这里换成 runner 可轮询的本地账本：
 *      `__pending()`（还差几次调用）/ `__check()`（结算结果）；runner 在文件跑完后检查。
 *   2. `common.skip()` 直接 `process.exit(0)`（"1..0 # Skipped" 是 TAP 语义）。这里改成
 *      抛 `ERR_UPSTREAM_TEST_SKIP`，runner 才能把它记成 **skip 而不是 fail**，并带上原因。
 *   3. 真进程相关的 helper（spawn/getTTYfd/isAlive…）在浏览器运行时里没有宿主能力，
 *      显式抛 `ERR_UPSTREAM_TEST_UNSUPPORTED`：runner 记 skip 并写原因，不静默通过。
 *
 * 另外补两个运行时缺口（截至 task-33 仍在 src/ 里缺，改 src 不在本任务写作用域）：
 *   - `process.config`：上游 common 在模块加载期就读 `process.config.variables.*`；
 *   - `process.umask`：上游 common 在加载期调 `process.umask(0o022)`。
 * 这两个字段的真实值来自 Node 的构建期（C++ 注入），这里补"官方 linux/arm64 release 的
 * release 配置"的最小集合，值不参与正确性断言（只在 common 加载期被读）。
 *
 * 其余 helper 全部来自真上游文件，不改写。加载顺序很重要：先补 process 字段，再 require
 * 上游 common（它加载期就会读 process.config）。
 */

const process = globalThis.process;
const assert = require('assert');
const { inspect } = require('util');

// ── 1. 补 process 缺口（在 require 上游 common 之前）─────────────────────────────
if (process.config === undefined) {
  process.config = {
    variables: {
      node_shared: false,
      v8_enable_i18n_support: 1,
      asan: 0,
      debug: false,
    },
    target_defaults: { default_configuration: 'Release' },
  };
}
if (typeof process.umask !== 'function') {
  const DEFAULT_UMASK = 0o022;
  process.umask = () => DEFAULT_UMASK;
}

// ── 2. 补 net 的 autoSelectFamily 默认值（上游 common 加载期就会调用）────────────────
// 上游 common/index.js 在模块加载期执行：
//   net.setDefaultAutoSelectFamilyAttemptTimeout(platformTimeout(net.getDefaultAutoSelectFamilyAttemptTimeout() * 10))
// 我们的 net 是 Node lib 原码 + binding 假面，`getDefaultAutoSelectFamilyAttemptTimeout()` 依赖
// 的 tcp_wrap 常量缺失时返回 NaN → 上游 setter 的 validateInteger 直接抛 ERR_OUT_OF_RANGE。
// 这里只替换"明确坏掉"的两个函数（值取 Node 默认 250ms），不覆盖正常实现。
const net = require('net');
let autoSelectFamilyUsable = false;
try {
  const value = net.getDefaultAutoSelectFamilyAttemptTimeout();
  autoSelectFamilyUsable = typeof value === 'number' && Number.isFinite(value);
} catch {
  autoSelectFamilyUsable = false;
}
if (!autoSelectFamilyUsable) {
  let defaultAutoSelectFamilyAttemptTimeout = 250;
  net.getDefaultAutoSelectFamilyAttemptTimeout = () => defaultAutoSelectFamilyAttemptTimeout;
  net.setDefaultAutoSelectFamilyAttemptTimeout = (value) => {
    if (!Number.isInteger(value) || value < 10) {
      throw Object.assign(new RangeError(`The value of "value" is out of range. It must be an integer >= 10. Received ${String(value)}`), {
        code: 'ERR_OUT_OF_RANGE',
      });
    }
    defaultAutoSelectFamilyAttemptTimeout = value;
  };
}

// ── 3. 真上游 common ────────────────────────────────────────────────────────────
const upstream = require('./vendored/test/common/index.js');

// ── 4. mustCall 账本（替换上游"exit 时结算"的实现）─────────────────────────────
const SKIP_CODE = 'ERR_UPSTREAM_TEST_SKIP';
const UNSUPPORTED_CODE = 'ERR_UPSTREAM_TEST_UNSUPPORTED';

function makeError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 账本条目：`{ exact }` 精确次数 / `{ minimum }` 下限；calls 由 wrapper 递增。 */
const callTrackers = [];

function _mustCallInner(fn, criteria = 1, field = 'exact') {
  if (typeof fn === 'number') {
    criteria = fn;
    fn = () => {};
  } else if (fn === undefined) {
    fn = () => {};
  }
  if (typeof fn !== 'function') throw new TypeError(`common.mustCall 需要函数，收到 ${typeof fn}`);
  if (typeof criteria !== 'number') throw new TypeError(`Invalid ${field} value: ${inspect(criteria)}`);

  const tracker = { [field]: criteria, actual: 0, name: fn.name || '<anonymous>' };
  callTrackers.push(tracker);
  const wrapped = function mustCallWrapper(...args) {
    tracker.actual += 1;
    return fn.apply(this, args);
  };
  // 上游会复刻 fn 的 name/length（有的用例断言函数元信息），这里保持一致。
  Object.defineProperties(wrapped, {
    name: { value: fn.name, writable: false, enumerable: false, configurable: true },
    length: { value: fn.length, writable: false, enumerable: false, configurable: true },
  });
  return wrapped;
}

const mustCall = (fn, exact) => _mustCallInner(fn, exact, 'exact');
const mustCallAtLeast = (fn, minimum) => _mustCallInner(fn, minimum, 'minimum');
const mustSucceed = (fn, exact) =>
  mustCall(function mustSucceedCallback(error, ...args) {
    assert.ifError(error);
    if (typeof fn === 'function') return fn.apply(this, args);
  }, exact);

/** runner 轮询：还有多少条账本没结清（0 = 可以判定文件跑完了）。 */
function __pending() {
  let pending = 0;
  for (const tracker of callTrackers) {
    if ('minimum' in tracker) {
      if (tracker.actual < tracker.minimum) pending += 1;
    } else if (tracker.actual !== tracker.exact) {
      pending += 1;
    }
  }
  return pending;
}

/** runner 结算：返回所有未满足的账本（空数组 = 通过）。 */
function __check() {
  const problems = [];
  for (const tracker of callTrackers) {
    if ('minimum' in tracker) {
      if (tracker.actual < tracker.minimum) {
        problems.push(`${tracker.name}：期望至少调用 ${tracker.minimum} 次，实际 ${tracker.actual} 次`);
      }
    } else if (tracker.actual !== tracker.exact) {
      problems.push(`${tracker.name}：期望恰好调用 ${tracker.exact} 次，实际 ${tracker.actual} 次`);
    }
  }
  return problems;
}

// ── 5. skip / 宿主能力缺失 ──────────────────────────────────────────────────────
function printSkipMessage(msg) {
  console.log(`1..0 # Skipped: ${msg}`);
}

/** 上游语义是 printSkipMessage + process.exit(0)；这里改成可分类的异常。 */
function skip(msg = 'unavailable') {
  printSkipMessage(msg);
  throw makeError(String(msg), SKIP_CODE);
}

function unsupported(name, why) {
  throw makeError(`common.${name} 在浏览器运行时里不可用：${why}`, UNSUPPORTED_CODE);
}

/**
 * 需要真宿主（子进程 / 终端 fd / 进程信号）的 helper：显式 unsupported。
 * 上游用例误用它们时，runner 把整文件记 skip 并写原因，而不是伪造通过或报成运行时差异。
 */
const HOST_DEPENDENT = {
  spawnPromisified: '需要真正 spawn 子进程（P4 未做）',
  childShouldThrowAndAbort: '需要真正 spawn 子进程（P4 未做）',
  getTTYfd: '需要真实 tty fd（浏览器 Worker 没有）',
  isAlive: '需要真实进程表（process.kill 只映射 guest）',
};

// ── 6. 组装：真上游 common + 上面这些覆盖 ──────────────────────────────────────
const overrides = {
  mustCall,
  mustCallAtLeast,
  mustSucceed,
  skip,
  __pending,
  __check,
  __reset() {
    callTrackers.length = 0;
  },
};
for (const [name, why] of Object.entries(HOST_DEPENDENT)) {
  overrides[name] = () => unsupported(name, why);
}

module.exports = new Proxy(upstream, {
  get(target, property, receiver) {
    if (property in overrides) return overrides[property];
    // 其余属性（isWindows/fixtures/tmpdir/expectsError/…）透传给上游；上游自己的 Proxy
    // 对未声明属性会抛 "Using invalid common property"，保持这个行为。
    return Reflect.get(target, property, receiver);
  },
});
