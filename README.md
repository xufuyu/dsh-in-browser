# DSH in Browser

[![CI](https://github.com/xiaosuawa/dsh-in-browser/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaosuawa/dsh-in-browser/actions/workflows/ci.yml)

把 [**DeepSeek Harness**](https://github.com/deepseek-ai/deepseek-harness) 原样跑在浏览器标签页里：官方 DSH 不做任何修改，
也不需要远端 DSH 后端。

> 仓库名是 **DSH in Browser**（避免和官方 `dsh web` CLI 混淆）；代码里的 `@dshweb/*` 包名是历史标识，保持不变。

基于 [unkernel](https://github.com/pithings/unkerne) Wasm aarch64 Linux VM 与 WebWorker Node 运行时，在你的浏览器里运行一个真实的 DSH，并能够真的安装第三方插件。

> 本项目仍处于早期，可能在许多细节处会有问题，例如部分 node 运行时的模拟，欢迎各位大佬参与共享。
>
> 本项目大量借助 DSH 与 DS 进行开发，AI 含量极高，不是每一行代码都经过人的审阅，但还是倾注了作者许多的时间和心血。

## 架构

```text
页面主线程（packages/app/src/main.ts）
├── vm-worker（@dshweb/runtime）       unkernel VM
│     ├── /            alpine.erofs（HTTP Range 懒读）
│     ├── /opt/dsh     dsh-tree.bin → 9p（DSH 本体，只读）
│     ├── /data        ext4 数据盘（IndexedDB 上的 CowDisk，默认 4096 MiB）
│     └── guest: capd（Rust，AF_VSOCK）
├── host-worker（packages/app/src/host-worker.ts）
│                                     Broker（SAB 同步/异步帧）+ 唯一的 RuntimeHost
│     ├── node-host-worker ×N         每个子进程一个 NodeRuntime（DSH CLI / node 命令）
│     ├── node-thread-worker ×M       真 Worker 线程（worker_threads / sharp pthread）
│     ├── /opt/dsh 走本地只读树
│     ├── /data、/tmp 走 capability 通道
│     └── HTTP/PTY 帧 relay → 页面
└── iframe(/proxy/<port>/)            官方 DSH 前端
      ├── fetch / SSE / WebSocket → Service Worker → 页面 relay → guest 真 listener
      └── /plugins/** → SW → 页面 → guest
```

## 仓库结构

| 路径                      | 作用                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------ |
| `packages/app`            | 浏览器壳：启动 UI、VM Worker、Broker、DSH Worker、Service Worker、iframe 代理        |
| `packages/runtime`        | 机器生命周期、数据盘租约、capability broker/client、vm-worker 入口                   |
| `packages/node-runtime`   | 浏览器里的 Node 运行时（loader / bindings / fs / http / crypto / zlib / vm 等假面）  |
| `packages/capd`           | Rust guest 守护进程：path → fd 语义的 fs 能力 + AF_VSOCK                             |
| `packages/image`          | 镜像目录（`dist/image` = `/opt/dsh`）+ 树容器 + 构建/探针                            |
| `packages/guest`          | guest 侧启动脚本（`boot.sh`、`xdg-user-dir`）                                        |
| `packages/plugin-status`  | `DSH in Browser` 设置 section（内部 id 仍是 `dshweb`）：资源设置、监控、数据盘、关于 |
| `packages/plugin-preview` | DSH 右侧栏预览 tab：本机地址走 `/proxy`，外部 URL 直连                               |
| `packages/plugin-files`   | DSH 右侧栏文件页：路径栏 + 目录列表 + 编辑器，接管官方 `files` tab                   |
| `packages/plugin-kit`     | 插件共享的 TSX 控件与 DSH token 样式                                                 |
| `packages/tools`          | 开发期工具（本地 wisp 服务器）                                                       |

## 环境要求

- Node.js >= 22（`pnpm install` 会安装仓库内 Node 24；镜像/探针命令需要带 JSPI 的 Node 24）
- pnpm
- 现代浏览器：WebAssembly JSPI、ES Module Service Worker、`SharedArrayBuffer`
- 页面必须处于 **cross-origin isolation**（`COOP: same-origin` + `COEP: require-corp`）；
  `vite dev` / `preview` 已配置

## 快速开始

```bash
pnpm install

# 1) DSH 输入树（一次性，约 470 MB / 42k 文件）
pnpm image:tree

# 2) 交叉编译 capd（Rust aarch64-musl），产出 packages/image/.work/deps/capd
pnpm image:capd

# 3) 装配镜像目录（dist/image = guest 的 /opt/dsh）
#    先由 rolldown 把插件的 TS/TSX 重打成 lib/client.js，再装配镜像
pnpm image:build
# 只重建插件产物 / 校验产物是否最新
pnpm client:build
pnpm client:check

# 4) 打成宿主只读容器（dist/dsh-tree.bin，页面真正加载的东西）
pnpm image:blob

# 5) 启动开发服务器（worker:assets 发布带 hash 的 tree/rootfs，并生成虚拟资产清单）
pnpm dev     # http://localhost:5173/
```

`packages/image/dsh` 是只读输入（npm 原样的树）。`image:build` 直接读它，把结果装配进
`dist/image`；`dist/image` 就是 guest 的 `/opt/dsh` 的全部内容。

`packages/node-runtime/assets/rustls.wasm`（`node:tls` 的客户端 TLS）是**入库的发布物**，
源码在 `packages/node-runtime/rustls-wasm/`（Rust + rustls）。改它之后重建：

```bash
pnpm --filter @dshweb/node-runtime build:tls-wasm
```

## VM 内的环境

自建 Alpine 发行版（`alpine.erofs`）内置常用开发工具，并通过 kwcmd 提供了一个基于 WebWorker 的 Node 运行时：

DSH 运行时依赖:

- bash、readline、ncurses、bubblewrap、libcap2

开发工具集:

- `git`、`ca-certificates`、`curl`、`jq`、`unzip`、`zip`、`file`、`less`、`htop`、`ncdu`、`tree` 及其依赖；以及 `python3` + `py3-pip`。

rootfs 的构建与装配见 `packages/image/distro/README.md`。

## 部署（Cloudflare Pages，CI 直传）

官方预览页走 **Pages Direct Upload**，由 [deploy-preview.yml](.github/workflows/deploy-preview.yml)
手动触发。Pages 单文件上限 25 MiB、构建超时 20 分钟，所以：

- `dsh-tree.bin`（27.8 MiB）与 `alpine.erofs`（25.4 MiB）**不进 Pages**：构建后由
  [deploy-preview.mjs](packages/app/build/deploy-preview.mjs) 上传到 R2，`/images/*` 由
  [functions/images/\[\[path\]\].ts](functions/images/[[path]].ts) 同源代理（透传 Range/206）。
- 两个大文件作为 release 资产由 CI 下载；本地重建镜像后上传一次。
- Pages 只收 `packages/app/dist` 的壳；`_headers` 里的 COOP/COEP 是 cross-origin isolation
  的硬要求，不能漏。

一次性准备：

```bash
pnpm exec wrangler r2 bucket create dsh-in-browser-blobs
pnpm exec wrangler pages project create dsh-in-browser --production-branch main
gh secret set CLOUDFLARE_API_TOKEN   # Pages:Edit + R2:Edit
gh secret set CLOUDFLARE_ACCOUNT_ID
```

发布：先把两个大文件传到 release，再在 Actions 里跑 `Deploy preview`（输入 release tag 与
Pages branch）。R2 binding 写在 [wrangler.toml](wrangler.toml) 的 `[[r2_buckets]]`（`BLOBS`）。

```bash
gh release create preview-assets-<date> \
  packages/image/dist/dsh-tree.bin packages/image/dist/alpine.erofs
```

## 本地 wisp（开发/测试）

本项目 VM 内的完整网络访问需要依赖 Wisp 以实现对底层 TCP / UDP 包的收发。
仓库自带一个只监听回环地址的 Wisp v1 服务器：

```bash
pnpm wisp                    # ws://127.0.0.1:6001
pnpm wisp --port 7000 --allow example.com --verbose
```

然后在设置页 → `dshweb` → 设置 → 网络选 `wisp`，填 `ws://127.0.0.1:6001`，保存并重启。
默认绑定 `127.0.0.1`、出站不限制；不要把 `--host 0.0.0.0` 的实例暴露到不可信网络。
协议实现与 `packages/node-runtime/src/net/wisp.ts` 的客户端对齐。

## 验证

```bash
pnpm typecheck

# Node 运行时单测（含 Node 24 上游用例）
cd packages/node-runtime && pnpm test
pnpm test:upstream
pnpm audit:bindings

# 镜像侧探针（VM 冷启动、capd、fd 读写、软链遍历；镜像目录以 9p 挂进 guest）
pnpm image:probe

# 插件：产物新鲜度 + mock 页面单测
pnpm client:check
node --test "packages/plugin-status/test/*.test.mjs"
node --test "packages/plugin-preview/test/*.test.mjs"
node --test "packages/plugin-files/test/*.test.mjs"
```

## 已知限制

- `crypto` 的非对称部分（证书、签名、TLS 服务端）不可用；`zlib` 的 brotli 只支持解压，
  zstd 解码真实、编码为合法的 store 帧（不压缩）。
- TLS 客户端可用（rustls wasm），TLS 服务端与 HTTP/2 不可用。
- AsyncLocalStorage 是近似实现（跨微任务可能串上下文）。
- 工作区会话需要用户自己登录 / 配置 API Key；本仓库不附带任何凭据。
- 若不配置 Wisp 服务器，外网访问将受限。
- 以及其他已知或未知的 Node Runtime 模拟不到位。

## 许可证

Copyright (C) 2026 xiaosu。

本项目以 **GNU General Public License v3.0 or later**（`GPL-3.0-or-later`）发布，完整文本见
[LICENSE](LICENSE)。源码：<https://github.com/xiaosuawa/dsh-in-browser>。

构建产物（`dsh-tree.bin`、`alpine.erofs`、`unkernel.wasm`、`rustls.wasm`）还包含第三方组件；
分发时的许可证文本与对应源码获取方式见 [THIRD-PARTY.md](THIRD-PARTY.md)。

本项目是非官方项目，与 DeepSeek 没有隶属关系。DeepSeek Harness 本身以 MIT 发布。
