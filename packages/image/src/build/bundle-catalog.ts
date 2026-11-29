/**
 * 官方 bundle 目录裁剪：把镜像里**必然跑不起来**的官方可选/按需 bundle 从
 * 插件管理器可见的两份清单里划掉。
 *
 * 名字对不上直接让构建失败：上游改名后静默漏删，比构建红掉危险得多。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 要从官方目录里划掉的 bundle。
 *
 * `dsh-experimental-plugin-market-bundle` 保留：它当前仍可用，不在裁剪范围。
 * `dsh-experimental-terminal-bundle` / `dsh-experimental-tool-worktree` 已经在
 * `HIDDEN_BUNDLES` 里，不需要在这里重复。
 */
export const DROPPED_OFFICIAL_BUNDLES = [
  "@deepseek-ai/dsh-cua-bundle",
  "@deepseek-ai/dsh-experimental-voice-input-bundle",
  "@deepseek-ai/dsh-experimental-liveshare",
  "@deepseek-ai/dsh-experimental-forge-bundle",
  "@deepseek-ai/dsh-subagent-codex",
  "@deepseek-ai/dsh-subagent-claude-code",
] as const;

/** Host 侧 `@deepseek-ai/dsh-official-bundles/lib/index.js` 的五张表。 */
const HOST_TABLES =
  /(const (?:OPTIONAL_BUNDLES|ON_DEMAND_BUNDLES|EXTENSION_BUNDLES|MORE_BUNDLES|EXPERIMENTAL_BUNDLES)\s*=\s*(?:new Set\()?\[)([\s\S]*?)(\]\)?;)/g;

/** 表里的包名当前用双引号；形状变了就让构建失败，而不是静默不删。 */
const HOST_NAME = /"(@deepseek-ai\/[^"]+)"/g;

const DROPPED = new Set<string>(DROPPED_OFFICIAL_BUNDLES);

/**
 * 从 Host 的五张官方 bundle 表里删掉 {@link DROPPED_OFFICIAL_BUNDLES}。
 *
 * @param source `@deepseek-ai/dsh-official-bundles/lib/index.js` 的内容。
 * @returns 删完后的内容。
 * @throws 五张表一个都没匹配到，或某个名字在所有表里一次都没出现。
 */
export function trimOfficialBundleCatalog(source: string): string {
  let tables = 0;
  const seen = new Set<string>();
  const trimmed = source.replace(HOST_TABLES, (whole, head: string, body: string, tail: string) => {
    tables += 1;
    const names = [...body.matchAll(HOST_NAME)].map((match) => match[1] as string);
    const kept = names.filter((name) => {
      if (!DROPPED.has(name)) return true;
      seen.add(name);
      return false;
    });
    if (kept.length === names.length) return whole;
    return `${head}\n${kept.map((name) => `\t"${name}"`).join(",\n")}\n${tail}`;
  });
  if (tables === 0) {
    throw new Error(
      "[image] official-bundles: none of the five bundle tables matched; upstream layout changed",
    );
  }
  const missing = DROPPED_OFFICIAL_BUNDLES.filter((name) => !seen.has(name));
  if (missing.length > 0) {
    throw new Error(
      `[image] official-bundles: dropped bundle names not found in the catalog tables (upstream renamed?): ${missing.join(", ")}`,
    );
  }
  return trimmed;
}

/**
 * 把同一批名字追加到内联的 `HIDDEN_BUNDLES` 集合。
 *
 * 对 Host 和 client 都幂等：已经列过的名字不会重复追加。
 *
 * @param source 含 `HIDDEN_BUNDLES = new Set([...])` 的 JS。
 * @returns 追加后的内容。
 * @throws 找不到 `HIDDEN_BUNDLES` 字面量，或名字没有真正落进集合。
 */
