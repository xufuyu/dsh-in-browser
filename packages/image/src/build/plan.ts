/**
 * **打包计划**：从所有入口反向追踪依赖图，算出"哪些代码内联进入口、哪些包原样保留"，
 * 返回一份**纯内存**的产物清单。它不写盘、不删文件 —— 落盘交给 `assemble.ts`。
 *
 * 一次 build 覆盖所有包：每个包单独打时跨包 import 只能 external，同一个第三方模块会被每个
 * 引用者各打一份；一次 build 里它们落到同一个绝对路径，rolldown 按路径去重。
 *
 * entry 用 `lib/*.js` 而不用 `src/*.ts` 是**正确性**问题：同一模块在打包器眼里会有两份
 * （`src/index.ts` 与 `exports` → `lib/index.js`），运行期实例化两次；cordis 注册表、schema
 * 的 symbol 归属、`instanceof` 全按模块实例算，双实例不报错、只静默地半功能。
 *
 * 两条硬约束：
 * 1. **位置敏感**：`__dirname`/`__filename` 在 ESM 里不存在（rolldown 不转换），出现它们的包
 *    整包退回 external。`new URL(…, import.meta.url)` / `createRequire(import.meta.url)` /
 *    相对 `require` 只影响**分组**：`codeSplitting.groups` 把它们按目录分块，块落回模块自己
 *    的目录（`<dir>/.shared-<hash>.js`），相对深度不变。
 * 2. **共享模块**：被两个以上入口用到的模块提成 chunk —— 位置不敏感的走全局
 *    `.dsh-chunks/`（只出现一次，省体积），位置敏感的按目录回到原始位置。名单是算出来的，
 *    不是维护的。
 */
import { build as rolldownBuild } from "rolldown";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stripComments } from "./audit.ts";
import { EXCLUDED_PACKAGES } from "./exclusions.ts";
import { packageOf, WASM_TWINS } from "./profile-set.ts";
import {
  collectRuntimeClosure,
  declaredDependencyNames,
  platformCompatible,
  resolvePackageDir,
  type RuntimeDependency,
} from "./runtime-deps.ts";

/** Node 的裸内建名（`fs`、`path`、`fs/promises`…）：它们不是 node_modules 里的包。 */
const BUILTINS = new Set(builtinModules);

/**
 * 像不像一个包说明符。
 *
 * 为什么需要这条：产物的**文本**里到处是字符串（minified 代码里 `from "…"` 这种片段一抓一大把），
 * 靠正则扫产物会把 `for one commit.`、`${source}` 甚至模板字符串当依赖。真正的依赖以
 * rolldown 的 `chunk.imports` / `dynamicImports` 为准；正则只用于**原样照抄的源文件**
 * （那里 `require("x")` / `from "x"` 基本都是真的），再用这条形状过滤掉噪音。
 */
const PACKAGE_SPEC = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9._-]+)*$/i;

function isPackageSpec(spec: string): boolean {
  if (spec.length === 0 || spec.length > 120) return false;
  if (spec.startsWith("node:") || spec.startsWith("bun:") || BUILTINS.has(spec)) return false;
  return PACKAGE_SPEC.test(spec);
}

/** 一个 exports 子路径 → 一个出产文件（输入输出同路径）。 */
export interface Entry {
  /** package.json 里的子路径，`"."` 表示主入口。 */
  subpath: string;
  /** 绝对路径。输入就是它，产物也落回同一个相对位置。 */
  file: string;
}

export interface PackageScan {
  name: string;
  dir: string;
  entries: Entry[];
  /** `bin` 字段指向的入口 —— 不在 exports 里，但运行时真的会被执行。 */
  binTargets: string[];
  /** 被通配 export 覆盖的目录（相对包根）—— 里面的文件一律照抄，不重建。 */
  wildcardDirs: string[];
  /** 所有 export 目标（不含通配）—— 包的公开面，**任何情况下都不许丢**。 */
  exportTargets: string[];
  /**
   * `dsh.client` 的经典脚本（`./client`）。
   *
   * 它**不是** Node 模块：里面 `require("react")` 之类是 DSH 浏览器端模块加载器的调用，
   * 由页面侧解析，不走 node_modules。所以它虽然要原样照抄，但**不能**拿它的裸 import
   * 当"运行时依赖"去材料化包（否则会把 react/zod 这些客户端模块名当成 Node 依赖）。
   */
  clientTargets: string[];
}

interface ExportValue {
  types?: string;
  default?: string;
  [condition: string]: unknown;
}

/**
 * 条件解析顺序。
 *
 * 只看 `default` 不够：`@deepseek-ai/schemastery` 的 `.` 出口是 `{ types, import, require }`，
 * **没有 default**；漏掉 `import`/`require` 会让它的 js 只被别人的 chunk 吞掉，启动时报
 * `Cannot find package`。
 */
const CONDITIONS = ["import", "module", "node", "browser", "default", "require"];

