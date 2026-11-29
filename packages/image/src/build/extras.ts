/**
 * 镜像里的**启动层**：capd、boot.sh、guest 兼容小工具、overlay patch，以及我们自己产物的
 * 插件包。
 *
 * `/opt/dsh` 是 guest 眼里的一棵完整目录树：9p 挂载会**盖住**整个 `/opt/dsh`，树里缺什么
 * guest 里就没有什么（`xdg-user-dir` 不在树里时，目录选择器直接报命令不存在）。
 * `dist/image` 就是 `/opt/dsh` 的全部内容，`image:blob` 只负责编码：
 *
 *   <image>/bin/capd            静态 musl，`boot.sh` exec 它
 *   <image>/bin/xdg-user-dir    Alpine 没有 xdg-utils，DSH 的目录选择器会调它
 *   <image>/dshweb/boot.sh      guest 启动脚本
 *   <image>/dshweb/*.patch.yml  启动 overlay patch：插入 @dshweb/* 插件行
 *   <image>/node_modules/@dshweb/{status,preview,files}/   我们自己的 DSH client 插件
 *
 * bash/bubblewrap 由自建 Alpine 发行版 rootfs 提供（`packages/image/distro`）；本文件只清理
 * 镜像树里的同名副本，不装配它们。
 *
 * `@dshweb/*` 用真拷贝而不是硬链接：它们不是输入树里的包，而且必须**每次复制** —— 硬链接
 * 会让产物与工作区共享 inode，改完源码不重建也"生效"，但 `image:blob` 封的是产物字节，
 * 两棵树就悄悄不一致了。复制时跳过 `test/` 与任何 `node_modules`。
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { CAPD_PATH, REPO } from "../paths.ts";

export interface ExtrasResult {
  /** 真的写进去的文件（相对镜像根）。 */
  copied: string[];
  /** 缺少来源、被跳过的（capd 没编时不该阻断树构建）。 */
  skipped: string[];
}

/** 启动层单文件：`source` → 镜像里的 `path`。 */
const EXTRAS_FILES: ReadonlyArray<{ source: string; path: string }> = [
  { source: CAPD_PATH, path: "bin/capd" },
  { source: join(REPO, "packages", "guest", "xdg-user-dir.sh"), path: "bin/xdg-user-dir" },
  { source: join(REPO, "packages", "guest", "boot.sh"), path: "dshweb/boot.sh" },
];

/**
 * 我们自己产物的 DSH 插件包：整包拷进镜像的 `node_modules`，让 DSH Loader 能按
 * 绝对路径 import 到它，`@deepseek-ai/dsh-client-modules` 再按 `dsh.client` 把
 * `lib/client.js` 发给浏览器。
 */
const EXTRAS_PACKAGES: ReadonlyArray<{ source: string; path: string }> = [
  { source: join(REPO, "packages", "plugin-status"), path: "node_modules/@dshweb/status" },
  { source: join(REPO, "packages", "plugin-preview"), path: "node_modules/@dshweb/preview" },
  { source: join(REPO, "packages", "plugin-files"), path: "node_modules/@dshweb/files" },
];

/**
 * 启动 overlay patch：`- insert:` 那一行（启动器把它们一起交给 `--patch`）。
 *
 * 为什么要单独摆一份到 `dshweb/`：启动器把它当 `--patch` overlay 传给 `runProfile`
 * （见各插件 README 的「启用接线」），路径不依赖 npm 树里包的位置。
 */
const EXTRAS_PATCHES: ReadonlyArray<{ source: string; path: string }> = [
  {
    source: join(REPO, "packages", "image", "office.patch.yml"),
    path: "dshweb/office.patch.yml",
  },
  {
    source: join(REPO, "packages", "plugin-status", "dshweb-status.patch.yml"),
    path: "dshweb/status.patch.yml",
  },
  {
    source: join(REPO, "packages", "plugin-preview", "dshweb-preview.patch.yml"),
    path: "dshweb/preview.patch.yml",
  },
  {
    source: join(REPO, "packages", "plugin-files", "dshweb-files.patch.yml"),
    path: "dshweb/files.patch.yml",
  },
];

