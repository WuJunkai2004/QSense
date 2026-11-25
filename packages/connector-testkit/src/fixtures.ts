// 通用 fixture：构造最小合法 NormalizedMessage，测试只覆盖关心的字段。
// 形状权威仍是 SDK 的 UnifiedMessageSchema；本函数只负责缺省值。

import type { NormalizedMessage } from "@qsense/connector-sdk";

export type MessageFixtureOverrides = Partial<NormalizedMessage>;

export function messageFixture(over: MessageFixtureOverrides = {}): NormalizedMessage {
  return {
    botId: "bot-test",
    scope: "group",
    scopeId: "scope-test",
    msgId: "msg-test",
    authorOpenid: "user-test",
    authorName: "测试用户",
    ts: 1_700_000_000_000,
    text: "hello",
    content: "hello",
    quote: null,
    records: [],
    mentions: [],
    attachments: [],
    rawJson: "{}",
    ...over,
  };
}