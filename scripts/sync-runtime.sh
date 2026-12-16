#!/usr/bin/env bash
# sync-runtime.sh — 把 daemon runtime 所需文件 rsync 到 TCC-safe 镜像目录
# 供 install-launchd.sh 和 cc-remote launchd refresh 调用
#
# 用法：
#   ./scripts/sync-runtime.sh
set -euo pipefail

RUNTIME="$HOME/Library/Application Support/cc-remote/runtime"
SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -P "$SCRIPT_DIR/.." && pwd)"

echo "同步 runtime 镜像到: $RUNTIME"
mkdir -p "$RUNTIME/daemon" "$RUNTIME/shared"

rsync -aL --delete "$REPO_ROOT/daemon/bin/" "$RUNTIME/daemon/bin/"
rsync -aL --delete "$REPO_ROOT/daemon/src/" "$RUNTIME/daemon/src/"
rsync -aL "$REPO_ROOT/daemon/package.json" "$RUNTIME/daemon/package.json"

rsync -aL --delete "$REPO_ROOT/shared/src/" "$RUNTIME/shared/src/"
rsync -aL "$REPO_ROOT/shared/package.json" "$RUNTIME/shared/package.json"

# -aL dereferences symlinks；daemon/node_modules 里全是指向 ../../node_modules/.bun/... 的 symlink
rsync -aL --delete "$REPO_ROOT/daemon/node_modules/" "$RUNTIME/daemon/node_modules/"

echo "runtime 镜像同步完成。"
