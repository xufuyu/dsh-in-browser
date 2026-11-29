/**
 * 真 npm 装进自建 Alpine 发行版 rootfs 的装配测试：剪枝 + minify + 全局布局 + 能真跑。
 *
 * 真 npm 不可省：pnpm 10 的 `view`/`search`/`whoami` 是 pass-through（`cross-spawn.sync` 调
 * `npm`），缺它这些命令会递归回 pnpm。
 *
 * 布局契约（Linux/npm 全局约定）：
 *   usr/local/lib/node_modules/npm/**（剪掉 man/、docs/、node_modules/node-gyp/，JS 已 minify）
 *   usr/local/bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js
 *   usr/local/bin/npx -> ../lib/node_modules/npm/bin/npx-cli.js
 *
 * 用例真的拷两千多个文件并跑一遍 terser，所以合并成一个，只 stage 一次（幂等性用"预置
 * stale 文件"验证）。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { NPM_ROOTFS_PACKAGE, resolveNpmPackageRoot, stageNpmRootfs } from "../src/build/npm.ts";

test("npm 10 写进 rootfs：剪 man/docs/node-gyp、minify、npm/npx 指向真 CLI、能跑 --version", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshweb-npm-rootfs-"));
  try {
    // 幂等性：先放一个 stale 文件，staging 必须先清掉（版本升级不残留）。
    const stale = join(root, NPM_ROOTFS_PACKAGE, "stale.txt");
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, "old");

    const result = await stageNpmRootfs(root, () => {});
    assert.equal(existsSync(stale), false, "staging did not remove the stale file");
    assert.match(result.version, /^10\./u, `npm version must be 10.x (got ${result.version})`);
    assert.equal(
      result.version,
      JSON.parse(readFileSync(join(resolveNpmPackageRoot(), "package.json"), "utf8")).version,
    );

    const installed = join(root, NPM_ROOTFS_PACKAGE);
    for (const relative of [
      "package.json",
      "LICENSE",
      "bin/npm-cli.js",
      "bin/npx-cli.js",
      "lib/cli.js",
      "lib/commands/view.js",
      "node_modules/pacote",
      // pnpm 的 pass-through 依赖它：`pnpm view` 能真跑的前提
      "node_modules/npm-registry-fetch",
    ]) {
      assert.ok(existsSync(join(installed, relative)), `missing ${relative}`);
    }
    // 剪枝：guest 里没有 man 阅读器、没有编译工具链，这些只占体积。
    for (const pruned of ["man", "docs", join("node_modules", "node-gyp")]) {
      assert.equal(existsSync(join(installed, pruned)), false, `${pruned} should be pruned`);
      assert.ok(result.pruned.includes(pruned), `pruned should list ${pruned}`);
    }
    // minify 真的写回了（terser 跑完 JS 体积应明显变小）。
    assert.ok(result.minified.files > 100, `too few minified files: ${result.minified.files}`);
    assert.ok(
      result.minified.after < result.minified.before * 0.7,
      "minify should shrink the JS clearly",
    );
    // bin 入口：可执行位 + shebang 不能被 minify 吃掉（/usr/local/bin/npm 是指向它的软链）。
    const cli = join(installed, "bin", "npm-cli.js");
    assert.match(readFileSync(cli, "utf8"), /^#!/u);
    // 真跑一遍：minify 不能把 npm 弄坏。
    const printed = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" }).trim();
    assert.equal(printed, result.version);
    // provenance 记录可审计。
    const meta = JSON.parse(readFileSync(join(root, "usr/local/share/doc/npm/npm.json"), "utf8"));
    assert.deepEqual(meta.bin, ["npm", "npx"]);
    assert.equal(meta.entry, "/usr/local/lib/node_modules/npm/bin/npm-cli.js");
    if (process.platform !== "win32") {
      assert.equal(lstatSync(join(root, "usr/local/bin/npm")).isSymbolicLink(), true);
      assert.equal(
        readlinkSync(join(root, "usr/local/bin/npm")),
        "../lib/node_modules/npm/bin/npm-cli.js",
      );
      assert.equal(
        readlinkSync(join(root, "usr/local/bin/npx")),
        "../lib/node_modules/npm/bin/npx-cli.js",
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
