# vendored 上游测试 · 来源与裁剪规则

**这个目录里的文件不是手写的，也不要在测试里改它们**：它们逐字节来自 nodejs/node。
重新生成用 `node packages/node-runtime/tools/fetch-node-tests.mjs`（fetch 期联网，测试期离线）。

## 来源

| 项 | 值 |
| --- | --- |
| 仓库 | https://github.com/nodejs/node |
| ref（tag/分支） | `v24.22.3` |
| commit SHA | `e63cab040c09d43ceef8cb35508c40044614e906` |
| Node 版本 | 24.22.3 |
| 许可 | MIT（Node.js contributors；原文见同目录 `LICENSE`） |
| 生成时间（UTC） | 2026-11-25T16:11:37Z |

## 取了什么

- `test/parallel/*.js`：100 个文件，清单见 `vendored-manifest.json` 与
  `test/upstream/manifest.json` 里 `source: "vendored"` 的条目（逐条声明 tier/fixtures）。
- `test/common/**`：**整份上游文件**（51 个）。
  vendored 用例的 `require('../common')`、`require('../common/tmpdir')`、`require('../common/fixtures')`
  都命中真文件；harness 只在加载 `../common` 入口时套一层替身适配（见
  `test/upstream/common-vendored-adapter.js`，差异写在那里）。
- `test/fixtures/**`：只拷 manifest 条目显式声明的 fixture（当前 2 个文件），
  其余 fixture 不 vendor（上游 fixtures 全量约 44 MB，超出预算）。
- `LICENSE`：上游全文。

## 裁剪规则

1. 只取 **纯 JS / 无宿主依赖** 的用例：不取需要 `--expose-internals`、native syntax、
   gc flags、子进程、Worker、真网络 server 的文件（后续批次按需加）。带 `// Flags:` 的文件
   一律不进第一版。
2. `test/fixtures` 按条目声明裁剪，不整目录拷贝。
3. 文件内容 **零修改**：不替换路径、不改 require、不加注释。任何 harness 差异只能落在
   `test/upstream/` 下的 runner/adapter，不能改这个目录里的字节（`--check` 会校验 sha256）。

## 复现 / 校验

```bash
# fetch（需要网络；git sparse checkout 固定到上面那个 SHA）
pnpm --filter @dshweb/node-runtime fetch:node-tests

# 离线校验已 vendor 的文件没有漂移（CI 可用）
pnpm --filter @dshweb/node-runtime fetch:node-tests:check
```

## 注意

- 上游测试按 Node 自己的 test runner 语义写（进程退出即通过、`common.mustCall` 在 exit 时结算），
  harness 用适配层模拟这部分（不算上游文件的一部分）。
- 本目录的用途是"给我们的运行时当回归集"，不是给宿主 Node 跑的。宿主回归要用仓库钉住的
  Node 24（`node_modules/.bin/node`），否则 `util.inspect` 等跨版本差异会把断言本身当成 bug。
