// OneBot v11 线格式（wire schema）：事件信封 / 消息段 / 动作应答 / 登录信息。
// 规范基准：botuniverse/onebot-11（通用标准接口，平台无关——任何合规实现
// SnowLuma / NapCat / LLOneBot / Lagrange 等均可接入）。
//
// 纪律（与 telegram wire 同款）：
// - schema 只做结构守门（字段在不在、类型对不对）；词表过滤（post_type /
//   message_type / notice_type / segment type）归 parser——实现新增枚举值
//   不得把整批事件卡死在网关；
// - looseObject 保透传键（宽容接收方原则）；未知段类型在 parser 侧忽略；
// - id 类字段（self_id / user_id / group_id / message_id）标准为 int64，
//   但实现普遍存在字符串形态（如 NapCat 的 message_id uid）——统一
//   string|number 联合，parser 侧 String() 归一。
//
// 消息段的判别与类型纪律：段 data 的具体键在 parser 按段类型窄化（每类段
// 有独立 data schema safeParse，失败即该段降级占位、不炸整条消息）——避免
// discriminatedUnion 在未知段类型上拒绝整条事件。

import { z } from "zod";

/** id 类线值（int64 数字或字符串实现形态） */
export type ObId = string | number;

/** 消息段（结构守门层）：type 为词表开放字符串，data 键由 parser 窄化 */
export const ObSegmentSchema = z.looseObject({
  type: z.string(),
  data: z.looseObject({}),
});
export type ObSegment = z.infer<typeof ObSegmentSchema>;

/** sender（作者信息）：card=群名片（群消息；空串实现常见），role 仅群消息 */
export const ObSenderSchema = z.looseObject({
  user_id: z.union([z.string(), z.number()]).optional(),
  nickname: z.string().optional(),
  card: z.string().optional(),
  role: z.string().optional(),
});
export type ObSender = z.infer<typeof ObSenderSchema>;

/** 事件信封（post_type = message | meta_event | notice | request；词表过滤归 parser） */
export const ObEventSchema = z.looseObject({
  /** 秒级时间戳（部分实现可能缺失 → parser 归 null） */
  time: z.number().optional(),
  /** 本 bot 号（atMe 判定权威；事件自带，免拉身份） */
  self_id: z.union([z.string(), z.number()]),
  post_type: z.string(),
  /** message 事件：private | group */
  message_type: z.string().optional(),
  sub_type: z.string().optional(),
  message_id: z.union([z.string(), z.number()]).optional(),
  user_id: z.union([z.string(), z.number()]).optional(),
  group_id: z.union([z.string(), z.number()]).optional(),
  /** 标准允许数组（消息段）或 CQ 码字符串两种形态 */
  message: z.union([z.array(ObSegmentSchema), z.string()]).optional(),
  raw_message: z.string().optional(),
  sender: ObSenderSchema.optional(),
  /** meta_event：lifecycle | heartbeat */
  meta_event_type: z.string().optional(),
  /** heartbeat 的建议间隔（秒）——看门狗阈值据此校准 */
  interval: z.number().optional(),
  /** notice：group_increase | group_decrease | group_recall | … */
  notice_type: z.string().optional(),
});
export type ObEvent = z.infer<typeof ObEventSchema>;

/** 动作请求帧（测试假件 / ws 层分类共用的结构守门） */
export const ObActionReqSchema = z.looseObject({
  action: z.string(),
  params: z.looseObject({}).optional(),
  echo: z.union([z.string(), z.number()]).optional(),
});
export type ObActionReq = z.infer<typeof ObActionReqSchema>;

/** 动作应答信封（echo 关联）：retcode 0=成功、1=async 受理、其他=失败 */
export const ObActionRespSchema = z.looseObject({
  status: z.string(),
  retcode: z.number(),
  echo: z.union([z.string(), z.number()]).optional(),
  /** 失败原因（部分实现给 word / message / wording；标准未定死——容错读） */
  word: z.string().optional(),
  message: z.string().optional(),
  wording: z.string().optional(),
});
export type ObActionResp = z.infer<typeof ObActionRespSchema>;

/** 应答 data 的提取类型（looseObject 透传面经 z.infer 提取，不手抄 unknown 字面） */
export type ObRespData = z.infer<typeof ObActionRespSchema>["data"];

/** get_login_info 产物（verifyCredential / 连接核对） */
export const ObLoginInfoSchema = z.looseObject({
  user_id: z.union([z.string(), z.number()]),
  nickname: z.string().optional(),
});
export type ObLoginInfo = z.infer<typeof ObLoginInfoSchema>;

/** send_*_msg 产物（发送侧只消费 message_id；字符串形态容错） */
export const ObMessageIdResultSchema = z.looseObject({
  message_id: z.union([z.string(), z.number()]),
});

/** get_stranger_info 产物（私聊昵称富化；只消费 nickname；查询无果时实现回 data null → 走失败分支不注入） */
export const ObStrangerInfoResultSchema = z.looseObject({
  nickname: z.string(),
});

