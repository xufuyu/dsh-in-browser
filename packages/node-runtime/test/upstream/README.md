# 上游测试（`test:upstream`）

用 Node 官方 `test/parallel/*.js` 验证**我们的 Node 运行时**（vendored Node 24 lib + `internalBinding`
假面 + ModuleLoader）的语义。两种用例来源并存：

| source | 位置 | 性质 |
| --- | --- | --- |
| `adapted` | `test/upstream/node/`（24 个） | 早期"离线转写"：网络不可用时按上游断言语义手写，保留用例名，**不是逐字节上游**。作为历史基线保留。 |
| `vendored` | `test/upstream/vendored/`（100 个） | **逐字节来自 nodejs/node**，不手改。测试期完全离线。 |

两种来源都跑在**同宿主进程、Node 24 宿主模式**下；浏览器模式本轮未做。

## 跑法

```bash
# 全部（默认离线；vendored/ 已提交，缺它才是硬错误）
pnpm --filter @dshweb/node-runtime test:upstream

# 只跑一种来源 / 过滤 / 看单文件
node packages/node-runtime/test/upstream/runner.mjs --source=vendored
node packages/node-runtime/test/upstream/runner.mjs --filter=buffer
node packages/node-runtime/test/upstream/runner.mjs --file=test/parallel/test-path-basename.js --verbose
node packages/node-runtime/test/upstream/runner.mjs --json    # 末尾一行 JSON（CI/agent 读）

# 宿主回归必须用仓库钉住的 Node 24（node_modules/.bin/node；pnpm script 天然如此）
```

退出码：**只有"未预期失败"才非 0**。`xfail`（已知差异）/`xpass`（已知差异变好）/`skip`
都不拦 CI，但都会打印出来让人处理。`adapted` 与 `vendored` 分开统计。

## vendored 的来源与校验

- 仓库：<https://github.com/nodejs/node>，ref **`v24.22.3`**，commit
  **`e63cab040c09d43ceef8cb35508c40044614e906`**，许可 MIT（Node.js contributors，全文在
  `vendored/LICENSE`）。
- 详情见 **`vendored/PROVENANCE.md`**（同一份信息由 fetch 脚本生成）与
  `vendored/vendored-manifest.json`（每文件 sha256 + 上游路径）。

```bash
# 联网重新生成 vendored/（sparse checkout 固定到上面那个 tag/commit；
# 自动用 `git hash-object` 把每个拷贝文件与上游 blob 逐一比对，CRLF 已强制关闭）
pnpm --filter @dshweb/node-runtime fetch:node-tests

# 离线校验 vendored/ 没漂移（sha256 对比 vendored-manifest.json；CI 可用）
pnpm --filter @dshweb/node-runtime fetch:node-tests:check
```

**不要手改 `vendored/` 里的任何文件**：它是上游字节的拷贝，`--check` 会校验 sha256。
要升级 Node 版本：改 `manifest.json` 的 `sources.vendored.upstream`（ref/commit/nodeVersion）
再跑 fetch，然后按新差异维护 `expected-failures.json`。重新 fetch 时目录是**全量重建**的：
只有 `PROVENANCE.md` / `vendored-manifest.json` 里的生成时间会无条件变化，其余文件应当无 diff
（有 diff 说明上游或 manifest 真的变了）。

第一版裁剪规则（详见 PROVENANCE）：只取纯 JS、无宿主依赖的用例；带 `// Flags:`、
需要 `--expose-internals`/native syntax/GC flags/子进程/Worker/真网络 server 的文件不进第一版；
`test/fixtures` 只拷贝 manifest 条目显式声明的文件（当前 2 个）；`test/common` 是**整份上游文件**。
当前体积：154 个文件 / 789 KB（100 个用例 + 51 个 common + 2 个 fixture + LICENSE）。

## 怎么"跑上游文件"

`runner.mjs` 为每个文件新建一个干净运行时（模块缓存/全局互不污染），把宿主 fs 映射成 posix 虚拟根：

- `/upstream` → `test/upstream/`（两种来源 + common + fixtures）
- `/work` → 临时 cwd；`/tmp` → 临时 tmpdir（真 `test/common/tmpdir.js` 的 `NODE_TEST_DIR` 指向这里，
  所以用例写临时文件不会落到仓库里）

真实 `test/common/index.js` 是原样加载的，只有入口套了一层 harness 适配
（`common-vendored-adapter.js`，**不是上游文件**）。适配层只改上游依赖"真进程"的三块语义：

1. **`mustCall` 账本**：上游在 `process` 的 `exit` 事件里结算；我们的 `process.exit` 只是抛
   `ERR_PROCESS_EXIT`，exit 事件不会来。适配层换成 runner 可轮询的本地账本
   （`__pending()`/`__check()`），文件跑完后由 runner 结算，不会假通过。
2. **`skip()`**：上游是 `process.exit(0)`，这里改成抛 `ERR_UPSTREAM_TEST_SKIP`，runner 记 skip + 原因。
3. **宿主能力 helper**：`spawnPromisified`/`getTTYfd`/`isAlive` 等显式抛
   `ERR_UPSTREAM_TEST_UNSUPPORTED`（runner 记 skip 并写原因，不伪造通过）。
