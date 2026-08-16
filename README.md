# wechat-DSH-connector

把 **DeepSeek Harness（DSH）** 接入微信个人号的桥接服务，参照 OpenClaw（龙虾 AI）官方微信渠道 `@tencent-weixin/openclaw-weixin` 的模式实现。

```
微信用户 ⇄ ilinkai.weixin.qq.com（腾讯官方 iLink Bot API） ⇄ 本桥接 ⇄ DSH HTTP API (127.0.0.1:3080)
```

- **iLink** 是腾讯 2026 年正式开放的微信个人号 Bot API，官方服务器、HTTP/JSON 协议、扫码登录，不是 wechaty/itchat 那种逆向协议的灰色地带，正常使用无封号风险。
- **DSH**（`dsh --profile web`）提供本地 HTTP API（`/api/session.*` + `/api/events.mux`），桥接把微信消息路由到 DSH 会话，实现**多轮对话记忆**。

## 特性

- 私聊文本消息，多轮对话记忆（微信用户 ⇄ DSH session 一对一持久映射，重启不丢）
- 语音消息（iLink 语音转文字字段）
- 「正在输入」状态
- agent 反问转发：DSH 用 `ask_user_question` 时，问题转发到微信，你的回复作为答案回填
- 工具授权转发：`approvalMode: forward` 时，agent 执行敏感操作前先在微信问你「批准/拒绝」
- **发送者白名单**：只允许 `allowedUserIds` 里的微信号操控，其他人消息直接忽略
- **二维码持久获取**：内置 `qr-server`，token 过期后浏览器打开本地页面扫码即可重登
- 长回复自动分片、Markdown 简单清洗
- `/new` 清空记忆（归档旧会话）、`/help`、`/status` 指令
- 令牌过期（`-14`）自动退出，由 systemd 拉起后进入扫码重登

## 前置条件

- Node.js ≥ 22
- DSH 已安装且能跑通：`dsh --profile web --port 3080`
- DSH 的模型密钥已配置（`~/.dsh/.credentials.yaml` 或启动前 `export DEEPSEEK_API_KEY=...`）
- 一部装了微信的手机（扫码登录用）

> ⚠️ DSH 的 `/api` 信任围栏要求请求 Host 为回环地址，`--host 0.0.0.0` 被启动器拒绝——**桥接必须和 DSH 跑在同一台机器**，也正因如此，公网暴露 DSH 的 3080 是危险操作。

## 快速开始

```bash
git clone git@github.com:richardysx/wechat-DSH-connector.git
cd wechat-DSH-connector
npm install

# 1. 先启动 DSH
dsh --profile web --port 3080 &

# 2. 复制配置模板并修改
cp config.example.json config.json

# 3. 启动桥接（首次运行会打印二维码）
node src/bridge.mjs
```

首次启动：手机微信扫二维码 → 确认登录 → token 自动保存到 `state.json`（下次启动免扫码）→ 在微信里给 Bot 发消息即可对话。

## 配置（config.json）

```jsonc
{
  "dsh": {
    "baseUrl": "http://127.0.0.1:3080",  // DSH web 地址（必须本机回环）
    "cwd": "/home/ubuntu",               // DSH 会话工作目录（agent 的 shell 在这里执行）
    "turnTimeoutMs": 1800000,
    "rpcTimeoutMs": 20000
  },
  "wechat": {
    "botAgent": "DSH-WeChat-Bridge/1.0.0",  // 上报给腾讯的 UA
    "botType": "3",
    "apiBaseUrl": "https://ilinkai.weixin.qq.com"
  },
  "behavior": {
    "typing": true,
    "replyChunkSize": 1500,
    "approvalMode": "forward",       // forward(微信确认) | auto-approve | auto-reject
    "ignoreGroupMessages": true,
    "allowedUserIds": ["<你的微信 userId>"]  // 白名单：只允许这些账号操控，空数组 = 不限制
  },
  "paths": { "stateFile": "state.json" }
}
```

