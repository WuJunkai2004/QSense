# @qsense/connector-telegram

QSense 的 Telegram 官方机器人连接器（契约 v2 纯网络插件）。独立分支 `connector/tg`，以
submodule 挂在宿主仓 `packages/connector-telegram`；宿主经 `config.toml` 的
`[connectors.telegram]` 声明动态加载。

数据来源只有官方 Bot API（`api.telegram.org`）：`getUpdates` 长轮询收事件，`sendMessage` /
`sendPhoto` 等发送；零运行时依赖（Node 20 全局 `fetch` / `FormData` / `Blob`）。

## 契约面

| 面 | 内容 |
| --- | --- |
| `caps` | group + chat；媒体四项；`recall: true`；`passiveWindow: false`（无被动窗口语义，发送只走 proactive 通道） |
| `normalize` | `Update` → `NormalizedMessage`（parser 在包内 `src/inbound/parser.ts`；轮询路径只守结构不守词表） |
| `create` | 每 bot 一个实例：长轮询循环 + 发送原语；`getMe` 身份在 plugin 创建时 fire-and-forget |
| `hooks` | `verifyCredential`（`getMe` 探活） |
| `webui` | 无平台自有路由（登录流为手工 token 表单） |

上行唯一出口是 `host.ingest`；发送策略（窗口 / 幂等 / 门禁）在宿主 core。

## 传输

传输机械全部走宿主注入的 NetKit：

- `ctx.net.longPoll` 驱动 `getUpdates`（游标 = `StatePort` 持久化的 `poll:offset`，断线补拉）；
- `ctx.net.http` 发请求（统一超时/中止）；`ctx.net.throttle` 做发送节流（缺省 1.2s）；
- 入站图片富化（缩略图 data: URL）经 `ctx.net.http` 取文件后按魔数嗅探。
- 包内**零 overrides**：测试用 FakeNetKit（`opts.net` 管控制面、`ctx.net` 管数据面）脚本化应答与时钟。

## 文件结构

| 文件 | 职责 |
| --- | --- |
| `src/plugin.ts` | 声明面（caps / 凭据 schema / 校验钩子 / 工厂） |
| `src/instance.ts` | 每 bot 实例：longPoll 循环、状态上报、`host.ingest` 上行、发送原语 |
| `src/inbound/parser.ts` | `Update` → `NormalizedMessage`（契约 v2，解读权在插件） |
| `src/transport/api.ts` | Bot API 客户端（方法名 + wire schema，经 `ctx.net.http`） |
| `src/texts.ts` | 包内文案（zh/en） |

## 测试

测试在本包 `test/`（connector 生命周期 + parser），零真实网络，驱动 = FakeNetKit。
独立运行：`npm test`；改本包源码后先回宿主仓 `npm run build` 更新 `dist/`（宿主包名导入解析到 dist）。