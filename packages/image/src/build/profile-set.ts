/**
 * 把 `dsh --dump-config` 的输出变成"web profile 到底要哪些包"。
 *
 * 为什么要问 DSH 自己：树里有 335 个 `@deepseek-ai/*`，但 web 形态只会拉起其中一部分。
 * 静态猜（读 profile yml、看依赖图）都会多留 —— 而 `--dump-config` 是**运行时真实组合**
 * 的结果，profile 继承、`cordis.patch.yml` 覆盖、条件禁用全都算进去了。
 *
 * 两个来源都要：
 *  - `name:` 行 = 真正被 import 的插件模块（可能带子路径，如 `…/dsh-plugin-manager/tools`）
 *  - `# ==` 行 = profile bundle 本身（`dsh-base`、`dsh-web-app`），它们不是插件，
 *    但里面的 yml 是组合的输入，运行时还得读
 *
 * dump 本身由 `src/profile/dump.ts` 生成。
 */
import { existsSync, readFileSync } from "node:fs";

export interface ProfileSet {
  /** 配置里点名要 import 的包（`@scope/name`）。 */
  packages: Set<string>;
  /** 配置来源的 profile bundle 包名。 */
  bundles: Set<string>;
  /** 点名过但只是子路径的那些说明符，留档用。 */
  specs: string[];
}

/** `@scope/name/sub` → `@scope/name`；`name/sub` → `name`。 */
export function packageOf(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? `${parts[0] ?? ""}/${parts[1] ?? ""}` : (parts[0] ?? spec);
}

export function readProfileSet(dumpPath: string): ProfileSet {
  const text = readFileSync(dumpPath, "utf8");
  const packages = new Set<string>();
  const bundles = new Set<string>();
  const specs: string[] = [];

  for (const m of text.matchAll(/name:\s*'([^']+)'/g)) {
    const spec = m[1];
    if (spec === undefined || spec.startsWith(".")) continue;
    specs.push(spec);
    packages.add(packageOf(spec));
  }
  // `# == @deepseek-ai/dsh-base, patched by @deepseek-ai/dsh-web-app`
  for (const m of text.matchAll(/^# == (@[^,\n]+|[\w.-]+)/gm)) {
    const name = m[1]?.trim();
    if (name !== undefined && name !== "") bundles.add(name);
  }

  return { packages, bundles, specs };
}

/**
 * 不在 `--dump-config` 里、但运行时要按路径读的包。
 *
 * 这些是"静态 import 图看不见"的那一类，档位很窄，所以是显式清单：
 *  - `dsh`            CLI 本体（bin 直接跑）
 *  - `dsh-web-frontend` 页面产物，由 web 服务器按路径服务（不是插件，配置里不会出现）
 *  - `dsh-app-boot`   **我们的** `bootDsh` 用 `requireFrom(entry, "@deepseek-ai/dsh-app-boot")`
 *                     按名字加载（它同时被 `dsh` 静态 import，所以会被内联；但按名字解析
 *                     仍然要求包目录里有 `package.json` + 入口文件）
 *  - directory-picker 的 browse 组合：auto 插件在 Linux/无显示环境只会把它当作
 *    运行时字符串创建 Loader entry，静态 import 图与 dump 都看不见。少留任何一侧，
 *    启动日志都会出现 "directory-picker-auto: failed to load ..."。
 */
export const ALWAYS_KEEP: readonly string[] = [
  "@deepseek-ai/dsh",
  "@deepseek-ai/dsh-web-frontend",
  "@deepseek-ai/dsh-app-boot",
  "@deepseek-ai/dsh-host-directory-picker-browse",
  "@deepseek-ai/dsh-client-ui-directory-picker-browse",
];

/**
 * **wasm 替身**：原生 `.node` 加载不了、由包自己的 JS 在 catch 里回退加载的整包。
 *
 * 为什么必须显式列出来：sharp 的 `dist/sharp.cjs` 在 native 全部失败后
 * `require("@img/sharp-wasm32/sharp.node")`，但这个包**不在 sharp 的
 * `optionalDependencies` 里**（sharp 只声明了 freebsd/webcontainers 两个变体），
 * 所以 keep/dump/依赖闭包三条路都看不见它。它必须作为整包进树（含 `.wasm` 与
 * `@emnapi/runtime`），不能按入口内联——运行时按路径读 `.wasm`。
 *
 * 加新包时只加这里一行；构建会把它和它声明的依赖一起补进 `bareSpecs`（见 plan.ts），
 * 并由 `verifyRuntimeDeps` 复查。
 */
export const WASM_TWINS: readonly string[] = ["@img/sharp-wasm32"];

/** 合并成一个"必须留着"的包名集合。 */
export function keepSetFor(profile: ProfileSet): Set<string> {
  return new Set([...profile.packages, ...profile.bundles, ...ALWAYS_KEEP]);
}

/** 没有 dump 时返回 null（调用方应该退回"整棵树都留"）。 */
export function tryReadProfileSet(dumpPath: string): ProfileSet | null {
  return existsSync(dumpPath) ? readProfileSet(dumpPath) : null;
}
