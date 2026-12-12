// OneBot v11 parser 单测：normalize 的平台语义翻译逐条断言
// （scope/id/atMe/AT 表示/附件/引用/占位/notice 伪消息与效应）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { assertNormalizedInbound } from "@qsense/connector-sdk";
import { normalizeOnebotInbound } from "../src/inbound/parser";
import type { OnebotInboundPayload, ObEvent } from "../src/protocol/wire";

const SELF = "2536456661";
const BOT = "bot-onebot";

function payload(event: ObEvent): OnebotInboundPayload {
  return { platform: "onebot", event };
}

function groupMessage(overrides: Partial<ObEvent> = {}, segments: ObEvent["message"] = [{ type: "text", data: { text: "早" } }]): ObEvent {
  return {
    time: 1700000000,
    self_id: Number(SELF),
    post_type: "message",
    message_type: "group",
    sub_type: "normal",
    message_id: 1001,
    user_id: 42,
    group_id: 987654,
    message: segments,
    raw_message: "早",
    sender: { user_id: 42, nickname: "Venti", card: "温迪", role: "member" },
    ...overrides,
  };
}

// —— 群消息 ——

test("群文本消息：scope/ids/authorName/role/ts/msgIdx", () => {
  const r = normalizeOnebotInbound(BOT, payload(groupMessage()));
  assert.ok(r !== null);
  assertNormalizedInbound(r);
  const m = r.messages[0]!;
  assert.equal(m.scope, "group");
  assert.equal(m.scopeId, "987654");
  assert.equal(m.msgId, "1001");
  assert.equal(m.authorOpenid, "42");
  assert.equal(m.authorName, "温迪"); // card 优先于 nickname
  assert.equal(m.authorRole, "member");
  assert.equal(m.ts, 1700000000000);
  assert.equal(m.text, "早");
  assert.equal(m.content, "早");
  assert.equal(m.msgIdx, "1001");
  assert.equal(m.atMe, false);
  assert.deepEqual(r.effects, [{ kind: "group-seen", scopeId: "987654", fullMsg: true }]);
});

test("群消息 @本bot：atMe=true + mentions + AT 表示进 text", () => {
  const r = normalizeOnebotInbound(
    BOT,
    payload(groupMessage({}, [
      { type: "at", data: { qq: SELF } },
      { type: "text", data: { text: " 在吗" } },
    ])),
  );
  const m = r!.messages[0]!;
  assert.equal(m.atMe, true);
  assert.deepEqual(m.mentions, [{ id: SELF }]);
  assert.equal(m.text, `<@${SELF}> 在吗`);
});

test("群消息 @他人：atMe=false，@all 渲染 <@everyone> 不进 mentions", () => {
  const r = normalizeOnebotInbound(
    BOT,
    payload(groupMessage({}, [
      { type: "at", data: { qq: "10001" } },
      { type: "text", data: { text: " " } },
      { type: "at", data: { qq: "all" } },
    ])),
  );
  const m = r!.messages[0]!;
  assert.equal(m.atMe, false);
  assert.deepEqual(m.mentions, [{ id: "10001" }]);
  assert.equal(m.text, "<@10001> <@everyone>");
});

test("群消息附件：image/record/video/file → ![附件n] 占位 + url/filename + 图片 content_type", () => {
  const r = normalizeOnebotInbound(
    BOT,
    payload(groupMessage({}, [
      { type: "image", data: { file: "a.image", url: "https://x/a.jpg" } },
      { type: "text", data: { text: "看" } },
      { type: "record", data: { file: "b.amr" } },
      { type: "file", data: { file: "doc.pdf", name: "doc.pdf", file_size: "1024" } },
    ])),
  );
  const m = r!.messages[0]!;
  assert.equal(m.attachments.length, 3);
  assert.deepEqual(
    m.attachments.map((a) => a.kind),
    ["image", "voice", "file"],
  );
  assert.equal(m.attachments[0]!.url, "https://x/a.jpg");
  assert.equal(m.attachments[0]!.filename, "a.image");
  // 图片 content_type 从扩展名推断（get_media 的 image/* 判定依据）；.image 非常规扩展 → JPEG 兜底
  assert.equal(m.attachments[0]!.content_type, "image/jpeg");
  assert.equal(m.attachments[2]!.size, 1024); // 字符串形态数字
  assert.equal(m.content, "![附件1]\n![附件2]\n![附件3] 看");
  assert.equal(m.text, "看");
});

