// connector-qq 协议面规格：语义 wire → QQ 官方线格式。
// 全部对应已真机验证的官方受理形态，勿改断言。

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildProactiveBody,
  buildReplyBody,
  createQqNet,
  extractBizCode,
  fileTypeOf,
  isUploadDailyLimitError,
  qqSendError,
  scopeToApi,
  sourceSizeOf,
  type QQSendApi,
  type QqSendBody,
} from "../src/index";
import type {
  MediaSourceWire,
  ProactiveWire,
  ReplyWire,
  UploadMediaWire,
} from "@qsense/connector-sdk";

const CREDS = { appid: "10001", secret: "s" };

/** QQ 官方码错误 mock（ApiError 形状：bizCode/httpStatus） */
class FakeApiError extends Error {
  override name = "ApiError";
  constructor(
    readonly bizCode: number,
    readonly httpStatus = 400,
  ) {
    super(`biz ${bizCode}`);
  }
}

test("sendError 语义面（契约 v2.2.2）：官方码判定 + 包内可操作文案；未登记码 undefined 走 core 兜底", () => {
  // 审核受理判定（304023/304024）与降级判定（304036）
  assert.equal(qqSendError.isAuditPending?.(new FakeApiError(304023)), true);
  assert.equal(qqSendError.isAuditPending?.(new FakeApiError(304024)), true);
  assert.equal(qqSendError.isAuditPending?.(new FakeApiError(40054002)), false);
  assert.equal(qqSendError.isMarkdownDowngrade?.(new FakeApiError(304036)), true);
  assert.equal(qqSendError.isMarkdownDowngrade?.(new FakeApiError(40054002)), false);

  // describe：审核码给 pending_audit 文案（含官方码）；登记码给可操作解释
  const audit = qqSendError.describe?.(new FakeApiError(304023));
  assert.match(audit ?? "", /人工审核/);
  assert.match(audit ?? "", /304023/);
  assert.match(qqSendError.describe?.(new FakeApiError(40054002)) ?? "", /禁言/);
  const quota = qqSendError.describe?.(new FakeApiError(40034100));
  assert.match(quota ?? "", /频控/);
  assert.match(quota ?? "", /30 条\/分钟/); // qpm 参数插值
  // 未登记码 / 无业务码 → undefined（core 通用兜底接管）
  assert.equal(qqSendError.describe?.(new FakeApiError(99999999)), undefined);
  assert.equal(qqSendError.describe?.(new Error("网络炸了")), undefined);
});

function replyWire(over: Partial<ReplyWire> = {}): ReplyWire {
  return {
    botId: "10001",
    target: "G1",
    scope: "group",
    content: "hi",
    ...over,
  };
}

test("replyBody：纯文本 = msg_type 0 + msg_id/msg_seq；quote → message_reference（ignore_get_message_error 兜底）", () => {
  const plain = buildReplyBody(
    replyWire({ msgId: "M1", msgSeq: 2 }),
  );
  assert.deepEqual(plain, {
    msg_type: 0,
    content: "hi",
    msg_id: "M1",
    msg_seq: 2,
  });

  const quoted = buildReplyBody(
    replyWire({ msgId: "M1", msgSeq: 1, quoteMsgId: "M1" }),
  );
  assert.deepEqual(quoted, {
    msg_type: 0,
    content: "hi",
    msg_id: "M1",
    msg_seq: 1,
    message_reference: { message_id: "M1", ignore_get_message_error: true },
  });
});

test("replyBody：markdown = msg_type 2（304036 降级前形态）", () => {
  const body = buildReplyBody(
    replyWire({ content: "# 标题", markdown: true, msgId: "M1", msgSeq: 1 }),
  );
  assert.deepEqual(body, {
    msg_type: 2,
    markdown: { content: "# 标题" },
    msg_id: "M1",
    msg_seq: 1,
  });
});

