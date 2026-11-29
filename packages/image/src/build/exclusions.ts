/**
 * 构建期移除的包：既不在插件目录里出现，也不进镜像。
 *
 * 两类：
 *  - `DROPPED_OFFICIAL_BUNDLES`：插件页已经通过 `bundle-catalog.ts` 划掉；这里再把
 *    包本身从 keep 集合里去掉，避免“卡片没了但包还在”。
 *  - Office：`tool-office` / `office-kit` / `skill-office`。
 *    `office-kit` 和 `skill-office` 的 row 由 `dshweb/office.patch.yml` 在运行时
 *    disable；`tool-office` 在两个 preset 里同 id，patch 无法逐个命中，所以由
 *    `office.ts` 在镜像装配后删掉 preset 行。

 */
import { DROPPED_OFFICIAL_BUNDLES } from "./bundle-catalog.ts";

/** Office 的三个直接入口包。 */
export const EXCLUDED_OFFICE_PACKAGES = [
  "@deepseek-ai/dsh-tool-office",
  "@deepseek-ai/dsh-office-kit",
  "@deepseek-ai/dsh-skill-office",
] as const;

/**
 * 浏览器 Node 里**永远加载不了**的 aarch64 N-API 原生包。
 *
 * sharp 的 JS 在 native require 失败后会回退 `@img/sharp-wasm32`；wasm 替身由
 * `WASM_TWINS` 显式保留。原生 libvips 是 `dsh-tree.bin` 里最大的一块（约 8 MB gz），
 * 而它在浏览器里只会抛 MODULE_NOT_FOUND。
 */
export const EXCLUDED_NATIVE_PACKAGES = [
  "@img/sharp-linuxmusl-arm64",
  "@img/sharp-libvips-linuxmusl-arm64",
] as const;

/** 所有构建期排除的包名。 */
export const EXCLUDED_PACKAGES: ReadonlySet<string> = new Set<string>([
  ...DROPPED_OFFICIAL_BUNDLES,
  ...EXCLUDED_OFFICE_PACKAGES,
  ...EXCLUDED_NATIVE_PACKAGES,
]);
