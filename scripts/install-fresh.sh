#!/usr/bin/env bash
# install-fresh.sh —— 在一台干净的 Mac 上把 cc-remote 整套（worker + pages + daemon）跑起来。
#
# 你需要预先：
#   1) 装好 brew、bun、node、tmux（脚本会检测，缺什么打印命令让你装）
#   2) 已经 `git clone` 了 cc-remote 仓库到本机
#   3) Cloudflare 账号准备好登录（脚本会触发 wrangler login 浏览器跳转）
#
# 脚本会做的事：
#   - 生成 secrets.env（如果还没）
#   - 建 KV namespace，把 id 写进 worker/wrangler.toml
#   - 把 3 个 secret 推到 Cloudflare（非交互）
#   - 部署 worker，拿 worker URL 回填 secrets
#   - 写 web/.env.production，build + 部署 pages
#   - 如果 pages 项目名不是默认值，更新 worker 的 ALLOWED_ORIGINS 再 deploy 一次
#   - 装全局 `cc-remote` 命令 + 启动 daemon
#   - 询问是否装 launchd 自启
#   - 询问是否立刻打 QR 绑首台浏览器
#
# 整个脚本是**幂等**的：任何一步失败重跑都不会重复创建资源 / 不会覆盖已有 secrets。
#
# 配置（环境变量覆盖默认值）：
#   PAGES_PROJECT_NAME   pages 项目名，默认 cc-remote-web
#   REPO_HOME            cc-remote 仓库路径，默认 = 脚本所在仓
#   CC_REMOTE_HOME       secrets / sessions / 日志放哪，默认 ~/.cc-remote

set -euo pipefail

# --- 配置 ---
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_HOME="${REPO_HOME:-$(cd "$SCRIPT_DIR/.." && pwd)}"
CC_REMOTE_HOME="${CC_REMOTE_HOME:-$HOME/.cc-remote}"
PAGES_PROJECT_NAME="${PAGES_PROJECT_NAME:-cc-remote-web}"
SECRETS_FILE="$CC_REMOTE_HOME/secrets.env"
WRANGLER_TOML="$REPO_HOME/worker/wrangler.toml"
LOCAL_BIN="$HOME/.local/bin"

cyan() { printf "\033[36m%s\033[0m\n" "$*"; }
green() { printf "\033[32m%s\033[0m\n" "$*"; }
yellow() { printf "\033[33m%s\033[0m\n" "$*"; }
red() { printf "\033[31m%s\033[0m\n" "$*"; }

step() { echo; cyan "==> $*"; }
note() { yellow "    $*"; }
fail() { red "✘ $*"; exit 1; }

# --- 0. 预检 ---
step "0. 预检环境"
for cmd in brew bun node tmux openssl curl git jq; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    fail "缺少 $cmd，先装：brew install $cmd（或 npm i -g 之类）"
  fi
done
if ! command -v wrangler >/dev/null 2>&1; then
  fail "缺少 wrangler，先装：npm i -g wrangler"
fi
if ! command -v qrencode >/dev/null 2>&1; then
  note "qrencode 没装。最后的 'cc-remote approve --qr' 会失败，但不影响主流程。要装：brew install qrencode"
fi
note "REPO_HOME=$REPO_HOME"
note "CC_REMOTE_HOME=$CC_REMOTE_HOME"
note "PAGES_PROJECT_NAME=$PAGES_PROJECT_NAME"

# --- 1. 装项目依赖 ---
step "1. 装项目依赖（bun install）"
if [ -d "$REPO_HOME/node_modules" ]; then
  note "node_modules 已存在，跳过 bun install。要强制重装：rm -rf node_modules && 重跑"
else
  ( cd "$REPO_HOME" && bun install )
fi

# --- 2. 生成 secrets ---
step "2. 生成 secrets.env"
mkdir -p "$CC_REMOTE_HOME" && chmod 700 "$CC_REMOTE_HOME"
if [ -f "$SECRETS_FILE" ]; then
  note "$SECRETS_FILE 已存在，跳过生成。"
  note "如果要从头来：mv $SECRETS_FILE $SECRETS_FILE.bak 再重跑"
else
  JWT_SECRET="$(openssl rand -hex 32)"
  BRIDGE_TOKEN="$(openssl rand -base64 48)"
  APPROVE_PSK="$(openssl rand -base64 24)"
  cat > "$SECRETS_FILE" <<EOF
# cc-remote secrets — install-fresh.sh 生成于 $(date)
JWT_SECRET="$JWT_SECRET"
BRIDGE_TOKEN="$BRIDGE_TOKEN"
APPROVE_PSK="$APPROVE_PSK"
WORKER_URL=""
PAGES_URL=""
EOF
  chmod 600 "$SECRETS_FILE"
  green "    新建 $SECRETS_FILE（chmod 600）"
fi
# shellcheck source=/dev/null
source "$SECRETS_FILE"

# --- 3. Cloudflare 登录 ---
step "3. Cloudflare wrangler login"
if wrangler whoami 2>&1 | grep -q "You are logged in"; then
  note "已登录，跳过"