test("replyBody：富媒体 = msg_type 7 + media.file_info（2026-10-27 真机：可走被动窗、可带引用块）", () => {
  const body = buildReplyBody(
    replyWire({
      content: "看看这只猫",
      msgId: "M_PIC",
      msgSeq: 1,
      media: { kind: "image", handle: "FILEINFO_1" },
    }),
  );
  assert.deepEqual(body, {
    msg_type: 7,
    content: "看看这只猫",
    media: { file_info: "FILEINFO_1" },
    msg_id: "M_PIC",
    msg_seq: 1,
  });

  const withQuote = buildReplyBody(
    replyWire({
      content: "",
      media: { kind: "voice", handle: "F1" },
      msgId: "C1",
      msgSeq: 1,
      quoteMsgId: "C1",
    }),
  );
  assert.deepEqual(withQuote, {
    msg_type: 7,
    content: "",
    media: { file_info: "F1" },
    msg_id: "C1",
    msg_seq: 1,
    message_reference: { message_id: "C1", ignore_get_message_error: true },
  });
});

test("proactiveBody：主动消息无 msg_id/msg_seq；文本/媒体/引用块三形态（真机验证受理）", () => {
  const text = buildProactiveBody({ botId: "1", target: "G1", scope: "group", content: "早" });
  assert.deepEqual(text, { msg_type: 0, content: "早" });

  const media = buildProactiveBody({
    botId: "1",
    target: "G1",
    scope: "group",
    content: "配文",
    media: { kind: "image", handle: "F2" },
  });
  assert.deepEqual(media, {
    msg_type: 7,
    media: { file_info: "F2" },
    content: "配文",
  });

  const quoted = buildProactiveBody({
    botId: "1",
    target: "G1",
    scope: "group",
    content: "x",
    quoteMsgId: "M_OLD",
  });
  assert.deepEqual(quoted, {
    msg_type: 0,
    content: "x",
    message_reference: { message_id: "M_OLD", ignore_get_message_error: true },
  });

  // markdown 形态（出站 AT 标签仅 markdown 渲染；2026-11-19 官方「文本交互」页）。
  // 解耦（2026-12-02）：core 翻译产物是 SDK 中立标记 `<qs-at>`，本包转译官方标签。
  const md = buildProactiveBody({
    botId: "1",
    target: "G1",
    scope: "group",
    content: "<qs-at id=\"U1\"/> 早",
    markdown: true,
  });
  assert.deepEqual(md, { msg_type: 2, markdown: { content: "<qqbot-at-user id=\"U1\"/> 早" } });

  const mdQuoted = buildProactiveBody({
    botId: "1",
    target: "G1",
    scope: "group",
    content: "<qs-at id=\"U1\"/> 早",
    markdown: true,
    quoteMsgId: "M_OLD",
  });
  assert.deepEqual(mdQuoted, {
    msg_type: 2,
    markdown: { content: "<qqbot-at-user id=\"U1\"/> 早" },
    message_reference: { message_id: "M_OLD", ignore_get_message_error: true },
  });

  // 中立标记直写（core 未升级 markdown）→ 本包按 AT 标签检出强制 msg_type=2
  const mdForced = buildProactiveBody({
    botId: "1",
    target: "G1",
    scope: "group",
    content: "<qs-at id=\"U1\"/> 直写",
    markdown: false,
  });
  assert.deepEqual(mdForced, { msg_type: 2, markdown: { content: "<qqbot-at-user id=\"U1\"/> 直写" } });

  // everyone 形态同样转译；官方格式直写透传兼容（词汇归本包，向后兼容既有用法）
  const mdEveryone = buildProactiveBody({
    botId: "1",
    target: "G1",
    scope: "group",
    content: "<qs-at-everyone/> 集合",
    markdown: false,
  });
  assert.deepEqual(mdEveryone, { msg_type: 2, markdown: { content: "<qqbot-at-everyone/> 集合" } });
  const mdLegacy = buildProactiveBody({
    botId: "1",
    target: "G1",
    scope: "group",
    content: "<qqbot-at-user id=\"U1\"/> 官方直写",
    markdown: false,
  });
  assert.deepEqual(mdLegacy, { msg_type: 2, markdown: { content: "<qqbot-at-user id=\"U1\"/> 官方直写" } });

  // 无 AT：纯文本不误升级（无标记零开销路径）
  const plain = buildProactiveBody({
    botId: "1",
    target: "G1",
    scope: "group",
    content: "早",
    markdown: false,
  });
  assert.deepEqual(plain, { msg_type: 0, content: "早" });
});

