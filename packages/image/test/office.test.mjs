/**
 * Office 工具行的装配期删除：两个 preset + SDK patch 各一行，删完必须一条不剩。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { stripOfficeToolRows } from "../src/build/office.ts";

const ROW = ["    - id: tool-office", "      name: '@deepseek-ai/dsh-tool-office'"].join("\n");

const makeTree = () => {
  const root = mkdtempSync(join(tmpdir(), "dshweb-office-"));
  const files = [
    join(root, "@deepseek-ai", "dsh-web-app", "presets", "standard.patch.yml"),
    join(root, "@deepseek-ai", "dsh-web-app", "presets", "ptc.patch.yml"),
    join(root, "@deepseek-ai", "dsh-sdk-app", "cordis.patch.yml"),
  ];
  for (const file of files) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(
      file,
      `- insert:\n${ROW}\n    - id: keep-me\n      name: '@deepseek-ai/keep-me'\n`,
    );
  }
  return { root, files };
};

test("stripOfficeToolRows 删除三个文件里的 tool-office 行并保留相邻行", () => {
  const { root, files } = makeTree();
  try {
    const result = stripOfficeToolRows(root);
    assert.equal(result.removed, 3);
    assert.equal(result.files.length, 3);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      assert.equal(text.includes("tool-office"), false);
      assert.equal(text.includes("@deepseek-ai/keep-me"), true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stripOfficeToolRows 对已经删过的文件失败（上游/重复构建要显式）", () => {
  const { root } = makeTree();
  try {
    stripOfficeToolRows(root);
    assert.throws(() => stripOfficeToolRows(root), /expected exactly one tool-office row/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("EXCLUDED_PACKAGES 只列直接入口包，不列可自动掉的子依赖", async () => {
  const { EXCLUDED_PACKAGES } = await import("../src/build/exclusions.ts");
  for (const name of [
    "@deepseek-ai/dsh-tool-office",
    "@deepseek-ai/dsh-office-kit",
    "@deepseek-ai/dsh-skill-office",
    "@deepseek-ai/dsh-experimental-voice-input-bundle",
    "@deepseek-ai/dsh-experimental-liveshare",
    "@deepseek-ai/dsh-experimental-forge-bundle",
  ]) {
    assert.equal(EXCLUDED_PACKAGES.has(name), true, `${name} must be excluded`);
  }
  // 这些只是被排除包的 package.json 子依赖；plan 的闭包不会从排除包继续展开。
  for (const name of ["@deepseek-ai/libreoffice-kit", "fontkit", "pako"]) {
    assert.equal(EXCLUDED_PACKAGES.has(name), false, `${name} must not need an explicit entry`);
  }
  // 浏览器加载不了的 aarch64 sharp 原生包；wasm 替身仍由 WASM_TWINS 保留。
  for (const name of ["@img/sharp-linuxmusl-arm64", "@img/sharp-libvips-linuxmusl-arm64"]) {
    assert.equal(EXCLUDED_PACKAGES.has(name), true, `${name} must be excluded`);
  }
  assert.equal(EXCLUDED_PACKAGES.has("@img/sharp-wasm32"), false);
  assert.equal(EXCLUDED_PACKAGES.has("@deepseek-ai/dsh-experimental-plugin-market-bundle"), false);
});
