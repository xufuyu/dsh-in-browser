/**
 * 门禁：遍历公开内建模块逐个 `require`，加载即炸的模块必须登记在 `test/expected-builtin-failures.json`。
 * 每个失败在全新运行时里隔离复核，避免共享运行时的全局副作用污染错误码；修好后只报 XPASS。
 * smoke 只证明能加载，调用期缺口靠 binding 覆盖表与上游用例。
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import {
  checkExpectedBuiltinFailures,
  createAuditRuntime,
  readExpectedBuiltinFailures,
  smokePublicBuiltins,
} from "./lib/binding-audit.mjs";

const audited = createAuditRuntime();
after(() => audited.dispose());
const smoke = smokePublicBuiltins(audited.runtime.bundle, audited.runtime);
const expected = readExpectedBuiltinFailures();

/** 公开面必须包含的名字：过滤规则退化时显式失败，而不是"真空通过"。 */
const KNOWN_PUBLIC = [
  "events",
  "fs",
  "http2",
  "module",
  "path",
  "stream",
  "util",
  "worker_threads",
  "zlib",
];

test("smoke 底座：module.builtinModules + 私有 `_*` 逐个 require，失败已在隔离运行时复核", (t) => {
  assert.ok(
    smoke.builtinModules.length >= 60,
    `module.builtinModules 只有 ${String(smoke.builtinModules.length)} 个`,
  );
  assert.ok(
    smoke.privateBuiltinIds.length >= 10,
    `私有 _* 模块只有 ${String(smoke.privateBuiltinIds.length)} 个`,
  );
  for (const id of KNOWN_PUBLIC) {
    assert.ok(smoke.builtinModules.includes(id), `module.builtinModules 缺少 ${id}`);
  }
  assert.ok(
    !smoke.ids.some((id) => id.startsWith("internal/")),
    "smoke 集合里不允许 internal/*（它们是实现细节，不是用户可 require 的公开面）",
  );

  const moduleShim = audited.runtime.require("node:module");
  for (const id of smoke.builtinModules) {
    assert.equal(moduleShim.isBuiltin(id), true, `module.isBuiltin(${id}) 应为 true`);
  }

  const failing = smoke.results.filter((result) => !result.ok);
  for (const result of failing) {
    // 只要判定为"失败"，就必须经过隔离复核（否则错误码/消息可能是顺序污染的二手错误）。
    assert.equal(result.verifiedInFreshRuntime, true, `${result.id} 的失败没有经过隔离运行时复核`);
    assert.notEqual(result.failure, undefined);
  }

  console.log(
    `[builtins-smoke] ${String(smoke.ids.length)} 个模块（module.builtinModules ${String(smoke.builtinModules.length)} + 私有 "_*" ${String(smoke.privateBuiltinIds.length)}）· ` +
      `pass ${String(smoke.results.length - failing.length)} / fail ${String(failing.length)}`,
  );
  for (const result of failing) {
    const listed = result.listedByRuntime ? "" : "（私有，不在 module.builtinModules）";
    console.log(
      `  FAIL ${result.id}${listed}  [${result.failure.code ?? result.failure.name}] ${String(result.failure.message).split("\n")[0]}`,
    );
  }
  t.diagnostic(`smoke：${String(smoke.ids.length)} 个模块，失败 ${String(failing.length)} 个`);
});

test("门禁：每个 require 失败都必须写进 test/expected-builtin-failures.json（错误码/原因要对上）", (t) => {
  const { problems, stale } = checkExpectedBuiltinFailures(smoke, expected);
  for (const line of stale) t.diagnostic(`XPASS（提示，不拦 CI）：${line}`);
  assert.deepEqual(problems, [], `public builtin smoke 门禁未通过：\n${problems.join("\n")}`);

  const failing = smoke.results.filter((result) => !result.ok);
  assert.equal(
    failing.length,
    expected.entries.length,
    `实际失败 ${String(failing.length)} 个，expected-builtin-failures.json 有 ${String(expected.entries.length)} 条（一一对应才对）`,
  );
  t.diagnostic(
    `expected-builtin-failures：${String(expected.entries.length)} 条，实际失败 ${String(failing.length)} 个`,
  );
});
