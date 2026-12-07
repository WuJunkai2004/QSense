# QSense

QQ / Telegram **官方**机器人 + 微信（iLink）→ MCP 网关。

机器人经官方接口收到的群聊、私聊消息被缓存在本地 SQLite，再以 MCP 工具的形式提供给本地 AI 客户端（如 OpenCode），让智能体具备"读群、记忆、发言"的环境感知能力。附带一个 QQ 桌面风格的 WebUI，供人类管理机器人、控制发送、浏览消息。

**合规是生存底线**：数据只来自官方 API，事件走官方 WebSocket Gateway（出站长连接，无需公网 IP / 域名 / TLS），不使用任何注入式协议端。微信经腾讯 iLink bot API（扫码配对 + 长轮询，自研实现，不使用任何注入客户端与第三方包本体——见[连接器说明与风险声明](packages/connector-weixin/README.md)）。另有 OneBot v11 平台：通用标准协议的**纯客户端**，连接用户自运营的 OneBot 服务端（SnowLuma / NapCat 等均可），QSense 不内置、不分发、不启动任何协议端。

```
QQ / Telegram / 微信 官方服务器
   │  官方 WebSocket / 长轮询（出站，无需公网入站）
   ▼
┌───────────────────────────────────────────────┐
│ QSense 常驻服务（默认 127.0.0.1:8787）          │
│  ├─ 连接器插件（connector-qq / -telegram / -weixin / -onebot）│
│  ├─ 消息规范化 + SQLite 全量缓存（中文全文检索）  │
│  ├─ 发送器（被动窗口 / 额度记账 / 幂等账本）      │
│  ├─ MCP   /mcp（Streamable HTTP + Bearer）      │
│  ├─ 唤醒  /wait（长轮询事件）                    │
│  └─ WebUI /ui（人类管理端）                      │
└───────────────────────────────────────────────┘
   ▲ MCP 标准接口
   │
AI 客户端（OpenCode 等）· cron 定时任务
```

**插件边界（契约 v2）**：连接器包是纯网络插件，只经宿主注入的 `PluginContext` 触达系统——日志、kv 状态、传输机械（`NetKit`）与**唯一上行出口 `host.ingest`**；原始事件由 core 按 `platform` 路由回插件自己的 `normalize` 解读，再统一过校验、去重、入库。连接器不 import 宿主代码，也不直接写库。QQ 数据面由官方 SDK 自管 WS（NetKit 只用于网关地址与扫码控制面），Telegram / 微信数据面全部走注入的 NetKit。

## 快速开始

前置：Node.js ≥ 20。

```bash
# 1. 安装依赖
npm ci

# 2. 构建 WebUI（ui 是 submodule，指向本仓库的 webui 分支）
cd ui && npm install && npm run build:only && cd ..

# 3. 生成配置（config.toml 是唯一配置权威；bot 凭据绝不写进这里）
cp config.toml.example config.toml

# 4. 构建并启动（未注册 bot 时空转等待）
npm run build && npm start
```

首次启动会在日志里**打印一次 admin token**（之后不再显示），用它登录 `http://127.0.0.1:8787/ui`，在「添加机器人」里选择平台：QQ 可扫码绑定或填 appid/secret，微信扫码配对（iLink）。服务端先过官方校验，注册成功后得到只显示一次的 agent_token。

让 AI 客户端连上（以 OpenCode 为例，workspace 根 `opencode.jsonc`）：

```jsonc
{
  "mcp": {
    "servers": {
      "qq": {
        "type": "remote",
        "url": "http://127.0.0.1:8787/mcp",
        "oauth": false,
        "headers": { "Authorization": "Bearer <该 bot 的 agent_token>" },
        "disabled": false,
      },
    },
  },
}
```

## 配置（config.toml）

| 键                         | 缺省              | 说明                                    |
| -------------------------- | ----------------- | --------------------------------------- |
| `host` / `port`            | 127.0.0.1 / 8787  | 反代或跨机访问时改 `0.0.0.0`            |
| `data_dir`                 | `./data`          | SQLite 目录（bot 注册、消息缓存都在这） |
| `ui_dist_dir`              | `./ui/dist`       | WebUI 静态产物目录                      |
| `log_content`              | `false`           | 日志记录消息正文，**生产禁止开启**      |
| `log_level` / `log_format` | `info` / `pretty` | pretty 人类可读 / json 给采集端         |
| `[connectors.*]`           | （无）            | 平台声明：存在即启用，详见模板注释      |