// 真 bash 的可选装配（`installGuestExtras` 不调用它）：发行版本体只有 busybox，而 DSH 的
// 模型 bash 工具走 `bash -c`、终端走 `bash --noprofile -i`。这段从 Alpine v3.20 aarch64
// 官方仓库下载 bash + readline + libncursesw（sha256 固定校验，清单在
// `third-party/alpine-bash/manifest.json`），解出 `bin/bash.real`、依赖库、`bin/bash`
// 分发器与 `share/dshweb/bash/` 合规文件。
//
// 失败（离线/仓库不可达/校验不符）**不阻断镜像构建**：仍写分发器脚本，它把 `bash -c`
// 翻译成 `sh -c`、交互启动过滤 bash 专有参数 —— POSIX 命令能跑，bash 语法如实报错。
// 下载缓存在 `.work/bash-cache/`（不入库），`DSHWEB_SKIP_BASH_DOWNLOAD=1` 可跳过。

/** bash 来源清单：固定版本与 sha256（见 third-party/alpine-bash/manifest.json）。 */
const BASH_MANIFEST = join(
  REPO,
  "packages",
  "image",
  "third-party",
  "alpine-bash",
  "manifest.json",
);
/** 随镜像分发的第三方说明（GPL 来源/版本/源码获取方式）。 */
const BASH_NOTICE = join(REPO, "packages", "image", "third-party", "alpine-bash", "NOTICE.md");
/** 下载缓存；`.work/` 不入库，重复构建不重复下载。 */
const BASH_CACHE = join(REPO, "packages", "image", ".work", "bash-cache");

/** `third-party/<name>/manifest.json` 的通用形状（bash / bwrap 共用，构建期校验用）。 */
interface ApkManifest {
  readonly profile: string;
  readonly repo: string;
  readonly apks: ReadonlyArray<{
    readonly name: string;
    readonly sha256: string;
    readonly license: string;
    readonly homepage: string;
    readonly upstreamSource: string;
    readonly aportsCommit: string;
  }>;
  readonly files: ReadonlyArray<{
    readonly apk: string;
    readonly from: string;
    readonly to: string;
    readonly mode: number;
    readonly sha256: string;
  }>;
}

/**
 * `/opt/dsh/bin/bash` 分发器：有真 bash 就用真 bash，没有就退回 busybox sh 参数翻译。
 *
 * 为什么用脚本而不是把 ELF 直接摆成 `bin/bash`：真 bash 依赖的 readline/ncursesw
 * 在 `/opt/dsh/lib`，不在动态加载器的默认搜索路径里；由分发器设置 LD_LIBRARY_PATH
 * 比改 rpath（构建期还要 patchelf）可移植得多，而且任何调用方（PATH 查找、VM
 * wrapper exec、用户手敲）都自动生效。
 *
 * 降级语义：`-c CMD` → `sh -c CMD`（stdout/stderr/退出码原样）；交互启动过滤
 * `--noprofile/--norc/--login/--posix/-l` 后交给 `sh`（保住 `-i`）。不假装支持
 * bash 语法 —— 那部分会由 busybox sh 如实报语法错误。
 *
 * 注意：这里刻意用 `exec`，不额外起中间进程；`-c` 分支用 `"$*"` 拼接（DSH 传单个
 * 命令字符串，参数分片语义不依赖 bash）。
 */
