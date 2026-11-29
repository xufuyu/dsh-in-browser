/**
 * 测试侧工具（不改 src）：binding 覆盖 + public builtin smoke 的共享实现。
 * 已注册的 binding 从运行中的运行时拿；引用位置来自 vendor/index.json 的模块边界；
 * 可达性从公开模块图沿 lib 源码的 require 边做 BFS。人读报告：`node test/lib/binding-audit.mjs`。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { assembleRuntime } from "../../src/index.ts";
import { createHostTransport } from "../host-fs.mjs";

/** `test/lib/` → 包根目录（`packages/node-runtime`）。 */
export const PACKAGE_ROOT = join(import.meta.dirname, "..", "..");
export const VENDOR_DIR = join(PACKAGE_ROOT, "vendor");
export const SRC_BINDINGS = join(PACKAGE_ROOT, "src", "bindings.ts");
export const BINDING_ALLOWLIST = join(import.meta.dirname, "..", "binding-allowlist.json");
export const EXPECTED_BUILTIN_FAILURES = join(
  import.meta.dirname,
  "..",
  "expected-builtin-failures.json",
);

/** `internalBinding('x')` / `getInternalBinding('x')`（只认字面量名字）。 */
const BINDING_CALL_SOURCE = String.raw`\b(?:internalBinding|getInternalBinding)\s*\(\s*(['"])([^'"]+)\1\s*\)`;
/** lib 源码里的 `require('x')` 边（Node lib 是 CJS，写法稳定）。 */
const REQUIRE_CALL_SOURCE = String.raw`\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)`;

let cachedAssets;

/** 读 vendor 资产（与浏览器同一份 `index.json` + `node-lib.bundle`）；进程内缓存避免重复读 9.7 MB。 */
export function readVendorAssets() {
  if (cachedAssets === undefined) {
    const index = JSON.parse(readFileSync(join(VENDOR_DIR, "index.json"), "utf8"));
    const bytes = new Uint8Array(readFileSync(join(VENDOR_DIR, "node-lib.bundle")));
    cachedAssets = { index, bytes };
  }
  return cachedAssets;
}

/**
 * 建一个**与生产同构**的运行时：`assembleRuntime`（host transport = 宿主 fs）。
 *
 * 为什么不是裸 `createNodeRuntime`：bootstrap 会把 http/https/zlib/vm/crypto 的替身、
 * child_process 宿主、模块加载器都接上，跟浏览器 Worker 里一致 —— smoke 要测的就是这个
 * "生产配置"下哪些公开内建模块能 require。`platform` 固定 linux（浏览器 runtime 的语义）。
 *
 * 调用方必须 `dispose()`（删临时目录）。
 */
