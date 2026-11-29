/**
 * 官方 bundle 目录裁剪：Host 五张表 + client 内联 HIDDEN_BUNDLES 必须同时改，
 * 名字对不上要让构建失败。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DROPPED_OFFICIAL_BUNDLES,
  hideBundles,
  rewriteBundleCatalogFiles,
  rewriteOfficialBundleCatalog,
  trimOfficialBundleCatalog,
} from "../src/build/bundle-catalog.ts";

const HOST_SOURCE = [
  "const HIDDEN_BUNDLES = new Set([",
  '  "@deepseek-ai/dsh-base",',
  "]);",
  "const OPTIONAL_BUNDLES = [",
  '  "@deepseek-ai/dsh-cua-bundle",',
  '  "@deepseek-ai/dsh-experimental-voice-input-bundle",',
  '  "@deepseek-ai/dsh-experimental-liveshare",',
  '  "@deepseek-ai/dsh-experimental-forge-bundle",',
  '  "@deepseek-ai/dsh-experimental-plugin-market-bundle",',
  "];",
  "const ON_DEMAND_BUNDLES = [",
  '  "@deepseek-ai/dsh-subagent-codex",',
  '  "@deepseek-ai/dsh-subagent-claude-code",',
  "];",
  "const EXTENSION_BUNDLES = [];",
  "const MORE_BUNDLES = [];",
  "const EXPERIMENTAL_BUNDLES = [];",
].join("\n");

const CLIENT_SOURCE = [
  "const HIDDEN_BUNDLES=new Set([`@deepseek-ai/dsh-base`,`@deepseek-ai/dsh-web-app`]);",
  "const EXTENSION_BUNDLES=[`@deepseek-ai/dsh-experimental-voice-input-bundle`];",
].join("\n");

test("trimOfficialBundleCatalog 删除全部 DROPPED，保留 plugin-market", () => {
  const trimmed = trimOfficialBundleCatalog(HOST_SOURCE);
  for (const name of DROPPED_OFFICIAL_BUNDLES) {
    assert.equal(trimmed.includes(name), false, `${name} must be removed from the tables`);
  }
  assert.equal(trimmed.includes("@deepseek-ai/dsh-experimental-plugin-market-bundle"), true);
  assert.equal(trimmed.includes("const OPTIONAL_BUNDLES = ["), true);
  assert.equal(trimmed.includes("const ON_DEMAND_BUNDLES = ["), true);
});

test("trimOfficialBundleCatalog 在上游改名时失败", () => {
  const missing = HOST_SOURCE.replace(
    '  "@deepseek-ai/dsh-subagent-codex",\n',
    '  "@deepseek-ai/dsh-subagent-codex-renamed",\n',
  );
  assert.throws(() => trimOfficialBundleCatalog(missing), /not found in the catalog tables/u);
});

test("hideBundles 追加到反引号集合，且幂等", () => {
  const once = hideBundles(CLIENT_SOURCE);
  for (const name of DROPPED_OFFICIAL_BUNDLES) {
    assert.equal(once.includes(name), true, `${name} must be hidden in the client bundle`);
  }
  assert.equal(hideBundles(once), once, "hiding the same names twice must be idempotent");
});

test("rewriteOfficialBundleCatalog 同时裁表并补 HIDDEN_BUNDLES", () => {
  const rewritten = rewriteOfficialBundleCatalog(HOST_SOURCE);
  for (const name of DROPPED_OFFICIAL_BUNDLES) {
    const tables = rewritten.slice(0, rewritten.indexOf("const HIDDEN_BUNDLES"));
    assert.equal(tables.includes(name), false, `${name} must not remain in the tables`);
    assert.equal(rewritten.includes(name), true, `${name} must remain hidden in HIDDEN_BUNDLES`);
  }
  assert.equal(rewritten.includes("@deepseek-ai/dsh-experimental-plugin-market-bundle"), true);
});

test("rewriteBundleCatalogFiles 改写装配树里的 Host 与 client 文件", () => {
  const root = mkdtempSync(join(tmpdir(), "dshweb-bundle-catalog-"));
  try {
    const host = join(root, "@deepseek-ai", "dsh-official-bundles", "lib", "index.js");
    const client = join(root, "@deepseek-ai", "dsh-client-ui-plugin-manager", "lib", "client.js");
    mkdirSync(join(root, "@deepseek-ai", "dsh-official-bundles", "lib"), { recursive: true });
    mkdirSync(join(root, "@deepseek-ai", "dsh-client-ui-plugin-manager", "lib"), {
      recursive: true,
    });
    writeFileSync(host, HOST_SOURCE);
    writeFileSync(client, CLIENT_SOURCE);

    const result = rewriteBundleCatalogFiles(root);
    assert.deepEqual(result.dropped, DROPPED_OFFICIAL_BUNDLES);
    assert.equal(result.host, true);
    assert.equal(result.client, true);

    const hostText = readFileSync(host, "utf8");
    const clientText = readFileSync(client, "utf8");
    assert.equal(hostText.includes("@deepseek-ai/dsh-experimental-voice-input-bundle"), true);
    assert.equal(
      hostText
        .slice(0, hostText.indexOf("const HIDDEN_BUNDLES"))
        .includes("@deepseek-ai/dsh-experimental-voice-input-bundle"),
      false,
    );
    assert.equal(clientText.includes("@deepseek-ai/dsh-experimental-voice-input-bundle"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
