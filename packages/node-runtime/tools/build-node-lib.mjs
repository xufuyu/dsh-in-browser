/**
 * 从当前这个 Node 二进制导出全部内建模块源码，打成运行时用的 lib bundle。
 * 每个模块用 esbuild 的 esbuild-safe 变换（minifyWhitespace + minifySyntax，绝不 mangle、
 * 不重写引号）后按 Node 的方式再编译校验，失败回退原文；`--no-minify` 关闭压缩。
 * 产物在 `vendor/`：node-lib.bundle、index.json、NOTICE。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, "..");
const REPO = resolve(PKG, "..", "..");
const OUT = join(PKG, "vendor");
const PINNED_MAJOR = 24;

/** 用仓库钉住的 Node 跑自己（`pnpm` 调用时可能是系统 Node）。 */
function ensurePinnedNode() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major === PINNED_MAJOR) return;
  const bin = join(
    REPO,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "node.exe" : "node",
  );
  console.log(
    `[node-lib] running under Node ${process.versions.node}; re-running with the repo's Node ${PINNED_MAJOR}.x: ${bin}`,
  );
  // 必须把参数一起带过去：否则 `--no-minify` 在重执行时被吞掉，构建脚本静默走默认分支。
  execFileSync(bin, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  process.exit(0);
}

ensurePinnedNode();

const argv = process.argv.slice(2);
const unknownFlags = argv.filter((arg) => arg !== "--minify" && arg !== "--no-minify");
if (unknownFlags.length > 0) {
  console.error(
    `[node-lib] unknown argument(s): ${unknownFlags.join(" ")} (available: --minify / --no-minify)`,
  );
  process.exit(2);
}
const envMinify = process.env.NODE_LIB_MINIFY;
const minifyEnabled = argv.includes("--no-minify")
  ? false
  : argv.includes("--minify")
    ? true
    : envMinify === undefined || (envMinify !== "0" && envMinify.toLowerCase() !== "false");

/** esbuild 的 safe 变换参数；改这里必须重跑全套测试。 */
const MINIFY_OPTIONS = {
  loader: "js",
  // Node 24 的 V8 支持到 es2022+；不设 format，保持源码原本的模块/脚本形态。
  target: "es2022",
  minifyWhitespace: true,
  minifySyntax: true,
  // 禁 mangle 是硬要求（见文件头：mangle 会改掉 assert operator），不是可调项。
  minifyIdentifiers: false,
  legalComments: "none",
  // 保持默认 charset=ascii：非 ASCII 字符转成 \uXXXX，输出是纯 ASCII、字节偏移无歧义。
  charset: "ascii",
  logLevel: "silent",
};

/** acorn：ESM 语法校验用（node-runtime 的运行时依赖，不是新工具依赖）。 */
let acornParse;
if (minifyEnabled) {
  const { parse } = await import("acorn");
  acornParse = parse;
}

/**
 * 判断"这个模块原本按哪种形态编译"：CJS 用函数体（`new Function`），ESM 用 module 解析。
 *
 * 先对**原文**判形态，再用同一形态校验 minify 结果：不能只看 minify 结果能不能过某一
 * 种解析 —— 例如顶层 `await` 在 module 下合法、在 CJS 下非法，混用会放进编不过的字节。
 */
function detectFormat(source) {
  try {
    // 编译一次丢弃结果：只验证语法（故意用 Node 的 CJS 编译形状做校验）。
    new Function(source);
    return "cjs";
  } catch {}
  try {
    acornParse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
    return "esm";
  } catch {}
  return undefined;
}

function compilesAs(code, format) {
  if (format === "cjs") {
    try {
      new Function(code);
      return true;
    } catch {
      return false;
    }
  }
  try {
    acornParse(code, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
    return true;
  } catch {
    return false;
  }
}

let esbuild;
if (minifyEnabled) {
  try {
    esbuild = await import("esbuild");
  } catch (error) {
    console.error(
      `[node-lib] minify requires esbuild (devDependency): ${error instanceof Error ? error.message : String(error)}\n` +
        "  run `pnpm install` first, or use `--no-minify` to concatenate sources as-is.",
    );
    process.exit(2);
  }
}

const natives = process.binding("natives");
const ids = Object.keys(natives)
  .filter((id) => typeof natives[id] === "string" && natives[id].length > 0)
  .sort();

const pieces = [];
const modules = {};
let offset = 0;
let rawBytes = 0;
let minifiedCount = 0;
let fallbackCount = 0;
const fallbacks = [];
const start = performance.now();
for (const id of ids) {
  const source = natives[id];
  rawBytes += Buffer.byteLength(source);
  let code = source;
  if (esbuild !== undefined) {
    const format = detectFormat(source);
    if (format === undefined) {
      // 连原文都判不出形态：不猜，保留原文（目前 392 个模块里不会发生）。
      fallbackCount += 1;
      fallbacks.push(`${id}（无法判定 CJS/ESM）`);
    } else {
      try {
        const result = await esbuild.transform(source, MINIFY_OPTIONS);
        if (result.code.length > 0 && compilesAs(result.code, format)) {
          code = result.code;
          minifiedCount += 1;
        } else {
          fallbackCount += 1;
          fallbacks.push(`${id}（${format} 校验失败）`);
        }
      } catch (error) {
        // esbuild 自身解析失败（例如 spike 记录的 6 个模块顶层 return 之类）：回退原文。
        fallbackCount += 1;
        fallbacks.push(
          `${id}（esbuild: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}）`,
        );
      }
    }
  }
  modules[id] = [offset, Buffer.byteLength(code)];
  offset += modules[id][1];
  pieces.push(code);
}

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "node-lib.bundle"), pieces.join(""));
writeFileSync(
  join(OUT, "index.json"),
  `${JSON.stringify({ version: process.versions.node, count: ids.length, modules }, null, 0)}\n`,
);
writeFileSync(
  join(OUT, "NOTICE"),
  [
    `Node.js builtin module sources, from Node.js ${process.versions.node}.`,
    "",
    "These files are part of Node.js, which is licensed under the MIT license.",
    "See https://github.com/nodejs/node/blob/main/LICENSE",
    "",
    "Generated by packages/node-runtime/tools/build-node-lib.mjs (process.binding('natives')).",
    "",
  ].join("\n"),
);

const total = pieces.reduce((sum, piece) => sum + Buffer.byteLength(piece), 0);
const seconds = ((performance.now() - start) / 1000).toFixed(1);
const mode = minifyEnabled
  ? `minify (esbuild-safe) ${String(minifiedCount)} / fallback ${String(fallbackCount)}`
  : "no-minify (source as-is)";
console.log(`[node-lib] ${ids.length} builtin modules, ${mode}, ${seconds} s`);
if (minifyEnabled) {
  console.log(
    `[node-lib] ${(rawBytes / 1048576).toFixed(2)} MiB -> ${(total / 1048576).toFixed(2)} MiB` +
      ` (${((1 - total / rawBytes) * 100).toFixed(1)}%) -> ${OUT}`,
  );
  if (fallbacks.length > 0) console.log(`[node-lib] fallback to source: ${fallbacks.join(" | ")}`);
} else {
  console.log(`[node-lib] ${(total / 1048576).toFixed(1)} MB -> ${OUT}`);
}
