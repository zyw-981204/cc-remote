#!/usr/bin/env bash
# install-launchd.sh — 把 cc-remote daemon 装成 macOS launchd user agent
# 用户级 LaunchAgent（不需要 sudo），开机后自动起 daemon
#
# 用法：
#   ./scripts/install-launchd.sh
#   ./scripts/install-launchd.sh --name <daemon-name>
set -euo pipefail

LABEL="com.cc-remote.daemon"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$PLIST_DIR/$LABEL.plist"
LOG_DIR="$HOME/.cc-remote"
STDOUT_LOG="$LOG_DIR/launchd.stdout.log"
STDERR_LOG="$LOG_DIR/launchd.stderr.log"
RUNTIME="$HOME/Library/Application Support/cc-remote/runtime"

# 解析仓库根
SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -P "$SCRIPT_DIR/.." && pwd)"

# ---- 解析 --name 参数 ----
DAEMON_NAME_ARG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --name)
      DAEMON_NAME_ARG="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

# ---- 校验 DAEMON_NAME ----
DAEMON_NAME_RE='^[a-z0-9-]{1,32}$'
SECRETS_FILE="$HOME/.cc-remote/secrets.env"

# 从 secrets.env 读现有值
DAEMON_NAME_FROM_SECRETS=""
if [ -f "$SECRETS_FILE" ]; then
  DAEMON_NAME_FROM_SECRETS="$(grep -E '^DAEMON_NAME=' "$SECRETS_FILE" | head -1 | sed 's/^DAEMON_NAME=//; s/^"//; s/"$//')"
fi

if [ -n "$DAEMON_NAME_ARG" ]; then
  # --name 传入：若 secrets.env 已有且不同 → 报错要求用户清理，避免 echo 与实际 daemon 名不一致
  if [ -n "$DAEMON_NAME_FROM_SECRETS" ] && [ "$DAEMON_NAME_ARG" != "$DAEMON_NAME_FROM_SECRETS" ]; then
    echo "error: --name \"$DAEMON_NAME_ARG\" 与 secrets.env 中的 DAEMON_NAME=\"$DAEMON_NAME_FROM_SECRETS\" 冲突。" >&2
    echo "" >&2
    echo "请选择其中一个并清理另一个：" >&2
    echo "  - 删掉 --name 参数，改为直接编辑 $SECRETS_FILE 确认名字" >&2
    echo "  - 或者更新 $SECRETS_FILE 里的 DAEMON_NAME 为 \"$DAEMON_NAME_ARG\" 再重新运行" >&2
    exit 1
  fi
  # secrets.env 没有 DAEMON_NAME → 写入，保证 daemon 启动时能读到
  if [ -z "$DAEMON_NAME_FROM_SECRETS" ]; then
    mkdir -p "$HOME/.cc-remote"
    echo "DAEMON_NAME=\"$DAEMON_NAME_ARG\"" >> "$SECRETS_FILE"
    echo "已将 DAEMON_NAME=\"$DAEMON_NAME_ARG\" 写入 $SECRETS_FILE"
  fi
  DAEMON_NAME="$DAEMON_NAME_ARG"
else
  DAEMON_NAME="$DAEMON_NAME_FROM_SECRETS"
fi

if [ -z "$DAEMON_NAME" ]; then
  echo "error: DAEMON_NAME 未设置。" >&2
  echo "" >&2
  echo "请选择以下任一方式提供：" >&2
  echo "  1) ./scripts/install-launchd.sh --name <daemon-name>" >&2
  echo "  2) 在 ~/.cc-remote/secrets.env 里加一行 DAEMON_NAME=\"<daemon-name>\"" >&2
  echo "  3) 先运行 cc-remote start --name <daemon-name> 让 secrets.env 自动写入" >&2
  echo "" >&2
  echo "daemon name 规则：^[a-z0-9-]{1,32}$（只含小写字母、数字、连字符）" >&2
  exit 1
fi

if ! echo "$DAEMON_NAME" | grep -qE "$DAEMON_NAME_RE"; then
  echo "error: DAEMON_NAME=\"$DAEMON_NAME\" 不合法。" >&2
  echo "       规则：^[a-z0-9-]{1,32}$（只含小写字母、数字、连字符，不超过 32 字）" >&2
  exit 1
fi

echo "daemon name: $DAEMON_NAME"

# ---- 探测 tmux ----
TMUX_BIN="$(command -v tmux || true)"
if [ -z "$TMUX_BIN" ]; then
  echo "error: 未找到 tmux。launchd 启动的 daemon 需要 tmux 持久化 session。" >&2
  echo "       brew install tmux" >&2
  exit 1
fi
TMUX_DIR="$(dirname "$TMUX_BIN")"

# ---- 探测 node ----
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "error: 未找到 node。需要 Node 22+。" >&2
  exit 1
fi
NODE_DIR="$(dirname "$NODE_BIN")"

NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "warn: node 版本 < 22（实际 $("$NODE_BIN" -v)）。cc-remote 需要 Node 22+，可能跑不起来。" >&2
fi

