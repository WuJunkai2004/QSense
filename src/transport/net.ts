// QQ 协议级发送原语（ConnectorNet 实现）：语义 wire → 官方线格式组装。
// 策略（窗口/幂等/门禁/错误码翻译）留在 core，这里只负责发送。
//
// 线格式规格（真机验证，勿改）：
// - 被动回复：msg_type 0（文本）/ 2（markdown）/ 7（富媒体），带 msg_id+msg_seq；
//   quoteMsgId → message_reference {message_id, ignore_get_message_error: true}。
//   ignore_get_message_error 保证原消息被撤回时仍能送达。
// - 主动消息：msg_type 0 / 7，无 msg_id/msg_seq，message_reference 照常受理。
// - scope 映射：core 会话形态标签 chat → 官方 API scope "c2c"；group → "group"

import { stat } from "node:fs/promises";
import {
  ApiClient,
  ChunkedMediaApi,
  LARGE_FILE_THRESHOLD,
  MediaApi,
  MediaFileType,
  MessageApi,
  type TokenManager,
} from "@tencent-connect/qqbot-nodejs/protocol";
import type {
  BotCreds,
  ConnectorLogger,
  ConnectorNet,
  MediaKind,
  MediaSourceWire,
  ProactiveWire,
  ReplyWire,
  SendReceipt,
  SessionScope,
  UploadMediaWire,
} from "@qsense/connector-sdk";
import { QS_AT_DETECT_RE, QS_AT_USER_TAG_RE, QS_AT_EVERYONE } from "@qsense/connector-sdk";
import { flatLogMeta } from "../protocol/logmeta";
import { tt } from "../texts";

/** 官方消息 API 最小接口（生产=SDK MessageApi/MediaApi 适配；测试=记录调用的 mock） */
export interface QQSendApi {
  sendRaw(
    scope: "group" | "c2c",
    targetId: string,
    creds: { appId: string; clientSecret: string },
    body: QqSendBody,
  ): Promise<{ id: string }>;
  recallMessage(
    scope: "group" | "c2c",
    targetId: string,
    messageId: string,
    creds: { appId: string; clientSecret: string },
  ): Promise<void>;
  /** 富媒体上传，返回官方 file_info（TTL 24h，按会话绑定可复用）；mediaType 决定官方
   *  file_type；fileName 为附件名（send_file 下发，分片与二进制直传路径官方必填） */
  uploadMedia(
    scope: "group" | "c2c",
    targetId: string,
    creds: { appId: string; clientSecret: string },
    src: MediaSourceWire,
    mediaType: MediaKind,
    fileName?: string,
  ): Promise<string>;
}

/** core 会话形态标签 → 官方 API scope（两套词汇在发送边界转换）。
 *  T7：词表外的值 = 实现缺陷（core 只会下发 group/chat）——显式抛错可观测，
 *  不再静默回落 "group"（typo 会把单聊消息发进群）。 */
export function scopeToApi(scope: SessionScope): "group" | "c2c" {
  switch (scope) {
    case "group":
      return "group";
    case "chat":
      return "c2c";
    default:
      throw new Error(tt("send_scope_unsupported", { scope }));
  }
}

/** 引用块（quote=true 时客户端展示引用样式；送达优先于样式） */
function messageReferenceOf(
  quoteMsgId: string | undefined,
): MessageRefWire | undefined {
  return quoteMsgId === undefined
    ? undefined
    : {
        message_id: quoteMsgId,
        ignore_get_message_error: true,
      };
}

// —— 出站 AT 转译（谁家的词汇谁解析，2026-12-02 解耦）——
// core 翻译产物是 SDK 平台中立标记 `<qs-at id="…"/>`（connector-sdk/src/at.ts）；
// 官方 `<qqbot-at-user>` 词汇自解耦起只存在于本包。官方格式直写（不经 core 翻译）
// 仍兼容：AT 标签仅 markdown 消息渲染（官方「文本交互」页），检测到即强制 msg_type=2。

/** 官方出站 AT 标签检出（user/everyone；强制 markdown 判定用） */
const OFFICIAL_AT_RE = /<qqbot-at-(?:user|everyone)\b/;

/** SDK 中立标记 → 官方 markdown 标签（成员+everyone 两形态；无标记零开销） */
export function translateOutboundAt(content: string): string {
  if (!QS_AT_DETECT_RE.test(content)) return content;
  return content
    .replaceAll(QS_AT_USER_TAG_RE, '<qqbot-at-user id="$1"/>')
    .replaceAll(`<${QS_AT_EVERYONE}/>`, "<qqbot-at-everyone/>");
}

