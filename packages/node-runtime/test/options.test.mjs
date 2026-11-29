/**
 * `internalBinding('options')` 的默认值表。
 *
 * 表由 `tools/generate-cli-options.mjs` 从 pinned Node 生成：目的是让
 * `internal/options.getOptionValue()` 与真 Node 一致，而不是靠"用到哪项补哪项"
 * （缺项会让 Node 自己的代码静默走另一条分支）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { NODE_CLI_OPTIONS, NODE_CLI_OPTIONS_VERSION } from "../src/cli-options.generated.ts";
import { createNodeRuntime } from "../src/index.ts";

const vendorDir = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendorDir, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendorDir, "node-lib.bundle")));

const createRuntime = () =>
  createNodeRuntime({
    parts: { index, bytes },
    process: {
      version: `v${String(index.version)}`,
      platform: process.platform,
      cwd: () => process.cwd(),
    },
  });

const stripV = (value) => String(value).replace(/^v/u, "");

test("选项表与 vendored Node 的版本一致", () => {
  assert.equal(stripV(NODE_CLI_OPTIONS_VERSION), stripV(index.version));
  assert.ok(
    Object.keys(NODE_CLI_OPTIONS).length > 200,
    `expected the full Node CLI table, got ${String(Object.keys(NODE_CLI_OPTIONS).length)} keys`,
  );
});

test("我们没有的能力保持关闭（表里带原因，见生成器 DOWNGRADES）", () => {
  const downgraded = [
    "--expose-internals",
    "--node-snapshot",
    "--experimental-sqlite",
    "--addons",
    "--experimental-addon-modules",
    "--force-async-hooks-checks",
  ];
  for (const name of downgraded) {
    assert.equal(NODE_CLI_OPTIONS[name], false, `${name} must stay false in this runtime`);
  }
});

test("依赖到的 Node 默认值逐项对齐", () => {
  // `AsyncLocalStorage` 走 AsyncContextFrame 而不是 async_hooks 资源链（后者依赖真 binding）。
  assert.equal(NODE_CLI_OPTIONS["--async-context-frame"], true);
  // require(esm) 默认开启（module-sync 条件）。
  assert.equal(NODE_CLI_OPTIONS["--require-module"], true);
  // 类型剥离默认开启（`internal/modules/typescript` 读它）。
  assert.equal(NODE_CLI_OPTIONS["--strip-types"], true);
  // `node:http` 的 maxHeaderSize 从这里取；缺失时 undici 抛 UND_ERR_INVALID_ARG。
  assert.equal(NODE_CLI_OPTIONS["--max-http-header-size"], 16 * 1024);
  assert.deepEqual(NODE_CLI_OPTIONS["--conditions"], []);
  assert.deepEqual(NODE_CLI_OPTIONS["--experimental-loader"], []);
});

test("internal/options.getOptionValue 读到这张表", () => {
  const runtime = createRuntime();
  const options = runtime.require("internal/options");
  assert.equal(options.getOptionValue("--async-context-frame"), true);
  assert.equal(options.getOptionValue("--force-async-hooks-checks"), false);
  assert.equal(options.getOptionValue("--max-http-header-size"), 16 * 1024);
  // 表里没有的键仍然返回 undefined（与真 Node 对未知选项的行为一致）。
  assert.equal(options.getOptionValue("--not-a-real-option"), undefined);
});
