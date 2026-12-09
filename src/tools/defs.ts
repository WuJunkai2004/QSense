// MCP 工具面定义：以「人类操作 IM」为隐喻组织——
//   列表层 list_all/list_new（消息列表视角；list_all 的 type 参数作结果过滤）→
//   读取层 get_new/browse/search/get_records/get_media（会话侧别由 id 自动探测，
//   repo.detectSessionKind）→
//   信息层 get_info（群信息/群友名册/单聊对象）→
//   写工具 send/send_media/send_file/request_upload/recall（双重门禁）。
// 基座工具面 13 个：send_file 仅在平台插件 caps.media.file=true 时进 tools/list
// （mcp.ts 按 caps 过滤，硬约束 #5「能力即契约」；其余 12 个恒定）；注册、token 轮换、
// 已读水位与整群删除属于管理面，不经 MCP 暴露。
// `get_records` 暂保留（记录展开合并进 browse/search 属后续架构调整）。
// quota 等平台扩展工具由连接器声明，经 ToolRouter 在 MCP 层聚合。
// 写工具经 Sender 调用官方 API：发送总开关开启且目标群在 allow_groups 内才生效，否则硬拒绝。
// 多机器人采用 token 绑定：一个 agent_token 只属于一个 bot，绑定关系在 HTTP Bearer 鉴权时完成。
//
// 模型可见文案纪律（2026-12-06 用户裁决）——description / inputSchema 属性描述 / run 内的报错与
// 输出提示都面向调用方模型，一律英文（口径同 docs.ts：面向机器的正文英文，代码注释仍中文）：
//   1. 能力即契约：工具在 tools/list 里即可用。不写权限、开关、默认状态、部署配置——不能用的
//      工具不列出，或调用时报错（报错自带原因）。
//   2. 只陈述事实，不下指令：不写「请继续取完」「可先调 X」「请勿重试」这类工作流指令，改为
//      给出调用方做决策所需的事实（has_more 的含义、读位置会前移、发送不幂等）；工具间的分工
//      说明（如「已读的历史用 browse」）属适用范围，可以写。
//   3. 基座工具只写四平台恒真的内容：QQ 官方的被动窗口/额度/人工审核/markdown 等平台事实不进
//      基座描述——归宿是平台页 /llms/platforms/{id}.md 与连接器自己写的报错。
//   4. 词汇中立：无隐喻、无内部黑话（宿主/控制平面/幂等账本/水位/名册/门禁/侧别/硬拒绝）、
//      无括号标签、无设计理由。
//   5. 输出必须写明：MCP 侧无 outputSchema，描述是返回字段的唯一权威。
//   6. 两层结构（渐进式披露；度 = 仅凭「签名 + 首行」能否选对工具并做出正确调用）：
//      首行 = 用途 + 与兄弟工具的分工 + 不可撤销的副作用，目标 ≤ 600 字符；其后逐行 = 解读结果所需的
//      信息（返回字段、状态词表、边界规则），不重复首行。
//      参数不写进描述：inputSchema 的属性描述就是参数文档（Code Mode 把它渲染成签名里的 JSDoc，所有
//      MCP 客户端都随描述一起下发），散文里再列一遍是纯重复（2026-12-06 用户裁决）。
//      依据：OpenCode Code Mode 内联目录对非置顶工具只显示「签名 + 描述首行」（上限 2000 字符，见其
//      packages/core/src/codemode/catalog.ts 的 unpinnedSuffix），正文只有模型主动 search 才看得到，且截断
//      无声——所以首行末尾指向正文。
//      禁任何中途折行（整行可 grep）。源码形态 = 逐行字面量数组 .join("\n")（禁跨行模板字面量：
//      type-audit 按行剥离字符串，跨行模板的正文行会被当代码扫描，英文单词 unknown 等被误计为标注）。
// 共享事实（ID_DESC / MESSAGE_FIELDS / SEND_STATUS）写成常量插值进各工具，保证每个工具自洽
// （不依赖 MCP instructions——并非所有客户端都读）。工具结果为紧凑 JSON（线路层契约，对原样
// 透传的客户端有效；Code Mode 会把 JSON 文本解析后重新序列化，对它无感）。
//
// defineTool 是工具面的控制反转工厂：每工具用 zod 入参 schema 生成类型化 run，
// 统一 ToolDef 面只接收 JSON 文本。inputSchema 是 MCP 协议面的 JSON Schema 声明；
// 输出为逐工具具体 interface，整体序列化为 MCP text 块。错误分层：JSON 语法错误、
// schema 形状违规、业务检查失败（ToolError）各自返回可操作文案。

import type { BotRegistry } from "../bots";
import type { Sender, SendResult } from "../sender";
import { sniffImageMime } from "../assets";
import { synthesizeSpeech } from "../tts";
import type { MemberRow, MsgRow, Repo } from "../store/repo";
import {
  ArkCardSchema,
  AttachmentSchema,
  MentionSchema,
  QuoteSchema,
  formatZodIssues,
  type ArkCard,
  type JsonSchema,
  type NormalizedAttachment,
} from "@qsense/connector-sdk";
import { parseJsonWith } from "@qsense/connector-sdk";
import { z } from "zod";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";

/** 图像内容块（MCP content）：多模态客户端会作为真实图像喂给模型 */
export interface ImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export type ContentBlock = ImageBlock | { type: "text"; text: string };

/**
 * get_media 的返回：runTool 特判转为 [图像块, 文本块] 的 MCP content，
 * 与普通 JSON 返回（整体序列化成单个 text 块）区分。
 */
export class MediaResult {
  constructor(
    readonly image: { data: string; mimeType: string },
    readonly text: string,
  ) {}
}

/** 工具参数错误：消息必须可操作（告诉调用方怎么改） */
export class ToolError extends Error {}

// —— 工具输出形状（整体 JSON.stringify 进 MCP text 块；字段集逐工具异构）——

/** 消息条目输出（get_new/browse/search 共用；无会话回显——id 是 agent 刚传的参数）。
 *  author 只给 id/name 与 self：群身份（owner/admin/member）不进消息流——它是「某人在某群」
 *  的属性，同一人在不同群各不相同，逐条携带会让模型建出串味的用户画像（要用走 get_info 名册）。 */
interface MessageOut {
  msg_id: string;
  ts: string | null;
  author: { id: string | null; name: string | null; self?: true };
  content: string | null;
  quote_msg?: {
    id: string | null;
    msg_id: string | null;
    content: string;
    attachments?: NormalizedAttachment[];
  };
  records_count?: number;
  mentions?: Array<{ id: string; name?: string }>;
  attachments?: NormalizedAttachment[];
  ark?: ArkCard;
}

/** 聊天记录子消息输出（get_records；ord/depth 拍平序） */
interface RecordItemOut {
  ord: number;
  depth: number;
  author: { id: string | null; name: string | null };
  ts: string | null;
  text: string | null;
  quote_msg?: { id: string | null; msg_id: string | null; content: string };
  attachments?: NormalizedAttachment[];
}