4. 另外临时补了 `process.config` / `process.umask` / `net.getDefaultAutoSelectFamilyAttemptTimeout`
   三个运行时缺口（上游 common 在**加载期**就依赖它们）；这些是 harness 补丁，不算 vendor 内容。

路径映射层（runner 的 `createMappedTransport`）除了 posix 虚拟根 ↔ 宿主平台路径，还做两件
**Windows 宿主专有**的适配（Linux 宿主上是恒等；浏览器里宿主是 guest 的 Linux capd，不需要）：

- **数字 open flags 翻译**：运行时按 `platform: "linux"` 取 Linux 的 `O_*` 常量，而 Windows
  宿主的 `node:fs` 按 Windows 取值解释数字 flags（Linux `O_APPEND=1024` 在 Windows 是
  `O_EXCL`）。不翻译时 `fs.readFileSync(带 'a+' 标志)` 之类会随机 ENOENT/EINVAL。
- **错误对象路径回译**：宿主错误里的 `error.path`（如 EEXIST 的 `mkdir`）是真实平台路径，
  要映射回 posix 虚拟路径，否则用例里 `assert.strictEqual(err.path, tmpdir.resolve(...))` 比不过。

`vendored/test/parallel/x.js` 里的 `require('../common')` 会被 runner 改投到上面这个适配层；
`require('../common/tmpdir')`、`require('../common/fixtures')` 等深路径直接命中真文件。
`node:test` 用 `node-test-shim.mjs` 替身（真 `node:test` 现在装不上，另立任务；当前 vendored
第一版不含 node:test 用例）。

因为用户代码与 runner 同 realm，上游用例**故意** monkeypatch 内建（例如把
`%ArrayIteratorPrototype%.next` 换掉来验证库不触发迭代器）时，失败会来不及还原。runner 在
每个文件后按描述符快照还原常见内建/全局（见 `INTRINSIC_SNAPSHOT`），清理代码本身也刻意避开
`for...of`/spread——否则清理先被污染打死。这仍是启发式，不是沙箱。

## 已知差异（`expected-failures.json`）

每条必须带 `source`（`adapted|vendored`），键是 `source + 文件`，两种来源同名也不会串档；
`reason` 一行说明，`match` 可选（首个失败行的正则，原因变了会报"未预期失败"）。修好后 runner
报 `XPASS`，删条目即可。

**第一版 vendored 基线（2026-11-26，task-33）**：`pass 60 / xfail 38 / skip 2`（http 相关标 unsupported）；
adapted：`pass 23 / skip 1`。合计 **124 文件：pass 83 / xfail 38 / skip 3 / fail 0**，约 15 s。

**task-37 后（2026-11-26，补 `internalBinding('fs').rmSync`）**：vendored
`pass 69 / xfail 28 / skip 2 / fail 0`（另有 9 个 fs 文件从 xfail 变 XPASS，连同
`test-buffer-isutf8` 一起删了条目）；合计 **124 文件：pass 92 / xfail 28 / skip 3 / fail 0**。
fs 档从"全部卡在 `tmpdir.refresh()`"变成 9/13 通过，剩下 4 条**不是运行时缺口**，是 upstream
宿主是 Windows、运行时按 `platform=linux` 跑 POSIX 分支的平台限制（chmod 只能切只读位、
mkdir 不应用 mode、宿主不应用 umask）；浏览器里 guest/capd 是真 Linux，这批应能过。
另外 `util.TextEncoder`/`parseArgs`/`fs.opendir` 之前是 `undefined`，根因是
`internalBinding('util').defineLazyProperties` 实现去找了不存在的 `this.__require`，已在本轮修好。

task-37 后的 28 条 xfail 分布：

| 原因 | 文件数 | 说明 |
| --- | --- | --- |
| zlib 替身只有 gzip/deflate 同步子集 | 8 | 缺 stream 类（`Gunzip`/`Compressor`/`DeflateRaw`）、`unzip`、Brotli/zstd、`maxOutputLength` 校验、错误文案 |
| url legacy API 缺失 | 4 | 运行时 `node:url` 是原生 URL/URLSearchParams 替换（tier=shim），没有 `url.Url`/`resolveObject` |
| buffer 边界语义 | 4 | ArrayBuffer 子类校验、非法 hex、`copy` 零长度、`write` 返回值 |
| **fs（Windows 宿主平台限制）** | 4 | chmod/chmod-mask/mkdir-mode-mask/read-file-sync 只剩 POSIX mode/umask 断言；见下 |
| util 近似实现 | 3 | `format('%o')` 的 null-prototype 构造名、`uvException` host/port 映射、`prepareStackTrace`/`getCallSites` 帧序号 |
| StringDecoder 近似 | 2 | ArrayBufferView/跨 chunk 边界、随机分块的 latin1/utf8/ucs2 解码 |
| 其余 | 3 | stream 背压调度（1）、`getCallSites` 被 ArrayIterator patch 触发（1）、timer 抛错未派发 `uncaughtException`（1） |