test("scopeToApi：core 会话形态标签 → 官方 API scope（chat→c2c，group→group）", () => {
  assert.equal(scopeToApi("chat"), "c2c");
  assert.equal(scopeToApi("group"), "group");
  // T7：词表外的值不再静默回落 "group"，抛可操作错误（防止 typo 把单聊发进群）
  assert.throws(() => scopeToApi("c2c"));
});

test("createQqNet：wire → QQSendApi 映射（scope/目标/凭据/线格式/回执）", async () => {
  const calls: Array<{
    scope: string;
    targetId: string;
    body: QqSendBody;
  }> = [];
  const uploads: Array<{
    scope: string;
    targetId: string;
    kind: string;
    src: MediaSourceWire;
  }> = [];
  const recalls: Array<{ scope: string; targetId: string; messageId: string }> = [];
  const net = createQqNet({
    creds: { botId: "10001", platform: "qq", credential: CREDS },
    tokenManager: {} as never,
    log: { debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } },
    apiFor: (): QQSendApi => ({
      sendRaw: async (scope, targetId, creds, body) => {
        assert.deepEqual(creds, { appId: "10001", clientSecret: "s" });
        calls.push({ scope, targetId, body });
        return { id: `PM_${calls.length}` };
      },
      recallMessage: async (scope, targetId, messageId) => {
        recalls.push({ scope, targetId, messageId });
      },
      uploadMedia: async (scope, targetId, _creds, src, kind, _fileName) => {
        uploads.push({ scope, targetId, kind, src });
        return `FILEINFO_${uploads.length}`;
      },
    }),
  });

  // 被动回复：chat → c2c scope
  const receipt = await net.reply!(
    replyWire({ scope: "chat", target: "U1", msgId: "C1", msgSeq: 1 }),
  );
  assert.deepEqual(receipt, { providerMsgId: "PM_1" });
  assert.equal(calls[0]!.scope, "c2c");
  assert.equal(calls[0]!.targetId, "U1");
  assert.equal(calls[0]!.body.msg_id, "C1");

  // 主动：group scope
  const p: ProactiveWire = { botId: "10001", target: "G1", scope: "group", content: "早" };
  await net.proactive!(p);
  assert.equal(calls[1]!.scope, "group");
  assert.equal(calls[1]!.body.msg_id, undefined);

  // 撤回
  await net.recall!({
    botId: "10001",
    target: "G1",
    scope: "group",
    providerMsgId: "PM_1",
  });
  assert.deepEqual(recalls[0], { scope: "group", targetId: "G1", messageId: "PM_1" });

  // 上传：voice 类别 + file 源直通
  const up: UploadMediaWire = {
    botId: "10001",
    target: "G1",
    scope: "group",
    kind: "voice",
    source: { kind: "url", url: "https://example.com/a.mp3" },
  };
  const upR = await net.uploadMedia!(up);
  assert.deepEqual(upR, { handle: "FILEINFO_1" });
  assert.equal(uploads[0]!.kind, "voice");
  assert.deepEqual(uploads[0]!.src, { kind: "url", url: "https://example.com/a.mp3" });
});

test("fileTypeOf：core MediaKind → 官方 file_type 穷尽映射（file=4 为 send_file 落地新增，此前非语音一律 IMAGE）", () => {
  // 线值（官方 MediaFileType）：1 图 / 2 视频 / 3 语音 / 4 文件（任意格式，卡片可下载）
  assert.equal(fileTypeOf("image"), 1);
  assert.equal(fileTypeOf("voice"), 3);
  assert.equal(fileTypeOf("file"), 4);
  // video：core v1 不产出（视频只按附件发），映射补全保持 switch 穷尽
  assert.equal(fileTypeOf("video"), 2);
});

