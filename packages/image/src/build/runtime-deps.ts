/**
 * **运行时依赖闭包**：把"声明了、但没有进依赖图"的包，沿着它自己的依赖继续展开。
 *
 * 触发场景：`dsh-attachment-local` 用 `createLazyRequire("sharp", import.meta.url)` 在运行时
 * 惰性加载 sharp —— 包名是字符串，rolldown 看不见，sharp 不会进依赖图；它自己的普通依赖
 * （`detect-libc` / `semver` / `@img/colour`）也就没人负责，guest 里第一次做图片附件就会
 * `MODULE_NOT_FOUND`（`sharp/dist/sharp.cjs:9`）。
 *
 * 机制是通用的：从"声明但未进图"的种子出发，沿 `dependencies` / `optionalDependencies` /
 * `peerDependencies` 递归；每个包按 **Node 的 node_modules 规则从声明者自己的目录**解析，
 * 解析边界锁在输入树的 `node_modules`（不许逃到宿主仓库根）。只收输入树里真的存在、且
 * `os`/`cpu`/`libc` 与 guest 匹配的包；内置、`node:`/`bun:` 前缀、NOT_SHIPPED 与已确定
 * 整包装配的（bareSpecs / external / keep 包）跳过 —— 否则会顺着共享依赖把整棵 node_modules
 * 拖进来。
 *
 * 容易搞反的点：**"进过图（会被内联）" ≠ "运行时能按名字解析"** —— 内联只是把代码塞进
 * chunk，不会重建 `node_modules/<name>`；整包装配的包里的 `require("semver")` 照样需要盘上
 * 有目录。所以纯内联的第三方包即使进过图，闭包也会把它补成整包。
 *
 * {@link verifyRuntimeDeps} 在装配后检查闭包里的每个包在产物树里解析得到：顶层
 * `node_modules/<name>/package.json` 存在，或从声明者目录向上（不出镜像树）找得到。缺失就
 * 打印"哪个包依赖的哪个包找不到"并让 `pnpm image:build` 失败 —— 这类问题属于构建期。
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** 目标平台写死：guest 是 linux/arm64 的 musl（capd 也是交叉编译到那里）。 */
export const TARGET = { os: "linux", cpu: "arm64", libc: "musl" } as const;

/** 包的 `os`/`cpu`/`libc` 字段是否匹配 guest。没写的字段当作"不限"。 */
export function platformCompatible(pkgDir: string): boolean {
  let manifest: { os?: unknown; cpu?: unknown; libc?: unknown };
  try {
    manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as typeof manifest;
  } catch {
    return false;
  }
  const list = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  const os = list(manifest.os);
  const cpu = list(manifest.cpu);
  const libc = list(manifest.libc);
  if (os.length > 0 && !os.includes(TARGET.os)) return false;
  if (cpu.length > 0 && !cpu.includes(TARGET.cpu)) return false;
  if (libc.length > 0 && !libc.includes(TARGET.libc)) return false;
  return true;
}

/**
 * 从某个目录出发按 Node 的 `node_modules` 查找规则找一个包。
 *
 * `stopDir` 是**解析边界**：查到这一层还没找到就返回 undefined。不设边界时，从镜像/输入树
 * 里的包一路向上找会**逃出树**，在宿主仓库根的 `node_modules` 里找到同名包，门禁被假通过。
 */
export function resolvePackageDir(
  fromDir: string,
  name: string,
  stopDir?: string,
): string | undefined {
  const stop = stopDir === undefined ? undefined : resolve(stopDir);
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dir.endsWith("node_modules")) {
      const direct = join(dir, name);
      if (existsSync(join(direct, "package.json"))) return direct;
    }
    if (stop !== undefined && resolve(dir) === stop) return undefined;
    const parent = join(dir, "..");
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** 一个包的依赖字段：普通依赖、可选依赖、peer 依赖 —— 运行时都可能真的 `require` 到。 */
const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

/**
 * 读一个包声明的依赖名（三类字段的并集，保持声明顺序）。
 *
 * 为什么 `peerDependencies` 也要算：peer 是"宿主必须提供的包"，DSH 的插件互相把
 * `@deepseek-ai/cordis` 声明成 peer；对整包装进镜像的包来说，peer 同样是运行时会 `import`
 * 的名字，缺了照样 `MODULE_NOT_FOUND`。已进图的会被 `skip` 挡掉。
 */
export function declaredDependencyNames(pkgDir: string): string[] {
  let manifest: Record<string, Record<string, string> | undefined>;
  try {
    manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as typeof manifest;
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const field of DEPENDENCY_FIELDS) {
    for (const name of Object.keys(manifest[field] ?? {})) names.add(name);
  }
  return [...names];
}

/** 闭包里的一个包：它为什么被需要。 */
export interface RuntimeDependency {
  /** 包名（`@scope/name`）。 */
  name: string;
  /** 输入树里的包目录。 */
  dir: string;
  /** 谁声明了它（直接声明者包名；种子依赖是 keep 包名）。用于门禁报错与追溯。 */
  declaredBy: string[];
}

export interface RuntimeClosure {
  /** 闭包全集（含种子），按包名排序。 */
  deps: RuntimeDependency[];
  /** 递归补充的包（不含种子），按发现顺序（父 → 子）。 */
  added: RuntimeDependency[];
}

