/**
 * 门禁：vendor bundle 的 binding 引用 × 运行时注册表 × 公开模块可达性。
 * 缺失且能被公开内建模块触达的 binding 必须在 `test/binding-allowlist.json` 里写明原因，否则失败。
 * 修好后删行；不可达/已注册的 allowlist 行只报 XPASS。数据来源见 `test/lib/binding-audit.mjs`。
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import {
  bindingReportLines,
  buildBindingReport,
  createAuditRuntime,
  publicBuiltinIds,
  readBindingAllowlist,
} from "./lib/binding-audit.mjs";

// 整个文件共用一个运行时（约 0.2 s；两个用例都只读它）。
const audited = createAuditRuntime();
after(() => audited.dispose());
const bundle = audited.runtime.bundle;
const report = buildBindingReport(bundle, audited.runtime);
const allowlist = readBindingAllowlist();

/** 已知必须被扫描到的名字：bundle 格式/扫描逻辑退化时让门禁显式失败，而不是"真空通过"。 */
const KNOWN_REFERENCED = [
  "buffer",
  "builtins",
  "cares_wrap",
  "config",
  "crypto",
  "errors",
  "fs",
  "http_parser",
  "stream_wrap",
  "util",
];

test("扫描底座：bundle 边界、binding 引用、公开模块图都拿得到（防门禁真空）", () => {
  // vendor bundle 形状
  assert.match(report.bundleVersion, /^\d+\.\d+\.\d+$/u);
  assert.ok(
    report.moduleCount >= 380,
    `vendor bundle 只有 ${String(report.moduleCount)} 个内建模块，疑似损坏`,
  );
  assert.equal(bundle.count, bundle.ids().length);

  // 运行时注册表：可调用函数 + has()；factories 是闭包，没有枚举 API（所以表 3 的候选名从
  // src/bindings.ts 只读静态枚举、再用 has() 逐个确认 —— 见 audit 工具头注释）。
  assert.equal(typeof audited.runtime.bindings, "function");
  assert.equal(typeof audited.runtime.bindings.has, "function");
  assert.ok(report.registered.size > 0, "运行时一个 binding 都没注册？");

  // binding 引用扫描
  assert.ok(
    report.referencedNames.length >= 60,
    `只扫描到 ${String(report.referencedNames.length)} 个 binding 名字，疑似扫描退化`,
  );
  for (const name of KNOWN_REFERENCED) {
    assert.ok(report.references.has(name), `扫描结果缺少已知 binding：${name}`);
  }
  for (const name of report.referencedNames) {
    assert.match(name, /^[A-Za-z0-9_./-]+$/u, `binding 名字异常：${JSON.stringify(name)}`);
  }
  for (const entry of report.references.values()) {
    assert.ok(entry.count > 0);
    for (const moduleId of entry.modules.keys()) {
      assert.ok(bundle.has(moduleId), `引用位置归属到不存在的 lib 模块：${moduleId}`);
    }
  }

  // 公开模块列表必须与运行时 module.builtinModules 一致（同一套过滤，防两边漂移）。
  const runtimeBuiltins = [...audited.runtime.require("node:module").builtinModules].sort();
  assert.deepEqual([...publicBuiltinIds(bundle)].sort(), runtimeBuiltins);
  assert.ok(
    runtimeBuiltins.length >= 60,
    `module.builtinModules 只有 ${String(runtimeBuiltins.length)} 个，疑似过滤规则漂移`,
  );

  // 三张表是同一个划分（互斥且覆盖）。
  assert.equal(
    report.registeredAndReferenced.length + report.missing.length,
    report.referencedNames.length,
  );
  for (const name of report.missing) {
    assert.ok(!report.registered.has(name), `${name} 同时出现在已注册表和缺失表`);
  }
  for (const name of report.registeredUnreferenced) {
    assert.ok(!report.references.has(name), `${name} 同时出现在未引用表和引用表`);
  }
  console.log(
    `[binding-coverage] Node lib ${report.bundleVersion} / ${String(report.moduleCount)} 个内建模块 · ` +
      `扫描到 ${String(report.referencedNames.length)} 个 binding 名字 · 运行时注册 ${String(report.registered.size)} 个（其中被引用 ${String(report.registeredAndReferenced.length)} 个）· ` +
      `缺失 ${String(report.missing.length)} 个（公开可达 ${String(report.missing.filter((missing) => missing.reachable).length)} 个）`,
  );
});

test("门禁：缺失且公开可达的 binding 必须在 test/binding-allowlist.json 里有一行原因", (t) => {
  const reachableMissing = report.missing.filter((missing) => missing.reachable);

  // allowlist 结构 + 每条都必须真的对应 bundle 引用（防止"登记了没人用的 name"）。
  const seen = new Set();
  for (const entry of allowlist.entries) {
    assert.equal(typeof entry.binding, "string");
    assert.ok(entry.binding.length > 0, "allowlist 条目的 binding 不能为空");
    assert.ok(!seen.has(entry.binding), `allowlist 重复登记：${entry.binding}`);
    seen.add(entry.binding);
    assert.equal(typeof entry.reason, "string", `${entry.binding} 必须带原因`);
    assert.ok(entry.reason.trim().length > 0, `${entry.binding} 缺少原因`);
    assert.ok(!entry.reason.includes("\n"), `${entry.binding} 的原因必须是一行`);
    assert.ok(
      report.references.has(entry.binding),
      `allowlist 里的 ${entry.binding} 在 bundle 里没有被引用（登记无效，删掉）`,
    );
    const missingEntry = report.missing.find((missing) => missing.name === entry.binding);
    if (missingEntry === undefined) {
      t.diagnostic(
        `XPASS（提示，不拦 CI）：allowlist 里的 ${entry.binding} 已经注册，可以删掉这一行`,
      );
    } else if (!missingEntry.reachable) {
      t.diagnostic(`提示：allowlist 里的 ${entry.binding} 已不可被公开模块触达，可以删掉这一行`);
    }
  }

  // 输出三张表（人读；放在断言前，失败时上下文也在日志里）。
  console.log(bindingReportLines(report).join("\n"));

  const unexplained = reachableMissing.filter((missing) => !allowlist.byBinding.has(missing.name));
  const detail = unexplained
    .map((missing) => {
      const modules = missing.modules
        .map((module) =>
          module.reachable
            ? `${module.moduleId}（${module.entryRoots.slice(0, 3).join(",")}${module.entryRoots.length > 3 ? " 等" : ""} ${String(module.entryDistance)} 跳）`
            : `${module.moduleId}（不可达）`,
        )
        .join(", ");
      return `  - ${missing.name}（${String(missing.count)} 次；引用模块：${modules}）`;
    })
    .join("\n");
  assert.equal(
    unexplained.length,
    0,
    `以下缺失 binding 能被公开内建模块触达、但没写进 test/binding-allowlist.json：\n${detail}`,
  );

  t.diagnostic(
    `binding 门禁：可达缺失 ${String(reachableMissing.length)}/${String(report.missing.length)} · allowlist ${String(allowlist.entries.length)} 条`,
  );
});
