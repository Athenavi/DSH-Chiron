# IM 接入：微信与 QQ（可行性与方案）

> 结论先说：**QQ 有官方机器人协议，可以正经接；微信个人号没有官方接口，只能走"企业微信机器人"或第三方网关**。两者都不该由本插件直接实现协议栈，建议做成"适配器 + 签名校验 + 事件映射"三层。

## 1. 平台能力对照

| 平台 | 官方入口 | 传输 | 认证 | 群/私聊 | 媒体 | 评价 |
|---|---|---|---|---|---|---|
| **QQ 机器人** | q.qq.com 开发者平台 | Webhook 回调 + WebSocket | AppID + AppSecret，事件带 `X-Signature-Ed25519` + `X-Signature-Timestamp` | 频道/群聊/私聊（C2C） | 图片、文件、富媒体 | **可正经接入**，协议公开、有沙箱 |
| **企业微信机器人** | 企业微信群机器人 Webhook | 单向 HTTPS POST | Webhook URL 里的 key | 仅群通知 | 文本、Markdown、图片、文件 | 最简单，但**只能出站** |
| **企业微信应用** | 企业微信管理后台 | 回调 URL（需公网/内网穿透） | CorpID + Secret + AES 消息加解密 | 应用消息、可被动回复 | 图片、文件、语音 | 能双向，配置重 |
| **微信公众号** | 微信公众平台 | 回调 URL | Token + AES | 客服消息（48h 窗口） | 图片、图文 | 只适合客服式问答 |
| **微信个人号** | — | 第三方网关（iPad/SaaS） | 网关自带二维码登录 | 全部 | 全部 | **无官方接口**，封号与合规风险自负 |

## 2. 本插件现状可复用什么

已有：

- `POST /chiron-im/inbound?token=…` 公开监听（token 常时比较、256 KiB 上限、只落收件箱、可自动回执）；
- 出站：钉钉 / 飞书 / 通用 webhook（钉钉 URL 签名、飞书 body 签名）；
- 连接模型 `{platform,label,url,secret,inboundToken,autoReply}` 与收件箱。

需要新增：**签名校验层**（每平台一套）、**事件投影层**（平台事件 → 统一 `{text, sender, chatId, chatType, media[]}`）、**回复映射**（统一回复 → 平台消息体）。

## 3. 分阶段方案

### P1 · QQ 机器人（3–4 人日）

1. `platform: 'qq'`，字段：`appId`、`appSecret`（存 credentials）、`sandbox: boolean`。
2. 入站校验：`X-Signature-Ed25519` + `X-Signature-Timestamp` + raw body，用 `node:crypto` 的 Ed25519 验签；失败 401。
3. 事件映射：`AT_MESSAGE_CREATE`（群 @）、`C2C_MESSAGE_CREATE`（私聊）、`DIRECT_MESSAGE_CREATE`（频道私信）。
4. 回复：`POST /v2/users/{openid}/messages` 或 `POST /v2/channels/{id}/messages`，带 `msg_id` 做被动回复（免主动推送额度）。
5. 幂等：`event.id` 5 分钟窗口。

**验收**：沙箱里 @ 机器人触发一轮回答；不 @ 不触发；重复推送同一 `event.id` 只处理一次；验签失败 401。

### P2 · 企业微信机器人（1 人日）

- 复用现有 `generic` 出站，增加 `platform: 'wecom-bot'` 的 body 形态（`msgtype: markdown` / `image`）。
- 仅出站，不需要入站。

### P3 · 微信个人号（不建议本插件实现）

- 若确实需要，做成**外部适配器**：第三方网关（Wechaty/padlocal 等）→ 调我们的 `/chiron-im/inbound` → 我们把回复 POST 回网关的发送接口。
- 本插件只承诺"标准 HTTP 桥"，不内置任何个人号登录逻辑；风险与合规由部署方承担。

## 4. 与 Agent 驱动的边界

现有入站**只落收件箱、不驱动 Agent**（未鉴权的外部调用不能烧 token）。要变成"真对话"，需要：

1. `chatId ↔ sessionId` 映射表（每连接可绑一个会话）；
2. 门控：`/bind` 一次性码（10 分钟）+ 单属主 + 群聊必须 @；
3. `tools_mode` 只允许 `ask` / `auto`，**不允许 yolo**；
4. 限流：每 token 每分钟 N 条，超限 429；
5. 入站去重与失败重试队列。

建议顺序：**先做 P1（QQ）跑通"验签 → 映射 → 绑定 → 回复"全链路**，再把微信按同样抽象补进来；不要一开始同时接两个平台，签名与事件模型差异会把调试时间翻倍。

## 5. chiron-desktop 的实现细节（源码结论，可直接照抄设计）

