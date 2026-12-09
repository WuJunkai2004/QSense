// /llms.txt 文档面（llmstxt.org v2.1 形态）与契约细节页装配。
// llms.txt = **快速索引**（对齐官方示例 llmstxt.org/llms.txt、docs.bigmodel.cn/llms.txt）：
// H1 标题 → 摘要引用块 → 可选 `Base URL:` 行 → 至多一小段导读 → H2 分节 =
// file list（`- [名称](url): 备注`）。规范哲学是「索引小到能整体进上下文，
// 细节在链接背后」——本页只放链接不放正文，完整调用契约在细节页
// buildMcpDoc / buildWaitDoc / buildRegisterDoc；平台页条目由连接器插件经 SDK
// 声明面 `llms` 字段注册（方案 B，见 todo.md R2.5），宿主从 ConnectorRegistry
// 聚合（每插件一条索引行，正文在 /llms/platforms/{id}.md）。Base URL 按请求
// Host 现算：agent 用什么地址访问就回什么地址，规范定义该行用于解析相对链接。
// 受众是 AI 智能体与写胶水脚本的人类：拿到地址即可自举，无需外部文档。
// AI 友好约定：根路径 GET / 固定 404 指向本文件（其余未知路径保持 Fastify
// 缺省文案）——见 http.ts。内容语言为英文（面向机器消费者；代码注释仍为中文）。
// 排版纪律：markdown/llms 正文一律一段/条一行，禁手动折行——AI 工具按整行
// grep，折行会让跨行短语永远搜不到；人类阅读器自带软换行。

import type { ConnectorPlugin } from "@qsense/connector-sdk";

/** /llms.txt H2 file list 的一条索引条目（由 ConnectorRegistry 聚合产出） */
export interface LlmsPlatformEntry {
  id: string;
  title: string;
  /** 冒号后备注；空串 = 省略冒号 */
  description: string;
}

export function buildLlmsDoc(
  baseUrl: string,
  platforms: LlmsPlatformEntry[] = [],
): string {
  // H2 分节（file list）只在有插件注册条目时渲染——协议允许零个 H2。
  // 链接用相对路径（相对 Base URL 解析），网关经反代换址时索引照常可用。
  const platformSection =
    platforms.length === 0
      ? ""
      : `\n## Platform notes\n\nPlatform-specific contract extensions, contributed by connector plugins. Relative links below resolve against the Base URL above.\n\n${platforms
          .map(
            (p) =>
              `- [${p.title}](llms/platforms/${p.id}.md)${
                p.description === "" ? "" : `: ${p.description}`
              }`,
          )
          .join("\n")}\n`;
  return `# QSense Gateway

> Multi-platform chatbot gateway: official QQ / Telegram / WeChat (iLink) bot accounts in one process, exposed to AI agents as an MCP (Model Context Protocol) server over Streamable HTTP — plus a long-poll event wake-up endpoint (\`POST /wait\`) and a machine registration channel (\`POST /register\`). The official-platform connectors (QQ / Telegram / WeChat) use official APIs only; the OneBot v11 platform is a generic standard-protocol client that connects to a user-operated OneBot server — the gateway itself never bundles, launches, or injects any protocol client.

Base URL: ${baseUrl}

Quick index only: the full calling contract lives in the pages linked below, each served by the gateway itself so that any host (an AI agent runtime, a glue script, a scheduler) can self-bootstrap from the address alone, with no external documentation. On the HTTP surface, errors are JSON of the shape \`{"error": "<cause>"}\` naming the offending field. Examples assume the default address \`127.0.0.1:8787\` (override via \`host\`/\`port\` in \`config.toml\`). Unlisted surfaces: \`GET /healthz\` (liveness, no auth) and \`/ui\` (admin web UI, admin token).

## API reference

- [MCP tool surface](llms/mcp.md): endpoints and the two-token auth model; the 13 base tools (\`list_all\` / \`get_new\` / \`send\` / …; \`send_file\` is listed only where the platform connector declares file sending) plus per-platform extension tools; conversation-id prefix abbreviations.
- [POST /wait — long-poll event wake-up](llms/wait.md): architecture contract, filter predicates, response shape, errors, keep-alive, curl recipes, host integration patterns.
- [POST /register — machine registration](llms/register.md): headless bot registration, per-platform credential shapes, one-time agent_token, curl.
${platformSection}`;
}

