/**
 * 构建期**解析结果清单**（树容器 v3 的 `g` 字段）：把 rolldown 图与装配后的产物树合起来，
 * 导出"运行时模块加载器不必再问文件系统"的那部分事实。
 *
 * 模块**解析**才是热路径：Node 搜索链从 `<pkg>/lib` 逐级试探 `<dir>/node_modules/<pkg>`，
 * 最后两级候选必然跑到树外的 `/opt/node_modules` 与 `/node_modules`，每次都是同步 capability
 * 往返。清单覆盖两条路径：
 *
 *   1. **依赖查找**（`require("pkg")` / `import "pkg"`）：构建期按 Node 搜索链把每个包的每个
 *      已声明依赖解析成具体目录；运行时命中清单就是一步 Map 查找，不碰宿主探测。
 *   2. **候选目录列表**（`require.resolve.paths()`）：`roots` 是镜像里**真实存在**的
 *      `node_modules` 目录集合，运行时的 `searchPaths()` 用它过滤候选。
 *
 * 不从 rolldown 的“specifier → resolved”边导出：边在打包之后就不存在了（import 被内联进
 * chunk，运行期只有 chunk 里的裸说明符与原样照抄包里的 `require`）。所以清单在**装配后的
 * 产物树**上算（`dist/image`），与运行期看到的路径逐个一致。
 *
 * 体积：字符串表 + 索引引用，依赖边只存 `[依赖名索引, 目录索引]`（解析不到用 -1）。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

/** 一个包在产物树里的信息（只在**规范化路径**上算，挂载点前缀运行期再加）。 */
export interface PackageRecord {
  /** 树内相对目录（posix，如 `node_modules/@deepseek-ai/dsh-app-boot`）。 */
  readonly dir: string;
  /** `package.json` 里的 `name`（没有就跳过这个包）。 */
  readonly name: string;
  /** 声明的依赖名（dependencies ∪ optionalDependencies ∪ peerDependencies）。 */
  readonly dependencies: readonly string[];
}

/** 编码后的清单（写进容器索引；短键 + 字符串表）。 */
export interface SerializedModuleGraph {
  /** 安装根在运行期的挂载点（构建期只知道"发布物根"，由打包器传真正的挂载点）。 */
  readonly root: string;
  /** 字符串表：包名与目录共用。 */
  readonly str: string[];
  /** 包名 → 目录（**只在全树唯一时收录**；重名的嵌套副本走常规解析，不冒险）。 */
  readonly pk: [number, number][];
  /** 树里真实存在的 `node_modules` 目录（`require.resolve.paths` 的过滤依据）。 */
  readonly roots: number[];
  /** 包目录 → 依赖名 → 目标目录（-1 = 镜像里没有，解析必然失败）。 */
  readonly deps: [number, [number, number][]][];
  /** 诊断：收录的包数 / 重名跳过数 / 依赖边数 / 解析不到的边数。 */
  readonly stats: { packages: number; ambiguous: number; dependencies: number; missing: number };
}

export interface ModuleGraphStats {
  readonly packages: number;
  readonly ambiguous: number;
  readonly roots: number;
  readonly dependencies: number;
  readonly missing: number;
  readonly bytes: number;
}

/** 一个 node_modules 根下的所有包目录（含嵌套副本）。 */
function walkPackages(nodeModules: string, prefix: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(nodeModules, { withFileTypes: true });
  } catch {
    return;
  }
  const visit = (name: string): void => {
    const dir = join(nodeModules, name);
    const rel = prefix === "" ? `node_modules/${name}` : `${prefix}/node_modules/${name}`;
    out.push(rel);
    const nested = join(dir, "node_modules");
    if (existsSync(nested)) walkPackages(nested, rel, out);
  };
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name === "node_modules") continue;
    if (entry.name.startsWith("@")) {
      let scoped;
      try {
        scoped = readdirSync(join(nodeModules, entry.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const inner of scoped) {
        if (!inner.isDirectory() && !inner.isSymbolicLink()) continue;
        visit(`${entry.name}/${inner.name}`);
      }
      continue;
    }
    visit(entry.name);
  }
}

/** 读一个包目录的 manifest（读不到/没有 name 就返回 undefined）。 */
function packageOf(root: string, dirRel: string): PackageRecord | undefined {
  let manifest: {
    name?: unknown;
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  try {
    manifest = JSON.parse(
      readFileSync(join(root, dirRel, "package.json"), "utf8"),
    ) as typeof manifest;
  } catch {
    return undefined;
  }
  if (typeof manifest.name !== "string" || manifest.name === "") return undefined;
  const dependencies = new Set<string>();
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
    for (const name of Object.keys(manifest[field] ?? {})) dependencies.add(name);
  }
  return { dir: dirRel, name: manifest.name, dependencies: [...dependencies] };
}