const BASH_DISPATCHER: readonly string[] = [
  "#!/bin/sh",
  "# DSHWeb 的 bash 分发器（构建期装配，见 packages/image/src/build/extras.ts）。",
  "# 1) 有 /opt/dsh/bin/bash.real：带 /opt/dsh/lib 的动态库路径执行真 bash；",
  "# 2) 没有（离线构建/下载失败）：把调用翻译成 busybox sh，POSIX 命令仍能跑。",
  "if [ -x /opt/dsh/bin/bash.real ]; then",
  '  LD_LIBRARY_PATH="/opt/dsh/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"',
  "  export LD_LIBRARY_PATH",
  '  exec /opt/dsh/bin/bash.real "$@"',
  "fi",
  'if [ "$1" = "-c" ]; then',
  "  shift",
  '  exec /bin/sh -c "$*"',
  "fi",
  "# 交互/脚本启动：去掉 bash 专有参数，其余（含 -i）原样交给 busybox sh。",
  "n=$#",
  "i=0",
  "while [ $i -lt $n ]; do",
  "  arg=$1",
  "  shift",
  '  case "$arg" in',
  "    --noprofile|--norc|--login|--posix|-l) ;;",
  '    *) set -- "$@" "$arg" ;;',
  "  esac",
  "  i=$((i + 1))",
  "done",
  'exec /bin/sh "$@"',
  "",
];

/** 极简 tar 读取（apk = 连续 gzip 成员里的 tar）：只认我们要的三个文件。 */
interface TarEntry {
  readonly path: string;
  readonly type: string;
  readonly data: Buffer;
}