test("图片 content_type：扩展名分派（png/gif/webp/bmp/jpeg 兜底）", () => {
  const r = normalizeOnebotInbound(
    BOT,
    payload(groupMessage({}, [
      { type: "image", data: { file: "x.png" } },
      { type: "image", data: { file: "y.gif" } },
      { type: "image", data: { file: "z.webp" } },
      { type: "image", data: { file: "E656756D64ECE3E7285A3EB301D79E2B.jpg" } },
      { type: "image", data: { file: "noname" } },
    ])),
  );
  const m = r!.messages[0]!;
  assert.deepEqual(
    m.attachments.map((a) => a.content_type),
    ["image/png", "image/gif", "image/webp", "image/jpeg", "image/jpeg"],
  );
});

test("引用：reply 段 → quote 锚点（正文留懒补）+ 后续文本正常", () => {
  const r = normalizeOnebotInbound(
    BOT,
    payload(groupMessage({}, [
      { type: "reply", data: { id: 555 } },
      { type: "text", data: { text: "说得对" } },
    ])),
  );
  const m = r!.messages[0]!;
  assert.deepEqual(m.quote, { msgIdx: "555", msgId: "555" });
  assert.equal(m.text, "说得对");
});

test("forward/json 段：结构占位行进 content 不进 text", () => {
  const r = normalizeOnebotInbound(
    BOT,
    payload(groupMessage({}, [
      { type: "forward", data: { id: "f1" } },
      { type: "json", data: { data: "{}" } },
    ])),
  );
  const m = r!.messages[0]!;
  assert.equal(m.content, "[合并转发]\n[卡片]");
  assert.equal(m.text, "");
  assert.deepEqual(m.records, []);
});

test("forward 段带 resolved 节点（实例层 get_forward_msg 注入）→ 摊成 records + 媒体进附件 + [聊天记录·N条]", () => {
  const resolved = [
    {
      time: 1700000001,
      sender: { user_id: 100, nickname: "阿猫", card: "猫" },
      message: [
        { type: "text", data: { text: "这09年的！" } },
        { type: "image", data: { file: "a.jpg", url: "https://x/a.jpg" } },
      ],
    },
    {
      time: 1700000002,
      sender: { user_id: 101, nickname: "狗" },
      message: [{ type: "image", data: { file: "b.png", url: "https://x/b.png" } }],
    },
  ];
  const r = normalizeOnebotInbound(
    BOT,
    payload(groupMessage({}, [{ type: "forward", data: { id: "f1", resolved } }])),
  );
  assert.ok(r !== null);
  assertNormalizedInbound(r); // 注入后产物仍守契约
  const m = r.messages[0]!;
  assert.equal(m.records.length, 2);
  assert.equal(m.records[0]!.text, "这09年的！");
  assert.equal(m.records[0]!.authorName, "猫"); // card 优先于 nickname
  assert.equal(m.records[0]!.authorOpenid, "100");
  assert.equal(m.records[0]!.ts, 1700000001000);
  assert.equal(m.records[0]!.attachments.length, 1);
  assert.equal(m.records[0]!.attachments[0]!.kind, "image");
  assert.equal(m.records[1]!.text, "");
  // 转发里的图也并入宿主附件，get_media 可按序号索引
  assert.deepEqual(m.attachments.map((a) => a.url), ["https://x/a.jpg", "https://x/b.png"]);
  // content：占位标记 + 媒体占位；转发正文不进宿主 text
  assert.equal(m.content.includes("[聊天记录·2条]"), true);
  assert.equal(m.text, "");
});

test("CQ 字符串形态事件（message 为 string）归一同构处理", () => {
  const ev = groupMessage({ message: undefined, raw_message: "[CQ:at,qq=2536456661] 签收" });
  const r = normalizeOnebotInbound(BOT, payload(ev));
  const m = r!.messages[0]!;
  assert.equal(m.atMe, true);
  assert.equal(m.text, `<@${SELF}> 签收`);
});

