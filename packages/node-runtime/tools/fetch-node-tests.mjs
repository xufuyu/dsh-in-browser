/**
 * 从 nodejs/node 原样 vendor 上游测试文件（网络只在 fetch 期；`--check` 可离线校验）。
 * 按 `test/upstream/manifest.json` 里 `source === "vendored"` 的条目 sparse checkout，
 * 逐字节拷贝文件、真 test/common、fixtures 与 LICENSE，并生成 vendored-manifest.json 与
 * PROVENANCE.md；强制 `core.autocrlf=false`，否则 sha256 不可复现。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, "..");
const UPSTREAM_DIR = join(PKG, "test", "upstream");
const MANIFEST_PATH = join(UPSTREAM_DIR, "manifest.json");
const DEFAULT_DEST = join(UPSTREAM_DIR, "vendored");

/** 每次 vendor 都拷贝的目录/文件（不逐条列在 manifest 里）。 */
const ALWAYS_COPY = [
  // 真 test/common：vendored 用例的 `require('../common')` / `require('../common/tmpdir')` 等
  // 直接命中上游原文件（harness 只把 `../common` 换成带 tracker 账本的适配层，见 README）。
  "test/common",
];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function parseArgs(argv) {
  const options = {
    fresh: false,
    check: false,
    ref: undefined,
    dest: DEFAULT_DEST,
    cache: join(tmpdir(), "dshweb-node-vendor-cache"),
  };
  for (const arg of argv) {
    if (arg === "--fresh") options.fresh = true;
    else if (arg === "--check") options.check = true;
    else if (arg.startsWith("--ref=")) options.ref = arg.slice("--ref=".length);
    else if (arg.startsWith("--dest=")) options.dest = resolve(arg.slice("--dest=".length));
    else if (arg.startsWith("--cache=")) options.cache = resolve(arg.slice("--cache=".length));
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node fetch-node-tests.mjs [--fresh] [--check] [--ref=<tag>] [--dest=<dir>] [--cache=<dir>]",
      );
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return options;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (exit ${String(result.status)}):\n${result.stderr ?? ""}`,
    );
  }
  return result.stdout ?? "";
}

function loadManifest() {
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
}

/** vendored 条目：{ upstreamPath, tier, fixtures, ... } */
function vendoredEntries(manifest) {
  const entries = manifest.files.filter((entry) => entry.source === "vendored");
  if (entries.length === 0) throw new Error("manifest.json has no entries with source=vendored");
  return entries;
}

function upstreamMeta(manifest) {
  const meta = manifest.sources?.vendored?.upstream;
  if (meta === undefined)
    throw new Error("manifest.json is missing sources.vendored.upstream (repository/ref/commit)");
  for (const key of ["repository", "ref", "commit"]) {
    if (typeof meta[key] !== "string" || meta[key] === "")
      throw new Error(`sources.vendored.upstream.${key} is missing`);
  }
  return meta;
}

/** 复制目录（逐字节；调用方保证目标不存在或已清空）。 */
function copyDirectory(source, destination) {
  mkdirSync(destination, { recursive: true });
  for (const item of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, item.name);
    const to = join(destination, item.name);
    if (item.isDirectory()) copyDirectory(from, to);
    else if (item.isFile()) writeFileSync(to, readFileSync(from));
    else if (item.isSymbolicLink()) console.warn(`[fetch] skipping symlink: ${from}`);
  }
}

/** 复制单文件（目标目录自动创建）。 */
function copyFile(source, destination) {
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, readFileSync(source));
}

/** fixtures 条目可以是文件或目录（相对 test/fixtures）。 */
function copyFixture(sourceRoot, destRoot, name) {
  const source = join(sourceRoot, name);
  const destination = join(destRoot, name);
  if (!existsSync(source))
    throw new Error(
      `fixture not found: ${source} (manifest fixtures entry is wrong or the file was removed upstream)`,
    );
  if (statSync(source).isDirectory()) copyDirectory(source, destination);
  else copyFile(source, destination);
}

/**
 * 确保缓存里有指定 commit 的 sparse checkout。
 * 缓存命中条件：目录存在 + `rev-parse HEAD` 等于期望 commit + `git status --porcelain` 干净
 * （干净说明工作区字节与 index 一致，没有被 autocrlf 之类的过滤器改过）。
 */
function ensureCheckout(options, meta) {
  const checkout = join(options.cache, meta.commit);
  const isValid = () => {
    if (!existsSync(join(checkout, ".git"))) return false;
    try {
      const head = run("git", ["-C", checkout, "rev-parse", "HEAD"]).trim();
      if (head !== meta.commit) return false;
      const sparse = run("git", ["-C", checkout, "config", "core.sparseCheckout"]).trim();
      if (sparse !== "true") return false;
      // 稀疏 checkout 下 `git status --porcelain` 只报工作区里定义过的路径；非空 = 字节被改过。
      return run("git", ["-C", checkout, "status", "--porcelain"]).trim() === "";
    } catch {
      return false;
    }
  };

  if (options.fresh || !isValid()) {
    rmSync(checkout, { recursive: true, force: true });
    mkdirSync(options.cache, { recursive: true });
    console.log(
      `[fetch] sparse clone ${meta.repository} @ ${meta.ref} (${meta.commit}) -> ${checkout}`,
    );
    run("git", [
      "-c",
      "core.autocrlf=false",
      "clone",
      "--config",
      "core.autocrlf=false",
      "--config",
      "core.eol=lf",
      "--filter=blob:none",
      "--sparse",
      "--depth",
      "1",
      "--branch",
      meta.ref,
      meta.repository,
      checkout,
    ]);
    run("git", [
      "-C",
      checkout,
      "sparse-checkout",
      "set",
      "test/parallel",
      "test/common",
      "test/fixtures",
    ]);
  } else {
    console.log(`[fetch] reusing cached checkout: ${checkout}`);
  }

  const head = run("git", ["-C", checkout, "rev-parse", "HEAD"]).trim();
  if (head !== meta.commit) {
    throw new Error(
      `upstream HEAD does not match the manifest: expected ${meta.commit}, got ${head}.\n` +
        `To upgrade the Node version, update sources.vendored.upstream in manifest.json and run again;` +
        ` this run does not modify any vendored file.`,
    );
  }
  const dirty = run("git", ["-C", checkout, "status", "--porcelain"]).trim();
  if (dirty !== "") {
    throw new Error(
      `cached checkout worktree is dirty (possibly rewritten by autocrlf):\n${dirty}\nre-clone with --fresh.`,
    );
  }
  return { checkout, meta };
}

/** 用 git 校验拷贝出来的文件与上游 blob 完全一致（直接比上游存储的 blob 哈希，不只是 sha256）。 */
function verifyAgainstGit(checkout, dest, copied) {
  const expected = new Map();
  for (const line of run("git", ["-C", checkout, "ls-tree", "-r", "HEAD"]).split("\n")) {
    if (line === "") continue;
    const match = /^\d+ \w+ ([0-9a-f]+)\t(.+)$/u.exec(line);
    if (match === null) continue;
    expected.set(match[2], match[1]);
  }
  const hashes = run("git", ["-C", checkout, "hash-object", "--no-filters", "--stdin-paths"], {
    input: copied.map((item) => join(dest, item.path).replaceAll("\\", "/")).join("\n") + "\n",
  })
    .split("\n")
    .slice(0, copied.length);
  const mismatches = [];
  copied.forEach((item, index) => {
    const actual = hashes[index];
    const want = expected.get(item.repoRelative);
    if (want === undefined)
      mismatches.push(`${item.repoRelative} (not present in upstream ls-tree)`);
    else if (actual !== want)
      mismatches.push(`${item.repoRelative} (upstream blob ${want}, copied ${String(actual)})`);
  });
  if (mismatches.length > 0) {
    throw new Error(`copied files do not match upstream blobs:\n  - ${mismatches.join("\n  - ")}`);
  }
  return copied.length;
}

function buildProvenance(meta, summary) {
  const { copied, fetchedAt } = summary;
  const files = copied.map((item) => item.path).sort();
  const testFiles = files.filter((path) => path.startsWith("test/parallel/"));
  return `# vendored 上游测试 · 来源与裁剪规则

**这个目录里的文件不是手写的，也不要在测试里改它们**：它们逐字节来自 nodejs/node。
重新生成用 \`node packages/node-runtime/tools/fetch-node-tests.mjs\`（fetch 期联网，测试期离线）。

## 来源

| 项 | 值 |
| --- | --- |
| 仓库 | ${meta.repository} |
| ref（tag/分支） | \`${meta.ref}\` |
| commit SHA | \`${meta.commit}\` |
| Node 版本 | ${meta.nodeVersion ?? meta.ref.replace(/^v/u, "")} |
| 许可 | ${meta.license ?? "MIT"}（Node.js contributors；原文见同目录 \`LICENSE\`） |
| 生成时间（UTC） | ${fetchedAt} |

## 取了什么

- \`test/parallel/*.js\`：${testFiles.length} 个文件，清单见 \`vendored-manifest.json\` 与
  \`test/upstream/manifest.json\` 里 \`source: "vendored"\` 的条目（逐条声明 tier/fixtures）。
- \`test/common/**\`：**整份上游文件**（${files.filter((path) => path.startsWith("test/common/")).length} 个）。
  vendored 用例的 \`require('../common')\`、\`require('../common/tmpdir')\`、\`require('../common/fixtures')\`
  都命中真文件；harness 只在加载 \`../common\` 入口时套一层替身适配（见
  \`test/upstream/common-vendored-adapter.js\`，差异写在那里）。
- \`test/fixtures/**\`：只拷 manifest 条目显式声明的 fixture（当前 ${files.filter((path) => path.startsWith("test/fixtures/")).length} 个文件），
  其余 fixture 不 vendor（上游 fixtures 全量约 44 MB，超出预算）。
- \`LICENSE\`：上游全文。

## 裁剪规则

1. 只取 **纯 JS / 无宿主依赖** 的用例：不取需要 \`--expose-internals\`、native syntax、
   gc flags、子进程、Worker、真网络 server 的文件。带 \`// Flags:\` 的文件一律不 vendor。
2. \`test/fixtures\` 按条目声明裁剪，不整目录拷贝。
3. 文件内容 **零修改**：不替换路径、不改 require、不加注释。任何 harness 差异只能落在
   \`test/upstream/\` 下的 runner/adapter，不能改这个目录里的字节（\`--check\` 会校验 sha256）。

## 复现 / 校验

\`\`\`bash
# fetch（需要网络；git sparse checkout 固定到上面那个 SHA）
pnpm --filter @dshweb/node-runtime fetch:node-tests

# 离线校验已 vendor 的文件没有漂移（CI 可用）
pnpm --filter @dshweb/node-runtime fetch:node-tests:check
\`\`\`

## 注意

- 上游测试按 Node 自己的 test runner 语义写（进程退出即通过、\`common.mustCall\` 在 exit 时结算），
  harness 用适配层模拟这部分（不算上游文件的一部分）。
- 本目录的用途是"给我们的运行时当回归集"，不是给宿主 Node 跑的。宿主回归要用仓库钉住的
  Node 24（\`node_modules/.bin/node\`），否则 \`util.inspect\` 等跨版本差异会把断言本身当成 bug。
`;
}