/** 会话列表输出（list_all/list_new 共用 envelope；恒按 last_msg_ts 倒序） */
interface ConversationItem {
  type: "chat" | "group";
  id: string;
  unread: number;
  last_msg_ts: string | null;
}

interface ConversationsOut {
  conversations: ConversationItem[];
  count: number;
}

/** 群成员输出（get_info） */
interface MemberInfoOut {
  member_id: string;
  name: string;
  role: string | null;
  first_seen: string;
  last_seen: string;
  msg_count: number;
}

/** 群信息与群友名册（get_info：群 id，未指定 member_id） */
interface GroupInfoOut {
  type: "group";
  id: string;
  full_msg_enabled: boolean;
  member_count: number;
  members: MemberInfoOut[];
  members_has_more: boolean;
}

/** 指定群成员（get_info：群 id + member_id） */
interface MemberInfoResultOut {
  type: "member";
  group_id: string;
  member: MemberInfoOut;
}

/** 单聊对象信息（get_info：单聊 id） */
interface ChatInfoOut {
  type: "chat";
  id: string;
  user: {
    id: string;
    name: string;
    first_seen: string;
    last_seen: string;
    msg_count: number;
  };
}

type GetInfoOut = GroupInfoOut | MemberInfoResultOut | ChatInfoOut;

/** 消息列表输出（get_new/browse/search 信封） */
interface MessageListOut {
  messages: MessageOut[];
  count: number;
  has_more: boolean;
}

/** 聊天记录展开输出（get_records） */
interface RecordsOut {
  msg_id: string;
  count: number;
  records: RecordItemOut[];
}

/** 上传票据输出（request_upload：三步流程的第一步） */
interface UploadTicketOut {
  upload_url: string;
  method: string;
  asset_id: string;
  expires_in: number;
  curl: string;
  next: string;
}

/** 撤回输出（recall） */
interface RecallOut {
  recalled: string;
}

/** 工具 JSON 输出闭集联合；新增输出形状必须在此登记 */
type ToolRunOut =
  | ConversationsOut
  | GetInfoOut
  | MessageListOut
  | RecordsOut
  | UploadTicketOut
  | SendResult
  | RecallOut;

export interface ToolContext {
  repo: Repo;
  /** 发送器：写工具必需；缺省=发送功能未装配，硬拒绝 */
  sender?: Sender;
  /** 机器人注册表（bots 表域层：注册/轮换/白名单） */
  bots?: BotRegistry;
  /** 本请求 Bearer token 绑定的 bot（一个 token 只属一个 bot）；缺省=未认证 */
  botId?: string;
  /** 资产存储（request_upload 票据签发 / send_media asset: 引用）；缺省=未装配 */
  assets?: import("../assets").AssetStore;
  /** TTS 合成依赖（fetch 注入，测试用）；缺省=直连 OpenAI 兼容服务 */
  ttsDeps?: import("../tts").TtsDeps;
  /** 本请求的服务 base URL（http://<Host>，upload_url 拼接用）；缺省=相对路径 */
  baseUrl?: string;
  /** 本请求绑定的 bot 的 agent_token（票据密钥）；缺省=未认证 */
  agentToken?: string;
}

/** 统一分发面（非泛型）：core 只喂 JSON 文本，args 类型在 defineTool 闭包内绑定 */
interface ToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  call(rawArgs: string | undefined, ctx: ToolContext): Promise<ToolCallResult>;
}

/**
 * 基座工具工厂（与 SDK pluginTool 同型）：每工具用 zod 入参 schema 生成类型化
 * run。A 在工厂闭包内绑定，调用面只接收 JSON 文本，core 不经手具体 args 类型。
 * 错误分层：JSON 语法错误 → 专属文案（不回显原文）；schema 形状违规 → isError +
 * formatZodIssues（点名字段路径）；run 内业务检查 → ToolError 文案原样透传。
 */
