/**
 * **装配**：把计划落成一棵新树（最终镜像目录）。输入树一个字节都不动。
 *
 * "要什么"是**加法的判据**（保留集合 + 依赖图 + 原样清单），没被图摸到的文件根本不需要先
 * 抄过来再删；"为什么这个文件在镜像里"因此有据可查。
 *
 * 三类文件进来：
 *
 *   1. **内联产物**（`plan.files`）：入口与共享块，写到输入树里同样的相对位置 ——
 *      `new URL(…, import.meta.url)` / `require("../package.json")` 的深度才对。
 *   2. **原样整包**（`plan.externalPackages` + 运行时按名字加载的包）：位置敏感的代码不能
 *      搬家，整包照抄（含嵌套 `node_modules`，解析链才完整）。
 *   3. **包里的资源**：`package.json`、`locale/*.json`、`README*.md`、`lib/assets/*` ——
 *      不是 JS，但运行时真的会读。
 *
 * 拷贝用**硬链接**（同卷目录项操作，接近 0 成本）。代价是产物与输入共享 inode，所以
 * **产物树上永远不允许原地写**：所有新内容都走"临时文件 + rename"。
 */
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { KeepSet } from "./keep.ts";
import type { BundlePlan } from "./plan.ts";
import { addSkip, createPruneFilter, dirStats, type PruneStats } from "./prune.ts";
import { EXCLUDED_PACKAGES } from "./exclusions.ts";
import { packageOf } from "./profile-set.ts";
// 平台判定与"按 Node 规则找包"和运行时依赖闭包/门禁共用一套实现（见 runtime-deps.ts）。
import { platformCompatible, resolvePackageDir } from "./runtime-deps.ts";

export interface AssembleOptions {
  /** 输入树的 `node_modules`（只读）。 */
  inputNodeModules: string;
  /** 产物树的 `node_modules`（会被清空重建）。 */
  outputNodeModules: string;
  plan: BundlePlan;
  keep: KeepSet;
  /** 跑不跑剪枝，默认跑。 */
  prune?: boolean;
  log?: (message: string) => void;
}

export interface AssembleResult {
  /** 拷/链进去的文件数（不含产物写入）。 */
  copied: number;
  /** 剪枝跳过的文件与字节。 */
  pruned: PruneStats;
  /** 原样整包照抄的包名。 */
  rawPackages: string[];
  /** 因为"运行时按名字解析"而额外带上的平台原生包。 */
  platformPackages: string[];
  /** 解析不到的裸依赖（写进清单；运行时才会真的炸，先让人看见）。 */
  missing: string[];
  /** 硬链接 vs 真拷贝，便于发现"跨卷"退化了。 */
  linking: { linked: number; copied: number };
}

/** 读一个包的 `optionalDependencies`（平台原生包就是从这里来的）。 */
function optionalDeps(pkgDir: string): string[] {
  try {
    const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
      optionalDependencies?: Record<string, string>;
    };
    return Object.keys(manifest.optionalDependencies ?? {});
  } catch {
    return [];
  }
}

/**
 * 装配产物树，返回拷贝/剪枝的账与"额外带上/没找到"的包。
 */
