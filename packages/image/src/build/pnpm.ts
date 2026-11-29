/**
 * 把 pnpm 10 装进 **guest 发行版 rootfs**（`alpine.erofs`），不是 DSH 树容器。
 *
 * 布局按 npm 全局安装的 Linux 约定：
 *   /usr/local/lib/node_modules/pnpm       真正的包（pnpm.js 是稳定入口）
 *   /usr/local/bin/pnpm -> ../lib/node_modules/pnpm/pnpm.js
 *   /usr/local/bin/pnpx -> ../lib/node_modules/pnpm/pnpx.js
 *
 * `npm`/`npx` 不在这里：它们是**真 npm**（见 `npm.ts`）。pnpm 10 的 `view`/`search`/`whoami`
 * 是 pass-through，会 spawn 真 npm。
 *
 * 放 `/usr/local/lib/node_modules` 是因为那是 npm 全局包目录，`npm root -g` 与工具扫描
 * 全局包时语义一致；pnpm 包内部是相对 require，位置无关。不额外挂 `/opt/pnpm` 别名。
 *
 * 放 rootfs 而不是 `/opt/dsh`：pnpm 是系统级命令，跟着发行版走，DSH 树容器只装 DSH 自己
 * 的 npm 树。注入点在 `distro/alpine/rootfs` 之后（见 build-alpine.sh），不依赖 `/opt/dsh`
 * 的 9p 挂载。
 *
 * 由 `packages/image/distro/build-alpine.sh` 在 Linux 构建机上调用（需要 Node 24）；
 * Windows 上没有 symlink 权限时只生成文件、跳过 symlink（仅测试用）。
 */
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** 只支持 10.x：pnpm 11 需要 node:sqlite，本运行时没有。 */
const SUPPORTED_MAJOR = "10.";
export const PNPM_ROOTFS_PACKAGE = "usr/local/lib/node_modules/pnpm";

/** 复制进 rootfs 的包内路径（不带 dist/node_modules：guest 没有编译工具链）。 */
const PACKAGE_PATHS = [
  "bin",
  "dist/pnpm.cjs",
  "dist/worker.js",
  "dist/pnpmrc",
  "dist/templates",
  "package.json",
  "LICENSE",
] as const;

