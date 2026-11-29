/**
 * 直接用 DSH 官方 `@deepseek-ai/dsh-ptc-runtime-node` 的求值器代码跑三种 PTC 模式，
 * 只把其中的 `node:vm` 换成我们的 shim（`src/vm-shim.ts`）。
 * 做法：读 `lib/persistent-process.js`，把 `from "node:vm"` 重定向到包住 vm-shim 的 wrapper、
 * 删掉末尾启动子进程的调用，再用 data: URL 作为 ESM 导入。树没安装或 PTC 版本变了时整组 skip。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const PTC_BUNDLE = join(
  import.meta.dirname,
  "..",
  "..",
  "image",
  "dsh",
  "node_modules",
  "@deepseek-ai",
  "dsh-ptc-runtime-node",
  "lib",
  "persistent-process.js",
);
const SHIM_URL = new URL("../src/vm-shim.ts", import.meta.url).href;
const skip = existsSync(PTC_BUNDLE)
  ? false
  : "DSH 输入树（packages/image/dsh）未安装，跳过真实 PTC 求值器测试";

let cachedEvaluators;
async function loadPtcEvaluators() {
  if (cachedEvaluators !== undefined) return cachedEvaluators;
  // node:vm 的替身：把 PTC bundle 期望的 named exports 从 createVmShim() 里摊出来。
  const wrapperSource = `
import { createVmShim } from ${JSON.stringify(SHIM_URL)};
const vm = createVmShim();
export const Script = vm.Script;
export const createContext = vm.createContext;
export const createScript = vm.createScript;
export const isContext = vm.isContext;
export const runInContext = vm.runInContext;
export const runInNewContext = vm.runInNewContext;
export const runInThisContext = vm.runInThisContext;
export const compileFunction = vm.compileFunction;
export const measureMemory = vm.measureMemory;
export const constants = vm.constants;
export const Module = vm.Module;
export const SourceTextModule = vm.SourceTextModule;
export const SyntheticModule = vm.SyntheticModule;
`;
  const wrapperUrl = `data:text/javascript;base64,${Buffer.from(wrapperSource).toString("base64")}`;
  let source = await readFile(PTC_BUNDLE, "utf8");
  source = source.replaceAll('from "node:vm"', `from ${JSON.stringify(wrapperUrl)}`);
  // 末尾的子进程入口会去打开 fd 7 的控制通道，测试里要摘掉。
  source = source.replace(
    /runPersistentMain\(openInheritedControlChannel\(\), Number\(process\.argv\[2\]\), process\);\s*/,
    "",
  );
  source += "\nexport { createProgramEvaluator };\n";
  const url = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  cachedEvaluators = await import(url);
  return cachedEvaluators;
}

const evaluate = (evaluator, code) => new Promise((resolve) => evaluator.evaluate(code, resolve));

test(
  "PTC vm-script 模式：fake importHandler 的 module 决策可用（真实求值器代码）",
  { skip },
  async () => {
    const { createProgramEvaluator } = await loadPtcEvaluators();
    const requests = [];
    const handler = async (request) => {
      requests.push(request);
      return { type: "module", exports: { add: (a, b) => a + b, value: 10 } };
    };
    const reportErrors = [];
    const evaluator = createProgramEvaluator(
      "script",
      (message) => reportErrors.push(message),
      handler,
    );
    try {
      // PTC 的 vm-script 求值器自己会把 TLA 降级成 async IIFE，这里按它的语法写。
      const outcome = await evaluate(
        evaluator,
        "const api = await import('tools');\napi.add(api.value, 5)",
      );
      assert.deepEqual(outcome, { ok: true, value: 15 });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].specifier, "tools");
      assert.match(requests[0].referrer, /ptc-program\.js$/);
      assert.deepEqual(Object.keys(requests[0].attributes), []);

      // PTC 通过 `evaluator.globals.xxx = ...` 注入绑定；createContext 返回沙箱本身才可见。
      evaluator.globals.injected = (value) => value + 1;
      const outcome2 = await evaluate(evaluator, "injected(41)");
      assert.deepEqual(outcome2, { ok: true, value: 42 });
      assert.deepEqual(reportErrors, []);
    } finally {
      evaluator.close();
    }
  },
);

