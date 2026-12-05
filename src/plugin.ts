// OneBot v11 连接器插件声明面（ConnectorPlugin）：caps / credentialSchema /
// hooks（verifyCredential）/ normalize / create。平台差异通过 caps 与 hooks 声明，
// 不进入宿主。
//
// 平台语义判定（与 QQ 官方连接器的差异全部走 caps 声明，不进宿主）：
// - passiveWindow=false：OneBot 无被动窗口概念，任意时刻可发 → 发送只走
//   proactive 通道（net.reply 仅为契约兼容别名）；
// - quota=false：无官方额度 API（速率约束归实现侧，本包不加节流）；
// - recall=true：delete_msg（bot 撤自己的消息；群管理员可撤成员消息）；
// - media 全支持：图（image）/语音（record）/视频（video）/文件（file）段，
//   出站 base64:// 直传，真机按 snowluma 形态校准；
// - proactiveOptIn=false：无 opt 事件概念（私聊 chat-opt 等价映射由 parser 落地）。
//
// 纪律定位：本包是**通用 OneBot v11 标准接口**的纯客户端——只连接用户自运营
// 的 OneBot 服务端（正向 WS），不内置/不分发/不启动任何协议端。平台原生 id
// 即真实 QQ 号/群号（协议本质），按 openid 语义存储。
//
// 测试驱动：verifyCredential / 实例数据面全部经 connectOnebotWs（真 ws 客户端
// 连测试内起的本地 ws server 假件）；包内零 fetch/ws overrides。

import type {
  ConnectorLogger,
  ConnectorPlugin,
  NormalizedInbound,
  PluginContext,
  RecordNode,
} from "@qsense/connector-sdk";
import { formatZodIssues, pluginTool } from "@qsense/connector-sdk";
import { z } from "zod";
import { normalizeOnebotInbound } from "./inbound/parser";
import { ObLoginInfoSchema, OnebotInboundPayloadSchema, obIdStr } from "./protocol/wire";
import { createOnebotInstance } from "./instance";
import { connectOnebotWs, OnebotAuthError } from "./transport/ws";
import { tt } from "./texts";

export interface OnebotConnectorOpts {
  /** 宿主根日志器（loadModule 注入；缺省=静默 noop，仅独立调试用） */
  log?: ConnectorLogger;
  /** verify 连接超时（缺省 30s；测试可缩短） */
  verifyTimeoutMs?: number;
}

/** 无日志器缺省（分仓包不依赖 SDK 运行时值，noop 本地实现） */
function noopLog(): ConnectorLogger {
  const noop = (): void => undefined;
  const logger: ConnectorLogger = {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child: () => logger,
  };
  return logger;
}

/** QQ 号形制（5-12 位数字；OneBot self_id 即 QQ 号） */
const QQ_ID_RE = /^\d{5,12}$/;
/** WS 地址形制 */
const WS_URL_RE = /^wss?:\/\//;