/** 契约细节页：端点总览 + 双 token 鉴权 + MCP 工具面（/llms.txt 索引指向这里） */
export function buildMcpDoc(): string {
  return `# MCP tool surface

## Endpoints

- \`POST /mcp\` — MCP tool surface (Streamable HTTP, JSON-RPC 2.0): \`list_all\` / \`get_new\` / \`send\` / … Auth: Bearer **agent_token** (one per bot).
- \`POST /wait\` — long-poll wake-up: returns as soon as new messages match your filter (see [POST /wait](wait.md)). Auth: Bearer **agent_token** (same token as \`/mcp\`).
- \`POST /register\` — register a new bot without the web UI; returns a one-time agent_token (see [POST /register](register.md)). Auth: Bearer **admin token**.
- \`GET /llms.txt\` — quick index and entry point of this contract. No auth.
- \`GET /healthz\` — liveness probe. No auth.
- \`/ui\` — admin web UI (browser). Auth: admin token.

## Authentication: two tokens, strict separation

- **agent_token** — works on \`/mcp\` and \`/wait\` only. One token = one bot.
- **admin token** — works on \`/ui/api\` and \`/register\` only.
- Token source: returned **once** in the registration response (\`POST /register\` or the WebUI "add bot" flow). If lost, rotate it on the WebUI settings page; the old value is invalidated immediately.
- When a bot's "MCP access" toggle is off, every \`/mcp\` and \`/wait\` request with that bot's token is rejected with **403**.

## Tools

Every bot exposes the same 13 base tools via \`tools/list\` (\`send_file\` only where the platform connector declares file sending). Each tool carries its own detailed guidance in its description — that description is the authority; this is only the map:

- **Read**: \`list_all\` (all conversations with unread counts, newest first), \`list_new\` (conversations with unread > 0), \`get_info\` (group roster / peer profile), \`get_new\` (incremental fetch; **pull marks read** — the server advances a per-conversation watermark, so repeated calls never re-fetch), \`browse\` (timeline, optionally anchored around a message), \`search\` (full-text search, Chinese-friendly), \`get_records\` (expand a merged-forward chat record into its sub-messages), \`get_media\` (fetch an image attachment as an MCP image block for multimodal models; media this bot sent is stored with source-sufficient attachments — \`asset:\` URLs are read back from the server asset store, and undeclared image types are detected from file bytes).
- **Write** (disabled by default; dual gate = master switch + per-bot group whitelist, both managed in the WebUI; unauthorized calls are hard-rejected): \`send\`, \`send_media\` (an image, or audio as a voice message), \`send_file\` (a file of any type as an attachment that keeps its file name), \`request_upload\` (negotiates a one-time upload ticket so file bytes of any type are uploaded directly to the server and never enter the model context), \`recall\`.
- **Platform extensions** are declared by connector plugins: QQ adds \`quota\` (QQ bots = 13 tools; QQ does not list \`send_file\` yet), OneBot adds \`send_record\` (OneBot bots = 14); Telegram / WeChat bots = 13 including \`send_file\`. Calling an extension that does not belong to your bot's platform returns an actionable error naming the owning platform. Per-platform pages live under \`llms/platforms/{id}.md\` (indexed in \`/llms.txt\` → Platform notes).
- Conversation ids: tool outputs use **unique even-length prefix abbreviations** of user/group ids (unique across all ids known to this bot); tool inputs accept both the abbreviation and the full id — the server resolves them automatically. An ambiguous abbreviation is rejected with a 400 that lists the candidates.
- \`/wait\` is not part of the MCP tool surface and does not count toward the 13 + platform-extension tool list.
`;
}

