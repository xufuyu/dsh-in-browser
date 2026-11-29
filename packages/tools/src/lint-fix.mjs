/**
 * `pnpm lint:fix`：只自动修**未使用的 import**，然后跑一遍完整检查。
 *
 * 为什么只修这一条：oxlint 的 `--fix-suggestions` 会顺手改一批 `unicorn` 的建议（`[...set]`
 * 展开、`new Array` 之类）。其中一部分是**故意写的**——`for (const x of [...set]) set.delete(x)`
 * 必须先快照再迭代，自动"优化"成直接迭代就是改语义。所以修复面用 `-A all -W no-unused-vars`
 * 收到只有一条规则，其它问题留给 `pnpm lint` 报给人看。
 *
 * 为什么跑多轮：这条规则的修复一次只处理一条 import 里的一个符号（同一条
 * `import { a, b }` 的两个未使用项要两轮）。每轮毫秒级，固定三轮足够。
 */
import { spawnSync } from "node:child_process";

const MAX_PASSES = 3;
const run = (args) =>
  spawnSync("oxlint", args, { stdio: "inherit", shell: process.platform === "win32" });

for (let pass = 0; pass < MAX_PASSES; pass += 1) {
  run(["-A", "all", "-W", "no-unused-vars", "--fix-suggestions", "."]);
}

const check = run(["."]);
process.exit(check.status ?? 1);
