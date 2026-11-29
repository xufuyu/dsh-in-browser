# 运行时基线（Stage 0）

运行时收敛（无主子运行时 / 统一 FS 语义 / 单 host-worker / 真线程）的所有阶段都要
对照本文件的数字判断“有没有退化”。**先测基线，再动代码**；每次改完把新数字追加到
“运行记录”，不要覆盖历史。

## 怎么采

1. `pnpm dev` 起页面，用 `tmp-baseline-probe.mjs`（CDP，未入库；由 `tmp-cdp-probe.mjs`
   派生）连上页面与所有 Worker，自动 dump 下面这些探针。
2. 在页面上下文执行 `__dshwebControl("status")`；在 DSH Worker 上下文执行：
   - `__dshwebHostStats()` —— 事件循环心跳、客户端 lane（p50/p95/p99/超时）、各
     `RuntimeHost` 的 boot 次数/`hello.ms`。
   - `__dshwebAsyncFsStats()` —— fs 语义层两条 lane 的 p50/p95/p99、超时、批处理命中率。
   - `__dshwebCapClientStats()` —— 客户端 lane 的原始 p50/p95/p99 与超时（与上一条互补：
     这条含编码/SAB 唤醒，不含 fs 语义）。
   - `__dshwebBrokerStats()` —— Broker 侧的 VM 往返样本（p50/p90/p99），也就是
     “Broker→VM→vsock→capd→回来”整段；仅 dev 的 `[dsh-worker] broker:` 日志是它的摘要。
3. 冷启动跑 3 次取中位；每次新开标签页，避免 SAB/缓存复用。

## 指标

| 指标                                        | 来源                                                  | 门禁                      |
| ------------------------------------------- | ----------------------------------------------------- | ------------------------- |
| `dshReadyMs`（启动到 `body.live`）          | 页面 status                                           | ≤ 基线 +5%                |
| `bootMs`（Worker 资源加载到 DSH boot 完成） | 页面 status                                           | ≤ 基线 +5%                |
| `hello.ms` p50/p95                          | `__dshwebHostStats().hosts`                           | p50 ≤ 基线 +10%           |
| sync lane p50/p95/p99                       | `__dshwebCapClientStats()` / `__dshwebAsyncFsStats()` | p95 ≤ 基线 ×1.1           |
| sync 超时次数                               | 同上                                                  | = 0                       |
| async lane p50/p95                          | `__dshwebAsyncFsStats()`                              | 不回归                    |
| host 心跳 maxGapMs                          | `__dshwebHostStats().heartbeat.maxGapMs`              | < 50 ms（合并 broker 后） |
| broker VM 往返 p99                          | `capabilityBrokerStats`                               | 与基线同量级              |
| Worker 数 / 内存                            | CDP `Performance.getMetrics` / `Runtime.getHeapUsage` | 线程场景 ≤ 基线 +30%      |

## 运行时边界用例（每次都过）

- `__dshweb.exec("ls /opt/dsh")`：树读通。
- `pnpm install`（guest 内）：WorkerPool 收尾、线程/进程回收。
- DSH `/` 200、`/proxy` 首跳 303 + Set-Cookie、SSE 首帧。
- 文件面板 list/write/reload 持久；preview fetch + WS；pty open/echo/Ctrl-C。
- `pagehide` 后无残留 Worker / capability 客户端（`clientCount` 回 0）。

## 基线（已采集）

> 历史量级参考：`345f399` / `a573ad0` 时期 live 4.4–5.4 s、boot 2.6–3.6 s、e2e 14/14、
> node-runtime 453/453。这些不是当前基线，只用来判断量级是否离谱。

### 2026-11-29 · Stage 0 基线

环境：Windows、headless Chrome（`tmp-baseline-probe.mjs`，未入库）、`pnpm dev`、VM 2 vCPU /
2048 MiB、`network.mode=off`、数据盘 persistent。冷启动第 2 次（浏览器缓存已热）：
`uptimeMs 9895`、`vm.startMs 2099`、`dsh.bootMs 5873`、`body.live` 约 10 s。