/** get_forward_msg 应答单节点（合并转发子消息）：sender + message 段数组（形状随实现，
 *  SnowLuma/NapCat 给 messages[]，每条含 sender/time/message 段），content 为部分实现的段数组/JSON 串别名。 */
export const ObForwardNodeSchema = z.looseObject({
  time: z.number().optional(),
  sender: ObSenderSchema.optional(),
  message: z.array(ObSegmentSchema).optional(),
  content: z.union([z.array(ObSegmentSchema), z.string()]).optional(),
});
export type ObForwardNode = z.infer<typeof ObForwardNodeSchema>;

/** get_forward_msg 应答 data：节点列表多名容错（messages / message / nodes）。 */
export const ObForwardResultSchema = z.looseObject({
  messages: z.array(ObForwardNodeSchema).optional(),
  message: z.array(ObForwardNodeSchema).optional(),
  nodes: z.array(ObForwardNodeSchema).optional(),
});
export type ObForwardResult = z.infer<typeof ObForwardResultSchema>;

/** forward 消息段的 data：id（拉取锚，id/message_id 双名容错）+ resolved（实例层拉回的节点，
 *  供 parser 摊成 records）。解析/回填都过此 schema，避免裸字典。 */
export const ForwardSegDataSchema = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  message_id: z.union([z.string(), z.number()]).optional(),
  resolved: z.array(ObForwardNodeSchema).optional(),
});
export type ForwardSegData = z.infer<typeof ForwardSegDataSchema>;

/** 无产物动作（delete_msg 等）的应答 data：标准为 null，容错空对象/缺失 */
export const ObUnitResultSchema = z.union([
  z.looseObject({}),
  z.null(),
  z.undefined(),
]);

/** 上行载荷信封（OnebotInboundPayload）：core ingest 按 platform 字段路由到
 * normalize/onebot parser。事件本体结构已在实例入口过 ObEventSchema——信封
 * 再验一次（plugin.normalize 头部 safeParse 入口，形状违规 warn 丢弃）。 */
export interface OnebotInboundPayload {
  platform: "onebot";
  event: ObEvent;
}

export const OnebotInboundPayloadSchema = z.looseObject({
  platform: z.literal("onebot"),
  event: ObEventSchema,
});

// ---------------------------------------------------------------------------
// 出站段（动作参数形态）：判别联合，键精确（无 unknown 面）。
// voice 出站用 OneBot 的 record 段；file 段带 name（部分实现必填）。
// file 值域：base64://<b64> 或 http(s) URL（OneBot file 参数标准形态）。
// ---------------------------------------------------------------------------

export type ObOutSegment =
  | { type: "text"; data: { text: string } }
  | { type: "at"; data: { qq: string } }
  | { type: "reply"; data: { id: string | number } }
  | { type: "image"; data: { file: string } }
  | { type: "record"; data: { file: string } }
  | { type: "video"; data: { file: string } }
  | { type: "file"; data: { file: string; name?: string } }
  | {
      type: "node";
      data: {
        user_id?: string | number;
        nickname?: string;
        content?: ObOutSegment[];
      };
    };

/** 动作 params 值域（JSON 可序列化的具体联合；禁万能字典） */
export type ObParams = Record<
  string,
  string | number | boolean | ObOutSegment[] | undefined
>;

/** id 参数归一：纯数字串转 Number（标准 int64 路径），其他（如字符串 uid 实现）原样 */
export function obIdParam(id: string | number): string | number {
  if (typeof id === "number") return id;
  return /^-?\d+$/.test(id) ? Number(id) : id;
}

/** 入站 id 归一：统一字符串（入库/比较口径） */
export function obIdStr(id: string | number | undefined): string {
  return id === undefined ? "" : String(id);
}

/** CQ 码解析（message 为字符串形态时）：[CQ:type,k=v,...] → 段数组。
 * v1 只处理转义文本与常见段类型（at/image/record/video/file/reply/forward/face）；
 * 未知类型保留为占位段（parser 忽略），不丢纯文本。 */
export function parseCqMessage(raw: string): ObSegment[] {
  const out: ObSegment[] = [];
  let textBuf = "";
  const re = /\[CQ:([a-zA-Z]+)((?:,[^\],[=]+=[^\]]*)?)\]/g;
  let last = 0;
  for (const m of raw.matchAll(re)) {
    textBuf += raw.slice(last, m.index);
    last = m.index + m[0].length;
    if (textBuf !== "") {
      out.push({ type: "text", data: { text: textBuf } });
      textBuf = "";
    }
    const type = m[1]!;
    const data: Record<string, string> = {};
    for (const kv of (m[2] ?? "").split(",")) {
      const eq = kv.indexOf("=");
      if (eq <= 0) continue;
      const k = kv.slice(0, eq).trim();
      const v = kv.slice(eq + 1);
      if (k !== "") data[k] = v;
    }
    out.push({ type, data });
  }
  textBuf += raw.slice(last);
  if (textBuf !== "") out.push({ type: "text", data: { text: textBuf } });
  return out;
}
