/**
 * `module.stripTypeScriptTypes`：与 pinned Node 24.22.3 逐字对照。
 * 离线快照由钉住的 Node 24 跑 `test/strip-typescript-cases.mjs` 生成，输出必须逐字一致
 * （错误只比 name/code/message）；pinned Node 存在时现场重跑，防止快照被手改。
 * 实现直接走 Node 自己的 `internal/modules/typescript` + amaro，输出与错误类型天然一致。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import test, { after } from "node:test";
import { createCapdFsHost } from "../src/fs-capd.ts";
import { createNodeRuntime } from "../src/index.ts";
import { ModuleLoader } from "../src/module-loader.ts";
import { CASES } from "./strip-typescript-cases.mjs";
import { createHostTransport } from "./host-fs.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));
const fixturePath = join(import.meta.dirname, "fixtures", "strip-typescript-node24-cases.json");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));

const fsHost = createCapdFsHost(createHostTransport());
const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform, cwd: () => process.cwd() },
  fs: fsHost,
});
const loader = new ModuleLoader({
  fs: fsHost,
  path: runtime.require("node:path"),
  als: runtime.als,
  builtinRequire: runtime.require,
  process: runtime.process,
});
runtime.setModuleLoader(loader);
/** 我们运行时里的 `node:module`（module-shim）。 */
const moduleShim = runtime.require("node:module");

/**
 * 收集 `process.emitWarning`（我们运行时的实现走 console.warn）。
 * 必须在**任何一次** stripTypeScriptTypes 调用之前装好 —— Node 的
 * `emitExperimentalWarning` 每个特性只警告一次，事后再装就捕不到。
 */
const experimentalWarnings = [];
const savedConsoleWarn = console.warn;
console.warn = (message) => experimentalWarnings.push(String(message));
after(() => {
  console.warn = savedConsoleWarn;
});

/** 误差信息要与 Node 一致的部分：类型名/code/message（不含 stack 框架）。 */
function runCase({ code, options }) {
  const args = options === undefined ? [code] : [code, options];
  try {
    return { ok: true, value: moduleShim.stripTypeScriptTypes(...args) };
  } catch (error) {
    return { ok: false, error: { name: error?.name, code: error?.code, message: error?.message } };
  }
}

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
const pinnedNode = findPinnedNode24();

test("ExperimentalWarning 只发一次（Node 的 emitExperimentalWarning 去重）", () => {
  moduleShim.stripTypeScriptTypes("const a: number = 1");
  moduleShim.stripTypeScriptTypes("const b: number = 2");
  assert.equal(
    experimentalWarnings.length,
    1,
    `两次调用只应警告一次：${JSON.stringify(experimentalWarnings)}`,
  );
  assert.match(experimentalWarnings[0], /stripTypeScriptTypes is an experimental feature/u);
});

test("逐字对照：我们的 stripTypeScriptTypes 与 pinned Node 24.22.3 快照完全一致", () => {
  assert.equal(fixture.generatedBy, "node 24.22.3", "快照必须由仓库钉住的 Node 版本生成");
  assert.deepEqual(
    fixture.cases.map((entry) => entry.name),
    CASES.map((entry) => entry.name),
    "用例清单与快照不同步（改 cases 后要重新生成快照）",
  );
  const actual = CASES.map((entry) => ({
    name: entry.name,
    ...runCase(entry),
  }));
  assert.deepEqual(actual, fixture.cases);
});

test(
  "在线重跑：pinned Node 24 现场执行同一份用例，与快照一致（防止快照被手改）",
  { skip: pinnedNode === undefined ? "仓库里没有 v24 的 node_modules/.bin/node" : false },
  () => {
    const casesUrl = pathToFileURL(join(import.meta.dirname, "strip-typescript-cases.mjs")).href;
    const script = `
      import { stripTypeScriptTypes } from "node:module";
      const { CASES } = await import(${JSON.stringify(casesUrl)});
      const run = ({ code, options }) => {
        const args = options === undefined ? [code] : [code, options];
        try { return { ok: true, value: stripTypeScriptTypes(...args) }; }
        catch (error) { return { ok: false, error: { name: error?.name, code: error?.code, message: error?.message } }; }
      };
      process.stdout.write(JSON.stringify(CASES.map((entry) => ({ name: entry.name, ...run(entry) }))));
    `;
    const child = spawnSync(pinnedNode.path, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(
      child.status,
      0,
      `pinned Node（${pinnedNode.version}）跑对照脚本失败：\n${child.stderr ?? ""}${child.stdout ?? ""}`,
    );
    assert.deepEqual(JSON.parse(child.stdout), fixture.cases);
  },
);

test("PTC 用法：async function 前后缀 + slice(35, -2) 与 pinned Node 一致", () => {
  const prefix = "async function __dsh_program__() {\n";
  const suffix = "\n}";
  const program = "const x: number = 1;\nreturn x;";
  const stripped = moduleShim.stripTypeScriptTypes(prefix + program + suffix);
  const expected = fixture.cases.find((entry) => entry.name === "ptc-program-prefix");
  assert.equal(expected.ok, true);
  assert.equal(stripped, expected.value);
  // dsh-ptc-runtime-node/lib/index.js 的 resolveMode().stripTypes 逐字这样切。
  assert.equal(
    stripped.slice(35, stripped.length - 2),
    expected.value.slice(35, expected.value.length - 2),
  );
});

test("strip/transform 两种模式：transform 支持 enum，strip-only 报不支持的语法", () => {
  assert.match(
    moduleShim.stripTypeScriptTypes("enum E { A, B }\nexport { E };\n", { mode: "transform" }),
    /E\[E\["A"\] = 0\]/u,
  );
  assert.throws(
    () => moduleShim.stripTypeScriptTypes("enum E { A, B }\n"),
    (error) => error?.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" && error?.name === "SyntaxError",
  );
});

test("能力面：process.versions.amaro + process.features.typescript 与 pinned Node 一致", () => {
  const expectedAmaro = process.versions.node.startsWith("24.22.")
    ? process.versions.amaro
    : "1.1.11";
  assert.equal(runtime.process.versions.amaro, expectedAmaro);
  assert.equal(runtime.process.features?.typescript, "strip");
});
