// OneBot v11 parser：事件 → NormalizedMessage + InboundEffect。解读权在插件：
// core ingest 按 payload.platform 路由到 plugin.normalize，core 不持有平台 parser。
//
// 映射决策（每条都是平台语义翻译，不是猜测）：
// - scope：message_type=group → "group"（scopeId=群号）；private → "chat"（scopeId=对方 QQ 号）。
//   OneBot 平台原生 id 即真实 QQ 号/群号（协议本质），按 openid 语义存储（AGENTS.md 硬约束 #6 豁免口径）。
// - msgId：message_id 字符串化（实现可能给数字或字符串 uid）。他人引用本消息的锚（msgIdx）= 同值。
// - atMe：任一 at 段 qq == 事件 self_id → true；无 at → false（事件段是完整 @ 清单，判定精确）。
//   单聊恒省略（契约约定）。身份零拉取：self_id 事件自带，免 getMe 式缓存。
// - AT 表示：at 段 → text/content 记 `<@${qq}>`（与 core 出站翻译 `<@成员id>` 候选形态一致，
//   agent 照抄即可表达 AT 意图；at all → `<@everyone>`，core 不自动翻译）。
// - 引用：reply 段 → quote（msgId=被引 id；正文快照 OneBot v11 标准不随事件给出，
//   留懒补——v1 只记锚点，README 记录待真机核实实现是否附带）。
// - 附件：image/record/video/file 段 → ![附件n] 约定（url=实现给的下载链，可能有时效；
//   file 字段常为文件名 → filename）。voice→voice、video→video、file→file。
// - forward（合并转发）：实例层按段 id 调 get_forward_msg 拉回节点后注入 data.resolved，
//   本层摊成 records（子消息文本 + 媒体附件）；无注入时退回 [合并转发] 占位。
// - json/card 段：content 占位 [卡片]（v1 不结构化为 ark——形状随实现，真机采样后再对齐）。
// - face 段：忽略（纯 id 无文字映射）。
// - 群注册表：群消息即全量在册证据（bot 在群即收全量）→ group-seen fullMsg=true；
//   私聊 chat-opt（opt-in 等价映射，同 Telegram：无 opt 事件概念，能对话即能发）。
// - notice 群成员变动：group_increase（他人）→ [入群] 伪消息；group_decrease（他人）→ [退群]；
//   本 bot 进/退群 → group-added / group-removed 效应（无消息）。

import type {
  NormalizedAttachment,
  NormalizedInbound,
  NormalizedMessage,
  NormalizedMention,
  NormalizedRecord,
} from "@qsense/connector-sdk";
import { z } from "zod";
import {
  ForwardSegDataSchema,
  obIdStr,
  parseCqMessage,
  type ObEvent,
  type ObForwardNode,
  type ObSegment,
} from "../protocol/wire";

// —— 段 data 窄化 schema（parser 按段类型 safeParse；失败降级占位不炸整条） ——

const TextDataSchema = z.looseObject({ text: z.string().default("") });
const AtDataSchema = z.looseObject({ qq: z.union([z.string(), z.number()]) });
const MediaDataSchema = z.looseObject({
  file: z.string().default(""),
  url: z.string().optional(),
  file_size: z.union([z.string(), z.number()]).optional(),
  name: z.string().optional(),
});
const ReplyDataSchema = z.looseObject({ id: z.union([z.string(), z.number()]) });

/** 图片 mime：文件名扩展名推断（get_media 依赖 image/* 前缀）；未知扩展 JPEG 兜底 */
function imageMimeOf(name: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  if (ext === "bmp") return "image/bmp";
  return "image/jpeg";
}

/** 合并转发子消息里的媒体段 → NormalizedAttachment（图/语音/视频/文件；无 url 略过） */
function nodeMediaAttachment(seg: ObSegment): NormalizedAttachment | null {
  const d = MediaDataSchema.safeParse(seg.data);
  if (!d.success) return null;
  const url = d.data.url ?? "";
  if (url === "") return null;
  const name = d.data.name ?? d.data.file;
  const kind: NormalizedAttachment["kind"] =
    seg.type === "image" ? "image" : seg.type === "record" ? "voice" : seg.type === "video" ? "video" : "file";
  const size = d.data.file_size;
  return {
    kind,
    url,
    ...(name !== "" ? { filename: name } : {}),
    ...(size !== undefined && /^\d+$/.test(String(size)) ? { size: Number(size) } : {}),
    ...(kind === "image" ? { content_type: imageMimeOf(name) } : {}),
  };
}

/** 节点消息段：message 数组优先，content 段数组/JSON 串兜底 */
function nodeSegments(node: ObForwardNode): ObSegment[] {
  if (Array.isArray(node.message)) return node.message;
  if (Array.isArray(node.content)) return node.content;
  if (typeof node.content === "string" && node.content.trim() !== "") return parseCqMessage(node.content);
  return [];
}

/** 把 get_forward_msg 拉回的节点摊成 records（子消息文本 + 媒体附件；媒体同时并入宿主附件供
 *  get_media 按序号索引——与 QQ 拍平同约定：records 媒体是宿主附件的子集，编号共用）。
 *  返回本次摊平的子消息条数。 */
