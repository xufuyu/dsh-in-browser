#!/bin/sh
# 最小 `xdg-user-dir` 替身。
#
# Alpine 基础镜像没有 xdg-utils，而 DSH 的目录选择器（以及一些 shell 工具）会调
# `xdg-user-dir DESKTOP` 之类的命令来找用户目录。我们没有桌面环境，统一回落到
# `$HOME`（guest 里是 /data/home），保证命令存在、输出是一个真实目录。
printf '%s\n' "${HOME:-/data/home}"
