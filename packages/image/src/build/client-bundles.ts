/**
 * 把 DSHWeb client 插件（status / preview / files）的 TS/TSX 源码打成 **单文件经典脚本**。
 *
 * 为什么需要单独一层构建：
 *   - DSH 的浏览器侧只认 `lib/client.js` 的经典脚本：文件首部 128 KiB 内必须有
 *     `window.__ModuleLoader__.load(`，`id` 用单引号等于包名（`module-index.ts` 与
 *     `enablement.test.mjs` 都按这个判定）；
 *   - 运行时只允许 `require('react')`。所以产物用 CJS 输出 + 自己包一层
 *     `factory(require)`，React 留在 external 里原样 `require("react")`；
 *   - JSX 用 classic runtime（`React.createElement`），不引入 `react/jsx-runtime`，
 *     这样 `test/client-mock.test.mjs` 的假 require 不需要再加一个模块。
 *
 * rolldown 已经是 `packages/image` 的直接依赖（镜像打包本身也用它），不需要第二套 bundler。
 *
 * 产物确定性：`cwd` 固定为仓库根、入口用相对路径，产物注释里不会出现本机绝对路径；
 * `--check` 只比较去掉行尾差异的正文，用来兜住"改了源码没重建"。
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { build } from "rolldown";
import { REPO } from "../paths.ts";

interface ClientBundle {
  /** 包目录（相对仓库根）。 */
  readonly pkg: string;
  /** 浏览器侧注册 id（等于 npm 包名）。 */
  readonly id: string;
  /** 入口（相对包目录）。 */
  readonly entry: string;
  /** 产物（相对包目录）。 */
  readonly outfile: string;
}

export const CLIENT_BUNDLES: readonly ClientBundle[] = [
  {
    pkg: "packages/plugin-status",
    id: "@dshweb/status",
    entry: "src/client/index.tsx",
    outfile: "lib/client.js",
  },
  {
    pkg: "packages/plugin-preview",
    id: "@dshweb/preview",
    entry: "src/client/index.tsx",
    outfile: "lib/client.js",
  },
  {
    pkg: "packages/plugin-files",
    id: "@dshweb/files",
    entry: "src/client/index.tsx",
    outfile: "lib/client.js",
  },
];

export interface BuildClientOptions {
  /** 只构建到内存并与磁盘比对，不写文件。 */
  readonly check?: boolean;
  readonly log?: (message: string) => void;
}

export interface BuildClientResult {
  readonly rebuilt: string[];
  readonly stale: string[];
}

const normalizeNewlines = (text: string): string => text.replace(/\r\n/gu, "\n");

/** `lib/client.js` 的首行必须是 DSH 的经典脚本签名；`id` 用单引号。 */
function wrapClientBundle(id: string, code: string): string {
  const body = code.endsWith("\n") ? code : `${code}\n`;
  return (
    "window.__ModuleLoader__.load({\n" +
    `  id: '${id}',\n` +
    "  factory: function (require) {\n" +
    "    'use strict';\n" +
    "    var module = { exports: {} };\n" +
    "    var exports = module.exports;\n" +
    body +
    "    return module.exports;\n" +
    "  },\n" +
    "});\n"
  );
}

export async function buildClientBundles(
  options: BuildClientOptions = {},
): Promise<BuildClientResult> {
  const log = options.log ?? (() => {});
  const rebuilt: string[] = [];
  const stale: string[] = [];

  for (const bundle of CLIENT_BUNDLES) {
    const pkgDir = join(REPO, bundle.pkg);
    const entry = join(pkgDir, bundle.entry);
    if (!existsSync(entry)) {
      // 插件还没有 src/（没写浏览器半边）：跳过，不阻断镜像构建。
      continue;
    }
    const result = await build({
      cwd: REPO,
      input: { client: join(bundle.pkg, bundle.entry) },
      platform: "browser",
      external: ["react"],
      resolve: {
        alias: {
          "@dshweb/plugin-kit": join(REPO, "packages", "plugin-kit", "src", "index.tsx"),
        },
      },
      moduleTypes: { ".css": "text" },
      transform: {
        jsx: {
          runtime: "classic",
          pragma: "React.createElement",
          pragmaFrag: "React.Fragment",
        },
      },
      treeshake: true,
      logLevel: "warn",
      write: false,
      output: { format: "cjs", exports: "named" },
    });

    const chunk = result.output.find((item) => item.type === "chunk");
    if (chunk === undefined) throw new Error(`${bundle.pkg}: rolldown produced no chunk`);
    const code = wrapClientBundle(bundle.id, chunk.code);

    // 硬约束自检：签名/单引号 id/无 ESM/只 require('react')。
    const requires = [...code.matchAll(/require\("([^"]+)"\)/gu)].map((match) => match[1]);
    const unexpected = requires.filter((specifier) => specifier !== "react");
    if (!code.startsWith("window.__ModuleLoader__.load(")) {
      throw new Error(`${bundle.pkg}: the first line is not __ModuleLoader__.load(`);
    }
    if (!code.includes(`id: '${bundle.id}'`)) {
      throw new Error(`${bundle.pkg}: the output id is not the single-quoted package name`);
    }
    if (unexpected.length > 0) {
      throw new Error(
        `${bundle.pkg}: the output requires non-baseline modules: ${unexpected.join(", ")}`,
      );
    }
    if (/^\s*(?:import|export)\s/mu.test(code)) {
      throw new Error(`${bundle.pkg}: the output contains ESM statements`);
    }

    const outfile = join(pkgDir, bundle.outfile);
    if (options.check === true) {
      const current = existsSync(outfile) ? await readFile(outfile, "utf8") : "";
      if (normalizeNewlines(current) !== normalizeNewlines(code))
        stale.push(`${bundle.pkg}/${bundle.outfile}`);
      continue;
    }
    await mkdir(dirname(outfile), { recursive: true });
    await writeFile(outfile, code);
    rebuilt.push(`${bundle.pkg}/${bundle.outfile}`);
    log(`  client bundle: ${bundle.pkg}/${bundle.outfile} (${String(code.length)} B)`);
  }

  return { rebuilt, stale };
}

if (process.argv[1] !== undefined && process.argv[1].endsWith("client-bundles.ts")) {
  const check = process.argv.includes("--check");
  const { rebuilt, stale } = await buildClientBundles({
    check,
    log: (message) => {
      console.log(message);
    },
  });
  if (check) {
    if (stale.length > 0) {
      console.error(`client bundles are stale (run pnpm client:build first): ${stale.join(", ")}`);
      process.exitCode = 1;
    } else {
      console.log("client bundles match the sources");
    }
  } else {
    console.log(
      rebuilt.length > 0 ? `rebuilt: ${rebuilt.join(", ")}` : "no client bundle to build",
    );
  }
}
