# WPS 协作渠道 fork 说明

本目录是 `@michengai/dsh-im-connect` 的本地 fork，以包名 `@lin7397100/dsh-wpsxiezuo`
发行，版本 `1.0.58-wps.2`（上游 `1.0.58`），
唯一目的：为 DSH 增加 **WPS 协作（WPS 365 开放平台企业机器人）** 渠道。

## 为什么需要 fork

上游插件的渠道是 `src/channels/factory.ts` 里硬编码的 `switch`，
`CHANNEL_META` / `CHANNEL_IDS` 也是固定枚举，没有对外扩展点，
因此无法用独立插件新增渠道，只能扩展本体。

## 相对上游的改动

| 文件 | 改动 |
| --- | --- |
| `lib/channels/wpsxiezuo.js` / `src/channels/wpsxiezuo.ts` | **新增**渠道适配器：OAuth2 `client_credentials` 取 Token；`open-event-sdk` WebSocket 长连接（`wss://openapi.wps.cn/v7/event/ws`）收事件；`POST /v7/messages/create` 发消息；群聊 @ 门禁；消息去重；私网 KSO-1 签名 |
| `lib/channels/factory.js` / `src/channels/factory.ts` | 注册 `case 'wpsxiezuo'` |
| `lib/channels/meta.js` / `src/channels/meta.ts` | 增加 `WPS 协作` 渠道元数据与设置项（App ID / App Secret / OAPI 地址 / WebSocket 地址 / 群聊响应策略） |
| `lib/engine/session-id.js` / `src/engine/session-id.ts` | `ChannelId` 与 `CHANNEL_IDS` 增加 `wpsxiezuo` |
| `package.json` | 版本 `1.0.58-wps.1`；新增依赖 `open-event-sdk@^1.0.2` |

## 关键实现约定

- **`src/` 与 `lib/` 必须同步**：运行时执行 `lib/`，重新构建（`tsc`）会用 `src/` 覆盖 `lib/`。
  `src/channels/wpsxiezuo.ts` 顶部带 `// @ts-nocheck`，由 `lib/channels/wpsxiezuo.js` 同步生成。
- **渠道状态字符串**必须落在 `lib/channels/connection-state.js` 的映射表里，否则 UI 显示「未知状态」。
  当前使用：`已连接` / `连接中` / `重连中` / `已停止` / `连接失败，请查看本机日志`。
- **群聊 @ 门禁**：WPS 把机器人标识放在 `mentions[].identity.app_id`（即应用 ID），
  `id` 有时只是展示位序号。`GET /v7/users/current` 需要用户委托授权（`kso.user_base.read`），
  应用级凭据会 403，因此不能用它取机器人身份。
- **`open-event-sdk` 惰性加载**：依赖缺失只让本渠道启动失败，不牵连其它渠道。
- **OAPI 必须带 `Authorization: Bearer <token>`**：只发 KSO-1 签名会得到
  `400 authorization header or x-kso-accesstoken header not found`。401 时作废 Token 缓存重试一次。
- **不支持流式更新**：`POST /v7/messages/{id}/update` 只接受 `type: "card"`，
  文本消息会报 `msg type not support`，因此适配器不实现 `beginReply`，
  由引擎在回合结束后一次性投递最终回复。

## 安装方式

以 tarball 安装（`link:` 方式会导致依赖解析失败）：

```powershell
npm pack   # 在本目录生成 tgz
# 然后
#   Plugins → 移除 @michengai/dsh-im-connect → 安装该 tgz
```

当前 profile 指向：`C:\Users\lin\Documents\deepseek-harness\default-workspace\dsh-im-connect-wpsxiezuo-1.0.58-wps.2.tgz`

> **包名一致性**：`package.json` 的 `name`、`cordis.patch.yml` 的 `name`、
> `lib/client.js` 首行的模块 `id` 与 `BUNDLE_KEY`、根 `client.js` 的对应项必须全部一致，
> 否则客户端插件加载不到（模块 id 由包名解析）。

## 升级上游

上游发布新版本后，重新下载上游 tarball，按上表重做 4 处注册点与 1 个适配器文件。
升级上游后需要重新验证：`splitText`、`ChannelAdapter` 契约、`connection-state` 状态串是否变化。