微信 `userId` 格式形如 `o9cq8xxx...@im.wechat`，首次登录后可从 `bridge.log` 里 `<< <userId>` 日志或 `state.json` 里拿到。

## systemd 常驻部署

三个服务，全部 `Restart=always`：

| 服务 | 作用 |
|---|---|
| `dsh-web.service` | `dsh --profile web --port 3080` |
| `wechat-bridge.service` | `node src/bridge.mjs` |
| `qr-server.service` | `node qr-server.mjs`（二维码页面，仅监听 127.0.0.1:8899） |

关键 unit 片段（完整文件见 `deploy/`）：

```ini
# wechat-bridge.service
[Service]
User=ubuntu
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/node /home/ubuntu/wechat-bridge/src/bridge.mjs
Restart=always
RestartSec=5
```

## token 过期扫码（约 24h）

token 过期时桥接检测到 `-14` 会清空 account 并退出，systemd 自动拉起后进入登录态并生成二维码。

本地通过 SSH 端口转发访问二维码页面：

```bash
# ~/.ssh/config 加：
#   Host txc
#     LocalForward 8899 127.0.0.1:8899

ssh -N -f txc        # 建立转发
open http://localhost:8899   # 浏览器扫码
```

页面在 token 有效时显示「已登录」，过期时自动出现二维码（每 2 秒刷新）。备选：`ssh txc 'cat ~/wechat-bridge/login-url.txt'` 拿链接复制到微信打开。

## 微信内指令

| 指令 | 作用 |
|---|---|
| `/help` | 帮助 |
| `/new` | 开启新会话并归档旧会话（清空记忆） |
| `/status` | 查看 DSH 地址、工作目录、当前会话、Bot 信息 |

## 协议实现说明

`src/ilink.mjs` 的每个细节对照腾讯官方插件 `@tencent-weixin/openclaw-weixin@2.4.6` 源码核实：

- 请求头：`AuthorizationType: ilink_bot_token`、`X-WECHAT-UIN`（随机 uint32 base64）、`iLink-App-Id: bot`、`iLink-App-ClientVersion`、`Authorization: Bearer <token>`
- 登录：`POST ilink/bot/get_bot_qrcode?bot_type=3`（带 `local_token_list`）→ 长轮询 `GET ilink/bot/get_qrcode_status`（状态机含 `scaned_but_redirect` 换 host、`need_verifycode` 配对码）
- 收消息：`POST ilink/bot/getupdates` 长轮询（`get_updates_buf` 游标必须回传）
- 发消息：`POST ilink/bot/sendmessage`，**必须回传入站消息的 `context_token`**，且带 `from_user_id` 与 `client_id`（缺了微信会静默丢弃、不报错）
- typing：`getconfig` 拿 `typing_ticket` → `sendtyping`
- 每个请求体带 `base_info: { channel_version, bot_agent }`

DSH 侧走 `/api/<namespace>.<method>` RPC + `/api/events.mux` WebSocket 事件流，详见 `src/dsh.mjs`。

## 已知限制

- 图片/文件收发未实现（iLink 媒体走 AES-128-ECB 加密的 CDN）
- 群聊默认忽略（`ignoreGroupMessages: false` 可放开）
- 微信侧「撤回/已读」等事件未处理

## 安全提示

- **务必配置 `allowedUserIds` 白名单**，否则任何能联系到该 Bot 的微信用户都能操控你的机器。
- `state.json` 含微信登录 token，等同微信凭证，**不要提交到版本库**（已加入 `.gitignore`）。
- `approvalMode` 默认 `forward` 是有意为之：DSH agent 可执行任意 shell 命令，务必让它在敏感操作前征求你的批准；`auto-approve` 只适合完全可信的私有环境。
- 桥接、DSH、qr-server 都只在本机回环通信，无需公网暴露；微信侧收发全部走腾讯官方服务器。
- iLink 受《微信 ClawBot 功能使用条款》约束，请勿用于营销群发等违规场景，仅个人使用。

## 参考

- OpenClaw 微信渠道插件：<https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin>
- 踩坑记录：[PITFALLS.md](PITFALLS.md)
