# 微信接入 DSH 踩坑记录

本文记录把 DeepSeek Harness 接入微信（腾讯官方 iLink Bot API，参照 OpenClaw 模式）过程中实际遇到的所有坑、症状、根因与修复。按"症状 → 根因 → 修复"组织，每个坑都对应本项目代码里的一处修复。

---

## 1. 终端二维码扫不出来（"看上去不像正常二维码"）

**症状**：`qrcode-terminal` 渲染的 ASCII 二维码在终端/Web GUI 里显示成花掉的字符块，手机扫不出任何信息。

**根因**：ASCII 二维码用半角块字符（▄▀█）拼成，依赖终端等宽字体和字符间距。在聊天 GUI 等非标准终端环境里字体被破坏，二维码失效。

**修复**：
- 用 `qrcode` 库生成标准 PNG（480×480）存到 `login-qr.png`，`open` 命令在本地 Preview 弹出供手机扫描；
- 同时打印 `liteapp.weixin.qq.com/q/...` 链接，手机浏览器直接打开也可触发登录；
- 教训：**凡是要给人扫的二维码，一律生成图片，不要用 ASCII 渲染**。

## 2. 二维码过期快，且旧代码"扫几次就放弃"

**症状**：二维码约 1~2 分钟就过期；首次实现只在过期后自动刷新 3 次，用户没来得及扫就抛 `登录超时：未能完成扫码确认` 退出，必须重启整个流程。

**根因**：登录轮询的刷新次数写死了 3 次（模仿官方插件初版逻辑），低估了用户扫码的准备时间。

**修复**：改成最多刷新 60 次、每刷新一次重新生成 PNG 并打印新链接；轮询中打印心跳（`等待扫码…`），让用户知道进程还活着。

## 3. 登录 token 没持久化，重启就要重新扫码

**症状**：桥接重启后忘记登录状态，每次都重新走扫码流程。

**根因**：登录成功后 `bot_token` 只存在内存里，没有落盘。

**修复**：登录成功后把 `{token, baseurl, ilinkUserId, ilinkBotId}` 写入 `state.json`；启动时若存在则直接复用并打印 `reusing saved WeChat login`。**跨机器迁移时把这个文件拷过去即可免扫码**（部署到 VPS 时很省事）。

## 4. ⭐ 微信回复被静默丢弃（最难查的坑）

**症状**：DSH 回合正常完成（日志 `turn done ... completed`），发送调用也没报错，但用户在微信里**一条都收不到**。

**根因**：`sendmessage` 报文缺了两个字段——`from_user_id: ""` 和 `client_id`。对照腾讯官方插件源码（`@tencent-weixin/openclaw-weixin` 的 `messaging/send.ts`）发现官方报文必带这两项；缺了之后微信服务器**返回 ret:0（"成功"）但静默丢弃消息**，不投递、不报错。

**修复**：发送报文补上：
```json
{
  "msg": {
    "from_user_id": "",
    "to_user_id": "...",
    "client_id": "dsh-wechat-bridge:<ts>-<hex>",
    "message_type": 2, "message_state": 2,
    "context_token": "...",
    "item_list": [{ "type": 1, "text_item": { "text": "..." } }]
  }
}
```

**教训**：外部 API 的"返回成功"不等于"真的成功"。遇到无声失败，去抠官方实现（npm 包里就是完整 TS 源码）逐字段对比报文，比瞎猜快得多。

## 5. 快速连发消息报 `session already has an in-flight run`

**症状**：上一回合刚结束、用户立刻发下一条，桥接提交 prompt 时被 DSH 拒绝，错误码 `agent-busy`，报错文案 `session already has an in-flight run`（注意是 DSH 的原文，不是桥接的文案）。

**根因**：`turn/end` 事件到达桥接时，DSH 的 agent 还没把自己标记为空闲；此时立即提交下一条 prompt 会被拒绝。回合结束与"可接收新 prompt"之间存在一个竞态窗口。

**修复**：`session.prompt` 遇到 `agent-busy` 时等待 1 秒重试，最多 30 次（30 秒）。队列接续和用户连发都能平滑度过这个窗口。

**注意**：被拒绝的那条消息本身**不会进 DSH 队列**，重试的是桥接的提交——如果桥接层已经把消息排队了就没问题（本项目里排队在前、提交在后，安全）。

## 6. 微信用户 ⇄ DSH 会话映射没落盘

**症状**：桥接重启后用户的多轮记忆丢失（agent 不认识之前聊过什么）。

**根因**：映射只存在 `Map` 内存里，重启即失；且状态文件读写由多个模块负责，互相覆盖。

**修复**：统一由桥接主程序持有 `state.json`（一个对象同时存 `account` 和 `sessions` 两个键），每次建会话/删会话后立即 `saveState`；`SessionMapping` 只操作共享对象、不自己落盘，避免写坏别人的键。

## 7. mux WebSocket 时序：先注册 waiter 再提交 prompt