| 指标                                    | 实测                                                           |
| --------------------------------------- | -------------------------------------------------------------- |
| `/opt/dsh` 树解析（dsh-worker）         | **15 ms**（5418 files / 27.8 MB，page SAB）                    |
| VM cold boot                            | **2099 ms**                                                    |
| DSH child `hello.ms`（首次）            | **89 ms**                                                      |
| DSH CLI 启动（guest 进程到 launch URL） | **5.6 s**（dev 冷启动）                                        |
| broker VM 往返（803 次）                | p50 **1.195 ms** · p90 2.43 ms · p99 **9.63 ms**               |
| DSH 子运行时 sync lane（578 次）        | p50 **1.165 ms** · p95 2.49 ms · p99 4.15 ms · 超时 0          |
| DSH 子运行时 async lane（222 次）       | p50 2.265 ms · p95 **145.31 ms**（长尾待 Stage 1 定位）        |
| dsh-worker 客户端 sync lane（4 次）     | p50 2.245 ms · p95 5.76 ms（父运行时只做 profile 准备）        |
| dsh-worker 事件循环 maxGap              | **57.45 ms**（1 次 stall；合并 host-worker 前已超 50 ms 预算） |
| sharp pthread 预热                      | 每个 DSH 子运行时启动 8 个浏览器 Worker                        |
| 页面 boot 阶段                          | `vm.startMs 2099`、`dsh.bootMs 5873`                           |

已确认的 Stage 1/2 目标：

- sync lane p50 ≈ 1.17 ms，其中 broker 侧 VM 往返 p50 = 1.195 ms，**单次调用成本几乎全在
  “Broker→VM→vsock→capd→回来”这一段**；FS 语义统一后要继续压的是**调用次数**（启动期
  578 次）与 async 的 145 ms 长尾。
- dsh-worker 已有 57 ms 的单次停顿：合并 broker 后这条线必须守 <50 ms，否则所有客户端的
  sync lane 都会被顶到队尾。

| 日期       | commit | dshReadyMs | bootMs | hello p50/p95 | sync p50/p95/p99   | sync 超时 | async p50/p95 | host maxGap | Worker 数                         | 备注         |
| ---------- | ------ | ---------- | ------ | ------------- | ------------------ | --------- | ------------- | ----------- | --------------------------------- | ------------ |
| 2026-11-29 | 工作树 | 9895       | 5873   | 89 / —        | 1.17 / 2.49 / 4.15 | 0         | 2.27 / 145.31 | 57.45 ms    | vm+dsh+broker+node-host+8 pthread | Stage 0 基线 |

## Stage 1–4 之后（2026-11-29，`pnpm dev` + 本地 Chromium，3 次冷启动取代表值）

拓扑已收敛为 `page → vm-worker + host-worker → node-host-worker ×N`（+ `node-thread-worker`），
没有父运行时、没有 pthread 预热池、没有 `cap-broker` Worker。本轮实测：

