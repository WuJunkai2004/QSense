# @qsense/connector-onebot

QSense OneBot v11 连接器：**通用 OneBot v11 标准接口**的正向 WebSocket 客户端，平台无关——任何合规 OneBot v11 实现（SnowLuma / NapCat / LLOneBot / Lagrange 等）均可接入。QSense 只作标准客户端连接**用户自运营**的 OneBot 服务端，不内置、不分发、不启动任何协议端（纪律边界见主仓 AGENTS.md 硬约束 #1 豁免条款）。

## 形态

- **纯 WS**（v1）：动作调用与事件接收走同一条正向 WebSocket，echo 关联应答；HTTP API 通道后续真需要时再 additive。
- **凭证**：`appid`（机器人号）+ `ws_url`（正向 WS 地址）+ `ws_token`（access_token，可选）。`verifyCredential` 连 WS 拉 `get_login_info` 核对机器人号，不符即断开报错。
- **caps**：group + c2c、媒体四类全声明（真机校准）、`recall`（delete_msg）、无被动窗口（发送一律走 `net.proactive`，同 Telegram 形态）、无额度、无 opt-in；平台扩展工具无（onebot bot = 基座 12 工具）。
- **id 语义**：OneBot 协议原生 id 即真实 QQ 号/群号（协议本质），按 openid 语义存储，不额外遮蔽。

## 测试

- 本地 ws server 造假 OneBot 端（握手验 token / 动作按 echo 回应答 / 事件泵脚本化）驱动实例测试；conformance harness 带 normalizeSample 进场。
