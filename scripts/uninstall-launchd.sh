#!/usr/bin/env bash
# uninstall-launchd.sh — 卸载 cc-remote launchd user agent
# 不删除 ~/.cc-remote 下的 secrets / sessions / 日志
#
# 用法：
#   ./scripts/uninstall-launchd.sh
#   ./scripts/uninstall-launchd.sh --purge   同时删除 runtime 镜像目录
set -euo pipefail

LABEL="com.cc-remote.daemon"
PLIST_PATH="$HOME/Library/LaunchAgents/$LABEL.plist"
RUNTIME="$HOME/Library/Application Support/cc-remote/runtime"

PURGE=false
for arg in "$@"; do
  if [ "$arg" = "--purge" ]; then
    PURGE=true
  fi
done

launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true

if [ -f "$PLIST_PATH" ]; then
  rm -f "$PLIST_PATH"
  echo "removed: $PLIST_PATH"
else
  echo "(no plist at $PLIST_PATH — nothing to remove)"
fi

if [ "$PURGE" = true ]; then
  if [ -d "$RUNTIME" ]; then
    rm -rf "$RUNTIME"
    echo "removed runtime mirror: $RUNTIME"
  else
    echo "(no runtime mirror at $RUNTIME — nothing to purge)"
  fi
fi

echo "done. (~/.cc-remote 保留：secrets / sessions / 日志没动)"
