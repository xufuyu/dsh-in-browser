'use strict';

/**
 * 上游 `test/common/index.js` 的最小替身（离线 vendoring）。
 *
 * 为什么是"替身"而不是原文件：Node 的 test/common 依赖 fixtures、子进程、CLI 环境与
 * 测试运行器，体积远大于本 harness 的目标。这里按上游用法实现纯 JS 断言需要的子集：
 * `mustCall` / `mustCallAtLeast` / `mustNotCall` / `mustSucceed` / `expectsError` /
 * `skip` / 平台标志 / `fixtures` / `tmpdir` / `getArrayBufferViews`。
 *
 * 明确不支持的能力（spawn、expectWarning、expectUncaughtException …）在属性访问时抛
 * `ERR_UPSTREAM_TEST_UNSUPPORTED`；runner 捕获后把这个文件标成 **skip 并写明原因**，
 * 而不是假装通过。
 *
 * 本文件同时能被宿主 Node 直接 require（做用例期望值的 sanity check），所以只用标准 API。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SKIP_CODE = 'ERR_UPSTREAM_TEST_SKIP';
const UNSUPPORTED_CODE = 'ERR_UPSTREAM_TEST_UNSUPPORTED';

/** mustCall 系列的全局账本：runner 在文件跑完后调 `__check()` 结算。 */
const trackers = [];
const diagnostics = [];

function makeError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 显式跳过整个文件（上游 `common.skip(...)` 的语义）。 */
function skip(message = '上游用例要求跳过') {
  throw makeError(String(message), SKIP_CODE);
}

/** 替身里没有的 helper：显式报"不支持"，由 runner 转成 skip + 原因。 */
function unsupported(name, why) {
  throw makeError(`common.${name} 未实现：${why}`, UNSUPPORTED_CODE);
}

function expectFunction(value, name) {
  if (typeof value !== 'function') {
    throw new TypeError(`common.${name} 需要函数参数，收到 ${typeof value}`);
  }
  return value;
}

/** 账本条目：exact 精确次数；atLeast 为下限；max 用于 mustNotCall。 */
function addTracker({ name, exact, atLeast, getCalls, max }) {
  const tracker = { name, exact, atLeast, getCalls, max };
  trackers.push(tracker);
  return tracker;
}

/**
 * `common.mustCall([fn][, exact][, name])`：返回一个被调用次数受检查的包装函数。
 * `fn` 缺省是空函数（用于"这个回调必须被调 exact 次"）。
 */
function mustCall(fn, exact = 1, name = 'anonymous') {
  if (typeof fn === 'number') {
    name = typeof exact === 'string' ? exact : 'anonymous';
    exact = fn;
    fn = () => {};
  }
  if (fn === undefined) fn = () => {};
  expectFunction(fn, 'mustCall');
  let calls = 0;
  const wrapped = function mustCallWrapper(...args) {
    calls += 1;
    return fn.apply(this, args);
  };
  addTracker({ name: `${name} (mustCall)`, exact, atLeast: false, getCalls: () => calls });
  return wrapped;
}

/** 同 mustCall，但只检查下限（至少调用 `minimum` 次）。 */
function mustCallAtLeast(fn = () => {}, minimum = 1, name = 'anonymous') {
  expectFunction(fn, 'mustCallAtLeast');
  let calls = 0;
  const wrapped = function mustCallAtLeastWrapper(...args) {
    calls += 1;
    return fn.apply(this, args);
  };
  addTracker({ name: `${name} (mustCallAtLeast)`, exact: minimum, atLeast: true, getCalls: () => calls });
  return wrapped;
}

/** 返回一个"绝不允许被调用"的函数（被调用即失败）。 */
function mustNotCall(name = 'anonymous') {
  let calls = 0;
  const wrapped = function mustNotCallWrapper(...args) {
    calls += 1;
    diagnostics.push(`${name} 被调用了（mustNotCall），参数：${inspectArgs(args)}`);
    return undefined;
  };
  addTracker({ name: `${name} (mustNotCall)`, exact: 0, atLeast: false, getCalls: () => calls, max: 0 });
  return wrapped;
}

