#!/usr/bin/env bash
# iLink 微信机器人 <-> Claude Code 桥接服务：macOS 一键安装脚本
# 用法: bash scripts/install.sh
# 可选环境变量:
#   ILINK_INSTALL_DIR=/custom/path   指定安装目录（默认 ~/Documents/AISpace/ilink-claude-bridge）
#   ILINK_NO_LAUNCHD=1               只安装文件，不注册 launchd 常驻服务
#   ILINK_NODE_VERSION=v24.24.0      Node 版本
#   ILINK_CLAUDE_VERSION=2.1.358     Claude Code 版本
set -euo pipefail

PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ARCH="$(uname -m)"
USER_HOME="$HOME"
INSTALL_DIR="${ILINK_INSTALL_DIR:-$HOME/Documents/AISpace/ilink-claude-bridge}"
NODE_VERSION="${ILINK_NODE_VERSION:-v24.24.0}"
CLAUDE_VERSION="${ILINK_CLAUDE_VERSION:-2.1.358}"
LABEL="com.ilink.claude-bridge"
PLIST="$USER_HOME/Library/LaunchAgents/$LABEL.plist"
RUNTIME_DIR="$INSTALL_DIR/runtime"

echo "==> 架构: $ARCH"
echo "==> 安装目录: $INSTALL_DIR"

if [ "$ARCH" != "arm64" ] && [ "$ARCH" != "x86_64" ]; then
  echo "仅支持 macOS arm64 / x86_64"; exit 1
fi
if [ "$(uname -s)" != "Darwin" ]; then
  echo "仅支持 macOS"; exit 1
fi
if [ "$ARCH" = "arm64" ]; then PKG_ARCH="darwin-arm64"; else PKG_ARCH="darwin-x64"; fi

mkdir -p "$RUNTIME_DIR" "$INSTALL_DIR/state" "$INSTALL_DIR/scripts" "$USER_HOME/.local/bin"

# 1) 桥接代码
echo "==> 复制桥接代码"
for f in bridge.js ilink.js claude-session.js qr-server.js qr.html dashboard.js dashboard.html package.json package-lock.json; do
  cp "$PKG_DIR/$f" "$INSTALL_DIR/$f"
done

# 2) Node 运行时（完整发行版，含 npm）
NODE_DIR="$RUNTIME_DIR/node-$NODE_VERSION-$PKG_ARCH"
NODE_BIN="$NODE_DIR/bin/node"
if [ -x "$NODE_BIN" ]; then
  echo "==> Node 已存在: $NODE_BIN"
else
  echo "==> 下载 Node $NODE_VERSION ($PKG_ARCH) ..."
  TMP_DL="$(mktemp -d)"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-$PKG_ARCH.tar.gz" -o "$TMP_DL/node.tar.gz"
  mkdir -p "$NODE_DIR"
  tar -xzf "$TMP_DL/node.tar.gz" -C "$NODE_DIR" --strip-components=1
  rm -rf "$TMP_DL"
fi
chmod 755 "$NODE_BIN"
ln -sf "$NODE_BIN" "$USER_HOME/.local/bin/node"

# 3) 依赖（qrcode）
if [ ! -d "$INSTALL_DIR/node_modules" ]; then
  echo "==> 安装 npm 依赖 ..."
  (cd "$INSTALL_DIR" && PATH="$NODE_DIR/bin:$PATH" "$NODE_DIR/bin/npm" install --omit=dev --no-audit --no-fund)
fi

# 4) Claude Code CLI
CLAUDE_BIN="$RUNTIME_DIR/claude-$PKG_ARCH"
if [ -x "$CLAUDE_BIN" ]; then
  echo "==> Claude Code 已存在: $CLAUDE_BIN"
else
  echo "==> 下载 Claude Code $CLAUDE_VERSION ($PKG_ARCH) ..."
  TMP_DL="$(mktemp -d)"
  URL="https://registry.npmjs.org/@anthropic-ai/claude-code-$PKG_ARCH/-/claude-code-$PKG_ARCH-$CLAUDE_VERSION.tgz"
  curl -fsSL "$URL" -o "$TMP_DL/claude.tgz"
  tar -xzf "$TMP_DL/claude.tgz" -C "$TMP_DL" package/claude
  cp "$TMP_DL/package/claude" "$CLAUDE_BIN"
  rm -rf "$TMP_DL"
fi
chmod 755 "$CLAUDE_BIN"
ln -sf "$CLAUDE_BIN" "$USER_HOME/.local/bin/claude"

# 5) 凭证（可选：仅当安装包内带 account.json 时才复制，新机器建议不复制、重新扫码）
if [ -f "$PKG_DIR/state/account.json" ] && [ ! -f "$INSTALL_DIR/state/account.json" ]; then
  cp "$PKG_DIR/state/account.json" "$INSTALL_DIR/state/account.json"
  chmod 600 "$INSTALL_DIR/state/account.json"
  echo "==> 已复制 state/account.json（注意：同一凭证同时只应有一台机器在跑）"
fi

# 6) Claude Code 最小配置（不覆盖已有配置）
mkdir -p "$USER_HOME/.claude"
if [ ! -f "$USER_HOME/.claude/settings.json" ] && [ -f "$PKG_DIR/scripts/claude-settings.template.json" ]; then
  sed "s|__HOME__|$USER_HOME|g" "$PKG_DIR/scripts/claude-settings.template.json" > "$USER_HOME/.claude/settings.json"
  echo "==> 已写入 ~/.claude/settings.json，请按需修改 ANTHROPIC_AUTH_TOKEN / ANTHROPIC_BASE_URL"
fi
if [ -f "$PKG_DIR/scripts/CLAUDE.md" ] && [ ! -f "$USER_HOME/.claude/CLAUDE.md" ]; then
  cp "$PKG_DIR/scripts/CLAUDE.md" "$USER_HOME/.claude/CLAUDE.md"
fi

# 7) launchd 常驻服务
if [ "${ILINK_NO_LAUNCHD:-0}" = "1" ]; then
  echo "==> 跳过 launchd 配置（ILINK_NO_LAUNCHD=1）"
else
  echo "==> 配置 launchd 常驻服务"
  launchctl unload "$PLIST" 2>/dev/null || true
  cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$INSTALL_DIR/bridge.js</string>
    <string>serve</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$INSTALL_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ILINK_CLAUDE_CWD</key>
    <string>$USER_HOME/Documents/AISpace</string>
    <key>ILINK_CLAUDE_BIN</key>
    <string>$CLAUDE_BIN</string>
    <key>PATH</key>
    <string>$NODE_DIR/bin:/usr/local/bin:/opt/homebrew/bin:$USER_HOME/.local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$INSTALL_DIR/state/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>$INSTALL_DIR/state/launchd.err.log</string>
</dict>
</plist>
PLISTEOF
  launchctl load "$PLIST"
fi

echo ""
echo "==> 安装完成"
echo "    日志: tail -f $INSTALL_DIR/state/launchd.out.log"
echo "    状态: launchctl list | grep $LABEL"
echo "    首次使用若无凭证，会自动在浏览器打开二维码页面（http://127.0.0.1:18765），用微信扫码即可。"