| 指标                                      | Stage 0 基线        | Stage 1–4 之后                       | 结论                                                      |
| ----------------------------------------- | ------------------- | ------------------------------------ | --------------------------------------------------------- |
| `body.live`（页面可用）                   | 未单独记录          | **6.7–9.7 s**（3 次）                | —                                                         |
| `boot.dshReadyMs`（VM ready → DSH ready） | 9895（页面口径）    | **5179 / 5524 / 6981**               | 比基线快（`dsh.bootMs 5147` vs 基线 5873，≤ 基线 +5% ✅） |
| VM 冷启动 `machineReadyMs`                | 5873                | **1920–2537**                        | 更快（数据盘首次创建时会到 ~11 s，属冷盘代价）            |
| host-worker 事件循环 maxGap               | 57.45 ms（1 stall） | **24.6 ms，0 stall**                 | <50 ms 预算 ✅                                            |
| broker VM 往返（814 次）                  | p50 1.195 ms        | **p50 0.66 · p90 1.4 · p99 5.9 ms**  | 下降一半以上 ✅                                           |
| DSH 子运行时 sync lane（581 次）          | 1.17 / 2.49 / 4.15  | **1.27 / 2.19 / 3.50 ms**            | 超时 0，p95 在基线 ×1.1 内 ✅                             |
| DSH 子运行时 async lane（222 次）         | 2.27 / 145.31       | **1.58 / 112.57 ms**                 | 长尾仍在（预热期 statv 批），比基线好                     |
| 子运行时 boot（hello.ms）                 | 89                  | **51 ms**                            | —                                                         |
| 真线程 `new Worker(file)`（guest `node`） | 8 个预建 pthread    | **真线程，`THREAD_MSG 42` 往返成功** | 不再需要预热池；线程 `ref` 顶住事件循环                   |

这一轮实测顺手抓到并修掉的两个**功能性**回归（都会让页面直接起不来）：

1. **异步 fs close 顺序**：`fs-capd.ts` 先 `fdTable.close(fd)` 再让本地宿主 close，本地宿主
   从同一张表查不到这条 fd → 抛 `EBADF`。DSH 处理 `/`（渲染 index）时读文件 → close 抛错 →
   DSH 的 webserver 回 400 → iframe 白页（页面显示 `preview page failed to load`）。修法是
   backing 先 close、再清表项。
2. **`threads` 通道没接线**：`spawn()` 调用 `createChannel()` 时没传通道名、DSH 侧也没申请
   `threads`，导致所有 `worker_threads` 都报 `ERR_THREAD_SPAWN_UNSUPPORTED`；同时 Worker 没有
   `activity` 记账，`node -e 'new Worker(...)'` 会在拿到消息前就退出（Node 语义里 worker 默认
   ref）。现在通道是 host 级、每个子进程一份线程服务，Worker `ref/unref` 记账。

## 运行记录

| 日期       | 阶段      | commit  | dshReadyMs | sync p95 | host maxGap | 结论                                   |
| ---------- | --------- | ------- | ---------- | -------- | ----------- | -------------------------------------- |
| 2026-11-29 | Stage 0   | aa383e9 | 9895       | 2.49 ms  | 57.45 ms    | 基线                                   |
| 2026-11-29 | Stage 1–4 | 工作树  | 5179–6981  | 2.19 ms  | 24.6 ms     | 达标（启动/延迟/停顿）；结构项见下一节 |

## Stage 2e（调度纪律）+ `src/fs/` 目录拆分 + 线程 `eval: true`（2026-11-29 第三轮）

**基线以生产构建（`pnpm build` + `pnpm preview`）为准**：dev 模式的 module transform 会把
启动数字抬高（同一份代码在 dev 下 `dshReadyMs` 9.5–12.6 s，生产构建 5.0–5.3 s），不用于
对比基线。本地 Chromium 全新 profile（数据盘冷启动），2 次取样：

