// 出站组装单测：core wire（content/quote/media）→ OneBot 段数组；
// AT 标记解析（SDK 中立词表 <qs-at>/<qs-at-everyone>）、混排、空校验。

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildOutSegments, mediaSegment } from "../src/transport/outbound";

test("纯文本 → 单 text 段", () => {
  assert.deepEqual(buildOutSegments("你好"), [
    { type: "text", data: { text: "你好" } },
  ]);
});

test("AT 标记 → text/at 交替段（core 出站翻译产物=SDK 中立词表）", () => {
  const segs = buildOutSegments('叫 <qs-at id="42"/> 来开会');
  assert.deepEqual(segs, [
    { type: "text", data: { text: "叫 " } },
    { type: "at", data: { qq: "42" } },
    { type: "text", data: { text: " 来开会" } },
  ]);
});

test("@everyone 标记 → at all 段；QQ 官方标签不再识别（词汇归各平台插件）", () => {
  const segs = buildOutSegments("<qs-at-everyone/>集合");
  assert.deepEqual(segs, [
    { type: "at", data: { qq: "all" } },
    { type: "text", data: { text: "集合" } },
  ]);
  // 官方 `<qqbot-at-user>` 是别家线格式，解耦后不解析——按纯文本保留
  const legacy = buildOutSegments('叫 <qqbot-at-user id="42"/> 来');
  assert.deepEqual(legacy, [{ type: "text", data: { text: "叫 <qqbot-at-user id=\"42\"/> 来" } }]);
});

test("quote → 首段 reply（数字串转 Number）", () => {
  const segs = buildOutSegments("收到", undefined, "555");
  assert.deepEqual(segs, [
    { type: "reply", data: { id: 555 } },
    { type: "text", data: { text: "收到" } },
  ]);
});

test("media → 尾部媒体段（base64:// 直传）", () => {
  const seg = mediaSegment(
    { kind: "image", handle: "h1" },
    { buffer: Buffer.from("png-bytes"), fileName: "a.png" },
  );
  assert.deepEqual(buildOutSegments("图", { segment: seg }), [
    { type: "text", data: { text: "图" } },
    { type: "image", data: { file: `base64://${Buffer.from("png-bytes").toString("base64")}` } },
  ]);
});

test("voice → record 段；file 段带 name", () => {
  const mat = { buffer: Buffer.from("x"), fileName: "v.mp3" };
  assert.equal(mediaSegment({ kind: "voice", handle: "h" }, mat).type, "record");
  const f = mediaSegment({ kind: "file", handle: "h" }, mat);
  assert.deepEqual(f, { type: "file", data: { file: `base64://${Buffer.from("x").toString("base64")}`, name: "v.mp3" } });
});

test("content 全空 + 无媒体 → 拒绝（可操作错误）", () => {
  assert.throws(() => buildOutSegments(""), /消息内容为空/);
  assert.throws(() => buildOutSegments("", undefined, "555"), /消息内容为空/);
});

test("纯 at 段（无文本）合法；纯 quote 无实质段拒绝", () => {
  const atOnly = buildOutSegments('<qs-at id="42"/>');
  assert.deepEqual(atOnly, [{ type: "at", data: { qq: "42" } }]);
});
