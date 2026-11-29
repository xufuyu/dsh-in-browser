/**
 * Vite 虚拟模块 `virtual:runtime-assets`：把 `worker:assets` 生成的 hash 路径嵌进
 * 页面、Worker 和 Service Worker 的构建产物。
 *
 * 清单不通过 HTTP 获取；这样页面与 Worker 的 fallback 使用同一组带内容 hash 的 URL，
 * public 里不再需要固定名副本，SW 也不需要为清单做 no-store 例外。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const VIRTUAL_ID = "virtual:runtime-assets";
const RESOLVED_ID = `\0${VIRTUAL_ID}`;

export function runtimeAssets(): Plugin {
  const manifestPath = fileURLToPath(new URL("../.generated/runtime-assets.json", import.meta.url));
  let source: string | undefined;

  return {
    name: "dshweb:runtime-assets",
    enforce: "pre",
    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : undefined;
    },
    load(id) {
      if (id !== RESOLVED_ID) return undefined;
      if (source === undefined) {
        let parsed: { buildId?: unknown; assets?: unknown };
        try {
          parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as typeof parsed;
        } catch (error) {
          throw new Error(
            `[runtime-assets] cannot read ${manifestPath}; run \`pnpm --filter @dshweb/app worker:assets\` first ` +
              `(${error instanceof Error ? error.message : String(error)})`,
          );
        }
        if (
          typeof parsed.buildId !== "string" ||
          typeof parsed.assets !== "object" ||
          parsed.assets === null
        ) {
          throw new Error(`[runtime-assets] invalid manifest at ${manifestPath}`);
        }
        source =
          `export const BUILD_ID = ${JSON.stringify(parsed.buildId)};\n` +
          `export const RUNTIME_ASSETS = ${JSON.stringify(parsed.assets)};\n` +
          "export default RUNTIME_ASSETS;\n";
      }
      return source;
    },
  };
}