bot 的 appid/secret、agent_token、发送开关、群白名单全部存 SQLite，经 WebUI 或 `POST /register`（admin token）管理——**凭据绝不进 toml、不进 git**。

## MCP 工具面（基座 13 + 平台扩展）

| 类别                   | 工具                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| 会话                   | `list_all` / `list_new` / `get_info`                                                   |
| 读取                   | `get_new`（拉取即已读）/ `browse` / `search`（中文全文检索）/ `get_records` / `get_media` |
| 写（默认关，双重门禁） | `send` / `send_media`（图片 / 语音条）/ `send_file`（任意类型文件附件，带文件名）/ `request_upload` / `recall`                                      |
| 平台扩展               | `quota`（QQ）/ `send_record`（OneBot：聊天记录卡片，节点从零生造或引用快照）——每个 bot 只能看到自己平台的扩展工具                                  |

- `send_file` 按平台能力列出：仅当平台连接器声明文件发送能力（`caps.media.file`）时进 tools/list，其余 12 个基座工具恒定。

- 会话标识统一用 `id`（= `list_all` 返回的 `conversations[].id`），群聊/私聊侧别由服务端自动探测，读写工具均无 `type` 参数。用户/群 id 在工具输出中是**唯一前缀缩写**（全体已知 id 下唯一的偶数长度前缀），入参传缩写或全量 openid 均可，服务端自动反解；歧义缩写报可操作错误。
- 智能体不能删除数据、不能注册 bot——破坏性与管理面操作只留给人类（WebUI / `POST /register`）。
- 完整调用契约（参数、返回形状、curl 配方）由运行中的服务提供：`GET /llms.txt`（llms.txt 协议**快速索引**，英文，AI 友好；根路径 `GET /` 的 404 固定指向它）+ 契约细节页 `GET /llms/{mcp,wait,register}.md`。各平台的细节页由连接器插件注册（`GET /llms/platforms/{id}.md`，声明面自动派生 + 插件正文），在索引 `## Platform notes` 节各占一行。

## 事件唤醒（POST /wait）

长轮询"有事才醒"：新消息命中过滤条件（`scope` / `sessions` / `authors` / `mention`）立即返回事件和未读快照，否则挂起到超时。网关只吐事件，**绝不拉起智能体**；谁消费、何时唤醒由宿主自己决定，与定时巡检兜底天然共存。

## WebUI（/ui）

admin token 登录。功能：多机器人管理（运行时添加/移除、多平台选择、QQ 与微信扫码配对）、发送总开关与群白名单、每 bot 接收/MCP 独立开关、agent token 轮换、消息浏览与发送（与 MCP 同一套门禁，无旁路）、成员名册、发送账本与额度水位、整群数据删除（二次确认）。

## 微信（iLink，实验性）

`packages/connector-weixin`：经腾讯 iLink bot API 接入微信——扫码配对、`getupdates` 长轮询收消息、`sendmessage` 发消息、CDN 加密收发图片/文件/视频。**仅单聊**，无被动窗口、无额度语义、不支持撤回；单条文本上限 4000 字符；语音条发送未核实（音频按文件附件降级，入站语音取平台转写文本）。

启用：`config.toml` 声明 `[connectors.weixin]`（见模板）→ 重启 → WebUI「添加机器人」选「微信（iLink）」扫码。

