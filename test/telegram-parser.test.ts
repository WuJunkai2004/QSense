// Telegram 入站集成测试（宿主侧）：私聊 opt-in 等价映射、群注册表/sessions 登记、
// 表驱动 ingest 路由。纯 parser 形状测试已下沉到 packages/connector-telegram/test/parser.test.ts。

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
import {
  createTelegramConnector,
  type TelegramInboundPayload,
  type TelegramUpdate,
} from "@qsense/connector-telegram";
import { createIngestPipeline } from "../src/connectors/ingest";
import { Repo } from "../src/store/repo";
import { openDatabase, runMigrations, type DB } from "../src/store/db";
import { migrations } from "../src/store/migrations";

/** 表驱动 ingest 台架：真 telegram 插件（QQ 分支测试另行注册 qq 插件） */
function makePipeline(repo: Repo, withQq = false) {
  const plugins = new ConnectorRegistry();
  plugins.register(createTelegramConnector());
  if (withQq) plugins.register(createQqConnector());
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

function payloadOf(update: TelegramUpdate): TelegramInboundPayload {
  return { platform: "telegram", update };
}

const GROUP_TEXT = {
  update_id: 1,
  message: {
    message_id: 42,
    from: { id: 42, first_name: "Venti", last_name: "Barbatos" },
    chat: { id: -100999, type: "supergroup", title: "测试群" },
    date: 1700000000,
    text: "hello @roujia_bot",
    entities: [
      { type: "mention", offset: 6, length: 11 },
    ],
  },
};

test("parser：私聊 → scope chat；handler 私聊落 C2C 开关（opt-in 等价映射）", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-parser-"));
  try {
    const db: DB = openDatabase(dir);
    runMigrations(db, migrations);
    const repo = new Repo(db);
    const priv = {
      update_id: 5,
      message: {
        message_id: 45,
        from: { id: 42, first_name: "Venti" },
        chat: { id: 42, type: "private" },
        date: 1700000003,
        text: "私聊消息",
      },
    };
    // 入库走真管线（信封 platform 路由 → 插件 normalize → chat-opt 效应落地）
    makePipeline(repo)({ botId: "TG", payload: payloadOf(priv) });
    // 缓存行 + 会话注册表 + opt-in 映射
    assert.equal(repo.detectSessionKind("TG", "42"), "chat");
    assert.equal(repo.getC2cSwitch("TG", "42"), true);
    const row = db
      .prepare(
        "SELECT scope, scope_id, msg_id FROM messages WHERE bot_id='TG'",
      )
      .get() as { scope: string; scope_id: string; msg_id: string };
    assert.deepEqual(row, { scope: "chat", scope_id: "42", msg_id: "45" });
    db.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      /* best-effort */
    }
  }
});

test("handler：群消息 → messages + groups 在册（开关=1）+ sessions 登记", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-parser-group-"));
  try {
    const db: DB = openDatabase(dir);
    runMigrations(db, migrations);
    const repo = new Repo(db);
    // 群消息经真管线落库 + group-seen 效应（群注册表在册、开关=1）
    makePipeline(repo)({ botId: "TG", payload: payloadOf(GROUP_TEXT) });
    assert.equal(repo.detectSessionKind("TG", "-100999"), "group");
    const grp = db
      .prepare(
        "SELECT full_msg_enabled FROM groups WHERE bot_id='TG' AND group_openid='-100999'",
      )
      .get() as { full_msg_enabled: number };
    assert.equal(grp.full_msg_enabled, 1);
    db.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      /* best-effort */
    }
  }
});

test("ingest 管线（表驱动）：telegram / qq 信封各归各的插件 normalize", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-ingest-"));
  try {
    const db: DB = openDatabase(dir);
    runMigrations(db, migrations);
    const repo = new Repo(db);
    const pipeline = makePipeline(repo, true);
    // telegram 分支
    pipeline({ botId: "TG", payload: payloadOf(GROUP_TEXT) });
    assert.equal(repo.detectSessionKind("TG", "-100999"), "group");
    // QQ 信封分支（platform 盖章 → qq 插件 normalize → 效应落地）
    const qqEnvelope = {
      platform: "qq",
      type: "GROUP_MESSAGE_CREATE",
      data: {
        id: "qqmsg-1",
        content: "qq 内容",
        group_openid: "QQG",
        author: { member_openid: "u1" },
      },
    };
    pipeline({ botId: "QQBOT", payload: qqEnvelope });
    assert.equal(repo.detectSessionKind("QQBOT", "QQG"), "group");
    db.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      /* best-effort */
    }
  }
});