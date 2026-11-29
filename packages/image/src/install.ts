/**
 * 第 1 步：把 DSH 的运行时树装好（`packages/image/dsh/`）。
 *
 * `package.json` + `pnpm-workspace.yaml` 是仓库里的普通文件（版本变更走 diff），
 * `node_modules` 由 `pnpm install` 生成。两条硬约束：`supportedArchitectures` 与
 * `nodeLinker: hoisted` 都只从 `dsh/` 自己的 `pnpm-workspace.yaml` 读，**不要传
 * `--ignore-workspace`**（那会静默丢掉 `os: [linux]` / `cpu: [arm64]`，树里缺
 * `node-addon-system-linux-arm64`，guest 里一跑就 `Cannot find module`）。
 *
 * 版本写死在 `dsh/package.json`：`dsh/` 是独立 workspace 根，没有 catalog 定义，
 * `catalog:` 会报 `ERR_PNPM_CATALOG_ENTRY_NOT_FOUND`，所以由 {@link checkVersions}
 * 对照仓库根 catalog 做一致性校验，不一致就失败并指出两处该同步的位置。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DSH_TREE, REPO } from "./paths.ts";

export interface InstallOptions {
  /** 树的位置，默认 `packages/image/dsh`。 */
  treeDir?: string;
  /** 强制重装（`node_modules` 会被删掉重来）。 */
  force?: boolean;
  log?: (message: string) => void;
}

export interface InstallResult {
  dir: string;
  dshVersion: string;
  files: number;
  bytes: number;
  /** 这次真的跑了 `pnpm install`（否则是复用）。 */
  installed: boolean;
  /** arm64 原生包是否到位 —— 这是"这棵树能不能在 guest 里跑"的判据。 */
  arm64Native: boolean;
}

/** 从仓库根的 catalog 读 DSH 版本 —— 那是**唯一**的版本来源。 */
export function readCatalogVersion(repoRoot = REPO): string {
  const text = readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8");
  const m = /^\s*['"]@deepseek-ai\/dsh['"]:\s*(\S+)\s*$/m.exec(text);
  if (m?.[1] === undefined)
    throw new Error("cannot find '@deepseek-ai/dsh' in the pnpm-workspace.yaml catalog");
  return m[1];
}

interface TreeManifest {
  dependencies?: Record<string, string>;
}

/**
 * 校验 `dsh/package.json` 里的版本与仓库根 catalog 一致：不一致必须当场失败，否则镜像里
 * 的 DSH 版本会和依赖图悄悄分叉。
 */
export function checkVersions(treeDir = DSH_TREE): string {
  const catalog = readCatalogVersion();
  const manifestPath = join(treeDir, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as TreeManifest;
  const deps = manifest.dependencies ?? {};
  const wrong = ["@deepseek-ai/dsh", "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"].filter(
    (name) => deps[name] !== catalog,
  );
  if (wrong.length > 0) {
    throw new Error(
      `DSH tree version does not match the catalog (catalog=${catalog}):\n` +
        wrong.map((n) => `  ${n}: tree has ${deps[n] ?? "(missing)"}`).join("\n") +
        `\nboth places must be ${catalog}:\n` +
        `  - dependencies in packages/image/dsh/package.json\n` +
        `  - the catalog in pnpm-workspace.yaml`,
    );
  }
  return catalog;
}

/** 这棵树能不能在 guest 里跑的最低判据。 */
const ARM64_NATIVE = "@deepseek-ai/node-addon-system-linux-arm64/bin/musl/system.node";

function treeStats(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        files++;
        try {
          bytes += statSync(full).size;
        } catch {}
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

export function validateTree(dir: string): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const nm = join(dir, "node_modules");
  for (const p of [
    "@deepseek-ai/dsh/lib/bin.js",
    "@deepseek-ai/dsh-web-app/cordis.patch.yml",
    ARM64_NATIVE,
  ]) {
    if (!existsSync(join(nm, p))) problems.push(`missing ${p}`);
  }
  return { ok: problems.length === 0, problems };
}

/**
 * 确保 DSH 树就位：校验通过就复用，否则（或 `force`）重装。
 */
export function installTree(options: InstallOptions = {}): InstallResult {
  const log = options.log ?? (() => {});
  const dir = options.treeDir ?? DSH_TREE;
  const dshVersion = checkVersions(dir);

  // 复用的判据是**校验树本身**，不是读一个 marker 文件：
  // marker 会跟着 node_modules 一起被删/一起留下，反而制造"以为是新树"的错觉。
  if (!options.force) {
    const v = validateTree(dir);
    if (v.ok) {
      const st = treeStats(join(dir, "node_modules"));
      log(
        `reusing ${dir} (${dshVersion}): ${st.files} files / ${(st.bytes / 1048576).toFixed(1)} MB`,
      );
      return { dir, dshVersion, ...st, installed: false, arm64Native: true };
    }
    log(`incomplete tree (${v.problems.join("; ")}), reinstalling`);
  }

  // force 必须**真的把 node_modules 删掉**：pnpm 对已满足的依赖不会重装，"重新构建"
  // 就会跑在一棵已打包/已剪枝的残留树上，缺的包也不会补回来。
  if (options.force) rmSync(join(dir, "node_modules"), { recursive: true, force: true });

  log(`installing DSH ${dshVersion} -> ${dir}`);
  execFileSync("pnpm", ["install", "--ignore-scripts", "--reporter=append-only"], {
    cwd: dir,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  const st = treeStats(join(dir, "node_modules"));
  const v = validateTree(dir);
  log(`done: ${st.files} files / ${(st.bytes / 1048576).toFixed(1)} MB`);
  if (!v.ok) log(`incomplete tree: ${v.problems.join("; ")}`);
  return { dir, dshVersion, ...st, installed: true, arm64Native: v.ok };
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}`
) {
  const r = installTree({ log: (m) => console.log(m) });
  console.log(JSON.stringify(r, null, 2));
  if (!r.arm64Native) process.exitCode = 1;
}