/** 解析已安装的 pnpm 包根（exports 只暴露 package.json，resolve("pnpm") 可能指向它）。 */
export function resolvePnpmPackageRoot(): string {
  const require = createRequire(import.meta.url);
  let resolved: string;
  try {
    resolved = require.resolve("pnpm");
  } catch (error) {
    throw new Error(
      `image: cannot find the pnpm package (run pnpm install in the repo root): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let root = dirname(resolved);
  if (!existsSync(join(root, "bin", "pnpm.cjs"))) root = dirname(root);
  if (!existsSync(join(root, "bin", "pnpm.cjs"))) {
    throw new Error(`image: unexpected pnpm package layout (${resolved}): missing bin/pnpm.cjs`);
  }
  return root;
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

function copyFile(source: string, target: string, mode: number): void {
  ensureDir(dirname(target));
  copyFileSync(source, target);
  chmodSync(target, mode);
}

/** 建软链；Windows 无权限时跳过（真正构建在 Linux 上）。 */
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

/** pnpm 的稳定入口（也是 /usr/local/bin/pnpm 的链接目标）。 */
const PNPM_ENTRY = `#!/usr/bin/env node
// DSHWeb 的 pnpm 稳定入口；真正 CLI 在 ./bin/pnpm.cjs（CJS）。
// 固定使用镜像里的 pnpm 10：项目的 packageManager 字段默认会让 pnpm 自我切换
// （下载另一个版本）；guest 里不一定有网，而且 pnpm 11 需要 node:sqlite。
process.env.npm_config_manage_package_manager_versions = "false";
require("./bin/pnpm.cjs");
`;

const PNPX_ENTRY = `#!/usr/bin/env node
// DSHWeb 的 pnpx 稳定入口。
process.env.npm_config_manage_package_manager_versions = "false";
require("./bin/pnpx.cjs");
`;

export interface PnpmRootfsResult {
  readonly version: string;
  readonly packageFiles: number;
  readonly skipped: readonly string[];
}

/**
 * 把 pnpm + 包装脚本/别名写进一个 rootfs 暂存目录（`build-alpine.sh` 的 stage 或测试临时目录）。
 */
export function stagePnpmRootfs(
  rootfsDir: string,
  log: (message: string) => void = () => {},
): PnpmRootfsResult {
  const packageRoot = resolvePnpmPackageRoot();
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
    version?: unknown;
  };
  const version = typeof manifest.version === "string" ? manifest.version : "unknown";
  if (!version.startsWith(SUPPORTED_MAJOR)) {
    throw new Error(
      `image: unsupported pnpm version ${version} (need ${SUPPORTED_MAJOR}x): pnpm 11 needs node:sqlite for its store index and this runtime does not provide it`,
    );
  }

  const installed = join(rootfsDir, PNPM_ROOTFS_PACKAGE);
  rmSync(installed, { recursive: true, force: true });
  rmSync(join(rootfsDir, "usr/local/bin/pnpm"), { force: true });
  rmSync(join(rootfsDir, "usr/local/bin/pnpx"), { force: true });
  rmSync(join(rootfsDir, "usr/local/share/doc/pnpm"), { recursive: true, force: true });

  let packageFiles = 0;
  for (const relative of PACKAGE_PATHS) {
    const source = join(packageRoot, relative);
    if (!existsSync(source)) continue;
    const target = join(installed, relative);
    if (statSync(source).isDirectory()) {
      cpSync(source, target, { recursive: true });
      packageFiles += countFiles(target);
    } else {
      copyFile(source, target, 0o644);
      packageFiles += 1;
    }
  }

  // 稳定入口（相对于包根）。
  writeFileSync(join(installed, "pnpm.js"), PNPM_ENTRY);
  chmodSync(join(installed, "pnpm.js"), 0o755);
  writeFileSync(join(installed, "pnpx.js"), PNPX_ENTRY);
  chmodSync(join(installed, "pnpx.js"), 0o755);

  const skipped: string[] = [];
  // npm 全局布局：/usr/local/bin/pnpm -> ../lib/node_modules/pnpm/pnpm.js
  link("../lib/node_modules/pnpm/pnpm.js", join(rootfsDir, "usr/local/bin/pnpm"), skipped);
  link("../lib/node_modules/pnpm/pnpx.js", join(rootfsDir, "usr/local/bin/pnpx"), skipped);

  // provenance（和 distro 的 bash/bwrap 一样随镜像审计）。
  const noticeDir = join(rootfsDir, "usr/local/share/doc/pnpm");
  ensureDir(noticeDir);
  writeFileSync(
    join(noticeDir, "NOTICE.md"),
    [
      "# pnpm（自建 Alpine 发行版内置）",
      "",
      `- 版本：${version}`,
      "- 许可：MIT（见 /usr/local/lib/node_modules/pnpm/LICENSE）",
      "- 上游：https://github.com/pnpm/pnpm",
      "- 布局：/usr/local/lib/node_modules/pnpm + /usr/local/bin/{pnpm,pnpx}（npm/npx 是真 npm，见 doc/npm）",
      "- 说明：未随镜像分发 pnpm 的 dist/node_modules（node-gyp 及其依赖）；guest 没有编译工具链，native build 本来不可用。",
      "- `pnpm view`/`search`/`whoami`… 是 pass-through：会 spawn 真 npm（/usr/local/bin/npm）。",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(noticeDir, "pnpm.json"),
    `${JSON.stringify(
      {
        version,
        root: "/usr/local/lib/node_modules/pnpm",
        entry: "/usr/local/lib/node_modules/pnpm/pnpm.js",
        bin: ["pnpm", "pnpx"],
      },
      null,
      2,
    )}\n`,
  );

  log(
    `  pnpm ${version} -> rootfs ${PNPM_ROOTFS_PACKAGE} (${packageFiles} package files) + /usr/local/bin/{pnpm,pnpx}`,
  );
  return { version, packageFiles, skipped };
}

function countFiles(path: string): number {
  let count = 0;
  for (const entry of readdirSync(path, { withFileTypes: true }) as Array<{
    name: string;
    isDirectory(): boolean;
  }>) {
    if (entry.isDirectory()) count += countFiles(join(path, entry.name));
    else count += 1;
  }
  return count;
}
