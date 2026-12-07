# @qsense/connector-qq

QSense 的 QQ 官方机器人连接器（契约 v2 纯网络插件）。独立分支 `connector/qq`，以 submodule
挂在宿主仓 `packages/connector-qq`；宿主经 `config.toml` 的 `[connectors.qq]` 声明动态加载。

- 数据来源：QQ 官方 WebSocket Gateway（出站长连接）+ 官方 HTTP API，**不使用任何注入式协议端**。
- 协议事实、官方错误码与本包的设计边界以宿主仓 `AGENTS.md` 为唯一权威（「QQ 官方 API 关键事实」节）。

## 契约面

| 面 | 内容 |
| --- | --- |
| `caps` | group + chat；媒体四项（image / voice / file 可发，video 未启用）；`quota: true`（唯一声明额度扩展工具的平台） |
| `normalize` | 官方事件信封 → `NormalizedMessage` / `InboundEffect`（解读权在插件；wire schema 见 `src/protocol/wire.ts`） |
| `create` | 每 bot 一个 `ConnectorInstance`：`GatewayConnection` 生命周期 + `net.*` 发送原语 |
| `hooks` | `verifyCredential`（token + 网关地址两级）、`proactiveGate` / `proactiveRecord`（令牌桶 + 日额度） |
| `tools` | `quota`（平台扩展工具，基座 12 + 1） |
| `webui` | `/login/qr/*`（扫码配对）、`/quota`（额度水位） |

上行唯一出口是 `host.ingest`，发送策略（被动窗口 / 幂等账本 / 门禁）在宿主 core，本包只做线格式组装与传输。

## 传输边界（如实记录）

官方 SDK `@tencent-connect/qqbot-nodejs` **自管网络**（WS 握手/心跳/RESUME、token 缓存、发送
HTTP），因此数据面接不进宿主 NetKit：

- NetKit 只用于控制面：`GET /gateway` 取 WS 地址（`src/transport/url.ts`）、扫码 lite 请求（`src/login/qrbind.ts`）。
- `QqOverrides` 只保留官方 SDK 边界缝：`getAccessToken` / `clearTokenCache` / `reconnect` / `apiFor`，
  测试经此注入假 token 与假发送 API，CI 不碰真实网络。
- 会话持久化经宿主 `StatePort`（键 `gw:session`），宿主删除 bot 时一并清理。

## 文件结构

| 文件 | 职责 |
| --- | --- |
| `src/plugin.ts` | 声明面（caps / 凭据 schema / 登录流 / 工具 / 钩子 / 工厂） |
| `src/instance.ts` | 每 bot 网关实例：生命周期、状态上报、`host.ingest` 上行 |
| `src/inbound/normalize.ts` + `src/inbound/expand.ts` | 事件解读（消息/引用/聊天记录/附件） |
| `src/protocol/wire.ts` | 事件线格式 zod schema（元素判别联合 0/3/101/102/103 + 容错字段） |
| `src/protocol/intents.ts` / `src/protocol/logmeta.ts` | intents 位 / SDK 日志字段提取 |
| `src/transport/net.ts` | 发送原语：语义 wire → 官方线格式（msg_type 0/2/7 + message_reference）；uploadMedia 线——file_type 穷尽映射 + ≥5 MB 分片（分派镜像官方 `QQBot.uploadMedia`，URL 一律直传） |
| `src/quota.ts` | 令牌桶 + 每日额度（StatePort 计数器，北京时间自然日） |
| `src/login/qrbind.ts` / `src/transport/token.ts` / `src/transport/url.ts` | 扫码配对 / token 服务 / 网关地址 |
| `src/errors.ts` / `src/texts.ts` | 官方码 → 可操作文案（包内自包含 zh/en） |

## 测试

测试在本包 `test/`（net 线格式规格、parser 等），**零真实网络**：

- 驱动权统一收口 FakeNetKit（`opts.net` 控制面）；
- 官方 SDK 边界缝经 `QqOverrides` 注入假件；
- `test/net.test.ts` 是**真机验证形态的规格**，改协议代码前先核对它。
- 独立运行：`npm test`（包内 tsx + tsconfig；宿主工作区内也可 `npm test --workspace`）。

改本包源码后，先回宿主仓 `npm run build`（生成 `dist/`）再跑测试——包名导入解析到 dist。