# iLink 微信机器人 ↔ Claude Code 桥接服务

把腾讯官方 iLink Bot API 接到本机的 Claude Code CLI：微信里发消息 → 本机 Claude Code 执行 → 进度与结果（含图片）回传微信。

适用于 macOS（arm64 / x86_64）。长期由 macOS launchd 托管，开机自启、异常退出自动拉起。

## 解决了什么问题

1. **绕过国内不可用问题**：Claude Code 官方的微信插件（CC ↔ 微信）在国内无法使用；本服务直接走腾讯 iLink Bot API，在国内网络下可正常收发消息。
2. **极简接入**：只需用手机微信扫一次二维码即可使用，不需要配对码、不需要复杂配置，一键安装即用。
3. **免维护常驻**：由 macOS launchd 托管，开机自启；即使服务意外挂掉，也会自动重新拉起，无需人工干预。
4. **任务进度可见、不傻等**：微信里下发任务后立刻收到「已收到，开始执行」；执行期间推送 `⏳` 进度；超过 1 分钟没有新消息时自动发送心跳 `⏳ 仍在执行中…`；任务结束发送最终结果。每条消息都带 `HH:MM:SS` 本地时间前缀。
5. **授权/密码弹窗主动提醒**：任务运行期间每 10 秒检查电脑上是否弹出系统授权/密码窗口（`SecurityAgent` / `osascript`），一旦发现立即微信通知「⚠️ 电脑上弹出授权/密码窗口，任务已卡住，请回到电脑前输入密码或点击允许后继续」，不会让用户一直干等。该检查只在有任务运行时执行，与桥接是同一个进程，不额外起服务。
6. **出站可靠，消息不丢**：iLink 云端出站会话窗口有限（收到用户消息后约可连续发送 8~13 条，之后返回 `ret=-2 prepare failed`，直到用户再发消息才恢复）。本服务在窗口内限速（进度距上条进度至少 15 秒；心跳在距上次成功发送满 45 秒时补位；进度/心跳/确认合计最多 6 条，为最终结果预留 2 条额度），没发出去的最终结果/确认落盘 `state/outbox.json`、图片落盘 `state/image-outbox/`，用户新消息到达或服务重启后自动补发。
7. **能把本地图片发到微信**：Claude 在最终回复里单独一行写 `[[send-image: 图片绝对路径]]`，桥接会把图片用 AES-128-ECB 加密上传到 iLink CDN，再以微信图片消息发出（如截屏）。
8. **网页仪表盘看任务状态**：桥接进程内起一个只监听 `127.0.0.1` 的本地网页（`http://127.0.0.1:18766`），实时展示当前任务提示词、步骤流（工具调用 / 阶段 / 文本）与最终结果、排队列表、微信出站状态（ret=-2 退避倒计时、窗口内已发送条数、outbox 待发）、授权弹窗提醒、任务历史与最近服务日志。有任务到来时用 `open -g` 在后台打开默认浏览器标签页，不抢前台焦点；页面开着时不会重复打开，关闭超过 90 秒后下次任务会自动重开。

## iLink 整链路原理说明

整体链路是「微信 → 腾讯 iLink Bot 云端 → 本机桥接服务 → Claude Code → 原路回传」。

```mermaid
flowchart LR
    A[手机微信<br/>用户发消息] --> B[腾讯 iLink Bot 云端<br/>ilinkai.weixin.qq.com]
    B -->|长轮询 getUpdates| C[本机 bridge.js<br/>桥接服务]
    C -->|stream-json 双向流| D[Claude Code CLI<br/>常驻子进程]
    D -->|工具调用/进度/最终结果| C
    C -->|sendMessage / sendImageMessage| B
    B --> E[手机微信<br/>收到进度、回复与图片]
```

**一句话流程**

