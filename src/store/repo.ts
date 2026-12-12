// 仓储层：SQLite 状态的唯一读写口（better-sqlite3 同步 API，单进程）。
// - messages 群聊/单聊合一（scope 列 group|chat），一套方法按 scope 参数工作。
// - users 表是昵称唯一权威（openid 在同一 bot 内稳定，昵称 last-write-wins）；
//   members 只记录群成员关系，展示名一律 join users。
// - 引用以 quote_json 结构化存储（ingest 提取 + 缓存补全 + 读取懒补）；聊天记录
//   拍平到 message_records。
// - 热路径缓存 statement；管理面低频操作就地 prepare。

import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import {
  parseJsonWith,
  QuoteSchema,
  type NormalizedAttachment,
  type NormalizedMessage,
  type MsgScope,
} from "@qsense/connector-sdk";
import type { Logger } from "../utils/logger";
import { IdAbbrIndex } from "../utils/idabbr";
import type { TtsConfig } from "../tts";
import type { DB } from "./db";

// better-sqlite3 双泛型 prepare<Params, Result> 让行类型进入语句，读取端不需要
// 类型断言。位置参数用字面量元组（Database.Statement<[...], R>），命名参数用对象
// 接口包一层元组（Database.Statement<[XxxParams], R>）。P 与 SQL @占位一一对应：
// 缺失键抛错、多余键忽略。

/** messages 行写入参数（命名绑定） */
interface InsertMsgParams {
  bot_id: string;
  scope: MsgScope;
  scope_id: string;
  msg_id: string;
  author_openid: string | null;
  author_name: string | null;
  author_role: string | null;
  ts: number | null;
  text: string;
  content: string;
  quote_json: string | null;
  records_count: number;
  mentions_json: string | null;
  attachments_json: string | null;
  ark_json: string | null;
  raw_json: string | null;
  direction: number;
  msg_idx: string | null;
}

/** message_records 行写入参数（命名绑定） */
interface InsertRecordParams {
  bot_id: string;
  scope: MsgScope;
  scope_id: string;
  msg_id: string;
  ord: number;
  depth: number;
  author_openid: string | null;
  author_name: string | null;
  ts: number | null;
  text: string;
  quote_json: string | null;
  attachments_json: string | null;
}

/** users upsert 参数（命名绑定） */
interface UpsertUserParams {
  bot_id: string;
  openid: string;
  name: string | null;
  now: number;
}

/** sessions upsert 参数（命名绑定） */
interface UpsertSessionParams {
  bot_id: string;
  session_id: string;
  kind: "group" | "chat";
  now: number;
}

/** groups 写入参数（upsert / ensure / 开关共用形状） */
interface GroupWriteParams {
  bot_id: string;
  group_openid: string;
  full_msg_enabled: number;
  now: number;
}

/** members upsert 参数（命名绑定） */
interface UpsertMemberParams {
  bot_id: string;
  group_openid: string;
  member_openid: string;
  member_role: string | null;
  now: number;
}

/** 运行时设置（kv settings:runtime:v1）——读端 schema 把关，坏档按安全默认。
 *  oauthEnable=OAuth 2.1 总开关（2026-12-12）：缺省/坏档=false（关=授权端点一律 404）。 */
const RuntimeSettingsSchema = z.object({
  sendEnable: z.boolean(),
  oauthEnable: z.boolean().optional(),
});

/** OAuth 客户端配置（kv oauth:client:<botId>）——WebUI 设置页唯一写入入口。
 *  client_secret 与 agent_token 同原则明文落库；redirect_prefix 必须以 http(s)://
 *  开头且以 / 结尾（尾斜杠强制，防 example.com.evil 借前缀匹配绕过）。 */
export const OAuthClientConfigSchema = z.object({
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  redirect_prefix: z.string().min(1),
});
export type OAuthClientConfig = z.infer<typeof OAuthClientConfigSchema>;

/** OAuth 签发物（kv oauth:code|at|rt:<token>）——授权码/访问令牌/刷新令牌共用形状，
 *  按需带可选字段：code 带 redirect_uri+challenge；rt 带 at（配对签发的 access token，
 *  刷新轮换时一并作废）。exp=绝对过期时间（epoch ms），读端懒过期（过期即删即 null）。 */
const OAuthGrantRecordSchema = z.object({
  bot_id: z.string().min(1),
  client_id: z.string().min(1),
  exp: z.number(),
  redirect_uri: z.string().optional(),
  challenge: z.string().optional(),
  at: z.string().optional(),
});
export type OAuthGrantRecord = z.infer<typeof OAuthGrantRecordSchema>;
/** 签发物种类：code=授权码（一次性）/ at=access token / rt=refresh token（轮换） */
export type OAuthGrantKind = "code" | "at" | "rt";

const OAUTH_GRANT_PREFIX: Record<OAuthGrantKind, string> = {
  code: "oauth:code:",
  at: "oauth:at:",
  rt: "oauth:rt:",
};

/** TTS 全局配置（kv tts:config:v1）——api_key 允许空串（=不带 Authorization 头） */
const TtsConfigSchema = z.object({
  base_url: z.string().min(1),
  api_key: z.string(),
  model: z.string().min(1),
  voice: z.string().min(1),
  format: z.enum(["mp3", "wav"]).optional(),
});

export interface MsgRow {
  rid: number;
  bot_id: string;
  scope: MsgScope;
  scope_id: string;
  msg_id: string;
  author_openid: string | null;
  author_name: string | null;
  author_role: string | null;
  ts: number | null;
  text: string | null;
  content: string | null;
  quote_json: string | null;
  records_count: number;
  mentions_json: string | null;
  attachments_json: string | null;
  ark_json: string | null;
  raw_json: string | null;
  direction: number;
  msg_idx: string | null;
}

export interface RecordRow {
  ord: number;
  depth: number;
  author_openid: string | null;
  author_name: string | null;
  ts: number | null;
  text: string | null;
  quote_json: string | null;
  attachments_json: string | null;
}

export interface SendRow {
  id: number;
  bot_id: string;
  target_openid: string;
  kind: string;
  reply_msg_id: string | null;
  msg_seq: number | null;
  payload_hash: string | null;
  provider_msg_id: string | null;
  status: string;
  error_code: number | null;
  created_at: number;
}

/** quote_msg 数据（供工具面组装 quote_msg 字段）：body 已按「首行 + ≤50 字符」截断 */
export interface QuoteMsgData {
  id: string | null;
  msgId: string | null;
  body: string;
  /** 被引媒体（QQ 引图场景：103 自带被引图片，归引用不混正文）；无则缺省 */
  attachments?: NormalizedAttachment[];
}

/** 群注册表行（listGroups） */
export interface GroupRow {
  group_openid: string;
  full_msg_enabled: number;
  added_at: number;
  updated_at: number;
  member_count: number;
}

/** WebUI 群会话行（listGroupsWithLast）：附最后一条消息摘要 */
export interface GroupWithLastRow extends GroupRow {
  last_ts: number | null;
  last_content: string | null;
  last_author: string | null;
}

/** WebUI 单聊会话行（listChatsWithLast） */
export interface ChatWithLastRow {
  user_openid: string;
  last_ts: number | null;
  last_content: string | null;
  last_author: string | null;
  /** 私聊对方展示名（users 权威）——与 last_author（最后发言人，可能是 bot 补记）分离 */
  peer_name: string | null;
}

/** 成员名册行（listMembers）：名字 join users 取 QQ 昵称，未收录回落 openid */
export interface MemberRow {
  member_openid: string;
  username: string;
  member_role: string | null;
  first_seen: number;
  last_seen: number;
  msg_count: number;
}

/** 用户资料行（userInfoOf）：bot 维度身份与活跃度 */
export interface UserInfoRow {
  openid: string;
  name: string;
  first_seen: number;
  last_seen: number;
  msg_count: number;
}

export class Repo {
  /** 坏档可观测（quote_json 等）：默认静默（测试零依赖），生产由 index 注入引擎 logger */
  private readonly log: Logger;

  /** ID 缩写索引缓存（per-bot；写路径 markAbbrDirty 失效，见 abbrIndexOf） */
  private readonly abbrCache = new Map<string, IdAbbrIndex>();