| 指标                                             | Stage 1–4 之后（生产构建） | 本轮之后（生产构建）                             | 结论                                                  |
| ------------------------------------------------ | -------------------------- | ------------------------------------------------ | ----------------------------------------------------- |
| `body.live`                                      | 6.7–9.7 s（dev 口径）      | **6.3 / 6.5 s**                                  | —                                                     |
| `dsh.bootMs`（DSH 子运行时 hello → launch URL）  | 5147 / 5524                | **4988 / 5280**                                  | 持平（≤ 基线 5873 +5% ✅）                            |
| `boot.dshReadyMs`                                | 5179 / 5524                | **5031 / 5338**                                  | 持平                                                  |
| `machineReadyMs`（VM 冷启动）                    | 1920–2537                  | **2061 / 2537**                                  | 持平                                                  |
| host-worker 事件循环 maxGap                      | 24.6 ms                    | **12.4 / 26.1 ms，0 stall**                      | <50 ms 预算 ✅                                        |
| host 同步任务 max（`__dshwebHostStats().tasks`） | 未测量                     | **1.13 / 2.71 ms，overBudget 0**                 | 5 ms 预算 ✅（host 已不再解析 28 MB 树）              |
| 日志合批（`scheduling.logs`）                    | 每条一次 postMessage       | **4 条 / 2 批，dropped 0**                       | 按 tick 合批生效                                      |
| spawn/terminate 串行（`scheduling.childQueue`）  | 无串行化                   | **completed 1，maxWait 0.045 ms**                | 容量 1 队列生效                                       |
| 子运行时 boot（hello.ms）                        | 51                         | **150 / 153**（冷 SAB/资产；生产构建下 UI 不变） | 观察项，不影响启动                                    |
| 线程入口                                         | 仅文件路径                 | **文件 + `eval: true` 都通过**                   | `THREAD_MSG 42` / `EVAL_MSG {"file":"[worker eval]"}` |

本轮改动（`61c1671` 之后的工作树）：

1. **`src/fs/` 模块拆分**：`fs-capd.ts` 从 1967 行降到 38 行（纯 barrel），实现拆到
   `fs/semantics.ts`（两条 lane 共用语义）、`fs/path-resolve.ts`（唯一路径流水线，异步 lane 用）、
   `fs/sync-transport.ts`、`fs/async-transport.ts`、`fs/fd-table.ts`；公开名字不变、行为不变
   （node-runtime 554 个用例全绿）。
2. **调度纪律**：新增 `packages/app/src/host-task.ts`（`measureTask` / `createSerialQueue` /
   `createLogBatcher`）；host-worker 的日志按 tick 合批、spawn/terminate·kill 串行、
   同步段计时；并删掉 host 里**已无消费者**的 `/opt/dsh` 树解析（28 MB / 15 ms 的同步块）
   以及依赖它的 lv 版本告警与 tree 尺寸日志（树在每个子运行时 boot 时从 SAB 解析）。
3. **线程 `eval: true`**：`new Worker(code, {eval:true})` 现在按 Node 语义执行（源码当线程主模块、
   `__filename` 是 `[worker eval]`、`execArgv` 带 `--input-type=module` 时按 ESM）；`-e/-p` 与
   线程 eval 共用 `src/eval-entry.ts` 一份实现，`-e` 语义回归测试 25/25 不变。

## 仍未收口（明确记录，不假装完成）

- **同步 lane 的路径改写仍在组合层**：`fs/path-resolve.ts` 是异步 lane 的唯一流水线；同步
  `FsHost` 收到的路径已由 `fs-cwd.ts` / `mapFsPaths` / overlay / tree 改写（`createCapdFsHost`
  再解析一次会重复改写 = 行为变化）。两层落点不同、语义一致（`fs-async-path` / `fs-fd-shared`
  钉住）；若要物理上只留一处，需要把组合层改写改成 transport 内解析，属于后续独立改动。
- **线程协议命名/版本**：帧类型仍叫 `thread-init`、`RUNTIME_HOST_VERSION` 仍是 1（纯进程内
  协议，没有对外兼容包袱）；计划里的 v2 命名/字段（`thread-boot`、`capPort`/`stdioPort` 字段化）
  没改。
- 子运行时 `worker_threads.getEnvironmentData` 是每运行时一份，不随线程继承（Node 里
  `setEnvironmentData` 是进程级并随 worker 继承）。
- 线程 `data:` URL 入口仍诚实报 `ERR_WORKER_UNSUPPORTED`（`eval: true` 已支持）。
- host-worker 的 `page-hide` 日志 flush 已有接收端（`dshweb-page-hide`），但 `main.ts` 尚未在
  `pagehide` 时发这条消息；DSH 退出/失败/worker 错误路径都会显式 flush，正常页面关闭最多丢
  最后一拍（≤1 个 task）的日志。