1. **扫码绑定**：`bridge.js` 调用 `ilink/bot/get_bot_qrcode` 拿到二维码，手机微信扫码并确认后，云端下发 `bot_token` / `ilink_bot_id` / `ilink_user_id`，保存到 `state/account.json`。此后重启直接复用凭证，不用再扫码。二维码页面地址 `http://127.0.0.1:18765`，支持手动点击刷新。
2. **收消息**：桥接服务用 `bot_token` 对 `ilink/bot/getupdates` 做长轮询（35 秒超时，游标存 `state/cursor.txt`）。只处理绑定的 owner 消息；命令（`/help`、`/new`、`/status`、`/stop`、`/clear`）本地直接响应；同会话任务忙时新消息自动排队。
3. **转给 Claude Code**：普通消息按微信会话映射到固定的 Claude `session_id`（存 `state/sessions.json`），每个会话对应一个常驻的 `claude -p --input-format=stream-json --output-format=stream-json --verbose --bare --permission-mode=bypassPermissions` 子进程，通过 stdin/stdout 的 JSON 行双向通信，因此天然支持多轮上下文。
4. **回传进度与结果**：解析 Claude 的 stream-json 事件，工具调用摘要与阶段说明以 `⏳` 聚合（3 秒聚合，且距上条进度至少 15 秒）；`result` 事件到达后把最终文本分片（最长 1800 字/条）经 `ilink/bot/sendmessage` 发回微信；回复中带 `[[send-image: 绝对路径]]` 时先发文字，再上传并发送图片消息。
5. **心跳**：任务运行期间（`busy.size > 0`）若距上次成功发送已满 45 秒且 45 秒内未发心跳，发送 `⏳ 仍在执行中…`（检查周期 3 秒），保证微信端 1 分钟内必有反馈；发送前会重置「正在输入」typing 状态（15 秒续期，任务结束取消）。
6. **出站窗口与补发**：iLink 的 `sendMessage` 只在用户最近一次发消息后的一段时间/额度内可用，超限返回 `ret=-2 prepare failed`。遇到 `-2` 时先按无 `context_token` 降级重试一次；仍失败则进入静默退避（75~180 秒，按连续失败次数递增），期间待发消息转入 `state/outbox.json` / `state/image-outbox/`，进度/心跳只保留最新一条；用户再发任意消息时立刻解除退避并补发，服务重启后也会从磁盘恢复并补发。
7. **授权弹窗检测**：仅在任务运行期间每 10 秒用 `ps` 检查是否出现 `SecurityAgent` / `osascript`，发现后微信发送授权提醒（60 秒冷却，避免重复刷屏）。
8. **保活**：launchd 的 `KeepAlive` 保证进程异常退出后自动重启；token 失效（errcode `-14`）时暂停并写 `state/last-error.txt`，需删除 `state/account.json` 重新扫码。启动/停止时会调用 `notifyStart` / `notifyStop`。
9. **网页仪表盘**：与 `qr-server.js` 同一思路，在 `bridge.js` 进程内起 HTTP 服务 `http://127.0.0.1:18766`（仅本机可访问，不新增常驻服务、不加依赖）。页面每秒轮询 `/api/state` 读取内存中的当前任务、步骤流、排队与出站状态；任务结束时把记录写入 `state/dashboard-history.json`（内存保留最近 50 条，服务重启时残留的运行中任务标为 `interrupted`）；`/api/logs` 返回 `state/bridge.log` 尾部 100 行。任务开始且页面无心跳时后台打开浏览器：`open -g http://127.0.0.1:18766/`。

**关键文件职责**

- `bridge.js`：入口。消息路由、命令、进度节流与心跳、授权窗口监听、队列、重连、outbox 补发、图片指令解析
- `ilink.js`：iLink Bot HTTP API 封装（二维码登录、长轮询、发文本/图片消息、图片 AES-128-ECB 加密上传 CDN、typing、config、notify 等）
- `claude-session.js`：Claude Code 双向 stream-json 长会话管理（含末尾系统提示，约定 `[[send-image: 路径]]` 图片发送方式）
- `qr-server.js` + `qr.html`：本地二维码页面（`http://127.0.0.1:18765`），扫码与刷新
- `dashboard.js` + `dashboard.html`：本地任务状态网页仪表盘（`http://127.0.0.1:18766`），任务/步骤流/结果、排队与出站状态、历史记录、日志，以及任务到来时后台自动打开浏览器
- `scripts/install.sh`：一键安装脚本
- `scripts/claude-settings.template.json` / `scripts/CLAUDE.md`：Claude Code 配置模板
- `state/`：凭证、游标、会话映射、上下文 token、outbox、日志（**含 bot_token，绝不要提交到 Git**）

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
- 复制桥接代码（`bridge.js` / `ilink.js` / `claude-session.js` / `qr-server.js` / `qr.html` / `dashboard.js` / `dashboard.html`）与依赖 `qrcode`
- 若安装包内带 `state/account.json` 则复用凭证（同一凭证同时只应有一台机器在跑）；否则启动后自动打开二维码页面等扫码
- 仅在目标机没有 `~/.claude/settings.json` / `~/.claude/CLAUDE.md` 时写入配置模板
- 生成并加载 `~/Library/LaunchAgents/com.ilink.claude-bridge.plist`（`ILINK_CLAUDE_CWD` 默认设为 `~/Documents/AISpace`）

