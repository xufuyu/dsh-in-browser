/**
 * **保留集合**：这次构建到底要为哪些包负责。
 *
 * 只信 `--dump-config` 不够：它回答"web profile 现在启用了哪些包"，而镜像是**一份安装** ——
 * 插件管理器会**无条件**列出 `@deepseek-ai/dsh-official-bundles` 里的 bundle 并逐个
 * `resolveBundleDir`（没有 try），一个包缺失就让整页插件显示"加载失败"。所以集合是三个来源
 * 的并集，全部**算出来**、没有手写清单：
 *
 *   1. profile dump 点名的包（真正会被 import 的插件）；
 *   2. 树里每个声明了 `dsh.bundle` 的包，**以及它 patch 文件里 `name:` 引用的包**；
 *   3. `ALWAYS_KEEP`：运行时按名字或路径加载、静态图看不见的（CLI、前端产物…）。
 *
 * 剩下的包（测试工具、已废弃实现、别的平台入口）没有消费方，不进镜像。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EXCLUDED_PACKAGES } from "./exclusions.ts";
import { ALWAYS_KEEP, keepSetFor, tryReadProfileSet, packageOf } from "./profile-set.ts";

export interface KeepOptions {
  /** 输入树的 `node_modules`。 */
  nodeModules: string;
  /** `dsh web --dump-config` 的输出；缺省按"只有 bundle 引用"处理。 */
  profileDump?: string;
  log?: (message: string) => void;
}

export interface KeepSet {
  /** 必须出现在镜像里的包名（`@scope/name`）。 */
  packages: Set<string>;
  /** 声明了 `dsh.bundle` 的包（插件管理器会列出来的那些）。 */
  bundles: string[];
  /** 来源统计，写进构建清单。 */
  sources: { profile: number; bundles: number; always: number };
}

interface Manifest {
  name?: string;
  dsh?: { bundle?: { patch?: string | string[] } };
}

function readManifest(dir: string): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
  } catch {
    return undefined;
  }
}

/**
 * 从 bundle 的 patch 文件里抠出它引用的包。
 *
 * 只认两种写法，都是 DSH 自己的格式：
 *   - `name: '@deepseek-ai/xxx'`（插件行；可能是子路径，按包名归并）
 *   - `# == @deepseek-ai/xxx`（bundle 继承/组合的头注释）
 *
 * `!!js` 表达式里算出来的名字看不见 —— 那类包由 profile dump 兜底（启用后才会算出来）。
 */