/**
 * 官方发送消息体线格式（真机验证规格，勿改）：msg_type 判别联合——
 * 0=文本(content) / 2=Markdown(markdown.content，无顶层 content) / 7=富媒体
 * (media.file_info)。被动消息附 msg_id+msg_seq（core 幂等账本保证存在）；
 * 引用块 message_reference 两种通道均受理。
 */
export interface MessageRefWire {
  message_id: string;
  ignore_get_message_error: true;
}

interface SendBodyBase {
  msg_id?: string;
  msg_seq?: number;
  message_reference?: MessageRefWire;
}

export type QqSendBody =
  | (SendBodyBase & {
      msg_type: 7;
      content: string;
      media: { file_info: string };
    })
  | (SendBodyBase & { msg_type: 2; markdown: { content: string } })
  | (SendBodyBase & { msg_type: 0; content: string });

/** 被动回复线格式（msg_type 7/2/0；msg_id+msg_seq 由 core 幂等账本保证存在） */
export function buildReplyBody(wire: ReplyWire): QqSendBody {
  const ref = messageReferenceOf(wire.quoteMsgId);
  const content = translateOutboundAt(wire.content);
  const asMarkdown = wire.markdown === true || OFFICIAL_AT_RE.test(content);
  const base: SendBodyBase = {
    ...(wire.msgId !== undefined ? { msg_id: wire.msgId } : {}),
    ...(wire.msgSeq !== undefined ? { msg_seq: wire.msgSeq } : {}),
    ...(ref !== undefined ? { message_reference: ref } : {}),
  };
  if (wire.media !== undefined) {
    // 富媒体（2026-10-27 真机验证：msg_type=7 可走被动窗口，可带引用块）
    return {
      ...base,
      msg_type: 7,
      content,
      media: { file_info: wire.media.handle },
    };
  }
  if (asMarkdown) {
    // 出站 AT 标签（<qqbot-at-user 等，官方「文本交互」页）仅 markdown 消息渲染
    return {
      ...base,
      msg_type: 2,
      markdown: { content },
    };
  }
  return { ...base, msg_type: 0, content };
}

/** 主动消息线格式（无 msg_id/msg_seq；msg_type 7/2/0；引用块照常受理） */
export function buildProactiveBody(wire: ProactiveWire): QqSendBody {
  const ref = messageReferenceOf(wire.quoteMsgId);
  const content = translateOutboundAt(wire.content);
  const asMarkdown = wire.markdown === true || OFFICIAL_AT_RE.test(content);
  if (wire.media !== undefined) {
    return {
      msg_type: 7,
      media: { file_info: wire.media.handle },
      content,
      ...(ref !== undefined ? { message_reference: ref } : {}),
    };
  }
  if (asMarkdown) {
    // 出站 AT 标签（<qqbot-at-user 等，官方「文本交互」页）仅 markdown 消息渲染
    return {
      msg_type: 2,
      markdown: { content },
      ...(ref !== undefined ? { message_reference: ref } : {}),
    };
  }
  return {
    msg_type: 0,
    content,
    ...(ref !== undefined ? { message_reference: ref } : {}),
  };
}

function credsOf(creds: { appid: string; secret: string }): {
  appId: string;
  clientSecret: string;
} {
  return { appId: creds.appid, clientSecret: creds.secret };
}

/** BotCreds.credential → QqApp 投影（凭据形状见 credentialSchema） */
export function appOfCreds(creds: BotCreds): {
  appid: string;
  secret: string;
} {
  return {
    appid: creds.credential["appid"] ?? creds.botId,
    secret: creds.credential["secret"] ?? "",
  };
}

export interface QqNetDeps {
  creds: BotCreds;
  tokenManager: TokenManager;
  log: ConnectorLogger;
  /** 测试注入：替换真实 MessageApi/MediaApi 适配 */
  apiFor?: (app: { appid: string; secret: string }) => QQSendApi;
}

/** core MediaKind → 官方 file_type（穷尽 switch；官方 4=文件，任意格式，展示文件卡片）。
 *  send_file 落地（2026-12-07）前「非语音一律 IMAGE」——file 类别此前无人下发。
 *  video：core v1 不产出该类别（视频只按附件发、各平台 caps.media.video 均 false），
 *  映射补全为官方 file_type=2 以保持 switch 穷尽。 */
export function fileTypeOf(kind: MediaKind): MediaFileType {
  switch (kind) {
    case "image":
      return MediaFileType.IMAGE;
    case "voice":
      return MediaFileType.VOICE;
    case "video":
      return MediaFileType.VIDEO;
    case "file":
      return MediaFileType.FILE;
  }
}