  // —— 热路径 stmt（构造器缓存；泛型第二参=行类型，读取端零盲转型） ——
  private readonly insertMsgStmt: Database.Statement<[InsertMsgParams]>;
  private readonly insertRecordStmt: Database.Statement<[InsertRecordParams]>;
  private readonly upsertUserStmt: Database.Statement<[UpsertUserParams]>;
  private readonly userNameStmt: Database.Statement<
    [string, string],
    { name: string | null }
  >;
  private readonly afterStmt: Database.Statement<
    [string, string, string, number, number],
    MsgRow
  >;
  private readonly byMsgIdStmt: Database.Statement<
    [string, string, string, string],
    MsgRow
  >;
  private readonly latestStmt: Database.Statement<
    [string, string, string, number],
    MsgRow
  >;
  private readonly beforeTsStmt: Database.Statement<
    [string, string, string, number, number, number, number],
    MsgRow
  >;
  private afterTsStmt: Database.Statement<
    [string, string, string, number, number, number, number],
    MsgRow
  >;
  private pageBeforeStmt: Database.Statement<
    [string, string, string, number | null, number, number],
    MsgRow
  >;
  private readonly ftsStmt: Database.Statement<
    [string, string, string, string, number],
    MsgRow
  >;
  private readonly unreadStmt: Database.Statement<
    [number, string, string, string],
    { unread: number; last_ts: number | null }
  >;
  private readonly listChatsStmt: Database.Statement<
    [string],
    { user_openid: string; last_ts: number | null }
  >;
  private readonly msgIdxStmt: Database.Statement<
    [string, string, string, string],
    { author_openid: string | null; msg_id: string; author_name: string | null }
  >;
  private readonly quoteUpdateStmt: Database.Statement<[string, number]>;
  private readonly recordsStmt: Database.Statement<
    [string, string, string, string],
    RecordRow
  >;
  private readonly detectGroupMsgStmt: Database.Statement<[string, string]>;
  private readonly detectChatMsgStmt: Database.Statement<[string, string]>;
  private readonly detectGroupRegStmt: Database.Statement<[string, string]>;
  /** 会话注册表（sessions 表）：kind 裁决权威源，ingest 负责登记 */
  private readonly sessionKindStmt: Database.Statement<
    [string, string],
    { kind: string }
  >;
  private readonly upsertSessionStmt: Database.Statement<[UpsertSessionParams]>;
  private readonly upsertGroupStmt: Database.Statement<[GroupWriteParams]>;
  private readonly ensureGroupStmt: Database.Statement<[GroupWriteParams]>;
  private readonly setGroupSwitchStmt: Database.Statement<[GroupWriteParams]>;
  private readonly deleteGroupStmt: Database.Statement<[string, string]>;
  private readonly upsertMemberStmt: Database.Statement<[UpsertMemberParams]>;
  private readonly kvGetStmt: Database.Statement<[string], { v: string }>;
  private readonly kvSetStmt: Database.Statement<[string, string]>;
  private readonly kvDelStmt: Database.Statement<[string]>;
  private readonly kvScanStmt: Database.Statement<[string], { k: string; v: string }>;
  private readonly insertSendStmt: Database.Statement<
    [
      string,
      string,
      string,
      string | null,
      number | null,
      string | null,
      string,
      number,
    ]
  >;
  private readonly updateSendStmt: Database.Statement<
    [string, string | null, number | null, number]
  >;
  private readonly incrQuotaStmt: Database.Statement<[string, string, string]>;
  // —— ID 缩写宇宙（低频重建面：只在缩写索引失效后的一次性查询中执行） ——
  private readonly userIdsStmt: Database.Statement<
    [string],
    { openid: string }
  >;
  private readonly memberUserIdsStmt: Database.Statement<
    [string],
    { member_openid: string }
  >;
  private readonly groupIdsStmt: Database.Statement<
    [string],
    { group_openid: string }
  >;
  private readonly sessionIdsStmt: Database.Statement<
    [string],
    { session_id: string }
  >;