/** 回调风格：第一个参数是 Error 就抛出，否则调用 fn。 */
function mustSucceed(fn, name = 'anonymous') {
  expectFunction(fn, 'mustSucceed');
  const wrapped = function mustSucceedWrapper(error, ...args) {
    if (error !== null && error !== undefined && error !== false) throw error;
    return fn.apply(this, args);
  };
  return wrapped;
}

function inspectArgs(args) {
  try {
    return args.map((value) => (value instanceof Error ? `${value.name}: ${value.message}` : typeof value)).join(', ');
  } catch {
    return '<uninspectable>';
  }
}

/** 期望抛错的校验器：支持 `{ name, code, message, type, constructor }`。 */
function buildValidator(validate) {
  if (validate === undefined) return () => {};
  if (typeof validate === 'function') {
    if (validate.prototype instanceof Error || validate === Error) {
      return (error) => assert.ok(error instanceof validate, `期望错误是 ${validate.name}，实际 ${error.name}`);
    }
    return (error) => {
      const result = validate(error);
      if (result === false) assert.fail('expectsError 的校验函数返回 false');
    };
  }
  const checks = [];
  if (validate.name !== undefined) checks.push((error) => assert.strictEqual(error.name, validate.name));
  if (validate.code !== undefined) checks.push((error) => assert.strictEqual(error.code, validate.code));
  if (validate.type !== undefined) {
    checks.push((error) => assert.ok(error instanceof validate.type, `期望 ${validate.type.name}，实际 ${error.constructor?.name}`));
  }
  if (validate.constructor !== undefined) {
    checks.push((error) => assert.strictEqual(error.constructor, validate.constructor));
  }
  if (validate.message !== undefined) {
    checks.push((error) => {
      if (validate.message instanceof RegExp) assert.match(error.message, validate.message);
      else if (typeof validate.message === 'function') assert.ok(validate.message(error.message));
      else assert.strictEqual(error.message, validate.message);
    });
  }
  return (error) => {
    for (const check of checks) check(error);
  };
}

/**
 * `common.expectsError(validate[, fn])`：返回一个包裹函数；被调用时要求 `fn` 抛错，
 * 且错误满足 validate 描述。只给 validate 时返回包裹函数，供测试传回调。
 */
function expectsError(validate, fn) {
  if (typeof validate === 'function' && fn === undefined) {
    fn = validate;
    validate = undefined;
  }
  const check = buildValidator(validate);
  const verify = (error) => {
    assert.ok(error instanceof Error, `期望抛出 Error，实际抛出 ${String(error)}`);
    check(error);
  };
  const wrapped = function expectsErrorWrapper(...args) {
    if (typeof fn !== 'function') throw new TypeError('common.expectsError 需要被包裹的函数');
    try {
      fn.apply(this, args);
    } catch (error) {
      verify(error);
      return undefined;
    }
    assert.fail(`期望 ${fn.name || '函数'} 抛错，但它正常返回了`);
  };
  return wrapped;
}

/** 读一个上游 fixtures 文件（相对 fixtures 目录）。 */
function fixture(...segments) {
  return path.join(__dirname, 'fixtures', ...segments);
}

/**
 * 同一个 ArrayBuffer 上的各种视图（上游 buffer 用例用它验证"Buffer 与 TypedArray
 * 共享底层存储"的语义）。
 */
function getArrayBufferViews(buffer) {
  const { buffer: arrayBuffer, byteOffset, byteLength } = buffer;
  const views = [];
  const types = [
    Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
    Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array,
  ];
  for (const Type of types) views.push(new Type(arrayBuffer, byteOffset, Math.floor(byteLength / Type.BYTES_PER_ELEMENT)));
  views.push(new DataView(arrayBuffer, byteOffset, byteLength));
  return views;
}

