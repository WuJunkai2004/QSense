// 宿主测试共享 fixture：消息入库只写关心的字段，其余用最小合法缺省。

import type { NormalizedMessage } from "@qsense/connector-sdk";
import type { Repo } from "../../src/store/repo";

/** 必填定位键（其余字段有缺省） */
type SeedKey = "botId" | "scope" | "scopeId" | "msgId";

export function saveTestMessage(
  repo: Repo,
  over: Partial<NormalizedMessage> & Pick<NormalizedMessage, SeedKey>,
): void {
  repo.saveMessage({
    authorOpenid: "u-test",
    ts: Date.now(),
    text: "",
    content: "",
    quote: null,
    records: [],
    mentions: [],
    attachments: [],
    rawJson: "{}",
    ...over,
  });
}