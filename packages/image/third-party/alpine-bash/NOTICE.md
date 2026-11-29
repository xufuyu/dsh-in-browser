# 第三方说明：guest 里的真 bash（Alpine v3.20 aarch64 官方包）

guest 发行版 rootfs 里的 `/bin/bash` 由自建 Alpine 发行版提供（pins 见
`packages/image/distro/alpine-extra-apks.txt`）。本目录保留构建期可选装配路径使用的 apk
清单（`manifest.json`）与 GPL 合规说明；该装配路径当前未接线。

## 为什么需要

guest 的 Alpine 发行版自带 busybox（`/bin/sh`、`/bin/ash`），没有 bash。DSH 的模型 bash
工具按 `bash -c` 执行命令，终端也按 `bash --noprofile --norc -i` 启动，因此 guest 里需要
真正的 bash：

- 模型 bash 工具（`@deepseek-ai/dsh-tool-bash`）按 PATH 解析 `bash`（发行版 rootfs 的
  `/bin/bash`），需要 bash 语法、`$?`、退出码、`PS0`/`PROMPT_COMMAND` 探针；
- 终端/持久 shell 由 VM Worker 的 root 阶段把 `/bin/bash` 指向它（wrapper 保留“真 bash
  缺失时退回 busybox sh”的降级，见 `packages/runtime/src/vm-worker.ts`）。

## 版本与许可证

| 包 | 版本 | 许可 | 上游 |
| --- | --- | --- | --- |
| bash | 5.2.26-r0 | GPL-3.0-or-later | https://www.gnu.org/software/bash/bash.html |
| readline | 8.2.10-r0 | GPL-3.0-or-later | https://tiswww.cwru.edu/php/chet/readline/rltop.html |
| libncursesw | 6.4_p20240420-r2 | X11 | https://invisible-island.net/ncurses/ |

来源仓库：`https://dl-cdn.alpinelinux.org/alpine/v3.20/main/aarch64/`
（包清单与 sha256 见同目录 `manifest.json`；Alpine aports 版本提交号也在其中）。

## 源码获取（GPL-3.0-or-later 合规）

bash 与 readline 以 GPL-3.0-or-later 分发。二进制随本镜像分发，**对应源码**可从：

- bash：`https://ftp.gnu.org/gnu/bash/bash-5.2.26.tar.gz`
  （Alpine aports 的打包改动：`https://git.alpinelinux.org/aports/tree/main/bash?id=cafa24fc3e34934ba91ec3a55967c5cc229b0ad8`）
- readline：`https://ftp.gnu.org/gnu/readline/readline-8.2.tar.gz` 及 8.2.010 补丁集
  （Alpine aports：`https://git.alpinelinux.org/aports/tree/main/readline?id=82a5be9089f27b90b06a0b58392a1e1402483dfc`）

也可以直接从 Alpine 源码仓库取完整打包源码（aports commit 见 `manifest.json`）。
如果需要一个随镜像可离线保存的源码副本，构建 `pnpm image:build` 之后可运行
`packages/image/third-party/alpine-bash/fetch-source.sh`（走同样的 Alpine/GNU 下载，
产物在 `.work/bash-source/`，**不入库**）。

## 体积

| 文件 | 解压后 |
| --- | --- |
| `bin/bash.real` | 866 KB |
| `lib/libreadline.so.8` | 351 KB |
| `lib/libncursesw.so.6` | 396 KB |

树容器因此增加约 1.6 MB（gzip 后约 0.6 MB）。
