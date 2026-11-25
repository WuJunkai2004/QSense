// 微信入站集成测试（宿主侧）：真管线入库/会话注册表/opt-in + raw 打码 + 引用懒补 + 幂等、
// 多平台表驱动路由。纯 parser 形状测试已下沉到 packages/connector-weixin/test/parser.test.ts。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConnectorRegistry,
  type ConnectorLogger,
} from "@qsense/connector-sdk";
import { createQqConnector } from "@qsense/connector-qq";
import { createTelegramConnector } from "@qsense/connector-telegram";
import {
  MessageItemType,
  MessageType,
  createWeixinConnector,
  type WeixinInboundPayload,
  type WeixinMessage,
} from "@qsense/connector-weixin";
import { createIngestPipeline } from "../src/connectors/ingest";
import { Repo } from "../src/store/repo";
import { openDatabase, runMigrations, type DB } from "../src/store/db";
import { migrations } from "../src/store/migrations";

const BOT = "b0f5860fdecb-im-bot";
const USER = "f2d8a1c4b7e9@im.wechat";
const TS = 1795497600000;

function textMsg(over: Partial<WeixinMessage> = {}): WeixinMessage {
  return {
    message_id: "7656119901234567890",
    from_user_id: USER,
    to_user_id: "b0f5860fdecb@im.bot",
    message_type: MessageType.USER,
    message_state: 2,
    create_time_ms: TS,
    context_token: "ctx-secret-token",
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: "你好，雅南" } }],
    ...over,
  };
}

function payloadOf(
  message: WeixinMessage,
  extra: Partial<WeixinInboundPayload> = {},
): WeixinInboundPayload {
  return { platform: "weixin", message, ...extra };
}

/** 表驱动 ingest 台架：qq / telegram / weixin 三插件并存，信封各归各的 parser */
function makePipeline(repo: Repo) {
  const plugins = new ConnectorRegistry();
  plugins.register(createQqConnector());
  plugins.register(createTelegramConnector());
  plugins.register(createWeixinConnector());
  const log: ConnectorLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    fatal: () => undefined,
    child: () => log,
  };
  return createIngestPipeline({ repo, log, plugins });
}

function openDb(): { db: DB; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "wx-parser-"));
  const db = openDatabase(dir);
  runMigrations(db, migrations);
  return { db, dir };
}

function closeDb(db: DB, dir: string): void {
  db.close();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    /* best-effort */
  }
}

test("真管线：入库行/会话注册表/opt-in + raw 打码 + 引用懒补（msgIdx=message_id）+ 幂等", () => {
  const { db, dir } = openDb();
  try {
    const repo = new Repo(db);
    const pipeline = makePipeline(repo);
    pipeline({ botId: BOT, payload: payloadOf(textMsg({ message_id: "100" })) });
    assert.equal(repo.detectSessionKind(BOT, USER), "chat");
    assert.equal(repo.getC2cSwitch(BOT, USER), true);
    const row = db
      .prepare(
        "SELECT scope, scope_id, msg_id, msg_idx, raw_json FROM messages WHERE bot_id = ? AND msg_id = '100'",
      )
      .get(BOT) as { scope: string; scope_id: string; msg_id: string; msg_idx: string; raw_json: string };
    assert.deepEqual(
      { scope: row.scope, scope_id: row.scope_id, msg_id: row.msg_id, msg_idx: row.msg_idx },
      { scope: "chat", scope_id: USER, msg_id: "100", msg_idx: "100" },
    );
    assert.equal(JSON.parse(row.raw_json).context_token, "<redacted>");
    // 第二条以 ID-only 引用第一条 → core 懒补被引作者/消息 id
    pipeline({
      botId: BOT,
      payload: payloadOf(
        textMsg({
          message_id: "101",
          item_list: [
            { type: MessageItemType.TEXT, text_item: { text: "你刚说什么？" }, ref_msg: { svr_id: "100" } },
          ],
        }),
      ),
    });
    const q = repo.quoteOf(repo.getMessageByMsgId(BOT, "chat", USER, "101")!);
    assert.equal(q?.id, USER);
    assert.equal(q?.msgId, "100");
    // 幂等：同消息重放不重复入库
    pipeline({ botId: BOT, payload: payloadOf(textMsg({ message_id: "100" })) });
    const n = db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE bot_id = ?")
      .get(BOT) as { n: number };
    assert.equal(Number(n.n), 2);
  } finally {
    closeDb(db, dir);
  }
});

test("多平台并存：weixin 信封只进 weixin parser（qq / telegram 插件同注册表不受扰）", () => {
  const { db, dir } = openDb();
  try {
    const repo = new Repo(db);
    const pipeline = makePipeline(repo);
    pipeline({
      botId: "QQBOT",
      payload: {
        platform: "qq",
        type: "GROUP_MESSAGE_CREATE",
        data: { id: "q1", content: "qq", group_openid: "G", author: { member_openid: "u1" } },
      },
    });
    pipeline({ botId: BOT, payload: payloadOf(textMsg({ message_id: "1" })) });
    assert.equal(repo.detectSessionKind("QQBOT", "G"), "group");
    assert.equal(repo.detectSessionKind(BOT, USER), "chat");
  } finally {
    closeDb(db, dir);
  }
});