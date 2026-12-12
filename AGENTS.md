# AGENTS.md — QSense 开发手册（唯一文档）

QQ / Telegram 官方机器人 + 微信（iLink）→ MCP 网关。本文件是项目**唯一文档**：架构决策、官方 API 事实、开发约束、踩坑清单都在这里；人类向介绍见 README.md。改代码前先通读本文。

## 当前状态（2026-12-07）

- **v1 全部里程碑（M0–M9）完成**（v0.2.0）：官方 WS 接入、SQLite 缓存、MCP 工具面、发送器、WebUI、多 bot 运行时、富媒体/资产上传、C2C 单聊、扫码配对、`/wait` 长轮询。
- **多平台解耦已完成**：P0 契约 SDK → P1 QQ 收口 → P2 分仓声明制 → P3 存储中立化（迁移 v12）→ P3.5 Telegram 试金石（真机双平台闭环）→ P5 契约 v2（parser 下沉插件、ingest 表驱动）+ 配置 toml 化（迁移 v13，env/`.env` 全面退役）。
- **P4 微信 connector 已落地并真机验收（实验性；2026-11-24 收发段全通）**：`packages/connector-weixin`——iLink bot API 长轮询 + 扫码配对 + CDN 加密媒体，零运行时依赖，协议参照 `@tencent-weixin/openclaw-weixin` 2.4.10 解包自研（不用包本体）。配对握手、收发主链路、媒体双链路（入站解密内联 / 出站 CDN 直传）、发送路由 caps 收口均已实测通过。见「分仓拓扑」与「微信 iLink 协议关键事实」。
- **OneBot v11 connector 已落地并真机验收（2026-12-02 进场当日全通）**：`packages/connector-onebot`——**通用 OneBot v11 标准接口的正向 WS 客户端，平台无关**（用户自运营服务端：SnowLuma / NapCat 等均可接；硬约束 #1 豁免条款，QSense 只连不启任何协议端）。core 零改动进场；MCP 实机收发/媒体/AT/引用全通，见「分仓拓扑」。
- **B⁺ T6 类型系统改造完成（2026-11-25）**：零 unknown / 零万能字典 / 零 object（audit 三类恒 0），控制反转落地（SDK 工厂闭包 + JSON 文本跨界），SDK_VERSION 2.4.0；设计权威见 `types.md`，纪律见下文「类型系统纪律」。
- 测试基线 **391/391**（`npm test` = 主仓 + 四个连接器包 test/ 聚合，零真实网络依赖）。改完必跑。
- **OAuth 2.1 公网客户端鉴权（2026-12-12）**：Gemini 网页版等标准 OAuth 客户端经 Authorization Code + PKCE 换取 access_token，与静态 agent_token 并行走 `/mcp`（同「token→bot」绑定模型，WebUI「MCP 访问」开关同闸）。**全局总开关缺省关**（设置页「通用」栏，kv settings:runtime `oauthEnable` 合并写；关=4 端点一律标准 404 仿佛不存在 + `/mcp` 401 不带质询头，客户端配置惰性留存；开=即时生效无需重启）。**零多余端点**：仅 `GET /.well-known/oauth-protected-resource`（RFC 9728）/ `GET /.well-known/oauth-authorization-server`（RFC 8414，不声明 registration_endpoint）/ `GET /authorize`（无前端页面，校验过即 302）/ `POST /token`（client 表单+Basic 双形态常数时间鉴权）。`/mcp` 401 在开关开启时带 RFC 6750/9728 `WWW-Authenticate` 质询头指向元数据。客户端配置（client_id/client_secret/redirect_prefix）**唯一写入入口是 WebUI 设置页**（PUT /ui/api/settings `oauth`/`oauth_clear` 段，每 bot 一份落 kv `oauth:client:<botId>`；redirect_prefix 强制 http(s):// + 尾斜杠，防 example.com.evil 前缀绕过）；签发物全量落 kv（`oauth:code|at|rt:<token>`，授权码一次性 10min / access 1h / refresh 30d 轮换并作废配对旧 access）。`public_base_url` 是 config.toml 可选键（缺省按请求 Host 现算，llms.txt 同惯例）。实现：`src/server/oauth.ts` + `repo.ts` OAuth kv 访问器（runtime settings 合并写）+ `http.ts` 接线；测试 `test/oauth.test.ts`（13 用例：总开关缺省关/质询头/双元数据/重定向拦截/完整流/刷新轮换/静态 token 兼容）。
- **模型可见文案重写（2026-12-06）**：基座 12 工具的描述 / 入参描述 / 工具面报错与输出提示全部改为英文事实陈述，工具结果改紧凑 JSON（硬约束 #7）；平台扩展工具（QQ `quota` / OneBot `send_record`）同规则适用，子模块各自提交。**工具面按能力收口**（2026-12-06 定）：tools/list 按发送开关与平台 caps 过滤（关着就不列出写工具、不支持撤回的平台不列出 `recall`）——`send_file` 按 `caps.media.file` 过滤已于 2026-12-07 落地（见硬约束 #5），发送开关与 `caps.recall` 两个维度待做。
- **文件发送 `send_file`（2026-12-07）**：基座第 13 个工具——任意类型的文件按附件形态发出（带文件名、可配文，不支持引用），与 `send_media`（图片内联 / 语音条）分工；`request_upload` 的资产区放开为任意类型（≤ 20 MB，只存不解析）。core：`Sender.sendFileAuto` + `mcp.ts` 按 `caps.media.file` 过滤 tools/list；连接器：微信透传文件名并强制文件附件、Telegram 加 `sendDocument`、OneBot 零改动（`file` 段既有）、QQ 映射 `file_type=4` + ≥ 5 MB 分片（2026-12-07 四平台真机验收全过：直传/分片、被动/主动、配文、recall；`caps.media.file` 四平台均 true）。SDK_VERSION 2.8.0（additive）。执行清单与验收记录见 `todo.md`。

## 硬约束（违反即返工）