/** 上传源大小（字节），官方 QQBot.computeSourceSize 的镜像：URL 源未知（null，
 *  由平台下载转存并自判大小）；file 源 fs.stat（stat 失败回落 null → 走直传，
 *  由官方 API 报具体错误）；b64 源按解码后大小。 */
export async function sourceSizeOf(src: MediaSourceWire): Promise<number | null> {
  if (src.kind === "url") return null;
  if (src.kind === "file") {
    try {
      return (await stat(src.path)).size;
    } catch {
      return null;
    }
  }
  return Buffer.from(src.data, "base64").length;
}

/** 生产 SDK 适配（自 sender.api() 迁入）：懒建，进程内复用 */
export function buildSdkSendApi(
  deps: Pick<QqNetDeps, "tokenManager" | "log">,
): QQSendApi {
  const client = new ApiClient({
    logger: {
      info: (msg, meta) => deps.log.debug(msg, flatLogMeta(meta)),
      error: (msg, meta) => deps.log.error(msg, flatLogMeta(meta)),
      warn: (msg, meta) => deps.log.warn(msg, flatLogMeta(meta)),
      debug: (msg, meta) => deps.log.debug(msg, flatLogMeta(meta)),
    },
  });
  const messageApi = new MessageApi(client, deps.tokenManager, {
    markdownSupport: true,
  });
  const mediaApi = new MediaApi(client, deps.tokenManager);
  const chunkedApi = new ChunkedMediaApi(client, deps.tokenManager);
  return {
    sendRaw: (scope, targetId, creds, body) =>
      // 浅拷贝出对象字面量（隐式索引签名）——官方 SDK sendRaw 形参是 Record 线格式
      messageApi.sendRaw(scope, targetId, creds, { ...body }),
    recallMessage: (scope, targetId, messageId, creds) =>
      messageApi.recallMessage(scope, targetId, messageId, creds),
    uploadMedia: async (scope, targetId, creds, src, mediaType, fileName) => {
      const fileType = fileTypeOf(mediaType);
      const size = await sourceSizeOf(src);
      if (src.kind !== "url" && size !== null && size >= LARGE_FILE_THRESHOLD) {
        // 字节源 ≥ 5 MB（官方 LARGE_FILE_THRESHOLD）走分片（upload_prepare → 分片
        // PUT 预签名 URL → 合并换 file_info，file_name 官方必填）；分派规则镜像
        // 官方 QQBot.uploadMedia。chunked 源只收 localPath（带 size）与 buffer 两形态。
        const up = await chunkedApi.uploadChunked({
          scope,
          targetId,
          fileType,
          source:
            src.kind === "file"
              ? { kind: "localPath", path: src.path, size }
              : { kind: "buffer", buffer: Buffer.from(src.data, "base64"), fileName },
          creds,
          fileName,
        });
        return up.file_info;
      }
      // ≤ 5 MB 字节源走二进制直传（file_data ≤ 5 MB）；URL 一律直传（平台下载转存）
      const opts =
        src.kind === "url"
          ? { url: src.url }
          : src.kind === "file"
            ? { localPath: src.path }
            : { fileData: src.data };
      const up = await mediaApi.uploadMedia(scope, targetId, fileType, creds, {
        ...opts,
        fileName,
      });
      return up.file_info;
    },
  };
}

/** ConnectorNet 工厂：语义 wire → QQ 线格式 → 官方 API */
export function createQqNet(deps: QqNetDeps): ConnectorNet {
  const app = appOfCreds(deps.creds);
  const api = deps.apiFor?.(app) ?? buildSdkSendApi(deps);
  const creds = credsOf(app);
  return {
    reply: async (wire: ReplyWire): Promise<SendReceipt> => {
      const resp = await api.sendRaw(
        scopeToApi(wire.scope),
        wire.target,
        creds,
        buildReplyBody(wire),
      );
      return { providerMsgId: resp.id };
    },
    proactive: async (wire: ProactiveWire): Promise<SendReceipt> => {
      const resp = await api.sendRaw(
        scopeToApi(wire.scope),
        wire.target,
        creds,
        buildProactiveBody(wire),
      );
      return { providerMsgId: resp.id };
    },
    recall: async (wire): Promise<void> => {
      await api.recallMessage(
        scopeToApi(wire.scope),
        wire.target,
        wire.providerMsgId,
        creds,
      );
    },
    uploadMedia: async (wire: UploadMediaWire): Promise<{ handle: string }> => {
      const fileInfo = await api.uploadMedia(
        scopeToApi(wire.scope),
        wire.target,
        creds,
        wire.source,
        wire.kind,
        wire.fileName,
      );
      return { handle: fileInfo };
    },
  };
}