const tmpdirPath = path.join(os.tmpdir(), 'dshweb-upstream-tmp');
try {
  fs.mkdirSync(tmpdirPath, { recursive: true });
} catch {
  // runner 会在 transport 里造这个目录；这里造不出来就让后续读写报真错误。
}

const platform = process.platform;
const arch = process.arch;

/** 已经实现、但当前环境永远为假的能力（上游用例据此走 skip 分支）。 */
const flags = {
  isWindows: platform === 'win32',
  isLinux: platform === 'linux',
  isMacOS: platform === 'darwin',
  isOSX: platform === 'darwin',
  isAIX: platform === 'aix',
  isFreeBSD: platform === 'freebsd',
  isOpenBSD: platform === 'openbsd',
  isSunOS: platform === 'sunos',
  isSmartOS: platform === 'sunos',
  isIBMi: platform === 'os400',
  isAndroid: false,
  isPi: false,
  // 浏览器 Worker / Windows 宿主都不可靠地建符号链接/硬链接。
  canCreateSymLink: false,
  canCreateHardlink: false,
  hasIntl: false,
  hasCrypto: true,
  hasOpenSSL3: false,
  hasFipsCrypto: false,
  enoughTestMem: true,
  enoughTestCpu: true,
  inFreeBSDJail: false,
  hasMultiLocalhost: false,
  localhost: '127.0.0.1',
  localIPv4: '127.0.0.1',
  localIPv6: '::1',
  node: process.execPath,
  platform,
  arch,
};

const exported = {
  ...flags,
  mustCall,
  mustCallAtLeast,
  mustNotCall,
  mustSucceed,
  expectsError,
  skip,
  unsupported,
  fixture,
  fixtures: path.join(__dirname, 'fixtures'),
  fixturesDir: path.join(__dirname, 'fixtures'),
  tmpdir: tmpdirPath,
  getArrayBufferViews,
  isLoopback(address) {
    return address === '127.0.0.1' || address === '::1' || address === 'localhost';
  },
  /** runner 结算用（上游文件不会调）。 */
  __pending() {
    let pending = 0;
    for (const tracker of trackers) {
      const calls = tracker.getCalls();
      if (tracker.atLeast === true) {
        if (calls < tracker.exact) pending += 1;
      } else if (calls !== tracker.exact) {
        pending += 1;
      }
    }
    return pending;
  },
  __check() {
    const problems = [];
    for (const tracker of trackers) {
      const calls = tracker.getCalls();
      if (tracker.max !== undefined && calls > tracker.max) {
        problems.push(`${tracker.name}：期望最多 ${tracker.max} 次，实际 ${calls} 次`);
      } else if (tracker.atLeast === true) {
        if (calls < tracker.exact) problems.push(`${tracker.name}：期望至少 ${tracker.exact} 次，实际 ${calls} 次`);
      } else if (calls !== tracker.exact) {
        problems.push(`${tracker.name}：期望 ${tracker.exact} 次，实际 ${calls} 次`);
      }
    }
    for (const message of diagnostics) problems.push(message);
    return problems;
  },
  __reset() {
    trackers.length = 0;
    diagnostics.length = 0;
  },
};

/**
 * 未知 helper 一律显式失败：静默 undefined 会让上游用例走进假分支、报告假通过。
 * 只放行语言/模块系统会探测的属性（then、inspect、Symbol 等）。
 */
const SAFE_PROBES = new Set(['then', 'toJSON', 'inspect', 'constructor', '__esModule', 'default']);
const common = new Proxy(exported, {
  get(target, property, receiver) {
    if (typeof property === 'symbol') return Reflect.get(target, property, receiver);
    if (property in target) return Reflect.get(target, property, receiver);
    if (SAFE_PROBES.has(property)) return undefined;
    throw makeError(
      `common.${property} 未实现：替身只覆盖 mustCall/expectsError/skip/fixtures/tmpdir 等常用 helper`,
      UNSUPPORTED_CODE,
    );
  },
});

module.exports = common;