1. **数据源头只允许官方 API**（QQ：q.qq.com / bot.q.qq.com / api.bot.qq.com；Telegram：api.telegram.org；微信：iLink bot API `ilinkai.weixin.qq.com` + 扫码应答下发的账号入口 + 媒体 CDN `novac2c.cdn.weixin.qq.com`）。严禁引入 NapCat / LLOneBot / Lagrange / OpenShamrock 或任何注入客户端的协议端；微信同样**不得**使用 openclaw-weixin 包本体、**不得**桥接 OneBot 微信实现（只作协议说明书自研）。全链路合规是本项目卖点和生存底线。**OneBot v11 平台豁免（2026-12-02 用户裁决）**：`packages/connector-onebot` 是**通用 OneBot v11 标准接口的纯客户端**（正向 WS，动作+事件同连接）——只连接**用户自运营**的 OneBot 服务端（SnowLuma / NapCat 等任何合规实现），QSense 不内置、不分发、不启动任何协议端；豁免边界 = 我们只说标准协议，永不触碰协议端本体。
2. **交付形态必须是 MCP Server**（Streamable HTTP + Bearer），常驻服务；不是 OpenCode 插件，不是 CLI。
3. 事件接入**固定使用官方 WebSocket Gateway**（QQ，出站长连接，无需公网IP/域名/TLS；Resume 自动补发断线遗漏事件），**不使用 webhook 通道**；Telegram 用 getUpdates 长轮询；微信用 getupdates 长轮询（`get_updates_buf` 游标经 StatePort 持久化，断线续拉）；OneBot v11 用正向 WebSocket 客户端（动作+事件同连接，echo 关联；标准无补发 API——至少一次语义由 core msg_id 去重兜底）。接入器与 MCP 同进程。
4. 写操作（send/send_media/send_file/recall，request_upload 上传协商同门禁）**默认关闭**：总开关在 kv `settings:runtime`，群白名单在 bots 表 `allow_groups`，经 WebUI 设置页管理、即时落库生效；写工具必须硬拒绝未授权请求。sendAuto 群聊自动把 `<@openid>` 翻译为 **SDK 平台中立出站标记** `<qs-at id="…"/>`（`packages/connector-sdk/src/at.ts`，含 `<qs-at-everyone/>`）并升级 markdown 信号——core 不持有任何平台线格式词表，标记由各连接器插件转译：QQ→官方 `<qqbot-at-user id="…"/>`（官方词汇只在 QQ 包内，官方格式直写兼容由包内 `translateOutboundAt` 承接）、OneBot→at 段、TG/WX→`restoreNeutralAt` 还原 `<@id>` 字面；仅命中 members 名册的 id（含其唯一前缀缩写，名册内反解）才替换；`<@everyone>` 不自动翻译（需管理员+每日 1 次）。
5. **工具面 = 基座 13 + 本平台声明扩展**（QQ=+1 `quota`，OneBot=+1 `send_record`）。基座名单见 `src/tools/defs.ts`，其中 **`send_file` 按平台能力列出**：仅当该 bot 平台插件的 `caps.media.file === true` 时进 tools/list（2026-12-07，「能力即契约」的首个落地——`mcp.ts` 的过滤只作用于 tools/list 与「可用名单」文案，直接调用仍路由到基座实现，由发送器按 caps 报可操作错误），其余 12 个恒定；按发送开关与 `caps.recall` 过滤待做。平台扩展工具由连接器插件声明，per-session ToolRouter 按 `bots.platform` 聚合——每个 bot 只含自己平台的扩展（Telegram / 微信 bot=13 含 `send_file`，OneBot bot=14（+`send_record`），QQ bot=14（含 `send_file` + `quota`，`caps.media.file` 已翻 true））；跨平台调用报归属文案。`POST /register`、`POST /wait`、`GET /llms.txt` 是 HTTP 管理/唤醒/文档面，**不是 MCP 工具**（不进 listTools 断言）；llms.txt 为 AI 自举**快速索引**（llmstxt.org v2.1 形态、英文：H1 + 引用块 + `Base URL:` 行 + H2 file list；规范哲学 = 索引小到能整体进上下文，**本页只放链接不放正文**），完整调用契约在细节页 `GET /llms/{mcp,wait,register}.md`；根路径 `GET /` 固定 404 返回 `See llms.txt for more information`（其余未知路径保持 Fastify 缺省 `Route GET:/xxx not found` 文案）。连接器插件经声明面可选 `llms` 字段注册平台细节页（`GET /llms/platforms/{id}.md`：声明面自动派生能力画像/扩展工具/凭据形状 + 插件正文；宿主只在 `/llms.txt` 的 `## Platform notes` 节追加一条索引行；闸门校验 title≤80/description≤160/markdown≤4096/禁行首 H1）。排版纪律：markdown/llms 正文**一段/条一行，禁手动折行**——AI 按 grep 整行匹配，人类阅读器自带软换行。整群删除只在 WebUI（`DELETE /ui/api/groups/:openid`，防消息注入诱导 agent 删数据）；注册是管理面操作，**不要**把删除或注册以任何理由加回工具面。
6. 用户身份只有 open_id（bot 维度隔离，不可逆），**禁止**尝试获取/存储真实QQ号 / 微信号（微信侧只有 iLink 用户 id）；所有缓存表主键含 `bot_id`。**OneBot v11 平台豁免（协议本质，2026-12-02 用户裁决）**：OneBot 协议的原生 id 就是真实 QQ 号/群号——按 openid 语义原样存储、不额外遮蔽；豁免只属 onebot 平台，QQ 官方连接器继续 openid 隔离口径。
7. **模型可见文案纪律（2026-12-06 用户裁决）**：MCP 工具的 `description` / `inputSchema` 属性描述 / 工具面报错与输出提示一律**英文**、**只陈述事实**——写做什么、入参含义、返回字段、副作用；**不写**权限/开关/默认状态/部署配置（**能力即契约**：工具在 tools/list 里即可用，不能用的靠不列出或调用时报错，报错自带原因）、工作流指令（「请继续取完」「可先调 X」「请勿重试」；工具间分工说明如「已读的历史用 browse」属适用范围，可写）、隐喻与内部黑话（宿主/控制平面/幂等账本/水位/名册/门禁/侧别/硬拒绝）、括号标签与设计理由；基座工具只写四平台恒真的内容，QQ 官方的被动窗口/额度/审核/markdown 等平台事实归平台页 `/llms/platforms/{id}.md` 与连接器自己写的报错。描述按**两层**组织（渐进式披露；度 = 仅凭「签名 + 首行」能否选对工具并做出正确调用）：**首行** = 用途 + 与兄弟工具的分工 + 不可撤销的副作用，目标 ≤ 600 字符；**正文**（其后的行）= 返回字段、状态词表、边界规则，不重复首行；参数不写进描述（`inputSchema` 属性描述就是参数文档，Code Mode 渲染成签名 JSDoc，所有 MCP 客户端随描述下发，散文里再列一遍是纯重复）。依据：OpenCode Code Mode 内联目录对非置顶工具只显示「签名 + 描述首行」（硬上限 2000 字符，正文只有模型主动 `search` 才可见，截断无声，见踩坑 #31），故首行末尾指向正文。禁任何中途折行（整行可 grep）；源码形态为逐行字面量数组 `.join("\n")`（禁跨行模板字面量）；工具结果为**紧凑 JSON**（线路层契约，对原样透传的客户端有效；Code Mode 会解析后重新序列化，对它无感）；连接器渲染进 `content` 的占位符（`![附件n]`、`[聊天记录·N条]`）保持原样、描述里原样引用。完整规则见 `src/tools/defs.ts` 头注释，回归用例 `test/helpers/tooltext.ts`（M3-10 / O-3）。

## 架构速览

- **core（`src/`）平台中立**：MCP 传输与鉴权（Bearer→bot）、基座工具面、存储、发送编排、WebUI 后端。各层 Deps（ToolContext/SenderDeps/SupervisorDeps/UiDeps/ServerDeps/McpDeps）**不持有 Config**——既定解耦形态，别往回传。
- **connector 插件（`packages/connector-*`）纯网络**：连接生命周期、线格式、平台扩展工具与钩子；对 SDK 只允许类型导入（NetKit 等运行时值随包 bundle 内联），包内文案自包含，不得 import 宿主 `src/`。
- **注入面 = `PluginContext`（v3 = HostApi + NetKit）**：core 每 bot 造一份（`src/connectors/host.ts`）——`log` 分域、`state` 走 kv（物理键 `connector:{platform}:{botId}:{key}`，值=JSON 文本）、`ingest` = core 管线、`reportStatus` = 状态聚合、`net` = 协议无关传输机械（http/longPoll/throttle/materialize/sniffMime/backoff/sleep/now）。插件只经此面触达宿主：DB/repo/sender/fastify 在类型上不可达。**例外（如实记录）**：QQ 数据面由官方 SDK 自管 WS/发送/token，NetKit 只用于 `/gateway` 与扫码控制面；微信/Telegram 数据面全部走 `ctx.net`。
- **上行唯一出口 = `host.ingest`**：插件 `normalize`（契约 v2 必备声明）产出成品 `NormalizedMessage` → 信封盖 `platform` 章 → ingest 表驱动按 `payload.platform` 路由 → 通用消息级去重（键=bot:scope:scopeId:msgId）→ 入库 + 效应落地。**新平台 core 零改动进场**。
- **会话侧别权威 = sessions 注册表**（v12）：ingest 入库/开关事件即登记 `(bot_id, session_id) → kind`；`detectSessionKind` 注册表先行、缓存/开关探测降级为兜底——不依赖「群 openid 与用户 openid 命名空间互斥」这一 QQ 保证。
- **用户/群 id 工具输出 = 唯一前缀缩写**（2026-11-30）：全体已知 id（per-bot 的 users+members+groups+sessions 四表并集）在最短**偶数**前缀 2n 下唯一（git short-hash 同型：排序+相邻 LCP 现算，`src/utils/idabbr.ts`；repo `abbrIndexOf` 脏标记缓存，全部 ID 写入路径失效）。工具输出（author.id / conversations[].id / member_id / mentions 等）给缩写，入参（会话 id / member_id / `<@id>` / `/wait` 过滤器）缩写与全量双形态，core 内反解：精确命中直通 → 唯一前缀展开 → 歧义报可操作错误 → 无命中透传（交既有业务检查报错）；消息 id 不参与缩写；平台插件全程只见全量 id（core 内闭环，零改动）。
- **发送器不变量**（`src/sender/`，策略半在 core、传输半在插件）：
  - `sendAuto` 被动优先自动路由：窗内可绑消息（群 5min/5次、单聊 60min/4次，跳过自发补记行）→ 被动回复免额度免审；否则主动消息过令牌桶 + 每群每日 1000 条记账。返回 `channel: passive|proactive`。
  - msg_seq 幂等：先 INSERT `sends(status=reserved, payload_hash)`，成功置 sent；同 `reply_msg_id+msg_seq` 重放返回首次结果。
  - 媒体发送 `sendMediaAuto`：官方约束一条消息仅一个 media 对象；`media` 收 `asset:<id>`（推荐）/ http(s) URL / data: base64 小图兜底，**不收本地路径**；上传失败不消耗通道额度。
  - 文件发送 `sendFileAuto`（2026-12-07）：任意类型的文件按**附件**形态发出，`file` 收 `asset:<id>` / http(s) URL（不收 `data:` 与本地路径）；文件名 = 入参 `filename` → URL 尾段（须带扩展名）→ 都没有则拒，经 `sanitizeFileName` 清洗（basename、去控制字符、80 码点且截断不落在扩展名中间）；`caps.media.file !== true` 即拒；补记 content = `[附件1 <文件名>]` + 配文（2026-12-09 对齐读取层附件编号约定）；**不支持引用**（引用只有文本需要，2026-12-07 用户裁决——snowluma 的 file 段与 reply 段组合实测不渲染文件卡片，已从工具入参移除 `quote_msg_id`）。`sendMediaAuto` 的二分类不变，资产既非图片也非音频时报错并指向 `send_file`。
  - `request_upload` 控制面/数据面分离：一次性 PUT 票据（HMAC 密钥=agent_token，15 分钟时效，落盘即作废），执行环境直传资产区（任意类型、≤ 20 MB、空体拒收；只存不解析——魔数嗅探只产出回执里的 mime 并供 `send_media` 分类；资产不保存原文件名）——字节全程不进模型上下文。
  - bot 自发消息官方不回推 → 发送成功后本地补记（direction=1）：**只进历史层**（browse/search/get_records 标 `author.self=true`）；**不进增量层**（get_new 拉取与 list_new 未读只认 direction=0——自发行不计未读不返回，防「自己刚发的被当新消息」回声，2026-12-05 真机踩过）。
  - **自发媒体回读（2026-12-09）**：媒体发送（send_media/send_file/TTS 语音）补记时同步落 `attachments_json`——`OutgoingMedia.readback`，url **来源自足**：资产源=`asset:<id>`（资产区持久）、URL 源=原 URL、b64 源=`data:` 内联（即用即弃来源的唯一点位）；content_type/size 尽力而为（file 源魔数嗅探+stat、b64 源魔数嗅探+解码长、url 源留空）。补记 content 对齐读取层占位符约定：图片/语音=`![附件1]`、文件=`[附件1 <文件名>]`（单附件恒 n=1，与 get_media 编号关联）。`get_media` 相应支持 `asset:` 本地直读与**无 content_type 时从字节魔数嗅探**；资产已被清理给可操作报错。四平台同时生效（改在 core 发送器/读取层，连接器零改动）。
  - **群身份不进消息流**：官方 `author.member_role`（owner/admin/member）仍入库（`messages.author_role` / `members.member_role`，WebUI 与 `get_info` 名册用），但 MCP 消息输出的 `author` 只给 `{id,name,self?}`——群身份是「某人在某群」的属性，逐条携带会让模型在不同群之间串味（同一人 A 群群主、B 群管理员），且给消息注入提供虚假授权暗示；要查某群角色走 `get_info`（作用域显式）。
  - 发送错误语义：**先问插件**（connector-qq `qqSendError`：官方码→可操作文案 + 审核 pending + markdown 降级判定），core i18n 只留平台无关兜底。
  - MESSAGE_AUDIT 回填是启发式（定位最早 pending 行）——出现 304023/304024 审核场景时校准。