function patchReferences(packageDir: string, manifest: Manifest, out: Set<string>): void {
  const patch = manifest.dsh?.bundle?.patch;
  const files = typeof patch === "string" ? [patch] : Array.isArray(patch) ? patch : [];
  for (const file of files) {
    const full = join(packageDir, file);
    if (!existsSync(full)) continue;
    let text: string;
    try {
      text = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    for (const m of text.matchAll(/(?:^|\s)name:\s*['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      if (spec === undefined || spec.startsWith(".") || spec.startsWith("/")) continue;
      out.add(packageOf(spec));
    }
    for (const m of text.matchAll(/^# == (@[^,\n]+|[\w.-]+)/gm)) {
      const name = m[1]?.trim();
      if (name !== undefined && name !== "") out.add(name);
    }
  }
}

/**
 * **安装自洽性检查**：镜像里每个 bundle 的 patch 点名的包，在产物树里解析得到吗？
 *
 * 检查对象是**产物树**（`dist/image/node_modules`），同时验证装配是否漏文件。缺失**不判
 * 失败**：有的 bundle 行只对特定平台存在（如 macos），官方安装也一样缺；但要在日志和清单里
 * 看得见。
 */
export function verifyInstallation(nodeModules: string): string[] {
  const scope = join(nodeModules, "@deepseek-ai");
  const missing = new Set<string>();
  let dirs: string[] = [];
  try {
    dirs = readdirSync(scope, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [`no @deepseek-ai directory: ${scope}`];
  }

  /** 按 Node 的 node_modules 向上查找规则找一个包目录。 */
  const resolvePackage = (fromDir: string, name: string): string | undefined => {
    let dir = fromDir;
    for (;;) {
      const candidate = join(dir, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) return candidate;
      if (dir.endsWith("node_modules") && existsSync(join(dir, name, "package.json")))
        return join(dir, name);
      const parent = join(dir, "..");
      if (parent === dir) return undefined;
      dir = parent;
    }
  };

  for (const name of dirs) {
    const dir = join(scope, name);
    const manifest = readManifest(dir);
    if (manifest?.dsh?.bundle === undefined) continue;
    const referenced = new Set<string>();
    patchReferences(dir, manifest, referenced);
    for (const spec of referenced) {
      // 被构建期排除的包不再要求解析：它的 row 会被 disable/preset 删除。
      if (EXCLUDED_PACKAGES.has(packageOf(spec))) continue;
      if (spec.startsWith("@deepseek-ai/") && !existsSync(join(nodeModules, spec))) {
        missing.add(`${spec} (referenced by ${manifest.name ?? name})`);
        continue;
      }
      if (resolvePackage(scope, spec) === undefined)
        missing.add(`${spec} (referenced by ${manifest.name ?? name})`);
    }
  }
  return [...missing].sort();
}

/**
 * 算出保留集合（包名集合与来源统计）。
 */
export function computeKeepSet(options: KeepOptions): KeepSet {
  const log = options.log ?? (() => {});
  const scope = join(options.nodeModules, "@deepseek-ai");
  const packages = new Set<string>();
  const bundles: string[] = [];

  let dirs: string[] = [];
  try {
    dirs = readdirSync(scope, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    throw new Error(`no DSH tree: ${scope} (run pnpm image:tree first)`);
  }

  // 2) 所有 bundle 包 + 它们 patch 里引用的包。**先算这个**，因为它是"安装自洽"的下界。
  for (const name of dirs) {
    const dir = join(scope, name);
    const manifest = readManifest(dir);
    if (manifest?.dsh?.bundle === undefined) continue;
    const full = `@deepseek-ai/${name}`;
    bundles.push(full);
    // 被排除的 bundle 不再贡献它的 patch 引用
    if (EXCLUDED_PACKAGES.has(full)) continue;
    packages.add(full);
    patchReferences(dir, manifest, packages);
  }
  const fromBundles = packages.size;

  // 1) profile dump：真正被 import 的插件 + profile bundle 本身。
  const dump = options.profileDump === undefined ? null : tryReadProfileSet(options.profileDump);
  if (dump === null) {
    log("  warning: cannot read the profile dump; this run scopes by bundle references only");
  } else {
    const profile = keepSetFor(dump);
    for (const name of profile) packages.add(name);
    log(`profile names ${dump.packages.size} packages + ${dump.bundles.size} bundles`);
  }
  const fromProfile = packages.size - fromBundles;

  // 3) 运行时按名字/路径加载、静态图看不见的。
  for (const name of ALWAYS_KEEP) packages.add(name);

  // 只保留树里真的存在的（dump 可能提到没装的包）。
  const present = new Set(dirs.map((name) => `@deepseek-ai/${name}`));
  const missing: string[] = [];
  for (const name of [...packages]) {
    if (name.startsWith("@deepseek-ai/") && !present.has(name)) {
      missing.push(name);
      packages.delete(name);
    }
  }
  if (missing.length > 0) {
    log(
      `  warning: ${missing.length} packages in the keep set are not in the tree (skipped): ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? "..." : ""}`,
    );
  }

  // 构建期排除：先把包从镜像集合里拿掉，避免“插件页没了、包还 ship”。
  // 这些包的 runtime row 已由 office.patch.yml / preset 删除处理。
  const excluded = [...packages].filter((name) => EXCLUDED_PACKAGES.has(name));
  for (const name of excluded) packages.delete(name);
  const shippedBundles = bundles.filter((name) => !EXCLUDED_PACKAGES.has(name));
  if (excluded.length > 0) {
    log(`  excluded packages: ${excluded.length} (${[...new Set(excluded)].sort().join(", ")})`);
  }

  log(
    `keep set: ${packages.size} packages (bundle refs ${fromBundles}, profile adds ${fromProfile}, bundle packages ${shippedBundles.length})`,
  );
  return {
    packages,
    bundles: shippedBundles,
    sources: { profile: fromProfile, bundles: fromBundles, always: ALWAYS_KEEP.length },
  };
}
