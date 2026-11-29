/** `preview-static.mjs` 的类型声明（插件是普通 JS，用 `.d.mts` 给 Bundler 解析补类型）。 */
import type { Plugin } from "vite";

export declare function previewStaticAssets(): Plugin;