test("私聊消息：scope=chat + chat-opt 效应 + atMe 省略", () => {
  const ev: ObEvent = {
    time: 1700000000,
    self_id: Number(SELF),
    post_type: "message",
    message_type: "private",
    sub_type: "friend",
    message_id: 2002,
    user_id: 42,
    message: [{ type: "text", data: { text: "在吗" } }],
    sender: { user_id: 42, nickname: "Venti" },
  };
  const r = normalizeOnebotInbound(BOT, payload(ev));
  assert.ok(r !== null);
  assertNormalizedInbound(r);
  const m = r.messages[0]!;
  assert.equal(m.scope, "chat");
  assert.equal(m.scopeId, "42");
  assert.equal(m.atMe, undefined);
  assert.deepEqual(r.effects, [{ kind: "chat-opt", scopeId: "42", allow: true }]);
});

// —— notice（群成员变动） ——

test("notice group_increase 他人入群：[入群] 伪消息 + group-seen", () => {
  const ev: ObEvent = {
    time: 1700000100,
    self_id: Number(SELF),
    post_type: "notice",
    notice_type: "group_increase",
    group_id: 987654,
    user_id: 77,
  };
  const r = normalizeOnebotInbound(BOT, payload(ev));
  assert.ok(r !== null);
  const m = r.messages[0]!;
  assert.equal(m.scope, "group");
  assert.equal(m.scopeId, "987654");
  assert.equal(m.msgId, "nc-987654-77-1700000100");
  assert.equal(m.content, "[入群] 77 加入了群聊");
  assert.deepEqual(r.effects, [{ kind: "group-seen", scopeId: "987654", fullMsg: true }]);
});

test("notice group_increase 本 bot 入群：group-added 效应无消息", () => {
  const ev: ObEvent = {
    time: 1700000100,
    self_id: Number(SELF),
    post_type: "notice",
    notice_type: "group_increase",
    group_id: 987654,
    user_id: Number(SELF),
  };
  const r = normalizeOnebotInbound(BOT, payload(ev));
  assert.ok(r !== null);
  assert.deepEqual(r.messages, []);
  assert.deepEqual(r.effects, [{ kind: "group-added", scopeId: "987654" }]);
});

test("notice group_decrease kick_me：group-removed 效应无消息", () => {
  const ev: ObEvent = {
    time: 1700000100,
    self_id: Number(SELF),
    post_type: "notice",
    notice_type: "group_decrease",
    sub_type: "kick_me",
    group_id: 987654,
    user_id: Number(SELF),
  };
  const r = normalizeOnebotInbound(BOT, payload(ev));
  assert.ok(r !== null);
  assert.deepEqual(r.messages, []);
  assert.deepEqual(r.effects, [{ kind: "group-removed", scopeId: "987654" }]);
});

// —— 容错丢弃 ——

test("非消费事件：心跳 / request / 未知 notice → null", () => {
  assert.equal(
    normalizeOnebotInbound(BOT, payload({ self_id: 1, post_type: "meta_event", meta_event_type: "heartbeat" })),
    null,
  );
  assert.equal(
    normalizeOnebotInbound(BOT, payload({ self_id: 1, post_type: "request", request_type: "friend" })),
    null,
  );
  assert.equal(
    normalizeOnebotInbound(BOT, payload({ self_id: 1, post_type: "notice", notice_type: "group_recall" })),
    null,
  );
});

test("群消息缺 group_id / message_id 空缺 → 容错丢弃", () => {
  assert.equal(normalizeOnebotInbound(BOT, payload(groupMessage({ group_id: undefined }))), null);
  assert.equal(normalizeOnebotInbound(BOT, payload(groupMessage({ message_id: undefined }))), null);
});

test("message 与 raw_message 双缺 → 容错丢弃", () => {
  assert.equal(normalizeOnebotInbound(BOT, payload(groupMessage({ message: undefined, raw_message: undefined }))), null);
});
