# Chiron for DeepSeek Harness


| 子功能 | 能力 | 开关 |
|---|---|---|
| Git 凭据 | 按主机保管 push 凭据（HTTPS token / Basic / SSH key），密钥进 Harness 凭据库，列表只回指纹；**受控 push**：`git_push` 工具（agent 可用）与 `/git-push`（人可用），远程主机必须已绑定凭据，force/tag 不提供，密钥只在一次性 askpass/key 文件里存在 | 设置页一键 |
| 媒体库 | AES-256-GCM 加密落盘、按内容 HMAC 去重、真实文件夹树、全局作用域；**列表预览**（图片内联、文本解码）、对话页编辑器下方常驻「上传 / 媒体库 / 存选中文本」条 | 设置页一键 |

## 安装

```bash
# 目录安装（推荐）
# 在 Harness 里：Plugins → Add plugin → 选择本仓库的 plugin/ 目录
# 或用 CLI：
dsh plugin install-bundle <absolute-path-to>/plugin
```

安装后打开 **设置 → Chiron**，三个开关即时生效（关闭会释放对应路由、命令与监听，无需重启）。

## 目录

```
plugin/                 可安装的 bundle
  index.js              Host：功能注册表 + 启停控制 + 持久化
  client.js             设置页：三个开关 + 各自面板
  host/features/*.js    三个子功能的实现
  host/store.js         原子 JSON 存储
  host/http.js          路由与校验助手
  docs/DETAIL.md        能力、接口、安全说明
scripts/selftest.mjs    无浏览器自测（开关 + 三个功能，18+ 断言）
```

## 数据位置

`<DSH_HOME>/dsh-chiron/`（默认 `~/.dsh/dsh-chiron/`）

```
settings.json            开关状态
credentials/entries.json 凭据元数据（无密钥）
media/keystore.json      媒体库主密钥
media/meta.json          文件夹与条目
media/blobs/**.bin       加密 blob
```

## 接口


详见 [plugin/docs/DETAIL.md](plugin/docs/DETAIL.md)。

## 已验证 / 未验证

- ✅ Host 逻辑：`node scripts/selftest.mjs` 全绿（含「接口不返回密钥」「blob 非明文」「去重不重复存字节」「关掉功能后路由消失」）。
- ✅ 安装与激活、路由挂载状态。
- ⚠️ 设置页观感需要人眼确认（无浏览器自动化）。

## License

MIT