function flattenForwardNodes(nodes: ObForwardNode[], acc: SegmentScan): number {
  let added = 0;
  for (const node of nodes) {
    const sender = node.sender ?? {};
    const authorId = obIdStr(sender.user_id);
    const authorName =
      sender.card !== undefined && sender.card !== "" ? sender.card : sender.nickname;
    let text = "";
    const media: NormalizedAttachment[] = [];
    for (const seg of nodeSegments(node)) {
      if (seg.type === "text") {
        const d = TextDataSchema.safeParse(seg.data);
        if (d.success) text += d.data.text;
      } else {
        const att = nodeMediaAttachment(seg);
        if (att !== null) {
          media.push(att);
          acc.attachments.push(att);
        }
      }
    }
    acc.records.push({
      ord: acc.records.length,
      depth: 0,
      ...(authorId !== "" ? { authorOpenid: authorId } : {}),
      ...(authorName !== undefined && authorName !== "" ? { authorName } : {}),
      ts:
        node.time !== undefined && Number.isFinite(node.time) && node.time > 0
          ? Math.round(node.time * 1000)
          : null,
      text: text.trim(),
      quote: null,
      attachments: media,
    });
    added += 1;
  }
  return added;
}

/** 段遍历累积器 */
interface SegmentScan {
  /** 纯文本（text 段 + at 的 AT 表示；FTS 检索源） */
  text: string;
  mentions: NormalizedMention[];
  atSelf: boolean;
  attachments: NormalizedAttachment[];
  quote: NormalizedMessage["quote"];
  /** 结构占位行（[合并转发] / [卡片]），渲染进 content 不进 text */
  placeholders: string[];
  /** 合并转发拍平子消息（只有实例层拿到 get_forward_msg 结果注入后才产出） */
  records: NormalizedRecord[];
}

function scanSegments(segments: ObSegment[], selfId: string): SegmentScan {
  const acc: SegmentScan = {
    text: "",
    mentions: [],
    atSelf: false,
    attachments: [],
    quote: null,
    placeholders: [],
    records: [],
  };
  for (const seg of segments) {
    switch (seg.type) {
      case "text": {
        const d = TextDataSchema.safeParse(seg.data);
        if (d.success) acc.text += d.data.text;
        break;
      }
      case "at": {
        const d = AtDataSchema.safeParse(seg.data);
        if (!d.success) break;
        const qq = obIdStr(d.data.qq);
        if (qq === "all") {
          acc.text += "<@everyone>";
          break;
        }
        acc.text += `<@${qq}>`;
        acc.mentions.push({ id: qq });
        if (qq === selfId) acc.atSelf = true;
        break;
      }
      case "image":
      case "record":
      case "video":
      case "file": {
        const d = MediaDataSchema.safeParse(seg.data);
        if (!d.success) break;
        const kind =
          seg.type === "image" ? "image" : seg.type === "record" ? "voice" : seg.type === "video" ? "video" : "file";
        const name = d.data.name ?? d.data.file;
        const size = d.data.file_size;
        // 图片必填 content_type（get_media 按 image/* 前缀判定）——OneBot 段不带 mime，
        // 从文件名扩展名推断、JPEG 兜底（QQ 图片生态主流；telegram 先例同款必填）
        acc.attachments.push({
          kind,
          url: d.data.url ?? "",
          ...(name !== "" ? { filename: name } : {}),
          ...(size !== undefined && /^\d+$/.test(String(size)) ? { size: Number(size) } : {}),
          ...(kind === "image" ? { content_type: imageMimeOf(name) } : {}),
        });
        break;
      }
      case "reply": {
        const d = ReplyDataSchema.safeParse(seg.data);
        if (d.success) {
          const id = obIdStr(d.data.id);
          acc.quote = { msgIdx: id, msgId: id };
        }
        break;
      }
      case "forward": {
        // 实例层若已拿 forward 段的 id 调 get_forward_msg 拉回节点（回填 data.resolved），
        // 摊成 records；没有（无异步拉取的裸 normalize 重演/离线）则退回占位。
        const fwd = ForwardSegDataSchema.safeParse(seg.data);
        const nodes = fwd.success ? fwd.data.resolved ?? [] : [];
        if (nodes.length > 0) {
          const n = flattenForwardNodes(nodes, acc);
          acc.placeholders.push(`[聊天记录·${n}条]`);
        } else {
          acc.placeholders.push("[合并转发]");
        }
        break;
      }
      case "json":
      case "card": {
        acc.placeholders.push("[卡片]");
        break;
      }
      default:
        break; // face / node / share / music / … v1 忽略
    }
  }
  return acc;
}