export interface RuntimeClosureOptions {
  /** 输入树的 `node_modules`（只读）。同时是递归解析的**边界**：不许逃到树外面。 */
  nodeModules: string;
  /** 种子：声明了但没进图的运行时依赖（由 plan.ts 算出来）。 */
  seeds: readonly RuntimeDependency[];
  /**
   * 返回 true = 不需要整包。由 plan.ts 决定具体判据：内置 / `node:` / NOT_SHIPPED，
   * 以及"已经会以包目录形式装配"的（bareSpecs、external、keep 包）——注意纯"进过图"
   * 不等于"运行时能按名字解析"，这里不能一律跳过（见 plan.ts 的 `shippedAsPackage`）。
   */
  skip: (name: string) => boolean;
  log?: (message: string) => void;
}

/**
 * 展开运行时依赖闭包。
 *
 * 用 BFS 而不是递归：闭包很浅（sharp → detect-libc 只有一层），BFS 的发现顺序正好是
 * "父在前子在后"，日志里读得懂"这个包是被谁要进来的"。
 */
export function collectRuntimeClosure(options: RuntimeClosureOptions): RuntimeClosure {
  const log = options.log ?? (() => {});
  const byName = new Map<string, RuntimeDependency>();
  const queue: RuntimeDependency[] = [];
  for (const seed of options.seeds) {
    const existing = byName.get(seed.name);
    if (existing !== undefined) {
      for (const parent of seed.declaredBy)
        if (!existing.declaredBy.includes(parent)) existing.declaredBy.push(parent);
      continue;
    }
    const node: RuntimeDependency = {
      name: seed.name,
      dir: seed.dir,
      declaredBy: [...seed.declaredBy],
    };
    byName.set(seed.name, node);
    queue.push(node);
  }

  const added: RuntimeDependency[] = [];
  let visited = 0;
  while (queue.length > 0) {
    const parent = queue.shift();
    if (parent === undefined) break;
    visited += 1;
    for (const name of declaredDependencyNames(parent.dir)) {
      if (options.skip(name)) continue;
      const existing = byName.get(name);
      if (existing !== undefined) {
        if (!existing.declaredBy.includes(parent.name)) existing.declaredBy.push(parent.name);
        continue;
      }
      // 从**声明者自己的目录**解析：hoisted 布局下同层就能命中；嵌套版本冲突也走同一条规则。
      // 边界是输入树的 `node_modules`：不能顺着目录往上逃到宿主仓库根的 node_modules。
      const dir = resolvePackageDir(parent.dir, name, options.nodeModules);
      if (dir === undefined) continue; // 树里没有：别的平台/架构的 optional dep，或没装的 peer
      if (!platformCompatible(dir)) continue; // 平台不匹配（sharp 的 glibc 双胞胎就是这一类）
      const node: RuntimeDependency = { name, dir, declaredBy: [parent.name] };
      byName.set(name, node);
      added.push(node);
      queue.push(node);
    }
  }
  if (options.seeds.length > 0)
    log(`  runtime dep closure: checked ${visited} packages, added ${added.length}`);
  return { deps: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), added };
}

/** 门禁发现的一个缺口：某个包被谁需要，但在镜像里找不到。 */
export interface RuntimeDepProblem {
  /** 缺失的包名。 */
  name: string;
  /** 声明/需要它的包名。 */
  declaredBy: string[];
}

/**
 * **装配后门禁**：闭包里的每个包在产物树（镜像）里都必须解析得到。
 *
 * 判定顺序（和 Node 的解析顺序一致）：
 *   1. 调用方确认"被内联、且不需要按名字解析"的包 → 通过（`inlined`；本流水线**传空集**，
 *      因为闭包里的包按定义要被整包原样装配、由运行时按名字 `require`，内联到别的 chunk 不算数）；
 *   2. 产物树顶层 `node_modules/<name>/package.json` 存在 → 通过（hoisted 布局的常规情况）；
 *   3. 从声明者包目录向上按 node_modules 规则找得到 → 通过（嵌套版本冲突的情况）。
 * **解析边界锁在镜像的 `node_modules`**：不能像 Node 那样一路找到文件系统根 —— 否则镜像里
 * 摘掉 `semver` 后，兜底解析会逃到宿主仓库根的 `node_modules/semver`，门禁被假通过。
 * 找不到的返回 {@link RuntimeDepProblem}，由调用方打印 + 判失败。
 */
export function verifyRuntimeDeps(options: {
  imageNodeModules: string;
  deps: readonly RuntimeDependency[];
  inlined: ReadonlySet<string>;
}): RuntimeDepProblem[] {
  const problems: RuntimeDepProblem[] = [];
  for (const dep of options.deps) {
    if (options.inlined.has(dep.name)) continue;
    if (existsSync(join(options.imageNodeModules, dep.name, "package.json"))) continue;
    const found = dep.declaredBy.some(
      (parent) =>
        resolvePackageDir(
          join(options.imageNodeModules, parent),
          dep.name,
          options.imageNodeModules,
        ) !== undefined,
    );
    if (!found) problems.push({ name: dep.name, declaredBy: [...dep.declaredBy] });
  }
  return problems.sort((a, b) => a.name.localeCompare(b.name));
}

/** 门禁失败时的一行人类可读描述：缺哪个包、被谁依赖。 */
export function formatRuntimeDepProblem(problem: RuntimeDepProblem): string {
  const parents = problem.declaredBy.filter((name) => name !== "");
  return `${problem.name} (${parents.length > 0 ? `required by ${parents.join(", ")}` : "runtime dependency declared but not in the graph"}) does not resolve in the image`;
}
