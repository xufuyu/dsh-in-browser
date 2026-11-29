#!/usr/bin/env node
/**
 * 为自建 Alpine 发行版准备 **node 工具链** 的 rootfs 暂存目录（由 build-alpine.sh 调用）：
 * pnpm 10（`../src/build/pnpm.ts`）+ 真 npm（`../src/build/npm.ts`，prune + terser minify）。
 *
 * 产物布局：
 *   usr/local/lib/node_modules/pnpm/**        pnpm 10（稳定入口 pnpm.js）
 *   usr/local/bin/{pnpm,pnpx} -> ../lib/node_modules/pnpm/{pnpm,pnpx}.js
 *   usr/local/lib/node_modules/npm/**         真 npm（剪掉 man/docs/node-gyp，JS 已 minify）
 *   usr/local/bin/{npm,npx} -> ../lib/node_modules/npm/bin/{npm,npx}-cli.js
 *   usr/local/share/doc/{pnpm,npm}/**         provenance
 *
 * 真 npm 不可省：pnpm 10 的 `view`/`search`/`whoami`… 是 pass-through（spawn 真 npm），
 * 缺了它这些命令会递归回 pnpm。
 *
 * 用法：node stage-node-tools.mjs <rootfs-stage-dir>
 */
import { mkdirSync, rmSync } from "node:fs";
import { stagePnpmRootfs } from "../src/build/pnpm.ts";
import { stageNpmRootfs } from "../src/build/npm.ts";

const target = process.argv[2];
if (target === undefined || target === "") {
  console.error("[stage-node-tools] usage: node stage-node-tools.mjs <rootfs-stage-dir>");
  process.exit(2);
}

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
stagePnpmRootfs(target, (message) => console.error(message));
await stageNpmRootfs(target, (message) => console.error(message));