  constructor(
    private readonly db: DB,
    log: Logger = noopLogger(),
  ) {
    this.log = log;
    this.insertMsgStmt = db.prepare(`
      INSERT OR IGNORE INTO messages(
        bot_id, scope, scope_id, msg_id, author_openid, author_name, author_role,
        ts, text, content, quote_json, records_count, mentions_json,
        attachments_json, ark_json, raw_json, direction, msg_idx
      ) VALUES (
        @bot_id, @scope, @scope_id, @msg_id, @author_openid, @author_name, @author_role,
        @ts, @text, @content, @quote_json, @records_count, @mentions_json,
        @attachments_json, @ark_json, @raw_json, @direction, @msg_idx
      )
    `);
    this.insertRecordStmt = db.prepare(`
      INSERT OR IGNORE INTO message_records(
        bot_id, scope, scope_id, msg_id, ord, depth,
        author_openid, author_name, ts, text, quote_json, attachments_json
      ) VALUES (
        @bot_id, @scope, @scope_id, @msg_id, @ord, @depth,
        @author_openid, @author_name, @ts, @text, @quote_json, @attachments_json
      )
    `);
    // QQ 昵称唯一权威：openid 不变、昵称 last-write-wins（载荷未提供名字时保留已有值）
    this.upsertUserStmt = db.prepare(`
      INSERT INTO users(bot_id, openid, name, first_seen, last_seen)
      VALUES (@bot_id, @openid, @name, @now, @now)
      ON CONFLICT(bot_id, openid) DO UPDATE SET
        name = COALESCE(excluded.name, users.name),
        last_seen = MAX(users.last_seen, excluded.last_seen)
    `);
    this.userNameStmt = db.prepare<[string, string], { name: string | null }>(
      "SELECT name FROM users WHERE bot_id = ? AND openid = ?",
    );
    this.afterStmt = db.prepare<
      [string, string, string, number, number],
      MsgRow
    >(`
      SELECT rowid AS rid, * FROM messages
      WHERE bot_id = ? AND scope = ? AND scope_id = ? AND rowid > ? AND direction = 0
      ORDER BY rowid ASC LIMIT ?
    `);
    this.byMsgIdStmt = db.prepare<[string, string, string, string], MsgRow>(
      "SELECT rowid AS rid, * FROM messages WHERE bot_id = ? AND scope = ? AND scope_id = ? AND msg_id = ?",
    );
    this.latestStmt = db.prepare<[string, string, string, number], MsgRow>(`
      SELECT rowid AS rid, * FROM messages
      WHERE bot_id = ? AND scope = ? AND scope_id = ?
      ORDER BY ts DESC, rowid DESC LIMIT ?
    `);
    this.beforeTsStmt = db.prepare<
      [string, string, string, number, number, number, number],
      MsgRow
    >(`
      SELECT rowid AS rid, * FROM messages
      WHERE bot_id = ? AND scope = ? AND scope_id = ? AND (ts < ? OR (ts = ? AND rowid < ?))
      ORDER BY ts DESC, rowid DESC LIMIT ?
    `);
    this.afterTsStmt = db.prepare<
      [string, string, string, number, number, number, number],
      MsgRow
    >(`
      SELECT rowid AS rid, * FROM messages
      WHERE bot_id = ? AND scope = ? AND scope_id = ? AND (ts > ? OR (ts = ? AND rowid > ?))
      ORDER BY ts ASC, rowid ASC LIMIT ?
    `);
    this.pageBeforeStmt = db.prepare<
      [string, string, string, number | null, number, number],
      MsgRow
    >(`
      SELECT rowid AS rid, * FROM messages
      WHERE bot_id = ? AND scope = ? AND scope_id = ? AND (? IS NULL OR rowid < ?)
      ORDER BY rowid DESC LIMIT ?
    `);
    this.ftsStmt = db.prepare<
      [string, string, string, string, number],
      MsgRow
    >(`
      SELECT m.rowid AS rid, m.* FROM messages_fts f
      JOIN messages m ON m.rowid = f.rowid
      WHERE messages_fts MATCH ? AND m.bot_id = ? AND m.scope = ? AND m.scope_id = ?
      ORDER BY m.ts DESC, m.rowid DESC LIMIT ?
    `);
    this.unreadStmt = db.prepare<
      [number, string, string, string],
      { unread: number; last_ts: number | null }
    >(
      // 未读只数入站（direction=0）：自发补记行落在水位之上，若计入会造成
      // 「自己刚发的消息」的幻影红点（真机踩过——send 后会话立刻未读+1）
      "SELECT COALESCE(SUM(CASE WHEN rowid > ? AND direction = 0 THEN 1 ELSE 0 END), 0) AS unread, MAX(ts) AS last_ts FROM messages WHERE bot_id = ? AND scope = ? AND scope_id = ?",
    );
    this.listChatsStmt = db.prepare<
      [string],
      { user_openid: string; last_ts: number | null }
    >(`
      SELECT c.scope_id AS user_openid, MAX(lm.ts) AS last_ts
      FROM (SELECT scope_id, MAX(rowid) AS rid FROM messages WHERE bot_id = ? AND scope = 'chat' GROUP BY scope_id) c
      JOIN messages lm ON lm.rowid = c.rid
      GROUP BY c.scope_id
      ORDER BY last_ts DESC
    `);
    // 引用 enrich（ingest + 读取懒补共用）：msg_idx 锚 → 被引消息身份
    this.msgIdxStmt = db.prepare<
      [string, string, string, string],
      {
        author_openid: string | null;
        msg_id: string;
        author_name: string | null;
      }
    >(
      "SELECT author_openid, msg_id, author_name FROM messages WHERE bot_id = ? AND scope = ? AND scope_id = ? AND msg_idx = ? ORDER BY rowid DESC LIMIT 1",
    );
    this.quoteUpdateStmt = db.prepare<[string, number]>(
      "UPDATE messages SET quote_json = ? WHERE rowid = ?",
    );
    this.recordsStmt = db.prepare<[string, string, string, string], RecordRow>(`
      SELECT ord, depth, author_openid, author_name, ts, text, quote_json, attachments_json
      FROM message_records WHERE bot_id = ? AND scope = ? AND scope_id = ? AND msg_id = ?
      ORDER BY ord ASC
    `);
    // 侧别探测三件套（detectSessionKind 专用——全部读写工具的必经热路径）
    this.detectGroupMsgStmt = db.prepare(
      "SELECT 1 FROM messages WHERE bot_id = ? AND scope = 'group' AND scope_id = ? LIMIT 1",
    );
    this.detectChatMsgStmt = db.prepare(
      "SELECT 1 FROM messages WHERE bot_id = ? AND scope = 'chat' AND scope_id = ? LIMIT 1",
    );
    this.detectGroupRegStmt = db.prepare(
      "SELECT 1 FROM groups WHERE bot_id = ? AND group_openid = ? LIMIT 1",
    );
    // 会话注册表：显式登记 (bot_id, session_id) → kind，探测仅作兜底
    this.sessionKindStmt = db.prepare<[string, string], { kind: string }>(
      "SELECT kind FROM sessions WHERE bot_id = ? AND session_id = ?",
    );
    this.upsertSessionStmt = db.prepare<UpsertSessionParams>(`
      INSERT INTO sessions(bot_id, session_id, kind, updated_at)
      VALUES (@bot_id, @session_id, @kind, @now)
      ON CONFLICT(bot_id, session_id) DO UPDATE SET
        kind = @kind,
        updated_at = @now
    `);
    this.upsertGroupStmt = db.prepare<GroupWriteParams>(`
      INSERT INTO groups(bot_id, group_openid, full_msg_enabled, added_at, updated_at)
      VALUES (@bot_id, @group_openid, @full_msg_enabled, @now, @now)
      ON CONFLICT(bot_id, group_openid) DO UPDATE SET
        full_msg_enabled = @full_msg_enabled,
        updated_at = @now
    `);
    this.ensureGroupStmt = db.prepare<GroupWriteParams>(`
      INSERT OR IGNORE INTO groups(bot_id, group_openid, full_msg_enabled, added_at, updated_at)
      VALUES (@bot_id, @group_openid, @full_msg_enabled, @now, @now)
    `);
    this.setGroupSwitchStmt = db.prepare<GroupWriteParams>(`
      INSERT INTO groups(bot_id, group_openid, full_msg_enabled, added_at, updated_at)
      VALUES (@bot_id, @group_openid, @full_msg_enabled, @now, @now)
      ON CONFLICT(bot_id, group_openid) DO UPDATE SET
        full_msg_enabled = @full_msg_enabled,
        updated_at = @now
    `);
    this.deleteGroupStmt = db.prepare<[string, string]>(
      "DELETE FROM groups WHERE bot_id = ? AND group_openid = ?",
    );
    // members 只存成员关系事实（无 username 列——名字权威在 users 表）
    this.upsertMemberStmt = db.prepare<UpsertMemberParams>(`
      INSERT INTO members(bot_id, group_openid, member_openid, member_role, first_seen, last_seen, msg_count)
      VALUES (@bot_id, @group_openid, @member_openid, @member_role, @now, @now, 1)
      ON CONFLICT(bot_id, group_openid, member_openid) DO UPDATE SET
        member_role = COALESCE(excluded.member_role, members.member_role),
        last_seen = excluded.last_seen,
        msg_count = members.msg_count + 1
    `);
    this.kvGetStmt = db.prepare<[string], { v: string }>(
      "SELECT v FROM kv WHERE k = ?",
    );
    this.kvSetStmt = db.prepare(
      "INSERT INTO kv(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
    );
    this.kvDelStmt = db.prepare<[string]>("DELETE FROM kv WHERE k = ?");
    this.kvScanStmt = db.prepare<[string], { k: string; v: string }>(
      "SELECT k, v FROM kv WHERE k LIKE ?",
    );
    this.insertSendStmt = db.prepare(`
      INSERT INTO sends(bot_id, target_openid, kind, reply_msg_id, msg_seq, payload_hash, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.updateSendStmt = db.prepare(
      "UPDATE sends SET status = ?, provider_msg_id = COALESCE(?, provider_msg_id), error_code = ? WHERE id = ?",
    );
    this.incrQuotaStmt = db.prepare(`
      INSERT INTO quota_daily(bot_id, target_openid, date, proactive_count) VALUES (?, ?, ?, 1)
      ON CONFLICT(bot_id, target_openid, date) DO UPDATE SET proactive_count = proactive_count + 1
    `);
    this.userIdsStmt = db.prepare("SELECT openid FROM users WHERE bot_id = ?");
    // members 同一人可入多群（PK 三列），按 bot 取成员需 DISTINCT
    this.memberUserIdsStmt = db.prepare(
      "SELECT DISTINCT member_openid FROM members WHERE bot_id = ?",
    );
    this.groupIdsStmt = db.prepare(
      "SELECT group_openid FROM groups WHERE bot_id = ?",
    );
    this.sessionIdsStmt = db.prepare(
      "SELECT session_id FROM sessions WHERE bot_id = ?",
    );
  }

  // —— 消息入库 ——

  /**
   * 消息入库（群/私聊统一；scope 由 normalize 给出）。事务内四件事：
   * ① 消息行（quote_json 由 ingest 提取，缓存命中即补被引身份）；② 记录子消息拍平行；
   * ③ 群侧成员名册（关系事实，无名字）；④ users 身份 upsert（QQ 昵称 last-write-wins）。
   * 返回 false = msg_id 重复（官方重推），幂等忽略。
   */
  saveMessage(m: NormalizedMessage): boolean {
    const run = this.db.transaction(() => {
      this.markAbbrDirty(m.botId); // 新作者/成员/会话可能入场，缩写宇宙待重建
      let quote = m.quote;
      if (
        quote !== null &&
        quote.msgIdx !== undefined &&
        (quote.authorOpenid ?? null) === null
      ) {
        const hit = this.msgIdxStmt.get(
          m.botId,
          m.scope,
          m.scopeId,
          quote.msgIdx,
        );
        if (hit !== undefined) {
          quote = {
            ...quote,
            authorOpenid: hit.author_openid,
            msgId: hit.msg_id,
            authorName: hit.author_name,
          };
        }
      }
      const info = this.insertMsgStmt.run({
        bot_id: m.botId,
        scope: m.scope,
        scope_id: m.scopeId,
        msg_id: m.msgId,
        author_openid: m.authorOpenid !== "" ? m.authorOpenid : null,
        author_name: m.authorName ?? null,
        author_role: m.authorRole ?? null,
        ts: m.ts,
        text: m.text,
        content: m.content,
        quote_json: quote !== null ? JSON.stringify(quote) : null,
        records_count: m.records.length,
        mentions_json:
          m.mentions.length > 0 ? JSON.stringify(m.mentions) : null,
        attachments_json:
          m.attachments.length > 0 ? JSON.stringify(m.attachments) : null,
        ark_json: m.ark !== undefined ? JSON.stringify(m.ark) : null,
        raw_json: m.rawJson,
        direction: m.direction ?? 0,
        msg_idx: m.msgIdx ?? null,
      });
      for (const rec of m.records) {
        this.insertRecordStmt.run({
          bot_id: m.botId,
          scope: m.scope,
          scope_id: m.scopeId,
          msg_id: m.msgId,
          ord: rec.ord,
          depth: rec.depth,
          author_openid: rec.authorOpenid ?? null,
          author_name: rec.authorName ?? null,
          ts: rec.ts ?? null,
          text: rec.text,
          quote_json:
            rec.quote !== undefined && rec.quote !== null
              ? JSON.stringify(rec.quote)
              : null,
          attachments_json:
            rec.attachments.length > 0 ? JSON.stringify(rec.attachments) : null,
        });
      }
      // 会话注册表登记（detectSessionKind 的权威源；upsert 幂等）
      this.registerSession(m.botId, m.scopeId, m.scope);
      if (m.scope === "group" && m.authorOpenid !== "") {
        this.upsertMemberStmt.run({
          bot_id: m.botId,
          group_openid: m.scopeId,
          member_openid: m.authorOpenid,
          member_role: m.authorRole ?? null,
          now: Date.now(),
        });
      }
      if (m.authorOpenid !== "") {
        this.upsertUserStmt.run({
          bot_id: m.botId,
          openid: m.authorOpenid,
          name: m.authorName ?? null,
          now: Date.now(),
        });
      }
      return info.changes > 0;
    });
    return run();
  }

  /**
   * 本机外发消息补记（官方不回推 bot 自发消息，发送成功后调用）。
   * 与接收共用 messages 表；不写成员名册/users（作者是自己）。msg_id 重复=幂等重放，静默忽略。
   * attachments（2026-12-09 自发媒体回读）：媒体发送时带的附件元数据（来源自足的
   * asset:/url/data: url），进 attachments_json 供读取层与 get_media 回读。
   * records（聊天记录消息）：拍平子行（ord/depth 由调用方给；发送记录恒 depth=0 平铺）。
   */
  saveOutgoing(p: {
    botId: string;
    scope: MsgScope;
    scopeId: string;
    msgId: string;
    content: string;
    ts: number;
    authorName: string | null;
    attachments?: Array<NormalizedAttachment>;
    records?: Array<{
      ord: number;
      authorOpenid: string | null;
      authorName: string | null;
      text: string;
    }>;
  }): boolean {
    this.markAbbrDirty(p.botId); // 外发目标会话可能首次入场
    const info = this.insertMsgStmt.run({
      bot_id: p.botId,
      scope: p.scope,
      scope_id: p.scopeId,
      msg_id: p.msgId,
      author_openid: null,
      author_name: p.authorName,
      author_role: null,
      ts: p.ts,
      text: p.content,
      content: p.content,
      quote_json: null,
      records_count: p.records?.length ?? 0,
      mentions_json: null,
      attachments_json:
        p.attachments !== undefined && p.attachments.length > 0
          ? JSON.stringify(p.attachments)
          : null,
      ark_json: null,
      raw_json: null,
      direction: 1,
      msg_idx: null,
    });
    for (const rec of p.records ?? []) {
      this.insertRecordStmt.run({
        bot_id: p.botId,
        scope: p.scope,
        scope_id: p.scopeId,
        msg_id: p.msgId,
        ord: rec.ord,
        depth: 0,
        author_openid: rec.authorOpenid,
        author_name: rec.authorName,
        ts: p.ts,
        text: rec.text,
        quote_json: null,
        attachments_json: null,
      });
    }
    return info.changes > 0;
  }

  /**
   * quote_msg 数据（读取端）：quote_json 直读，被引晚到（只有锚没有身份）时查缓存懒补并回写。
   * body 已按「首行 + ≤50 字符（码点计，超出加 …）」截断——被引原文是别人的话，不整段进上下文。
   * 落盘 JSON 用 SDK QuoteSchema 解析；坏档按缺失处理并告警。
   */
  quoteOf(row: MsgRow): QuoteMsgData | null {
    if (row.quote_json === null) return null;
    const q = parseJsonWith(QuoteSchema, row.quote_json);
    if (q === null) {
      this.log.warn(
        `quote_json 坏档按缺失处理（rid=${row.rid}）：JSON 解析或形状校验失败`,
      );
      return null;
    }
    const body = q;
    if (body === null) return null;
    let { authorOpenid, authorName, msgId } = body;
    if (body.msgIdx !== undefined && (authorOpenid ?? null) === null) {
      const hit = this.msgIdxStmt.get(
        row.bot_id,
        row.scope,
        row.scope_id,
        body.msgIdx,
      );
      if (hit !== undefined) {
        authorOpenid = hit.author_openid;
        msgId = hit.msg_id;
        authorName = hit.author_name;
        this.quoteUpdateStmt.run(
          JSON.stringify({ ...body, authorOpenid, authorName, msgId }),
          row.rid,
        );
      }
    }
    const first = (body.body ?? "").split("\n")[0] ?? "";
    const cps = Array.from(first);
    const atts = body.attachments ?? [];
    return {
      id: authorOpenid ?? null,
      msgId: msgId ?? null,
      body: cps.length > 50 ? `${cps.slice(0, 50).join("")}…` : first,
      ...(atts.length > 0 ? { attachments: atts } : {}),
    };
  }

  // —— 身份（users 表，QQ 昵称唯一权威） ——

  /** 最新 QQ 昵称；users 未收录返回 null（读取端回落行快照 author_name） */
  /** 用户资料：昵称以 users 为权威，并附带该 bot 维度内的发言统计 */
  userInfoOf(botId: string, openid: string): UserInfoRow | null {
    const row = this.db
      .prepare<[string, string], UserInfoRow>(
        `
        SELECT u.openid, COALESCE(u.name, u.openid) AS name,
               u.first_seen, u.last_seen,
               (SELECT COUNT(*) FROM messages m
                 WHERE m.bot_id = u.bot_id AND m.author_openid = u.openid) AS msg_count
        FROM users u
        WHERE u.bot_id = ? AND u.openid = ?
      `,
      )
      .get(botId, openid);
    return row ?? null;
  }

  userNameOf(botId: string, openid: string): string | null {
    const row = this.userNameStmt.get(botId, openid) as
      { name: string | null } | undefined;
    return row?.name ?? null;
  }

  // —— 群注册表 / 成员名册 ——

  /**
   * 会话注册表登记：任何「该 bot 存在此会话」的证据路径都登记——
   * 消息入库（saveMessage 事务内）、群注册/开关事件、C2C 开关事件。
   * 只登记侧别事实（kind），不携带任何业务状态；同 id 同 kind 重复登记幂等。
   */
  private registerSession(
    botId: string,
    sessionId: string,
    kind: "group" | "chat",
  ): void {
    if (sessionId === "") return;
    this.upsertSessionStmt.run({
      bot_id: botId,
      session_id: sessionId,
      kind,
      now: Date.now(),
    });
  }

  addGroup(botId: string, groupOpenid: string): void {
    this.markAbbrDirty(botId);
    this.upsertGroupStmt.run({
      bot_id: botId,
      group_openid: groupOpenid,
      full_msg_enabled: 0,
      now: Date.now(),
    });
    this.registerSession(botId, groupOpenid, "group");
  }

  /** 群保底在册（INSERT OR IGNORE，已存在不覆盖开关状态）；fullMsgEnabled=null 仅新建时落 0 */
  ensureGroup(
    botId: string,
    groupOpenid: string,
    fullMsgEnabled: 0 | 1 | null,
  ): void {
    this.markAbbrDirty(botId);
    this.ensureGroupStmt.run({
      bot_id: botId,
      group_openid: groupOpenid,
      full_msg_enabled: fullMsgEnabled ?? 0,
      now: Date.now(),
    });
    this.registerSession(botId, groupOpenid, "group");
  }

  /** GROUP_MSG_RECEIVE / GROUP_MSG_REJECT：全量消息开关状态 */
  setGroupSwitch(botId: string, groupOpenid: string, enabled: boolean): void {
    this.markAbbrDirty(botId);
    this.setGroupSwitchStmt.run({
      bot_id: botId,
      group_openid: groupOpenid,
      full_msg_enabled: enabled ? 1 : 0,
      now: Date.now(),
    });
    this.registerSession(botId, groupOpenid, "group");
  }

  /** GROUP_DEL_ROBOT：被移出群 → 注册表失效（缓存历史保留，名册独立存在） */
  removeGroup(botId: string, groupOpenid: string): void {
    this.markAbbrDirty(botId);
    this.deleteGroupStmt.run(botId, groupOpenid);
  }

  /** C2C_MSG_RECEIVE / C2C_MSG_REJECT：用户级"允许主动发送"开关（kv 存储） */
  setC2cSwitch(botId: string, userOpenid: string, enabled: boolean): void {
    this.markAbbrDirty(botId);
    this.kvSetStmt.run(
      `c2c:switch:${botId}:${userOpenid}`,
      enabled ? "1" : "0",
    );
    // 开关事件可先行于首条消息（用户已同意但还没说话）——登记会话存在性（只登记侧别）
    this.registerSession(botId, userOpenid, "chat");
  }

  getC2cSwitch(botId: string, userOpenid: string): boolean | null {
    const row = this.kvGetStmt.get(`c2c:switch:${botId}:${userOpenid}`);
    if (!row) return null;
    return row.v === "1";
  }

  // —— TTS（语音合成发送）——
  // 全局服务配置：kv tts:config:v1（OpenAI 兼容 /audio/speech 四字段，JSON）；
  // 每 bot 使用开关：kv tts:<appid>（"enable"/"disable"，无键=关——新 bot 缺省禁用）。

  /** 全局 TTS 配置；null=未配置（send_media tts: 将被可操作拒绝）。
   *  JSON 经 zod schema 解析，坏档或字段缺失按未配置处理（安全默认）。
   *  format 缺省时按 "wav" 处理，兼容早期保存的配置。 */
  getTtsConfig(): TtsConfig | null {
    const row = this.kvGetStmt.get(TTS_CONFIG_KEY);
    if (row === undefined) return null;
    const r = parseJsonWith(TtsConfigSchema, row.v);
    return r;
  }

  setTtsConfig(cfg: TtsConfig): void {
    this.kvSetStmt.run(TTS_CONFIG_KEY, JSON.stringify(cfg));
  }

  getTtsEnabled(botId: string): boolean {
    const row = this.kvGetStmt.get(`tts:${botId}`);
    return row?.v === "enable";
  }

  setTtsEnabled(botId: string, enabled: boolean): void {
    this.kvSetStmt.run(`tts:${botId}`, enabled ? "enable" : "disable");
  }

  // —— OAuth 2.1（Authorization Code + PKCE）公网客户端鉴权：全量 kv 存储 ——
  // 客户端配置 oauth:client:<botId>（WebUI 设置页唯一写入入口）；签发物
  // oauth:code|at|rt:<token>（本层只管存取与懒过期，签发/校验逻辑在 server/oauth.ts）。

  /** bot 的 OAuth 客户端配置；null=未配置（/authorize 对该 client_id 一律拒绝）。
   *  坏档按未配置处理（安全默认），与 TTS 配置同纪律。 */
  getOAuthClient(botId: string): OAuthClientConfig | null {
    const row = this.kvGetStmt.get(`oauth:client:${botId}`);
    if (row === undefined) return null;
    return parseJsonWith(OAuthClientConfigSchema, row.v);
  }

  /** 写入/清除（cfg=null 删除键）OAuth 客户端配置 */
  setOAuthClient(botId: string, cfg: OAuthClientConfig | null): void {
    if (cfg === null) {
      this.kvDelStmt.run(`oauth:client:${botId}`);
      return;
    }
    this.kvSetStmt.run(`oauth:client:${botId}`, JSON.stringify(cfg));
  }

  /** client_id → bot（/authorize 的 client 路由）：oauth:client:* 全量扫描比对
   *  （bot 数量为个位数，扫描即可；键后缀即 botId）。 */
  findOAuthBotByClientId(clientId: string): {
    botId: string;
    config: OAuthClientConfig;
  } | null {
    const rows = this.kvScanStmt.all("oauth:client:%");
    const prefixLen = "oauth:client:".length;
    for (const row of rows) {
      const cfg = parseJsonWith(OAuthClientConfigSchema, row.v);
      if (cfg !== null && cfg.client_id === clientId) {
        return { botId: row.k.slice(prefixLen), config: cfg };
      }
    }
    return null;
  }

  /** 写入签发物（授权码/访问令牌/刷新令牌） */
  putOAuthGrant(kind: OAuthGrantKind, token: string, rec: OAuthGrantRecord): void {
    this.kvSetStmt.run(
      `${OAUTH_GRANT_PREFIX[kind]}${token}`,
      JSON.stringify(rec),
    );
  }

  /** 读签发物：过期即删即 null（懒过期，无后台清扫）；坏档同删。 */
  getOAuthGrant(kind: OAuthGrantKind, token: string): OAuthGrantRecord | null {
    const key = `${OAUTH_GRANT_PREFIX[kind]}${token}`;
    const row = this.kvGetStmt.get(key);
    if (row === undefined) return null;
    const rec = parseJsonWith(OAuthGrantRecordSchema, row.v);
    if (rec === null || rec.exp <= Date.now()) {
      this.kvDelStmt.run(key);
      return null;
    }
    return rec;
  }

  /** 单次消费读：读出即删（授权码一次性 / refresh 轮换）——先删后验，重放窗口最小化。
   *  过期/坏档同删即 null。 */
  takeOAuthGrant(kind: OAuthGrantKind, token: string): OAuthGrantRecord | null {
    const key = `${OAUTH_GRANT_PREFIX[kind]}${token}`;
    const row = this.kvGetStmt.get(key);
    if (row === undefined) return null;
    this.kvDelStmt.run(key);
    const rec = parseJsonWith(OAuthGrantRecordSchema, row.v);
    if (rec === null || rec.exp <= Date.now()) return null;
    return rec;
  }

  /** 显式删除签发物（refresh 轮换时作废配对的旧 access token） */
  delOAuthGrant(kind: OAuthGrantKind, token: string): void {
    this.kvDelStmt.run(`${OAUTH_GRANT_PREFIX[kind]}${token}`);
  }

  listGroups(botId: string): GroupRow[] {
    return this.db
      .prepare<[string], GroupRow>(
        `
        SELECT g.group_openid, g.full_msg_enabled, g.added_at, g.updated_at,
               (SELECT COUNT(*) FROM members m WHERE m.bot_id = g.bot_id AND m.group_openid = g.group_openid) AS member_count
        FROM groups g WHERE g.bot_id = ? ORDER BY g.updated_at DESC
      `,
      )
      .all(botId);
  }

  /** WebUI 群会话列表：群 + 成员数 + 最后一条消息摘要（作者名以 users 最新昵称为准） */
  listGroupsWithLast(botId: string): GroupWithLastRow[] {
    return this.db
      .prepare<[string], GroupWithLastRow>(
        `
        SELECT g.group_openid, g.full_msg_enabled, g.added_at, g.updated_at,
               (SELECT COUNT(*) FROM members m WHERE m.bot_id = g.bot_id AND m.group_openid = g.group_openid) AS member_count,
               lm.ts AS last_ts, lm.content AS last_content,
               COALESCE(u.name, lm.author_name) AS last_author
        FROM groups g
        LEFT JOIN messages lm ON lm.rowid = (
          SELECT MAX(x.rowid) FROM messages x
          WHERE x.bot_id = g.bot_id AND x.scope = 'group' AND x.scope_id = g.group_openid
        )
        LEFT JOIN users u ON u.bot_id = lm.bot_id AND u.openid = lm.author_openid
        WHERE g.bot_id = ?
        ORDER BY COALESCE(lm.ts, g.updated_at, g.added_at) DESC
      `,
      )
      .all(botId);
  }

  /** WebUI 单聊会话列表：openid + 最后一条消息摘要（名字以 users 表为权威） */
  listChatsWithLast(botId: string): ChatWithLastRow[] {
    return this.db
      .prepare<[string], ChatWithLastRow>(
        `
        SELECT c.scope_id AS user_openid, lm.ts AS last_ts, lm.content AS last_content,
               COALESCE(u.name, lm.author_name) AS last_author,
               pu.name AS peer_name
        FROM (
          SELECT scope_id, MAX(rowid) AS rid FROM messages
          WHERE bot_id = ? AND scope = 'chat' GROUP BY scope_id
        ) c
        JOIN messages lm ON lm.rowid = c.rid
        LEFT JOIN users u ON u.bot_id = lm.bot_id AND u.openid = lm.author_openid
        LEFT JOIN users pu ON pu.bot_id = lm.bot_id AND pu.openid = c.scope_id
        ORDER BY lm.ts DESC
      `,
      )
      .all(botId);
  }

  /** 成员名册（关系事实）：名字 join users 取 QQ 昵称，未收录回落 openid */
  listMembers(botId: string, groupOpenid: string, limit: number): MemberRow[] {
    return this.db
      .prepare<[string, string, number], MemberRow>(
        `
        SELECT m.member_openid, COALESCE(u.name, m.member_openid) AS username,
               m.member_role, m.first_seen, m.last_seen, m.msg_count
        FROM members m
        LEFT JOIN users u ON u.bot_id = m.bot_id AND u.openid = m.member_openid
        WHERE m.bot_id = ? AND m.group_openid = ?
        ORDER BY m.msg_count DESC, m.last_seen DESC LIMIT ?
      `,
      )
      .all(botId, groupOpenid, limit);
  }

  /** 指定群成员资料；未收录返回 null */
  memberOf(
    botId: string,
    groupOpenid: string,
    memberOpenid: string,
  ): MemberRow | null {
    const row = this.db
      .prepare<[string, string, string], MemberRow>(
        `
        SELECT m.member_openid, COALESCE(u.name, m.member_openid) AS username,
               m.member_role, m.first_seen, m.last_seen, m.msg_count
        FROM members m
        LEFT JOIN users u ON u.bot_id = m.bot_id AND u.openid = m.member_openid
        WHERE m.bot_id = ? AND m.group_openid = ? AND m.member_openid = ?
        LIMIT 1
      `,
      )
      .get(botId, groupOpenid, memberOpenid);
    return row ?? null;
  }

  /** 群成员 openid 集合（出站 AT 翻译的成员校验源；members 关系事实，消息流自建） */
  groupMemberIds(botId: string, groupOpenid: string): Set<string> {
    const rows = this.db
      .prepare<[string, string], { member_openid: string }>(
        "SELECT member_openid FROM members WHERE bot_id = ? AND group_openid = ?",
      )
      .all(botId, groupOpenid);
    return new Set(rows.map((r) => r.member_openid));
  }

  // —— ID 缩写索引（工具输出压缩面 / 入参反解源，见 utils/idabbr.ts） ——

  /**
   * 全体已知 id（users+members+groups+sessions 四表并集，per-bot）：缩写唯一性的判定
   * 宇宙。members 理论上是 users 的子集（成员只来自消息作者入库），并集查询保结构性兜底。
   */
  private listKnownIds(botId: string): string[] {
    const ids = new Set<string>();
    for (const r of this.userIdsStmt.all(botId)) ids.add(r.openid);
    for (const r of this.memberUserIdsStmt.all(botId)) ids.add(r.member_openid);
    for (const r of this.groupIdsStmt.all(botId)) ids.add(r.group_openid);
    for (const r of this.sessionIdsStmt.all(botId)) ids.add(r.session_id);
    return [...ids];
  }

  /**
   * ID 缩写索引（per-bot 缓存）：缩写唯一性是相对「当前已知 id 集合」的时点性质，
   * 不持久化缩写表——全部可能引入/移除 id 的写入路径经 markAbbrDirty 失效，
   * 下次使用时重建（排序+相邻 LCP，10 万 id 约 20ms，且重建频率=新 id 入场频率，
   * 稳态工具调用 O(1) 命中且零 SQL）。
   */
  abbrIndexOf(botId: string): IdAbbrIndex {
    const hit = this.abbrCache.get(botId);
    if (hit !== undefined) return hit;
    const idx = IdAbbrIndex.build(this.listKnownIds(botId));
    this.abbrCache.set(botId, idx);
    return idx;
  }

  /** 缩写索引失效（ID 宇宙可能变化的所有写入路径调用） */
  private markAbbrDirty(botId: string): void {
    this.abbrCache.delete(botId);
  }

  // —— 会话列表（agent 视角，群/私聊统一） ——

  /**
   * 会话列表（统一群/私聊）：群侧由注册表驱动，单聊侧由消息聚合自建。
   * 未读 = 已读水位之后的行数；无水位 = 全部算未读。
   */
  listConversations(botId: string): Array<{
    scope: MsgScope;
    scopeId: string;
    unread: number;
    last_ts: number | null;
  }> {
    const out: Array<{
      scope: MsgScope;
      scopeId: string;
      unread: number;
      last_ts: number | null;
    }> = [];
    for (const g of this.listGroups(botId)) {
      const gid = g.group_openid;
      const mark = this.getCursor(botId, gid);
      const row = this.unreadStmt.get(
        mark === null ? 0 : Number(mark),
        botId,
        "group",
        gid,
      );
      out.push({
        scope: "group",
        scopeId: gid,
        unread: row?.unread ?? 0,
        last_ts: row?.last_ts ?? null,
      });
    }
    const chats = this.listChatsStmt.all(botId);
    for (const c of chats) {
      const mark = this.getCursor(botId, `c2c:${c.user_openid}`);
      const row = this.unreadStmt.get(
        mark === null ? 0 : Number(mark),
        botId,
        "chat",
        c.user_openid,
      );
      out.push({
        scope: "chat",
        scopeId: c.user_openid,
        unread: row?.unread ?? 0,
        last_ts: row?.last_ts ?? null,
      });
    }
    return out;
  }

  // —— 读取五件套（群/私聊统一，scope 参数化） ——

  /** get_new 增量拉取：锚点后按 rowid 升序。只含入站（direction=0）——自发补记行
   *  不进增量流（自己刚发的不是「新消息」，防模型接自己的话），历史层 browse/search 不受限 */
  getMessagesAfter(
    botId: string,
    scope: MsgScope,
    scopeId: string,
    afterRowid: number,
    limit: number,
  ): MsgRow[] {
    return this.afterStmt.all(botId, scope, scopeId, afterRowid, limit);
  }

  /** 锚点定位（browse/get_media/get_records 共用） */
  getMessageByMsgId(
    botId: string,
    scope: MsgScope,
    scopeId: string,
    msgId: string,
  ): MsgRow | null {
    const row = this.byMsgIdStmt.get(botId, scope, scopeId, msgId);
    return row ?? null;
  }

  /**
   * 会话侧别自动探测。权威源是 sessions 显式注册表（ingest 入库/开关事件即登记），
   * 不依赖「群 openid 与用户 openid 命名空间互斥」这一 QQ 保证——其他平台的同值
   * id 可能在群/私聊并存，注册表按登记侧别唯一裁决。
   * 注册表未命中（存量数据或异常路径）时用三类证据兜底：群消息缓存、群注册表、
   * 单聊消息缓存或 C2C 开关记录。两侧均无返回 null。
   */
  detectSessionKind(botId: string, id: string): "group" | "chat" | null {
    const hit = this.sessionKindStmt.get(botId, id);
    if (hit !== undefined) {
      return hit.kind === "chat" ? "chat" : "group";
    }
    const inGroup =
      this.detectGroupMsgStmt.get(botId, id) !== undefined ||
      this.detectGroupRegStmt.get(botId, id) !== undefined;
    if (inGroup) return "group";
    const inChat =
      this.detectChatMsgStmt.get(botId, id) !== undefined ||
      this.getC2cSwitch(botId, id) !== null;
    return inChat ? "chat" : null;
  }

  /** 时间轴翻页：锚点(含同秒)以 rowid 决胜负，保证严格有序不重不漏 */
  browseBefore(
    botId: string,
    scope: MsgScope,
    scopeId: string,
    ts: number,
    rowid: number,
    limit: number,
  ): MsgRow[] {
    return this.beforeTsStmt.all(botId, scope, scopeId, ts, ts, rowid, limit);
  }

  browseAfter(
    botId: string,
    scope: MsgScope,
    scopeId: string,
    ts: number,
    rowid: number,
    limit: number,
  ): MsgRow[] {
    return this.afterTsStmt.all(botId, scope, scopeId, ts, ts, rowid, limit);
  }

  browseLatest(
    botId: string,
    scope: MsgScope,
    scopeId: string,
    limit: number,
  ): MsgRow[] {
    return this.latestStmt.all(botId, scope, scopeId, limit);
  }

  /** WebUI 消息流翻页：beforeRid=null 取最新一页；返回按 rowid 升序（气泡渲染序） */
  messagesPageBefore(
    botId: string,
    scope: MsgScope,
    scopeId: string,
    beforeRid: number | null,
    limit: number,
  ): MsgRow[] {
    const rows = this.pageBeforeStmt.all(
      botId,
      scope,
      scopeId,
      beforeRid,
      beforeRid ?? 0,
      limit,
    );
    return rows.reverse();
  }

  /**
   * 关键词检索：≥3 字符走 FTS trigram（短语引号包裹防语法注入），否则 LIKE 子串扫描；
   * FTS 语法异常一律回退 LIKE。检索源=text 列（本条纯文本——被引原文/记录转写不污染命中）。
   */
  searchMessages(
    botId: string,
    scope: MsgScope,
    scopeId: string,
    query: string,
    limit: number,
  ): MsgRow[] {
    const q = query.trim();
    if (q === "") return [];
    if ([...q].length >= 3) {
      try {
        const phrase = `"${q.replace(/"/g, '""')}"`;
        return this.ftsStmt.all(phrase, botId, scope, scopeId, limit);
      } catch {
        // FTS 语法问题 → LIKE 兜底
      }
    }
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.db
      .prepare<[string, MsgScope, string, string, number], MsgRow>(
        `
        SELECT rowid AS rid, * FROM messages
        WHERE bot_id = ? AND scope = ? AND scope_id = ? AND text LIKE ? ESCAPE '\\'
        ORDER BY ts DESC, rowid DESC LIMIT ?
      `,
      )
      .all(botId, scope, scopeId, like, limit);
  }

  /** 某消息前后文：锚点前 radius 条 + 锚点后 radius 条，按时间轴升序返回 */
  /**
   * 锚点前后文：两侧各取指定条数并包含锚点，按时间升序返回。
   * 参数是两侧条数，不含锚点；内部多取一条用于准确判断该侧是否还有更多。
   */
  browseAround(
    botId: string,
    scope: MsgScope,
    scopeId: string,
    anchor: MsgRow,
    beforeLimit: number,
    afterLimit: number,
  ): { rows: MsgRow[]; hasMore: boolean } {
    const beforeFetched = this.browseBefore(
      botId,
      scope,
      scopeId,
      anchor.ts ?? 0,
      anchor.rid,
      beforeLimit + 1,
    );
    const afterFetched = this.browseAfter(
      botId,
      scope,
      scopeId,
      anchor.ts ?? 0,
      anchor.rid,
      afterLimit + 1,
    );
    const before = beforeFetched.slice(0, beforeLimit);
    const after = afterFetched.slice(0, afterLimit);
    return {
      rows: [...before, anchor, ...after].sort(
        (a, b) => (a.ts ?? 0) - (b.ts ?? 0) || a.rid - b.rid,
      ),
      hasMore:
        beforeFetched.length > beforeLimit || afterFetched.length > afterLimit,
    };
  }

  /** 聊天记录子消息（拍平行，按 ord 升序） */
  getRecords(
    botId: string,
    scope: MsgScope,
    scopeId: string,
    msgId: string,
  ): RecordRow[] {
    return this.recordsStmt.all(botId, scope, scopeId, msgId);
  }

  /**
   * 记录子行引用解析：msg_idx 锚查缓存补被引身份（不回写子行）；body 同 quoteOf 截断。
   */
  resolveQuoteRef(
    botId: string,
    scope: MsgScope,
    scopeId: string,
    q: {
      msgIdx?: string;
      body?: string;
      authorOpenid?: string | null;
      msgId?: string | null;
    },
  ): QuoteMsgData {
    let authorOpenid = q.authorOpenid ?? null;
    let msgId = q.msgId ?? null;
    if (q.msgIdx !== undefined && authorOpenid === null) {
      const hit = this.msgIdxStmt.get(botId, scope, scopeId, q.msgIdx);
      if (hit !== undefined) {
        authorOpenid = hit.author_openid;
        msgId = hit.msg_id;
      }
    }
    const first = (q.body ?? "").split("\n")[0] ?? "";
    const cps = Array.from(first);
    return {
      id: authorOpenid,
      msgId,
      body: cps.length > 50 ? `${cps.slice(0, 50).join("")}…` : first,
    };
  }

  // —— 已读水位（kv cursor:*） ——

  /**
   * 已读水位：某会话已被拉取到的 rowid 位置。语义 = "拉取即已读"：get_new 成功后由服务端
   * 自动推进，不暴露给 MCP 工具面。null = 从未拉取（全部消息算未读）。
   * 键格式保持稳定：群 scope 为 groupOpenid，私聊为 `c2c:{userOpenid}`，保证存量
   * 已读水位连续。
   */
  getCursor(botId: string, key: string): string | null {
    const row = this.kvGetStmt.get(`cursor:${botId}:${key}`);
    return row ? row.v : null;
  }

  /** 推进已读水位（服务端内部状态，get_new 专用；agent 不可见不可改） */
  setCursor(botId: string, key: string, cursor: string): void {
    this.kvSetStmt.run(`cursor:${botId}:${key}`, cursor);
  }

  // —— 整群删除（唯一人工清理通道，仅 WebUI 触发） ——

  /**
   * 删除某群全部缓存：消息（FTS 触发器随行清理）、记录子消息、名册、注册表、已读水位。
   * sends 发送账本保留（运维审计）；users 身份**不删**（跨会话存续）。返回各类删除行数。
   * 仅经 WebUI（/ui/api DELETE /groups/:id，admin token + 人工确认）触发。
   */
  purgeGroupAll(
    botId: string,
    groupOpenid: string,
  ): { messages: number; members: number; groups: number; cursors: number } {
    this.markAbbrDirty(botId); // 名册/注册表清空，缩写宇宙待重建
    const run = this.db.transaction(() => ({
      messages: this.db
        .prepare(
          "DELETE FROM messages WHERE bot_id = ? AND scope = 'group' AND scope_id = ?",
        )
        .run(botId, groupOpenid).changes,
      records: this.db
        .prepare(
          "DELETE FROM message_records WHERE bot_id = ? AND scope = 'group' AND scope_id = ?",
        )
        .run(botId, groupOpenid).changes,
      members: this.db
        .prepare("DELETE FROM members WHERE bot_id = ? AND group_openid = ?")
        .run(botId, groupOpenid).changes,
      groups: this.db
        .prepare("DELETE FROM groups WHERE bot_id = ? AND group_openid = ?")
        .run(botId, groupOpenid).changes,
      cursors: this.db
        .prepare<[string]>("DELETE FROM kv WHERE k = ?")
        .run(`cursor:${botId}:${groupOpenid}`).changes,
    }));
    const r = run();
    return {
      messages: r.messages,
      members: r.members,
      groups: r.groups,
      cursors: r.cursors,
    };
  }

  // —— 发送账本（sends 表）与主动额度（quota_daily 表） ——

  /** 幂等重放查询：同 回复目标+payload 且已受理（sent/pending_audit）的首次记录 */
  findSendReplay(
    botId: string,
    kind: string,
    replyMsgId: string,
    payloadHash: string,
  ): SendRow | null {
    const row = this.db
      .prepare<[string, string, string, string], SendRow>(
        `SELECT * FROM sends WHERE bot_id = ? AND kind = ? AND reply_msg_id = ? AND payload_hash = ?
         AND status IN ('sent', 'pending_audit') ORDER BY id ASC LIMIT 1`,
      )
      .get(botId, kind, replyMsgId, payloadHash);
    return row ?? null;
  }

  /** 被动窗口已用次数：除 failed（官方未受理）外的全部账本行 */
  countPassiveSends(botId: string, replyMsgId: string): number {
    return (
      this.db
        .prepare<[string, string], { n: number }>(
          "SELECT COUNT(*) AS n FROM sends WHERE bot_id = ? AND kind = 'passive' AND reply_msg_id = ? AND status != 'failed'",
        )
        .get(botId, replyMsgId)?.n ?? 0
    );
  }

  /** 下一个 msg_seq：账本内单调递增（含 failed 行，保证不复用官方可能已受理的序号） */
  nextMsgSeq(botId: string, replyMsgId: string): number {
    return (
      (this.db
        .prepare<[string, string], { m: number }>(
          "SELECT COALESCE(MAX(msg_seq), 0) AS m FROM sends WHERE bot_id = ? AND kind = 'passive' AND reply_msg_id = ?",
        )
        .get(botId, replyMsgId)?.m ?? 0) + 1
    );
  }

  /** 预订账本行（reservation 先行）：返回 rowid */
  insertSend(p: {
    bot_id: string;
    target_openid: string;
    kind: string;
    reply_msg_id: string | null;
    msg_seq: number | null;
    payload_hash: string | null;
    status: string;
  }): number {
    const info = this.insertSendStmt.run(
      p.bot_id,
      p.target_openid,
      p.kind,
      p.reply_msg_id,
      p.msg_seq,
      p.payload_hash,
      p.status,
      Date.now(),
    );
    return Number(info.lastInsertRowid);
  }

  updateSendStatus(
    id: number,
    status: string,
    providerMsgId?: string,
    errorCode?: number,
  ): void {
    this.updateSendStmt.run(
      status,
      providerMsgId ?? null,
      errorCode ?? null,
      id,
    );
  }

  /** 单群当日主动消息已发数（北京自然日，见 sender.beijingDate） */
  proactiveCountFor(botId: string, targetOpenid: string, date: string): number {
    const row = this.db
      .prepare<[string, string, string], { n: number }>(
        "SELECT proactive_count AS n FROM quota_daily WHERE bot_id = ? AND target_openid = ? AND date = ?",
      )
      .get(botId, targetOpenid, date);
    return row?.n ?? 0;
  }

  /** 当日额度记账 +1（无行则建） */
  incrQuotaDaily(botId: string, targetOpenid: string, date: string): void {
    this.incrQuotaStmt.run(botId, targetOpenid, date);
  }

  /** 当日主动消息已发总量（写路径负责记账，此处只读水位） */
  proactiveSentToday(botId: string, dateStr: string): number {
    return (
      this.db
        .prepare<[string, string], { n: number }>(
          "SELECT COALESCE(SUM(proactive_count), 0) AS n FROM quota_daily WHERE bot_id = ? AND date = ?",
        )
        .get(botId, dateStr)?.n ?? 0
    );
  }

  /** WebUI 发送记录：某 bot 对某会话的最近账本行（含审核回填状态，无消息内容） */
  recentSends(botId: string, targetOpenid: string, limit: number): SendRow[] {
    return this.db
      .prepare<[string, string, number], SendRow>(
        `
        SELECT id, bot_id, target_openid, kind, reply_msg_id, msg_seq,
               payload_hash, provider_msg_id, status, error_code, created_at
        FROM sends WHERE bot_id = ? AND target_openid = ?
        ORDER BY id DESC LIMIT ?
      `,
      )
      .all(botId, targetOpenid, limit);
  }

  /** MESSAGE_AUDIT 回填：定位该目标最早的 pending_audit 行，落到 pass/reject */
  applyAuditResult(
    botId: string,
    targetOpenid: string,
    status: "audit_pass" | "audit_reject",
  ): boolean {
    const row = this.db
      .prepare<[string, string], { id: number }>(
        "SELECT id FROM sends WHERE bot_id = ? AND target_openid = ? AND status = 'pending_audit' ORDER BY id ASC LIMIT 1",
      )
      .get(botId, targetOpenid);
    if (row === undefined) return false;
    this.updateSendStatus(row.id, status);
    return true;
  }

  // —— 运行时设置（kv）：bots 表归 BotRegistry 管，这里只管非 bot 维度设置 ——

  /** 运行时设置读（null=无档/坏档，调用方按安全默认处理） */
  private runtimeSettings(): z.infer<typeof RuntimeSettingsSchema> | null {
    const row = this.kvGetStmt.get(SETTINGS_KEY);
    if (row === undefined) return null;
    return parseJsonWith(RuntimeSettingsSchema, row.v);
  }

  /** 运行时设置合并写（settings:runtime:v1 同键多字段——覆盖写会抹掉其它开关） */
  private mergeRuntimeSettings(patch: {
    sendEnable?: boolean;
    oauthEnable?: boolean;
  }): void {
    const cur = this.runtimeSettings();
    this.kvSetStmt.run(
      SETTINGS_KEY,
      JSON.stringify({
        sendEnable: patch.sendEnable ?? cur?.sendEnable ?? false,
        oauthEnable: patch.oauthEnable ?? cur?.oauthEnable ?? false,
      }),
    );
  }

  /** 发送总开关（kv settings:runtime:v1）。缺省=关闭（安全默认）；坏档按关闭处理 */
  getSendEnable(): boolean {
    return this.runtimeSettings()?.sendEnable === true;
  }

  setSendEnable(v: boolean): void {
    this.mergeRuntimeSettings({ sendEnable: v });
  }

  /** OAuth 2.1 总开关（2026-12-12）。缺省=关闭（安全默认，同发送开关纪律）：
   *  关=/.well-known×2、/authorize、/token 一律标准 404（仿佛不存在，最小暴露面）
   *  且 /mcp 401 不带 WWW-Authenticate 质询头；开=即时生效（读端逐请求查，无需重启）。
   *  客户端配置不受开关影响（惰性留存，开了即用）。 */
  getOAuthEnable(): boolean {
    return this.runtimeSettings()?.oauthEnable === true;
  }

  setOAuthEnable(v: boolean): void {
    this.mergeRuntimeSettings({ oauthEnable: v });
  }

  /**
   * 启动引导（幂等）：发送总开关缺省 false（写操作默认关闭）；
   * admin token 缺失时现场生成（48hex，与 agent_token 同规格），created=true 时
   * 调用方必须打印一次（仅此一次，之后只存 kv admin:token:v1）。
   */
  ensureRuntime(): { adminToken: string; adminCreated: boolean } {
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO kv(k, v) VALUES (?, ?)",
    );
    insert.run(SETTINGS_KEY, JSON.stringify({ sendEnable: false }));
    const existing = this.kvGetStmt.get(ADMIN_TOKEN_KEY);
    if (existing !== undefined) {
      return { adminToken: existing.v, adminCreated: false };
    }
    const token = newAdminToken();
    insert.run(ADMIN_TOKEN_KEY, token);
    return { adminToken: token, adminCreated: true };
  }

  /** admin token（kv admin:token:v1）：WebUI/设置页管理凭证。null=尚未播种 */
  getAdminToken(): string | null {
    return this.kvGetStmt.get(ADMIN_TOKEN_KEY)?.v ?? null;
  }

  setAdminToken(v: string): void {
    this.kvSetStmt.run(ADMIN_TOKEN_KEY, v);
  }
}

const SETTINGS_KEY = "settings:runtime:v1";
const ADMIN_TOKEN_KEY = "admin:token:v1";
const TTS_CONFIG_KEY = "tts:config:v1";

/** Repo 零依赖静默 logger（测试/工具脚本缺省；生产 index.ts 注入引擎 logger） */
function noopLogger(): Logger {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    fatal: () => {},
    child: () => noopLogger(),
  };
}

function newAdminToken(): string {
  // 与 agent_token 同规格（48hex）；生成后仅存 kv，首次生成时打印一次
  return randomBytes(24).toString("hex");
}
