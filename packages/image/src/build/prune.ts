/**
 * 剪枝：**拷进镜像时**决定哪些文件不抄；装配时直接跳过，不在产物树上删。
 *
 * 这是体积最大的一笔（比打包大六倍）：源码映射、TypeScript 声明、文档目录、Windows 原生
 * 库，运行时一个都不读。判据：
 *
 *   .map / .ts / .dll…   运行时不读
 *   .md                  **运行时数据**：README/SKILL/guide 都留着；包根 docs/ 见下一行
 *   src/                 默认删，但"把 src/ 当发布产物"的包（koffi / protobufjs / restructure）
 *                        要留 —— 判据是包内 js 有没有引用 `./src/`
 *   包根下的 doc/docs    **不能一刀切**：插件详情页读 `locale/<lang>.json` 的 `meta.detail`
 *                        （如 `docs/DETAIL.zh.md`，图片在同一目录）。只有确实声明了 detail 的
 *                        包才留这个目录；其余包的文档目录整目录删。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";

export interface PruneOptions {
  /**
   * 保留 `src/`。
   *
   * 默认 **false**：333 个 DSH 包在 `exports` 里写着 `"./src/*": "./src/*.ts"`，
   * 那是给开发期（source map、HMR、调试器）用的，运行时一个 `.ts` 都不会加载。
   */
  keepSrc?: boolean;
}

export interface PruneStats {
  files: number;
  bytes: number;
  /** 按类别记账，便于解释"省在哪"。 */
  byCategory: Record<string, { files: number; bytes: number }>;
}

/** 绝对不删的文件名。 */
const KEEP_NAMES = new Set([
  "package.json",
  "cordis.patch.yml",
  "pnpm-workspace.yaml",
  "LICENSE",
  "license",
]);

/** 按扩展名判定：这些是运行时不读的产物。 */
const DROP_EXT = new Set([
  ".map",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  // Windows 原生
  ".dll",
  ".pdb",
  ".exe",
  ".lib",
  ".obj",
  ".exp",
  // 打包替身留下的原件（`index.js.orig`）
  ".orig",
  // 注意：`.md` **不删**（插件市场/SKILL 在运行时读）。
]);

/** 目录名命中就整目录删 —— **但只认包根下的一级目录**。`docs`/`doc` 另见 `declaresDetail`。 */
const DROP_DIRS = new Set([
  "docs",
  "doc",
  ".github",
  "coverage",
  "test",
  "tests",
  "__tests__",
  "benchmarks",
  "benchmark",
]);

/**
 * 包根 `docs/` 是不是运行时数据。
 *
 * DSH 的插件详情页读 `locale/<language>.json` 里的 `meta.detail`（相对包根的 Markdown
 * 路径），并把文档里的图片从同一目录取。一个被点名却没打进镜像的文件不是"降级到
 * README"，而是详情页直接报 `named by meta.detail, does not exist`。
 *
 * 判据只看 `locale/*.json`：这是 DSH 的公开契约（`dsh-plugin-detail` 的
 * `readPackageDocument`）；`package.json` 里没有同类字段。
 */
function declaresDetail(pkgRoot: string): boolean {
  const localeDir = join(pkgRoot, "locale");
  let names;
  try {
    names = readdirSync(localeDir);
  } catch {
    return false;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const meta = (
        JSON.parse(readFileSync(join(localeDir, name), "utf8")) as { meta?: { detail?: unknown } }
      ).meta;
      if (typeof meta?.detail === "string" && meta.detail.trim() !== "") return true;
    } catch {
      // 坏 locale 文件不影响剪枝：详情页自己会报 invalid。
    }
  }
  return false;
}

const CATEGORY: Record<string, string> = {
  ".map": "sourcemap",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".dll": "windows-native",
  ".pdb": "windows-native",
  ".exe": "windows-native",
  ".lib": "windows-native",
  ".obj": "windows-native",
  ".exp": "windows-native",
  ".orig": "shim-orig",
};

/**
 * 这个包的 `src/` 是不是**运行时**代码。
 *
 * 绝大多数包的 `src/` 是开发期产物（`.ts` 源码）。但有三个包把 `src/` 当发布产物的一部分，
 * 入口直接 re-export 它：
 *
 *   koffi/index.js        export … from "./src/koffi/index.js"
 *   protobufjs/index.js   module.exports = require("./src/index")
 *   restructure/index.js  require("./src/EncodeStream.js")
 *
 * 这几处都是运行时会走的路径（`koffi` 还是原生绑定那一层）。判据：包内 js 有没有引用 `./src/`。
 */