export function createOnebotConnector(
  opts: OnebotConnectorOpts = {},
): ConnectorPlugin {
  const log = opts.log ?? noopLog();

  return {
    id: "onebot",
    sdkRange: "^2.7.0",
    title: "OneBot v11",
    caps: {
      scopes: ["group", "c2c"],
      media: { image: true, voice: true, video: true, file: true },
      recall: true,
      passiveWindow: false,
      quota: false,
      proactiveOptIn: false, // OneBot：无 opt 事件概念，凭号码直发
      sendRecord: true, // NapCat 风格 send_group/private_forward_msg（聊天记录卡片）
    },
    // 解读权在本插件：core ingest 按 payload.platform="onebot" 路由到此。
    // 信封先过 wire schema；形状违规时记录 warn 并丢弃。路由已保证 platform
    // 匹配本插件，因此 schema 失败即本平台载荷损坏，不做容错放行。
    normalize: (botId, payload): NormalizedInbound | null => {
      const p = OnebotInboundPayloadSchema.safeParse(payload);
      if (!p.success) {
        log.warn(
          `[${botId}] onebot 载荷形状违规，丢弃：${formatZodIssues(p.error, "payload")}`,
        );
        return null;
      }
      return normalizeOnebotInbound(botId, p.data);
    },
    credentialSchema: {
      type: "object",
      required: ["appid", "ws_url"],
      properties: {
        appid: {
          type: "string",
          description: "机器人 QQ 号（OneBot 实例登录的账号，get_login_info 的 user_id）",
        },
        ws_url: {
          type: "string",
          description: "正向 WebSocket 地址（OneBot v11，如 ws://127.0.0.1:3001）",
        },
        ws_token: {
          type: "string",
          description: "access_token（对方未设置则留空）",
        },
      },
    },
    credentialSecrets: ["ws_token"],
    // AI 自举文档页：能力画像/凭据形状由宿主按声明面自动派生，这里只写声明面表达不了的语义（H1 由宿主包裹，正文从 H2 起写）。
    llms: {
      title: "OneBot v11 platform notes",
      description:
        "generic standard-client connector; forward WS only; real QQ-number ids; user-operated server required",
      markdown: `## Status

- **Generic OneBot v11 standard client**: this connector speaks the OneBot v11 protocol only and is implementation-agnostic (SnowLuma, NapCat, LLOneBot, Lagrange and any compliant implementation work). QSense connects to a **user-operated** OneBot server over forward WebSocket; it never bundles, launches, or injects any protocol client.

## Connection model

- Single forward WebSocket carries both actions (echo-correlated requests) and events. No HTTP API channel in v1; no reverse-WS server.
- On every (re)connect the gateway calls \`get_login_info\` and verifies it matches the registered bot number — a mismatch is fatal (the bot stays down rather than reading another account's data).
- Liveness uses application-layer heartbeat events; a stalled connection is force-closed and reconnected with exponential backoff. Events missed while disconnected are not replayed (the standard has no replay API); consumption stays at-least-once via the gateway's message-id dedup.

## Identity semantics

- Ids on this platform are **real QQ numbers / group numbers** (the protocol's native identity) — unlike the official QQ bot API's per-bot openids. They are stored as-is under openid semantics.
- \`mention\` is decided by comparing \`at\` message segments against the event's \`self_id\` — exact, no lenient fallback.
- Outbound AT: write \`<@member-id>\` in \`send\`; the gateway resolves it against the group roster and emits proper \`at\` segments. \`<@everyone>\` is not auto-translated.

## Sending details

- Text, AT segments, and one media object can be mixed in a single message (media goes out as \`base64://\` bytes; nothing is uploaded to a model context). Voice maps to the OneBot \`record\` segment type.
- Recall maps to \`delete_msg\`: bots can always delete their own messages; deleting members' messages requires the bot to be a group admin (platform-enforced, 48h window).
- No official send-rate API exists; rate limiting is left to the OneBot implementation.
`,
    },
    tools: [
      pluginTool({
        name: "send_record",
        // 模型可见文案纪律同主仓 src/tools/defs.ts 头注释：英文、只陈述事实、两层结构
        // （首行自足 + 正文详述；逐行字面量数组 join("\n")，禁跨行模板字面量）。
        description: [
          `Sends a merged-forward chat record to a conversation as this bot: a card that presents given messages as a sequence of chat messages. Node rules are described in the rest of this description.`,
          `Each node is either a custom message { author, name?, text?, image? } or a snapshot { quote_msg_id } of an existing message of this conversation. In a custom message author is a member of the conversation (as listed by get_info) or this bot's own id, in abbreviated or full form; name overrides the displayed author name (default: the member's known name); at least one of text and image is required. A snapshot copies the author, text and first image of the quoted message.`,
          `image takes the same forms as media in send_media: "asset:<id>", an http(s) URL, or a "data:image/…;base64,…" URL for a small image.`,
          `AT tags such as <@id> are not supported in the text of custom nodes; inside snapshots they are replaced by the literal [AT].`,
          `Returns { status, provider_msg_id }. The record is stored in history as one message with records_count equal to the number of nodes; get_records expands it.`,
        ].join("\n"),
        inputSchema: {
          type: "object",
          required: ["id", "nodes"],
          properties: {
            id: {
              type: "string",
              description:
                "Conversation id: a group id or private-chat id as returned by list_all. Abbreviated and full forms are both accepted.",
            },
            nodes: {
              type: "array",
              description:
                "The messages of the record, 1-100 items, displayed in array order.",
              items: {
                type: "object",
                properties: {
                  author: {
                    type: "string",
                    description:
                      "Custom message: a member of the conversation (abbreviated or full id) or this bot's own id.",
                  },
                  name: {
                    type: "string",
                    description:
                      "Custom message: the displayed author name. Defaults to the member's known name.",
                  },
                  text: {
                    type: "string",
                    description:
                      "Custom message: the text. At least one of text and image is required.",
                  },
                  image: {
                    type: "string",
                    description:
                      'Custom message: an image, in the same forms as media in send_media ("asset:<id>", an http(s) URL, or a "data:image/…;base64,…" URL).',
                  },
                  quote_msg_id: {
                    type: "string",
                    description:
                      "Snapshot: the msg_id of an existing message of this conversation. Cannot be combined with author, name, text or image.",
                  },
                },
              },
            },
          },
        },
        argsSchema: z.object({
          id: z.string().min(1),
          nodes: z
            .array(
              z
                .object({
                  author: z.string().optional(),
                  name: z.string().optional(),
                  text: z.string().optional(),
                  image: z.string().optional(),
                  quote_msg_id: z.string().optional(),
                })
                .refine(
                  (n) =>
                    n.quote_msg_id !== undefined ||
                    (n.author !== undefined && n.author !== "" && (n.text !== undefined || n.image !== undefined)),
                  {
                    message:
                      "Each node must be either a custom message { author, text?, image? } with author set and at least one of text and image, or a snapshot { quote_msg_id } without author, name, text or image.",
                  },
                ),
            )
            .min(1)
            .max(100),
        }),
        run: async (args, ctx) => {
          const nodes: RecordNode[] = args.nodes.map((n) =>
            n.quote_msg_id !== undefined
              ? { kind: "quote", msgId: n.quote_msg_id }
              : {
                  kind: "custom",
                  authorId: n.author ?? "",
                  authorName: n.name ?? "",
                  text: n.text ?? "",
                  ...(n.image !== undefined ? { image: n.image } : {}),
                },
          );
          const receipt = await ctx.host.sendRecord(args.id, nodes);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "sent",
                  provider_msg_id: receipt.providerMsgId,
                }),
              },
            ],
          };
        },
      }),
    ],
    hooks: {
      verifyCredential: async (credential) => {
        // 两级校验：凭证形制 → 连 WS 拉 get_login_info（真伪 + 号一致性）。
        // 平台专属提示由本插件自带（宿主包装只承担统一前缀）。
        const appid = credential["appid"] ?? "";
        const wsUrl = credential["ws_url"] ?? "";
        const token = credential["ws_token"] ?? "";
        const missing = ["appid", "ws_url"].filter((k) => (credential[k] ?? "").trim() === "");
        if (missing.length > 0) {
          throw new Error(tt("ob_credential_missing", { keys: missing.join("、") }));
        }
        if (!QQ_ID_RE.test(appid)) {
          throw new Error(tt("ob_bad_appid"));
        }
        if (!WS_URL_RE.test(wsUrl)) {
          throw new Error(tt("ob_bad_ws_url"));
        }
        let conn: Awaited<ReturnType<typeof connectOnebotWs>> | null = null;
        try {
          conn = await connectOnebotWs(wsUrl, token, {
            log,
            connectTimeoutMs: opts.verifyTimeoutMs ?? 30_000,
            callTimeoutMs: opts.verifyTimeoutMs ?? 30_000,
          });
          const me = await conn.call("get_login_info", {}, ObLoginInfoSchema);
          const actual = obIdStr(me.user_id);
          if (actual !== appid) {
            throw new Error(tt("ob_appid_mismatch", { actual, expected: appid }));
          }
        } catch (e) {
          const err = e instanceof Error ? e : new Error(String(e));
          if (err instanceof OnebotAuthError) throw err;
          if (/超时/.test(err.message)) throw new Error(tt("ob_verify_timeout"));
          throw err;
        } finally {
          conn?.close();
        }
      },
    },
    create: (ctx: PluginContext, creds) => {
      return createOnebotInstance({
        ctx,
        botId: creds.botId,
        wsUrl: creds.credential["ws_url"] ?? "",
        token: creds.credential["ws_token"] ?? "",
        selfId: creds.credential["appid"] ?? "",
      });
    },
  };
}