/** 包目录 → 期望的依赖名 → 目标包目录（树内相对路径）；解析不到用 undefined。 */
function resolveDependency(
  root: string,
  fromDir: string,
  name: string,
  dirByRel: ReadonlyMap<string, string>,
): string | undefined {
  // Node 的搜索链：从包的目录开始逐级向上找 `<dir>/node_modules/<name>`，不越过安装根。
  // 目录一律当 posix 相对路径处理（容器里的布局与宿主平台无关），不要用 `dirname`。
  let current: string | undefined = fromDir;
  while (current !== undefined) {
    if (!current.endsWith("node_modules")) {
      const candidateRel =
        current === "" ? `node_modules/${name}` : `${current}/node_modules/${name}`;
      if (dirByRel.has(candidateRel) || existsSync(join(root, candidateRel))) return candidateRel;
    }
    if (current === "") return undefined;
    const slash = current.lastIndexOf("/");
    const parentRaw: string = slash < 0 ? "" : current.slice(0, slash);
    // `node_modules` 的上级就是安装根（""），根下的候选是 `node_modules/<name>`。
    current = parentRaw === "node_modules" ? "" : parentRaw;
  }
  return undefined;
}

/** 把绝对路径转成 posix 相对路径（构建产物在 Windows 上也是 posix 布局进容器）。 */
const toPosix = (value: string): string => value.split(sep).join("/");

/**
 * 在**装配后的产物树**上生成模块图。
 *
 * @param root - 产物树根（`dist/image`，运行期就是 `/opt/dsh`）。
 * @param mountPath - 运行期挂载点（写进清单；默认 `/opt/dsh`）。
 */
export function buildModuleGraph(root: string, mountPath = "/opt/dsh"): SerializedModuleGraph {
  const packageDirs: string[] = [];
  walkPackages(join(root, "node_modules"), "", packageDirs);
  packageDirs.sort();

  const records: PackageRecord[] = [];
  for (const dir of packageDirs) {
    const record = packageOf(root, dir);
    if (record !== undefined) records.push(record);
  }

  // 字符串表：名字和目录共用一份，索引引用。
  const str: string[] = [];
  const strIndex = new Map<string, number>();
  const intern = (value: string): number => {
    const existing = strIndex.get(value);
    if (existing !== undefined) return existing;
    const index = str.length;
    str.push(value);
    strIndex.set(value, index);
    return index;
  };

  const dirByRel = new Map<string, string>();
  for (const record of records) dirByRel.set(record.dir, record.dir);

  // 包名 → 目录：只有全树唯一的名字才收录（有嵌套副本时宁可不给清单，走常规解析）。
  const byName = new Map<string, string[]>();
  for (const record of records) {
    const list = byName.get(record.name);
    if (list === undefined) byName.set(record.name, [record.dir]);
    else list.push(record.dir);
  }
  const uniquePackages: [number, number][] = [];
  let ambiguous = 0;
  for (const [name, dirs] of byName) {
    if (dirs.length !== 1) {
      ambiguous += 1;
      continue;
    }
    uniquePackages.push([intern(name), intern(dirs[0] as string)]);
  }

  // 依赖边：按目录（不是名字）做键，重名副本也各有自己的解析结果。
  const dependencyEdges: [number, [number, number][]][] = [];
  let dependencies = 0;
  let missing = 0;
  for (const record of records) {
    const edges: [number, number][] = [];
    for (const name of [...record.dependencies].sort()) {
      const target = resolveDependency(root, record.dir, name, dirByRel);
      if (target === undefined) missing += 1;
      else dependencies += 1;
      edges.push([intern(name), target === undefined ? -1 : intern(target)]);
    }
    if (edges.length > 0) dependencyEdges.push([intern(record.dir), edges]);
  }

  // `node_modules` 根：从每个包目录推出它上方的 node_modules（含根 node_modules）。
  const roots = new Set<string>();
  for (const dir of packageDirs) {
    roots.add("node_modules");
    let current = dir;
    for (;;) {
      const index = current.lastIndexOf("/node_modules/");
      if (index < 0) break;
      roots.add(current.slice(0, index) + "/node_modules");
      current = current.slice(0, index);
      if (current === "") break;
    }
    // 嵌套副本：`node_modules/a/node_modules/b` 的根是 `node_modules/a/node_modules`。
    const parts = dir.split("/");
    for (let index = 0; index < parts.length; index += 1) {
      if (parts[index] === "node_modules" && index + 1 < parts.length) {
        roots.add(parts.slice(0, index + 1).join("/"));
      }
    }
  }
  // 只保留真实存在的目录（`walkPackages` 只看目录，理论上都在；防御性再查一次）。
  const rootList = [...roots].filter((dir) => existsSync(join(root, dir))).sort();

  return {
    root: toPosix(mountPath),
    str,
    pk: uniquePackages,
    roots: rootList.map((dir) => intern(dir)),
    deps: dependencyEdges,
    stats: { packages: uniquePackages.length, ambiguous, dependencies, missing },
  };
}

/** 统计（写进构建日志；也用来在报告里说明清单覆盖）。 */
export function moduleGraphStats(graph: SerializedModuleGraph): ModuleGraphStats {
  return {
    packages: graph.stats.packages,
    ambiguous: graph.stats.ambiguous,
    roots: graph.roots.length,
    dependencies: graph.stats.dependencies,
    missing: graph.stats.missing,
    bytes: Buffer.byteLength(JSON.stringify(graph)),
  };
}
