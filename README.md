# iLink 微信机器人 ↔ Claude Code 桥接服务

把腾讯官方 iLink Bot API 接到本机的 Claude Code CLI：微信里发消息 → 本机 Claude Code 执行 → 结果回传微信。

适用于 macOS（arm64 / x86_64）。

## 它是怎么工作的

「微信 → 腾讯 iLink Bot 云端 → 本机桥接服务 → Claude Code → 原路回传」

1. **扫码绑定**：`bridge.js` 调 `ilink/bot/get_bot_qrcode` 拿二维码，手机微信扫码确认后，云端下发 `bot_token` 等凭证，保存到 `state/account.json`。之后重启复用凭证，不用再扫码。
2. **收消息**：用 `bot_token` 长轮询 `ilink/bot/getupdates`（35 秒超时，游标存 `state/cursor.txt`）。只处理绑定的 owner 消息；`/new`、`/status`、`/stop`、`/clear` 等命令本地直接响应。
3. **转给 Claude Code**：每个微信会话映射到固定 Claude `session_id`（存 `state/sessions.json`），对应一个常驻子进程 `claude -p --input-format=stream-json --output-format=stream-json`，通过 stdin/stdout JSON 行双向通信，天然支持多轮上下文。同会话忙时新消息自动排队。
4. **回传结果**：解析 Claude 的 stream-json 事件，工具调用摘要节流后以 `⏳` 推送，`result` 事件到达后把最终文本分片（最长 1800 字/条）发回微信。
5. **保活**：launchd `KeepAlive` 保证异常退出后自动重启。

## 文件说明

- `bridge.js`：入口。消息路由、命令、进度节流、队列、重连
- `ilink.js`：iLink Bot HTTP API 封装（二维码登录、长轮询、发消息、图片上传、typing 等）
- `claude-session.js`：Claude Code 双向 stream-json 长会话管理
- `qr-server.js` + `qr.html`：本地二维码页面（`http://127.0.0.1:18765`）
- `scripts/install.sh`：一键安装脚本
- `scripts/claude-settings.template.json` / `scripts/CLAUDE.md`：Claude Code 配置模板
- `state/`：凭证、游标、会话映射与日志（**含 bot_token，绝不要提交到 Git**）

## 安装

```bash
# 1. 克隆仓库
git clone <你的仓库地址> ilink-claude-bridge
cd ilink-claude-bridge

# 2. 一键安装（会下载 Node v24.24.0 和 Claude Code 2.1.358，并注册 launchd 常驻服务）
bash scripts/install.sh
```

安装脚本会：
- 把 Node、Claude Code 下载到 `<安装目录>/runtime/`，并链接到 `~/.local/bin`
- 安装 npm 依赖（`qrcode`）
- 若无 `state/account.json`，启动后自动打开二维码页面等扫码
- 仅在目标机没有 `~/.claude/settings.json` 时写入配置模板
- 生成并加载 `~/Library/LaunchAgents/com.ilink.claude-bridge.plist`

可选环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ILINK_INSTALL_DIR` | `~/Documents/AISpace/ilink-claude-bridge` | 安装目录 |
| `ILINK_NO_LAUNCHD` | `0` | 设为 `1` 只装文件、不注册常驻服务 |
| `ILINK_NODE_VERSION` | `v24.24.0` | Node 版本 |
| `ILINK_CLAUDE_VERSION` | `2.1.358` | Claude Code 版本 |

## 前置条件

Claude Code 需要可用的 Anthropic 模型服务。装完后编辑 `~/.claude/settings.json`，把 `ANTHROPIC_AUTH_TOKEN` 换成你的 API Key；如果用的是兼容代理，同时改 `ANTHROPIC_BASE_URL` 和模型名。

## 常用命令

```bash
# 前台运行（调试用，需先有 state/account.json，否则会进入扫码流程）
node bridge.js serve
node bridge.js login          # 只做扫码登录

tail -f ~/Documents/AISpace/ilink-claude-bridge/state/launchd.out.log
launchctl list | grep com.ilink.claude-bridge
launchctl unload ~/Library/LaunchAgents/com.ilink.claude-bridge.plist   # 停止
launchctl load   ~/Library/LaunchAgents/com.ilink.claude-bridge.plist   # 启动
```

微信里发：`/status` 看状态，`/new` 开新会话，`/stop` 停止当前任务，`/clear` 清空会话，`/help` 看帮助。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `ILINK_STATE_DIR` | 状态目录，默认 `<代码目录>/state` |
| `ILINK_CLAUDE_CWD` | Claude Code 工作目录，默认 `$HOME` |
| `ILINK_CLAUDE_BIN` | claude 可执行文件，默认 `claude` |
| `ILINK_QR_PORT` | 二维码页面端口，默认 `18765` |
| `ILINK_NO_BROWSER` | `1` 不自动打开浏览器 |
| `ILINK_VERIFY_CODE` | 扫码需要手机验证码时提供 |
| `ILINK_DEBUG` | 打开调试日志 |
| `SK_ROUTE_TAG` | 内部分流标记，一般不用设 |

## 安全提醒

- `state/account.json` 含 `bot_token`，等同机器人控制权，请勿提交或外传（已在 `.gitignore` 中排除）。
- 桥接默认以 `bypassPermissions` 运行 Claude Code，意味着微信消息可直接驱动本机工具调用。请只给自己使用，不要把这个机器人分享给不信任的人。
- 同一个 `bot_token` 不要在两台机器同时跑（长轮询会互相抢消息）；新机器建议删掉 `state/account.json` 重新扫码，得到独立的机器人身份。

## 已知限制

- token 失效（errcode `-14`）时会暂停并写 `state/last-error.txt`，需要删除 `state/account.json` 后重新扫码。
- iLink 的出站窗口与用户最近一条消息绑定，长时间没有新消息时 `sendMessage` 可能返回 `ret=-2`，桥接会退避并等用户再发一条消息后恢复。

## 许可证

[MIT](LICENSE)