function writeVendoredManifest(dest, meta, summary) {
  const files = summary.copied
    .map((item) => ({
      path: item.path,
      bytes: item.bytes,
      sha256: item.sha256,
      ...(item.repoRelative === undefined ? {} : { upstreamPath: item.repoRelative }),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const payload = {
    $comment:
      "由 tools/fetch-node-tests.mjs 生成，勿手改。files[].sha256 用于离线校验；upstreamPath 才能对回上游仓库路径。",
    upstream: {
      repository: meta.repository,
      ref: meta.ref,
      commit: meta.commit,
      nodeVersion: meta.nodeVersion,
      license: meta.license ?? "MIT",
    },
    generatedAt: summary.fetchedAt,
    totals: { files: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0) },
    files,
  };
  writeFileSync(
    join(dest, "vendored-manifest.json"),
    `${JSON.stringify(payload, null, 2)}\n`,
    "utf8",
  );
  return payload;
}

/** --check：不联网，只校验 vendored 目录 vs vendored-manifest.json vs manifest.json。 */
function runCheck(options, manifest, meta) {
  const recordedPath = join(options.dest, "vendored-manifest.json");
  if (!existsSync(recordedPath)) {
    console.error(`[check] missing ${recordedPath}; run fetch first`);
    process.exit(1);
  }
  const recorded = JSON.parse(readFileSync(recordedPath, "utf8"));
  const problems = [];
  if (recorded.upstream?.commit !== meta.commit) {
    problems.push(
      `commit drift: vendored-manifest=${String(recorded.upstream?.commit)} manifest.json=${meta.commit}`,
    );
  }
  const recordedFiles = new Map(recorded.files.map((file) => [file.path, file]));
  const entries = vendoredEntries(manifest);
  for (const entry of entries) {
    if (!recordedFiles.has(entry.upstreamPath))
      problems.push(
        `${entry.upstreamPath} from manifest is not vendored (absent from vendored-manifest.json)`,
      );
  }
  const actualFiles = listFiles(options.dest).filter(
    (relative) => relative !== "vendored-manifest.json" && relative !== "PROVENANCE.md",
  );
  const actualSet = new Set(actualFiles);
  for (const file of recorded.files) {
    if (!actualSet.has(file.path))
      problems.push(`missing file (recorded but not on disk): ${file.path}`);
  }
  for (const relative of actualFiles) {
    const recordedFile = recordedFiles.get(relative);
    if (recordedFile === undefined) {
      problems.push(`unexpected file (absent from vendored-manifest.json): ${relative}`);
      continue;
    }
    const bytes = readFileSync(join(options.dest, relative));
    if (bytes.length !== recordedFile.bytes)
      problems.push(
        `size mismatch: ${relative} (recorded ${String(recordedFile.bytes)}, actual ${String(bytes.length)})`,
      );
    else if (sha256(bytes) !== recordedFile.sha256) problems.push(`sha256 mismatch: ${relative}`);
  }
  if (problems.length > 0) {
    console.error(`[check] found ${String(problems.length)} drift(s):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(
    `[check] OK: ${String(actualFiles.length)} files match vendored-manifest.json` +
      ` (commit ${meta.commit.slice(0, 12)}, ${String(recorded.files.length)} records)`,
  );
}

/** 列出目录下所有文件（相对 dest 的 posix 路径）。 */
function listFiles(root, prefix = "") {
  const files = [];
  for (const item of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix === "" ? item.name : `${prefix}/${item.name}`;
    if (item.isDirectory()) files.push(...listFiles(root, relative));
    else if (item.isFile()) files.push(relative);
    else console.warn(`[fetch] skipping non-regular file: ${relative}`);
  }
  return files;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const manifest = loadManifest();
  const meta = upstreamMeta(manifest);
  const entries = vendoredEntries(manifest);
  const ref = options.ref ?? meta.ref;

  if (options.check) {
    runCheck(options, manifest, { ...meta, ref });
    return;
  }
  if (options.ref !== undefined && options.ref !== meta.ref) {
    throw new Error(
      `--ref=${options.ref} does not match ${meta.ref} in manifest.json: upgrading the Node version ` +
        "requires updating the commit and each entry's tier/expectations; edit manifest.json and run again " +
        "(this script never edits the manifest).",
    );
  }

  const { checkout } = ensureCheckout(options, meta);
  const fetchedAt = new Date().toISOString().replace(/\.\d{3}Z$/u, "Z");

  // 目标目录每次全量重建：这样"删掉某个用例"会真的从 vendored/ 消失，不会留下过期文件。
  rmSync(options.dest, { recursive: true, force: true });
  mkdirSync(options.dest, { recursive: true });

  for (const directory of ALWAYS_COPY) {
    copyDirectory(join(checkout, directory), join(options.dest, directory));
  }
  copyFile(join(checkout, "LICENSE"), join(options.dest, "LICENSE"));

  const fixtures = new Set();
  for (const entry of entries) {
    const relative = entry.upstreamPath;
    if (typeof relative !== "string" || !relative.startsWith("test/parallel/")) {
      throw new Error(
        `vendored entries only support test/parallel/ as upstreamPath: ${String(relative)}`,
      );
    }
    copyFile(join(checkout, relative), join(options.dest, relative));
    for (const fixture of entry.fixtures ?? []) fixtures.add(fixture);
  }
  for (const fixture of [...fixtures].sort()) {
    copyFixture(join(checkout, "test/fixtures"), join(options.dest, "test/fixtures"), fixture);
  }

  // vendored/ 里的每个文件都能对回上游路径（test/common、test/parallel、test/fixtures、LICENSE），
  // 所以全部逐字节校验，不只是用例文件。
  const copied = listFiles(options.dest).map((path) => {
    const bytes = readFileSync(join(options.dest, path));
    return { path, bytes: bytes.length, sha256: sha256(bytes), repoRelative: path };
  });
  const verified = verifyAgainstGit(checkout, options.dest, copied);
  const vendoredManifest = writeVendoredManifest(
    options.dest,
    { ...meta, ref },
    { copied, fetchedAt },
  );
  writeFileSync(
    join(options.dest, "PROVENANCE.md"),
    buildProvenance(
      { ...meta, ref, nodeVersion: meta.nodeVersion ?? ref.replace(/^v/u, "") },
      { copied: vendoredManifest.files, fetchedAt },
    ),
    "utf8",
  );

  const parallelCount = copied.filter((file) => file.path.startsWith("test/parallel/")).length;
  const fixtureCount = copied.filter((file) => file.path.startsWith("test/fixtures/")).length;
  const totalBytes = copied.reduce((sum, file) => sum + file.bytes, 0);
  console.log(
    `[fetch] done: ${String(copied.length)} files / ${String(totalBytes)} bytes` +
      ` (parallel ${String(parallelCount)} / fixtures ${String(fixtureCount)} / common+LICENSE ${String(copied.length - parallelCount - fixtureCount)})` +
      ` · byte-verified ${String(verified)} upstream blobs`,
  );
  console.log(`[fetch] vendored -> ${options.dest}`);
}

try {
  main();
} catch (error) {
  console.error("[fetch] failed:", error.message ?? error);
  process.exit(1);
}
