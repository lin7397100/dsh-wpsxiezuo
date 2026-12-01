# dsh-wpsxiezuo

把 **WPS 协作（WPS 365 开放平台企业机器人）** 接入 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的渠道插件。

在 WPS 协作里私聊或 @ 机器人，即可与本机运行的 DSH Agent 对话；回复由 Agent 生成后回投到 WPS 会话。

> 包名 `@lin7397100/dsh-wpsxiezuo`，版本 `1.0.58-wps.2`。
> 本仓库是 [`@michengai/dsh-im-connect`](https://github.com/MichengAI/dsh-im-connect) 的 fork，
> 在保留全部原有渠道（企业微信 / 钉钉 / 飞书 / Lark / QQ / Telegram / Discord / Slack / 微信）的基础上新增 `WPS 协作` 渠道。

---

## 为什么需要 fork

上游插件把渠道写死在 `src/channels/factory.ts` 的 `switch` 里，`CHANNEL_META` 与 `CHANNEL_IDS` 也是固定枚举，**没有对外扩展点**。
因此无法用「独立插件 + 上游依赖」的方式新增渠道，只能扩展插件本体。

## 功能

| 能力 | 说明 |
| --- | --- |
| 入站 | `open-event-sdk` WebSocket 长连接（`wss://openapi.wps.cn/v7/event/ws`），SDK 负责 KSO-1 签名、心跳与自动重连 |
| 出站 | OAPI `POST /v7/messages/create`，长文本自动按 4000 字分段 |
| 鉴权 | OAuth2 `client_credentials` 换取 Bearer Token，提前 60 秒刷新、并发去重 |
| 私网部署 | `baseUrl` 带 `/openapi` 前缀时自动附加 KSO-1 签名（`X-Kso-Date` / `X-Kso-Authorization`） |
| 群聊 | 默认只响应 @ 机器人；可切换为响应全部群消息 |
| 去重 | 同一条消息重连后重复投递时按 `chatId:messageId` 去重（10 分钟窗口） |
| 会话 | 每个 WPS 会话映射一条 DSH 会话，支持 Agent 预设、工作区、权限档、命令权限 |

## 安装

### 1. 前置

- DeepSeek Harness `>= 0.2.2-rc.1 < 0.3.0-0`
- Node.js `^22.19.0 || >= 24`

### 2. 卸载上游插件

本插件是 `@michengai/dsh-im-connect` 的**替代实现**（包名不同，但功能是其超集）。
两者不能并存 —— 它们会注册同一个 API 路径（`/api/michengai/dsh-im-connect`）、读写同一份
`~/.dsh/dsh-im-connect/channels.json`。安装前请先在 **插件** 页移除上游版本。

> 卸载上游**不会丢失**已配置的渠道账号：状态目录按功能名固定，安装本插件后自动接管。

### 3. 从 GitHub 安装

DSH 插件页 → **添加插件** → 填 GitHub 地址：

```
git+https://github.com/lin7397100/dsh-wpsxiezuo.git
```

或命令行：

```powershell
dsh plugin add "git+https://github.com/lin7397100/dsh-wpsxiezuo.git" --profile desktop
```

也可以打包成 tarball 安装（`link:` 方式会丢依赖，不推荐）：

```bash
npm pack
# 插件页 → 添加插件 → 选择生成的 .tgz
```

## 配置

**不需要改任何配置文件**，全部在图形界面完成：

1. 打开 **设置 → 即时通讯**
2. 找到 **WPS 协作** 卡片，点「添加账号」
3. 填写：

   | 字段 | 必填 | 说明 |
   | --- | --- | --- |
   | App ID | ✅ | WPS 开放平台应用 ID，形如 `AK2026...` |
   | App Secret | ✅ | 应用密钥，保存后转存进凭据保险库（`appSecretRef`），不再明文落盘 |
   | OAPI 地址 | ❌ | 默认 `https://openapi.wps.cn`；私有化部署填 `https://<IP>/<路径>/openapi` |
   | WebSocket 地址 | ❌ | 留空自动推导，如 `wss://openapi.wps.cn/v7/event/ws` |
   | 群聊响应策略 | ❌ | 留空=仅 @ 机器人时响应；`always`=响应全部群消息 |

4. 保存后卡片状态应变为 **已连接**

凭据在 [WPS 开放平台](https://open.wps.cn/) 创建「企业插件应用」后获取，并需在应用里开通
`kso.chat_message.read`、`kso.chat.read` 等 IM 相关权限点。

## 架构

```
WPS 协作 ──WS(kSO-1)──► open-event-sdk ──► Dispatcher ──► wpsxiezuo 渠道适配器
                                                              │
                                                      ImEngine（会话映射 / 流式 / 审批 / 命令）
                                                              │
                                                              ▼
                                                    DSH Agent（模型 + 预设 + 工作区）

DSH 回复 ──► POST /v7/messages/create ──► WPS 会话
```

### 相对上游的改动

| 文件 | 改动 |
| --- | --- |
| `lib/channels/wpsxiezuo.js`<br>`src/channels/wpsxiezuo.ts` | **新增**渠道适配器 |
| `lib/channels/factory.js`<br>`src/channels/factory.ts` | 注册 `case 'wpsxiezuo'` |
| `lib/channels/meta.js`<br>`src/channels/meta.ts` | 新增渠道元数据与设置项 |
| `lib/engine/session-id.js`<br>`src/engine/session-id.ts` | `ChannelId` 与 `CHANNEL_IDS` 加入 `wpsxiezuo` |
| `package.json`<br>`cordis.patch.yml` | 包名改为 `@lin7397100/dsh-wpsxiezuo`，版本 `1.0.58-wps.2`；新增依赖 `open-event-sdk@^1.0.2` |
| `lib/client.js`<br>`client.js` | 客户端模块 id 与 `BUNDLE_KEY` 同步改为新包名 |

## 已知限制

- **无流式输出**：WPS 的 `POST /v7/messages/{id}/update` 只接受 `type: "card"`，
  文本消息会报 `msg type not support`。因此长任务期间 WPS 里是静默等待，结束后一次性出全文。
- **群聊 @ 判定**：WPS 把机器人标识放在 `mentions[].identity.app_id`。
  `GET /v7/users/current` 需要用户委托授权（`kso.user_base.read`），应用级凭据会 403，
  因此不能用它取机器人身份；兜底策略为「只 @ 了一个用户且非 @所有人」。
- **OAPI 必须带 `Authorization: Bearer <token>`**：只发 KSO-1 签名会得到
  `400 authorization header or x-kso-accesstoken header not found`。

## 升级上游

上游发布新版本后，重新下载上游 tarball，按上表重做 4 处注册点与 1 个适配器文件。
升级后需重新验证 `splitText`、`ChannelAdapter` 契约、`connection-state` 状态串是否变化。

## 许可证

Apache-2.0，继承自上游 [`@michengai/dsh-im-connect`](https://github.com/MichengAI/dsh-im-connect)。
