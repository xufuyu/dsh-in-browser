# 第三方组件与许可证

本仓库以 **GPL-3.0-or-later** 发布，完整文本见 [LICENSE](LICENSE)。

构建产物（`dsh-tree.bin`、`alpine.erofs`、`unkernel.wasm`、`rustls.wasm`、站点 JS）还包含
下列第三方组件。**分发构建产物时**，这些组件的许可证文本与对应源码获取方式必须一并提供；
只发布仓库源码不触发这些义务，但官方预览页会分发产物，因此站点上保留 `/licenses` 页面，
并链接回本文件。

## 1. DeepSeek Harness（MIT）

| 项     | 值                                                                                        |
| ------ | ----------------------------------------------------------------------------------------- |
| 包     | `@deepseek-ai/dsh`、`dsh-base`、`dsh-web-app`、`dsh-web-frontend` 及镜像树内的官方 bundle |
| 版本   | 0.2.2-rc.5（唯一版本源：根 `pnpm-workspace.yaml` 的 catalog）                             |
| 许可证 | MIT，Copyright (c) 2026 DeepSeek                                                          |
| 上游   | https://github.com/deepseek-ai/deepseek-harness                                           |

镜像树由 `pnpm image:tree` 安装；各包的 `LICENSE` 原样保留在 `dist/image`（因此也在
`dsh-tree.bin` 内）。本仓库不修改官方 DSH 的任何一行代码。

## 2. unkernel（MIT AND GPL-2.0-only）

| 组件                                           | 许可证                              | 说明                              |
| ---------------------------------------------- | ----------------------------------- | --------------------------------- |
| JavaScript SDK（`js/`、`web/`、SDK 测试）      | MIT，Copyright (c) 2026 Pooya Parsa | 本仓库 `import` 的是这部分        |
| `unkernel.wasm`                                | GPL-2.0-only                        | Linux 7.3 + Alpine BusyBox 1.37.0 |
| `virgl.wasm`、`kwvk-naga.wasm`（若随产物分发） | GPL-2.0-or-later                    | guest GL / Vulkan 翻译器          |

`unkernel.wasm` 是 VM 里运行的**独立程序**（由 MIT SDK 作为数据加载），不是本仓库代码的
链接库；本仓库不修改它。

本仓库有少量文件改写自 unkernel 的 MIT 代码：`packages/app/src/classic/proxy-ws.ts`
（由 `web/public/vm-ws.js` 改写）、`packages/node-runtime/src/net/wisp.ts` 与
`wisp-transport.ts`（由 `js/core/net-wisp.ts` 改写）。这些文件在本仓库以 GPL-3.0-or-later
分发，并保留原 MIT 版权署名；MIT 许可允许并入 GPL 作品。

**对应源码获取：**

- unkernel 0.2.0-261125-cec0a49：https://github.com/pithings/unkernel
- Linux 7.3：https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git 的对应 stable
  tag，加上 unkernel 的 `kernel/patches/linux`（含 `arch/wasm`）
- BusyBox 1.37.0：https://busybox.net/downloads/busybox-1.37.0.tar.bz2，以及 Alpine aports
  `main/busybox` 的打包改动

## 3. Alpine guest 发行版（`alpine.erofs`）

- Alpine 3.24.4（aarch64 / musl），image id `alpine-3.24.4-909913d835c14ea3`。
- 额外安装的包：见 `packages/image/distro/alpine-extra-apks.txt`（bash、readline、ncurses、
  bubblewrap、libcap2、git、curl、jq、unzip、zip、file、less、htop、ncdu、tree、python3、
  py3-pip 及其依赖），以及 Alpine minirootfs 的基础包。
- 这些二进制各自保留原许可证，包括 **GPL-2.0-only**（git、busybox 等）、**GPL-3.0-or-later**
  （bash、readline、less 等）、MIT / BSD / X11 / Apache-2.0 / PSF-2.0 等。
- 源码：Alpine aports 的 v3.24.4 分支（https://gitlab.alpinelinux.org/alpine/aports），
  每个包的 `APKBUILD` 给出 upstream source 与版本；镜像内 `/usr/share/licenses/unkernel`
  保留 unkernel 自己新增文件的许可说明。
- 已单独整理的单包说明（注意：这两份 NOTICE 描述的是较早的可选装配路径，当前 rootfs 的
  完整清单仍需由构建生成）：
  `packages/image/third-party/alpine-bash/NOTICE.md`、
  `packages/image/third-party/alpine-bwrap/NOTICE.md`。

> 待接线：`image:build` 从 rootfs 的 `/lib/apk/db/installed` 生成完整包清单（名称 / 版本 /
> 许可证 / 源码 URL），输出到站点 `/licenses`。在这之前，上面这份清单是当前已发布包的
> 人工汇总。

## 4. Node 运行时与 TLS

| 组件                                                          | 许可证                  | 说明                                                         |
| ------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------ |
| Node.js 24.22.3 `lib/**`                                      | MIT，Copyright Node.js  | `packages/node-runtime/vendor/`（构建期从 pinned Node 导出） |
| `dshweb-rustls` 包装层                                        | GPL-3.0-or-later        | `packages/node-runtime/rustls-wasm/`                         |
| rustls 0.23.46 / rustls-rustcrypto / webpki-roots / getrandom | Apache-2.0 OR MIT / ISC | 编译进 `assets/rustls.wasm`；版本见 `Cargo.lock`             |
| `@img/sharp-wasm32` 0.35.5                                    | Apache-2.0              | 镜像树内的 wasm 替身                                         |
| `@vscode/ripgrep`                                             | MIT                     | 镜像树内的 `rg` 二进制                                       |

## 5. 镜像树内其它第三方包

镜像树是 npm 依赖闭包，包含 MIT / Apache-2.0 / ISC / BSD / MPL-2.0 等包，例如
`@deepseek-ai/libreoffice-kit`（MPL-2.0）、`@deepseek-ai/node-addon-system`（BSD-3-Clause）、
`openai`（Apache-2.0）。它们以**独立 npm 包**形式随镜像树分发，各包的 `LICENSE` 与
`NOTICE` 原样保留在树内；本仓库代码不链接它们。

## 6. 站点与构建期依赖

- 随站点分发的 JS：React 18（MIT）、fflate（MIT）等，见各包 `LICENSE`。
- 只在构建期使用、不随产物分发：Vite（MIT）、rolldown（MIT）、TypeScript（Apache-2.0）、
  Prettier（MIT）、oxlint（MIT）、Lightning CSS（MPL-2.0）。

## 7. 源码提供与书面 offer

- 本项目源码：https://github.com/xiaosuawa/dsh-in-browser
- 构建产物的对应源码：本仓库对应 tag 的源码 + 上面列出的上游源码。
- 对 GPLv2-only 组件（Linux、BusyBox、git 等），本仓库以“随二进制提供源码获取方式 + 可通过
  仓库 Issues 索取书面副本”的方式满足 GPLv2 §3；对 GPLv3 组件，源码通过同一网络位置提供
  （GPLv3 §6(d)）。
- 离线源码副本：`packages/image/third-party/alpine-bash/fetch-source.sh`、
  `packages/image/third-party/alpine-bwrap/fetch-source.sh`（其余包可按 aports 的 `APKBUILD`
  获取）。

## 8. 无担保

这些组件按各自许可证“按原样”提供，不附带任何明示或暗示的担保；详见各许可证文本。