function readTarEntries(buffer: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/u, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/u, "");
    const path = (prefix === "" ? rawName : `${prefix}/${rawName}`).replace(/^\.\//u, "");
    const size = Number.parseInt(
      header.subarray(124, 136).toString("utf8").replace(/\0.*$/u, "").trim() || "0",
      8,
    );
    const type = String.fromCharCode(header[156] === 0 ? 48 : header[156]);
    entries.push({ path, type, data: buffer.subarray(offset + 512, offset + 512 + size) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** 写镜像内文件（自动建父目录、设权限，并记入 copied 清单）。 */
function writeImageFile(
  imageDir: string,
  relative: string,
  data: Buffer | string,
  mode: number,
  copied: string[],
): void {
  const target = join(imageDir, relative);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, data);
  chmodSync(target, mode);
  copied.push(relative);
}

/** 分发器 + 合规文档（无论真 bash 是否装配成功都写，降级路径需要它）。 */
function writeBashLauncherAndNotice(imageDir: string, copied: string[]): void {
  writeImageFile(imageDir, "bin/bash", `${BASH_DISPATCHER.join("\n")}`, 0o755, copied);
  if (existsSync(BASH_NOTICE)) {
    writeImageFile(
      imageDir,
      "share/dshweb/bash/NOTICE.md",
      readFileSync(BASH_NOTICE),
      0o644,
      copied,
    );
  }
  if (existsSync(BASH_MANIFEST)) {
    // 分发物里的 provenance 摘要（不含 sha256 之外的隐私）；供 guest 里审计。
    const manifest = JSON.parse(readFileSync(BASH_MANIFEST, "utf8")) as ApkManifest;
    const provenance = {
      profile: manifest.profile,
      repo: manifest.repo,
      license: "GPL-3.0-or-later（bash/readline）· X11（libncursesw）",
      sourceOffer:
        "https://ftp.gnu.org/gnu/bash/ · https://ftp.gnu.org/gnu/readline/ · Alpine aports（commit 见 apks）",
      apks: manifest.apks.map((apk) => ({
        name: apk.name,
        sha256: apk.sha256,
        license: apk.license,
        homepage: apk.homepage,
        upstreamSource: apk.upstreamSource,
        aportsCommit: apk.aportsCommit,
      })),
    };
    writeImageFile(
      imageDir,
      "share/dshweb/bash/bash.source.json",
      `${JSON.stringify(provenance, null, 2)}\n`,
      0o644,
      copied,
    );
  }
}

/**
 * 下载并装配真 bash（可选装配路径，当前无调用方）。失败不抛：退回分发器的 busybox sh 翻译。
 */
async function installBashRuntime(
  imageDir: string,
  log: (message: string) => void,
  copied: string[],
  skipped: string[],
): Promise<void> {
  // `image:build` 只重建 node_modules（不清 bin/lib）：先删掉这几份产物，否则跳过/失败
  // 构建会留下上一次的 bash.real，让"回退版"名不副实。
  for (const stale of ["bin/bash.real", "lib/libreadline.so.8", "lib/libncursesw.so.6"]) {
    rmSync(join(imageDir, stale), { force: true });
  }
  if (process.env.DSHWEB_SKIP_BASH_DOWNLOAD === "1") {
    skipped.push("bin/bash.real (DSHWEB_SKIP_BASH_DOWNLOAD=1, busybox sh fallback)");
    log(
      "  [extras] skipping the bash download (DSHWEB_SKIP_BASH_DOWNLOAD=1): dispatcher falls back to busybox sh",
    );
    writeBashLauncherAndNotice(imageDir, copied);
    return;
  }
  try {
    const manifest = JSON.parse(readFileSync(BASH_MANIFEST, "utf8")) as ApkManifest;
    const apkBytes = new Map<string, Buffer>();
    for (const apk of manifest.apks) {
      const cachePath = join(BASH_CACHE, apk.name);
      let bytes: Buffer | undefined;
      if (existsSync(cachePath)) {
        const cached = readFileSync(cachePath);
        if (sha256(cached) === apk.sha256) bytes = cached;
      }
      if (bytes === undefined) {
        const response = await fetch(`${manifest.repo}/${apk.name}`);
        if (!response.ok)
          throw new Error(`failed to download ${apk.name}: HTTP ${response.status}`);
        bytes = Buffer.from(await response.arrayBuffer());
        const actual = sha256(bytes);
        if (actual !== apk.sha256)
          throw new Error(`sha256 mismatch for ${apk.name}: expected ${apk.sha256}, got ${actual}`);
        mkdirSync(BASH_CACHE, { recursive: true });
        writeFileSync(cachePath, bytes);
      }
      apkBytes.set(apk.name, bytes);
    }
    for (const file of manifest.files) {
      const bytes = apkBytes.get(file.apk);
      if (bytes === undefined) throw new Error(`manifest references a missing apk: ${file.apk}`);
      const entry = readTarEntries(gunzipSync(bytes)).find(
        (candidate) => candidate.path === file.from,
      );
      if (entry === undefined) throw new Error(`${file.apk} does not contain ${file.from}`);
      if (sha256(entry.data) !== file.sha256) throw new Error(`sha256 mismatch for ${file.from}`);
      writeImageFile(imageDir, file.to, entry.data, file.mode, copied);
    }
    writeBashLauncherAndNotice(imageDir, copied);
    log(`  [extras] bash assembled (${manifest.profile}): bin/bash.real + libreadline/libncursesw`);
  } catch (error) {
    // 构建网络不可用/包被撤下/校验不符都走到这里：回退分发器的 sh 翻译，并明确告警。
    skipped.push(`bin/bash.real (${errorMessage(error)})`);
    log(
      `  [extras] bash assembly failed, falling back to the busybox sh dispatcher: ${errorMessage(error)}`,
    );
    writeBashLauncherAndNotice(imageDir, copied);
  }
}

// bubblewrap 的可选装配（`installGuestExtras` 不调用它）：DSH 的 Linux sandbox runner chain
// 是 `bwrap` → `landlock`；guest 内核的 Landlock syscall 是 `ENOSYS`，而 unshare/mount 面
// 足够起 bwrap，所以 `workspace-write` 的出路是真 bwrap。这段从 Alpine edge 下载
// bubblewrap + libcap（sha256 固定校验，清单在 `third-party/alpine-bwrap/manifest.json`），
// 写 `bin/bwrap.real`、`lib/libcap.so.2`、`bin/bwrap` 分发器与合规文件。
//
// 失败（离线/包被撤下/校验不符）**不阻断镜像构建**，但也不留半个 bwrap：探针如实报
// unavailable，`workspace-write` 继续拒绝执行，绝不假装 full enforcement。
// `DSHWEB_SKIP_BWRAP_DOWNLOAD=1` 可跳过，下载缓存在 `.work/bwrap-cache/`（不入库）。

/** bwrap 来源清单（见 third-party/alpine-bwrap/manifest.json）。 */
const BWRAP_MANIFEST = join(
  REPO,
  "packages",
  "image",
  "third-party",
  "alpine-bwrap",
  "manifest.json",
);
/** 随镜像分发的第三方说明（LGPL / GPL 合规）。 */
const BWRAP_NOTICE = join(REPO, "packages", "image", "third-party", "alpine-bwrap", "NOTICE.md");
/** 下载缓存；`.work/` 不入库，重复构建不重复下载。 */
const BWRAP_CACHE = join(REPO, "packages", "image", ".work", "bwrap-cache");

/** 装配产物：跳过/失败/重建前整组清掉，保证"没有 bwrap"是干净状态。 */
const BWRAP_ARTIFACTS = [
  "bin/bwrap",
  "bin/bwrap.real",
  "lib/libcap.so.2",
  "share/dshweb/bwrap/NOTICE.md",
  "share/dshweb/bwrap/bwrap.source.json",
] as const;

/**
 * `/opt/dsh/bin/bwrap` 分发器：真 ELF 依赖的 libcap 在 `/opt/dsh/lib`，不在 musl 动态
 * 加载器的默认搜索路径里。由分发器设置 `LD_LIBRARY_PATH` 比改 rpath（构建期还要
 * patchelf）可移植得多，而且任何调用方（PATH 查找、capd exec、用户手敲）都自动生效。
 */
const BWRAP_DISPATCHER: readonly string[] = [
  "#!/bin/sh",
  "# DSHWeb 的 bubblewrap 分发器（构建期装配，见 packages/image/src/build/extras.ts）。",
  "# libcap.so.2 在 /opt/dsh/lib（不在 musl 默认搜索路径），这里补 LD_LIBRARY_PATH。",
  'LD_LIBRARY_PATH="/opt/dsh/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"',
  "export LD_LIBRARY_PATH",
  'exec /opt/dsh/bin/bwrap.real "$@"',
  "",
];

/** 删掉整组 bwrap 装配产物（跳过/失败/重建前都先清）。 */
function removeBwrapArtifacts(imageDir: string): void {
  for (const relative of BWRAP_ARTIFACTS) rmSync(join(imageDir, relative), { force: true });
}

/** 分发器 + 合规文档（只有装配成功才写；失败时留下会误导探针的半套文件更糟）。 */
function writeBwrapLauncherAndNotice(
  imageDir: string,
  manifest: ApkManifest,
  copied: string[],
): void {
  writeImageFile(imageDir, "bin/bwrap", `${BWRAP_DISPATCHER.join("\n")}`, 0o755, copied);
  if (existsSync(BWRAP_NOTICE)) {
    writeImageFile(
      imageDir,
      "share/dshweb/bwrap/NOTICE.md",
      readFileSync(BWRAP_NOTICE),
      0o644,
      copied,
    );
  }
  // 分发物里的 provenance 摘要（版本/sha256/许可/源码），供 guest 里审计。
  const provenance = {
    profile: manifest.profile,
    repo: manifest.repo,
    license: "LGPL-2.1-or-later（bubblewrap）· BSD-3-Clause OR GPL-2.0-only（libcap）",
    sourceOffer: manifest.apks.map((apk) => ({
      name: apk.name,
      upstreamSource: apk.upstreamSource,
    })),
    apks: manifest.apks.map((apk) => ({
      name: apk.name,
      sha256: apk.sha256,
      license: apk.license,
      homepage: apk.homepage,
      aportsCommit: apk.aportsCommit,
    })),
    files: manifest.files.map((file) => ({ apk: file.apk, to: file.to, sha256: file.sha256 })),
  };
  writeImageFile(
    imageDir,
    "share/dshweb/bwrap/bwrap.source.json",
    `${JSON.stringify(provenance, null, 2)}\n`,
    0o644,
    copied,
  );
}

/**
 * 下载并装配 bubblewrap（可选装配路径，当前无调用方）。失败不抛：删净产物 + 告警，让
 * sandbox 如实保持 unavailable。
 */
async function installBwrapRuntime(
  imageDir: string,
  log: (message: string) => void,
  copied: string[],
  skipped: string[],
): Promise<void> {
  // `image:build` 只重建 node_modules（不清 bin/lib）：先删掉整组产物，否则跳过/失败
  // 构建会留下上一次的 bwrap，让"回退版"名不副实。
  removeBwrapArtifacts(imageDir);
  if (process.env.DSHWEB_SKIP_BWRAP_DOWNLOAD === "1") {
    skipped.push("bin/bwrap (DSHWEB_SKIP_BWRAP_DOWNLOAD=1, workspace-write sandbox unavailable)");
    log(
      "  [extras] skipping the bubblewrap download (DSHWEB_SKIP_BWRAP_DOWNLOAD=1): workspace-write reports sandbox unavailable",
    );
    return;
  }
  try {
    const manifest = JSON.parse(readFileSync(BWRAP_MANIFEST, "utf8")) as ApkManifest;
    const apkBytes = new Map<string, Buffer>();
    for (const apk of manifest.apks) {
      const cachePath = join(BWRAP_CACHE, apk.name);
      let bytes: Buffer | undefined;
      if (existsSync(cachePath)) {
        const cached = readFileSync(cachePath);
        if (sha256(cached) === apk.sha256) bytes = cached;
      }
      if (bytes === undefined) {
        const response = await fetch(`${manifest.repo}/${apk.name}`);
        if (!response.ok)
          throw new Error(`failed to download ${apk.name}: HTTP ${response.status}`);
        bytes = Buffer.from(await response.arrayBuffer());
        const actual = sha256(bytes);
        if (actual !== apk.sha256)
          throw new Error(`sha256 mismatch for ${apk.name}: expected ${apk.sha256}, got ${actual}`);
        mkdirSync(BWRAP_CACHE, { recursive: true });
        writeFileSync(cachePath, bytes);
      }
      apkBytes.set(apk.name, bytes);
    }
    for (const file of manifest.files) {
      const bytes = apkBytes.get(file.apk);
      if (bytes === undefined) throw new Error(`manifest references a missing apk: ${file.apk}`);
      const entry = readTarEntries(gunzipSync(bytes)).find(
        (candidate) => candidate.path === file.from,
      );
      if (entry === undefined) throw new Error(`${file.apk} does not contain ${file.from}`);
      if (sha256(entry.data) !== file.sha256) throw new Error(`sha256 mismatch for ${file.from}`);
      writeImageFile(imageDir, file.to, entry.data, file.mode, copied);
    }
    writeBwrapLauncherAndNotice(imageDir, manifest, copied);
    log(
      `  [extras] bubblewrap assembled (${manifest.profile}): bin/bwrap + bin/bwrap.real + libcap.so.2`,
    );
  } catch (error) {
    // 构建网络不可用/包被撤下/校验不符：删净产物 + 告警，让 sandbox 如实不可用。
    removeBwrapArtifacts(imageDir);
    skipped.push(`bin/bwrap (${errorMessage(error)})`);
    log(
      `  [extras] bubblewrap assembly failed, workspace-write sandbox stays unavailable: ${errorMessage(error)}`,
    );
  }
}

/**
 * 整包复制（真拷贝，不硬链接）：目标先删再拷，避免上一次构建的残留文件混进镜像。
 */
function copyPackageDir(
  source: string,
  target: string,
  log: (message: string) => void,
  skipped: string[],
): boolean {
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    skipped.push(`${target} (missing ${source})`);
    log(`  [extras] missing plugin package: ${source}`);
    return false;
  }
  rmSync(target, { recursive: true, force: true });
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target, {
    recursive: true,
    force: true,
    filter: (from) => {
      const name = from.slice(source.length).split(/[\\/]/u).filter(Boolean).at(0);
      // src/tsconfig 只是构建输入，镜像里只需要 lib/ + package.json + patch + README。
      // 源码仍留在仓库（和官方包不同：我们不在 guest 里调试插件源码）。
      return (
        name !== "test" &&
        name !== "node_modules" &&
        name !== "src" &&
        name !== "tsconfig.json" &&
        name !== "package-lock.json" &&
        !(name?.endsWith(".map") ?? false)
      );
    },
  });
  return true;
}