function srcIsRuntime(pkgRoot: string): boolean {
  const scan = (dir: string, depth: number): boolean => {
    if (depth > 6) return false;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "src" || entry.name === "node_modules") continue;
        if (scan(full, depth + 1)) return true;
        continue;
      }
      if (!entry.isFile() || !/\.(js|mjs|cjs)$/.test(entry.name)) continue;
      try {
        if (readFileSync(full, "utf8").includes("./src/")) return true;
      } catch {}
    }
    return false;
  };
  return scan(pkgRoot, 0);
}

/**
 * 第三方原生包里跟目标平台无关的预编译目录。
 *
 * - `node-pty/prebuilds/{win32,darwin,linux-x64}*`：guest 是 linux-arm64 musl，别的都不加载；
 * - `node-addon-system-linux-arm64/bin/glibc`：musl 在 `bin/musl`。
 *
 * `koffi` 的 `index.js` 静态引用 `linux_arm64/koffi.node`，删掉会让差分审计报"新坏引用"；
 * 它体积很小，保留两个 libc 变体，避免为了省几百 KB 引入条件分支补丁。
 *
 * 只对**已知包**按路径判，避免误删运行时目录（例如某个包的 `docs/` 或 `bin/` 里也有同名片段）。
 */
function foreignNativeDir(pkgRoot: string, dir: string): string | null {
  const rel = relative(pkgRoot, dir);
  if (rel === "" || rel.startsWith("..")) return null;
  const parts = rel.split(sep);
  const packageName = basename(pkgRoot);

  if (parts[0] === "prebuilds" && parts.length === 2 && !/^linux-arm64(?:-musl)?$/u.test(parts[1]))
    return "foreign-platform";
  if (packageName === "node-addon-system-linux-arm64" && parts[0] === "bin" && parts[1] === "glibc")
    return "glibc-native";
  return null;
}

export interface PruneFilter {
  /**
   * 这个文件要不要跳过（返回类别名 = 跳过；null = 保留）。
   */
  skipFile(file: string, pkgRoot: string): string | null;
  /**
   * 这个目录要不要整目录跳过。
   */
  skipDir(dir: string, pkgRoot: string): string | null;
}

/**
 * 造一个剪枝判定器（每个包的 `src/` 判据会缓存）。
 */
export function createPruneFilter(options: PruneOptions = {}): PruneFilter {
  const keepSrc = options.keepSrc === true;
  const srcRuntime = new Map<string, boolean>();
  const detailDocs = new Map<string, boolean>();

  return {
    skipFile(file: string): string | null {
      const base = basename(file);
      if (KEEP_NAMES.has(base)) return null;
      const ext = extname(base).toLowerCase();
      if (!DROP_EXT.has(ext)) return null;
      return CATEGORY[ext] ?? "other";
    },

    skipDir(dir: string, pkgRoot: string): string | null {
      const foreign = foreignNativeDir(pkgRoot, dir);
      if (foreign !== null) return foreign;
      // 只认**包根一级**：`yaml/dist/doc/` 是 yaml 的运行时目录，不能按名字删。
      if (dirname(dir) !== pkgRoot) return null;
      const name = basename(dir);
      if (DROP_DIRS.has(name)) {
        // `docs`/`doc` 只有在被 `locale meta.detail` 点名时才是运行时数据；其余（以及
        // test/coverage/.github 等）保持整目录剪掉。
        if (name === "docs" || name === "doc") {
          if (!detailDocs.has(pkgRoot)) detailDocs.set(pkgRoot, declaresDetail(pkgRoot));
          if (detailDocs.get(pkgRoot) === true) return null;
        }
        return "docs-dir";
      }
      if (name !== "src" || keepSrc) return null;
      if (!srcRuntime.has(pkgRoot)) srcRuntime.set(pkgRoot, srcIsRuntime(pkgRoot));
      return srcRuntime.get(pkgRoot) === true ? null : "sources";
    },
  };
}

/** 目录的文件数与字节数（跳过前记账用）。 */
export function dirStats(dir: string): PruneStats {
  const stats: PruneStats = { files: 0, bytes: 0, byCategory: {} };
  const walk = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        stats.files++;
        try {
          stats.bytes += statSync(full).size;
        } catch {}
      }
    }
  };
  walk(dir);
  return stats;
}

/** 把一次跳过累计进统计。 */
export function addSkip(
  stats: PruneStats,
  category: string,
  entry: { files: number; bytes: number },
): void {
  stats.files += entry.files;
  stats.bytes += entry.bytes;
  const bucket = (stats.byCategory[category] ??= { files: 0, bytes: 0 });
  bucket.files += entry.files;
  bucket.bytes += entry.bytes;
}