**症状**（潜在）：prompt 提交后，回合事件（`assistant/message`、`turn/end`）如果在订阅建立之前到达，会被漏掉，导致回合永远等不到结束、超时。

**根因**：`session.prompt` 是异步 RPC，事件流（`/api/events.mux` WebSocket）必须**先连接好**，且本会话的 waiter 必须**先注册**，否则事件没人接。

**修复**：
- `promptAndWait` 先注册 waiter → 再 `await` mux 连接就绪（10 秒超时）→ 才提交 prompt；
- mux 断线自动重连（3 秒退避），重连后继续接收事件。

## 8. 协议层细节（逆向官方插件时确认的硬规则）

| 规则 | 说明 |
|---|---|
| 固定请求头 | `AuthorizationType: ilink_bot_token`、`X-WECHAT-UIN`（随机 uint32 的 base64，每次变）、`iLink-App-Id: bot`、`iLink-App-ClientVersion`、`Authorization: Bearer <token>` |
| 每个 POST 都带 `base_info` | `{channel_version, bot_agent}`（bot_agent 是自报 UA，用于腾讯侧观测） |
| **回复必须回传 `context_token`** | 不带或带错，回复不会进对应会话窗口 |
| `get_updates_buf` 游标必须回传 | 每次 getupdates 响应里拿新游标，下次请求带上；丢游标会重复收消息 |
| 登录状态机 | `wait / scaned / confirmed / expired / scaned_but_redirect（换 host 重试）/ need_verifycode（配对码，从 stdin 读）/ verify_code_blocked / binded_redirect` |
| 错误码 `-14` | token 过期（约 24 小时），需要重新扫码登录 |
| 媒体文件 | 走 CDN，AES-128-ECB 加密（`getuploadurl` → PUT → `sendmessage` 带 aes_key），v1 未实现 |

## 9. DSH 侧约束（不是坑，是设计，但容易踩）

- **`dsh --host 0.0.0.0` 被启动器直接拒绝**："would expose remote code execution to the network"。`/api` 信任围栏要求请求 Host 是回环地址或显式 `--trusted-host`。→ **桥接必须与 DSH 同机、走 127.0.0.1**；也正因如此，公网暴露 DSH 的 3080 是危险操作。
- **回复是"回合结束后一次性送达"**：桥接把回合内所有 `assistant/message` 合并成一条发出去。长回合（agent 跑很多命令）期间微信里看起来"没反应"，容易误以为卡住——实际在正常执行。回合结束才见完整回复。
- **agent 不总是用 `ask_user_question` 工具提问**：有时直接在正文里用 prose 反问（本会话 SSH 那次就是），这种问题桥接不会转发，agent 可能自己接续回答。

## 10. 运维层面的坑

- **Harness 会话里的后台任务会随会话结束被回收**：长期使用要用 `pm2`/`systemd` 常驻（README 有示例）。
- **token 24 小时过期**：桥接检测到 `-14` 后清空 account、以退出码 2 退出，交给 supervisor 拉起；重登需手动执行一次 `node src/bridge.mjs --login` 扫码。
- **排障要先分清"三层"**：微信 iLink 层（getupdates/sendmessage 日志）、桥接层（`<<` 入站 / `>>` 出站日志）、DSH 层（`session.history` 看 agent 真实轨迹）。本会话的"以为还在查"误判，就是靠拉 DSH 侧 `session.history` 轨迹才确认回合其实早已完成。

## 11. ⭐ `session already has an in-flight turn` 连续发消息就报错

**症状**：第一次对话正常，紧接着发第二条消息，桥接直接回复 `⚠️ 出错了: session already has an in-flight turn`，而且之后每条都这样，只能重启桥接。

**根因**：`DshClient` 的 waiter 清理只写在 `catch`（异常）路径里，`turn/end` 事件到达时只调了 `waiter.resolve()` 却没有 `this._waiters.delete(sessionId)`。于是回合结束后 waiter 残留在 `_waiters` Map 里，下一次 `promptAndWait` 一进来 `this._waiters.has(sessionId)` 就为 true，被误判成"上一轮还在进行中"直接抛 `agent-busy`。

**修复**：`_dispatchFrame` 处理 `turn/end` 时**先** `this._waiters.delete(payload.sessionId)` 再 resolve/reject。别把清理只放在 catch 分支。

**教训**：#5 的"重试 agent-busy"只能兜住 DSH 侧的竞态窗口，兜不住桥接自己 Map 里的泄漏——资源清理要放在**所有**结束路径（成功/失败/超时/事件到达），缺一条就是 bug。

---

## 一句话总结

最难的是 **#4（报文缺字段导致静默丢消息）**、**#5（agent-busy 竞态）** 和 **#11（waiter 泄漏）**——前者靠对照腾讯官方源码逐字段修复，中者靠重试机制兜住，后者靠把资源清理放到所有结束路径；其余多为"持久化"和"时序"类的常规工程问题。排障利器是三层日志（ilink / bridge / dsh history）齐全可见。