- **存储权威 = `src/store/migrations.ts`**（只追加 version N，现到 **v13**；v8 起支持 JS 步骤 `run`，数据重演与 DDL 同事务；同步 `test/store.test.ts` 版本断言）。表清单：
  | 表 | 用途 |
  |---|---|
  | `messages`（+FTS trigram） | 群/私聊合一（scope=group\|chat）；text=本条纯文本（FTS 唯一检索源）、content=渲染 markdown、quote_json/records_count/attachments_json/raw_json（迁移重演权威源） |
  | `message_records` | 聊天记录（102 元素）拍平子消息（ord/depth） |
  | `users` | 身份权威：QQ 昵称 last-write-wins，展示名一律以此为准 |
  | `members` / `groups` | 群名册（消息流自建，无枚举 API）/ 群注册表与开关状态 |
  | `bots` | bot 唯一权威注册表（platform 列、credentials_json、agent_token、双开关、auth_level、allow_groups） |
  | `sessions` | 会话侧别注册表（kind=group\|chat） |
  | `sends` | 发送账本（幂等 + 审计 + 审核回填） |
  | `quota_daily` | 空转保留（QQ 额度记账已走插件 StatePort 计数器，表不删避免重建风险） |
  | `kv` | 已读水位（cursor:*，存 messages rowid）、settings:runtime、admin:token、连接器状态键 |
- **教训（勿重蹈）**：kv 已读水位存 messages 表 rowid——**任何重建 messages 表的迁移都必须同步重定基游标**（v8 漏了导致两个群 get_new 哑火，v9 修复）。生产库升级前先按「手工构造旧版状态→跑增量」演练（`scripts/v8-rehearsal.mts` / `v12-rehearsal.mts` / `v13-rehearsal.mts`）。
- 保留策略：消息**永不自动清理**（人工清理仅 WebUI 整群删除一条通道）。

## 配置与凭证架构（config.toml 唯一权威，勿回退）

- **配置唯一权威 = config.toml**（仓库根，gitignore；入库模板 `config.toml.example`）：顶层服务键 `host`/`port`/`data_dir`/`ui_dist_dir`/`log_content`/`log_level`/`log_format`（全部可省略=缺省，未知键拒绝）+ `[connectors.*]` 平台声明。**服务不读任何环境变量**；例外：`NO_COLOR`/`FORCE_COLOR` 是终端惯例；脚本调用参数类 env（`MCP_TOKEN`/`TELEGRAM_TOKEN`/`DATA_DB` 等）是每次调用的入参不是服务配置。
- **凭据绝不进 toml**（decl.ts 对 connectors.* 未知键硬拒）——bot 凭据唯一权威在 SQLite `bots.credentials_json`（形状由连接器 credentialSchema 权威）；`bots.platform` = 声明名外键，`appid` 列=平台账号 id。
- **双 token**：`/mcp` 只认各 bot 的 agent_token（48hex 明文落 bots 表，1 token=1 bot，轮换旧值立即失效）与 OAuth 2.1 签发的 access_token（kv `oauth:at:*`，2026-12-12 起，WebUI 设置页按 bot 配置客户端，签发物同落 kv）；`/ui/api` 只认 admin token（kv `admin:token:v1`，首启自动生成并仅打印一次）。
- **平台声明权威 = config.toml**（v13 起）：`[connectors.<platform>]`（package/range/source）驱动启动时 `loadModule(包名)` 动态加载；**存在即启用**（删节=下线）；已注册 bot 的平台缺失 = 启动期 **fail-fast 拒启**（`missingPlatformBots`）；`POST /register`/WebUI 注册的 verifyCredential 同源硬拒绝。插件来源纪律：`file:` 零摩擦；npmjs/github 显式安装 + lockfile 钉版 + 首次人工确认，**启动零隐式网络拉取**。
- 日志：pretty（loguru 风格人类可读，TTY 着色）缺省；`LOG_FORMAT=json` 留给 journald/Docker 采集；两格式同等剥离敏感键。

## WebUI / `ui` submodule（极易踩）

- `ui/` 是 submodule，gitlink 指向**本仓库（QSense）的 `webui` 分支**（`.gitmodules`：url=QSense.git，branch=webui）。本机工作区（2026-11-21 起）：**webui worktree 的实体检出就在 `ui/` 本地**（`ui/.git` 文件 → `.git/worktrees/qqbot-webui`）；仓库外层的 `../webui`（`QSense/webui`）只是指向 `main/ui` 的 NTFS junction，无实体内容，仅为外部路径兼容保留：**严禁运行 `git submodule update`**——会以记录的 SHA 覆盖 worktree，毁掉本地 WebUI 改动。
- git 仍按 submodule 指针处理：MCP 仓库 commit 时 `git add ui` 即推进指针，**不需要** submodule update --remote。
- WebUI 更新流程：直接在 `ui/`（worktree，webui 分支）提交 → `git push origin webui` → 回 MCP 仓库 `git add ui` 推进 gitlink，单独提交推 main（全程快进，不重写历史）。
- `cd ui && npm run build:only` 后服务直接托管新产物（无需重启）。`/ui` 503 "未构建" 先查 `ui/dist` 是否存在。
- 「添加机器人」弹窗（`AddBotModal`）的平台 / 字段 / 登录流全部来自 `GET /ui/api/connectors` 声明；多平台并存时顶部出平台选择器（`ConnectorRegistry.list()` 按 id 字典序，**别再写 `connectors[0]`**）。新增扫码平台只需在 `QR_STYLES` 加展示文案（纯展示层），逻辑零改动；扫码轮询只认 `pending / expired / created`，其它状态一律按失败处理。

## 分仓拓扑 / `packages/`

