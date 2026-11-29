/**
 * 从 pinned Node 生成 `src/cli-options.generated.ts`：`internalBinding('options')` 的
 * 完整 CLI 选项表（名字来自 `getCLIOptionsInfo()`，值来自 `getOptionValue()`）。
 *
 * 为什么生成而不是手写：`internal/options.getOptionValue()` 把**缺失键**当 undefined，
 * 而 Node 自己的代码把它当"一定有默认值"用 —— 少一项就会静默走到另一条分支
 * （真实踩过：少了 `--async-context-frame`，`AsyncLocalStorage` 落到依赖真 async_hooks
 * 的 legacy 实现上，`getStore()` 过 await 就丢，DSH 的 `runExclusive` 守卫假失败）。
 *
 * 用法：node tools/generate-cli-options.mjs
 *
 * 只覆盖"能力声明"类选项（见 DOWNGRADES）；其余与 pinned Node 逐字一致。
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const OUTPUT = join(ROOT, "src", "cli-options.generated.ts");
const UNDEFINED = "__undefined__";

/**
 * 跑 dump 的 Node 必须是 **vendored lib 的那个版本**（默认 `node` 在 PATH 上可能是别的版本，
 * 选项表会跟着变）。优先 `process.execPath`，版本不符时退回仓库 pinned 的 `node` 包。
 */
function nodeBinary(vendored) {
  const wanted = vendored.startsWith("v") ? vendored : `v${vendored}`;
  if (process.version === wanted) return process.execPath;
  // pnpm 的隔离布局里 `node` 是**根** devDependency：从包目录 resolve 不到，要看仓库根。
  const repoRoot = resolve(ROOT, "..", "..");
  const require = createRequire(join(repoRoot, "package.json"));
  const candidates = [];
  try {
    const packageDir = dirname(require.resolve("node/package.json"));
    candidates.push(join(packageDir, "bin", "node"), join(packageDir, "bin", "node.exe"));
  } catch {}
  candidates.push(
    join(repoRoot, "node_modules", "node", "bin", "node"),
    join(repoRoot, "node_modules", "node", "bin", "node.exe"),
  );
  for (const candidate of candidates) {
    try {
      const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
      if (probe.status === 0 && probe.stdout.trim() === wanted) return candidate;
    } catch {}
  }
  throw new Error(
    `no Node ${vendored} binary found (run with the pinned Node, or pnpm install at the repo root)`,
  );
}

/**
 * 我们的运行时**不具备**的能力：这些选项必须保持关闭，否则 Node 的 lib 会以为能力存在。
 * 键是不带引号的选项名，值是强制写入的值和原因。
 */
const DOWNGRADES = new Map([
  [
    "--expose-internals",
    {
      value: false,
      why: "生成时带的 flag；内部模块走 internalRequire，不靠它；而且 cordis 见到它会绕过 node-addon-require-builtin 替身",
    },
  ],
  ["--node-snapshot", { value: false, why: "没有 V8 snapshot" }],
  [
    "--experimental-sqlite",
    { value: false, why: "node:sqlite 未实现（process.config.hasSqlite=false）" },
  ],
  ["--addons", { value: false, why: "原生 addon 一律走假面（node-addon-system），不 dlopen" }],
  ["--experimental-addon-modules", { value: false, why: "同上：addon 只做假面" }],
  ["--force-async-hooks-checks", { value: false, why: "async_hooks 是假面，强制校验会当场抛断言" }],
  ["--eval", { value: "", why: "生成脚本自己带 -e 会污染这张表" }],
]);

/** 生成时混进来的合成键（不是 CLI 选项）。 */
const DROPPED = new Set(["[has_eval_string]", "[force_fips_crypto_policy]"]);

const DUMP_SCRIPT = `
const { getCLIOptionsInfo, getOptionValue } = require("internal/options");
const values = {};
for (const name of getCLIOptionsInfo().options.keys()) {
  const value = getOptionValue(name);
  values[name] = value === undefined ? ${JSON.stringify(UNDEFINED)} : value;
}
process.stdout.write(JSON.stringify({ version: process.version, values }));
`;