function pickTarget(value: ExportValue | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  for (const condition of CONDITIONS) {
    const hit = value[condition];
    if (typeof hit === "string") return hit;
    if (hit !== undefined && typeof hit === "object" && hit !== null) {
      const nested = pickTarget(hit as ExportValue);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

/**
 * 一个 export 值里**所有**字符串叶子（含全部条件分支）。
 *
 * 为什么不能只取 `pickTarget` 那一个：DSH 的客户端包把同一个子路径分成
 * `{ node, browser, default }` 三份，而 `dsh-client-modules` 在**浏览器**分支读
 * `./lib/client.browser.js`。只按条件顺序留一份（`node` 那份）会让另一份被当成
 * "没人要的文件"丢掉，启动时报：
 *
 *   client-modules: client bundle not found; run `pnpm run build` before launch:
 *     package: @deepseek-ai/dsh-typert-registry
 *     path: /opt/dsh/node_modules/@deepseek-ai/dsh-typert-registry/lib/client.browser.js
 *
 * 公开面是**整个 exports 表**，不是某个条件下选中的那一份。
 */
function collectTargets(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectTargets(item, out);
  else if (value !== null && typeof value === "object")
    for (const item of Object.values(value)) collectTargets(item, out);
  return out;
}

const JS_EXT = /\.(js|mjs|cjs)$/;

/** 读出这个包里所有可运行的 exports 子路径，以及**不能碰**的东西。 */
export function scanPackage(pkgDir: string): PackageScan {
  const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
    name?: string;
    exports?: Record<string, ExportValue | string> | string;
    main?: string;
    module?: string;
    bin?: string | Record<string, string>;
    dsh?: { client?: unknown };
  };
  const entries: Entry[] = [];
  const wildcardDirs: string[] = [];
  const clientTargets: string[] = [];
  /**
   * 声明了 `dsh.client` 的包，它的 `./client` 出口是**经典脚本**，不是 ESM 模块。
   *
   * 不能当入口重打：`dsh-client-modules/lib/client.js` 是
   * `window.__ModuleLoader__.load({id, factory})` 形式的 IIFE，DSH 用
   * `<script src="plugins/…/client.js">`（经典脚本）加载。rolldown 按 ESM 入口重写会在尾部
   * 多一句 `export{}`，经典脚本里就是 `Unexpected token 'export'`，整块 UI 起不来。
   */
  const isClientBundle = (subpath: string): boolean =>
    subpath === "./client" && pkg.dsh !== undefined && pkg.dsh.client !== undefined;

  // `bin` 的入口必须保留：`dsh` 的 bin 是 `lib/bin.js`，它**不在** exports 里。
  const binTargets: string[] = [];
  if (typeof pkg.bin === "string") binTargets.push(pkg.bin);
  else if (pkg.bin !== undefined) binTargets.push(...Object.values(pkg.bin));

  const exportTargets: string[] = [];
  const consider = (subpath: string, value: ExportValue | string | undefined): void => {
    if (value === undefined) return;
    const client = isClientBundle(subpath);
    // **所有**条件下指向的代码文件都是公开面，一律照抄（见 collectTargets 的注释）。
    for (const target of collectTargets(value)) {
      // 通配出口（如 `./lib/*`）等于把整个目录变成公开 API —— 记为"整目录照抄"，
      // 但不逐个打包：它们可能被算出路径后动态 import，必须保持独立文件。
      if (target.includes("*")) {
        const dir = target.slice(0, target.indexOf("*")).replace(/\/$/, "");
        if (dir !== "") wildcardDirs.push(dir.replace(/^\.\//, ""));
        continue;
      }
      // 非代码出口（json/yml/图片）不打包，原样留着
      if (!JS_EXT.test(target)) continue;
      const file = resolve(pkgDir, target);
      if (!existsSync(file)) continue;
      exportTargets.push(file);
      if (client) clientTargets.push(file);
    }
    const target = pickTarget(value);
    if (target === undefined || target.includes("*") || !JS_EXT.test(target)) return;
    const file = resolve(pkgDir, target);
    if (!existsSync(file)) return;
    // `.cjs` 出口是 CJS 那份影子，import 条件会选到 `.mjs`。把 `.cjs` 当 ESM 入口重写
    // 会产出一个"扩展名是 cjs 但内容是 ESM"的文件 —— 原样照抄。
    if (target.endsWith(".cjs")) return;
    // 浏览器 bundle 是经典脚本，见 `isClientBundle`
    if (client) return;
    entries.push({ subpath, file });
  };

  const raw = pkg.exports;
  if (typeof raw === "string") consider(".", raw);
  else if (raw !== undefined) {
    for (const [subpath, value] of Object.entries(raw)) {
      if (subpath === "./package.json") continue;
      consider(subpath, value);
    }
  } else consider(".", typeof pkg.module === "string" ? pkg.module : pkg.main);

  // 声明了 `dsh.client` 的包，它的经典脚本可能**不止 exports 里那一个**：
  // `lib/client.js` 旁边还可能有 `client.terminal.js` / `client.page.js` /
  // `client.pdf.js`（浏览器端模块加载器按 URL 直接取，不经过 exports 表）。只抄 `./client`
  // 那一个会让其余脚本在运行期 404。
  if (pkg.dsh !== undefined && pkg.dsh.client !== undefined) {
    const dirs = new Set(clientTargets.map((target) => dirname(target)));
    if (dirs.size === 0) dirs.add(join(pkgDir, "lib"));
    for (const dir of dirs) {
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {}
      for (const name of names) {
        if (!/^client(\.[A-Za-z0-9_-]+)*\.js$/.test(name)) continue;
        const file = join(dir, name);
        if (!clientTargets.includes(file)) clientTargets.push(file);
        if (!exportTargets.includes(file)) exportTargets.push(file);
      }
    }
  }

  return {
    name: pkg.name ?? basename(pkgDir),
    dir: pkgDir,
    entries,
    binTargets,
    wildcardDirs,
    exportTargets,
    clientTargets,
  };
}

/** 列出 `node_modules/@deepseek-ai/*` 下的所有包目录。 */
export function listDshPackages(nodeModules: string): string[] {
  const scope = join(nodeModules, "@deepseek-ai");
  const dirs: string[] = [];
  try {
    for (const entry of readdirSync(scope, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(join(scope, entry.name));
    }
  } catch {}
  return dirs;
}

/**
 * 列出**所有**包目录，包括包里嵌套的 `node_modules`（pnpm hoisted 装不下的版本冲突拷贝）。
 * 只用于"这个模块属于哪个包"的归属判断。
 */
export function listAllPackages(
  nodeModules: string,
): { name: string; spec: string; dir: string }[] {
  const out: { name: string; spec: string; dir: string }[] = [];
  const visit = (nm: string, prefix: string, depth: number): void => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(nm, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (entry.name.startsWith("@")) {
        let scoped;
        try {
          scoped = readdirSync(join(nm, entry.name), { withFileTypes: true });
        } catch {
          continue;
        }
        for (const inner of scoped) {
          if (!inner.isDirectory()) continue;
          const dir = join(nm, entry.name, inner.name);
          out.push({
            name: `${prefix}${entry.name}/${inner.name}`,
            spec: `${entry.name}/${inner.name}`,
            dir,
          });
          visit(join(dir, "node_modules"), `${prefix}${entry.name}/${inner.name} > `, depth + 1);
        }
      } else {
        const dir = join(nm, entry.name);
        out.push({ name: `${prefix}${entry.name}`, spec: entry.name, dir });
        visit(join(dir, "node_modules"), `${prefix}${entry.name} > `, depth + 1);
      }
    }
  };
  visit(nodeModules, "", 0);
  return out;
}

/**
 * 顶层包名：`node_modules/@scope/name/...` → `@scope/name`；嵌套的也归到**最外层**的包，
 * 因为装配时整包拷/不拷是按最外层决定的。
 */
export function topLevelPackage(nodeModules: string, file: string): string | null {
  const rel = relative(nodeModules, file);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  const parts = rel.split(sep);
  if (parts.length < 2) return null;
  return parts[0]?.startsWith("@") === true ? `${parts[0]}/${parts[1]}` : (parts[0] ?? null);
}

export interface PlanOptions {
  /** 只把这些包当入口（其余包不进图；保留集合已经在外面算好）。 */
  keepPackages: ReadonlySet<string>;
  /** 产物树的 `node_modules`（只用来算输出路径，不写盘）。 */
  outputNodeModules: string;
  /** 只处理名字里包含这些子串的包（调试用）。 */
  only?: readonly string[];
  /** 压不压缩。默认压：体积更小，代价是栈里没有行号。 */
  minify?: boolean;
  log?: (message: string) => void;
}

export interface PlannedOutput {
  /** 产物落地路径（产物树里的绝对路径）。 */
  path: string;
  text: string;
}

export interface BundlePlan {
  files: PlannedOutput[];
  entries: number;
  chunks: number;
  /** 产物总字节。 */
  bytes: number;
  /** 其中 chunk 的字节。 */
  chunkBytes: number;
  durationMs: number;
  /** 退回 external（整包原样拷）的包名。 */
  externalPackages: string[];
  /** 产物里残留的裸说明符（运行时按名字解析，必须整包在盘上）。 */
  bareSpecs: string[];
  /** 进过图的顶层包名（决定要不要带平台原生包）。 */
  touchedPackages: string[];
  /**
   * 运行时依赖**闭包**：声明但没进图的包（sharp / node-pty / open…）及其传递依赖。
   * 已全部加进 `bareSpecs`，装配时整包带上；装配后由 `verifyRuntimeDeps` 门禁复查。
   */
  runtimeDeps: RuntimeDependency[];
  /** 必须原样照抄的文件（`.cjs` 影子、经典脚本、它们引用的相对文件、`new URL` 目标）。 */
  keepFiles: string[];
  /** 通配出口覆盖的目录（绝对路径）—— 里面的文件一律照抄。 */
  wildcardDirs: string[];
  /** 每个包有几个入口（0 = 不打进产物，原样整包拷）。 */
  entriesByPackage: Map<string, number>;
  failures: string[];
}

const NEVER_INLINE = new Set<string>();

/**
 * 必须保持独立包文件、不能内联进 chunk 的包。
 *
 * `@deepseek-ai/dsh-official-bundles` 的五张 bundle 表要在装配后改写（`bundle-catalog.ts`）；
 * 一旦被 rolldown 内联进 `.shared-*.js`，就没有可按镜像路径改写的文件了。旧镜像
 * （5cc5031）也是按 `node_modules/@deepseek-ai/dsh-official-bundles/lib/index.js` 这个
 * 独立文件改写的。
 */
const FORCE_EXTERNAL = ["@deepseek-ai/dsh-official-bundles"];

/**
 * 永远不会被加载、但我们又不能删的 import。
 *
 * `electron`：桌面壳的转发适配层，web 运行时里不会被 import。标成 external 只是让
 * rolldown 别去解析它 —— 产物里那几行 `import "electron"` 保持原样，谁也不会执行到。
 */
const NEVER_RESOLVE = ["electron"];

/** 一段代码里有没有会在 ESM 里炸掉/指空的运行时定位。 */
const DIRNAME_RE = /\b__dirname\b|\b__filename\b/;
/**
 * `createRequire(import.meta.url)("../package.json")` —— 也是按当前文件位置解析的相对路径，
 * 内联进 chunk 后会报 `Cannot find module '../package.json'`。
 */
const CREATE_REQUIRE_RE = /createRequire\(\s*import\.meta\.url\s*\)|import\.meta\.resolve\(/;
const META_URL_REF = /new URL\(\s*["'`]([^"'`]+)["'`]\s*,\s*import\.meta\.url\s*\)/g;
/** CJS 里的相对 `require`，最典型的是 `require("../package.json")` 读版本号。 */
const RELATIVE_REQUIRE_RE = /\brequire\(\s*["'`]\.\.?\//;
/**
 * 相对路径加载的**非 JS 文件**（`.node` 原生模块、`.wasm`）。
 *
 * 它们被 `external: ["*.node"]` 排除在产物之外，产物里保留的是原样的相对路径 ——
 * 所以**引用它们的模块必须留在自己的目录里**，否则 `../build/Release/pty.node` 会指到
 * chunk 所在的目录。这不需要把包退回 external，只需要按目录分组。
 */
const RELATIVE_BINARY_RE =
  /(?:\brequire\s*\(\s*|\bfrom\s+|\bimport\s*\(\s*)["'`]\.\.?\/[^"'`]+\.(?:node|wasm)["'`]/;

/**
 * 这个文件被内联到产物里会坏吗（返回原因）。
 *
 * 两种坏法，**修法不同**：
 *  - `__dirname` / `__filename`：ESM 里根本没有这两个标识符，放哪都没用 → 包退回 external。
 *  - `import.meta.url` / `createRequire(import.meta.url)` / 相对 require / 相对原生模块：
 *    只要模块和它的引用在同一个目录就没事 → 只影响**分组**，块落回源目录即可。
 *
 * 两者要分开处理：按 `__dirname` 整包退回 external 会让几十个包无谓外置，连带几十 MB
 * 第三方必须留在盘上。
 */
function inlineHazard(file: string): string | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  if (DIRNAME_RE.test(text)) return "__dirname";
  if (CREATE_REQUIRE_RE.test(text)) return "createRequire(import.meta.url)";
  // CJS 里的相对 `require` 也是位置敏感的：rolldown 不打包 JSON，运行时给产物注入
  // `createRequire(import.meta.url)`，相对路径按**块的新位置**解析。
  // 块落到 `node_modules/.dsh-chunks/` 时，`require("../package.json")` 就指到
  // `node_modules/package.json`，报 `Cannot find module '../package.json'`。
  if (RELATIVE_REQUIRE_RE.test(text)) return "relative require";
  if (RELATIVE_BINARY_RE.test(text)) return "relative native module";
  META_URL_REF.lastIndex = 0;
  for (let m = META_URL_REF.exec(text); m !== null; m = META_URL_REF.exec(text)) {
    const spec = m[1] ?? "";
    if (!spec.startsWith(".") || spec.includes("${")) continue;
    if (existsSync(resolve(dirname(file), spec))) return "import.meta.url";
  }
  return null;
}

/** 相对说明符可能的落点（产物一定带扩展名，这里只做宽容匹配）。 */
const RELATIVE_CANDIDATES = (target: string): string[] => [
  target,
  `${target}.js`,
  `${target}.mjs`,
  `${target}.cjs`,
  `${target}/index.js`,
];

type Importer = "cjs" | "esm";

/**
 * 从一组"原样照抄"的 js 文件出发，把它们的相对引用闭包也标成照抄。
 *
 * 为什么需要：产物只**覆盖**被重建的入口；`.cjs` 影子、经典脚本这些文件保持原样，
 * 它们 `require("./lib/x.js")` 指向的兄弟模块很可能已经被内联进 chunk、盘上没有独立文件。
 * 树里留下一条指空的 import，运行时不加载没事，但"留下的文件自己得是自洽的"——
 * 否则下一次有人按路径读它就是坑，自检也会报。
 */
function relativeClosure(seeds: readonly string[], keep: Set<string>): void {
  const queue = [...seeds];
  const seen = new Set(queue);
  const IMPORT_REF = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["'`]([^"'`]+)["'`]/g;
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined) continue;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const add = (target: string): void => {
      if (seen.has(target) || !existsSync(target)) return;
      seen.add(target);
      keep.add(target);
      if (/\.(js|mjs|cjs)$/.test(target)) queue.push(target);
    };
    IMPORT_REF.lastIndex = 0;
    for (let m = IMPORT_REF.exec(text); m !== null; m = IMPORT_REF.exec(text)) {
      const spec = m[1] ?? "";
      if (!spec.startsWith(".") || spec.includes("${")) continue;
      if (/\.(?:d\.)?[cm]?ts$/.test(spec)) continue; // 源码/声明，本来就剪掉了
      const target = resolve(dirname(file), spec);
      for (const candidate of RELATIVE_CANDIDATES(target)) {
        if (existsSync(candidate)) {
          add(candidate);
          break;
        }
      }
    }
    META_URL_REF.lastIndex = 0;
    for (let m = META_URL_REF.exec(text); m !== null; m = META_URL_REF.exec(text)) {
      const spec = m[1] ?? "";
      if (!spec.startsWith(".") || spec.includes("${")) continue;
      add(resolve(dirname(file), spec));
    }
  }
}

/**
 * 算一份打包计划：内存里的产物清单 + 装配需要的元数据。
 */
export async function planBundle(nodeModules: string, options: PlanOptions): Promise<BundlePlan> {
  const log = options.log ?? (() => {});
  const doMinify = options.minify !== false;
  const t0 = Date.now();
  const outputNodeModules = options.outputNodeModules;
  const wants = options.only?.map((value) => value.toLowerCase());

  const allScanned = listDshPackages(nodeModules).map((dir) => scanPackage(dir));
  const packages = allScanned.filter(
    (pkg) =>
      options.keepPackages.has(pkg.name) &&
      (wants === undefined ||
        wants.length === 0 ||
        wants.some((want) => pkg.name.toLowerCase().includes(want))),
  );

  /** 一个包集合的 entry 表（rolldown 的 input 名 → 输入绝对路径）。 */
  const entriesOf = (subset: PackageScan[]): { in: string; name: string }[] => {
    const map = new Map<string, string>();
    for (const pkg of subset) {
      for (const entry of pkg.entries) map.set(resolve(entry.file), entry.file);
      for (const bin of pkg.binTargets) {
        const abs = resolve(pkg.dir, bin.replace(/^\.\//, ""));
        if (existsSync(abs) && JS_EXT.test(abs)) map.set(abs, abs);
      }
    }
    return [...map.values()].map((file) => ({
      in: file,
      name: relative(nodeModules, file).replace(/\\/g, "/"),
    }));
  };

  // 包归属：嵌套包也算（版本冲突拷贝里的模块同样要能归到顶层包）。
  const owners = listAllPackages(nodeModules).sort((a, b) => b.dir.length - a.dir.length);
  const ownerOf = (id: string): { spec: string; dir: string } | undefined =>
    owners.find((pkg) => id === pkg.dir || id.startsWith(pkg.dir + sep));

  const PREFIX = "dir_";
  /** 模块 id → 是否位置敏感（`__dirname` / 相对 import.meta.url / 相对原生模块）。读文件贵，缓存住。 */
  const hazardCache = new Map<string, string | null>();
  const dirOfId = (id: string): string | null => {
    if (!id.startsWith(nodeModules)) return null;
    const rel = relative(nodeModules, dirname(id)).replace(/\\/g, "/");
    return rel.startsWith("..") ? null : rel === "" ? "." : rel;
  };

  interface Built {
    outputs: PlannedOutput[];
    inputs: string[];
    bareImports: string[];
  }

  /**
   * 一次 build（`write: false`，产物只在内存里）。
   *
   * `codeSplitting.groups[].name` 按模块给分组名，`chunkFileNames` 再按分组名把块**放回
   * 那个目录**（`<dir>/.shared-<hash>.js`）：同一个目录里的相对引用深度不变，位置敏感的
   * 模块因此不会错位。
   */
  const run = async (opts: {
    entryPoints: { in: string; name: string }[];
    external: string[];
  }): Promise<Built> => {
    const input: Record<string, string> = {};
    for (const entry of opts.entryPoints) input[entry.name] = entry.in;
    // 入口模块**默认不进分组**：进了分组就等于"入口的代码搬家了"。
    const entryIds = new Set(opts.entryPoints.map((entry) => resolve(entry.in)));
    /**
     * 被 rolldown 提到共享块里的入口模块，第一遍 build 之后才知道是谁。
     * 空集合 = 每个入口都待在自己的文件里。
     */
    const promotedEntries = new Set<string>();
    const external: (string | RegExp)[] = opts.external.map((value) =>
      value.includes("*")
        ? new RegExp(`^${value.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`)
        : value,
    );
    const buildOptions: import("rolldown").BuildOptions = {
      input,
      cwd: nodeModules,
      platform: "node",
      external,
      treeshake: true,
      logLevel: "silent",
      write: false,
      output: {
        dir: outputNodeModules,
        format: "esm",
        minify: doMinify,
        // 入口名带着原始扩展名（`.mjs` 的包不能被写成 `.js`，`exports` 指的就是 `.mjs`）
        entryFileNames: "[name]",
        codeSplitting: {
          groups: [
            {
              name: (id: string) => {
                // 入口模块留在自己的文件里。
                //
                // 分组会把整个包的模块并进 `<pkg>/.shared-<hash>.js`，入口文件退化成
                // `import "./.shared-x.js"; export {}`：**入口的顶层代码搬进了共享块**，任何
                // import 这个包的进程都会执行它。所以入口模块默认不分组。
                //
                // 例外：被**别的入口** import 的入口（如 `dsh-llm/lib/index.js`）反正要被提走，
                // 那就按目录提（块落在自己目录里，`../package.json` 深度不变），不要提到
                // `.dsh-chunks/` —— 那里 `../package.json` 会指到 `node_modules/package.json`。
                if (entryIds.has(id) && !promotedEntries.has(id)) return null;
                // **只有位置敏感的模块**才按目录分组。
                //
                // 全按目录分组能保证 `import.meta.url` 不错位，但会把共享代码按包复制一份，
                // 体积明显变大。位置不敏感的模块放哪都无所谓，让它们走默认分块、全局去重。
                if (!hazardCache.has(id)) hazardCache.set(id, inlineHazard(id));
                if (hazardCache.get(id) === null) return null;
                const dir = dirOfId(id);
                return dir === null ? null : `${PREFIX}${dir}`;
              },
              test: (id: string) => id.startsWith(nodeModules),
            },
          ],
        },
        chunkFileNames: (info: import("rolldown").PreRenderedChunk) => {
          if (!info.name.startsWith(PREFIX)) return ".dsh-chunks/[hash].js";
          const dir = info.name.slice(PREFIX.length);
          return dir === "." ? ".shared-[hash].js" : `${dir}/.shared-[hash].js`;
        },
      },
    };

    let result = await rolldownBuild(buildOptions);
    // 两遍：先按"入口都待在自己文件里"打一遍，看 rolldown 把哪些入口提走了；
    // 被提走的那些如果**位置敏感**（相对 require / createRequire / import.meta.url），
    // 就放回目录分组再打一遍 —— 深度保住，路径才对。名单是算出来的，不是维护的。
    for (const output of result.output) {
      if (output.type !== "chunk" || output.isEntry) continue;
      for (const id of output.moduleIds) {
        if (entryIds.has(id) && inlineHazard(id) !== null) promotedEntries.add(id);
      }
    }
    if (promotedEntries.size > 0) result = await rolldownBuild(buildOptions);

    const outputs: PlannedOutput[] = [];
    const bareImports = new Set<string>();
    // `chunk.imports` 里既有真正的裸说明符（`open`），也有**产物文件之间的引用**
    // （`@babel/…/lib/.shared-x.js`，输出根相对路径）。后者不是包，必须先剔掉。
    const outputFiles = new Set(
      result.output
        .filter((item) => item.type === "chunk")
        .map((item) => item.fileName.replace(/^\.\//, "")),
    );
    for (const output of result.output) {
      if (output.type !== "chunk") continue;
      // **入口产物直接落回它自己的原始相对位置**（`facadeModuleId` 就是输入文件）。
      //
      // 不能用 `entryFileNames: "[name]"` 反推：rolldown 的 `[name]` 是**不带扩展名**的
      // 块名，`lib/index.js` 会被写成 `lib/index`，`exports` 指向的 `.js` 就没了。
      // 用 facadeModuleId 一步到位，扩展名（含 `.mjs`）天然保留。
      const path =
        output.isEntry && output.facadeModuleId !== null
          ? join(outputNodeModules, relative(nodeModules, output.facadeModuleId))
          : join(outputNodeModules, output.fileName);
      outputs.push({ path, text: output.code });
      for (const spec of [...output.imports, ...output.dynamicImports]) {
        if (!isPackageSpec(spec)) continue;
        if (outputFiles.has(spec.replace(/^\.\//, ""))) continue;
        bareImports.add(spec);
      }
    }
    const inputs = new Set<string>();
    for (const output of result.output) {
      if (output.type !== "chunk") continue;
      for (const id of output.moduleIds) inputs.add(id);
    }
    return { outputs, inputs: [...inputs], bareImports: [...bareImports] };
  };

  const baseExternal = ["*.node", ...NEVER_INLINE, ...NEVER_RESOLVE, ...FORCE_EXTERNAL];
  const allEntries = entriesOf(packages);
  const entryCount = allEntries.length;
  let lastEntries = allEntries;

  // 找出"内联会坏"的包：模块被搬进 chunk 之后，里面的 `__dirname` 在 ESM 里不存在
  // （ReferenceError），这类只能整包退回 external。判定是**算出来的**：看这次 build 里到底
  // 有哪些文件进了产物，并且必须迭代到不动点 —— 把 A 退回 external 之后图变了，B 的模块可能
  // 换了个落点才第一次暴露出来。
  const hazards = new Map<string, string>();
  const hazardsFor = (inputs: string[]): string[] => {
    const found: string[] = [];
    for (const input of inputs) {
      const abs = resolve(input);
      const owner = ownerOf(abs);
      if (owner === undefined) continue;
      if (inlineHazard(abs) !== "__dirname") continue;
      found.push(owner.spec);
      hazards.set(owner.spec, "__dirname");
    }
    return found;
  };

  let built: Built | undefined;
  let externalPackages: string[] = [];
  for (let pass = 1; pass <= 4; pass += 1) {
    const hazardSet = new Set(hazards.keys());
    const safe = packages.filter((pkg) => !hazardSet.has(pkg.name));
    const entries = entriesOf(safe);
    lastEntries = entries;
    const result = await run({ entryPoints: entries, external: [...baseExternal, ...hazardSet] });
    const found = hazardsFor(result.inputs).filter((spec) => !hazardSet.has(spec));
    if (found.length === 0) {
      built = result;
      externalPackages = [...hazardSet].sort();
      break;
    }
    for (const spec of new Set(found))
      log(`  external: ${spec} (${hazards.get(spec) ?? "?"} breaks when inlined)`);
  }
  if (built === undefined) {
    return {
      files: [],
      entries: entryCount,
      chunks: 0,
      bytes: 0,
      chunkBytes: 0,
      durationMs: Date.now() - t0,
      externalPackages: [],
      bareSpecs: [],
      touchedPackages: [],
      runtimeDeps: [],
      keepFiles: [],
      wildcardDirs: [],
      entriesByPackage: new Map(),
      failures: ["hazard iteration did not converge (4 passes)"],
    };
  }

  // **每个入口都必须有落回它原始路径的产物。** 入口少了就是树废了，必须在这里拦住。
  const writtenPaths = new Set(built.outputs.map((file) => resolve(file.path)));
  const missingEntries = lastEntries.filter(
    (entry) => !writtenPaths.has(resolve(join(outputNodeModules, entry.name))),
  );
  if (missingEntries.length > 0) {
    log(
      `error: ${missingEntries.length} entries have no output (first: ${missingEntries[0]?.name ?? ""})`,
    );
  }

  // 原样照抄的文件：重建的入口之外，包里还有几种文件必须保持原样 —— `.cjs` 影子、经典脚本
  // （`dsh.client`）、通配出口目录里的文件。它们可能 `require` 兄弟模块，而被内联走的兄弟
  // 模块就不在盘上了，所以要把相对引用闭包一起标成"照抄"。
  const keepFiles = new Set<string>();
  const wildcardDirs: string[] = [];
  /** `dsh.client` 的经典脚本：照抄，但不从它们身上推 Node 依赖（见 `PackageScan.clientTargets`）。 */
  const clientBundles = new Set<string>();
  for (const pkg of packages) {
    for (const target of pkg.exportTargets) {
      if (!pkg.entries.some((entry) => resolve(entry.file) === resolve(target)))
        keepFiles.add(resolve(target));
    }
    for (const target of pkg.clientTargets) clientBundles.add(resolve(target));
    for (const dir of pkg.wildcardDirs) wildcardDirs.push(resolve(pkg.dir, dir));
  }

  const bareSpecs = new Set(built.bareImports);
  const scanBare = (file: string): void => {
    let text: string;
    try {
      // 注释里到处都是 `from "…"` 这种散文（`proto1`、`crypto.getRandomValues` 都是这么来的），
      // 和 audit 同一套处理：先剥注释再扫。
      text = stripComments(readFileSync(file, "utf8"));
    } catch {
      return;
    }
    const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["'`]([^"'`]+)["'`]/g;
    for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
      const spec = m[1];
      if (spec !== undefined && isPackageSpec(spec)) bareSpecs.add(spec);
    }
  };
  for (const file of keepFiles) {
    if (!clientBundles.has(resolve(file))) scanBare(file);
  }
  // 产物里的 `new URL(…, import.meta.url)` 指着的文件（按路径加载，静态图里看不见），
  // 要在**产物位置**解析出来再照抄对应的输入文件。
  const metaTargets = new Set<string>();
  for (const output of built.outputs) {
    META_URL_REF.lastIndex = 0;
    for (let m = META_URL_REF.exec(output.text); m !== null; m = META_URL_REF.exec(output.text)) {
      const spec = m[1] ?? "";
      if (!spec.startsWith(".") || spec.includes("${")) continue;
      const target = resolve(dirname(output.path), spec);
      const inputFile = join(nodeModules, relative(outputNodeModules, target));
      if (existsSync(inputFile)) metaTargets.add(inputFile);
    }
  }
  for (const file of metaTargets) keepFiles.add(file);
  relativeClosure([...keepFiles], keepFiles);
  for (const file of keepFiles) {
    if (!clientBundles.has(resolve(file))) scanBare(file);
  }

  // 记账。
  const chunkPrefix = join(outputNodeModules, ".dsh-chunks") + sep;
  // 落在包目录里的 chunk（`<pkg>/lib/.shared-x.js`）也算产物，但它们的目录本来就整包保留。
  const chunks = built.outputs.filter(
    (file) => file.path.startsWith(chunkPrefix) || file.path.includes(`${sep}.shared-`),
  );
  const bytes = built.outputs.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0);
  const chunkBytes = chunks.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0);

  const entriesByPackage = new Map<string, number>();
  for (const pkg of packages) {
    const count = entriesOf([pkg]).length;
    if (count > 0) entriesByPackage.set(pkg.name, count);
  }
  const touchedPackages = new Set<string>();
  for (const id of built.inputs) {
    const top = topLevelPackage(nodeModules, resolve(id));
    if (top !== null) touchedPackages.add(top);
  }

  /**
   * 声明了、但**没进图**的运行时依赖：按名字在运行时加载的那种。
   *
   * 典型是 `dsh-attachment-local` 的 `createLazyRequire("sharp")` —— 它把包名当字符串传进一个
   * helper，rolldown 看不见，于是 sharp 不会被打进产物；如果按图裁剪，镜像里就没有 sharp，
   * 第一次做图片附件时才报 `Cannot find module 'sharp'`。
   *
   * 这里只算**种子**（判据故意收窄，避免把"声明了但真没用"的东西全拖进来）：
   *   a) 是这个包的 `dependencies` / `optionalDependencies` / `peerDependencies`；
   *   b) 输入树里真的有它（别的平台的 optional dep 会被跳过）；
   *   c) 它**没进依赖图**（进图的已经被内联了，不需要整包）；
   *   d) 这个包自己的 js 里出现了它的名字（字符串字面量）。
   *
   * 种子自己的依赖（`sharp → detect-libc / semver / @img/colour`）由 `runtime-deps.ts` 的
   * **递归闭包**补齐。
   */
  const NOT_SHIPPED = new Set([
    // 本地语音识别的原生运行时（38 MB）+ 它的 node 绑定。`dsh-experimental-speech-to-text-sensevoice`
    // 在 `worker.js` 里用 `createRequire(import.meta.url)("sherpa-onnx-node")` **惰性**加载，
    // 所以插件本身照常加载；真去用本地识别时才会报缺包（错误说真话，不伪造能力）。
    "sherpa-onnx-node",
    "sherpa-onnx-linux-arm64",
    // 构建期排除的包：不能从仍然保留的包（例如 SDK bundle 的静态依赖/optional
    // 依赖）重新补回闭包。真正的入口移除由 keep + preset/office patch 负责。
    ...EXCLUDED_PACKAGES,
  ]);
  const packageText = (dir: string): string => {
    let text = "";
    const walk = (current: string): void => {
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "src") continue;
          walk(full);
        } else if (/\.(js|mjs|cjs)$/.test(entry.name)) {
          try {
            text += readFileSync(full, "utf8");
          } catch {}
        }
      }
    };
    walk(dir);
    return text;
  };
  /** 种子按包名去重：同一个包可能被多个 keep 包声明，`declaredBy` 合并成一条。 */
  const seedByName = new Map<string, RuntimeDependency>();
  for (const pkg of packages) {
    const text = packageText(pkg.dir);
    for (const dep of declaredDependencyNames(pkg.dir)) {
      if (NOT_SHIPPED.has(dep)) continue;
      if (touchedPackages.has(dep)) continue;
      // 从声明者自己的目录解析（hoisted 布局下就是顶层），顺便拿到包目录做平台判断。
      // 边界锁在输入树的 node_modules：解析不到就是"树里没有"，不能逃到宿主仓库根去。
      const dir = resolvePackageDir(pkg.dir, dep, nodeModules);
      if (dir === undefined) continue; // 输入树里没有（别的平台的 optional dep / 没装的 peer）
      if (!platformCompatible(dir)) continue; // 平台不匹配（sharp 的 glibc 双胞胎必须排除）
      // 只在包自己的代码里以**完整字符串**出现才算（`"sharp"`，不是 `sharpSomething`）
      if (!text.includes(`"${dep}"`) && !text.includes(`'${dep}'`) && !text.includes(`\`${dep}\``))
        continue;
      const seed = seedByName.get(dep);
      if (seed === undefined) seedByName.set(dep, { name: dep, dir, declaredBy: [pkg.name] });
      else if (!seed.declaredBy.includes(pkg.name)) seed.declaredBy.push(pkg.name);
    }
  }
  // wasm 替身不在任何包的声明里（sharp 的 `optionalDependencies` 没有它），
  // 只能显式补种子：整包 + 它声明的依赖（`@emnapi/runtime` → `tslib`）一起进 bareSpecs。
  for (const name of WASM_TWINS) {
    if (seedByName.has(name)) continue;
    const dir = resolvePackageDir(nodeModules, name, nodeModules);
    if (dir === undefined) {
      log(`  warning: wasm twin ${name} is not in the input tree (run pnpm image:tree first)`);
      continue;
    }
    seedByName.set(name, { name, dir, declaredBy: ["(wasm twin)"] });
  }
  const seeds = [...seedByName.values()];
  /**
   * **已经会以"包目录"形式出现在镜像里**的包名。
   *
   * 关键区分："已进图（会被内联）" ≠ "运行时能按名字解析"。内联只是把代码塞进某个
   * chunk，不会重建 `node_modules/<name>`；整包原样装配的运行时包（sharp/open/…）里那句
   * `require("semver")` 仍然需要一个可解析的包目录。
   *
   * 所以跳过判据是两层：
   *   - 已由装配保证成包形态的：bareSpecs（整包照抄）、externalPackages、keep 包
   *     （入口被内联，但 package.json + 资源照拷，`require(name)` 解析得到）；
   *   - 其余（纯内联的第三方包）即使进过图，也要补成整包 —— 否则运行时按名字解析会指空。
   */
  const shippedAsPackage = new Set<string>();
  for (const spec of bareSpecs) shippedAsPackage.add(packageOf(spec));
  for (const name of externalPackages) shippedAsPackage.add(name);
  const closure = collectRuntimeClosure({
    nodeModules,
    seeds,
    // 内置 / NOT_SHIPPED 一律不带（见 runtime-deps.ts 的说明）。
    skip: (name) =>
      NOT_SHIPPED.has(name) ||
      BUILTINS.has(name) ||
      name.startsWith("node:") ||
      name.startsWith("bun:") ||
      shippedAsPackage.has(name) ||
      (touchedPackages.has(name) && options.keepPackages.has(name)),
    log,
  });
  for (const dep of closure.deps) bareSpecs.add(dep.name);
  if (seeds.length > 0) {
    log(
      `  runtime dependencies declared but not in the graph: ${seeds
        .map((seed) => seed.name)
        .sort()
        .join(", ")}`,
    );
  }
  if (closure.added.length > 0) {
    log(
      `  transitive dependencies added by the closure: ${closure.added
        .map((dep) => `${dep.name} (required by ${dep.declaredBy[0] ?? "?"})`)
        .join(", ")}`,
    );
  }

  return {
    files: built.outputs,
    entries: entryCount,
    chunks: chunks.length,
    bytes,
    chunkBytes,
    durationMs: Date.now() - t0,
    externalPackages,
    bareSpecs: [...bareSpecs].sort(),
    touchedPackages: [...touchedPackages].sort(),
    runtimeDeps: closure.deps,
    keepFiles: [...keepFiles],
    wildcardDirs,
    entriesByPackage,
    failures: missingEntries.length > 0 ? [`${missingEntries.length} entries have no output`] : [],
  };
}

/** 报告用的一行摘要。 */
export function formatPlan(plan: BundlePlan): string {
  const mb = (value: number): string => (value / 1048576).toFixed(1);
  const lines = [
    `plan: ${plan.entries} entries + ${plan.chunks} shared chunks = ${mb(plan.bytes)} MB (chunks ${mb(plan.chunkBytes)} MB), ${(plan.durationMs / 1000).toFixed(1)} s`,
  ];
  if (plan.externalPackages.length > 0)
    lines.push(`  external (position-sensitive): ${plan.externalPackages.join(", ")}`);
  if (plan.runtimeDeps.length > 0) {
    lines.push(
      `  runtime dep closure: ${plan.runtimeDeps.length} packages (incl. transitive, all in bareSpecs)`,
    );
  }
  if (plan.bareSpecs.length > 0) {
    const shown = plan.bareSpecs.slice(0, 12);
    lines.push(
      `  loaded by name at runtime: ${shown.join(", ")}${plan.bareSpecs.length > shown.length ? ` and ${plan.bareSpecs.length} total` : ""}`,
    );
  }
  for (const failure of plan.failures) lines.push(`  error: ${failure}`);
  return lines.join("\n");
}