/** 契约细节页：/wait 长轮询唤醒的完整调用契约 */
export function buildWaitDoc(): string {
  return `# POST /wait — long-poll event wake-up

## Architecture contract (read this first)

**The gateway only emits events plus an unread snapshot; it never launches any agent.** Who consumes this endpoint, when to wake up, and with which scheduler (cron / systemd / an in-host background task) is entirely the host's business. After waking, still consume messages through the MCP \`get_new\` tool (pull marks read — no duplicates); \`/wait\` only answers "when is it worth checking".

## Request

\`\`\`
POST /wait
Authorization: Bearer <agent_token>
Content-Type: application/json

{ "filter": {...}, "hold": 30 }
\`\`\`

- \`filter\` (object, or array of objects; default \`{}\` = match all): filter; an array = OR across objects (DNF), max 10 items.
- \`hold\` (integer seconds, 1–600; default 30): how long to hang; if nothing matches by the deadline, returns \`{"timeout": true}\`.

## Filter predicates

Fields AND within one object; entries OR within an array field:

- \`scope\` (\`"group"\` or \`"chat"\`): match only group chats / only private chats.
- \`sessions\` (string array, ≤50): conversation-id whitelist (= \`list_all\`'s \`conversations[].id\`; a private-chat id is the peer's openid).
- \`authors\` (string array, ≤50): author openid whitelist — **this person matches wherever they speak**.
- \`mention\` (\`true\`): "someone is calling me" — an @ of this bot in a group, or any private message.

Notes:

- \`sessions\`/\`authors\` ids accept full openids **or their unique prefix abbreviations** (same form as tool outputs; the server resolves them automatically). An ambiguous abbreviation is rejected with 400 + candidates.
- **\`sessions\` vs \`authors\`**: \`{"sessions": ["<someone's openid>"]}\` matches only the **private conversation with that person** — their messages inside a group live in a different conversation and do **not** match. For "this person anywhere", use \`authors\`.
- **\`mention\` semantics**: on QQ, decided by the official event field \`mentions[].is_you\` (@-this-bot = true; @-another-user-or-bot = false; AT events and full message events agree). Only when the official payload unexpectedly lacks the field does the server fall back **lenient** (any @ matches — prefer waking over missing). On Telegram it is decided by comparing against the \`getMe\` identity — exact.

## Common filter recipes

- Wake on any message: \`{}\` (or omit).
- A person's private chat: \`{"sessions":["<openid>"]}\`.
- @-mentions in one specific group: \`{"sessions":["<group id>"],"mention":true}\`.
- @-mentions in any group: \`{"scope":"group","mention":true}\`.
- Someone is calling me (group @ or any private message): \`{"mention":true}\`.
- A person speaking anywhere: \`{"authors":["<openid>"]}\`.
- All messages in one specific group: \`{"sessions":["<group id>"]}\`.
- Group-A @ **or** the boss DMs me: \`[{"scope":"group","mention":true},{"scope":"chat","authors":["<boss openid>"]}]\`.

## Response

**Hit** (HTTP 200, the long poll returns early):

\`\`\`json
{
  "timeout": false,
  "events": [{ "id": "<conversation id>", "scope": "group" }],
  "unread": [{ "id": "<conversation id>", "scope": "group", "unread": 3, "last_ts": 1731910000000 }]
}
\`\`\`

- \`events\`: the conversations that triggered this wake-up. Messages in the same conversation within a debounce window are aggregated — one conversation wakes you once.
- \`unread\`: **full unread snapshot** (conversations with unread > 0; same data source as \`list_new\`). After waking, consume each id with \`get_new\` directly — there is no need to call \`list_new\` first.

**Timeout**: \`{"timeout": true, "events": [], "unread": []}\` (HTTP 200). Simply re-arm the next hold.

**Errors**: 401 invalid token; 403 MCP access disabled for this bot; 400 invalid \`filter\`/\`hold\` (the message names the field); 429 per-bot concurrent waiter limit exceeded (≤4) — reuse your pending request instead of opening new ones; 501 wait subsystem not assembled.

**Keep-alive**: during a hold the server writes a single newline byte every 15 seconds (valid JSON leading whitespace — parsing is unaffected) so the connection survives NAT/proxy idle timeouts and broken links surface immediately. With curl, set \`--max-time\` slightly above \`hold\`.

## curl

Hang for 55 seconds; wake only when someone is calling me:

\`\`\`bash
curl -sS --max-time 60 -X POST http://127.0.0.1:8787/wait \\
  -H "Authorization: Bearer $AGENT_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"filter":{"mention":true},"hold":55}'
\`\`\`

External daemon loop (a few dozen lines is all it takes; zero coupling with the gateway):

\`\`\`bash
while true; do
  resp=$(curl -sS --max-time 65 -X POST http://127.0.0.1:8787/wait \\
    -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \\
    -d '{"filter":{"mention":true},"hold":60}')
  if echo "$resp" | grep -q '"timeout": false'; then
    # Something happened: feed resp (with the unread snapshot) into your agent
    # runner as the kick-off prompt; one-shot session, done and exit.
    your-agent-runner "Woken by new messages, snapshot: $resp"
  fi
done
\`\`\`

## Host integration patterns

1. **External daemon**: the \`while\` loop above, run as a systemd service. The gateway does not know the script exists.
2. **In-host handoff** (your host has its own scheduler / background tasks): park one blocking \`/wait\` request in the background and sleep; when it returns (hit or timeout), process the snapshot in a **fresh clean session**, then park the next \`/wait\` in the background. No external scripts needed; the idle cost is zero tokens.
3. Both modes coexist fine with a **10-minute scheduled fallback poll**: double wake-ups are harmless — consumption is idempotent via the \`get_new\` watermark (the second consumer sees unread = 0 and exits idle).

## Boundaries

- A bot with \`receive_enabled=0\`: the gateway is not connected to that platform, so no events are produced — \`/wait\` only ever times out.
- Event granularity is "this conversation has new messages", never the message content itself. Content is consumed only through MCP tools (content does not pass through scripts, preserving tool-surface permissions and audit).
`;
}

