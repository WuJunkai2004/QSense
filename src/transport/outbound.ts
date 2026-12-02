// 出站组装：core 发送 wire（content / quoteMsgId / media）→ OneBot 消息段数组。
//
// AT 语义：core sender 的出站翻译产物是 `<qqbot-at-user id="…"/>` /
// `<qqbot-at-everyone/>`（QQ 官方出站格式，AGENTS.md 硬约束 #4）——本连接器
// 把该形态解析回 OneBot 的 at 段（{"type":"at","data":{"qq":…}}），文本余部
// 保持原样。未被翻译的 `<@…>`（陌生 id）原样保留为纯文本，与 QQ 行为一致。
//
// 混排：OneBot v11 支持一条消息 text+at+image 等段混排（与 QQ 官方「一媒体」
// 约束不同）——media 与配文同条发送；实现不支持时再拆条（README 待真机清单）。
// 语音出站映射到 OneBot 的 record 段；媒体 file 参数用 base64:// 形态
// （字节经 uploadMedia 物化，不落盘不落模型上下文）。

import type { MediaKind, MediaWire } from "@qsense/connector-sdk";
import type { ObOutSegment } from "../protocol/wire";
import { obIdParam } from "../protocol/wire";
import { tt } from "../texts";

/** core 出站 AT 标签（sender/index.ts #translateLegacyAt 产物形态） */
const AT_TAG_RE = /<qqbot-at-user id="([^"]+)"\/>|<qqbot-at-everyone\/>/g;

/** 发送物化区条目：uploadMedia 签发 handle → 已物化字节（单次使用，TTL 15 分钟） */
export interface ObMaterial {
  buffer: Buffer;
  fileName: string;
}

/** media wire + 物化字节 → 出站媒体段（kind → 段类型映射；voice→record） */
export function mediaSegment(
  media: MediaWire,
  mat: ObMaterial,
): ObOutSegment {
  const file = `base64://${mat.buffer.toString("base64")}`;
  switch (media.kind) {
    case "image":
      return { type: "image", data: { file } };
    case "voice":
      return { type: "record", data: { file } };
    case "video":
      return { type: "video", data: { file } };
    case "file":
      return { type: "file", data: { file, ...(mat.fileName !== "" ? { name: mat.fileName } : {}) } };
  }
}

/** 段类型词表（出站 media kind → OneBot 段 type；测试断言用） */
export function segmentTypeOf(kind: MediaKind): "image" | "record" | "video" | "file" {
  return kind === "image" ? "image" : kind === "voice" ? "record" : kind === "video" ? "video" : "file";
}

/**
 * content + quote + media → 出站段数组。
 * - quoteMsgId 有 → 首 segment reply（客户端引用样式）；
 * - content 按 AT 标签切分为 text/at 交替段（空文本段不产）；
 * - media 有 → 尾部追加媒体段。
 * 全空（无文本、无 at、无媒体）→ 可操作错误。
 */
export function buildOutSegments(
  content: string,
  media?: { segment: ObOutSegment } | undefined,
  quoteMsgId?: string,
): ObOutSegment[] {
  const segments: ObOutSegment[] = [];
  if (quoteMsgId !== undefined && quoteMsgId !== "") {
    segments.push({ type: "reply", data: { id: obIdParam(quoteMsgId) } });
  }
  let last = 0;
  let hasText = false;
  for (const m of content.matchAll(AT_TAG_RE)) {
    const textPart = content.slice(last, m.index);
    if (textPart !== "") {
      segments.push({ type: "text", data: { text: textPart } });
      hasText = true;
    }
    const at = m[1];
    segments.push(
      at !== undefined
        ? { type: "at", data: { qq: at } }
        : { type: "at", data: { qq: "all" } },
    );
    last = m.index + m[0].length;
  }
  const tail = content.slice(last);
  if (tail !== "") {
    segments.push({ type: "text", data: { text: tail } });
    hasText = true;
  }
  if (media !== undefined) segments.push(media.segment);
  // 空校验：无文本、无媒体、无任何实质段（纯 reply 挂空引用）→ 可操作错误
  if (!hasText && media === undefined) {
    const substantive = segments.some((s) => s.type !== "reply");
    if (!substantive) throw new Error(tt("ob_empty_message"));
  }
  return segments;
}
