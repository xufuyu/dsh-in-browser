#!/usr/bin/env bash
# 构建自建 Alpine 发行版（bash/bubblewrap 进 rootfs）。
#
# 用法（必须在 Linux/WSL2 的 ext4 上执行；不要在 /mnt/d 上构建）：
#   ./build-alpine.sh <unkernel-src.tar> <unkernel.wasm> [out-dir]
#
# <unkernel-src.tar> 用 `git -C ref/unkernel archive --format=tar -o ... HEAD` 生成
# （保留 symlink；直接拷 Windows 工作树会把 symlink 变成普通文件）。
# 依赖：Node >=24（JSPI）、Zig 0.16、python3、zstd、tar、findutils；首次构建会下载
# Alpine minirootfs/apk 与 erofs-utils 源码。
set -euo pipefail

src_tar=${1:?usage: build-alpine.sh <unkernel-src.tar> <unkernel.wasm> [out-dir]}
base_bundle=${2:?missing unkernel.wasm}
here="$(cd "$(dirname "$0")" && pwd)"
out=${3:-"$here/out"}
# 默认工作目录放在 Linux 原生临时盘（ext4）；仓库在 /mnt/d 时千万不要在 DrvFs 上构建
# （slow + install_tree 的 symlink 语义不稳）。可用 KW_DISTRO_WORK 覆盖。
work=${KW_DISTRO_WORK:-"${TMPDIR:-/tmp}/dshweb-alpine-build"}
src="$work/unkernel"

command -v node >/dev/null || { echo "[distro] Node >=24 (JSPI) is required on PATH" >&2; exit 1; }
command -v zig >/dev/null || { echo "[distro] Zig 0.16 is required on PATH" >&2; exit 1; }
command -v python3 >/dev/null || { echo "[distro] python3 is required" >&2; exit 1; }
command -v zstd >/dev/null || { echo "[distro] zstd CLI is required (image size report)" >&2; exit 1; }

rm -rf "$work"
mkdir -p "$work" "$out" "$work/unkernel"
src="$work/unkernel"
tar -xf "$src_tar" -C "$src"

# Windows 工作树导出后可能带 CRLF；统一成 LF。
python3 - "$src" <<'PY'
import sys
from pathlib import Path
root = Path(sys.argv[1])
for p in root.rglob("*"):
    if not p.is_file() or p.is_symlink():
        continue
    if any(part in {".git", "vendor", "node_modules"} for part in p.parts):
        continue
    b = p.read_bytes()
    if b"\r\n" in b:
        p.write_bytes(b.replace(b"\r\n", b"\n"))
PY

# 把额外 apk（bash/bwrap、开发工具集、python3+py3-pip）插进上游 pins。
python3 - "$here/alpine-extra-apks.txt" "$src/guest/distro/alpine/pins.sh" <<'PY'
import sys
from pathlib import Path

# ALPINE_APKS 是 shell 变量，每行必须是 "FILE SHA256"；注释/空行只留在源文件里。
raw = Path(sys.argv[1]).read_text()
extra = "\n".join(
    line for line in raw.splitlines() if line.strip() and not line.lstrip().startswith("#")
) + "\n"
pins = Path(sys.argv[2])
text = pins.read_text()
if "bash-5.3.9-r1.apk" not in text:
    text = text.replace("doas-6.8.2-r8.apk", extra + "doas-6.8.2-r8.apk")
    pins.write_text(text)
PY

mkdir -p "$work/base"
cp "$base_bundle" "$work/base/unkernel.wasm"

# node 工具链（pnpm 10 + 真 npm）装进 **发行版 rootfs**（不是 /opt/dsh 树容器）：它们是
# 系统级命令，跟着 alpine.erofs 走。staging 目录由 packages/image/src/build/{pnpm,npm}.ts
# 生成（npm 会剪掉 man/docs/node-gyp 并用 terser minify）；下面把 upstream 的 distro
# build.sh 打一个小补丁，在 install_tree 之后 cp -a 进 stage（不进 alpine/rootfs：
# 第三方 JS 不需要 SPDX 头，也不该被 install_tree 的 header 处理改写）。
# mktree.py 会把新增路径归一成 root:root + 上游 epoch mtime。
node_tools="$work/node-tools-rootfs"
node "$here/stage-node-tools.mjs" "$node_tools"
python3 - "$src/guest/distro/alpine/build.sh" <<'PY'
import sys
from pathlib import Path
build = Path(sys.argv[1])
text = build.read_text()
needle = 'install_tree "$here/rootfs" "$stage"'
if needle not in text:
    raise SystemExit(f"distro build.sh: cannot find the injection point: {needle}")
if "KW_DSHWEB_NODE_TOOLS_ROOTFS" not in text:
    inject = needle + '''
# DSHWeb: node 工具链 pnpm 10 + 真 npm（rootfs staging 由 build-alpine.sh 生成；见 packages/image/distro）。
if [ -n "${KW_DSHWEB_NODE_TOOLS_ROOTFS:-}" ]; then
\tcp -a "$KW_DSHWEB_NODE_TOOLS_ROOTFS/." "$stage/"
fi'''
    build.write_text(text.replace(needle, inject, 1))
PY

echo "[distro] build in $src"
(
  cd "$src"
  KW_DSHWEB_NODE_TOOLS_ROOTFS="$node_tools" \
  KW_BASE_OUT="$work/base" \
  KW_DISTRO_FORMATS=erofs \
  KW_DISTRO_OUT="$out" \
  ./guest/build.sh distro alpine
)
echo "[distro] output: $out/alpine.erofs"
sha256sum "$out/alpine.erofs"
cat "$out/alpine.id"