else
  ( cd "$REPO_HOME/worker" && wrangler login )
fi

# --- 4. 建 KV namespace + 写 wrangler.toml ---
step "4. 建 AUTH_KV namespace 并写进 wrangler.toml"
# 检查 wrangler.toml 里现有 id 是不是已经被改过的（非默认 id）
CURRENT_KV_ID="$(grep -E '^id = ' "$WRANGLER_TOML" | head -1 | cut -d'"' -f2 || true)"
CURRENT_KV_PREVIEW="$(grep -E '^preview_id = ' "$WRANGLER_TOML" | head -1 | cut -d'"' -f2 || true)"

# 如果是 repo 原始默认 id（开发者公开仓库可能带的）→ 提示需要建新的
# 这里没法判断"默认 id"，我们用更简单的策略：检查 KV namespace list 里有没有
LIST_OUT="$( cd "$REPO_HOME/worker" && wrangler kv namespace list 2>/dev/null || echo "[]" )"
HAS_KV="$(echo "$LIST_OUT" | jq -r '.[] | select(.id == "'"$CURRENT_KV_ID"'") | .id' 2>/dev/null || true)"

if [ -n "$HAS_KV" ] && [ -n "$CURRENT_KV_ID" ]; then
  note "wrangler.toml 里的 KV id=$CURRENT_KV_ID 在当前账号已存在，跳过创建"
