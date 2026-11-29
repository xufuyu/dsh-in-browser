/**
 * 把**真 npm** 装进 guest 发行版 rootfs（`alpine.erofs`）。
 *
 * pnpm 10 的 `view`/`info`/`show`/`search`/`whoami`/`publish`… 是 **pass-through**：
 * `lib/pnpm.js` 里走 `cross-spawn.sync("npm", argv)` 同步调 `npm`。rootfs 里必须有真 npm，
 * 否则这些命令会递归回 pnpm —— 每层一个 guest `node` 进程，直到 `GUEST_COMMAND_MAX_PROCS`
 * 报 EAGAIN；DSH 插件安装的第一步 `inspect` 正是 `pnpm view`。
 *
 * 装配时剪掉 `man/`、`docs/`、`node_modules/node-gyp/`（guest 没有 man 阅读器和编译工具
 * 链），再用 **terser** minify JS：构建机是 WSL，读的是 Windows 侧 `pnpm install` 的
 * node_modules，里面只有 `@esbuild/win32-x64`，纯 JS 的 terser 两边都能跑。
 *
 * 由 `packages/image/distro/build-alpine.sh` 在 Linux 构建机上调用（需要 Node 24）；
 * Windows 上没有 symlink 权限时只生成文件、跳过 symlink（仅测试用）。
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";

/** 只支持 10.x（Node 22/24 自带的版本；npm 12 的 engines 与本运行时没验证过）。 */
const SUPPORTED_MAJOR = "10.";
export const NPM_ROOTFS_PACKAGE = "usr/local/lib/node_modules/npm";

/** 会在 rootfs 里被删掉的目录（相对包根）。理由见文件头。 */
const PRUNED_DIRECTORIES = ["man", "docs", join("node_modules", "node-gyp")] as const;

/** 参与 minify 的扩展名；其它（json/模板/LICENSE）原样保留。 */
const MINIFY_EXTENSIONS = new Set([".js", ".cjs", ".mjs"]);
/** 小于这个字节数的文件不值得 minify（收益 < 解析开销，还可能因为包装变大）。 */
const MINIFY_MIN_BYTES = 512;
/** 同时进行的 minify 任务数（terser 是 CPU 密集的，别一次开满）。 */
const MINIFY_CONCURRENCY = 8;

/** terser 的最小类型面（用 createRequire 加载，避免为一个工具补 @types）。 */
interface TerserApi {
  minify(code: string, options: Record<string, unknown>): Promise<{ code?: string }>;
}

export interface NpmRootfsResult {
  readonly version: string;
  readonly files: number;
  readonly bytes: number;
  /** 被删掉的包内目录（相对包根）。 */
  readonly pruned: readonly string[];
  /** minify 统计：写回的文件数、前后字节数、解析失败（原样保留）的文件数。 */
  readonly minified: { files: number; before: number; after: number; skipped: number };
  /** 无法创建的东西（Windows 仅测试会遇到 symlink）。 */
  readonly skipped: readonly string[];
}