- `packages/connector-sdk`：三面契约（connector/hooks/tools+webui+llms + normalize）+ 闸门（validatePlugin/sdkRange，normalize 必备）+ ToolRouter + conformance harness（normalize-shape 形状断言，connector 仓 CI 须给 normalizeSample）+ **平台中立出站 AT 词表**（`src/at.ts`：`<qs-at id="…"/>` / `<qs-at-everyone/>` + `restoreNeutralAt`）。**宿主自有**，随宿主 bundle 打包，不出包不 external。`NormalizedMessage`/`InboundEffect` 类型族权威在此（`src/message.ts`）。`SDK_VERSION` 以「类型系统纪律」节为准（现 2.8.0）；`package.json` 的 `version` 仍是 2.5.0，对齐与否归 R3 发布决策。
- `packages/connector-testkit`：**纯测试依赖**（devDependency/workspace 链接），只承载 SDK 级测试支持（`createTestHost` 内存宿主 + 契约断言再导出），不承载 DB/Repo/Sender/fastify 宿主台架，也不含平台线格式 fixture。生产源码零 import；连接器 dist 零该包内容。宿主集成台架在 `test/helpers/`（`db.ts` 临时库/迁移/Repo + `fixtures.ts` 消息种子），两处不混用。
- `packages/connector-qq`（sdkRange ^2.6.0；**2026-11-25 起为 submodule**：gitlink → 本仓库 `connector/qq` 分支（根=包目录），`.gitmodules` url=QSense.git；clone 需 `git submodule update --init --recursive`）：
  - root deps 以 `file:packages/connector-qq` 声明（npm workspaces 符号链接进 node_modules）；esbuild external，独立 dist 由 build.mjs 第二构建产出（`exports.default → dist/index.js`，**`npm start` 前必须先 `npm run build`**）。
  - **默认导出 = 工厂** `(init?: {log}) => ConnectorPlugin`；命名导出（createQrBindTask/dailyCountOf/QrBindError/normalizeQqEnvelope/normalizeQqMessage 等）供宿主/测试按需引用——迁移 v8 raw_json 历史重演经 `normalizeQqMessage` 复用。
  - **B⁺ T4.3 起**：`/gateway` 与扫码 lite 走 NetKit schema 参数化（`fetchGatewayUrl(http,…)`/`createQrBindTask(http)`）；`QqOverrides` 只剩官方 SDK 边界缝（getAccessToken/clearTokenCache/reconnect/apiFor——SDK 内部自管网络，注明理由保留）；旧 getGatewayUrl/qrBind fetch 注入已删，测试改经插件 `opts.net`（FakeNetKit 脚本化 /gateway 应答与 lite 上游）。
  - QQ parser 在包内（`src/inbound/normalize.ts` + `src/inbound/expand.ts`；B⁺ T5 起事件线格式 schema 在 `src/protocol/wire.ts`——元素判别联合 0/3/101/102/103 + 容错字段/容错数组，防御 typeof 已退役）；额度记账走 StatePort 计数器 `qq:quota:{date}`（北京时间自然日）；包内文案自包含（`src/texts.ts`）。
  - 包内文件（R1.2 职责分组）：plugin.ts 声明面 / instance.ts 每 bot 网络实例 / **protocol/**（wire 线格式、intents、logmeta）/ **inbound/**（normalize、expand）/ **transport/**（net 线格式 wire→msg_type 0/2/7 + message_reference + file_info、token、url；uploadMedia 线——`fileTypeOf` 穷尽映射 image/voice/video/file → 官方 file_type 1/3/2/4，`sourceSizeOf` 镜像官方 `QQBot.computeSourceSize`，字节源 ≥ 5 MB 走 `ChunkedMediaApi.uploadChunked`（分派镜像官方 `QQBot.uploadMedia`：URL 一律直传），`wire.fileName` 透传；**出站 AT 转译 `translateOutboundAt`**——SDK 中立标记 `<qs-at>` → 官方 `<qqbot-at-user>`，官方词汇只在本包，官方格式直写兼容 + 标签检出强制 markdown）/ **login/**（qrbind 扫码绑定）/ quota.ts 令牌桶+日额度 / errors.ts 发送错误语义（含 850019 不支持的文件格式、40093002 当日文件容量上限——`UploadDailyLimitExceededError` 不带 bizCode 按错误名识别）/ texts.ts。caps.media：image/voice/file=true、video=false（send_file 真机验收 2026-12-07 后翻 true）。
  - 协议事实（线格式/官方限制）改动必须先核对本文「QQ 官方 API 关键事实」与包内 `test/net.test.ts` 规格（真机验证形态，勿改断言）。
- `packages/connector-telegram`（sdkRange ^2.6.0；**submodule → `connector/tg` 分支**，根=包目录；零运行时依赖）：getUpdates 长轮询 + StatePort 持久化 poll offset（断线补拉）+ 发送 1.2s 节流（媒体按类别分派：image→`sendPhoto`、voice→`sendVoice`、file→`sendDocument` 附件带文件名，2026-12-07）；出站 AT 中立标记 `restoreNeutralAt` 还原 `<@id>` 字面（TG 无 AT 渲染语义）；parser 在包内（`src/inbound/parser.ts`，API 客户端 `src/transport/api.ts`）；摄取时顺带富化图片缩略图 data: URL。**B⁺ T4.1 起传输机械走 SDK NetKit**（longPoll 驱动/throttle/materialize/魔数嗅探/时钟），wire 类型 zod 化（轮询路径只守结构不守词表；信封保真手解——错误文案锚点在 description）；测试驱动 = FakeNetKit（`opts.net` 控制面 + `ctx.net` 数据面），包内零 overrides；getMe 身份内聚在 plugin（create 时 fire-and-forget），instance 不感知身份。
- `packages/connector-weixin`（P4，实验性；**submodule → `connector/wx` 分支**，根=包目录；零运行时依赖，**不用 openclaw-weixin 包本体**——只作协议说明书自研）：iLink bot API——扫码配对（服务端后台状态机 + `login: qr-pair` 路由）+ getupdates 长轮询（StatePort 持久化 `poll:buf` 游标 / `ctx-tokens` 会话令牌 / `quote-cache` 引用缓存）+ sendmessage 发送（配文与媒体分两条、同 run_id；文件附件带 `file_name`——core 传入的文件名优先，`kind=file` 时图片/视频字节也按文件附件发出，2026-12-07）+ CDN AES-128-ECB 加密媒体；出站 AT 中立标记 `restoreNeutralAt` 还原 `<@id>` 字面（iLink 无 AT 渲染语义）；入站图片摄取期解密内联（中图 ≤2MB，否则缩略图）。caps：仅 chat / 无被动窗口 / 无额度 / 无撤回；文本上限 4000 码点。包内文件按 R1.2 分组：**protocol/**（types/wire/aes）/ **transport/**（api/cdn）/ **inbound/**（parser/enrich/quote）/ **login/**（qrlogin）+ plugin/instance/errors/texts。协议基准常量 `ILINK_CHANNEL_VERSION`=2.4.10（勿随包版本漂移）。独立 dist 由 build.mjs 第四构建产出；core 不静态 import 它（不在 esbuild external），经 config.toml 声明 loadModule 动态加载。协议速查、设计决策、风险声明与待真机验证清单在包内 `README.md`。
- `packages/connector-onebot`（**submodule → `connector/onebot` 分支**，根=包目录；运行时依赖仅 `ws`——dist 构建时 external 复用宿主同源副本，2026-12-02 进场）：**通用 OneBot v11 标准接口的正向 WS 客户端，平台无关**（SnowLuma / NapCat / LLOneBot / Lagrange 等任何合规实现均可接；硬约束 #1 豁免条款——QSense 只连用户自运营服务端，不内置/不分发/不启动任何协议端）。纯 WS（动作+事件同连接，echo 关联；v1 无 HTTP API 通道、无反向 WS）；连接循环 = 每次重连后 `get_login_info` 核对注册号（不符即 fatal，防串数据）+ 应用层心跳看门狗（interval×3，下限 60s）+ 指数退避重连；断线不补发（标准无补发 API，core msg_id 去重兜底）。caps：group+c2c / 媒体四类 / recall（delete_msg）/ 无被动窗口（发送走 proactive）/ 无额度 / 无 opt-in；**扩展工具 +1 `send_record`**（onebot bot=14：聊天记录/合并转发卡片，NapCat 风格 `send_group/private_forward_msg`——节点三形态 `{author,text}` / `{author,text,image}` / `{quote_msg_id}` 快照，core 编排统一门禁/幂等账本/quote 展开/图片经 uploadMedia 转句柄/拍平补记，`HostApi.sendRecord` 入口）。id 语义：平台原生 id 即真实 QQ 号/群号（硬约束 #6 豁免）。出站 AT：core 翻译产物是 **SDK 平台中立标记** `<qs-at id="…"/>`（硬约束 #4，2026-12-02 解耦——不再反解析 QQ 官方标签）由插件解析回 at 段（`<qs-at-everyone/>` → at all；`<@everyone>` core 不自动翻译）；媒体 base64:// 直传（句柄=内存物化字节，单次使用 TTL 15min，同 tg 模式）。包内分组：**protocol/wire**（事件/段/应答 schema + CQ 码解析）/ **transport/**（ws 客户端 + outbound 出站组装）/ **inbound/parser** + plugin/instance/texts。包内 README 有形态说明。**已真机验收（2026-12-02，snowluma 经 ssh -L 3100/3101）**：收发主链路（群/私聊、字段映射、缩写 id、水位）、心跳 interval=30000（看门狗 90s 校准路径）、send/send_media（图+文混排）/recall、群白名单门禁硬拒绝、get_media 出图像块（图片 content_type 扩展名推断修复）、search/browse/get_info、群 AT 出站真渲染（`<@id>` → core 中立标记 `<qs-at>` → at 段 → snowluma 真 AT，解耦后链路）、quote 引用段受理。**入站富化两连（2026-12-10/12，红绿灯完整）**：① 私聊昵称富化——C2C 事件 sender 无昵称（snowluma 实测仅 user_id），连接器自建群名册映射（群消息 card??nickname 流式积累）+ `get_stranger_info` 兜底（串行队列保 ingest 顺序，失败不阻塞上行）；WebUI 单聊标题同轮改 `peer_name`（users 表权威，不再取 last_author 防漂移成 bot 名）。② 合并转发拍平——含 forward 段的消息 ingest 前按段 id 调 `get_forward_msg`（参数 id/message_id 双名容错、应答 messages/message/nodes 三名容错、8s 超时）拉回节点回填段 `data.resolved`，parser 摊成 records（`[聊天记录·N条]` 占位 + 子消息媒体并宿主附件共用编号，同 QQ 拍平约定）；拉取失败静默降级回 `[合并转发]` 占位不丢消息；私聊/群聊统一走 `ingestMessage` 入口（昵称链 + 转发拉取并行就绪才上行，无需富化的消息同步零延迟——富化消息的 rowid 序 ≠ ts 序瞬时漂移已接受，水位按 rowid 不丢行）；rawJson 带 resolved 节点，回放走 normalize 重演结果一致。**剩余观察项**（随使用收集）：voice 段出站线上形态、`get_forward_msg`/`get_stranger_info` 的 snowluma 真机支持性（不支持则静默降级占位/无名字，功能无损）、snowluma 重启后的断线重连表现。
- **新增一个平台 connector 的完整清单（契约 v2 终态，core 零改动）**：建独立分支 `connector/<平台>`（根=包目录）→ submodule 挂 `packages/connector-<平台>`（url=QSense.git，branch=connector/<平台>）→ 默认导出工厂 + 声明面，**必须实现 normalize** → `config.toml` 加一节 `[connectors.<平台>]`（package 必填；npm/github 来源显式安装）→ harness 验收进场。P4 微信进场的实际账本：协议面 core 零改动成立；只为「多平台并存的产品面」做了三处**平台中立**泛化——`ui.ts` mapError 按鸭子类型识别连接器自带错误的状态（连接器对 SDK 只能类型导入，`instanceof ConnectorError` 跨包不成立，否则可操作文案会被通用 500 文案吞掉）、`POST /ui/api/bots` 按平台 credentialSchema 取凭据（缺省平台 qq）、`defs.ts` 工具输出不回显内联 data:URL 的 base64 载荷（库列不动）。
- 协同纪律（对齐 ui worktree 工作法）：连接器包改动在**其分支**提交（`packages/connector-qq` 等目录是 submodule，主仓只推进 gitlink：`git add packages/connector-qq` 单独提交）；sdkRange 兼容声明 + 加载时校验 + config.toml range 钉版是三方锁版机制；插件升级先过 harness 再进宿主。

## QQ 官方 API 关键事实（已核实，改动协议代码前先对这段）

- **身份**：只有 openid（bot 维度隔离，同一用户在不同 bot 视角 openid 不同）；无真实 QQ 号。
- **全量群消息**：事件 `GROUP_MESSAGE_CREATE`，intent `GROUP_AND_C2C_EVENT(1<<25)`（真机验证**无需申请**，加 `MESSAGE_AUDIT(1<<27)` 直接 READY）；前提=群主在管理端开「接收所有消息」，开关推送 `GROUP_MSG_RECEIVE/REJECT`；`GROUP_ADD_ROBOT` 入群事件存在；intents **无群成员进出事件**（名册只能从消息流自建）。
- **事件体要点**：`msg_elements` 递归——0=文本、3=ARK 卡片、101=并行消息、102=**聊天记录（递归）**、103=引用（**`content` 字段就是被引原文**，纯媒体被引时为空串——被引图片在元素自带 `attachments` 里，解析归 `quote.attachments`、不混入本条正文/附件，2026-11-24 修复；官方 `parallel_message` 会把被引图渲染成 `"[图片]"` 文本节点）；`message_scene.ext` 的 `msg_idx`=本条自己的引用锚（供他人引用），`ref_msg_idx`=引用目标；`mentions[].is_you` 是「@是否本bot」权威归属（@他人=false；官方未带 mentions=未知）；语音附件带 `voice_wav_url` + `asr_refer_text`（ASR 参考文本）；附件 URL 是限时签名链（rkey），长期可靠的是元数据与文本；测试造消息必须带 `author.member_openid`（群）/`user_openid`（单聊），否则 SDK 抛错丢事件。
- **发送**：`POST /v2/groups/{group_openid}/messages`（100 QPS）；`msg_type` 0=文本 / 2=Markdown（需模板权限，无权限自动降级，官方码 304036）/ 7=富媒体（media.file_info 来自 `POST /v2/groups/{openid}/files` uploadMedia，**file_info TTL 24h、同内容官方去重、可复用**）；可带 `message_reference` 引用（msg_type=7 需 sendRaw 手拼）。群消息不支持流式。
- **文件类型（富媒体 `file_type=4`；官方文档 2026-10 更新 + 仓库内官方 SDK 1.0.5 的 `MediaFileType.FILE` / `ChunkedMediaApi` 佐证，2026-12-07 核对并当日真机验证通过）**：`file_type` 1 图片 / 2 视频 / 3 语音 / 4 文件，文件支持任意格式，发送后展示文件卡片可下载（真机确认卡片、文件名、大小、配文渲染）；大小软限制 = 图片 20 MB / 视频 30 MB / 语音 20 MB / 文件 200 MB，硬限制均 200 MB，超过软限制降级为文件类型上传、超过硬限制报错；上传三方式 = URL（平台下载转存）/ 分片（`upload_prepare` → 分片 PUT 预签名 URL → `upload_part_finish` → 合并换 `file_info`）/ 二进制直传 `file_data`（≤ 5 MB），`file_name` 在分片与二进制上传时必填；官方 SDK `QQBot.uploadMedia` 的分派 = 源大小 ≥ 5 MB（`LARGE_FILE_THRESHOLD`）且非 URL 时走分片，URL 一律直传；单聊与群聊的上传接口不互通（同图片）；错误码 850019 不支持的文件格式、40093002 超过当日发送文件容量上限（`upload_prepare` 返回该码时 SDK 抛 `UploadDailyLimitExceededError`，该错误不带 `bizCode`）。**真机补充（2026-12-07，群聊）**：`msg_type=7` 带 `file_info` 被动通道可照常带 `msg_id`/`msg_seq`（官方受理，群 5min/5 次绑定多次确认）；主动通道（无 msg_id）同样受理；6 MB 分片全程约 6 s；306 KB 直传秒级；recall 可撤回文件消息。
- **被动消息**：带 `msg_id`——群 5 分钟/5 次，单聊（C2C）60 分钟/4 次；`msg_seq` 与 msg_id 联用防重（重复会去重失败）。
- **主动消息**：认证 60 qpm / 未认证 30 qpm；单关系 20/min；**每群每天 1000 条**；用户可关「允许主动发送」（关闭后一律失败）；304023/304024=异步受理进人工审核，结果经 MESSAGE_AUDIT 事件回填。互动召回 `is_wakeup=true`（30 天内分周期各 1 条）未采用。
- **撤回**：`DELETE /v2/groups/{openid}/messages/{message_id}`；机器人须为该群管理员（否则只能撤自己的）。
- **access token**：`POST https://api.bot.qq.com/app/getAppAccessToken`，body `{appId, clientSecret}` → `{access_token, expires_in≈7200s}`；重复获取幂等；业务错误经 body `code` 返回且 **HTTP 恒 200**（100016=appid+secret 不配对、11298=源 IP 不在白名单——**白名单只挡 gateway/API 不挡 getAppAccessToken**，凭据校验必须两级：token + fetchGatewayUrl，防假阳性）；SDK TokenManager 已内置缓存+单飞+提前刷新。
- **WS Gateway 生命周期**：`GET /gateway` → `wss://api.bot.qq.com/websocket/`（出站）；op10 Hello（heartbeat_interval）→ op2 Identify（`token: "QQBot {AccessToken}"` + intents）→ READY（session_id 持久化）→ op1/op11 心跳；断线指数退避 → op6 Resume（自动补发遗漏）→ RESUMED；op7=要求重连、op9=参数错（弃 session 重新 Identify）。**官方管理端改动后 WS 会话不自动获得新授权——需重启服务重新 IDENTIFY（RESUME 沿旧会话）**。
- **常用错误码**：304036 无 markdown 权限（降级纯文本）｜304023/304024 审核中｜40034004 富媒体转存失败（重试）｜40034005/304027 回复窗口过期（转主动）｜40034100 主动超频控｜40034010 不允许发 URL（需报备）｜40034101 非群成员（标记失效）｜40054005 消息被去重（msg_seq 未递增）｜40054002 被禁言｜40034006 内容违规｜11298 IP 白名单。
- webhook 回调通道官方存在（端口 80/443/8080/8443，ed25519 验签）——**本项目固定 WS，不采用**，仅备查。
- 常用官方文档：https://bot.q.qq.com/wiki/develop/api-v2/ ｜ 开放平台 https://q.qq.com

## 微信 iLink 协议关键事实（2026-11-24 解包核对 2.4.10 + 握手段实测；改动协议代码前先对这段）

- **协议来源**：npm 包 `@tencent-weixin/openclaw-weixin`（安装器 `@tencent-weixin/openclaw-weixin-cli` 的 `latest` 按 `COMPAT_MATRIX` 装入 **2.4.10**；包内自带 TS 源码，即最好的协议说明书）。beta `3.0.0-beta-1` 的 `src/api/types.ts`、端点、请求头与 2.4.10 **零差异**（只多了可选的实名/防刷票据字段与 `confirmed_but_need_verifycode` 状态）。无签名握手、无设备指纹绑定——纯 HTTPS + JSON + Bearer。
- **传输**：入口 `https://ilinkai.weixin.qq.com`（媒体 CDN `https://novac2c.cdn.weixin.qq.com/c2c`；账号实际入口以扫码确认应答的 `baseurl` 为准）。POST 头：`Content-Type: application/json`、`AuthorizationType: ilink_bot_token`、`Authorization: Bearer <bot_token>`、`X-WECHAT-UIN`（随机 uint32 的十进制再 base64）、`iLink-App-Id: bot`、`iLink-App-ClientVersion`（`0x00MMNNPP`，2.4.10 → 132106）；每个请求体带 `base_info{channel_version, bot_agent}`（`bot_agent` 仅观测用，不参与鉴权/路由）。
- **端点**：`ilink/bot/getupdates`（长轮询，体 `{get_updates_buf}`，应答 `msgs[]` + 新游标 + `longpolling_timeout_ms`）/ `sendmessage`（体 `{msg}`，回 `message_id`）/ `getuploadurl` / `msg/notifystart` / `msg/notifystop` / `get_bot_qrcode?bot_type=3`（POST，体 `{local_token_list}`，无需 token）/ `get_qrcode_status?qrcode=…`（GET 长轮询，无需 token）。
- **uint64**：`message_id` / `msg_id` / `svr_id` 线上是 JSON 数字——须先加引号再 `JSON.parse` 才无损（`parseWeixinJson` 只改写对象属性位置的数字）。
- **信封** `WeixinMessage`：`message_id`、`from_user_id`、`message_type`（1 用户 / 2 机器人）、`item_list[]`（type：1 文本 / 2 图片 / 3 语音 / 4 文件 / 5 视频 / 11·12 工具调用进度）、`context_token`（**出站必须原样回带**，敏感——入库前打码）、`create_time_ms`。引用挂在文本 item 的 `ref_msg`（新版客户端只给 `svr_id`，不给正文）。
- **出站**：`message_type=2`、`message_state=2`、`from_user_id=""`、`client_id` 客户端生成、`item_list` **恒单项**（配文与媒体分两条，同 `run_id`）。媒体 `aes_key` 线上编码 = **base64(hex 文本)**，不是 base64(原始字节)。
- **媒体**：CDN + AES-128-ECB/PKCS7。上传 = `getuploadurl`（明文大小/MD5/密文大小/随机 key 的 hex）→ 密文 POST `upload_full_url` → 回执头 `x-encrypted-param` 即下载参数（4xx 不重试，5xx 至多 3 次）。下载 = `full_url` 或 `{cdn}/download?encrypted_query_param=…`；入站 `aes_key` 有 base64(16 字节) 与 base64(hex 文本) 两种编码。
- **错误**：业务错误走应答体 `ret` / `errcode`（HTTP 可能仍 200）；`errcode -14` = bot token 失效。
- **扫码状态**：wait / scaned / confirmed / expired / scaned_but_redirect（IDC 就近，切 `https://{redirect_host}`）/ need_verifycode / verify_code_blocked / binded_redirect（已绑定本端，不下发新凭据）。
- **已实测**：`get_bot_qrcode` → 200，`qrcode` 为 32 字符令牌，二维码内容形如 `https://liteapp.weixin.qq.com/q/…?bot_type=3`；`get_qrcode_status` 在未扫码时被服务端长轮询挂起。**收发段未实测**（待真人扫码，清单见包内 README）。
- **未核实区（不猜线上形状）**：出站引用、语音条发送（音频按文件附件降级）、群聊（信封有 `group_id`，但参照实现只做单聊）。

## 技术栈与风格

- TypeScript + Node.js ≥ 20，ESM。esbuild external **七件套**：`better-sqlite3`/`fastify`/`@tencent-connect/qqbot-nodejs`/`ws`/`@qsense/connector-qq`/`@qsense/connector-telegram`/`@qsense/connector-onebot`（CJS 依赖链打进 ESM bundle 会 "Dynamic require of node:*" 崩溃；better-sqlite3 是原生 .node；connector 包独立出 dist，运行时经 node_modules 解析；onebot 的 ws 在其 dist 内再 external 一层，复用宿主同源副本）。`@qsense/connector-sdk` 随 bundle 打包不 external；`smol-toml` 纯 JS 随 bundle 打包。`@qsense/connector-weixin` 不在 external（core 不静态 import 它，经 config.toml 声明动态加载），独立 dist 由 build.mjs 第四构建产出。
- **zod v4 = 运行时校验与类型的单一事实源**（root 依赖）：wire 形状 / 环境边界 / 工具入参 / StatePort 值全部用 schema 声明，类型用 `z.infer` 取；JSON 文本跨界唯一入口是 `parseJsonWith(schema, text)`（`packages/connector-sdk/src/json.ts`）。打包结论（T3-D2）：SDK 随宿主 bundle；三个连接器各自独立 dist（esbuild bundle，zod 内联进包），宿主**不**静态打包它们。
- s 序号/心跳/RESUME/关闭码语义由官方 SDK `@tencent-connect/qqbot-nodejs` 协议层权威实现；本项目层负责消息级 id 去重、token 生命周期、会话持久化、状态告警。
- better-sqlite3 语句类型必须显式 `Database.Statement<[...参数元组]>`；热路径语句构造器缓存（构造器 prepare，禁 inline 反复 prepare）。
- tsconfig 开着 `noUnusedLocals`/`noUnusedParameters`——死导入/死参数编译期即报。
- `packages/connector-telegram` 与 `connector-weixin` 的 `src`/`test` 已并入根 tsconfig `include`（`packages/*/src|test`），每个包另有独立 `tsconfig.json`（`extends` 根配置）供包内 `npm run typecheck`。运行时包名解析到 **dist**——改了连接器源码必须先 `npm run build` 再跑宿主测试，否则测的是旧产物；包内测试改用相对 `../src/index` 直接测源码。
- 存储更好-sqlite3（同步API，单进程）；FTS5 用 trigram（中文检索），<3 字符查询降级 LIKE。
- 代码风格：全局引擎单例、显式 validate 函数、中文 i18n 文案表（`src/i18n.ts`）、错误消息可操作。所有文件 UTF-8；注释与文档用中文；例外：MCP 模型可见的工具面文案一律英文（硬约束 #7）。

## 类型系统纪律（B⁺ T6，2026-11-25 终态；设计权威 = `types.md`）

- **三条零容忍（审计目标恒 0）**：禁 `unknown` 字面（含 `z.unknown()` / `[key: string]: unknown` / `as unknown`）、禁万能字典（`JsonValue` / `Record<string, unknown|any|never>`）、禁 `object` 万能代指。验收：`node scripts/type-audit.mts`（any/unknown/万能字典/object/as 五类计数）。
- **控制反转**（解决「异构声明 × 统一分发点」）：泛型在 SDK 工厂闭包内绑定，统一接口面非泛型，core 只喂 JSON 文本——`webuiRoute`/`webuiJsonRoute<A>`（`handle(PluginWebuiInput)`）、`pluginTool<A>`（`call(rawArgs)`）；基座工具 `defineTool<A>`（defs.ts）同型。
- **字符串化边界**（core 不该懂的结构跨界的唯一形式）：`StatePort` 值=`JSON 文本`、`NormalizedMessage.rawJson`、webui `rawBody`、工具 `rawArgs`——消费方 `parseJsonWith(schema)` 或 zod `safeParse` 收口；历史 kv 零迁移兼容。
- **平台载荷类型隔离在插件**：core 只见最小契约（`RawEnvelope{platform}` / SDK message 类型）；平台 wire 形状（QQ/TG/WX）永不进 core 签名。库输出的弱类型（`JSON.parse` any / SDK 的 `[x:string]: unknown`）在调用点立即过 schema 或在 proxy 点只做 `JSON.stringify`。
- **库类型不抄进我们的签名**：用 `Parameters<>` / `z.infer` / `z.input<>` 提取（例：qq/protocol/logmeta.ts 提取官方 logger meta、mcp.ts `Parameters<handleRequest>[2]`、`Parameters<typeof fetch>[0]`）。
- **错误边界**：显式参数收 `Error`，catch 点 `e instanceof Error ? e : new Error(String(e))` 窄化后传入；鸭子类型（跨包 ConnectorError）用 `in` 运行时窄化取 status，不写 `as`。
- 语言级例外（不写违禁字面，不算标注）：catch 变量、`assert.rejects` 回调参数、`JSON.parse`/动态 `import()` 返回 any——立即 schema 化或 typeof 现场窄化。
- `SDK_VERSION` = **2.8.0**（2.8.0 = additive：基座保留名 12 → 13，新增 `send_file`——线格式面零新增，`UploadMediaWire.fileName` / `MediaWire.fileName` / `caps.media.file` 早已具备，本轮才有宿主填写；2.7.0 = additive：聊天记录发送契约——`ConnectorNet.sendRecord` 可选原语 + `HostApi.sendRecord` 编排入口 + `caps.sendRecord` 位 + `RecordNode/RecordWire` 类型族；2.6.0 = 平台中立出站 AT 词表；2.5.0 = 可选 `llms`）；onebot sdkRange `^2.7.0`（用 AT 词表 + sendRecord 契约），qq/tg/wx `^2.6.0`。

## 测试与验收

- 每个功能必须有可重复的自动化验证（mock ws网关单测、resume补发、MCP/发送器/UI API 集成测试），不依赖真实QQ消息。真实联调只在用户可控的测试群（可开全量消息权限）。
- **测试归属（R2.1）**：只依赖「插件自身 + SDK」的测试进连接器包 `test/`（`npm test` 包内可独立跑）；依赖宿主 `src/`（DB/ingest/sender/server/runtime）的集成测试留主仓 `test/`；混合测试按此边界拆分。根 `npm test` 用 glob 聚合 `test/**` + `packages/*/test/**`。
- **共享台架（R2.2）**：连接器侧用 `@qsense/connector-testkit`（内存宿主/契约断言，devDependency，生产源码零 import）；宿主侧用 `test/helpers/db.ts`（`makeTestDb`）、`test/helpers/fixtures.ts`（`saveTestMessage`）、`test/helpers/host.ts`（`startHost`/`withHost` 统一 HTTP 台架：临时库+注册表+种子+buildServer+listen+close 一站式，差异走 opts.bots/seed/verify/wait/deps；MCP 客户端 `connectMcpClient`/`closeMcpClient`——六个 HTTP-server 台架 mcp/wait/ui-api×2/register/tts/qrbind 全部经它装配，新集成测试禁止再手搓 buildServer/listen/close 样板）。行为权威层唯一：Sender 路由/门禁在 `sender.test.ts`，平台测试只断言平台差异与 caps 声明值。
- **连接器测试驱动统一 = FakeNetKit**（`packages/connector-sdk/src/net-fake.ts`）：插件级 `opts.net` 管控制面、实例级 `ctx.net` 管数据面，脚本化 HTTP 应答 / longPoll 条目 / 时钟；包内零 overrides（QQ 官方 SDK 的 4 个边界缝除外，见分仓拓扑）。改 tg/wx/qq 源码后先 `npm run build` 再测（包名导入解析到 dist）。
- **conformance harness**（`packages/connector-sdk/src/harness.ts`）检查项 = 声明面形状（id/sdkRange/caps/tools/webui）+ 必备 `normalize` + 提供的 `normalizeSample` 产出须过 `UnifiedMessageSchema`（契约 v2 起）；新增平台必须过 harness 才进场。
- **加/删 MCP 工具必须同步**：`test/mcp.test.ts` 的 listTools 名单断言（已多次因工具数断言过期翻车）+ README 工具面清单。
- MCP 测试的 `client.close()` 必须放 finally（否则 `app.close()` 挂死，表现为测试文件级无输出挂死）；测试清理 rmSync 用 try/catch best-effort（EPERM 会顶掉真正的断言错误）。
- **后台循环必须由用例收尾**：连接器测试里的长轮询实例（`inst.stop()`）与扫码状态机（推进到终态）若遗留，会不断重新武装定时器——用例全部跑完但进程不退出，表现为整轮 `npm test` 挂死且管道无输出（2026-11-24 微信扫码测试踩过）。排查法：逐文件加硬超时 `timeout 45 node --import tsx --test --test-isolation=none test/x.test.ts`（exit=124 即挂起）。连接器的纯超时定时器一律 `unref()`，不独自撑住事件循环。
- 常用命令：

```bash
npm run build      # tsc --noEmit + esbuild 四构建（改代码后先跑这个）
npm test           # 373 用例全量（主仓 + 四个连接器包 test/ 聚合）
npm test --workspace packages/connector-weixin   # 单包独立测试（qq/tg/wx 同）
node scripts/type-audit.mts   # 类型审计：any/unknown/万能字典/object/as 五类计数（前三类目标恒 0）
npm start          # 起服务（读 config.toml，自动连官方 WS 网关；默认 127.0.0.1:8787）
npm run dev        # build + node --watch
# 停服：netstat -ano | grep ':8787' | grep LISTENING → taskkill //PID <pid> //F
# 单工具调试（token 传某 bot 的 agent_token，admin token 过不了 /mcp）：
#   MCP_TOKEN=<agent_token> CALL_TOOL=list_all CALL_ARGS='{}' npx tsx scripts/mcp-call.mts
# clone 后（含 ui 与三个连接器）：git submodule update --init --recursive && npm install
```

## 踩坑清单（极易复发，改代码前先读）

1. esbuild external 六件套（CJS 链进 ESM bundle 崩；better-sqlite3 是原生 .node）。
2. `browseBefore/browseLatest` 降序（新→旧）；`qq_context` 升序。
3. FTS5 trigram：unicode61 不分词中文；<3 字符查询降级 LIKE。
4. 迁移只追加 version N + store.test 版本断言同步；**重建 messages 表必须重定基已读水位游标**（v9 教训）。
5. 测试造消息必须带 `author.member_openid`（群）/`user_openid`（单聊）；GROUP_MESSAGE_CREATE 走 onMessage，其余走 onRawEvent。
6. 群注册表证据规则：全量消息→ensureGroup(1)；AT消息→不改开关；ADD_ROBOT→0；RECEIVE/REJECT→1/0；DEL_ROBOT→删行。
7. OpenCode 不读 `{env:...}` MCP header 模板（实测）——Bearer 直接内联进 workspace opencode.jsonc。
8. 工具数断言：M3-2 listTools 名单——加/删工具必须同步（已多次踩）。
9. Fastify DELETE 带 `Content-Type: application/json` 但无 body → FST_ERR_CTP_EMPTY_JSON_BODY 400，请求不进 handler。DELETE 不要带 json 头。
10. 测试里 PORT 不能传 "0"（配置校验 1-65535）；测试 listen 用 `app.listen({port: 0})`。
11. 手写 curl 调 StreamableHTTP：必须 `Accept: application/json, text/event-stream`（缺→406）；initialize 后须发 `notifications/initialized` 再 tools/list。
12. `npx tsx -e` 多行脚本在本机 bash 静默无输出——临时验证逻辑一律落 `scripts/*.mts` 文件跑。
13. `assert.equal`（strict）对 better-sqlite3 `.get()` 返回对象是**引用相等**比较必炸——取字段比；list 顺序断言遇同毫秒时间戳竞态不稳定——集合式断言（`.sort()` 双侧）。
14. pretty 日志着色必须整段条件化（非 TTY 零 ESC，输出文件 `grep -c $'\x1b'` 验零）；验色只 import logger 模块，勿 require dist/index.js（顶层即起服务抢端口）。
15. **活体验证严禁对生产库 PUT 假配置**（曾覆盖用户真实 TTS 配置且 api_key 无法找回）——对真实库验证写端点：要么只读、要么用后恢复、要么 sqlite 直删自造键。
16. `git mv` 对未跟踪文件报 not under version control——新文件用 mv、跟踪文件用 git mv。
17. 管道/head 会吞 `process.exit(1)` 退出码——验证拒启要看文案与是否起服，别信管道退出码。
18. edit 工具大段替换后必须 diff/read 复查——曾把仍有效的相邻约束一并误删。
19. 测试遗留后台循环（长轮询实例 / 扫码状态机）→ 进程不退出、整轮测试挂死无输出——用例必须 stop 或推进到终态；纯超时定时器 `unref()`。
20. 连接器对 SDK 只能类型导入：可操作错误用包内带 `status` 的 Error 类，宿主 `mapError` 按鸭子类型透传；抛普通 Error 会被通用「内部错误」500 文案吞掉。
21. `ConnectorRegistry.list()` 按 id 字典序（qq < telegram < weixin）——WebUI 不能拿 `connectors[0]` / 首个 qr-pair 平台当「唯一平台」，必须显式平台选择器。
22. 工具输出不回显内联 data:URL 的 base64 载荷（微信内联中图单张可达 MB 级，一次 browse 就能撑爆上下文）——新增任何输出附件的位置都走 `defs.ts` 的 `compactAttachments`。
23. 包名导入测的是 dist：改 `connector-telegram` / `connector-weixin` 源码后先 `npm run build`，否则测的是旧产物（tsc 过不代表 dist 新）。
24. Node 把请求头名归一为小写：`iLink-App-ClientVersion` 在 `req.headers` 里是 `ilink-app-clientversion`——断言头名别照抄驼峰。
25. **类类型的测试假件**：`ConnectorRuntime` 是带私有成员的 class（名义型），对象字面量赋值必失败、`as` 也因不可比对报错——**别写 `as unknown as ConnectorRuntime`**；用 `ConnectorSupervisor` 最小消费面接口（runtime.ts）注解假件（真 class 结构满足、假件同形注入）。SQLite 行读取用 `prepare<[], Row 类型>` 泛型，不写 `as unknown as Row[]`。
26. **库类型不手抄**：官方 SDK / fetch / stdout 的形参/返回若带 `unknown` 扩展面，用 `Parameters<>` / `z.infer` / `z.input<>` 提取（qq/logmeta.ts、mcp.ts `Parameters<handleRequest>[2]` 先例）；zod `safeParse` 的输入本就是 unknown 面，直接把库值喂进去是合法的 schema 化路径。
27. **审计脚本口径**：引号/反引号内整段字符串剥离（日志文案里的英文 "unknown" 不算标注）；catch 变量无字面不算；计数是纪律指标不是语义证明——最终验收靠 tsc + zod 运行时 schema + 契约测试（types.md §四.3）。
28. **连接器/UI 是 submodule（2026-11-25 起）**：`packages/connector-qq|telegram|weixin` 与 `ui/` 都是 gitlink → 各自分支（`connector/qq|tg|wx`、`webui`）。包改动在**子模块目录内提交并推对应分支**，主仓只 `git add packages/connector-xx` 推进指针（严禁把包源码再提交进 main）；**严禁 `git submodule update`** 覆盖本地 worktree（同 ui 纪律，会毁掉本地未推改动）；clone 后必须 `git submodule update --init --recursive` 才能构建。
29. **事件次序与重放纪律（至少一次）**：WS RESUME 补发、游标清空重拉、长轮询重投都会重复投递——去重只能靠 `(bot,scope,scopeId,msgId)`，且必须「入库成功才标记」（检查即标记曾造成整批静默丢失）；长轮询驱动「整批摄取完才推进游标」（onItem 抛错 → 游标不动）。回放/重演（`scripts/replay-normalize.mts`、迁移 v8）必须复用插件 `normalize`，不得在脚本里另写解析；会改写状态的效应（开关/审核）按事件到达序单条落地，禁止批量重排。
30. **Windows bash 下 curl 内联中文必坏编码（2026-12-02 OneBot 注册踩过）**：控制台代码页 CP936 介入，JSON 体里的非 ASCII 字节被转码损坏且不可逆（「酱」→ 两个 U+FFFD 入库）——含非 ASCII 的 body 一律**落 UTF-8 文件后 `--data-binary @file`** 发送；已损坏的数据走 `PATCH /ui/api/bots/:appid` 改名修复，验证用 sqlite `hex(name)`（正确 UTF-8 字节而非乱码字形）。
31. **Code Mode 内联目录只显示描述首行（2026-12-06 工具描述重写踩过）**：OpenCode `packages/core/src/codemode/catalog.ts` 的 `unpinnedSuffix` 取 `description.split("\n", 1)[0]`（上限 2000 字符）——MCP 工具都是非置顶工具，描述第一处换行之后的内容对模型不可见，且截断无声。曾把描述写成「一段一行」，结果读位置会前移、status 词表、AT 规则这些关键段落全部消失。故描述是「首行自足 + 正文详述」的两层结构（硬约束 #7），回归用例 `test/helpers/tooltext.ts`。同理：Code Mode 会把工具结果里的 JSON 文本解析后重新序列化，入参描述渲染成签名里的 JSDoc——服务端的缩进/折行对它无感，不要对着它的呈现去调线路格式。另：type-audit 按行剥离字符串，跨行模板字面量的正文行会被当代码扫描（描述里的英文 `unknown` 被误计为标注，审计从 0 跳到 1）——模型可见文案一律逐行字面量数组 join。另：edit 工具的 oldString 若带上相邻注释的开头，替换后会把余下注释行接坏（`}` 直接黏上 `（…）：`）——大段替换后必须 read/diff 复查。
32. **NTQQ 对图片真实性有校验（2026-12-09 自发媒体回读验证误报踩过）**：OneBot（snowluma/NTQQ）发手工伪造 JPEG 头的图片或 8x8 微型 PNG，返回 `highway upload error_code=921 (cmdId=1004)`，与服务器上传通道故障同形——曾误判「发图链路被破坏」，绕过网关裸发 snowluma 复现同错后进一步用真实图片（generate_image 产物）验证即成功，证明链路无损。教训：① 图片类测试一律用真实图片字节（截图/相册/generate_image 产物），不手拼格式头；② `highway 921` 不必然是服务器故障，先换真实素材复测再下结论；③ QQ 官方侧同素材报 850019（不支持该文件格式），两平台症状不同但根因相同。

## 路线图 / 待办

- **P4 微信 connector（已落地并真机验收；实验性）**：
  - **Spike 结论：可行（无需降级握手）**——2026-11-24 解包 `@tencent-weixin/openclaw-weixin` 2.4.10 核对：纯 HTTPS + JSON + Bearer，无签名/设备指纹绑定；握手段已对微信官方服务端实测通过。详见「微信 iLink 协议关键事实」。
  - 形态：`packages/connector-weixin` 纯网络包——按契约 v2 进场（声明 + normalize + harness 验收通过），`config.toml` 一节 `[connectors.weixin]` 声明即启用；core 侧只有三处平台中立的产品面泛化（见「分仓拓扑」）。独立分支 `connector/wx`（孤儿分支，根=包目录；2026-11-25 起为 `packages/connector-weixin` submodule 源，同 `connector/qq`、`connector/tg`）。
  - 红线：**不得使用 openclaw-weixin 包本体、不得桥接 OneBot 微信实现**（全是注入式，违反硬约束 #1）——只作协议说明书逆向自研。
  - 风险：iLink 协议非公开文档化（协议漂移）、腾讯条款保留控制权（条款灰度）——协议基准版本钉死（`ILINK_CHANNEL_VERSION`）、未知扫码状态宽容、发送软频控默认开启、包内 README 风险声明。
  - 平台语义：仅 chat、无被动窗口、无额度、无 recall、无 opt-in（`proactiveOptIn: false`——iLink 无 opt 事件概念，「能对话即能发」；chat-opt 等价映射由插件入站落地，core gate 按 caps 跳过 QQ 式校验）；文本上限 4000 码点。注意基座工具面 13 个里只有 `send_file` 按 caps 过滤（2026-12-07）——`recall` 仍在名单里，微信 bot 调用得到可操作错误（caps 只让 core 不要求该原语，并不会把工具摘掉）。
  - **待办（按优先级）**：① ~~真人扫码后的收发段验收~~ **已完成（2026-11-24）**：收发主链路 + 媒体双链路 + 发送路由修复全通，清单见包内 README「待真机验证」；剩余观察项（语音消息 / need_verifycode / token 失效信号）随运行收集。② 配对码二次校验（`need_verifycode`）的输入通道（WebUI 目前以可操作错误终止）；③ 凭据热更新（token 失效 / `binded_redirect` 后免移除重绑）；④ 语音条发送的线上形状核实（当前按文件附件降级）；⑤ 微信版告知义务模板。
- **P5 收尾遗留**：sender core 残留 QQ 专属文案清理；WebUI 设置页按平台 caps 渲染收尾（quota/认证等级=QQ 专属面板；「添加机器人」的平台选择 / 多平台表单 / 多平台扫码已于 2026-11-24 完成）；npmjs/github 插件来源安装流程文档（decl.ts 校验已在，装包步骤待写）。
- **勿回退的既定决策**：契约 v2（normalize 必备 + ingest 表驱动 + parser 在插件仓）；config.toml 唯一配置权威（env 退役）；上行唯一出口 host.ingest；基座工具名单恒定（13；仅 `send_file` 按 `caps.media.file` 列出）+ 注册/删除不进工具面；凭据只落 SQLite；迁移只追加 version N。

## 工作法（用户指令）

- 文件编辑一律用 read+edit 工具，**禁 shell heredoc 改文件**。
- 长标识符/接口名以 `tsc --noEmit` 和测试为事实校验，不凭记忆。
- markdown/llms 正文一段/条一行，禁手动折行（AI grep 整行匹配；人类阅读器软换行）。

## 禁止事项

- 不得把 AppSecret / agent_token / admin token / 任何密钥提交进 git（`.env` 已删除、`config.toml` gitignore；凭据唯一权威在 SQLite）。
- 不得在日志中记录消息正文（config.toml `log_content=false` 默认关，生产禁止开启）。
- 不得实现官方API之外的任何数据获取通道。
- 不得跳过事件完整性与顺序校验（id去重、s序号）"先把流程跑通"。
