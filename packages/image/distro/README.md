# 自建 guest 发行版（Alpine + bash/bubblewrap + pnpm/npm）

`packages/image/dist/alpine.erofs` 用 unkernel 上游的 `guest/build.sh distro alpine`
在本仓库固定的 pins（+ 追加包）上构建。

## 为什么自建

- 上游 release 的 Alpine 只有 busybox sh；DSH 的 bash 工具/终端需要真 bash。
- bash/bubblewrap 作为 apk 装进 distro rootfs（`/bin/bash`、`/usr/bin/bwrap`），镜像树只保留
  capd / xdg-user-dir / boot.sh。VM Worker 的 `/bin/bash` wrapper 会先检测 `BASH_VERSINFO`，
  真 bash 存在时不覆盖；旧版本留在数据盘 overlay upper 层（`/data/distros/*/upper/bin/bash`）
  的 wrapper 会在每次冷启动时按标记清掉，否则它会把镜像里的真 bash 一直遮住。
- **pnpm 10 也在 distro rootfs**（不是 `/opt/dsh` 树容器）：它是系统级命令，按 npm 全局布局
  放在 `/usr/local/lib/node_modules/pnpm`，`/usr/local/bin/pnpm` / `/usr/local/bin/pnpx` 是
  软链。这样不依赖 `/opt/dsh` 的 9p 挂载，也不会因为树容器重建而丢包管理器。
- **npm 必须是真 npm**（`/usr/local/lib/node_modules/npm`）：pnpm 10 的
  `view`/`info`/`show`/`search`/`whoami`/`publish` 等命令是 pass-through
  （`cross-spawn.sync("npm", argv)`）。如果换成 "npm → pnpm" 兼容层，`view` 会再次映射回
  `pnpm view`，形成 `pnpm view → npm → pnpm view → …` 的无限递归，每层一个 guest `node`
  进程，直到 `GUEST_COMMAND_MAX_PROCS`（16）报 EAGAIN。

## rootfs 里的 node 工具链（pnpm 10 + npm 10）

```text
/usr/local/lib/node_modules/pnpm/           pnpm 10.18.3（pnpm.js 是稳定入口）
/usr/local/lib/node_modules/npm/            真 npm 10.9.4（已剪 man/docs/node-gyp，JS 已 minify）
/usr/local/bin/pnpm -> ../lib/node_modules/pnpm/pnpm.js
/usr/local/bin/pnpx -> ../lib/node_modules/pnpm/pnpx.js
/usr/local/bin/npm  -> ../lib/node_modules/npm/bin/npm-cli.js
/usr/local/bin/npx  -> ../lib/node_modules/npm/bin/npx-cli.js
```

- 装配逻辑：`packages/image/src/build/pnpm.ts` + `packages/image/src/build/npm.ts`；
  rootfs staging 入口：`packages/image/distro/stage-node-tools.mjs`。
- `build-alpine.sh` 把 staging 目录生成到 `$work/node-tools-rootfs`，然后给解压后的上游
  `guest/distro/alpine/build.sh` 打一个小补丁：在 `install_tree "$here/rootfs" "$stage"`
  之后 `cp -a "$KW_DSHWEB_NODE_TOOLS_ROOTFS/." "$stage/"`。不走 `alpine/rootfs` 是因为
  第三方 JS 没有 SPDX 头，`install_tree` 会按头块规则拒收/改写。
- `mktree.py` 会把新增路径归一成 `root:root` + 上游 epoch mtime，镜像可复现。
- 不携带 pnpm 的 `dist/node_modules`（node-gyp 及其依赖，~7 MB）：guest 没有编译工具链，
  native build 本来不成立；纯 JS 安装不受影响。npm 的 `node_modules/node-gyp` 同理删掉，
  另外删掉 `man/`（0.58 MB）与 `docs/`（1.54 MB）——guest 里没有 man 阅读器。
- **npm 的 JS 用 terser minify**（纯 JS）：5.2 → 约 2.5 MiB。镜像本身是 zstd-15 压缩
  （`KW_EROFS_COMPRESS` 默认 `zstd,level=15`）；不用 esbuild/rolldown 是因为构建机是 WSL，
  读的是 Windows 侧 `pnpm install` 的 node_modules，里面只有 `@esbuild/win32-x64`。
- 版本固定：pnpm 10.x（pnpm 11 起 store index 无条件 `require("node:sqlite")`，本运行时
  没有）；npm 10.x（Node 22/24 自带的版本）。

## 当前产物

- image id：`alpine-3.24.4-909913d835c14ea3`
- sha256：`cda9dd87f20907534464824c1ab020ebf4925326d2971697af75dd53898cb458`
- size：26,615,808 B（含开发工具集与 Python + pip）
- base bundle：`base-783eae33ccfd4f89`（`node_modules/unkernel/dist/unkernel.wasm`）
- 额外 apk（除上游 doas/doas-sudo-shim）：bash、readline、ncurses、bubblewrap、libcap2；
  开发工具集 `git`、`ca-certificates`、`curl`、`jq`、`unzip`、`zip`、`file`、`less`、
  `htop`、`ncdu`、`tree` 及其依赖；以及 `python3` + `py3-pip`（**不预装任何 Python 包**）。
  版本/哈希见 `alpine-extra-apks.txt`。
- rootfs 内置 pnpm 10.18.3；上游 rootfs overlay 原样保留：`/usr/local/bin/bwrap` 是上游的
  seccomp 兼容 shim（内核没有 seccomp；shim 去掉 `--seccomp FD` 后 exec `/usr/bin/bwrap`）。

## 构建

要求：Linux（WSL2，ext4 文件系统，不要在 `/mnt/d` 上构建）、Node ≥24（JSPI）、
Zig 0.16、python3、zstd CLI、GNU tar/findutils、网络（首次下载 minirootfs/apk/erofs-utils）。

```bash
# 1) 在 Windows 侧导出上游源码（git archive 保留 symlink；直接拷工作树会把 symlink
#    变成普通文件，install_tree 会报 "has no header block"）
git -C ref/unkernel archive --format=tar -o /tmp/unkernel-src.tar HEAD

# 2) WSL2 里：
cd packages/image/distro
./build-alpine.sh /tmp/unkernel-src.tar /path/to/unkernel.wasm out
```

`build-alpine.sh` 会：解 tar 到 ext4 工作目录 → 统一 CRLF → 把 `alpine-extra-apks.txt`
插进 `guest/distro/alpine/pins.sh` 的 `ALPINE_APKS` → 生成 pnpm/npm rootfs staging
（`node stage-node-tools.mjs`）并给上游 `guest/distro/alpine/build.sh` 注入 `cp -a` → 调上游
`KW_BASE_OUT=... KW_DISTRO_FORMATS=erofs ./guest/build.sh distro alpine` → 把
`alpine.erofs` / `.id` / `distros.json` 拷到 `out/`。

构建完成后把它放到页面实际加载的位置：

```bash
cp out/alpine.erofs packages/image/dist/alpine.erofs
```

`alpine.erofs` 是 gitignore 的发布产物；改 pins/构建脚本时要同步更新本文件的 image id /
sha256。验证：启动 guest 后确认 `bash --version` = 5.3.9、`bwrap --version` = 0.12.0、
`git --version`、`jq --version`、`python3 -V`、`pip --version`、`user` uid 1000、
Alpine 3.24.4。