export function createAuditRuntime({ platform = "linux" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dshweb-binding-audit-"));
  writeFileSync(join(dir, "package.json"), "{}");
  const boot = assembleRuntime({
    transport: createHostTransport(),
    assets: readVendorAssets(),
    cwd: dir,
    env: { DSH_HOME: dir, HOME: dir, TMPDIR: dir },
    argv: ["/opt/dsh/bin/dsh", "web"],
    platform,
  });
  return {
    boot,
    runtime: boot.runtime,
    dir,
    dispose() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 公开内建模块的判定：**必须与 `src/index.ts` 的 `publicBuiltins` 过滤保持一致**。 */
export function publicBuiltinIds(bundle) {
  return bundle
    .ids()
    .filter(
      (id) => !id.startsWith("internal/") && !id.startsWith("_") && !id.endsWith("-internal"),
    );
}

/**
 * 扫描 bundle 里所有 `internalBinding('x')` / `getInternalBinding('x')`。
 *
 * @returns Map<name, { name, count, modules: Map<moduleId, { moduleId, count, occurrences: { line, functionName }[] }> }>
 */
export function scanBindingReferences(bundle) {
  const references = new Map();
  for (const moduleId of bundle.ids()) {
    const source = bundle.source(moduleId);
    if (source === undefined) continue;
    const lineStarts = computeLineStarts(source);
    const pattern = new RegExp(BINDING_CALL_SOURCE, "g");
    let match;
    while ((match = pattern.exec(source)) !== null) {
      const name = match[2];
      let entry = references.get(name);
      if (entry === undefined) {
        entry = { name, count: 0, modules: new Map() };
        references.set(name, entry);
      }
      entry.count += 1;
      let moduleEntry = entry.modules.get(moduleId);
      if (moduleEntry === undefined) {
        moduleEntry = { moduleId, count: 0, occurrences: [] };
        entry.modules.set(moduleId, moduleEntry);
      }
      moduleEntry.count += 1;
      moduleEntry.occurrences.push({
        line: lineOf(lineStarts, match.index),
        functionName: enclosingFunctionName(source, match.index),
      });
    }
  }
  return references;
}

/** 每个 lib 模块的 `require('...')` 出边（只保留 bundle 里存在的目标；`node:` 前缀归一化）。 */
export function buildRequireGraph(bundle) {
  const edges = new Map();
  for (const id of bundle.ids()) {
    const source = bundle.source(id);
    const targets = new Set();
    if (source !== undefined) {
      for (const match of source.matchAll(new RegExp(REQUIRE_CALL_SOURCE, "g"))) {
        const specifier = match[2].startsWith("node:") ? match[2].slice("node:".length) : match[2];
        if (bundle.has(specifier)) targets.add(specifier);
      }
    }
    edges.set(id, targets);
  }
  return edges;
}

/**
 * 多源 BFS：每个 lib 模块能被哪些公开根触达。
 *
 * 用"记录全部根"而不是只记第一个：allowlist 的原因里要写清"通过哪些公开入口可达"，
 * 只记第一个根会误导（http2 与 http 都会碰 http_parser，只写一个就漏了）。
 *
 * @returns Map<moduleId, Set<rootId>>（不可达的模块不在 Map 里）
 */
export function computeRootReachability(edges, roots) {
  /** @type {Map<string, Set<string>>} */
  const reachedBy = new Map();
  /** @type {string[]} */
  const queue = [];
  for (const root of roots) {
    if (!edges.has(root)) continue;
    let set = reachedBy.get(root);
    if (set === undefined) {
      set = new Set();
      reachedBy.set(root, set);
    }
    set.add(root);
    queue.push(root);
  }
  // 队列里一个模块可能因"新根加入"被重复入队；数量上限 V*R（392*61），可接受。
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const id = queue[cursor];
    const rootsOfId = reachedBy.get(id);
    if (rootsOfId === undefined) continue;
    for (const next of edges.get(id) ?? []) {
      let set = reachedBy.get(next);
      let changed = false;
      if (set === undefined) {
        set = new Set();
        reachedBy.set(next, set);
        changed = true;
      }
      for (const root of rootsOfId) {
        if (!set.has(root)) {
          set.add(root);
          changed = true;
        }
      }
      if (changed) queue.push(next);
    }
  }
  return reachedBy;
}

/**
 * 每个 lib 模块的"最近公开入口"：从所有公开根做 BFS，取最短距离的根集合。
 *
 * 为什么还要这个（{@link computeRootReachability} 已经能判断可达）：可达报告里如果列出
 * "所有能到达它的公开模块"，几乎每个共享内部模块（internal/util）都会显示 50+ 个入口，
 * 对排查没有信息量。门禁只关心"是否可达"，人读报告关心"从哪个公开模块最近、几跳"。
 *
 * @returns Map<moduleId, { distance: number, roots: Set<rootId> }>
 */
export function computeEntryPoints(edges, roots) {
  /** @type {Map<string, { distance: number, roots: Set<string> }>} */
  const best = new Map();
  for (const root of roots) {
    if (!edges.has(root)) continue;
    /** @type {Map<string, number>} */
    const distance = new Map([[root, 0]]);
    const queue = [root];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const id = queue[cursor];
      const nextDistance = distance.get(id) + 1;
      for (const next of edges.get(id) ?? []) {
        if (distance.has(next)) continue;
        distance.set(next, nextDistance);
        queue.push(next);
      }
    }
    for (const [node, hops] of distance) {
      const entry = best.get(node);
      if (entry === undefined || hops < entry.distance) {
        best.set(node, { distance: hops, roots: new Set([root]) });
      } else if (hops === entry.distance) {
        entry.roots.add(root);
      }
    }
  }
  return best;
}

/**
 * 从 `src/bindings.ts` 静态枚举 **候选** factory 名（只读）。
 *
 * 为什么这么"粗暴"：注册表没有枚举 API，候选只是给"注册未被引用"报表用；多抓到的候选
 * （嵌套对象的键）会被调用方的 `runtime.bindings.has(name)` 过滤掉，不会误报；漏抓才危险，
 * 所以用最宽的 `identifier:` 匹配 —— factory 的键一定以 `name:` 形式出现在源码里。
 * 结束边界用 factories 对象后面第一个 2 空格缩进的 `};`（这个文件只追加 factory，不重排结构）。
 */
export function readRegisteredBindingCandidates(
  bindingsSource = readFileSync(SRC_BINDINGS, "utf8"),
) {
  // 仓库在 Windows 上可能是 CRLF；只做名字枚举，先归一化换行即可（不改文件）。
  const source = bindingsSource.replaceAll("\r\n", "\n");
  const start = source.indexOf("const factories");
  if (start < 0)
    throw new Error(
      "cannot find `const factories` in bindings.ts: static candidate enumeration is broken, update this tool",
    );
  const open = source.indexOf("= {", start);
  if (open < 0) throw new Error("cannot find the factories object start `= {` in bindings.ts");
  const end = source.indexOf("\n  };\n", open);
  if (end < 0) throw new Error("cannot find the factories object end `  };` in bindings.ts");
  const region = source.slice(open, end);
  if (region.length < 1000)
    throw new Error(
      `factories region is suspiciously small (${String(region.length)} chars); static candidate enumeration is broken`,
    );
  const names = new Set();
  for (const match of region.matchAll(/([A-Za-z_$][\w$]*)\s*:/g)) names.add(match[1]);
  return [...names];
}

/**
 * 汇总 binding 覆盖报告（不写文件、不 assert；门禁在 `binding-coverage.test.mjs`）。
 *
 * @returns {{
 *   bundleVersion: string, moduleCount: number,
 *   publicIds: string[], references: Map<string, any>,
 *   registered: Set<string>, referencedNames: string[],
 *   registeredAndReferenced: string[], missing: any[], registeredUnreferenced: string[],
 * }}
 */
export function buildBindingReport(bundle, runtime) {
  const references = scanBindingReferences(bundle);
  const graph = buildRequireGraph(bundle);
  const publicIds = publicBuiltinIds(bundle);
  const reachedBy = computeRootReachability(graph, publicIds);
  const entryPoints = computeEntryPoints(graph, publicIds);

  // 运行时真值：`has()` 是唯一权威。候选 = 静态 factory 键 ∪ 扫描到的名字（防御静态解析漏项）。
  const registered = new Set();
  for (const name of readRegisteredBindingCandidates()) {
    if (runtime.bindings.has(name)) registered.add(name);
  }
  for (const name of references.keys()) {
    if (runtime.bindings.has(name)) registered.add(name);
  }

  const referencedNames = [...references.keys()].sort();
  const registeredAndReferenced = referencedNames.filter((name) => registered.has(name));
  const missing = referencedNames
    .filter((name) => !registered.has(name))
    .map((name) => {
      const entry = references.get(name);
      const modules = [...entry.modules.values()]
        .map((moduleEntry) => {
          const roots = reachedBy.get(moduleEntry.moduleId);
          const entryPoint = entryPoints.get(moduleEntry.moduleId);
          return {
            moduleId: moduleEntry.moduleId,
            count: moduleEntry.count,
            functions: [
              ...new Set(
                moduleEntry.occurrences
                  .map((occurrence) => occurrence.functionName)
                  .filter(Boolean),
              ),
            ],
            lines: moduleEntry.occurrences.map((occurrence) => occurrence.line),
            reachable: roots !== undefined,
            publicRoots: roots === undefined ? [] : [...roots].sort(),
            entryDistance: entryPoint === undefined ? null : entryPoint.distance,
            entryRoots: entryPoint === undefined ? [] : [...entryPoint.roots].sort(),
          };
        })
        .sort(
          (left, right) => right.count - left.count || left.moduleId.localeCompare(right.moduleId),
        );
      const reachedFrom = [
        ...new Set(
          modules.filter((module) => module.reachable).flatMap((module) => module.entryRoots),
        ),
      ].sort();
      return {
        name,
        count: entry.count,
        modules,
        reachable: modules.some((module) => module.reachable),
        reachedFrom,
      };
    });
  const registeredUnreferenced = [...registered].filter((name) => !references.has(name)).sort();

  return {
    bundleVersion: bundle.version,
    moduleCount: bundle.count,
    publicIds,
    references,
    registered,
    referencedNames,
    registeredAndReferenced,
    missing,
    registeredUnreferenced,
  };
}

/** 等宽表格（只用于人读报告；行是 string[]）。 */
export function formatTable(headers, rows) {
  const widths = headers.map((header, index) =>
    Math.max(displayWidth(header), ...rows.map((row) => displayWidth(row[index] ?? ""))),
  );
  const formatRow = (row) =>
    row
      .map((cell, index) => padEnd(cell ?? "", widths[index]))
      .join("  ")
      .trimEnd();
  return [
    formatRow(headers),
    formatRow(widths.map((width) => "─".repeat(width))),
    ...rows.map(formatRow),
  ];
}

function displayWidth(text) {
  // 只考虑 ASCII/中文两种宽度；报告是人读的，不追求和终端完全对齐。
  let width = 0;
  for (const character of String(text)) width += /[\u2E80-\uFFEF]/u.test(character) ? 2 : 1;
  return width;
}

function padEnd(text, width) {
  const padding = width - displayWidth(text);
  return padding > 0 ? `${text}${" ".repeat(padding)}` : String(text);
}

/** 三张表（人读，CLI 用）。 */
export function bindingReportTables(report) {
  const registeredTable = formatTable(
    ["registered binding", "refs", "lib modules"],
    report.registeredAndReferenced.map((name) => {
      const entry = report.references.get(name);
      return [name, String(entry.count), String(entry.modules.size)];
    }),
  );
  const missingRows = [];
  for (const missing of report.missing) {
    for (const moduleEntry of missing.modules) {
      missingRows.push([
        moduleEntry.reachable ? "reachable" : "unreachable",
        missing.name,
        moduleEntry.moduleId,
        String(moduleEntry.count),
        moduleEntry.functions.slice(0, 2).join(", ") || "(module top level)",
        formatEntryPoint(moduleEntry),
      ]);
    }
  }
  const missingTable = formatTable(
    [
      "reachability",
      "missing binding",
      "referencing lib modules",
      "refs",
      "nearby function (approx)",
      "nearest public entry (hops)",
    ],
    missingRows,
  );
  const unreferencedTable = formatTable(
    ["registered but unreferenced"],
    report.registeredUnreferenced.map((name) => [name]),
  );
  return { registeredTable, missingTable, unreferencedTable };
}

function formatRoots(roots) {
  if (roots.length === 0) return "—";
  return roots.length <= 4
    ? roots.join(",")
    : `${roots.slice(0, 3).join(",")} +${String(roots.length - 3)} more`;
}

function formatEntryPoint(moduleEntry) {
  if (!moduleEntry.reachable) return "—";
  return `${formatRoots(moduleEntry.entryRoots)} (${String(moduleEntry.entryDistance)} hops)`;
}

/** 三张表的紧凑文本行（测试 stdout 打印用；CLI 用 {@link bindingReportTables} 的宽表）。 */
export function bindingReportLines(report) {
  const reachableMissing = report.missing.filter((missing) => missing.reachable);
  const lines = [
    `table 1: registered and referenced by bundle (${String(report.registeredAndReferenced.length)}): ${report.registeredAndReferenced.join(", ") || "(none)"}`,
  ];
  lines.push(
    `table 2: referenced but missing (${String(report.missing.length)}, publicly reachable ${String(reachableMissing.length)}):`,
  );
  for (const missing of report.missing) {
    const modules = missing.modules
      .map((moduleEntry) =>
        moduleEntry.reachable
          ? `${moduleEntry.moduleId}->${formatEntryPoint(moduleEntry)}`
          : `${moduleEntry.moduleId}(unreachable)`,
      )
      .join(", ");
    lines.push(
      `  ${missing.reachable ? "reachable" : "unreachable"}  ${missing.name}  <- ${modules}`,
    );
  }
  lines.push(
    `table 3: registered but unreferenced (${String(report.registeredUnreferenced.length)}): ${report.registeredUnreferenced.join(", ") || "(none)"}`,
  );
  return lines;
}

/**
 * 公开内建模块 smoke：遍历 `module.builtinModules`（运行时自己的列表）与 bundle 里 `_` 开头的
 * 可 require 模块（`_http_common` 等），逐个 `require`（裸名 + `node:` 形式都试）。
 * 失败必须在全新运行时里隔离复核：共享运行时里的全局副作用会污染错误码与原因。
 * 只证明"能加载"，不证明"能用"。
 *
 * @param {any} bundle
 * @param {any} runtime 共享运行时（调用方负责 dispose）
 * @param {{ freshRuntime?: () => { runtime: any, dispose: () => void } }} [options]
 */
export function smokePublicBuiltins(bundle, runtime, options = {}) {
  const createFresh = options.freshRuntime ?? (() => createAuditRuntime());
  const moduleShim = runtime.require("node:module");
  const builtinModules = [...moduleShim.builtinModules].sort();
  const privateBuiltinIds = bundle
    .ids()
    .filter((id) => id.startsWith("_") && !id.startsWith("internal/") && !id.endsWith("-internal"))
    .sort();
  const ids = [...new Set([...builtinModules, ...privateBuiltinIds])].sort();

  const results = [];
  for (const id of ids) {
    const forms = id.startsWith("node:") ? [id] : [id, `node:${id}`];
    const failures = [];
    for (const form of forms) {
      try {
        runtime.require(form);
      } catch (error) {
        failures.push({ form, ...describeError(error) });
        // 失败后不试 `node:` 形式：它归一化到同一个模块，重试只会重复半执行的副作用。
        break;
      }
    }
    results.push({
      id,
      listedByRuntime: builtinModules.includes(id),
      forms,
      ok: failures.length === 0,
      failure: failures[0],
      sharedFailure: failures[0],
      verifiedInFreshRuntime: false,
      collateral: false,
    });
  }

  // 隔离验证所有失败：结论以全新运行时为准。
  for (const result of results) {
    if (result.ok) continue;
    const fresh = createFresh();
    try {
      try {
        fresh.runtime.require(result.failure.form);
        // 共享运行时里失败、隔离后通过 = 顺序/全局污染，不是模块本身不可加载。
        result.ok = true;
        result.collateral = true;
        result.failure = undefined;
      } catch (error) {
        result.failure = { form: result.failure.form, ...describeError(error) };
      }
      result.verifiedInFreshRuntime = true;
    } finally {
      fresh.dispose();
    }
  }

  return { builtinModules, privateBuiltinIds, ids, results };
}

/** 错误 → 结构化字段（code/message；不吞原始错误）。 */
export function describeError(error) {
  if (error instanceof Error) {
    const code = typeof error.code === "string" ? error.code : undefined;
    return { name: error.name, code, message: `${error.message}` };
  }
  return { name: typeof error, code: undefined, message: String(error) };
}

export function readBindingAllowlist() {
  const raw = JSON.parse(readFileSync(BINDING_ALLOWLIST, "utf8"));
  const entries = Array.isArray(raw.allowlist) ? raw.allowlist : [];
  const byBinding = new Map(entries.map((entry) => [entry.binding, entry]));
  return { raw, entries, byBinding };
}

export function readExpectedBuiltinFailures() {
  const raw = JSON.parse(readFileSync(EXPECTED_BUILTIN_FAILURES, "utf8"));
  const entries = Array.isArray(raw.expectedFailures) ? raw.expectedFailures : [];
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return { raw, entries, byId };
}

/**
 * 校验 expected-builtin-failures 的每条记录 vs 实际 smoke 结果，返回问题清单（门禁用）：
 * 实际失败必须被解释；条目通过 → XPASS 提示（只提示，不拦 CI）。
 */
export function checkExpectedBuiltinFailures(smoke, expected) {
  const problems = [];
  const stale = [];
  const seen = new Set();
  for (const entry of expected.entries) {
    const reasons = [];
    if (typeof entry.id !== "string" || entry.id.length === 0) reasons.push("缺少 id");
    if (typeof entry.reason !== "string" || entry.reason.trim().length === 0)
      reasons.push("缺少一行原因");
    else if (entry.reason.includes("\n")) reasons.push("reason 必须是单行");
    if (entry.code !== null && typeof entry.code !== "string")
      reasons.push("code 必须是字符串或 null");
    if (entry.code === null && typeof entry.match !== "string")
      reasons.push("code=null 时必须给 match 正则");
    if (typeof entry.match === "string") {
      try {
        new RegExp(entry.match);
      } catch {
        reasons.push(`match 不是合法正则：${entry.match}`);
      }
    }
    if (reasons.length > 0)
      problems.push(
        `expected-builtin-failures.json 的 ${String(entry.id)} 记录不合法：${reasons.join("；")}`,
      );
  }
  for (const result of smoke.results) {
    if (result.ok) continue;
    const entry = expected.byId.get(result.id);
    if (entry === undefined) {
      problems.push(
        `未解释的 require 失败：${result.id} [${result.failure.code ?? result.failure.name}] ` +
          `${String(result.failure.message).split("\n")[0]}（原因写进 test/expected-builtin-failures.json）`,
      );
      continue;
    }
    seen.add(result.id);
    if (entry.code !== undefined && entry.code !== null && result.failure.code !== entry.code) {
      problems.push(
        `已知失败 ${result.id} 的错误码漂移：期望 ${entry.code}，实际 ${String(result.failure.code)}`,
      );
    }
    if (typeof entry.match === "string" && !new RegExp(entry.match).test(result.failure.message)) {
      problems.push(
        `已知失败 ${result.id} 的原因漂移：消息不匹配 /${entry.match}/ —— ${String(result.failure.message).split("\n")[0]}`,
      );
    }
    if (
      typeof entry.inBuiltinModules === "boolean" &&
      entry.inBuiltinModules !== result.listedByRuntime
    ) {
      problems.push(
        `已知失败 ${result.id} 的 inBuiltinModules 字段已过期（实际 ${String(result.listedByRuntime)}）`,
      );
    }
  }
  for (const entry of expected.entries) {
    if (seen.has(entry.id)) continue;
    const result = smoke.results.find((candidate) => candidate.id === entry.id);
    if (result === undefined) {
      problems.push(
        `expected-builtin-failures.json 里的 ${String(entry.id)} 不在 smoke 集合中（模块名写错或已从 bundle 移除）`,
      );
    } else if (result.ok) {
      stale.push(
        `XPASS：${entry.id} 现在能 require 了（${result.verifiedInFreshRuntime ? "隔离运行时" : "共享运行时"}）—— 删除 expected-builtin-failures.json 里的该条`,
      );
    }
  }
  for (const result of smoke.results) {
    if (result.collateral) {
      problems.push(
        `共享运行时顺序污染：${result.id} 在共享运行时失败、隔离运行时通过；` +
          `smoke 结论按通过处理，但说明前面加载的模块留下了副作用（请排查）`,
      );
    }
  }
  return { problems, stale };
}

/* ─────────────────────────────── 内部工具 ─────────────────────────────── */

function computeLineStarts(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineOf(lineStarts, offset) {
  // 找到最后一个 <= offset 的行首（二分）。
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (lineStarts[middle] <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

/** 出现位置"附近"的函数名：只是排查用的近似值，不参与门禁判定。 */
const FUNCTION_PATTERNS = [
  /(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g,
  /(?:^|\n)\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\()/g,
  /(?:^|\n)\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?(?:function\b|\()/g,
  /(?:^|\n)\s{2,}(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/g,
];
const NON_FUNCTION_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "with",
  "return",
  "typeof",
  "new",
  "await",
  "else",
  "do",
  "try",
  "delete",
  "void",
  "in",
  "of",
  "instanceof",
  "yield",
  "super",
  "this",
]);

function enclosingFunctionName(source, offset) {
  // 只回看 12 KB：Node lib 的函数都不会这么长；避免每个引用都扫全文。
  const window = source.slice(Math.max(0, offset - 12_288), offset);
  let bestIndex = -1;
  let name;
  for (const pattern of FUNCTION_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(window)) !== null) {
      const candidate = match[1];
      if (NON_FUNCTION_KEYWORDS.has(candidate)) continue;
      if (match.index <= bestIndex) continue;
      bestIndex = match.index;
      name = candidate;
    }
  }
  return name;
}

/** 直接运行（`node test/lib/binding-audit.mjs`）时打印三张表 + builtin smoke 失败表，供人看快照。 */
async function main() {
  const { runtime, dispose } = createAuditRuntime();
  try {
    const report = buildBindingReport(runtime.bundle, runtime);
    const { registeredTable, missingTable, unreferencedTable } = bindingReportTables(report);
    const reachableMissing = report.missing.filter((missing) => missing.reachable);
    console.log(
      `# binding coverage audit (Node lib ${report.bundleVersion} / ${String(report.moduleCount)} builtin modules)\n`,
    );
    console.log(`scanned binding names: ${String(report.referencedNames.length)}`);
    console.log(
      `registered at runtime (of which referenced by the bundle): ${String(report.registered.size)} (${String(report.registeredAndReferenced.length)})`,
    );
    console.log(
      `referenced but missing: ${String(report.missing.length)} (of which publicly reachable: ${String(reachableMissing.length)})`,
    );
    console.log(
      `registered but unreferenced by the bundle: ${String(report.registeredUnreferenced.length)}\n`,
    );
    console.log("## table 1: registered and referenced by the bundle\n");
    console.log(registeredTable.join("\n"));
    console.log(
      "\n## table 2: referenced but missing (grouped by lib module; reachability = reachable from public modules)\n",
    );
    console.log(missingTable.length === 1 ? "(none)" : missingTable.join("\n"));
    console.log("\n## table 3: registered but unreferenced by the bundle\n");
    console.log(unreferencedTable.length === 1 ? "(none)" : unreferencedTable.join("\n"));

    const smoke = smokePublicBuiltins(runtime.bundle, runtime);
    const failed = smoke.results.filter((result) => !result.ok);
    console.log(
      `\n# public builtin smoke (${String(smoke.ids.length)}: builtinModules ${String(smoke.builtinModules.length)} + private "_*" ${String(smoke.privateBuiltinIds.length)})\n`,
    );
    console.log(`require failures: ${String(failed.length)}`);
    for (const result of failed) {
      console.log(
        `  FAIL ${result.id}${result.listedByRuntime ? "" : " (absent from module.builtinModules)"}  ` +
          `[${result.failure.code ?? result.failure.name}] ${String(result.failure.message).split("\n")[0]}`,
      );
    }
    if (failed.length === 0) console.log("(none: every public builtin module loads)");
  } finally {
    dispose();
  }
}

async function realpathSafe(path) {
  const { realpathSync } = await import("node:fs");
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === (await realpathSafe(process.argv[1]));
if (invokedDirectly) await main();
