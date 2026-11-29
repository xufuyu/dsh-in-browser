#!/bin/sh
# 下载随镜像分发的 LGPL/GPL 组件对应源码（bubblewrap / libcap），供离线保存或合规审查。
#
# 二进制来自 Alpine edge aarch64 官方包（见 ../manifest.json 里的 sha256 与 aports
# commit）。本脚本只下载**源码**，产物在 packages/image/.work/bwrap-source/，
# 不入库（.work/ 已在 .gitignore 里）。LGPL-2.1-or-later / GPL-2.0-only 的分发义务：
# 随二进制提供对应源码的获取方式；本仓库用 NOTICE.md 里的 URL + 本脚本满足。
set -eu

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../../../.." && pwd)
OUT="$REPO_ROOT/packages/image/.work/bwrap-source"
mkdir -p "$OUT"

fetch() {
  url=$1
  name=$2
  if [ -f "$OUT/$name" ]; then
    echo "已有 $name"
    return
  fi
  echo "下载 $url"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 -o "$OUT/$name" "$url"
  else
    wget -O "$OUT/$name" "$url"
  fi
}

fetch "https://github.com/containers/bubblewrap/releases/download/v0.13.1/bubblewrap-0.13.1.tar.xz" "bubblewrap-0.13.1.tar.xz"
fetch "https://www.kernel.org/pub/linux/libs/security/linux-privs/libcap2/libcap-2.78.tar.xz" "libcap-2.78.tar.xz"

cat > "$OUT/README.txt" <<'EOF'
对应源码包清单（Alpine edge aarch64 二进制）：
  bubblewrap-0.13.1.tar.xz → bubblewrap-0.13.1-r0.apk（LGPL-2.1-or-later）
  libcap-2.78.tar.xz       → libcap2-2.78-r1.apk（BSD-3-Clause OR GPL-2.0-only）
Alpine 打包改动：aports 的 main/bubblewrap、main/libcap 目录（commit 见 ../manifest.json）。
EOF

echo "完成：$OUT"
