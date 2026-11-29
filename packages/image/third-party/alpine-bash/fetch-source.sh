#!/bin/sh
# 下载随镜像分发的 GPL 组件对应源码（bash / readline），供离线保存或合规审查。
#
# 二进制来自 Alpine v3.20 aarch64 官方包（见 ../manifest.json 里的 sha256 与
# aports commit）。本脚本只下载**源码**，产物在 packages/image/.work/bash-source/，
# 不入库（.work/ 已在 .gitignore 里）。GPL-3.0-or-later 的分发义务：随二进制提供
# 对应源码的获取方式；本仓库用 NOTICE.md 里的 URL + 本脚本满足。
set -eu

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../../../.." && pwd)
OUT="$REPO_ROOT/packages/image/.work/bash-source"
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

fetch "https://ftp.gnu.org/gnu/bash/bash-5.2.26.tar.gz" "bash-5.2.26.tar.gz"
fetch "https://ftp.gnu.org/gnu/readline/readline-8.2.tar.gz" "readline-8.2.tar.gz"

cat > "$OUT/README.txt" <<'EOF'
对应源码包清单（Alpine v3.20 aarch64 二进制）：
  bash-5.2.26.tar.gz       → bash-5.2.26-r0.apk（GPL-3.0-or-later）
  readline-8.2.tar.gz      → readline-8.2.10-r0.apk（GPL-3.0-or-later）
readline 的 8.2.010 补丁集见 aports commit 82a5be9089f27b90b06a0b58392a1e1402483dfc。
Alpine 打包改动：aports 的 main/bash、main/readline 目录（commit 见 ../manifest.json）。
EOF

echo "完成：$OUT"