> 4 条 fs 的判定口径：它们在**真 Linux 宿主**上应当全绿（用例本身只断言 POSIX mode/umask），
> Windows 宿主没有 POSIX mode 位、宿主 `node:fs` 也不应用 runtime 的 `process.umask`，
> 这是 harness 平台限制而不是 runtime 语义差异。要在 CI 上消除这 4 条需要 Linux 宿主或
> 带 POSIX mode 模拟的 VFS（会变成"伪造能力"，按 AGENTS §1.4 不做）。

第一版（task-33）的 38 条 xfail top 原因（历史）：

| 原因 | 文件数 | 说明 |
| --- | --- | --- |
| `internalBinding('fs').rmSync` 未实现 | 13 | 真 `common/tmpdir.refresh()` 用 `fs.rmSync` 清临时目录，**第一步**就 TypeError —— fs 用例当前全卡在这里；补 binding 后这批会整体松动（最高优先级） |
| zlib 替身只有 gzip/deflate 同步子集 | 8 | 缺 stream 类（`Gunzip`/`Compressor`/`DeflateRaw`）、`unzip`、Brotli/zstd、`maxOutputLength` 校验、错误文案 |
| url legacy API 缺失 | 4 | 运行时 `node:url` 是原生 URL/URLSearchParams 替换（tier=shim），没有 `url.Url`/`resolveObject` |
| buffer 边界语义 | 5 | ArrayBuffer 子类校验、非法 hex、`copy` 零长度、`write` 返回值、`util.TextEncoder` 未导出 |
| util 近似实现 | 3 | `format('%o')` 的 null-prototype 构造名、`uvException` host/port 映射、`prepareStackTrace`/`getCallSites` 帧序号 |
| StringDecoder 近似 | 2 | ArrayBufferView/跨 chunk 边界、随机分块的 latin1/utf8/ucs2 解码 |
| 其余 | 3 | stream 背压调度（1）、`getCallSites` 被 ArrayIterator patch 触发（1）、timer 抛错未派发 `uncaughtException`（1） |

## 加用例

1. `manifest.json` 加一条：`{ "source": "vendored", "upstreamPath": "test/parallel/test-xxx.js", "tier": "pure", "category": "xxx" }`；
   需要 fixture 就加 `"fixtures": ["x.txt"]`。
2. 跑 `pnpm --filter @dshweb/node-runtime fetch:node-tests` 重新 vendor（会整体重建 `vendored/`）。
3. `test:upstream` 跑一遍：真差异写进 `expected-failures.json`（带 `source`），
   依赖宿主能力的标 `tier: "unsupported"` 并在 manifest 里写 `reason`。

以下**下一批建议**（本批因 flags/宿主依赖/预算未纳入）：

- **node:test 用例**（`test-url-format.js`、`test-util-isDeepStrictEqual.js`、`test-assert-*.js` 等
  十来个）：需要先把 `node-test-shim.mjs` 补到上游子集（`t.context`、`t.assert`、`before/after` 继承已够一部分）。
- **http/net**：`http_parser` binding 已实现（task-32，复用树内 undici 的 llhttp wasm）；本批两个
  http 用例仍是 `unsupported`，但原因不同：`test-http-parser.js` 直接 `require('_http_common')`，
  而运行时用户代码 loader 只把**公开** builtin 名当内建模块，`_http_common` 这类下划线内部 lib 还没暴露
  （`src/module-loader.ts`，补上后即可启用）；`test-http-parser-free.js` 走 `http.get()` 出站请求，
  浏览器里 http 是页面桥的假 server，没有出站 socket。net 类用例还等出站连接能力。
- **fs（后续批次）**：`fs.rmSync` binding 已在 task-37 补好，下一批可加 `test-fs-promises.js`、
  `test-fs-readdir*.js`、`test-fs-write*.js`、`test-fs-copyfile.js` 等（需要 fixtures 目录，预算内可加）；
  注意 chmod/mode/umask 类断言在 Windows 宿主上天然不可满足（见上面的平台限制说明）。
- **stream**：本批只放 8 个小的；`test-stream-pipe-*.js`、`test-stream2-*.js` 等体量大，建议
  按"pipe/backpressure"分主题小批引入。
- **crypto**：现在是 shim（@noble/hashes），适合引入 `test-crypto-hash*.js` 的 conformance 子集；
  非对称/TLS 不要引入（运行时会诚实失败）。
- **worker_threads / child_process / inspector / tls**：运行时不具备宿主能力，继续标 unsupported，不 vendor。

## 约束

- **不要改 `src/`**：上游用例暴露的是运行时行为，回归集只做"如实记录"。
- **test fixture 一律来自 Node 源码**（`vendored/test/fixtures/`），不要引用 `packages/image/**`
  或 `/opt/dsh`；node runtime 运行时也不得依赖 DSH 树。
- **宿主回归用仓库钉住的 Node 24**（`node_modules/.bin/node`，与 `vendor/` 的 lib 同版本）。
  系统 Node 可能是 22.x，跨大版本语义差异（例如 `util.inspect` 对可枚举 symbol 键的输出）会被
  误判成"运行时差异"。