function defineTool<A>(decl: {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  argsSchema: z.ZodType<A>;
  run(
    args: A,
    ctx: ToolContext,
  ): ToolRunOut | MediaResult | Promise<ToolRunOut | MediaResult>;
}): ToolDef {
  return {
    name: decl.name,
    description: decl.description,
    inputSchema: decl.inputSchema,
    call: async (rawArgs, ctx) => {
      let args: A;
      try {
        // 无参调用（arguments undefined）按空对象进校验——由 argsSchema 判定是否合法
        const raw = rawArgs === undefined ? {} : JSON.parse(rawArgs);
        const gate = decl.argsSchema.safeParse(raw);
        if (!gate.success) {
          return {
            isError: true,
            text: `Invalid arguments for ${decl.name}: ${formatZodIssues(gate.error, "args")}`,
          };
        }
        args = gate.data;
      } catch (e) {
        // JSON.parse 抛错（语法坏）≠ schema 形状违规：单独文案（不回显原文）
        return {
          isError: true,
          text: `Arguments of ${decl.name} are not valid JSON (${e instanceof Error ? e.message : String(e)}).`,
        };
      }
      try {
        const payload = await decl.run(args, ctx);
        if (payload instanceof MediaResult) {
          return {
            text: payload.text,
            content: [
              {
                type: "image",
                data: payload.image.data,
                mimeType: payload.image.mimeType,
              },
              { type: "text", text: payload.text },
            ],
          };
        }
        // 紧凑 JSON：缩进对模型是纯空白 token（输出字段含义由工具描述交代）
        return { text: JSON.stringify(payload) };
      } catch (e) {
        if (e instanceof ToolError) {
          return { isError: true, text: e.message };
        }
        return {
          isError: true,
          text: `Tool execution failed: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
    },
  };
}

// —— 参数校验（schema 声明结构 + handler 业务检查，错误可操作） ——

/** 必填字符串（schema 声明面）：缺失/非字符串/trim 空串 → 可操作文案 */
function requiredStr(key: string) {
  const msg = `Parameter "${key}" is required and must be a non-empty string.`;
  return z
    .string({ error: msg })
    .transform((s) => s.trim())
    .refine((s) => s !== "", msg);
}

/** 可选字符串归一（handler 侧）：trim；空串/null → undefined */
function optStrArg(v: string | null | undefined): string | undefined {
  const t = v?.trim();
  return t === undefined || t === "" ? undefined : t;
}

/** 必填字符串运行时校验（业务序检查用——如 resolveSession 的更名提示优先于缺参报错） */
function requiredStrValue(v: string | null | undefined, key: string): string {
  const t = typeof v === "string" ? v.trim() : "";
  if (t === "") {
    throw new ToolError(
      `Parameter "${key}" is required and must be a non-empty string.`,
    );
  }
  return t;
}

/** 可选整数 wire 容错面：数字或数字串皆可（LLM 客户端礼貌容错），转换/范围归 intArg */
const intWire = z.union([z.number(), z.string()]).nullish();

/** 可选整数（handler 侧）：空/缺省→fallback；越界/非整数→ToolError */
function intArg(
  v: number | string | null | undefined,
  key: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (v === undefined || v === null || v === "") return fallback;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ToolError(
      `Parameter "${key}" must be an integer from ${min} to ${max} (received ${String(v)}).`,
    );
  }
  return n;
}

/** 会话类型过滤（schema 声明面）：词表外 → 可操作文案 */
const typeArgSchema = z.enum(["chat", "group", "all"], {
  error: (iss) =>
    `Parameter "type" must be one of chat, group, all (received ${String(iss.input)}).`,
});

/** 锚点方向（schema 声明面）：词表外 → 可操作文案 */
const modeArgSchema = z.enum(["before", "after", "around"], {
  error: (iss) =>
    `Parameter "mode" must be one of before, after, around (received ${String(iss.input)}).`,
});

/** 会话工具公共入参（id 必填性归 resolveSession——更名提示须优先于缺参报错） */
const sessionArgs = {
  id: z.string().nullish(),
  group: z.string().nullish(),
};

/**
 * bot 解析：token 绑定制——一个 agent_token 只属于一个 bot，工具作用域即该 bot。
 * 工具不接收 bot 参数，绑定关系在 HTTP Bearer 鉴权层完成。
 */
function resolveBotId(ctx: ToolContext): string {
  if (ctx.botId === undefined) {
    throw new ToolError(
      "This token is not bound to any bot; connect to /mcp with the agent_token returned at registration.",
    );
  }
  return ctx.botId;
}

/** 写工具取发送器；未装配=双重门禁未开，硬拒绝（不发任何请求） */
function requireSender(ctx: ToolContext): Sender {
  if (ctx.sender === undefined) {
    throw new Error(
      "Sending is not available: this server has no sender configured.",
    );
  }
  return ctx.sender;
}

/** SendResult 只向模型返回有用字段。channel（被动|主动）与 msg_seq 属于 core
 * 记账内务，模型无法据此做决策；人类调试面在 WebUI sends 列表。保留 status：
 * pending_audit（勿重发）/ downgraded / replayed 会影响 AI 的下一步行动。 */
function sendResultForModel(
  r: SendResult,
): Pick<SendResult, "status" | "provider_msg_id" | "detail"> {
  return {
    status: r.status,
    ...(r.provider_msg_id !== undefined
      ? { provider_msg_id: r.provider_msg_id }
      : {}),
    ...(r.detail !== undefined ? { detail: r.detail } : {}),
  };
}

// —— ID 缩写（输出压缩 + 入参反解）：全体已知用户/群 id 的唯一偶数前缀 ——

/** 输出面 id 缩写（非空身份：会话/成员 id 恒存在）；宇宙外 id 原样全量 */
function abbrOf(repo: Repo, botId: string, id: string): string {
  return repo.abbrIndexOf(botId).abbrev(id);
}

/** 输出面 id 缩写（可空身份：author/quote 等可缺失）；宇宙外 id 原样全量，null 透传 */
function abbrId(repo: Repo, botId: string, id: string | null): string | null {
  return id === null ? null : abbrOf(repo, botId, id);
}

/**
 * 入参 id 反解（缩写 → 全量 openid）：精确命中优先直通；唯一前缀次之（缩写反解）；
 * 多义报可操作错误（列候选）；无命中原样透传——存量 id 可能不在缩写宇宙内，
 * 交由既有业务检查报错（透传全量 id 的语义不变）。
 */
function resolveKnownId(
  ctx: ToolContext,
  botId: string,
  input: string,
  what: string,
): string {
  const idx = ctx.repo.abbrIndexOf(botId);
  if (idx.hasExact(input)) return input;
  const matches = idx.byPrefix(input);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    const sample = matches
      .slice(0, 5)
      .map((m) => idx.abbrev(m))
      .join(", ");
    throw new ToolError(
      `Ambiguous ${what} "${input}": it matches ${matches.length} known ids (${sample}${matches.length > 5 ? ", …" : ""}). Use a longer prefix or the full id.`,
    );
  }
  return input;
}

// —— 行 → 输出形状：无任何会话回显（id 是 agent 刚传的参数，不再 echo）；
// 引用命中缓存时以 quote_msg 结构化字段呈现（content 只留本条正文，防被引原文混入）；
// 不含 raw_json/elements_json（content 已含展开文本）；bot 自发消息落库 direction=1（官方不回推，
// 发送侧本地补记），历史层（browse/search/get_records）据此标 author.self=true；
// 增量层（get_new 拉取与 list_new 未读）不含自发行——自己刚发的不是「新消息」（回声，真机踩过）——

function msgOut(repo: Repo, botId: string, row: MsgRow): MessageOut {
  // author.name 一律取 users 表当前昵称（改名后历史消息同步展示新名）；行内快照兜底
  const authorName =
    (row.author_openid !== null
      ? repo.userNameOf(botId, row.author_openid)
      : null) ?? row.author_name;
  const out: MessageOut = {
    msg_id: row.msg_id,
    ts: row.ts !== null ? new Date(row.ts).toISOString() : null,
    author: {
      id: abbrId(repo, botId, row.author_openid),
      name: authorName,
    },
    content: row.content,
  };
  // 自己说的话（direction=1 补记）：只加 self 标记，不携带群身份
  if (Number(row.direction) === 1) out.author.self = true;
  const quote = repo.quoteOf(row);
  if (quote !== null) {
    out.quote_msg = {
      id: abbrId(repo, botId, quote.id),
      msg_id: quote.msgId,
      content: quote.body,
      ...(quote.attachments !== undefined
        ? { attachments: quote.attachments.map(compactInlineUrl) }
        : {}),
    };
  }
  if (row.records_count > 0) out.records_count = row.records_count;
  if (row.mentions_json) {
    // mentions_json 用 SDK MentionSchema 解析（入库源即该形状）；坏档按缺失处理
    const m = parseJsonWith(z.array(MentionSchema), row.mentions_json);
    if (m !== null) {
      // mention 矫正：官方 username 是群昵称（一人多群昵称必混乱），一律以 users QQ 昵称为准
      out.mentions = m.map((mm) => {
        const name = repo.userNameOf(botId, mm.id) ?? mm.name;
        const id = abbrOf(repo, botId, mm.id);
        return name !== undefined ? { id, name } : { id };
      });
    }
  }
  if (row.attachments_json)
    out.attachments = compactAttachments(row.attachments_json);
  if (row.ark_json)
    out.ark = parseJsonWith(ArkCardSchema, row.ark_json) ?? undefined;
  return out;
}

/**
 * 内联 data:URL 附件（摄取期富化的图：微信 CDN 解密图 / Telegram 缩略图）的 base64 载荷
 * **不回显进工具输出**——agent 经 get_media 取图像块，回显只会把 browse/get_new 的
 * 输出撑爆上下文（微信内联中图单张可达 MB 级）。url 换成带体积的占位说明；库列不动
 * （WebUI 聊天窗仍直接用 attachments_json 内联渲染）。
 */
function compactInlineUrl(att: NormalizedAttachment): NormalizedAttachment {
  const url = att.url;
  if (!url.startsWith("data:")) return att;
  const comma = url.indexOf(",");
  if (comma < 0) return att;
  const meta = url.slice(5, comma); // 形如 image/jpeg;base64
  const bytes = Math.round(((url.length - comma - 1) * 3) / 4);
  const size =
    bytes >= 1024 * 1024
      ? `${(bytes / 1024 / 1024).toFixed(1)}MB`
      : `${Math.max(1, Math.round(bytes / 1024))}KB`;
  return {
    ...att,
    url: `data:${meta},[inline image ${size}, available through get_media]`,
  };
}

/** attachments_json 列解析（SDK AttachmentSchema 把关；坏档按缺失=[]） */
function attachmentsOf(raw: string): NormalizedAttachment[] {
  return parseJsonWith(z.array(AttachmentSchema), raw) ?? [];
}

/** attachments_json 列 → 工具输出形状（逐项压缩内联 data:URL） */
function compactAttachments(raw: string): NormalizedAttachment[] {
  return attachmentsOf(raw).map(compactInlineUrl);
}

function rowsOut(
  repo: Repo,
  botId: string,
  _kind: "group" | "chat",
  _scopeId: string,
  rows: MsgRow[],
): MessageOut[] {
  return rows.map((r) => msgOut(repo, botId, r));
}

function isoTs(ts: number | null | undefined): string | null {
  return ts !== null && ts !== undefined
    ? new Date(Number(ts)).toISOString()
    : null;
}

/**
 * 会话标识取参（全工具面统一）：参数名 id 与 list_all/list_new 返回的
 * conversations[].id 对齐。传入兼容名 group 时返回可操作提示；该提示优先于缺参
 * 报错，因此 id 在 resolveSession 内做运行时校验，不设为 schema 必填字段。
 */
function resolveSession(
  ctx: ToolContext,
  args: { id?: string | null; group?: string | null },
): { botId: string; scopeId: string; kind: "group" | "chat" } {
  const botId = resolveBotId(ctx);
  const legacy = optStrArg(args.group);
  if (legacy !== undefined) {
    throw new ToolError('Parameter "group" has been renamed to "id".');
  }
  const scopeId = resolveKnownId(
    ctx,
    botId,
    requiredStrValue(args.id, "id"),
    "conversation id",
  );
  return { botId, scopeId, kind: detectKind(ctx, botId, scopeId) };
}

/** 私聊会话的已读水位键（与 listChatConversations 的未读统计一致） */
function cursorKeyOf(kind: "group" | "chat", scopeId: string): string {
  return kind === "chat" ? `c2c:${scopeId}` : scopeId;
}

/**
 * 会话侧别自动探测：id 来自 list_all/list_new，工具无需再接收 type 参数。
 * 权威源是 sessions 显式注册表，不依赖「群与用户 openid 命名空间互斥」的平台
 * 假设；注册表未命中时走缓存/白名单兜底，均未命中返回可操作错误。
 */
function detectKind(
  ctx: ToolContext,
  botId: string,
  id: string,
): "group" | "chat" {
  const probed = ctx.repo.detectSessionKind(botId, id);
  if (probed === "chat") return "chat";
  if (probed === "group") return "group";
  // 缓存均无 → 白名单兜底（白名单内的群可无缓存直接主动发）
  if (ctx.bots?.allowGroupsOf(botId).includes(id)) return "group";
  throw new ToolError(
    `Unknown conversation ${id}: it is neither a known group nor a private chat with stored messages.`,
  );
}

/** 会话三元组一站式解析的兄弟入口：仅解析 botId + id（侧别由调用方按需探测） */
function anchorOf(
  ctx: ToolContext,
  botId: string,
  kind: "group" | "chat",
  scopeId: string,
  msgId: string,
): MsgRow {
  const hit = ctx.repo.getMessageByMsgId(botId, kind, scopeId, msgId);
  if (hit !== null) return hit;
  throw new ToolError(`Message ${msgId} was not found in this conversation.`);
}

/**
 * 会话列表统一输出（list_all/list_new 共用 envelope）：
 * 条目形状 { type, id, unread, last_msg_ts }，恒按 last_msg_ts 倒序（null 最后）。
 */
function conversationsOut(
  ctx: ToolContext,
  type: "chat" | "group" | "all",
  onlyNew: boolean,
): ConversationsOut {
  const botId = resolveBotId(ctx);
  const items: ConversationItem[] = [];
  for (const c of ctx.repo.listConversations(botId)) {
    if (type !== "all" && c.scope !== type) continue;
    items.push({
      type: c.scope,
      id: abbrOf(ctx.repo, botId, c.scopeId),
      unread: c.unread,
      last_msg_ts: isoTs(c.last_ts),
    });
  }
  const list = onlyNew ? items.filter((i) => i.unread > 0) : items;
  list.sort((a, b) =>
    String(b.last_msg_ts ?? "").localeCompare(String(a.last_msg_ts ?? "")),
  );
  return { conversations: list, count: list.length };
}

// —— 工具集（每工具：zod 入参 schema → 类型化 run；描述与 inputSchema 是
//    MCP 协议面对外契约，改动须同步 test/mcp.test.ts 名单断言与 README） ——

// —— 模型可见共享文案：插值进各工具，保证每个工具在 tools/list 里自洽。逐行字面量，禁中途折行 ——

/** 会话 id 入参说明（全部会话工具共用） */
const ID_DESC =
  "Conversation id: a group id or private-chat id as returned by list_all. Abbreviated and full forms are both accepted.";

/** quote_msg_id 入参说明（send / send_media 共用；send_file 不支持引用——
 *  snowluma 的 file 段与 reply 段组合实测不渲染文件卡片，2026-12-07 用户裁决） */
const QUOTE_DESC =
  "Optional. A message of this conversation, by its msg_id; the new message is shown as a reply to it.";

/** 消息对象字段说明（get_new / browse / search 共用） */
const MESSAGE_FIELDS =
  "Each message has: msg_id; ts (ISO 8601); author {id, name, self?}, where self is true for messages sent by this bot; content, the text of the message, where ![附件n] stands for the n-th attachment and [聊天记录·N条] for a forwarded chat record of N messages; and, when present, quote_msg {id, msg_id, content} for a reply (the author id, msg_id and first line, up to 50 characters, of the quoted message), mentions [{id, name?}], attachments [{kind, url, filename?, content_type?, width?, height?, size?, duration?}], records_count (forwarded chat record; expand with get_records) and ark (platform card data).";

/** 发送结果 status 词表（send / send_media / send_file 共用） */
const SEND_STATUS =
  'status is "sent" when the platform accepted the message and provider_msg_id is its id for it; "replayed" when an identical reply had already been delivered and nothing was sent again; "downgraded" when the message was sent as plain text because the platform rejected its formatting (detail says why); "pending_audit" when the platform accepted the message but holds it for review, so it is not visible yet.';

export const TOOLS: ToolDef[] = [
  defineTool({
    name: "list_all",
    description: [
      `Lists every conversation this bot has seen (groups and private chats) with unread count and latest-message time, most recent first. This is where the conversation ids used by the other tools come from; list_new shows only conversations with unread messages. Return fields are described in the rest of this description.`,
      `A group is listed once it is registered for this bot; a private chat once it has at least one stored message. unread is the number of received messages not yet returned by get_new.`,
      `Returns { conversations: [{ type, id, unread, last_msg_ts }], count }, with type "group" or "chat" and timestamps in ISO 8601 format.`,
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["chat", "group", "all"],
          description:
            'Restricts the result to private chats ("chat"), groups ("group"), or both ("all", the default).',
        },
      },
    },
    argsSchema: z.object({ type: typeArgSchema.default("all") }),
    run: (args, ctx) => conversationsOut(ctx, args.type, false),
  }),
  defineTool({
    name: "list_new",
    description:
      "Lists only the conversations that have unread messages (unread > 0), most recent first, with the same fields and order as list_all.",
    inputSchema: { type: "object", properties: {} },
    argsSchema: z.object({}),
    run: (_args, ctx) => conversationsOut(ctx, "all", true),
  }),
  defineTool({
    name: "get_info",
    description: [
      `Returns information about a conversation or about one member of a group. Return shapes are described in the rest of this description.`,
      `For a group: { type: "group", id, full_msg_enabled, member_count, members, members_has_more }. members holds up to limit of the group's known members, most active first, each as { member_id, name, role, first_seen, last_seen, msg_count }; member_count is the total number of known members and members_has_more tells whether the list was cut. role is the member's platform role in the group when known; full_msg_enabled tells whether the bot receives all messages of the group.`,
      `For a private chat: { type: "chat", id, user: { id, name, first_seen, last_seen, msg_count } } describing the other user.`,
      `With member_id: { type: "member", group_id, member } describing that single group member.`,
      `msg_count is the number of messages the bot has observed from that member in this group, or from that user in any conversation. Members and users are known only from messages the bot has observed, not from a platform directory, so the roster may be incomplete. Timestamps are ISO 8601.`,
    ].join("\n"),
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: ID_DESC,
        },
        member_id: {
          type: "string",
          description:
            "A member of the group, by member_id as returned in members (abbreviated or full form). Group conversations only.",
        },
        limit: {
          type: "number",
          description:
            "Maximum number of members to return, 1-500 (default 100).",
        },
      },
    },
    argsSchema: z.object({
      ...sessionArgs,
      member_id: z.string().nullish(),
      limit: intWire,
    }),
    run: (args, ctx) => {
      const { botId, scopeId, kind } = resolveSession(ctx, args);
      const memberIdRaw = optStrArg(args.member_id);
      const memberId =
        memberIdRaw !== undefined
          ? resolveKnownId(ctx, botId, memberIdRaw, "member id")
          : undefined;
      if (kind === "chat") {
        if (memberId !== undefined) {
          throw new ToolError(
            `${scopeId} is a private chat and has no member roster; omit member_id to get the user's profile.`,
          );
        }
        const user = ctx.repo.userInfoOf(botId, scopeId);
        if (user === null) {
          throw new ToolError(`No user profile is stored for ${scopeId}.`);
        }
        return {
          type: "chat",
          id: abbrOf(ctx.repo, botId, scopeId),
          user: {
            id: abbrOf(ctx.repo, botId, user.openid),
            name: user.name,
            first_seen: new Date(user.first_seen).toISOString(),
            last_seen: new Date(user.last_seen).toISOString(),
            msg_count: user.msg_count,
          },
        };
      }
      const group = ctx.repo
        .listGroups(botId)
        .find((g) => g.group_openid === scopeId);
      if (group === undefined) {
        throw new ToolError(`No group information is stored for ${scopeId}.`);
      }
      const memberOut = (m: MemberRow): MemberInfoOut => ({
        member_id: abbrOf(ctx.repo, botId, m.member_openid),
        name: m.username,
        role: m.member_role,
        first_seen: new Date(m.first_seen).toISOString(),
        last_seen: new Date(m.last_seen).toISOString(),
        msg_count: m.msg_count,
      });
      if (memberId !== undefined) {
        const member = ctx.repo.memberOf(botId, scopeId, memberId);
        if (member === null) {
          throw new ToolError(
            `Member ${memberId} is not in the roster of group ${scopeId}.`,
          );
        }
        return {
          type: "member",
          group_id: abbrOf(ctx.repo, botId, scopeId),
          member: memberOut(member),
        };
      }
      const limit = intArg(args.limit, "limit", 1, 500, 100);
      const members = ctx.repo
        .listMembers(botId, scopeId, limit)
        .map(memberOut);
      return {
        type: "group",
        id: abbrOf(ctx.repo, botId, scopeId),
        full_msg_enabled: group.full_msg_enabled === 1,
        member_count: group.member_count,
        members,
        members_has_more: group.member_count > members.length,
      };
    },
  }),
  defineTool({
    name: "get_new",
    description: [
      `Returns the messages received in a conversation after its read position, oldest first, and advances that position: they are not returned again and the unread count decreases. For messages that were already read use browse. Return fields are described in the rest of this description.`,
      `Messages sent by this bot are not included; they appear in browse and search with author.self = true. browse reads history without moving the read position.`,
      `Returns { messages, count, has_more }. has_more is true when count equals limit, meaning later messages may remain.`,
      MESSAGE_FIELDS,
    ].join("\n"),
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: ID_DESC,
        },
        limit: {
          type: "number",
          description:
            "Maximum number of messages to return, 1-500 (default 100).",
        },
      },
    },
    argsSchema: z.object({ ...sessionArgs, limit: intWire }),
    run: (args, ctx) => {
      const { botId, scopeId, kind } = resolveSession(ctx, args);
      const limit = intArg(args.limit, "limit", 1, 500, 100);
      const cursorKey = cursorKeyOf(kind, scopeId);
      const mark = ctx.repo.getCursor(botId, cursorKey);
      const after = mark === null ? 0 : Number(mark);
      const rows = ctx.repo.getMessagesAfter(
        botId,
        kind,
        scopeId,
        after,
        limit,
      );
      if (rows.length > 0) {
        ctx.repo.setCursor(
          botId,
          cursorKey,
          String(rows[rows.length - 1]!.rid),
        );
      }
      return {
        messages: rowsOut(ctx.repo, botId, kind, scopeId, rows),
        count: rows.length,
        has_more: rows.length >= limit,
      };
    },
  }),
  defineTool({
    name: "browse",
    description: [
      `Reads a conversation's stored history, including messages sent by this bot, without changing the read position. Without an anchor it returns the latest messages; with one, the context before, after or around that message. Modes and return fields are described in the rest of this description.`,
      `Without msg_id, returns the latest limit messages, oldest first.`,
      `With msg_id as the anchor: mode "before" returns up to limit messages preceding the anchor, newest first; mode "after" returns up to limit messages following it, oldest first; mode "around" returns the anchor together with up to limit - 1 messages around it, oldest first.`,
      `Returns { messages, count, has_more }. has_more is true when the returned count reached the limit of the requested range, meaning more messages may remain on that side.`,
      MESSAGE_FIELDS,
    ].join("\n"),
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: ID_DESC,
        },
        msg_id: {
          type: "string",
          description:
            "The anchor: a message of this conversation, by its msg_id. Optional.",
        },
        mode: {
          type: "string",
          enum: ["before", "after", "around"],
          description:
            'Which part of the history around the anchor to return: "before", "after" or "around". Default "before".',
        },
        limit: {
          type: "number",
          description:
            'Maximum number of messages to return, 1-100 (default 30). In mode "around" the anchor counts toward this number.',
        },
      },
    },
    argsSchema: z.object({
      ...sessionArgs,
      limit: intWire,
      msg_id: z.string().nullish(),
      mode: modeArgSchema.default("before"),
    }),
    run: (args, ctx) => {
      const { botId, scopeId, kind } = resolveSession(ctx, args);
      const limit = intArg(args.limit, "limit", 1, 100, 30);
      const repo = ctx.repo;
      const msgId = optStrArg(args.msg_id);
      if (msgId === undefined) {
        const rows = repo.browseLatest(botId, kind, scopeId, limit).reverse();
        return {
          messages: rowsOut(ctx.repo, botId, kind, scopeId, rows),
          count: rows.length,
          has_more: rows.length >= limit,
        };
      }
      const anchor = anchorOf(ctx, botId, kind, scopeId, msgId);
      const mode = args.mode;
      let rows: MsgRow[];
      let hasMore: boolean;
      if (mode === "before") {
        rows = repo.browseBefore(
          botId,
          kind,
          scopeId,
          anchor.ts ?? 0,
          anchor.rid,
          limit,
        );
        hasMore = rows.length >= limit;
      } else if (mode === "after") {
        rows = repo.browseAfter(
          botId,
          kind,
          scopeId,
          anchor.ts ?? 0,
          anchor.rid,
          limit,
        );
        hasMore = rows.length >= limit;
      } else {
        const remaining = Math.max(0, limit - 1);
        const before = Math.ceil(remaining / 2);
        const after = remaining - before;
        const around = repo.browseAround(
          botId,
          kind,
          scopeId,
          anchor,
          before,
          after,
        );
        rows = around.rows;
        hasMore = around.hasMore;
      }
      return {
        messages: rowsOut(ctx.repo, botId, kind, scopeId, rows),
        count: rows.length,
        has_more: hasMore,
      };
    },
  }),
  defineTool({
    name: "search",
    description: [
      `Searches a conversation's stored messages for a case-insensitive substring, newest first. Return fields are described in the rest of this description.`,
      `Only each message's own text is searched; text quoted by a message or contained in forwarded chat records is not.`,
      `Returns { messages, count, has_more }. has_more is true when count equals limit. There is no offset parameter, so a larger limit is the only way to see more matches.`,
      MESSAGE_FIELDS,
    ].join("\n"),
    inputSchema: {
      type: "object",
      required: ["id", "query"],
      properties: {
        id: {
          type: "string",
          description: ID_DESC,
        },
        query: {
          type: "string",
          description: "Text to look for, 1-100 characters.",
        },
        limit: {
          type: "number",
          description:
            "Maximum number of matches to return, 1-50 (default 30).",
        },
      },
    },
    argsSchema: z.object({
      ...sessionArgs,
      query: requiredStr("query"),
      limit: intWire,
    }),
    run: (args, ctx) => {
      const { botId, scopeId, kind } = resolveSession(ctx, args);
      const query = args.query;
      if ([...query].length > 100) {
        throw new ToolError(
          `Parameter "query" must be at most 100 characters (received ${[...query].length}).`,
        );
      }
      const limit = intArg(args.limit, "limit", 1, 50, 30);
      const rows = ctx.repo.searchMessages(botId, kind, scopeId, query, limit);
      return {
        messages: rowsOut(ctx.repo, botId, kind, scopeId, rows),
        count: rows.length,
        has_more: rows.length >= limit,
      };
    },
  }),
  defineTool({
    name: "get_records",
    description: [
      `Returns the messages inside a forwarded chat record: a message with records_count greater than 0, whose content is only a placeholder such as [聊天记录·N条]. Record fields are described in the rest of this description.`,
      `Returns { msg_id, count, records: [{ ord, depth, author: { id, name }, ts, text, quote_msg?, attachments? }] }. ord is the 0-based position of a message inside the record; depth is its nesting level (0 for messages directly inside it). quote_msg { id, msg_id, content } describes a message quoted inside the record, in the same form as in browse.`,
    ].join("\n"),
    inputSchema: {
      type: "object",
      required: ["id", "msg_id"],
      properties: {
        id: {
          type: "string",
          description: ID_DESC,
        },
        msg_id: {
          type: "string",
          description: "The message that holds the record, by its msg_id.",
        },
      },
    },
    argsSchema: z.object({
      ...sessionArgs,
      msg_id: requiredStr("msg_id"),
    }),
    run: (args, ctx) => {
      const { botId, scopeId, kind } = resolveSession(ctx, args);
      const anchor = anchorOf(ctx, botId, kind, scopeId, args.msg_id);
      if (anchor.records_count === 0) {
        throw new ToolError(
          `Message ${args.msg_id} is not a forwarded chat record (its records_count is 0).`,
        );
      }
      const rows = ctx.repo.getRecords(botId, kind, scopeId, args.msg_id);
      return {
        msg_id: args.msg_id,
        count: rows.length,
        records: rows.map((r): RecordItemOut => {
          const authorName =
            (r.author_openid !== null
              ? ctx.repo.userNameOf(botId, r.author_openid)
              : null) ?? r.author_name;
          const out: RecordItemOut = {
            ord: r.ord,
            depth: r.depth,
            author: {
              id: abbrId(ctx.repo, botId, r.author_openid),
              name: authorName,
            },
            ts: r.ts !== null ? new Date(r.ts).toISOString() : null,
            text: r.text,
          };
          if (r.quote_json !== null) {
            // 子行引用用 SDK QuoteSchema 解析（入库源即该形状）；坏档按缺失处理
            const q = parseJsonWith(QuoteSchema, r.quote_json);
            if (q !== null) {
              const ref = ctx.repo.resolveQuoteRef(botId, kind, scopeId, q);
              out.quote_msg = {
                id: abbrId(ctx.repo, botId, ref.id),
                msg_id: ref.msgId,
                content: ref.body,
              };
            }
          }
          if (r.attachments_json) {
            out.attachments = compactAttachments(r.attachments_json);
          }
          return out;
        }),
      };
    },
  }),
  defineTool({
    name: "get_media",
    description: [
      `Returns one image attachment of a message as an image block that vision-capable models can view directly. Only image attachments can be returned.`,
      `The image type comes from the attachment's declared MIME type, or is detected from the file bytes when undeclared. Attachments whose URL references a server-side asset (asset:<id>, as stored for media this bot sent) are read from the asset store.`,
      `The result also carries a one-line text with the attachment's file name, pixel dimensions, size and MIME type.`,
    ].join("\n"),
    inputSchema: {
      type: "object",
      required: ["id", "msg_id", "n"],
      properties: {
        id: {
          type: "string",
          description: ID_DESC,
        },
        msg_id: {
          type: "string",
          description:
            "The message that holds the attachment, by its msg_id.",
        },
        n: {
          type: "number",
          description: "Attachment number, 1-based: the n in ![附件n].",
        },
      },
    },
    argsSchema: z.object({
      ...sessionArgs,
      msg_id: requiredStr("msg_id"),
      n: intWire,
    }),
    run: async (args, ctx) => {
      const { botId, scopeId, kind } = resolveSession(ctx, args);
      const n = intArg(args.n, "n", 1, 50, 1);
      const row = anchorOf(ctx, botId, kind, scopeId, args.msg_id);
      const atts = attachmentsOf(row.attachments_json ?? "");
      const att = atts[n - 1];
      if (att === undefined) {
        throw new ToolError(
          atts.length === 0
            ? "This message has no attachments."
            : `This message has ${atts.length} attachment(s); n must be from 1 to ${atts.length}.`,
        );
      }
      const declared = att.content_type ?? "";
      if (declared !== "" && !declared.startsWith("image/")) {
        throw new ToolError(
          `Attachment ${n} is not an image (${declared}); only image attachments can be returned.`,
        );
      }
      if (att.url === "") {
        throw new ToolError(`Attachment ${n} has no URL.`);
      }
      // 取字节：asset:<id>（自发媒体补记 2026-12-09）走本地资产区直读；其余（http(s)/data:）
      // 服务端拉取（url 来自缓存库，非用户输入，无 SSRF 面）；rkey/链接有时效，过期给可操作错误
      let buf: Buffer;
      if (att.url.startsWith("asset:")) {
        const path = ctx.assets?.pathOf(att.url.slice("asset:".length).trim()) ?? null;
        if (path === null) {
          throw new ToolError(
            `Attachment ${n} refers to an asset that is no longer on disk (asset files may be cleaned up after sending).`,
          );
        }
        buf = readFileSync(path);
      } else {
        let res: Response;
        try {
          res = await fetch(att.url, { signal: AbortSignal.timeout(15_000) });
        } catch (e) {
          throw new ToolError(
            `Could not download attachment ${n} (${e instanceof Error ? e.message : String(e)}); its URL may have expired.`,
          );
        }
        if (!res.ok) {
          throw new ToolError(
            `Could not download attachment ${n} (HTTP ${res.status}); its URL may have expired.`,
          );
        }
        buf = Buffer.from(await res.arrayBuffer());
      }
      if (buf.length > 10 * 1024 * 1024) {
        throw new ToolError(
          `Attachment ${n} is too large to return (${Math.round(buf.length / 1024 / 1024)} MB; the limit is 10 MB).`,
        );
      }
      // mime：声明优先；缺失（如 URL 源补记无从得知）从字节魔数嗅探兜底
      const mimeType =
        declared !== "" ? declared : (sniffImageMime(buf) ?? "");
      if (!mimeType.startsWith("image/")) {
        throw new ToolError(
          `Attachment ${n} is not an image (${mimeType === "" ? "unknown type" : mimeType}); only image attachments can be returned.`,
        );
      }
      const meta = [
        att.filename ?? null,
        att.width !== undefined && att.height !== undefined
          ? `${att.width}x${att.height}`
          : null,
        `${Math.round(buf.length / 1024)}KB`,
        mimeType,
      ]
        .filter((s) => s !== null)
        .join(" · ");
      return new MediaResult(
        { data: buf.toString("base64"), mimeType },
        `Attachment ${n}: ${meta}`,
      );
    },
  }),
  // —— 写工具（发送总开关 + 会话级条件双门禁，均 WebUI 设置页管理） ——
  defineTool({
    name: "send",
    description: [
      `Sends a text message to a conversation as this bot, optionally as a reply to an existing message. In groups, <@id> mentions a member (id as listed by get_info or returned in a message's mentions). Each call sends a new message. Mention rules, result statuses and history behaviour are described in the rest of this description.`,
      `Mentions: <@id> where id is a member of that group (as listed by get_info or returned in mentions) addresses that member. Ids that are not group members, ids that match several members, <@everyone>, and any such tag on platforms without native mentions are sent as literal text. Text formatting such as Markdown is sent as literal text on platforms that do not support it.`,
      `Returns { status, provider_msg_id?, detail? }, where ${SEND_STATUS}`,
      `Every call other than a replay sends a new message. Sent messages are stored in history (see browse, marked author.self = true) and are never returned by get_new.`,
    ].join("\n"),
    inputSchema: {
      type: "object",
      required: ["id", "text"],
      properties: {
        id: {
          type: "string",
          description: ID_DESC,
        },
        text: {
          type: "string",
          description:
            "Text to send, up to 5000 characters; leading and trailing whitespace is trimmed.",
        },
        quote_msg_id: {
          type: "string",
          description: QUOTE_DESC,
        },
      },
    },
    argsSchema: z.object({
      ...sessionArgs,
      text: requiredStr("text"),
      quote_msg_id: z.string().nullish(),
    }),
    run: async (args, ctx) => {
      const sender = requireSender(ctx);
      const { botId, scopeId, kind } = resolveSession(ctx, args);
      return sendResultForModel(
        await sender.sendAuto(
          botId,
          scopeId,
          args.text,
          optStrArg(args.quote_msg_id),
          kind,
        ),
      );
    },
  }),
  defineTool({
    name: "send_media",
    description: [
      `Sends an image or an audio message (delivered as a voice message) to a conversation as this bot, optionally with a caption and as a reply; other kinds of files are sent with send_file. Media forms and result statuses are described in the rest of this description.`,
      `"asset:<id>" is a file uploaded through request_upload, classified as audio or image from its file content. An http(s) URL is a publicly reachable file, classified from its extension (.mp3, .wav and .silk are audio, anything else is an image). A data: URL (images only) carries the bytes inside this tool call itself. "tts:<text>" is synthesized speech reading text, at most 1000 characters. Local file paths are not accepted.`,
      `Returns { status, provider_msg_id?, detail? } with the same meanings as in send, where ${SEND_STATUS}`,
      `Every call other than a replay sends a new message. Sent messages are stored in history (see browse, marked author.self = true and shown as ![图片] or ![语音] followed by the caption) and are never returned by get_new.`,
    ].join("\n"),
    inputSchema: {
      type: "object",
      required: ["id", "media"],
      properties: {
        id: {
          type: "string",
          description: ID_DESC,
        },
        media: {
          type: "string",
          description:
            'The content to send: "asset:<id>" (from request_upload), an http(s) URL, "data:image/…;base64,…" for a small image, or "tts:<text>" for synthesized speech (at most 1000 characters). Local file paths are not accepted.',
        },
        text: {
          type: "string",
          description:
            "Optional caption sent with the media, up to 5000 characters.",
        },
        quote_msg_id: {
          type: "string",
          description: QUOTE_DESC,
        },
      },
    },
    argsSchema: z.object({
      ...sessionArgs,
      media: requiredStr("media"),
      text: z.string().nullish(),
      quote_msg_id: z.string().nullish(),
    }),
    run: async (args, ctx) => {
      const sender = requireSender(ctx);
      const { botId, scopeId, kind } = resolveSession(ctx, args);
      const text = optStrArg(args.text);
      const quoteMsgId = optStrArg(args.quote_msg_id);
      // tts:<文本>：服务端合成语音直发。双闸门（可操作拒绝）：全局配置存在 + 本 bot 已启用
      if (args.media.startsWith("tts:")) {
        const cfg = ctx.repo.getTtsConfig();
        if (cfg === null) {
          throw new ToolError(
            "Speech synthesis is not configured on this server.",
          );
        }
        if (!ctx.repo.getTtsEnabled(botId)) {
          throw new ToolError(
            `Speech synthesis is not enabled for this bot (${botId}).`,
          );
        }
        const { buf } = await synthesizeSpeech(
          cfg,
          args.media.slice(4),
          ctx.ttsDeps,
        );
        return sendResultForModel(
          await sender.sendVoiceBytes(
            botId,
            scopeId,
            buf,
            text,
            quoteMsgId,
            kind,
          ),
        );
      }
      return sendResultForModel(
        await sender.sendMediaAuto(
          botId,
          scopeId,
          args.media,
          text,
          quoteMsgId,
          kind,
        ),
      );
    },
  }),
  defineTool({
    name: "send_file",
    description: [
      `Sends a file of any type to a conversation as this bot, as an attachment that keeps its file name, optionally with a caption. Images and audio sent this way are attachments too; send_media displays an image or sends audio as a voice message. Each call sends a new message. Source forms, result statuses and history behaviour are described in the rest of this description.`,
      `"asset:<id>" is a file uploaded through request_upload, at most 20 MB; an http(s) URL is a publicly reachable file, whose size limit is set by the platform.`,
      `Returns { status, provider_msg_id?, detail? } with the same meanings as in send, where ${SEND_STATUS}`,
      `Every call other than a replay sends a new message. Sent files are stored in history (see browse, marked author.self = true and shown as [文件] followed by the file name and the caption) and are never returned by get_new.`,
    ].join("\n"),
    inputSchema: {
      type: "object",
      required: ["id", "file"],
      properties: {
        id: {
          type: "string",
          description: ID_DESC,
        },
        file: {
          type: "string",
          description:
            'The file to send: "asset:<id>" (from request_upload) or a publicly reachable http(s) URL. Local file paths and data: URLs are not accepted.',
        },
        filename: {
          type: "string",
          description:
            "File name shown with the attachment, including its extension. Defaults to the last path segment of the URL when it has a file extension. Required for an asset, because uploaded assets store no name.",
        },
        text: {
          type: "string",
          description:
            "Optional caption sent with the file, up to 5000 characters.",
        },
      },
    },
    argsSchema: z.object({
      ...sessionArgs,
      file: requiredStr("file"),
      filename: z.string().nullish(),
      text: z.string().nullish(),
    }),
    run: async (args, ctx) => {
      const sender = requireSender(ctx);
      const { botId, scopeId, kind } = resolveSession(ctx, args);
      return sendResultForModel(
        await sender.sendFileAuto(
          botId,
          scopeId,
          args.file,
          optStrArg(args.filename),
          optStrArg(args.text),
          kind,
        ),
      );
    },
  }),
  defineTool({
    name: "request_upload",
    description: [
      `Issues a one-time ticket for uploading one file of any type to this server, so that its bytes do not pass through the model context; the uploaded file is sent by referencing it as "asset:<asset_id>" with send_file, or with send_media when it is an image or audio. Ticket fields are described in the rest of this description.`,
      `Returns { upload_url, method, asset_id, expires_in, curl, next }. Upload by sending the raw file bytes in a single PUT request to upload_url; curl is that request as a ready-to-run command with a placeholder for the file path. The ticket is valid for expires_in seconds and can be used once. A file may be at most 20 MB.`,
      `next shows how the uploaded file is referenced. Assets are shared by all bots of this server and kept indefinitely.`,
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {},
    },
    argsSchema: z.object({}),
    run: async (_args, ctx) => {
      const botId = resolveBotId(ctx);
      if (ctx.assets === undefined) {
        throw new Error(
          "Uploads are not available: this server has no asset storage configured.",
        );
      }
      if (ctx.agentToken === undefined || ctx.baseUrl === undefined) {
        throw new Error(
          "Uploads are not available: the server did not provide the ticket-issuing information (agentToken/baseUrl).",
        );
      }
      const ticket = ctx.assets.issueTicket(botId, ctx.agentToken, ctx.baseUrl);
      return {
        upload_url: `${ctx.baseUrl}${ticket.urlPath}`,
        method: "PUT",
        asset_id: ticket.assetId,
        expires_in: ticket.expiresInSec,
        curl: ticket.curl,
        next: `reference: "asset:${ticket.assetId}" — pass as media to send_media (image or audio), or as file to send_file (any type, with filename)`,
      };
    },
  }),
  defineTool({
    name: "recall",
    description: [
      `Deletes a message from a conversation.`,
      `Returns { recalled } with the id of the deleted message.`,
    ].join("\n"),
    inputSchema: {
      type: "object",
      required: ["id", "msg_id"],
      properties: {
        id: {
          type: "string",
          description: ID_DESC,
        },
        msg_id: {
          type: "string",
          description:
            "The platform message id of the message to delete, as returned in provider_msg_id by send, send_media or send_file.",
        },
      },
    },
    argsSchema: z.object({
      ...sessionArgs,
      msg_id: requiredStr("msg_id"),
    }),
    run: async (args, ctx) => {
      const sender = requireSender(ctx);
      const { botId, scopeId, kind } = resolveSession(ctx, args);
      return sender.recall(botId, scopeId, args.msg_id, kind);
    },
  }),
];

/** 单工具调用结果（MCP CallToolResult 同形子集：文本块 / 可选图像块） */
export interface ToolCallResult {
  isError?: boolean;
  text: string;
  content?: ContentBlock[];
}

/** 工具执行入口（统一分发）：core 喂 JSON 文本（控制反转，与插件工具 callPluginTool
 * 同型）；schema 解析与错误翻译在 defineTool 闭包内完成。 */
export async function runTool(
  name: string,
  rawArgs: string | undefined,
  ctx: ToolContext,
): Promise<ToolCallResult> {
  const def = TOOLS.find((t) => t.name === name);
  if (def === undefined) {
    return {
      isError: true,
      text: `Unknown tool: ${name}. Available: ${TOOLS.map((t) => t.name).join(", ")}`,
    };
  }
  return def.call(rawArgs, ctx);
}
