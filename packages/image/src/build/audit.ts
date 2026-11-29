/**
 * 差分自检：**只报"我们的构建弄坏了"的相对引用**。
 *
 * 拿未改动的输入树当基线，跟产物逐条比对同一个（包内文件, 引用字面量）：基线里指得着、
 * 产物里指不着，才是我们弄坏的；基线里本来就指不着的（开发期兜底路径、被剪掉的 `.ts` /
 * `.d.ts`）一律不管。打包与 splitting 这些会移动代码的变换靠这条护栏兜住。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** 一棵树里所有相对引用的解析结果：key = "相对包路径|字面量"。 */
export type RefMap = Map<string, boolean>;

export interface BrokenRef {
  file: string;
  spec: string;
  /** 打包后解析到的绝对路径。 */
  resolved: string;
}

export interface DiffResult {
  /** 基线里有多少处相对引用。 */
  baselineRefs: number;
  /** 产物里有多少处。 */
  builtRefs: number;
  /** 基线好好的、产物里指空 —— 这些是我们的责任。 */
  broken: BrokenRef[];
}

const REF = /new URL\(\s*["'`]([^"'`]+)["'`]\s*,\s*import\.meta\.url\s*\)/g;

/**
 * 相对 **import**：`from "…"` / `import("…")` / `export … from "…"`。
 *
 * 必须也查：`import.meta.url` 只覆盖"运行期拼路径"的一半，而打包真正频繁动的是
 * **模块说明符**。同样拿基线做差分，基线里解析得动、产物里指空才算我们弄坏的。
 */
const IMPORT_REF = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["'`]([^"'`]+)["'`]/g;

/**
 * 去掉注释再扫。
 *
 * 不这么做会有一整类假警报：`undici` 的 JSDoc 里到处是
 * `@type {import('../../types/dispatcher.d.ts').Dispatcher}`，
 * 而我们**故意**剪掉了 `.d.ts`。那不是"指空的引用"，是文档注释。
 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

export { stripComments };

/** 源码/声明文件：本来就剪掉了，不参与判定。 */
const SOURCE_SPEC = /\.(?:d\.)?[cm]?tsx?$/;

/** 相对说明符能不能落到文件上（打包产物一定带扩展名，这里只是宽容一点）。 */
function resolvesFrom(dir: string, spec: string): boolean {
  const base = resolve(dir, spec);
  return existsSync(base) || existsSync(`${base}.js`) || existsSync(`${base}/index.js`);
}

/** 收集一棵树里所有相对引用的"能不能解析"。key 用包内相对路径，跨树可比。 */
export function collectRefs(root: string): RefMap {
  const map: RefMap = new Map();
  for (const file of walkJs(root)) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const rel = file.slice(root.length + 1);
    text = stripComments(text);
    REF.lastIndex = 0;
    for (let m = REF.exec(text); m !== null; m = REF.exec(text)) {
      const spec = m[1] ?? "";
      if (!spec.startsWith(".")) continue;
      const abs = resolve(dirname(file), spec);
      map.set(`${rel}|${spec}`, existsSync(abs));
    }
    IMPORT_REF.lastIndex = 0;
    for (let m = IMPORT_REF.exec(text); m !== null; m = IMPORT_REF.exec(text)) {
      const spec = m[1] ?? "";
      if (!spec.startsWith(".") || spec.includes("${")) continue;
      if (SOURCE_SPEC.test(spec)) continue;
      // 两种写法可能落到同一条 key 上；只要有一种解析得动就算解析得动
      const key = `${rel}|${spec}`;
      if (map.get(key) === true) continue;
      map.set(key, resolvesFrom(dirname(file), spec));
    }
  }
  return map;
}

function walkJs(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = `${dir}/${e.name}`.replace(/\\/g, "/");
    if (e.isDirectory()) walkJs(full, out);
    else if (/\.(js|mjs|cjs)$/.test(e.name)) out.push(full);
  }
  return out;
}

/**
 * 比对基线与产物。
 *
 * 「产物里新出现的文件」（chunk / 合并后的入口）也要管：新文件里的指空引用，如果同一个
 * 字面量在基线里能解析，那它本来不该坏，报出来。基线里就指不着的字面量不会进 `okSpecs`，
 * 所以开发期才用的路径不会误报。
 */
export function auditDiff(baselineRoot: string, builtRoot: string): DiffResult {
  const before = collectRefs(baselineRoot);
  const after = collectRefs(builtRoot);
  const broken: BrokenRef[] = [];

  // 基线里"能解析"的字面量集合 —— 新文件里的指空引用要和它比
  const okSpecs = new Set<string>();
  for (const [key, ok] of before) {
    if (ok) okSpecs.add(key.slice(key.indexOf("|") + 1));
  }

  for (const [key, okAfter] of after) {
    if (okAfter) continue;
    const spec = key.slice(key.indexOf("|") + 1);
    if (spec.includes("${")) continue;
    const file = key.slice(0, key.indexOf("|"));
    const okBefore = before.get(key);
    if (okBefore === true) {
      broken.push({ file, spec, resolved: resolve(builtRoot, file, "..", spec) });
    } else if (okBefore === undefined && okSpecs.has(spec)) {
      // 新文件（chunk / 合并后的入口）里，一个"本来解析得动"的字面量指空了
      broken.push({ file, spec, resolved: resolve(builtRoot, file, "..", spec) });
    }
  }

  return { baselineRefs: before.size, builtRefs: after.size, broken };
}

export function formatDiff(r: DiffResult): string {
  const lines = [`relative references (diff): baseline ${r.baselineRefs}, built ${r.builtRefs}`];
  if (r.broken.length === 0) {
    lines.push("  no new dangling references");
  } else {
    lines.push(`  ${r.broken.length} broken by this build:`);
    for (const b of r.broken.slice(0, 20)) lines.push(`    ${b.file}  →  ${b.spec}`);
  }
  return lines.join("\n");
}
