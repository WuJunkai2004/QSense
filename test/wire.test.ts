// OneBot v11 wire 层单测：CQ 码解析、事件 schema 结构守门、id 归一助手。

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ObEventSchema,
  ObUnitResultSchema,
  obIdParam,
  obIdStr,
  parseCqMessage,
} from "../src/protocol/wire";

// —— parseCqMessage（message 为 CQ 码字符串形态的归一） ——

test("CQ 解析：纯文本无 CQ 码", () => {
  assert.deepEqual(parseCqMessage("hello world"), [
    { type: "text", data: { text: "hello world" } },
  ]);
});

test("CQ 解析：文本与 at/image 混排", () => {
  const segs = parseCqMessage("看这张[CQ:at,qq=10001][CQ:image,file=abc.image,url=https://x/y.jpg]");
  assert.deepEqual(segs, [
    { type: "text", data: { text: "看这张" } },
    { type: "at", data: { qq: "10001" } },
    { type: "image", data: { file: "abc.image", url: "https://x/y.jpg" } },
  ]);
});

test("CQ 解析：开头即 CQ 码 / 尾部文本保留", () => {
  const segs = parseCqMessage("[CQ:face,id=5]哈哈");
  assert.deepEqual(segs, [
    { type: "face", data: { id: "5" } },
    { type: "text", data: { text: "哈哈" } },
  ]);
});

test("CQ 解析：未知段类型保留（parser 侧忽略）不丢文本", () => {
  const segs = parseCqMessage("a[CQ:music,type=qq,id=1]b");
  assert.equal(segs.length, 3);
  assert.equal(segs[0]!.type, "text");
  assert.equal(segs[1]!.type, "music");
  assert.equal(segs[2]!.type, "text");
});

// —— ObEventSchema（结构守门：词表开放） ——

test("事件 schema：最小群消息事件通过", () => {
  const r = ObEventSchema.safeParse({
    time: 1700000000,
    self_id: 2536456661,
    post_type: "message",
    message_type: "group",
    message_id: 123,
    user_id: 42,
    group_id: 987,
    message: [{ type: "text", data: { text: "hi" } }],
    sender: { user_id: 42, nickname: "V", card: "", role: "member" },
  });
  assert.equal(r.success, true);
});

test("事件 schema：message_id 字符串形态（NapCat 类实现）通过", () => {
  const r = ObEventSchema.safeParse({
    self_id: "2536456661",
    post_type: "meta_event",
    meta_event_type: "heartbeat",
    interval: 5000,
  });
  assert.equal(r.success, true);
});

test("事件 schema：缺 post_type 拒绝", () => {
  const r = ObEventSchema.safeParse({ self_id: 1 });
  assert.equal(r.success, false);
});

// —— id 归一助手 ——

test("obIdParam：纯数字串转 Number，字符串 uid 原样", () => {
  assert.equal(obIdParam("123456"), 123456);
  assert.equal(obIdParam("-100999"), -100999);
  assert.equal(obIdParam("Mj0xAbCd"), "Mj0xAbCd");
  assert.equal(obIdParam(42), 42);
});

test("obIdStr：统一字符串化（undefined → 空串）", () => {
  assert.equal(obIdStr(42), "42");
  assert.equal(obIdStr("x"), "x");
  assert.equal(obIdStr(undefined), "");
});

test("ObUnitResultSchema：null / 空对象 / 缺失均通过", () => {
  assert.equal(ObUnitResultSchema.safeParse(null).success, true);
  assert.equal(ObUnitResultSchema.safeParse({}).success, true);
  assert.equal(ObUnitResultSchema.safeParse(undefined).success, true);
  assert.equal(ObUnitResultSchema.safeParse(42).success, false);
});