# ---- 同步 runtime 镜像 ----
sync_runtime() {
  echo "同步 runtime 镜像到: $RUNTIME"
  mkdir -p "$RUNTIME/daemon" "$RUNTIME/shared"

  # daemon/bin + src + package.json
  rsync -aL --delete "$REPO_ROOT/daemon/bin/" "$RUNTIME/daemon/bin/"
  rsync -aL --delete "$REPO_ROOT/daemon/src/" "$RUNTIME/daemon/src/"
  rsync -aL "$REPO_ROOT/daemon/package.json" "$RUNTIME/daemon/package.json"

  # shared/src + package.json
  rsync -aL --delete "$REPO_ROOT/shared/src/" "$RUNTIME/shared/src/"
  rsync -aL "$REPO_ROOT/shared/package.json" "$RUNTIME/shared/package.json"

  # node_modules：-aL dereferences symlinks（关键：daemon/node_modules 里全是 symlink）
  rsync -aL --delete "$REPO_ROOT/daemon/node_modules/" "$RUNTIME/daemon/node_modules/"

  echo "runtime 镜像同步完成。"
}

sync_runtime

# ---- 验证 runtime 镜像 ----
verify_runtime() {
  echo "验证 runtime 镜像..."

  if [ ! -x "$RUNTIME/daemon/bin/cc-remote" ]; then
    echo "error: $RUNTIME/daemon/bin/cc-remote 不存在或不可执行" >&2
    exit 1
  fi

  if [ ! -f "$RUNTIME/daemon/src/cli.ts" ]; then
    echo "error: $RUNTIME/daemon/src/cli.ts 不存在" >&2
    exit 1
  fi

  if [ ! -f "$RUNTIME/shared/src/index.ts" ]; then
    echo "error: $RUNTIME/shared/src/index.ts 不存在" >&2
    exit 1
  fi

  # 关键：runtime node_modules 不能再有指回源 repo 的 symlink
  bad_links="$(find "$RUNTIME/daemon/node_modules" -type l -print 2>/dev/null | grep -F -e "$REPO_ROOT" -e 'node_modules/.bun' || true)"
  if [ -n "$bad_links" ]; then
    echo "error: runtime node_modules 仍含指向源仓库的 symlink：" >&2
    echo "$bad_links" >&2
    echo "请检查 rsync -aL 是否正常解引用 symlink。" >&2
    exit 1
  fi

  echo "runtime 镜像验证通过。"
}

verify_runtime

# ---- 拼 PATH ----
PATH_PARTS="$NODE_DIR:$TMUX_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
PLIST_PATH_ENV="$(echo "$PATH_PARTS" | awk -v RS=: '!seen[$0]++ {if (NR>1) printf ":"; printf "%s", $0}')"

mkdir -p "$PLIST_DIR" "$LOG_DIR"

# runtime 内的 cc-remote 启动器
RUNTIME_BIN="$RUNTIME/daemon/bin/cc-remote"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$RUNTIME_BIN</string>
    <string>start</string>
    <string>--foreground</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
    <key>Crashed</key>
    <true/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>$HOME</string>
    <key>PATH</key>
    <string>$PLIST_PATH_ENV</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
  </dict>
  <key>StandardOutPath</key>
  <string>$STDOUT_LOG</string>
  <key>StandardErrorPath</key>
  <string>$STDERR_LOG</string>
  <key>WorkingDirectory</key>
  <string>$HOME</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
EOF

if ! plutil -lint "$PLIST_PATH" >/dev/null; then
  echo "error: 生成的 plist 不合法：$PLIST_PATH" >&2
  exit 1
fi

# 幂等：先 bootout 旧的
launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true

# bootstrap 新的
if ! launchctl bootstrap "gui/$UID" "$PLIST_PATH"; then
  echo "error: launchctl bootstrap 失败" >&2
  exit 1
fi

# 清掉旧 stderr，方便观察首次启动是否报 TCC 错
: > "$STDERR_LOG"

echo ""
echo "=== launchd service 装好了 ==="
echo "  Label:        $LABEL"
echo "  Plist:        $PLIST_PATH"
echo "  Runtime bin:  $RUNTIME_BIN"
echo "  daemon name:  $DAEMON_NAME (从 secrets.env 读取，daemon 启动时自动使用)"
echo "  stdout log:   $STDOUT_LOG"
echo "  stderr log:   $STDERR_LOG"
echo ""

# 后验：kickstart + healthz retry ×5（set +e，失败只 warn，不阻塞安装结果）
set +e
echo "验证服务启动..."
launchctl kickstart -k "gui/$UID/$LABEL" 2>/dev/null

HEALTHZ_OK=false
for i in 1 2 3 4 5; do
  sleep 1.5
  if curl -fsS http://127.0.0.1:7777/healthz >/dev/null 2>&1; then
    HEALTHZ_OK=true
    break
  fi
done

if $HEALTHZ_OK; then
  echo "daemon healthy (try $i)"
else
  echo "warn: daemon /healthz 7.5s 内无响应；看 ~/.cc-remote/launchd.stderr.log 排查" >&2
fi
set -e

echo ""
echo "查状态: cc-remote launchd status"
echo "看日志: cc-remote launchd logs -f"
echo "刷新:   cc-remote launchd refresh"
echo "卸载:   ./scripts/uninstall-launchd.sh"
