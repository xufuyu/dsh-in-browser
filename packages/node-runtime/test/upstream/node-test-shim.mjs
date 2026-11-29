/**
 * `node:test` 的最小替身（harness 专用，不进运行时）。
 *
 * 为什么需要：真 `node:test`（Node 24 的 `lib/test.js` + `internal/test_runner/*`）依赖
 * v8 的 `DefaultSerializer` 等绑定与 `util.getCallerLocation()`，当前 Node 运行时还装不上
 * （见 task-16 的背景结论）。真支持另立任务；这里只做**够用子集**，让上游用例原样跑：
 *
 *   - `test` / `it` / `describe` / `suite`；
 *   - `before` / `after` / `beforeEach` / `afterEach`（按 suite 继承）；
 *   - `skip` / `todo` / `only`（`only` 等价于普通用例，不排序）；
 *   - `t.skip()` / `t.todo()` / `t.diagnostic()` / `t.plan()` / `t.test()`；
 *   - 每个用例的通过/失败/跳过与首个错误。
 *
 * 它不是 test runner 的语义复刻：并发、快照、mock timers、reporters 都不做。
 * 遇到没实现的 API 直接返回 `undefined`，让上游用例的真错误暴露在断言上，而不是静默通过。
 *
 * 注意：这里返回的 api 是**普通 JS 函数对象**（运行期同一 realm），由 runner 通过
 * `loader.registerVirtual("node:test", api)` 注入给用户代码。
 */

/** 用例内部 `t.skip()` / `t.todo()` 用：code 与 common.js 的约定一致。 */
export const TEST_SKIP_CODE = "ERR_UPSTREAM_TEST_SKIP";
export const TEST_TODO_CODE = "ERR_UPSTREAM_TEST_TODO";

const DEFAULT_TEST_TIMEOUT_MS = 5000;

/** 拍平 suite 的名称链（`describe > write` 这种）。 */
function fullName(node) {
  const parts = [];
  for (let cursor = node; cursor !== null; cursor = cursor.parent) {
    if (cursor.name !== "") parts.unshift(cursor.name);
  }
  return parts.join(" > ");
}

/** 从某 suite 往根的祖先链（root 在前）——hooks 的继承顺序。 */
function ancestry(node) {
  const chain = [];
  for (let cursor = node; cursor !== null; cursor = cursor.parent) chain.unshift(cursor);
  return chain;
}

function withTimeout(promise, timeoutMs, name) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`用例超时（${String(timeoutMs)} ms）：${name}`), { code: "ERR_UPSTREAM_TEST_TIMEOUT" }));
    }, timeoutMs);
    // 测试里常见的 `t.unref?.()` 语义：超时计时器不能拖住进程退出。
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** 把「抛出的错误」分类成 fail / skip / todo。 */
function classify(error) {
  const code = error !== null && typeof error === "object" ? error.code : undefined;
  if (code === TEST_SKIP_CODE) return { kind: "skip", reason: error.message };
  if (code === TEST_TODO_CODE) return { kind: "todo", reason: error.message };
  return { kind: "fail", error };
}