function dump(binary) {
  const dir = mkdtempSync(join(tmpdir(), "dshweb-cli-options-"));
  const script = join(dir, "dump.cjs");
  try {
    writeFileSync(script, DUMP_SCRIPT);
    const result = spawnSync(binary, ["--expose-internals", script], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.status !== 0) {
      throw new Error(
        `node --expose-internals dump failed (${String(result.status)}): ${result.stderr.slice(0, 800)}`,
      );
    }
    return JSON.parse(result.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 生成文件正文（顺序固定：按选项名排序，便于 diff）。 */
function render(version, values) {
  const names = Object.keys(values).sort();
  const lines = [
    "/**",
    " * 生成文件，不要手改：`packages/node-runtime/tools/generate-cli-options.mjs`。",
    " *",
    " * pinned Node 的完整 CLI 选项表（`internalBinding('options')`）：`internal/options` 的",
    " * `getOptionValue()` 对缺失键返回 undefined，而 Node 自己的代码把它当默认值用 —— 少一项就",
    " * 会静默走另一条分支。`DOWNGRADES` 里列的是我们**没有**的能力，保持关闭并附原因。",
    " */",
    "",
    `/** 生成这张表的 Node 版本（与 \`vendor/index.json\` 的 \`version\` 必须一致）。 */`,
    `export const NODE_CLI_OPTIONS_VERSION = ${JSON.stringify(version)};`,
    "",
    "/** 选项名 → 默认值（值按 JSON 形状存储；undefined 表示 Node 自己也没有值）。 */",
    "export const NODE_CLI_OPTIONS: Readonly<Record<string, unknown>> = {",
  ];
  for (const name of names) {
    const value = values[name];
    lines.push(
      `  ${JSON.stringify(name)}: ${value === UNDEFINED ? "undefined" : JSON.stringify(value)},`,
    );
  }
  lines.push("};", "");
  return lines.join("\n");
}

// 版本要和 vendored lib 对得上：对不上说明该重新 build:lib 了。
const vendored = JSON.parse(readFileSync(join(ROOT, "vendor", "index.json"), "utf8"));
const dumped = dump(nodeBinary(vendored.version));
if (String(vendored.version).replace(/^v/u, "") !== dumped.version.replace(/^v/u, "")) {
  throw new Error(
    `node version mismatch: dumped ${dumped.version}, vendor/index.json ${String(vendored.version)} (run build:lib first)`,
  );
}
const values = dumped.values;
// 合成键（`[has_env_file_string]` 这类）不是 CLI 选项，不进表里。
for (const name of Object.keys(values)) if (name.startsWith("[")) delete values[name];
for (const name of DROPPED) delete values[name];
for (const [name, { value }] of DOWNGRADES) values[name] = value;

/**
 * 用仓库的 prettier 收尾，保证 `format:check` 不会因为"生成物没格式化"而报警。
 * prettier 解析不到时原样写出（生成物仍然可用），并提示跑一次 `pnpm format`。
 */
async function format(text) {
  try {
    const repoRoot = resolve(ROOT, "..", "..");
    const require = createRequire(join(repoRoot, "package.json"));
    const prettier = require("prettier");
    return await prettier.format(text, { filepath: OUTPUT, parser: "typescript" });
  } catch (error) {
    console.warn(
      `[cli-options] prettier unavailable (${error instanceof Error ? error.message : String(error)}); wrote unformatted output`,
    );
    return text;
  }
}

writeFileSync(OUTPUT, await format(render(dumped.version, values)));
const count = Object.keys(values).length;
const undefinedCount = Object.values(values).filter((value) => value === UNDEFINED).length;

console.log(
  `[cli-options] ${dumped.version}: ${String(count)} options (${String(undefinedCount)} undefined) → ${OUTPUT}`,
);
for (const [name, { value, why }] of DOWNGRADES) {
  console.log(`  downgraded ${name} = ${JSON.stringify(value)} (${why})`);
}