参考：`internal/im/qq/{adapter,gateway,intents,keyboard}.go`、`internal/im/weixin/{weixin,weixin_login}.go`。

### QQ（官方 Bot API v2 + WebSocket 网关）

| 项 | 值 |
|---|---|
| 取 token | `POST https://bots.qq.com/app/getAppAccessToken`（appId + appSecret → access_token + 过期时间） |
| REST 基址 | `https://api.sgroup.qq.com`；沙箱 `https://sandbox.api.sgroup.qq.com` |
| 网关 | `wss://api.sgroup.qq.com/websocket` |
| 协议 | op 码：`0` Dispatch / `1` Heartbeat / `2` Identify / `6` Resume / `7` Reconnect / `9` Invalid / `10` Hello / `11` HeartbeatAck；心跳 5s–60s |
| Intents | guilds `1<<0`、guildMembers `1<<1`、私域消息 `1<<9`、私信 `1<<12`、群与 C2C `1<<25`、公域消息 `1<<30`；**私域被拒后回退公域**（`intents.go` 的 fallback 逻辑） |
| 事件 | `MESSAGE_CREATE`（频道）、`AT_MESSAGE_CREATE`（群 @）、`C2C_MESSAGE_CREATE`（私聊）、`DIRECT_MESSAGE_CREATE` |
| 被动回复 | 一条入站消息最多 **5 条**被动回复；单条按 **1500 字节**切块；超出追加截断提示 |
| 细节 | 会剥掉 ```markdown 包裹的代码围栏；有 inline keyboard 审批（Chiron 用它做"批准/拒绝"按钮） |
| 断线 | 保存 `session_id` + `seq` 走 Resume，失败再 Identify |

### 微信（iLink Bot 协议，非官方文档但被 chiron 采用）

| 项 | 值 |
|---|---|
| 基址 | 默认 `https://ilinkai.weixin.qq.com`（登录后可换 `base_url`） |
| 收消息 | `POST /ilink/bot/getupdates`（**长轮询**，带 `update_id` 游标） |
| 发消息 | `POST /ilink/bot/sendmessage`（含 `context_token` 才在会话内） |
| 正在输入 | `POST /ilink/bot/sendtyping` |
| 媒体 | `POST /ilink/bot/getuploadurl` 拿上传地址 |
| 登录 | `POST /ilink/bot/get_bot_qrcode` + 轮询 `/ilink/bot/get_qrcode_status`（**扫码登录**） |
| 头 | `appid: bot`、client version `(2<<16)|(2<<8)`、channel version `2.2.0` |
| 消息类型 | item text `1`；bot 消息 `2`；完成态 `2` |
| 账号持久化 | `{token, base_url, user_id}` 存 `weixin/accounts/<id>.json` |
| 安全默认 | **DM 仅 allowlist 开放，群聊默认关闭** |

**移植要点**：QQ 是"网关推送"，微信是"长轮询拉取"。前者需要 WebSocket + 心跳 + Resume（Node 24 已有全局 `WebSocket`），后者只需要定时 `fetch` + 游标；两者都不需要引入第三方 SDK。

## 6. 当前实现状态（2026-12）

| 项 | 状态 |
|---|---|
| QQ 协议适配器 plugin/host/im/qq.js | ✅ token 缓存 / 私域→公域 intents 回退 / 心跳 / Resume / op9 处理 |
| 事件映射 | ✅ C2C_MESSAGE_CREATE、GROUP_AT_MESSAGE_CREATE、AT_MESSAGE_CREATE、MESSAGE_CREATE |
| 被动回复 | ✅ 1500 字节切块、最多 5 条、超限标记、剥 markdown 围栏 |
| 连接管理 | ✅ 平台 qq（appId + appSecret + sandbox）；AppSecret 存凭据库，connections.json 不含密钥 |
| 入站落库 | ✅ 进收件箱（含 chatId / senderId），可选自动回执 |
| 回环测试 | ✅ scripts/qq-selftest.mjs（22 项，无网络无凭据） |
| 双向对话 | ✅ 连接/按会话绑定到运行中的会话，ollowup() + whenIdle() + 回发 |
| 绑定码 | ✅ /bind 123456 一次性码（10 分钟、单属主、用后即焚）、/unbind |
| 限流与去重 | ✅ 每会话 20 次/分、300 次/时；event_id 5 分钟去重 |
| 待做 | ⏳ 真机联调（需 AppID/AppSecret）；⏳ inline keyboard 审批；⏳ 微信 iLink |

## 7. 需要拍板

- QQ 机器人是否有开发者资质/沙箱账号？
- 微信是走**企业微信机器人（仅通知）**、**企业微信应用（双向）**，还是**第三方个人号网关**？
- 入站是否允许驱动 Agent？（这决定要不要做 §4 的门控与限流）