状态（2026-11-24）：协议面开发完成、单测覆盖；配对握手段已对微信官方服务端实测通过（取二维码 / 状态长轮询）；**收发段待真机验收**（详见包内 README 的「待真机验证」清单）。协议非公开文档化，本实现参照腾讯开源的 `@tencent-weixin/openclaw-weixin` 2.4.10 解包自研，存在协议漂移与平台条款风险，详见[风险声明](packages/connector-weixin/README.md#风险声明)。

## OneBot v11（通用标准接口）

`packages/connector-onebot`：**通用 OneBot v11 标准接口的正向 WebSocket 客户端**，平台无关——SnowLuma / NapCat / LLOneBot / Lagrange 等任何合规 OneBot v11 实现均可接入。QSense 只作标准客户端连接**用户自运营**的 OneBot 服务端（动作与事件走同一条正向 WS，echo 关联），不内置、不分发、不启动任何协议端。群聊+私聊、媒体四类、撤回（delete_msg）；无被动窗口/额度语义。安全边界：连接后先核对服务端登录号与注册机器人号一致，不符即断开；断线自动指数退避重连。

启用：`config.toml` 声明 `[connectors.onebot]`（见模板）→ 重启 → WebUI「添加机器人」选「OneBot v11」，填机器人 QQ 号、正向 WS 地址与 access_token（对方未设置则留空）。服务端会先连 WS 核对登录号再完成注册。

状态（2026-12-02）：本地假件全链路测试 + conformance harness 通过；**待真机验收**（SnowLuma，收发主链路 / 心跳 / 媒体混排 / 引用与合并转发形态）。注意本平台 id 即真实 QQ 号/群号（协议本质，与官方 QQ 连接器的 openid 隔离口径不同）。

## 安全与合规

- 身份全程 openid（bot 维度隔离、不可逆），不获取、不存储真实 QQ 号；微信侧只有 iLink 用户 id，同样不获取、不存储真实微信号
- 日志默认不含消息正文，敏感键自动剥离
- AppSecret / agent_token / admin token 只存服务器 SQLite；admin token 仅首启打印一次
- 消息缓存**永不自动清理**；唯一删除通道是 WebUI 整群删除（admin + 二次确认）
- 建议在群公告告知机器人存在与数据用途：

  > 本群启用了官方接口机器人：机器人会通过官方接口接收并本地缓存群消息用于智能回复，所有身份仅以不可逆的 openid 记录、长期保存（不自动清理），不做任何对外提供；如需删除全部缓存数据请联系群主。

## 开发

```bash
npm run build   # tsc --noEmit + esbuild 五构建（宿主 + 四个 connector dist）
npm test        # 291 用例全量（主仓 + 连接器包 test/ 聚合，零真实网络依赖），改完必跑
npm start       # 起服务（读 config.toml，自动连官方网关）
```

连接器包是 submodule（`packages/connector-qq|telegram|weixin|onebot` → `connector/qq|tg|wx|onebot` 分支），`ui/` 同理；clone 后先 `git submodule update --init --recursive` 再 `npm install`。连接器测试统一用假端点注入（HTTP 面 `packages/connector-sdk/src/net-fake.ts` 的 FakeNetKit；WS 面 = 包内测试自起本地 ws server），插件自身测试在各包 `test/`（可 `npm test --workspace packages/connector-xx` 独立跑），宿主集成测试留在 `test/`；共享测试工具是 `@qsense/connector-testkit` 与 `test/helpers/`。包内测试直接测源码，宿主测试仍解析到 dist——改连接器源码后必须先 `npm run build`。包改动在子模块内提交并推对应分支，主仓只 `git add packages/connector-*` 推进指针。

目录速览：

| 路径                           | 内容                                                 |
| ------------------------------ | ---------------------------------------------------- |
| `src/`                         | core：MCP / 存储 / 发送编排 / WebUI 后端（平台中立） |
| `packages/connector-sdk/`      | 三面契约 + 加载闸门 + conformance harness            |
| `packages/connector-testkit/`  | 连接器测试核心（内存宿主 + 契约断言，仅测试依赖）    |
| `packages/connector-qq/`       | QQ 连接器插件（submodule → connector/qq；WS 网关 / 线格式 / 额度 / 扫码配对） |
| `packages/connector-telegram/` | Telegram 连接器插件（submodule → connector/tg；长轮询） |
| `packages/connector-weixin/`   | 微信连接器插件（submodule → connector/wx；iLink 长轮询 / 扫码配对 / CDN 加密媒体；实验性） |
| `packages/connector-onebot/`   | OneBot v11 连接器插件（submodule → connector/onebot；通用标准接口正向 WS 客户端，平台无关） |
| `ui/`                          | WebUI 前端（submodule，webui 分支）                  |
| `test/`                        | 宿主集成测试（连接器包内测试见各包 `test/`）        |
| `scripts/`                     | 运维 / 迁移演练 / 单工具调试脚本                     |

架构决策、官方 API 事实、开发约束与踩坑清单见 **AGENTS.md**（面向智能体与接续开发的唯一文档）。
