# @dshweb/status

DSH 设置页里的 **dshweb** 面板：一台跑在浏览器里的 Linux 后端的**资源设置 + 运行监控 +
数据盘管理**。

- **概览**：CPU / 内存 / 数据盘 / 网络四张实时卡片（每 2 s 采样），页面/虚拟机/DSH 状态、
  启动耗时，以及可折叠的启动进度与块 I/O 计数；
- **设置**：vCPU、内存、数据盘容量、wisp 网络（服务器 + DoH）。保存后按页面返回的
  `warnings` / `restartRequired` 原样提示，并可从面板重启页面让设置生效；
- **数据盘**：持久盘信息 + 导出 / 导入 / 清空（两段式确认）。

样式直接使用 DSH 自己的设置页语言：`--dsw-alias-*` 颜色、`--dsw-radius-*` 圆角、
官方 settings-plugins 的 tabs（13px、22px 间距、2px 下划线）、settings-models 的
rowCard / 32px 输入框 / 32px 按钮。不引入 Tailwind、外部字体或 ui-primitives。

源码是 **TypeScript/TSX**（`src/client/`），与 `@dshweb/preview` 共用
`packages/plugin-kit` 的控件与 token 样式；`lib/client.js` 是 rolldown 打出来的
单文件经典脚本（`pnpm client:build`，`image:build` 会自动先跑）。

## 数据从哪来

DSH 前端跑在 iframe（`/proxy/<port>/`）里，拿不到页面的 IndexedDB / Web Lock / unkernel
数据盘。页面把控制面挂在 `parent.__dshwebBridge.control(op, payload)` 上（见
`packages/app/src/main.ts` 的 `installBridge`），插件沿同源父链找它：

| op               | payload                               | 返回                                                                    |
| ---------------- | ------------------------------------- | ----------------------------------------------------------------------- |
| `status`         | —                                     | `MachineStatus` 快照（phase/vm/dataDisk/dsh/network/boot/page…）        |
| `metrics`        | —                                     | `VmMetrics`：内核计数 + guest `/proc` 采样（CPU 繁忙度、内存、`/data`） |
| `config.get`     | —                                     | `{config, defaults, persisted, restartRequired, warnings}`              |
| `config.set`     | 部分 `PageConfig`                     | 同上 + `changed`；非法值逐条 warning 后忽略                             |
| `restart`        | —                                     | `{scheduled:true, url}`：500 ms 后重载页面（保留数据盘）                |
| `network.probe`  | `{servers?: string[]}`                | `{results:[{server,ok,ms,error}]}`：页面侧真实 WebSocket 握手           |
| `exportDataDisk` | `{download?: true}`                   | `{bytes,sizeBytes,filename}`；`download:true` 时页面触发下载            |
| `importDataDisk` | `File` / `Uint8Array` / `ArrayBuffer` | `{blocks,sizeBytes}`；成功后页面自动重启                                |
| `clearData`      | —                                     | `{scheduled:true,url}`；页面记下清理标记，下一次启动前执行删除          |

错误一律**原样显示真实 message**（非持久盘不能导出、另一个标签页持有盘时不能覆盖、
导入文件为空……由页面产生，插件不翻译、不吞掉）。监控采样失败时显示“未采样：原因”，
不把 0 当成真实值。

## 设置语义（都是“下次启动生效”）

`PageConfig`（localStorage `dshweb-config:v2`；`v1` 读取时迁移一次）：

| 键                | 默认                           | 范围                     | 说明                                                                       |
| ----------------- | ------------------------------ | ------------------------ | -------------------------------------------------------------------------- |
| `cpus`            | 建议值（宿主线程一半，最多 4） | 1–8                      | guest vCPU；SMP 不可用时内核会退回 1                                       |
| `memoryMiB`       | 2048                           | 512–8192                 | guest 内存；分配失败时内核按回退表换更小的，实际值看 `status.vm.memoryMiB` |
| `dataDiskSizeMiB` | 4096                           | 4096–65536               | 内核数据盘模板本身就是 4 GiB（稀疏 kwsparse），**盘只增不减**              |
| `network.mode`    | `off`                          | `off`/`wisp`             | 只有 wisp + 至少一个服务器才真的装网卡                                     |
| `network.servers` | `[]`                           | 最多 8 个                | `ws://` / `wss://`；启动时交给 unkernel 的 wisp 后端竞速                   |
| `network.doh`     | `auto`                         | `auto`/`off`/`https://…` | 只影响 guest 的 DNS；`auto` = 内核默认 AliDNS                              |

保存后 `changed` 里的键都会出现在 `restartRequired`（页面启动参数在创建 VM 时固定），
面板显示“已保存的设置需要重启页面后生效：vCPU、内存…”，点「立即重启」才应用。重启只重载
页面、保留数据盘；DSH 进程会在下一次启动时重新 spawn。