else
  note "当前账号没有这个 KV namespace，建新的"
  CREATE_OUT="$( cd "$REPO_HOME/worker" && wrangler kv namespace create AUTH_KV 2>&1 )"
  NEW_KV_ID="$(echo "$CREATE_OUT" | grep -oE 'id = "[^"]+"' | head -1 | cut -d'"' -f2)"
  [ -n "$NEW_KV_ID" ] || fail "无法从 wrangler 输出解析 KV id。输出：\n$CREATE_OUT"

  CREATE_PREVIEW_OUT="$( cd "$REPO_HOME/worker" && wrangler kv namespace create AUTH_KV --preview 2>&1 )"
  NEW_KV_PREVIEW="$(echo "$CREATE_PREVIEW_OUT" | grep -oE 'id = "[^"]+"' | head -1 | cut -d'"' -f2)"
  [ -n "$NEW_KV_PREVIEW" ] || fail "无法从 wrangler 输出解析 KV preview id。输出：\n$CREATE_PREVIEW_OUT"

  # 写入 wrangler.toml（macOS sed 需要空字符串 backup）
  sed -i '' "s|^id = \"$CURRENT_KV_ID\"|id = \"$NEW_KV_ID\"|" "$WRANGLER_TOML"
  sed -i '' "s|^preview_id = \"$CURRENT_KV_PREVIEW\"|preview_id = \"$NEW_KV_PREVIEW\"|" "$WRANGLER_TOML"
  green "    KV id 写进 wrangler.toml: id=$NEW_KV_ID preview=$NEW_KV_PREVIEW"
fi

# --- 5. 推 3 个 secret 到 Cloudflare ---
step "5. 推 secrets 到 Cloudflare（非交互）"
push_secret() {
  local name="$1"; local value="$2"
  ( cd "$REPO_HOME/worker" && echo "$value" | wrangler secret put "$name" >/dev/null 2>&1 ) \
    && note "$name pushed" \
    || fail "推 $name 失败，手动跑：wrangler secret put $name"
}
push_secret JWT_SECRET "$JWT_SECRET"
push_secret BRIDGE_TOKEN "$BRIDGE_TOKEN"
push_secret APPROVE_PSK "$APPROVE_PSK"

# --- 6. Deploy worker ---
step "6. Deploy worker"
DEPLOY_OUT="$( cd "$REPO_HOME/worker" && wrangler deploy 2>&1 )"
echo "$DEPLOY_OUT" | tail -10
WORKER_URL="$(echo "$DEPLOY_OUT" | grep -oE 'https://[a-z0-9.-]+\.workers\.dev' | head -1)"
[ -n "$WORKER_URL" ] || fail "无法从 wrangler 输出解析 Worker URL。手动看上面输出回填 secrets.env"
green "    Worker URL: $WORKER_URL"
# 回填 secrets.env
if grep -q '^WORKER_URL=""' "$SECRETS_FILE"; then
  sed -i '' "s|^WORKER_URL=\"\"|WORKER_URL=\"$WORKER_URL\"|" "$SECRETS_FILE"
fi

# --- 7. 写 web/.env.production + build + deploy pages ---
step "7. Build + deploy Cloudflare Pages（项目名 $PAGES_PROJECT_NAME）"
echo "VITE_WORKER_URL=$WORKER_URL" > "$REPO_HOME/web/.env.production"
note "写入 web/.env.production"
( cd "$REPO_HOME/web" && bun run build )

PAGES_DEPLOY_OUT="$( cd "$REPO_HOME/web" && wrangler pages deploy dist --project-name="$PAGES_PROJECT_NAME" --commit-dirty=true --commit-message "install-fresh" 2>&1 )"
echo "$PAGES_DEPLOY_OUT" | tail -5

# Pages 部署后的 canonical URL 是 https://<project>.pages.dev（不是 deployment-specific hash 那个）
PAGES_URL="https://${PAGES_PROJECT_NAME}.pages.dev"
green "    Pages URL: $PAGES_URL"
if grep -q '^PAGES_URL=""' "$SECRETS_FILE"; then
  sed -i '' "s|^PAGES_URL=\"\"|PAGES_URL=\"$PAGES_URL\"|" "$SECRETS_FILE"
fi

# --- 8. 检查 ALLOWED_ORIGINS 是否需要更新 ---
step "8. 同步 worker ALLOWED_ORIGINS"
CURRENT_ORIGIN="$(grep -E '^ALLOWED_ORIGINS = ' "$WRANGLER_TOML" | head -1 | cut -d'"' -f2 || true)"
if [ "$CURRENT_ORIGIN" != "$PAGES_URL" ]; then
  note "ALLOWED_ORIGINS 从 $CURRENT_ORIGIN 改成 $PAGES_URL"
  sed -i '' "s|^ALLOWED_ORIGINS = \"$CURRENT_ORIGIN\"|ALLOWED_ORIGINS = \"$PAGES_URL\"|" "$WRANGLER_TOML"
  note "重 deploy worker 让新 origin 生效"
  ( cd "$REPO_HOME/worker" && wrangler deploy >/dev/null 2>&1 )
  green "    worker 重 deploy 完成"
else
  note "ALLOWED_ORIGINS 已经匹配 $PAGES_URL，跳过"
fi

# --- 9. 全局 cc-remote 命令 ---
step "9. 装全局 cc-remote 命令"
mkdir -p "$LOCAL_BIN"
if [ -L "$LOCAL_BIN/cc-remote" ] && [ "$(readlink "$LOCAL_BIN/cc-remote")" = "$REPO_HOME/daemon/bin/cc-remote" ]; then
  note "symlink 已存在且指向正确，跳过"
else
  ln -sf "$REPO_HOME/daemon/bin/cc-remote" "$LOCAL_BIN/cc-remote"
  green "    $LOCAL_BIN/cc-remote -> $REPO_HOME/daemon/bin/cc-remote"
fi

if ! echo ":$PATH:" | grep -q ":$LOCAL_BIN:"; then
  note "提示：当前 PATH 不含 $LOCAL_BIN，添加到 ~/.zshrc："
  yellow "       echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.zshrc && exec zsh"
fi

# --- 10. 启动 daemon + 自检 ---
step "10. 启动 daemon"
"$LOCAL_BIN/cc-remote" stop >/dev/null 2>&1 || true
"$LOCAL_BIN/cc-remote" start
sleep 2
LOG_TAIL="$("$LOCAL_BIN/cc-remote" logs 2>/dev/null | tail -20)"
if echo "$LOG_TAIL" | grep -q '"cloudEnabled":true'; then
  green "    cloudEnabled:true ✓"
else
  red "    cloudEnabled 不是 true，检查 secrets / worker / 网络"
  echo "$LOG_TAIL"
  fail "daemon 起来但云端没连上"
fi
if echo "$LOG_TAIL" | grep -q "cloud control connected"; then
  green "    cloud control connected ✓"
else
  yellow "    暂未看到 'cloud control connected'，等几秒看 cc-remote logs -f"
fi

# --- 11. 可选：launchd 自启 ---
step "11. launchd 自启（可选）"
read -r -p "    要装 launchd 让 daemon 开机自启 / 崩了自动拉起来吗？[y/N] " want_launchd
if [[ "$want_launchd" =~ ^[Yy]$ ]]; then
  "$LOCAL_BIN/cc-remote" launchd install
  green "    launchd 装好"
else
  note "跳过。以后想装：cc-remote launchd install"
fi

# --- 12. 可选：现场绑首台浏览器 ---
step "12. 绑首台浏览器（可选）"
read -r -p "    现在打 QR / 短码绑一台浏览器吗？[y/N] " want_approve
if [[ "$want_approve" =~ ^[Yy]$ ]]; then
  "$LOCAL_BIN/cc-remote" approve --qr || "$LOCAL_BIN/cc-remote" approve
else
  note "跳过。以后想绑：cc-remote approve --qr（QR）或 cc-remote approve --copy（短码到剪贴板）"
fi

# --- 最终总结 ---
echo
green "==============================="
green "  cc-remote 装完了"
green "==============================="
echo
echo "  Worker:  $WORKER_URL"
echo "  Pages:   $PAGES_URL"
echo "  Secrets: $SECRETS_FILE"
echo "  CLI:     $LOCAL_BIN/cc-remote"
echo
echo "  日常命令："
echo "    cc-remote status         看 daemon 状态"
echo "    cc-remote logs -f        跟日志"
echo "    cc-remote approve --qr   绑新浏览器"
echo "    cc-remote stop / start   重启 daemon"
echo
echo "  浏览器入口：$PAGES_URL"