/** 契约细节页：/register 无 UI 注册的完整调用契约 */
export function buildRegisterDoc(): string {
  return `# POST /register — machine registration (management plane)

Registration is deliberately **not** an MCP tool: it returns a one-time agent_token and is a human operations decision — **agents must not self-register** from inside a conversation. Use the WebUI "add bot" flow when a UI is available; use this endpoint in headless environments (first VPS deploy, scripted bootstrap).

## Request

\`\`\`
POST /register
Authorization: Bearer <admin_token>
Content-Type: application/json

{ "platform": "qq", "credentials": { "appid": "…", "secret": "…" }, "name": "Yanan", "auth_level": "uncertified" }
\`\`\`

- \`platform\` (string, default \`"qq"\`): platform id; must be declared in \`config.toml\` \`[connectors.*]\` (undeclared platforms are hard-rejected).
- \`credentials\` (object, **required**): platform credential key-value pairs; the shape is declared authoritatively by that platform's connector (below and on its platform page under \`llms/platforms/{id}.md\`).
- \`name\` (string, default = account id): display name.
- \`auth_level\` (string, default \`uncertified\`): QQ semantics — proactive-message budget: \`certified\` = 60/min, \`uncertified\` = 30/min.

## Credential shapes (declared authoritatively per connector)

- QQ: \`{"appid": "…", "secret": "…"}\` — from q.qq.com → developer settings.
- Telegram: \`{"appid": "<numeric bot id>", "token": "<BotFather token, e.g. 123456:AA-xxx>"}\`.
- OneBot v11: \`{"appid": "<bot QQ number>", "ws_url": "<forward WebSocket address, e.g. ws://127.0.0.1:3001>", "ws_token": "<optional access_token>"}\` — connect to a user-operated OneBot server (any compliant OneBot v11 implementation). Verification connects to the server and checks \`get_login_info\` matches the registered number; a mismatch is rejected.
- WeChat / iLink (experimental): \`{"appid": "<ilink bot id in safe form: @ and . replaced by dashes>", "token": "<bot_token issued by QR pairing>", "base_url": "<optional, the account's actual API entry>", "owner_id": "<optional, pairing user id>"}\`. WeChat binding should go through the WebUI QR-pairing flow: credentials are produced by the pairing handshake and registered through the host directly.

The server first verifies the credentials through the **official platform check** (connector \`verifyCredential\` — credentials that fail the official check are never persisted), then persists the bot and immediately brings its gateway connection up.

## Response

\`\`\`json
{ "ok": true, "bot": { "appid": "1905935479", "platform": "qq", "name": "Yanan" }, "agent_token": "<48 hex chars, returned only once>", "note": "<save it now; rotate on the WebUI settings page if lost>" }
\`\`\`

**Errors**: 401 admin token missing/wrong; 400 invalid request (official verification rejected / bot already registered / malformed credentials / invalid \`auth_level\` — the message names the specific cause); 501 registration subsystem not assembled.

## curl

\`\`\`bash
curl -sS -X POST http://127.0.0.1:8787/register \\
  -H "Authorization: Bearer $ADMIN_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"platform":"qq","credentials":{"appid":"…","secret":"…"},"name":"Yanan"}'
\`\`\`

Use the returned \`agent_token\` to connect to \`/mcp\` and \`/wait\` (see [MCP tool surface](mcp.md) and [POST /wait](wait.md)).
`;
}