test(
  "PTC vm-script 模式：默认加载器 + file .mjs 的完整 SourceTextModule 链路（host 原生 ESM loader 可用时）",
  { skip },
  async () => {
    // 说明：浏览器运行时没有原生 file: ESM loader，这条链路在浏览器里会停在
    // module.registerHooks / import.meta.resolve（见任务报告）；这里验证 vm 侧语义是完整的。
    const { createProgramEvaluator } = await loadPtcEvaluators();
    const directory = await mkdtemp(join(tmpdir(), "dsh-vm-ptc-"));
    const dependencyPath = join(directory, "dependency.mjs");
    const nestedPath = join(directory, "nested.mjs");
    // nested 有 TLA：覆盖"依赖图里含 TLA 的 ESM 文件"这条 PTC 真实加载路径。
    await writeFile(
      nestedPath,
      "await new Promise((resolve) => setTimeout(resolve, 1));\nexport const value = 7;\n",
    );
    await writeFile(
      dependencyPath,
      "import { value } from './nested.mjs';\nexport const doubled = value * 6;\nexport default 'DEP';\n",
    );
    const dependencyUrl = new URL(`file:///${dependencyPath.replaceAll("\\", "/")}`).href;
    const requests = [];
    const handler = async (request) => {
      requests.push(request);
      // 交回 Node 的默认 loader：PTC 用 readFile + SourceTextModule 递归加载 .mjs。
      return { type: "default" };
    };
    const evaluator = createProgramEvaluator("script", () => {}, handler);
    try {
      const outcome = await evaluate(
        evaluator,
        `const ns = await import(${JSON.stringify(dependencyUrl)});\nns.doubled`,
      );
      assert.deepEqual(outcome, { ok: true, value: 42 });
      // 第一跳是程序 import 的文件 URL；第二跳是 .mjs 内部的相对静态 import（PTC 递归加载）。
      assert.equal(requests[0].specifier, dependencyUrl);
      assert.equal(requests.length, 2);
      assert.match(requests[1].specifier, /nested\.mjs$/);
    } finally {
      evaluator.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("PTC 三种模式的现状诊断（vm-script / function-body / repl）", { skip }, async (t) => {
  const { createProgramEvaluator } = await loadPtcEvaluators();
  const handler = () => ({ type: "module", exports: { add: (a, b) => a + b, value: 10 } });
  const program = "const api = await import('tools');\napi.add(api.value, 5)";

  const scriptEvaluator = createProgramEvaluator("script", () => {}, handler);
  const scriptOutcome = await evaluate(scriptEvaluator, program);
  scriptEvaluator.close();
  t.diagnostic(`vm-script: ${JSON.stringify(scriptOutcome)}`);
  assert.equal(scriptOutcome.ok, true, "vm-script 模式是这次要交付的部分，必须可用");

  // function-body（per-call）：PTC 用 compileFunction + USE_MAIN_CONTEXT_DEFAULT_LOADER 把
  // import 回调"传给编译产生的 AsyncFunction"。浏览器 vm 近似做不到这种 host-defined
  // options 传播，这里只记录现状。
  const callEvaluator = createProgramEvaluator("function-body", () => {}, handler);
  const callOutcome = await evaluate(callEvaluator, program);
  callEvaluator.close();
  t.diagnostic(`function-body: ${JSON.stringify(callOutcome)}`);
  assert.ok(callOutcome !== undefined, "function-body 不能挂死");

  // repl（persistent-in-memory）：依赖 node:repl；host Node 可用，我们的浏览器运行时里
  // node:repl 起不来（internalBinding('fs') 缺失），这里只记录 host 现状。
  const replEvaluator = createProgramEvaluator("repl", () => {}, handler);
  const replOutcome = await evaluate(replEvaluator, program);
  replEvaluator.close();
  t.diagnostic(`repl: ${JSON.stringify(replOutcome)}`);
  assert.ok(replOutcome !== undefined, "repl 不能挂死");
});
