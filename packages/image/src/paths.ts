/**
 * 仓库根与**所有输入/产物的位置**。**只写这一处**。
 *
 * 单独一个文件是因为 `resolve(import.meta.url, "..")` 会把**文件**当目录来退：本文件在
 * `src/` 还是 `src/build/` 决定了要退几层，退错时 `mkdirSync` 会把不存在的目录建出来，
 * 症状会伪装成"文件莫名其妙丢了"。
 *
 *   dsh/            **输入**：npm 原样的 DSH 树，构建期只读（`node_modules` 不进 git）。
 *   .work/deps/     **输入**：capd 的交叉编译产物（进树容器的 `bin/capd`）。
 *   dist/image/     **产物**：唯一的最终镜像目录，就是 guest 里的 `/opt/dsh`；
 *                   `pnpm image:blob` 把它封成树容器。
 *
 * 从本文件（`packages/image/src/paths.ts`）出发：`..` → src，`../..` → image，
 * `../../..` → packages，`../../../..` → 仓库根。
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = resolve(fileURLToPath(import.meta.url), "../../../..");

/** 本包根（`packages/image`）。 */
export const IMAGE_PKG = resolve(REPO, "packages", "image");

/** 中间产物的根。可整体删除，重建即恢复。 */
export const WORK_DIR = resolve(IMAGE_PKG, ".work");

/** guest 侧依赖：capd 二进制（交叉编译产物）与镜像构建要用的临时物。 */
export const GUEST_ROOT = resolve(WORK_DIR, "deps");

/** capd 的交叉编译产物（`pnpm image:capd` 生成）。 */
export const CAPD_PATH = resolve(GUEST_ROOT, "capd");

/**
 * **物料化的 DSH 原树** —— 构建唯一输入。
 *
 * 它就是 `packages/image/dsh/`：`package.json` 与 `pnpm-workspace.yaml` 进 git，
 * `node_modules` 由 `pnpm install` 生成（约 42k 文件）。不放在 `.work/` 里，因为它是
 * **输入**而不是中间产物 —— 清理 `.work/` 不该把它清掉。
 */
export const DSH_TREE = resolve(IMAGE_PKG, "dsh");

/** 输入树的 `node_modules`。构建期一个字节都不写。 */
export const DSH_NODE_MODULES = resolve(DSH_TREE, "node_modules");

/**
 * 官方前端 dist —— 页面壳做静态直出时的输入。
 *
 * 它随 DSH 输入树一起装（`DSH_TREE/node_modules`），版本与镜像绑死。页面壳在
 * dev/build 时把它 emit 到站点根（`/assets/*`），于是首屏资源不走 VM。
 * 页面壳的构建配置**不 import 这里**（那边的 tsconfig 没有 Node 类型），
 * 路径是对着这里手抄的一份，改动时两边一起改。
 */
export const DSH_FRONTEND_DIST = resolve(
  DSH_TREE,
  "node_modules",
  "@deepseek-ai",
  "dsh-web-frontend",
  "dist",
);

/**
 * `dsh web --dump-config` 的产物 —— 构建输入（决定"哪些包算 web profile 点名的"）。
 *
 * 它是**构建时在宿主上直接生成**的：`--dump-config` 只做配置组合、不加载原生模块，
 * 所以宿主的 Node 跑 arm64 树的 JS 没问题。
 */
export const PROFILE_DUMP = resolve(WORK_DIR, "profile-dump.txt");

/** 发布物的根（不进 `.work`，清理时不会误删）。 */
export const DIST_DIR = resolve(IMAGE_PKG, "dist");

/**
 * **唯一的最终镜像目录** —— 镜像本体，挂到 guest 的 `/opt/dsh`。
 *
 * 内容是 `node_modules/`（DSH 的运行时树：按需内联后的入口 + 原位保留的包 + 资源）。
 * 每次 `pnpm image:build` 从零装配（输入树只读），所以它永远和一次构建对应。
 */
export const IMAGE_DIR = resolve(DIST_DIR, "image");

/** 镜像目录里的 `node_modules`。 */
export const IMAGE_NODE_MODULES = resolve(IMAGE_DIR, "node_modules");

/** 构建清单（放在镜像目录**外面**：它是给人看的，不该进 guest）。 */
export const BUILD_MANIFEST = resolve(DIST_DIR, "image-manifest.json");

/**
 * `/opt/dsh` 的**宿主侧**容器（`DSHTREE1`，见 `src/build/tree-blob.ts`）。
 *
 * 镜像目录给 guest 用（9p 挂载），容器给浏览器 Worker 用：Node 的同步 fs 不可能等
 * 9p 往返，所以 DSH Worker 读 `/opt/dsh` 必须落到自己的内存里。两份产物来自同一棵
 * `IMAGE_DIR`。
 */
export const TREE_BLOB_NAME = "dsh-tree.bin";

/** 树容器的完整路径。 */
export const TREE_BLOB_PATH = resolve(DIST_DIR, TREE_BLOB_NAME);