/** 群/私聊消息 → NormalizedMessage；无法定位会话/作者/消息 id 时 null（容错丢弃） */
function normalizeMessage(botId: string, ev: ObEvent, selfId: string): NormalizedMessage | null {
  const isGroup = ev.message_type === "group";
  const scopeId = isGroup ? obIdStr(ev.group_id) : obIdStr(ev.user_id);
  const authorOpenid = obIdStr(ev.sender?.user_id ?? ev.user_id);
  const msgId = obIdStr(ev.message_id);
  if (scopeId === "" || authorOpenid === "" || msgId === "") return null;
  // 消息段：数组形态优先；CQ 码字符串形态归一同构
  const segments =
    ev.message !== undefined
      ? Array.isArray(ev.message)
        ? ev.message
        : parseCqMessage(ev.message)
      : ev.raw_message !== undefined
        ? parseCqMessage(ev.raw_message)
        : null;
  if (segments === null) return null;

  const scan = scanSegments(segments, selfId);
  const authorName =
    (ev.sender?.card !== undefined && ev.sender.card !== "" ? ev.sender.card : ev.sender?.nickname) ?? undefined;
  const role = ev.sender?.role;
  const ts = ev.time !== undefined && Number.isFinite(ev.time) && ev.time > 0 ? Math.round(ev.time * 1000) : null;

  // content 渲染：结构占位行在前、媒体占位每附件一行、正文随后（与读取层约定一致）
  const lines = [...scan.placeholders, ...scan.attachments.map((_a, i) => `![附件${i + 1}]`)];
  const body = lines.length > 0 ? `${lines.join("\n")}${scan.text !== "" ? ` ${scan.text}` : ""}` : scan.text;

  return {
    botId,
    scope: isGroup ? "group" : "chat",
    scopeId,
    msgId,
    authorOpenid,
    ...(authorName !== undefined ? { authorName } : {}),
    ...(isGroup && role !== undefined && (role === "owner" || role === "admin" || role === "member") ? { authorRole: role } : {}),
    ts,
    text: scan.text,
    content: body,
    quote: scan.quote,
    records: scan.records, // 合并转发拍平子消息（实例层拉回 get_forward_msg 注入后有值）
    mentions: scan.mentions,
    attachments: scan.attachments,
    msgIdx: msgId, // OneBot 的引用锚 = message_id 本身
    // @本bot 精确判定（群消息）；单聊恒省略（契约）
    ...(isGroup ? { atMe: scan.atSelf } : {}),
    rawJson: JSON.stringify(ev),
  };
}

/** notice 群成员变动 → 伪消息（括注行入库，同 Telegram 服务消息惯例）或 null（仅效应） */
function normalizeNotice(
  botId: string,
  ev: ObEvent,
): { message: NormalizedMessage; effects: NormalizedInbound["effects"] } | { effects: NormalizedInbound["effects"] } | null {
  const groupId = obIdStr(ev.group_id);
  const userId = obIdStr(ev.user_id);
  if (groupId === "" || userId === "") return null;
  const selfId = obIdStr(ev.self_id);
  const isSelf = userId === selfId || ev.sub_type === "kick_me";
  const join = ev.notice_type === "group_increase";
  if (isSelf) {
    return {
      effects: [join ? { kind: "group-added", scopeId: groupId } : { kind: "group-removed", scopeId: groupId }],
    };
  }
  const msgId = `nc-${groupId}-${userId}-${ev.time ?? 0}`;
  return {
    message: {
      botId,
      scope: "group",
      scopeId: groupId,
      msgId,
      authorOpenid: userId,
      ts: ev.time !== undefined && Number.isFinite(ev.time) && ev.time > 0 ? Math.round(ev.time * 1000) : null,
      text: "",
      content: join ? `[入群] ${userId} 加入了群聊` : `[退群] ${userId} 离开了群聊`,
      quote: null,
      records: [],
      mentions: [],
      attachments: [],
      rawJson: JSON.stringify(ev),
    },
    effects: [{ kind: "group-seen", scopeId: groupId, fullMsg: true }],
  };
}

/**
 * 事件 → NormalizedInbound（plugin.normalize 入口）：
 * message（group/private）入消息流；notice 群成员变动 → 伪消息/效应；其余事件
 * （meta_event 心跳、request、其他 notice）→ null 不消费。无法定位会话/作者/
 * 消息 id 的事件容错丢弃（返回 null，实例层 warn）。
 */
export function normalizeOnebotInbound(
  botId: string,
  payload: { platform: "onebot"; event: ObEvent },
): NormalizedInbound | null {
  const ev = payload.event;
  if (ev.post_type === "message" && (ev.message_type === "group" || ev.message_type === "private")) {
    const m = normalizeMessage(botId, ev, obIdStr(ev.self_id));
    if (m === null) return null;
    return {
      messages: [m],
      effects:
        m.scope === "group"
          ? [{ kind: "group-seen", scopeId: m.scopeId, fullMsg: true }]
          : [{ kind: "chat-opt", scopeId: m.scopeId, allow: true }],
    };
  }
  if (ev.post_type === "notice" && (ev.notice_type === "group_increase" || ev.notice_type === "group_decrease")) {
    const n = normalizeNotice(botId, ev);
    if (n === null) return null;
    if ("message" in n && n.message !== undefined) {
      return { messages: [n.message], effects: n.effects };
    }
    return { messages: [], effects: n.effects };
  }
  return null;
}