/** 解析已安装的 npm 包根（`npm/package.json`）。 */
export function resolveNpmPackageRoot(): string {
  const require = createRequire(import.meta.url);
  let manifestPath: string;
  try {
    manifestPath = require.resolve("npm/package.json");
  } catch (error) {
    throw new Error(
      `image: cannot find the npm package (run pnpm install in the repo root): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const root = dirname(manifestPath);
  if (!existsSync(join(root, "bin", "npm-cli.js"))) {
    throw new Error(
      `image: unexpected npm package layout (${manifestPath}): missing bin/npm-cli.js`,
    );
  }
  return root;
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

/** 建软链；Windows 无权限时跳过（真正的构建在 Linux 上）。 */
function link(target: string, path: string, skipped: string[]): void {
  ensureDir(dirname(path));
  try {
    rmSync(path, { force: true });
    symlinkSync(target, path);
  } catch (error) {
    if (process.platform === "win32") {
      skipped.push(`${path} (no symlink permission on Windows; the Linux build creates it)`);
      return;
    }
    throw error;
  }
}

/**
 * 复制整棵树（保留 mode；symlink 原样复制）。
 *
 * 不用 `cpSync`：它遇到没有权限的 symlink 会整棵树失败，而 Windows 测试只需要文件。
 * 这里遇到 symlink 失败就记进 `skipped`（和 `pnpm.ts` 的 `link()` 一致）。
 */
function copyTree(source: string, target: string, skipped: string[]): void {
  // 必须用 lstat：包里有 `.bin/*` 这类软链，statSync 会跟到目标（悬空链直接 ENOENT）。
  const stats = lstatSync(source);
  if (stats.isSymbolicLink()) {
    // Windows 上创建软链要提权：直接跳过，不要"试一次再失败"（每失败一次都很慢）。
    if (process.platform === "win32") {
      skipped.push(`${target} (symlink, no permission on Windows)`);
      return;
    }
    ensureDir(dirname(target));
    symlinkSync(readlinkSync(source), target);
    return;
  }
  if (stats.isDirectory()) {
    ensureDir(target);
    for (const entry of readdirSync(source))
      copyTree(join(source, entry), join(target, entry), skipped);
    return;
  }
  ensureDir(dirname(target));
  copyFileSync(source, target);
  chmodSync(target, stats.mode & 0o777);
}

/** 列出目录下所有文件的相对路径（不跟 symlink）。 */
function listFiles(root: string, dir = root, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(root, full, out);
    else if (entry.isFile()) out.push(relative(root, full));
  }
  return out;
}

/** 用 terser minify 一棵树里的 JS；返回写回的文件数与字节数。 */
async function minifyTree(
  installed: string,
  files: readonly string[],
  skipped: string[],
): Promise<{ files: number; before: number; after: number; skipped: number }> {
  const require = createRequire(import.meta.url);
  let terser: TerserApi;
  try {
    terser = require("terser") as TerserApi;
  } catch (error) {
    throw new Error(
      `image: cannot find terser (run pnpm install in the repo root): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const candidates = files.filter((file) => {
    const extension = file.slice(file.lastIndexOf("."));
    if (!MINIFY_EXTENSIONS.has(extension)) return false;
    return statSync(join(installed, file)).size >= MINIFY_MIN_BYTES;
  });
  let minified = 0;
  let before = 0;
  let after = 0;
  let failed = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= candidates.length) return;
      const file = candidates[index] as string;
      const path = join(installed, file);
      const code = readFileSync(path, "utf8");
      try {
        // `.mjs` 与 `type: module` 包里的 ESM 要按 module 解析（顶层 await/import 语法）。
        const isModule = file.endsWith(".mjs") || /[\\/]esm[\\/]/u.test(file);
        const result = await terser.minify(code, {
          module: isModule,
          compress: true,
          mangle: true,
          // 保留 shebang（npm 的 bin/*.js 靠它被执行）；注释/许可证头在 rootfs 里没有意义
          // —— SPDX 审计只针对 install_tree 里的东西，第三方 JS 走 cp -a。
          format: { comments: false, shebang: true },
        });
        const smaller = typeof result.code === "string" && result.code.length < code.length;
        if (smaller) {
          writeFileSync(path, result.code as string);
          minified += 1;
          before += code.length;
          after += (result.code as string).length;
        }
      } catch (error) {
        // 解析不了就原样保留（例如纯 ESM 的 dist/esm 子树）：不因为 minify 让包坏掉。
        failed += 1;
        skipped.push(
          `minify skipped ${file}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(MINIFY_CONCURRENCY, candidates.length) }, worker),
  );
  return { files: minified, before, after, skipped: failed };
}

/**
 * 把 npm 装配进一个 rootfs 暂存目录（`build-alpine.sh` 的 stage 或测试临时目录）。
 * `options.minify=false` 只给测试提速用。
 */
export async function stageNpmRootfs(
  rootfsDir: string,
  log: (message: string) => void = () => {},
  options: { readonly minify?: boolean } = {},
): Promise<NpmRootfsResult> {
  const packageRoot = resolveNpmPackageRoot();
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
    version?: unknown;
  };
  const version = typeof manifest.version === "string" ? manifest.version : "unknown";
  if (!version.startsWith(SUPPORTED_MAJOR)) {
    throw new Error(
      `image: unsupported npm version ${version} (need ${SUPPORTED_MAJOR}x): this is the version bundled with Node 22/24; npm 12 engines are not verified against this runtime`,
    );
  }

  const installed = join(rootfsDir, NPM_ROOTFS_PACKAGE);
  rmSync(installed, { recursive: true, force: true });
  rmSync(join(rootfsDir, "usr/local/bin/npm"), { force: true });
  rmSync(join(rootfsDir, "usr/local/bin/npx"), { force: true });

  const skipped: string[] = [];
  copyTree(packageRoot, installed, skipped);

  const pruned = PRUNED_DIRECTORIES.filter((relativePath) =>
    existsSync(join(installed, relativePath)),
  );
  for (const relativePath of pruned)
    rmSync(join(installed, relativePath), { recursive: true, force: true });

  const files = listFiles(installed);
  const minified =
    options.minify === false
      ? { files: 0, before: 0, after: 0, skipped: 0 }
      : await minifyTree(installed, files, skipped);

  // bin 入口必须可执行、且 shebang 不能被 minify 弄丢（`/usr/local/bin/npm` 是指向它的软链）。
  for (const entry of ["bin/npm-cli.js", "bin/npx-cli.js"]) {
    const path = join(installed, entry);
    if (!existsSync(path)) throw new Error(`image: npm package is missing ${entry}`);
    chmodSync(path, 0o755);
    if (!readFileSync(path, "utf8").startsWith("#!")) {
      throw new Error(`image: ${entry} lost its shebang (minify must not drop it)`);
    }
  }

  // npm 全局布局：/usr/local/bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js
  link("../lib/node_modules/npm/bin/npm-cli.js", join(rootfsDir, "usr/local/bin/npm"), skipped);
  link("../lib/node_modules/npm/bin/npx-cli.js", join(rootfsDir, "usr/local/bin/npx"), skipped);

  const finalFiles = listFiles(installed);
  const bytes = finalFiles.reduce((sum, file) => sum + statSync(join(installed, file)).size, 0);

  const noticeDir = join(rootfsDir, "usr/local/share/doc/npm");
  ensureDir(noticeDir);
  writeFileSync(
    join(noticeDir, "NOTICE.md"),
    [
      "# npm（自建 Alpine 发行版内置）",
      "",
      `- 版本：${version}`,
      "- 许可：Artistic-2.0（见 /usr/local/lib/node_modules/npm/LICENSE）",
      "- 上游：https://github.com/npm/cli",
      "- 布局：/usr/local/lib/node_modules/npm + /usr/local/bin/{npm,npx}",
      `- 剪枝：${pruned.length === 0 ? "（无）" : pruned.join("、")}（guest 里用不到：没有编译工具链、没有 man 阅读器）`,
      minified.files === 0
        ? "- minify：跳过（装配参数 minify=false）"
        : `- minify：terser，写回 ${minified.files} 个文件，${minified.before} → ${minified.after} 字节；` +
          `${minified.skipped} 个文件解析失败已原样保留`,
      "- 为什么要真 npm：pnpm 10 的 `view`/`search`/`whoami`… 是 pass-through，会 spawn 真 npm；",
      "  缺它这些命令会递归回 pnpm。",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(noticeDir, "npm.json"),
    `${JSON.stringify(
      {
        version,
        root: "/usr/local/lib/node_modules/npm",
        entry: "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
        bin: ["npm", "npx"],
        pruned: [...pruned],
        minified: { files: minified.files, before: minified.before, after: minified.after },
        files: finalFiles.length,
        bytes,
      },
      null,
      2,
    )}\n`,
  );

  log(
    `  npm ${version} -> rootfs ${NPM_ROOTFS_PACKAGE} (${finalFiles.length} files / ` +
      `${(bytes / 1048576).toFixed(2)} MiB; pruned ${pruned.join("/")}; minified ${minified.files} files ` +
      `${(minified.before / 1048576).toFixed(2)} -> ${(minified.after / 1048576).toFixed(2)} MiB)`,
  );
  return {
    version,
    files: finalFiles.length,
    bytes,
    pruned: [...pruned],
    minified: {
      files: minified.files,
      before: minified.before,
      after: minified.after,
      skipped: minified.skipped,
    },
    skipped,
  };
}