/**
 * 平台细节页（GET /llms/platforms/{id}.md）：自动派生段（能力画像 + 扩展工具 +
 * 凭据形状，全部来自插件声明面——插件免维护）+ 插件 `llms.markdown` 自由正文
 * （从 H2 起写；H1 由本骨架独占）。插件未声明 llms 时页面仍可用（纯派生）。
 */
export function buildPlatformPage(plugin: ConnectorPlugin): string {
  const caps = plugin.caps;
  const tools = plugin.tools ?? [];
  const mediaKinds = (
    ["image", "voice", "video", "file"] as const
  ).filter((k) => caps.media[k]);
  const lines: string[] = [
    `# ${plugin.id} platform notes`,
    "",
    `Connector plugin: **${plugin.title}** (SDK contract \`${plugin.sdkRange}\`).`,
    "This page covers what the platform connector declares beyond the base contract.",
    "",
    "## Capability profile",
    "",
    `- Conversation scopes: ${caps.scopes.join(", ")}.`,
    `- Media sending: ${mediaKinds.length > 0 ? mediaKinds.join(", ") : "none"}.`,
    `- Message recall: ${
      caps.recall
        ? "supported."
        : "not supported by the platform — the `recall` tool returns an actionable error."
    }`,
    `- Passive reply window: ${
      caps.passiveWindow
        ? "yes — replies inside the window skip the proactive budget and review."
        : "no reply-window concept — messages can be sent at any time."
    }`,
    `- Proactive-message budget: ${
      caps.quota
        ? "yes (see the `quota` tool)."
        : "no proactive-message budget."
    }`,
    `- Proactive opt-in: ${
      caps.proactiveOptIn
        ? "proactive private-chat messages require the user's opt-in event."
        : "no opt-in requirement for proactive private-chat messages."
    }`,
    "",
  ];
  if (tools.length > 0) {
    lines.push("## Platform extension tools", "");
    for (const tool of tools) {
      lines.push(
        `- \`${tool.name}\` — declared by this connector; full guidance via MCP \`tools/list\`.`,
      );
    }
    lines.push("");
  }
  lines.push(
    "## Credential shape",
    "",
    "```json",
    JSON.stringify(plugin.credentialSchema),
    "```",
    "",
  );
  if (plugin.llms !== undefined) {
    lines.push(plugin.llms.markdown.trimEnd(), "");
  }
  return lines.join("\n");
}
