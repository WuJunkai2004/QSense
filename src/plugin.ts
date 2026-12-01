// Telegram 连接器插件声明面（ConnectorPlugin）：caps / credentialSchema /
// hooks（verifyCredential）/ create。平台差异通过 caps 与 hooks 声明，不进入宿主。
//
// 平台语义判定（与 QQ 的差异全部走 caps 声明，不进宿主）：
// - passiveWindow=false：Telegram 无被动窗口概念，任意时刻可发 → 发送只走
//   proactive 通道（net.reply 仅为契约兼容别名）；
// - quota=false：无官方日额度（限流是 ~1 msg/s/chat 的网络节流，归 connector
//   net 内部节流，不做门禁工具）；
// - recall=true：deleteMessage（bot 只能删自己的消息）；
// - media 全支持：图（sendPhoto）/语音（sendVoice，OGG/MP3/M4A）。
//
// 测试驱动：opts.net 注入 FakeNetKit 供 verifyCredential 的控制面 HTTP 使用；
// 缺省为真 NetKit。实例数据面一律使用宿主 ctx.net。
// 自身身份（getMe）内聚在本插件：create 时 fire-and-forget 拉取（失败只降级
// atMe 精度，wait 层从宽兜底），实例不感知身份——身份是 parser 的判定依据，
// 归插件自持（identities 缓存）。

import type {
  ConnectorLogger,
  ConnectorPlugin,
  NormalizedInbound,
  PluginContext,
} from "@qsense/connector-sdk";
import { createNetKit, formatZodIssues, type NetKit } from "@qsense/connector-sdk";
import {
  createTelegramApi,
  TelegramApiError,
  TelegramInboundPayloadSchema,
  TelegramMeSchema,
  TG_ERROR_UNAUTHORIZED,
} from "./transport/api";
import { createTelegramInstance } from "./instance";
import { normalizeTelegramInbound } from "./inbound/parser";
import { tt } from "./texts";

export interface TelegramConnectorOpts {
  /** 宿主根日志器（loadModule 注入；缺省=静默 noop，仅独立调试用） */
  log?: ConnectorLogger;
  /** 控制面 NetKit（verifyCredential / 身份拉取；测试注入 FakeNetKit，缺省真实现） */
  net?: NetKit;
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

/** BotFather token 形制（<bot_id>:<至少 30 位凭据串>） */
const TOKEN_RE = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/;

export function createTelegramConnector(
  opts: TelegramConnectorOpts = {},
): ConnectorPlugin {
  const log = opts.log ?? noopLog();
  // 控制面 HTTP（verifyCredential 等无实例上下文的注册期调用）
  const controlHttp = (opts.net ?? createNetKit()).http({ timeoutMs: 30_000 });

  // 自身身份缓存（botId → getMe 产物）：实例创建时拉取，normalize 据此精确判 atMe。
  // 未知（未回传前）→ atMe 省略，wait 层 mention 过滤按未知从宽。
  const identities = new Map<string, { id: number; username?: string }>();

  return {
    id: "telegram",
    sdkRange: "^2.0.0",
    title: "Telegram Bot",
    caps: {
      scopes: ["group", "c2c"],
      media: { image: true, voice: true, video: true, file: true },
      recall: true,
      passiveWindow: false,
      quota: false,
      proactiveOptIn: false, // Telegram：无 opt 事件概念，凭 chat_id 直发
    },
    // 解读权在本插件：core ingest 按 payload.platform="telegram" 路由到此。
    // 信封先过 wire schema；形状违规时记录 warn 并丢弃。路由已保证 platform
    // 匹配本插件，因此 schema 失败即本平台载荷损坏，不做容错放行。
    normalize: (botId, payload): NormalizedInbound | null => {
      const p = TelegramInboundPayloadSchema.safeParse(payload);
      if (!p.success) {
        log.warn(
          `[${botId}] telegram 载荷形状违规，丢弃：${formatZodIssues(p.error, "payload")}`,
        );
        return null;
      }
      return normalizeTelegramInbound(botId, p.data, identities.get(botId));
    },
    credentialSchema: {
      type: "object",
      required: ["appid", "token"],
      properties: {
        appid: {
          type: "string",
          description: "Bot 数字 id（token 冒号前的数字；getMe 的 id）",
        },
        token: {
          type: "string",
          description: "BotFather 下发的 token（形如 123456:AA-xxx）",
        },
      },
    },
    credentialSecrets: ["token"],
    // AI 自举文档页：能力画像/凭据形状由宿主按声明面自动派生，这里只写
    // 声明面表达不了的语义（H1 由宿主包裹，正文从 H2 起写）。
    llms: {
      title: "Telegram platform notes",
      description:
        "send throttle, getMe mention identity, persistent poll offset, delivery guarantees",
      markdown: `## Sending details

- Sends are throttled to at least 1.2s per bot (official ~1 message/s per
  chat); bursts are spaced automatically by the connector.
- Recall maps to the platform's deleteMessage API and obeys its own rules
  (group admins can delete in groups; a bot can always delete its own
  messages in private chats).

## Mention semantics

- \`mention\` is decided by comparing @-targets against the bot's own identity
  (\`getMe\`) — exact, no lenient fallback.

## Delivery guarantees

- Inbound updates are fetched by long polling with a persistent offset (state
  kept per bot), so updates that arrive while the gateway is down are picked
  up after restart, within the platform's retention window.
`,
    },
    tools: [],
    hooks: {
      verifyCredential: async (credential) => {
        // 两级校验：token 形制 → getMe（官方真伪 + bot id 一致性）。
        // 平台专属提示由本插件自带（宿主包装只承担统一前缀）。
        const token = credential["token"] ?? "";
        if (!TOKEN_RE.test(token)) {
          throw new Error(
            "token 形制不对：应为 BotFather 下发的 <数字id>:<凭据串>（形如 123456:AA-xxx）。",
          );
        }
        const expected = credential["appid"] ?? "";
        if (!/^\d{6,12}$/.test(expected)) {
          throw new Error(
            "appid 应为 bot 数字 id（token 冒号前的数字，getMe 的 id）。",
          );
        }
        try {
          const api = createTelegramApi(controlHttp, token);
          const me = await api.call("getMe", TelegramMeSchema);
          if (String(me.id) !== expected) {
            throw new Error(
              tt("tg_appid_mismatch", {
                actual: String(me.id),
                expected,
              }),
            );
          }
        } catch (e) {
          if (e instanceof TelegramApiError && e.errorCode === TG_ERROR_UNAUTHORIZED) {
            throw new Error(tt("tg_token_invalid", { reason: e.description }));
          }
          throw e;
        }
      },
    },
    create: (ctx: PluginContext, creds) => {
      const api = createTelegramApi(ctx.net.http({ timeoutMs: 30_000 }), creds.credential["token"] ?? "");
      // 自身身份一次性获取（atMe 判定依据）：失败只降级精度，不阻塞实例启动。
      // 身份由插件自持，实例不感知。
      api.call("getMe", TelegramMeSchema)
        .then((me) => {
          identities.set(creds.botId, {
            id: me.id,
            ...(me.username !== undefined ? { username: me.username } : {}),
          });
        })
        .catch(() => undefined);
      return createTelegramInstance({ ctx, botId: creds.botId, api });
    },
  };
}