export function createNodeTestShim() {
  const root = createSuite("", null);
  let current = root;
  let count = 0;

  function createSuite(name, parent) {
    return {
      kind: "suite",
      name,
      parent,
      items: [],
      before: [],
      after: [],
      beforeEach: [],
      afterEach: [],
    };
  }

  function defineTest(name, options, fn) {
    if (typeof name === "function") {
      fn = name;
      name = fn.name === "" ? "<anonymous>" : fn.name;
      options = {};
    } else if (typeof options === "function") {
      fn = options;
      options = {};
    }
    const node = {
      kind: "test",
      name: name === undefined ? "<anonymous>" : String(name),
      options: options ?? {},
      fn,
      parent: current,
    };
    current.items.push(node);
    count += 1;
    return undefined;
  }

  function describe(name, options, fn) {
    if (typeof options === "function") {
      fn = options;
      options = {};
    }
    const node = createSuite(String(name), current);
    if (options?.skip === true) node.options = { skip: true };
    if (options?.todo === true) node.options = { todo: true };
    node.options = { ...(node.options ?? {}), ...(options ?? {}) };
    node.kind = "suite";
    node.fn = fn;
    current.items.push(node);
    // describe 的回调在**定义期**同步执行（Node 的语义），用例先注册、稍后统一跑。
    const previous = current;
    current = node;
    try {
      fn?.();
    } catch (error) {
      node.definitionError = error;
    } finally {
      current = previous;
    }
    return undefined;
  }

  const api = function test(name, options, fn) {
    return defineTest(name, options, fn);
  };
  api.test = api;
  api.it = api;
  api.describe = describe;
  api.suite = describe;
  api.before = (fn) => current.before.push(fn);
  api.after = (fn) => current.after.push(fn);
  api.beforeEach = (fn) => current.beforeEach.push(fn);
  api.afterEach = (fn) => current.afterEach.push(fn);
  api.skip = (name, fn) => defineTest(name, { skip: true }, fn);
  api.todo = (name, fn) => defineTest(name, { todo: true }, fn);
  api.only = api;
  api.describe.skip = (name, fn) => describe(name, { skip: true }, fn);
  api.describe.todo = (name, fn) => describe(name, { todo: true }, fn);
  api.describe.only = describe;
  for (const key of ["mock", "snapshot", "reporter", "run"]) {
    // 没实现的入口不提供：上游文件用到它们时会得到真实的 TypeError，而不是静默 no-op。
    api[key] = undefined;
  }

  api.hasTests = () => count > 0;
  api.run = async () => {
    /** @type {Array<{ name: string, ok: boolean, skipped: boolean, todo: boolean, error?: unknown, durationMs: number }>} */
    const results = [];
    const diagnostics = [];

    async function runHook(hook, suiteNode, kind) {
      try {
        await withTimeout(Promise.resolve(hook()), DEFAULT_TEST_TIMEOUT_MS, `${kind} hook @ ${fullName(suiteNode) || "<root>"}`);
        return undefined;
      } catch (error) {
        return error;
      }
    }

    async function runTest(node) {
      const started = performance.now();
      const name = fullName(node);
      const result = { name, ok: false, skipped: false, todo: false, error: undefined, durationMs: 0 };
      if (node.options.skip === true) {
        result.ok = true;
        result.skipped = true;
        results.push(result);
        return;
      }
      if (node.options.todo === true) {
        result.ok = true;
        result.todo = true;
        results.push(result);
        return;
      }
      if (typeof node.fn !== "function") {
        result.ok = true;
        results.push(result);
        return;
      }
      const context = {
        name: node.name,
        fullName: name,
        plan() {},
        diagnostic(message) {
          diagnostics.push(`${name}: ${String(message)}`);
        },
        skip(message) {
          const error = new Error(message === undefined ? "skipped" : String(message));
          error.code = TEST_SKIP_CODE;
          throw error;
        },
        todo(message) {
          const error = new Error(message === undefined ? "todo" : String(message));
          error.code = TEST_TODO_CODE;
          throw error;
        },
        /**
         * 子用例：上游很少用；直接在当前用例体内 await 执行，结果按 `<parent> > <child>` 记录。
         * 不做 Node 的"父用例结束后再跑子用例"的调度语义。
         */
        async test(childName, childFn) {
          const child = { kind: "test", name: String(childName), options: {}, fn: childFn, parent: node };
          await runTest(child);
        },
      };
      const chain = ancestry(node.parent);
      const beforeEach = [];
      const afterEach = [];
      for (const suiteNode of chain) {
        for (const hook of suiteNode.beforeEach) beforeEach.push(hook);
        // afterEach 从内到外执行。
        for (const hook of suiteNode.afterEach) afterEach.unshift(hook);
      }
      let error;
      for (const hook of beforeEach) {
        error = await runHook(hook, node.parent, "beforeEach");
        if (error !== undefined) break;
      }
      if (error === undefined) {
        try {
          await withTimeout(Promise.resolve(node.fn(context)), DEFAULT_TEST_TIMEOUT_MS, name);
        } catch (caught) {
          error = caught;
        }
      }
      for (const hook of afterEach) {
        const hookError = await runHook(hook, node.parent, "afterEach");
        if (error === undefined && hookError !== undefined) error = hookError;
      }
      result.durationMs = performance.now() - started;
      if (error === undefined) {
        result.ok = true;
      } else {
        const classified = classify(error);
        if (classified.kind === "skip") {
          result.ok = true;
          result.skipped = true;
        } else if (classified.kind === "todo") {
          result.ok = true;
          result.todo = true;
        } else {
          result.error = error;
        }
      }
      results.push(result);
    }

    async function runSuite(suiteNode) {
      if (suiteNode.definitionError !== undefined) {
        results.push({
          name: fullName(suiteNode) || "<root>",
          ok: false,
          skipped: false,
          todo: false,
          error: suiteNode.definitionError,
          durationMs: 0,
        });
        return;
      }
      if (suiteNode.options?.skip === true) {
        // suite 级 skip：里面所有用例记为 skip，不执行 hooks。
        for (const item of suiteNode.items) markSkipped(item);
        return;
      }
      let hookError;
      for (const hook of suiteNode.before) {
        hookError = await runHook(hook, suiteNode, "before");
        if (hookError !== undefined) break;
      }
      if (hookError !== undefined) {
        results.push({
          name: `${fullName(suiteNode) || "<root>"} > before hook`,
          ok: false,
          skipped: false,
          todo: false,
          error: hookError,
          durationMs: 0,
        });
        return;
      }
      for (const item of suiteNode.items) {
        if (item.kind === "test") await runTest(item);
        else await runSuite(item);
      }
      for (const hook of suiteNode.after) {
        const error = await runHook(hook, suiteNode, "after");
        if (error !== undefined) {
          results.push({
            name: `${fullName(suiteNode) || "<root>"} > after hook`,
            ok: false,
            skipped: false,
            todo: false,
            error,
            durationMs: 0,
          });
        }
      }
    }

    function markSkipped(item) {
      if (item.kind === "test") {
        results.push({ name: fullName(item), ok: true, skipped: true, todo: false, durationMs: 0 });
      } else {
        for (const child of item.items) markSkipped(child);
      }
    }

    // root 的 before 也要跑（属主会写 before(...) 在顶层）。
    for (const hook of root.before) {
      const error = await runHook(hook, root, "before");
      if (error !== undefined) {
        results.push({ name: "before hook", ok: false, skipped: false, todo: false, error, durationMs: 0 });
        return { results, diagnostics };
      }
    }
    for (const item of root.items) {
      if (item.kind === "test") await runTest(item);
      else await runSuite(item);
    }
    for (const hook of root.after) {
      const error = await runHook(hook, root, "after");
      if (error !== undefined) {
        results.push({ name: "after hook", ok: false, skipped: false, todo: false, error, durationMs: 0 });
      }
    }
    return { results, diagnostics };
  };

  return { api, run: api.run, hasTests: api.hasTests, diagnostics: () => [] };
}