export function assembleTree(options: AssembleOptions): AssembleResult {
  const log = options.log ?? (() => {});
  const inputRoot = options.inputNodeModules;
  const outputRoot = options.outputNodeModules;
  const doPrune = options.prune !== false;
  // `--no-prune` 时整条剪枝关掉（调试"是不是剪枝剪坏了"用）。
  const filter = doPrune ? createPruneFilter() : { skipFile: () => null, skipDir: () => null };
  const pruned: PruneStats = { files: 0, bytes: 0, byCategory: {} };
  const linking = { linked: 0, copied: 0 };
  let copied = 0;

  rmSync(outputRoot, { recursive: true, force: true });
  mkdirSync(outputRoot, { recursive: true });

  /** 一个输入文件 → 产物里的同一个相对位置。 */
  const put = (inputFile: string): void => {
    const outputFile = join(outputRoot, relative(inputRoot, inputFile));
    mkdirSync(dirname(outputFile), { recursive: true });
    rmSync(outputFile, { force: true });
    try {
      linkSync(inputFile, outputFile);
      linking.linked += 1;
    } catch {
      copyFileSync(inputFile, outputFile);
      linking.copied += 1;
    }
    copied += 1;
  };

  /** 整包照抄（剪枝：源码映射/TypeScript/Windows 原生/包根文档目录）。 */
  const copyPackage = (pkgDir: string): void => {
    const walk = (dir: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          const skip = filter.skipDir(full, pkgDir);
          if (skip !== null) {
            addSkip(pruned, skip, dirStats(full));
            continue;
          }
          walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const skip = filter.skipFile(full, pkgDir);
        if (skip !== null) {
          addSkip(pruned, skip, { files: 1, bytes: sizeOf(full) });
          continue;
        }
        put(full);
      }
    };
    walk(pkgDir);
  };

  /**
   * 打包过的包：只抄**资源**（非 JS）与"原样清单"里的文件。
   *
   * JS 里除了入口就是被内联掉的东西，抄过去只会在盘上留第二份。非 JS 一律抄：
   * `locale/*.json`、`README*.md`（插件市场读）、`lib/assets/*`（客户端包映射）、
   * `.node`/`.wasm`（相对路径加载）都在这一类。
   */
  const copyBundledPackage = (
    pkgDir: string,
    keepFiles: ReadonlySet<string>,
    wildcardDirs: readonly string[],
  ): void => {
    const walk = (dir: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          const skip = filter.skipDir(full, pkgDir);
          if (skip !== null) {
            addSkip(pruned, skip, dirStats(full));
            continue;
          }
          walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const skip = filter.skipFile(full, pkgDir);
        if (skip !== null) {
          addSkip(pruned, skip, { files: 1, bytes: sizeOf(full) });
          continue;
        }
        const isJs = /\.(js|mjs|cjs)$/.test(entry.name);
        if (isJs && !keepFiles.has(resolve(full)) && !inWildcard(full, wildcardDirs)) continue;
        put(full);
      }
    };
    walk(pkgDir);
  };

  // 1) 原样整包的集合。
  const raw = new Map<string, string>(); // 包名 → 输入目录
  for (const name of options.plan.externalPackages) {
    const dir = resolvePackageDir(inputRoot, name);
    if (dir !== undefined) raw.set(name, dir);
  }
  const missing: string[] = [];
  for (const spec of options.plan.bareSpecs) {
    const name = packageOf(spec);
    if (raw.has(name)) continue;
    const dir = resolvePackageDir(inputRoot, name);
    if (dir === undefined) {
      missing.push(spec);
      continue;
    }
    raw.set(name, dir);
  }

  // 2) 平台原生包：运行时按算出来的名字加载。
  //
  // `sharp` → `@img/sharp-${platform}-${arch}`、`koffi` → `@koromix/koffi-…`、
  // `node-addon-system` → `@deepseek-ai/node-addon-system-…`，全是
  // `createRequire(import.meta.url).resolve(变量)`，静态图里看不见。
  // 判据用包自己的 `os`/`cpu`/`libc` 字段：glibc 双胞胎（17.5 MB）会被正确排除。
  const platformPackages: string[] = [];
  {
    const frontier: string[] = [];
    for (const pkg of options.keep.packages) {
      const dir = resolvePackageDir(inputRoot, pkg);
      if (dir !== undefined) frontier.push(dir);
    }
    for (const dir of raw.values()) frontier.push(dir);
    for (const pkg of options.plan.touchedPackages) {
      const dir = resolvePackageDir(inputRoot, pkg);
      if (dir !== undefined) frontier.push(dir);
    }
    const seen = new Set<string>();
    while (frontier.length > 0) {
      const dir = frontier.pop();
      if (dir === undefined) continue;
      for (const dep of optionalDeps(dir)) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        if (EXCLUDED_PACKAGES.has(dep)) continue;
        const depDir = resolvePackageDir(dir, dep);
        if (depDir === undefined) continue; // 没装（别的平台的 optional dep）
        if (!platformCompatible(depDir)) continue;
        if (!raw.has(dep)) {
          raw.set(dep, depDir);
          platformPackages.push(dep);
        }
        frontier.push(depDir);
      }
    }
  }

  // 3) 落盘：先整包，再包内资源，最后写产物（换 inode）。
  for (const [name, dir] of raw) copyPackage(dir);
  if (raw.size > 0)
    log(
      `  whole packages: ${raw.size}${platformPackages.length > 0 ? ` (${platformPackages.length} platform-specific: ${platformPackages.join(", ")})` : ""}`,
    );

  const keepFiles = new Set(options.plan.keepFiles.map((file) => resolve(file)));
  for (const pkg of options.keep.packages) {
    if (raw.has(pkg)) continue;
    const dir = resolvePackageDir(inputRoot, pkg);
    if (dir === undefined) continue;
    const entryCount = options.plan.entriesByPackage.get(pkg) ?? 0;
    if (entryCount === 0) {
      // 没有可打入口的包（前端 dist、纯静态资源包）：整包照抄。
      copyPackage(dir);
      continue;
    }
    copyBundledPackage(dir, keepFiles, options.plan.wildcardDirs);
  }

  // 产物写入必须**换 inode**：硬链接的另一头是 pnpm 全局仓，原地覆写会把它一起改掉。
  for (const file of options.plan.files) {
    mkdirSync(dirname(file.path), { recursive: true });
    const temp = `${file.path}.dsh-tmp`;
    writeFileSync(temp, file.text);
    renameSync(temp, file.path);
  }

  if (missing.length > 0)
    log(
      `  warning: ${missing.length} bare dependencies are missing from the input tree: ${missing.slice(0, 8).join(", ")}`,
    );
  return {
    copied,
    pruned,
    rawPackages: [...raw.keys()].sort(),
    platformPackages,
    missing,
    linking,
  };
}

/** 文件大小（读不到算 0，只用于记账）。 */
function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** 这个文件是不是落在通配出口目录里（那些目录整个都算公开面，照抄）。 */
function inWildcard(file: string, wildcardDirs: readonly string[]): boolean {
  const abs = resolve(file);
  return wildcardDirs.some((dir) => abs === dir || abs.startsWith(dir + sep));
}

/** 产物的文件数与字节数。 */
export function treeStats(root: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        files += 1;
        bytes += sizeOf(full);
      }
    }
  };
  walk(root);
  return { files, bytes };
}

/** 一个目录里所有条目的相对路径（测试/对账用）。 */
export function listTree(root: string, out: string[] = []): string[] {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) listTree(full, out);
    else out.push(relative(root, full).replace(/\\/g, "/"));
  }
  return out;
}