test("sourceSizeOf：官方 computeSourceSize 镜像——URL 源 null；file 源 fs.stat（失败回落 null）；b64 源按解码后大小", async () => {
  assert.equal(
    await sourceSizeOf({ kind: "url", url: "https://example.com/a.bin" }),
    null,
    "URL 源大小未知，由平台下载转存自判",
  );
  // b64："hello world" 的 base64 → 解码 11 字节
  assert.equal(await sourceSizeOf({ kind: "b64", data: "aGVsbG8gd29ybGQ=" }), 11);

  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qq-net-test-"));
  try {
    const big = path.join(dir, "big.bin");
    await fs.writeFile(big, Buffer.alloc(6 * 1024 * 1024));
    assert.equal(
      await sourceSizeOf({ kind: "file", path: big }),
      6 * 1024 * 1024,
      "file 源（服务端资产路径）取 fs.stat 大小",
    );
    assert.equal(
      await sourceSizeOf({ kind: "file", path: path.join(dir, "missing.bin") }),
      null,
      "stat 失败回落 null → 走直传由官方 API 报具体错误",
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("createQqNet：send_file 形态——kind=file 与 wire.fileName 透传到发送 API（引用裁决：文件不带引用块，与上传无关）", async () => {
  const seen: Array<{ kind: string; fileName?: string }> = [];
  const net = createQqNet({
    creds: { botId: "10001", platform: "qq", credential: CREDS },
    tokenManager: {} as never,
    log: { debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } },
    apiFor: (): QQSendApi => ({
      sendRaw: async () => ({ id: "PM_F" }),
      recallMessage: async () => {},
      uploadMedia: async (_scope, _targetId, _creds, _src, kind, fileName) => {
        seen.push({ kind, fileName });
        return "FILEINFO_F";
      },
    }),
  });
  await net.uploadMedia!({
    botId: "10001",
    target: "G1",
    scope: "group",
    kind: "file",
    source: { kind: "file", path: "C:/assets/e984f5b35ad561ce378207b00bfd4239" },
    fileName: "qs-file-test.pdf",
  });
  assert.deepEqual(seen, [{ kind: "file", fileName: "qs-file-test.pdf" }]);
});

test("sendError 语义面（send_file 扩展）：850019 不支持的文件格式；40093002 当日容量上限（UploadDailyLimitExceededError 不带 bizCode，按错误名识别）", () => {
  const fmt = qqSendError.describe?.(new FakeApiError(850019));
  assert.match(fmt ?? "", /850019/);
  assert.match(fmt ?? "", /格式/);

  // 官方 SDK 形态：upload_prepare 回 40093002 时抛 UploadDailyLimitExceededError——
  // 无 bizCode，name 固定为 "UploadDailyLimitExceededError"
  class FakeDailyLimitError extends Error {
    override name = "UploadDailyLimitExceededError";
    constructor() {
      super("upload_prepare fallback");
    }
  }
  const daily = new FakeDailyLimitError();
  assert.equal(isUploadDailyLimitError(daily), true, "按错误名识别");
  assert.equal(extractBizCode(daily), null, "该错误不带 bizCode");
  assert.match(qqSendError.describe?.(daily) ?? "", /40093002/);
  assert.match(qqSendError.describe?.(daily) ?? "", /容量上限/);

  // 直传路径直接回码的形态（ApiError 带 bizCode）同样识别
  assert.equal(isUploadDailyLimitError(new FakeApiError(40093002)), true);
  assert.match(qqSendError.describe?.(new FakeApiError(40093002)) ?? "", /40093002/);
  // 其他错误不受影响
  assert.equal(isUploadDailyLimitError(new FakeApiError(40034004)), false);
  assert.equal(isUploadDailyLimitError(new Error("网络错误")), false);
});
