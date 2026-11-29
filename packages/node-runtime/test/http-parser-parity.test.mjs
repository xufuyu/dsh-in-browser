/**
 * `http_parser` 与宿主 Node 24 的逐字 trace 对照。
 * 离线快照由钉住的 Node 24 跑 `http-parser-trace-cases.mjs` 生成，假面必须整串相等；
 * pinned binary 存在时现场重跑同一份 case，防止快照被手改；缺 binary 或版本不符时 skip。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { createHttpParserBinding } from "../src/http-parser.ts";
import { CASES, runAll } from "./http-parser-trace-cases.mjs";

const fixturePath = join(import.meta.dirname, "fixtures", "http-parser-node24-traces.json");
const traceCasesPath = join(import.meta.dirname, "http-parser-trace-cases.mjs");
const pinnedNode = findPinnedNode24();

function findPinnedNode24() {
  const binDir = join(import.meta.dirname, "..", "..", "..", "node_modules", ".bin");
  const candidates = process.platform === "win32" ? ["node.exe", "node"] : ["node", "node.exe"];
  for (const name of candidates) {
    const candidate = join(binDir, name);
    if (!existsSync(candidate)) continue;
    const version = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (version.status !== 0) continue;
    const text = (version.stdout ?? "").trim();
    if (text.startsWith("v24.")) return { path: candidate, version: text };
  }
  return undefined;
}

test("与 Node v24 offline 快照逐字一致（42 个报文/边界 case）", () => {
  const expected = JSON.parse(readFileSync(fixturePath, "utf8"));
  assert.equal(expected.length, CASES.length);
  assert.deepEqual(
    expected.map((entry) => entry.name),
    CASES.map((entry) => entry.name),
  );
  const actual = runAll(createHttpParserBinding().HTTPParser);
  assert.deepEqual(actual, expected);
});

test(
  "与 pinned Node 24（真 C++ binding）在线重跑同一份 case 并一致",
  { skip: pinnedNode === undefined ? "仓库里没有 v24 的 node_modules/.bin/node" : false },
  () => {
    const script = `
      const { HTTPParser } = require('node:_http_common');
      const { pathToFileURL } = require('node:url');
      (async () => {
        const { runAll } = await import(pathToFileURL(${JSON.stringify(traceCasesPath)}).href);
        process.stdout.write(JSON.stringify(runAll(HTTPParser)));
      })().catch((error) => { console.error(error); process.exit(1); });
    `;
    const child = spawnSync(pinnedNode.path, ["--expose-internals", "-e", script], {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(
      child.status,
      0,
      `pinned Node（${pinnedNode.version}）跑对照脚本失败：\n${child.stderr ?? ""}${child.stdout ?? ""}`,
    );
    const live = JSON.parse(child.stdout);
    const expected = JSON.parse(readFileSync(fixturePath, "utf8"));
    // 先确认"快照 == 现场真 Node"（快照没过期），再确认"我们 == 快照"。
    assert.deepEqual(live, expected, "离线快照与 pinned Node 24 现场结果不一致（快照过期/被手改）");
    assert.deepEqual(runAll(createHttpParserBinding().HTTPParser), live);
  },
);
