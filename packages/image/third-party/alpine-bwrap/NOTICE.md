# 第三方说明：guest 里的 bubblewrap（Alpine edge aarch64 官方包）

DSH 的 Linux sandbox runner chain 是 `bwrap` → `landlock`（`@deepseek-ai/dsh-sandbox-local`）。
本仓库的 guest（Alpine + unkernel Linux）里：

- **Landlock 不可用**：内核 syscall 表没有 `landlock_create_ruleset` 等（返回 `ENOSYS`，
  不是 `EOPNOTSUPP`），`landlock-run --probe` 按契约 fail-closed 退出 125；
- **bwrap 可用**：内核对 `unshare(CLONE_NEWUSER|CLONE_NEWNS|CLONE_NEWPID|CLONE_NEWNET)`、
  `mount`（tmpfs / bind / remount-ro / devpts / proc）都支持，bwrap 在 root 与 uid 1000
  下都能建起沙箱并真实执行文件约束。

guest 发行版 rootfs 的 `/usr/bin/bwrap` 由自建 Alpine 发行版提供。本目录保留构建期可选
装配路径使用的 apk 清单（`manifest.json`）与 LGPL/GPL 合规说明；该装配路径当前未接线。

## 版本与许可证

| 包 | 版本 | 许可 | 上游 |
| --- | --- | --- | --- |
| bubblewrap | 0.13.1-r0 | LGPL-2.1-or-later | https://github.com/containers/bubblewrap |
| libcap2 | 2.78-r1 | BSD-3-Clause OR GPL-2.0-only | https://sites.google.com/site/fullycapable/ |

来源仓库：`https://dl-cdn.alpinelinux.org/alpine/edge/main/aarch64/`
（包清单与 sha256 见同目录 `manifest.json`；Alpine aports 版本提交号也在其中）。

## 源码获取（LGPL / GPL 合规）

bubblewrap 以 LGPL-2.1-or-later 分发、libcap 以 BSD-3-Clause / GPL-2.0-only 双许可分发。
二进制随本镜像分发，**对应源码**可从：

- bubblewrap：`https://github.com/containers/bubblewrap/releases/download/v0.13.1/bubblewrap-0.13.1.tar.xz`
  （Alpine aports 打包改动：`https://git.alpinelinux.org/aports/tree/main/bubblewrap?id=052fd5f5ebf9ec50896aa66c73132a5acfd3a750`）
- libcap：`https://www.kernel.org/pub/linux/libs/security/linux-privs/libcap2/libcap-2.78.tar.xz`
  （Alpine aports：`https://git.alpinelinux.org/aports/tree/main/libcap?id=7daca2f1f7480ef116712b7763095bc5b2937838`）

也可以直接从 Alpine 源码仓库取完整打包源码（aports commit 见 `manifest.json`）。
如果需要一个随镜像可离线保存的源码副本，构建 `pnpm image:build` 之后可运行
`packages/image/third-party/alpine-bwrap/fetch-source.sh`（产物在
`.work/bwrap-source/`，**不入库**）。

## 体积

| 文件 | 解压后 |
| --- | --- |
| `bin/bwrap.real` | 67 KB |
| `lib/libcap.so.2` | 67 KB |

树容器因此增加约 134 KB（gzip 后更小）。

## 失败语义（不伪造能力）

下载失败、sha256 不符、包被仓库撤下时，`extras.ts` 只 **warn 并跳过**：镜像里不会留下
`bin/bwrap` 或半套文件，于是 `sandbox-local` 的探针如实得到 `unusable`，`workspace-write`
仍像现在一样拒绝执行（用户可切 `danger-full-access`）——**绝不因为装配失败就假装 full
enforcement**。离线构建可用 `DSHWEB_SKIP_BWRAP_DOWNLOAD=1` 显式跳过。

## 可复现性注意

清单钉在 Alpine **edge** 的 `0.13.1-r0`。edge 是滚动仓库，包升级后旧 apk 会从 CDN 消失；
那时构建会回退并告警。若要长期钉死，可把 `manifest.json` 的 `repo` 换成一个仍带同版本包的
稳定发行版仓库（需同步更新 sha256），或把两份 apk 存进制品库。
