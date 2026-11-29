/**
 * `-e/-p` 与 Worker `eval: true` 入口共用的执行体。
 *
 * 两处入口语义一样（Node 里 `node -e` 与 `new Worker(code, {eval:true})` 都是"把一段源码
 * 当作主模块跑"）：CJS 用 `Function` 包装（与 ModuleLoader 的 CJS 同语义），ESM 落临时
 * `.mjs` 再交给 loader。放在独立模块里是为了不把这段实现复制两份、也不让线程启动器
 * 依赖 runtime-host（后者是宿主侧 supervisor，线程里不该引入）。
 *
 * 依赖全部由调用方注入（process/loader/内建 require）：本模块不 import 运行时根模块，
 * 避免 `index.ts → runtime-host.ts → eval-entry.ts → index.ts` 的循环。
 */
import type { ModuleLoader } from "./module-loader.ts";
import type { ProcessShim } from "./process.ts";

/** 一段可执行源码及其模式（与 runtime-host 的 start 帧 eval 字段一致）。 */
export interface RuntimeEvalSpec {
  readonly source: string;
  /** `-p`：求值表达式后把结果 inspect 到 stdout（Node 语义）。 */
  readonly print?: boolean;
  /** 默认 commonjs；`module` 走 loader 的 ESM 支路。 */
  readonly inputType?: "commonjs" | "module";
  /** 出现在 `__filename` / 堆栈里的名字（Node 的 Worker `filename` 选项）。 */
  readonly filename?: string;
}

/** 执行 eval 源码需要的运行时面（由 child runtime / 线程运行时注入）。 */
export interface EvalEntryHost {
  readonly process: ProcessShim;
  readonly loader: ModuleLoader;
  /** 内建模块 require（`node:fs`/`node:util`）；等价于 `runtime.require`。 */
  readonly requireBuiltin: (id: string) => unknown;
}

const evalFilename = (spec: RuntimeEvalSpec): string => spec.filename ?? "[eval]";

/** 在给定运行时里跑一段 eval 源码（同步执行，返回后模块体已经跑完）。 */
export function runEvalEntry(host: EvalEntryHost, spec: RuntimeEvalSpec): void {
  const processShim = host.process;
  const cwd = processShim.cwd();
  // `-e` 里可用的 require：**和普通模块走同一个解析器**，基准目录是 cwd。
  // 不要按前缀自己分流（旧实现把任何 `/abs/path` 直接 load）：那会把目录当文件读，
  // 也不等于 Node 的规则。传一个只用来提供 baseDir 的假 parent，其余交给 ModuleLoader。
  const parent = `${cwd.replace(/\/+$/u, "")}/__dshweb_eval__.js`;
  const evalRequire = (id: string): unknown => host.loader.requireFrom(parent, id);
  const filename = evalFilename(spec);
  const inputType = spec.inputType ?? "commonjs";

  if (inputType === "module") {
    // loader 按扩展名判格式；直接编译 ESM 源码没有公开入口，落临时 .mjs 是最少改动的复用。
    const fs = host.requireBuiltin("node:fs") as {
      writeFileSync(path: string, data: string): void;
      unlinkSync(path: string): void;
    };
    const dir = processShim.env.TMPDIR ?? "/tmp";
    const temp = `${dir}/.dshweb-eval-${String(processShim.pid)}-${String(Date.now())}.mjs`;
    fs.writeFileSync(temp, spec.source);
    try {
      host.loader.load(temp, "esm");
    } finally {
      try {
        fs.unlinkSync(temp);
      } catch {
        // 清理失败不影响执行结果（/tmp 随 VM 生命周期丢弃）。
      }
    }
    return;
  }

  const consoleObject = (globalThis as { console?: unknown }).console;
  const moduleObject: { exports: unknown } = { exports: {} };

  if (spec.print === true) {
    // -p：表达式求值后 inspect 到 stdout（Node 的 -p 语义）。
    const evaluator = new Function(
      "require",
      "module",
      "exports",
      "__filename",
      "__dirname",
      "process",
      "console",
      `return (${spec.source}\n);`,
    ) as (...args: unknown[]) => unknown;
    const value = evaluator(
      evalRequire,
      moduleObject,
      moduleObject.exports,
      filename,
      cwd,
      processShim,
      consoleObject,
    );
    let text: string;
    try {
      const util = host.requireBuiltin("node:util") as {
        inspect?: (value: unknown) => string;
      };
      text = typeof util.inspect === "function" ? util.inspect(value) : String(value);
    } catch {
      text = String(value);
    }
    (processShim.stdout as { write(chunk: string): unknown }).write(`${text}\n`);
    return;
  }

  const runner = new Function(
    "exports",
    "require",
    "module",
    "__filename",
    "__dirname",
    "process",
    "console",
    `${spec.source}\n//# sourceURL=node-eval.js`,
  ) as (...args: unknown[]) => unknown;
  runner.call(
    moduleObject.exports,
    moduleObject.exports,
    evalRequire,
    moduleObject,
    filename,
    cwd,
    processShim,
    consoleObject,
  );
}