export function hideBundles(source: string): string {
  const pattern = /(HIDDEN_BUNDLES\s*=\s*new Set\(\[)([\s\S]*?)(\]\))/;
  const match = pattern.exec(source);
  if (match === null) {
    throw new Error("[image] HIDDEN_BUNDLES literal not found; upstream client bundle changed");
  }
  const [, head, body, tail] = match as unknown as [string, string, string, string];
  const listed = new Set(
    [...body.matchAll(/[`"](@deepseek-ai\/[^`"]+)[`"]/gu)].map((entry) => entry[1] as string),
  );
  const added = DROPPED_OFFICIAL_BUNDLES.filter((name) => !listed.has(name));
  if (added.length === 0) return source;

  let trimmedBody = body.replace(/\s+$/u, "");
  if (trimmedBody !== "" && !trimmedBody.endsWith(",")) trimmedBody += ",";
  const quote = trimmedBody.includes("`") ? "`" : '"';
  const extended = `${trimmedBody}${added.map((name) => `${quote}${name}${quote}`).join(",")}`;
  const next = `${source.slice(0, match.index)}${head}${extended}${tail}${source.slice(match.index + match[0].length)}`;
  const missing = DROPPED_OFFICIAL_BUNDLES.filter((name) => !next.includes(name));
  if (missing.length > 0) {
    throw new Error(`[image] HIDDEN_BUNDLES did not accept these names: ${missing.join(", ")}`);
  }
  return next;
}

/**
 * `plan.ts` 的 transform 可能对同一份源文件跑多轮 build；缓存住结果，避免第二次
 * 在已经删过的表里找不到名字而误报。
 */
const rewrittenCatalogs = new Map<string, string>();

/** Host 目录文件的组合变换：先裁表，再补 HIDDEN_BUNDLES。 */
export function rewriteOfficialBundleCatalog(source: string): string {
  const cached = rewrittenCatalogs.get(source);
  if (cached !== undefined) return cached;
  const rewritten = hideBundles(trimOfficialBundleCatalog(source));
  if (rewrittenCatalogs.size >= 16) rewrittenCatalogs.clear();
  rewrittenCatalogs.set(source, rewritten);
  return rewritten;
}

/** 改写结果（构建日志用）。 */
export interface BundleCatalogRewrite {
  readonly dropped: readonly string[];
  readonly host: boolean;
  readonly client: boolean;
}

/**
 * 在装配后的镜像 `node_modules` 里改写两份清单。
 *
 * Host 侧文件必须存在：`plan.ts` 已把它标成 external，让它保持独立文件；如果这里
 * 找不到，说明 external 没有生效或装配漏了包，直接失败比悄悄留下入口好。
 *
 * @param nodeModules 镜像的 `node_modules`。
 * @returns 改写结果。
 */
export function rewriteBundleCatalogFiles(nodeModules: string): BundleCatalogRewrite {
  const host = join(nodeModules, "@deepseek-ai", "dsh-official-bundles", "lib", "index.js");
  const client = join(
    nodeModules,
    "@deepseek-ai",
    "dsh-client-ui-plugin-manager",
    "lib",
    "client.js",
  );

  const rewriteFile = (
    file: string,
    rewrite: (source: string) => string,
    label: string,
  ): boolean => {
    if (!existsSync(file)) {
      throw new Error(
        `[image] bundle catalog: ${label} is missing at ${file}; ` +
          "the official bundle tables cannot be trimmed (external/assemble changed?)",
      );
    }
    const before = readFileSync(file, "utf8");
    const after = rewrite(before);
    if (after === before) return false;
    const temp = `${file}.dsh-tmp`;
    writeFileSync(temp, after);
    renameSync(temp, file);
    return true;
  };

  const hostChanged = rewriteFile(host, rewriteOfficialBundleCatalog, "official-bundles host");
  const clientChanged = rewriteFile(client, hideBundles, "plugin-manager client");
  return {
    dropped: DROPPED_OFFICIAL_BUNDLES,
    host: hostChanged,
    client: clientChanged,
  };
}
