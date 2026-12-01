# Chiron bundle — 能力与接口

## 1. 三个子功能的开关语义

开关状态存在 `<DSH_HOME>/dsh-chiron/settings.json`：

```json
{ "version": 1, "features": { "credentials": true, "media": true, "im": false } }
```

- **开**：`apply` 阶段或切换瞬间注册该功能的 fetch 路由、命令、（IM 的）公开监听。
- **关**：立即 dispose 上述注册，路由返回 404，命令消失；数据文件保留，再次打开即恢复。
- 不改 profile 的 `cordis.patch.yml`，也不要求重启 Host。
- 默认值：凭据开、媒体开、IM 关（IM 需要外部 webhook 地址，默认不启用）。

## 2. Git 凭据

| 接口 | 方法 | 语义 |
|---|---|---|
| `/api/chiron/credentials/entries` | GET | 列表：主机、类型、标签、绑定项目、指纹、是否已配置 |
| 同上 | POST `{action:'create'}` | 新建（host 必须是裸主机名 + 可选端口） |
| 同上 | POST `{action:'update'}` | 改标签/绑定 |
| 同上 | POST `{action:'secret'}` | 写/轮换密钥，返回指纹 |
| 同上 | POST `{action:'delete'}` | 删元数据与凭据记录 |

- 元数据：`credentials/entries.json`（**无密钥**）。
- 密钥：`ctx.credentials` 记录 `dsh-chiron-credentials/<id>`。
- 指纹：`HMAC-SHA256(secret, pepper)` 前 16 hex；pepper 是 `dsh-chiron-credentials/__pepper` 记录。
- **不注册任何 Agent 工具**：模型无法读取、写入、轮换凭据。

## 3. 媒体库

| 接口 | 方法 | 语义 |
|---|---|---|
| `/api/chiron/media/tree` | GET | 文件夹、条目、用量 |
| `/api/chiron/media/folder` | POST `{action:'create'|'delete'}` | 建/删文件夹（非空拒删） |
| `/api/chiron/media/upload` | POST `{name, mime, folderId, data(base64)}` | 加密入库；同内容自动去重 |
| `/api/chiron/media/download?id=` | GET | 解密返回 base64 |
| `/api/chiron/media/delete` | POST `{id}` | 删条目；无引用时删 blob |

- 加密：AES-256-GCM，每 blob 随机 IV；AAD = dedupId；密钥由 `media/keystore.json` 的 32 字节主密钥经 HKDF 派生（`enc` 与 `dedup` 两把）。
- 去重：`HMAC-SHA256(明文, dedupKey)` → dedupId。**不是裸哈希**：外部无法用「我猜你库里有这个文件」的方式比对。
- 树：`folders[]` 带 `parentId`，根为 `root`；同层重名拒绝。
- 上限：单文件 32 MiB（走 JSON base64；如需更大改流式路由）。
- 作用域：全局（不随项目/会话）。
- **未实现（下一步）**：主密钥与账号身份绑定 → 离线拒绝解锁（当前主密钥为本地随机值，落盘在 keystore）。

## 4. IM 桥

| 接口 | 方法 | 语义 |
|---|---|---|
| `/api/chiron/im/connections` | GET | 连接列表（含 inboundToken） |
| 同上 | POST `{action:'create'}` | 平台（dingtalk/feishu/generic）、URL、加签 secret、autoReply |
| 同上 | POST `{action:'delete'}` | 删除 |
| 同上 | POST `{action:'send', id, text}` | 出站发送（自动加签） |
| `/api/chiron/im/inbox` | GET / POST `{action:'clear'}` | 入站消息（上限 200） |
| `/chiron-im/inbound?token=` | POST | **公开**入站监听；token 常时比较；只写收件箱，可自动回执 |

加签实现：

- 钉钉：`sign = base64(HMAC-SHA256(key=secret, data=timestamp+"\n"+secret))`，拼在 URL 上（`&timestamp=&sign=`）。
- 飞书：`sign = base64(HMAC-SHA256(key=timestamp+"\n"+secret, data=""))`，放在 body 里。
- 通用：不加签，body 原样 `{text}`。

入站安全：token 不匹配返回 403；请求体上限 256 KiB；只记录，不驱动 Agent（避免未鉴权的外部调用消耗模型）。

## 5. 本机实测的实现约束（写给自己和后续维护者）

1. profile 里链接的 bundle **不能 import 任何 `@deepseek-ai/*` 包**（`ERR_MODULE_NOT_FOUND`）→ 没有 `Config` schema、`defineTool`、`credentialKey()`；全部用 `ctx.get(service)` 与普通字符串。
2. 插件 HTTP 通道是 `ctx.connection.fetch.register(route)`，**path 必须含 `/api` 前缀**（连接层用 `endpointFromPath('/api', path)` 校验），只有 owner Peer 可达。
3. 公开路由（第三方 webhook）走 `ctx.webServer.register({kind:'exact', path, handler})`，自己解析 node req/res 并做 token 校验。
4. Client 半通过 `dsh.client` 声明，`window.__ModuleLoader__.load` 注册；React 由浏览器模块表提供，不要自行安装。