/**
 * 把启动层文件摆进镜像目录，并清理不属于镜像树的残留。
 *
 * bash/bubblewrap 由自建 Alpine 发行版提供（rootfs 的 `/bin/bash` 与 `/usr/bin/bwrap`），
 * 这里只删掉镜像树里的同名副本，不装配 `.real` 二进制。
 */
export async function installGuestExtras(
  imageDir: string,
  log: (message: string) => void = () => {},
): Promise<ExtrasResult> {
  const copied: string[] = [];
  const skipped: string[] = [];

  // 镜像树里可能残留 extras 版 bash/bwrap（含 .real 与依赖库）：必须删掉，否则
  // `/opt/dsh/bin` 会继续盖住 rootfs 里的真二进制。
  for (const relative of [
    "bin/bash",
    "bin/bash.real",
    "bin/bwrap",
    "bin/bwrap.real",
    "lib/libreadline.so.8",
    "lib/libncursesw.so.6",
    "lib/libcap.so.2",
    "share/dshweb/bash",
    "share/dshweb/bwrap",
  ]) {
    rmSync(join(imageDir, relative), { recursive: true, force: true });
  }

  for (const extra of [...EXTRAS_FILES, ...EXTRAS_PATCHES]) {
    if (!existsSync(extra.source) || statSync(extra.source).isDirectory()) {
      skipped.push(`${extra.path} (missing ${extra.source})`);
      continue;
    }
    const target = join(imageDir, extra.path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(extra.source, target);
    copied.push(extra.path);
  }

  for (const extra of EXTRAS_PACKAGES) {
    const target = join(imageDir, extra.path);
    if (copyPackageDir(extra.source, target, log, skipped)) copied.push(`${extra.path}/`);
  }

  // pnpm 不在 /opt/dsh：它是系统级命令，装进自建 Alpine 发行版 rootfs
  // （packages/image/distro/build-alpine.sh + src/build/pnpm.ts）。
  // 这里清掉镜像树里可能残留的副本，避免两个 pnpm 版本/路径并存。
  rmSync(join(imageDir, "pnpm"), { recursive: true, force: true });
  for (const name of ["pnpm", "pnpx", "npm", "npx"])
    rmSync(join(imageDir, "bin", name), { force: true });
  rmSync(join(imageDir, "share", "dshweb", "pnpm"), { recursive: true, force: true });
  rmSync(join(imageDir, "dshweb", "pnpm.json"), { force: true });
  // 真线程之后不再有"预建 pthread Worker"这一步：Emscripten pthread 走 runtime 的
  // `worker_threads`（宿主建真线程）。上一版留下的胶水清单是死文件，删掉。
  rmSync(join(imageDir, "dshweb", "wasm-twins.json"), { force: true });

  if (skipped.length > 0) log(`  [extras] missing startup files: ${skipped.join("; ")}`);
  return { copied, skipped };
}