## 插件契约（与官方 client 插件同一套）

```jsonc
{
  "name": "@dshweb/status",
  "type": "module",
  "main": "lib/index.js",
  "exports": {
    ".": "./lib/index.js",
    "./client": "./lib/client.js",
    "./package.json": "./package.json",
  },
  "dsh": {
    "client": { "platform": "web" },
    "bundle": { "patch": "cordis.patch.yml" }, // 可选：按普通 bundle 安装/启用的入口
  },
}
```

- `lib/client.js` 必须是**经典脚本**：浏览器以
  `<script src="plugins/@dshweb/status/client.js?rev=…">` 直接加载，唯一入口是
  `window.__ModuleLoader__.load({ id: '@dshweb/status', factory })`；写成 ESM 会语法错，
  `image:blob` 也会显式跳过对它的降级。
- **只 `require('react')`**，不引入官方 UI primitives（版本耦合会让整个 slot entry 崩溃）。
- **factory 无副作用**；样式是组件内的 `<style data-plugin-css=…>`，随面板卸载移除，
  重复 materialize 不叠加。
- 注册槽位：`settings.section`，`{ id: 'dshweb', order: 25, label: 'dshweb' }`，排在
  「Agent 预设」(20) 之后。
- 可访问性：tabs 用 `role=tablist/tab/tabpanel` + 方向键；开关用 `role=switch` +
  `aria-checked`；错误用 `role=alert`；不用原生 `confirm()`。

## e2e 选择器

| 选择器                                                                                                            | 含义                 |
| ----------------------------------------------------------------------------------------------------------------- | -------------------- |
| `[data-dshweb-status]`                                                                                            | 面板根节点           |
| `[data-dshweb-tab="overview\|settings\|data"]`                                                                    | 三个 tab（共享 kit） |
| `[data-dshweb-metric="cpu\|memory\|disk\|network"]`                                                               | 监控卡               |
| `[data-dshweb-row="…"]`                                                                                           | 状态/数据盘行        |
| `[data-dshweb-field="cpus\|memory\|disk\|network\|servers\|doh"]`                                                 | 表单分组             |
| `[data-dshweb-input="disk-size\|doh"]`                                                                            | 原生 input/select    |
| `[data-dshweb-choice="cpus\|memory"]`                                                                             | 离散选项             |
| `[data-dshweb-action="save\|reset\|restart\|probe\|refresh\|export\|import\|clear\|clear-confirm\|clear-cancel"]` | 按钮                 |
| `[data-dshweb-banner="bad\|warn\|ok\|info"]`                                                                      | 横幅                 |
| `[data-dshweb-status-file]`                                                                                       | 隐藏 file input      |

## 镜像装配

`packages/image/src/build/extras.ts` 把整个包拷进镜像（**不进输入树、不走硬链接**）：

```text
dist/image/
  node_modules/@dshweb/status/{package.json,lib/index.js,lib/client.js,cordis.patch.yml,README.md}
  dshweb/status.patch.yml        ← 启动 overlay patch（绝对路径插入 Loader 行）
```

页面真正加载的是 `dsh-tree.bin`，所以插件改动要重新构建：

```bash
pnpm client:build     # 从 src/client/ 重建插件的 lib/client.js（rolldown）
pnpm client:check     # 校验产物与源码一致（CI/提交前）
pnpm image:build && pnpm image:blob && pnpm --filter @dshweb/app worker:assets
```

`pnpm image:build` 内部会先跑 `client:build`，所以日常不需要手动两步。

## 验证

```bash
node --test "packages/plugin-status/test/*.test.mjs"
pnpm typecheck
pnpm client:check                                        # lib/client.js 与 src 一致
```

真浏览器验证用临时 Playwright 脚本（仓库不提交 e2e）：进设置页 dshweb，改 vCPU、保存、
重启，断言 `status.vm.cpus` 生效；数据盘页导出触发下载。

## 已知限制

- 监控是**每 2 s 一次 guest `sh` 采样**（`/proc/stat`、`/proc/meminfo`、每 5 拍一次 `df`），
  设置页关闭后停止；采样失败显示原因，不持续重试。
- 网络“测试连接”只验证 `ws://`/`wss://` 握手可达，**不代表**内核一定能经该 wisp 出网
  （还需要 DNS/TCP 转发）。
- 导出的是已提交块（unkernel 语义），运行中最新写入可能不在文件里。
- 数据盘模板 4 GiB；配置小于 4 GiB 会被页面拒绝（`v1` 的 512 MiB 会按 4 GiB 迁移）。