可选环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ILINK_INSTALL_DIR` | `~/Documents/AISpace/ilink-claude-bridge` | 安装目录 |
| `ILINK_NO_LAUNCHD` | `0` | 设为 `1` 只装文件、不注册常驻服务 |
| `ILINK_NODE_VERSION` | `v24.24.0` | Node 版本 |
| `ILINK_CLAUDE_VERSION` | `2.1.358` | Claude Code 版本 |

> 把整个目录拷到新电脑（U 盘 / AirDrop / 网盘均可），离线执行 `bash scripts/install.sh` 即可；仓库版不含 `runtime/`，安装时会自动下载。

## 打包内容

- `bridge.js` / `ilink.js` / `claude-session.js` / `qr-server.js` / `qr.html` / `dashboard.js` / `dashboard.html` + `node_modules`：桥接服务代码与依赖
- `runtime/`：Node v24.24.0 与 Claude Code 2.1.358 的 macOS arm64 二进制（x64 电脑安装时自动下载对应版本）；仓库版不含此目录
- `state/account.json`：当前已扫码的微信机器人凭证（含 bot_token，等同机器人控制权，请保密；新机器建议不复制、重新扫码）
- `state/cursor.txt`：消息游标快照
- `scripts/install.sh`：一键安装脚本
- `scripts/claude-settings.template.json` / `scripts/CLAUDE.md`：Claude Code 基础配置模板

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

任务状态仪表盘：有任务到来时会自动在后台打开浏览器标签页 `http://127.0.0.1:18766/`（不抢焦点），也可手动打开；查看接口 `curl -s http://127.0.0.1:18766/api/state`。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `ILINK_STATE_DIR` | 状态目录，默认 `<代码目录>/state` |
| `ILINK_CLAUDE_CWD` | Claude Code 工作目录，默认 `$HOME`（安装脚本默认设为 `$HOME/Documents/AISpace`） |
| `ILINK_CLAUDE_BIN` | claude 可执行文件，默认 `claude` |
| `ILINK_QR_PORT` | 二维码页面端口，默认 `18765` |
| `ILINK_DASHBOARD_PORT` | 任务状态仪表盘端口，默认 `18766`（只监听 `127.0.0.1`） |
| `ILINK_DASHBOARD_AUTO_OPEN` | `0` 时任务到来不自动后台打开仪表盘页面（默认自动打开） |
| `ILINK_NO_BROWSER` | `1` 不自动打开浏览器 |
| `ILINK_VERIFY_CODE` | 扫码需要手机验证码时提供 |
| `ILINK_DEBUG` | `1` 输出 Claude 子进程 stderr 调试日志 |
| `SK_ROUTE_TAG` | 内部分流标记，一般不用设 |

## 安全提醒

- `state/account.json` 含 `bot_token`，等同机器人控制权，请勿提交或外传（已在 `.gitignore` 中排除）。
- 桥接默认以 `bypassPermissions` 运行 Claude Code，意味着微信消息可直接驱动本机工具调用。请只给自己使用，不要把这个机器人分享给不信任的人。
- 同一个 `bot_token` 不要在两台机器同时跑（长轮询会互相抢消息）；新机器建议删掉 `state/account.json` 重新扫码，得到独立的机器人身份。

## 已知限制

- token 失效（errcode `-14`）时会暂停并写 `state/last-error.txt`，需要删除 `state/account.json` 后重新扫码。
- iLink 的出站窗口与用户最近一条消息绑定（实测约 8~13 条或数分钟），长时间没有新消息时 `sendMessage` 可能返回 `ret=-2`；此时桥接会退避并把待发消息留在 outbox，等用户再发一条消息后自动补发，用户在微信里随意回一句即可恢复。
- 出站窗口内进度最多 15 秒一条、心跳在静默满 45 秒时补位，确认/进度/心跳合计最多 6 条并为最终结果预留 2 条额度；执行很快的任务可能只收到 ack 和最终结果，属于预期行为。

## 许可证

[MIT](LICENSE)
