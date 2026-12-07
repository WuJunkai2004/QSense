// QQ 连接器纯插件面测试（包内独立可跑，只依赖插件自身 + SDK）：
// 声明面（caps / credentialSchema / login / 扩展工具）+ normalize 信封分派
// （群消息 / C2C / 开关与审核事件 / 非消费面丢弃）。
// normalize 直调 normalizeQqEnvelope——plugin.normalize 即其直通包装（plugin.ts），
// 类型上 RawEnvelope 窄信封不收 QQ 事件字段，泛型入口才是插件的真实口径。
// 实例级 WS 生命周期与发送走宿主集成（主仓 gateway/sender/qrbind/mcp）——官方 SDK
// 自管数据面，插件级无独立实例测试面（见主仓 AGENTS.md「分仓拓扑」）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { assertNormalizedInbound, createTestHost } from "@qsense/connector-testkit";
import { z } from "zod";
import { createQqConnector, normalizeQqEnvelope } from "../src/index";

const plugin = createQqConnector();

test("声明面：id/sdkRange/caps/credentialSchema/login/quota 工具形状", () => {
  assert.equal(plugin.id, "qq");
  assert.equal(plugin.sdkRange, "^2.6.0");
  assert.deepEqual(plugin.caps.scopes, ["group", "c2c"]);
  assert.equal(plugin.caps.passiveWindow, true, "群 5min/单聊 60min 被动窗口");
  assert.equal(plugin.caps.quota, true, "QQ 专属额度记账（quota 工具的依据）");
  assert.equal(plugin.caps.recall, true);
  assert.equal(plugin.caps.proactiveOptIn, true, "C2C 主动消息需用户 opt-in");
  assert.deepEqual(plugin.caps.media, {
    image: true,
    voice: true,
    video: false,
    file: true, // send_file（2026-12-07）：file_type=4 映射 + ≥5MB 分片，真机验证通过后翻转
  });
  // 凭据形状：appid+secret 必填；secret 是唯一敏感键（打码面）
  assert.deepEqual(plugin.credentialSchema.required, ["appid", "secret"]);
  assert.deepEqual(plugin.credentialSecrets, ["secret"]);
  // 扫码配对入口（WebUI qr-pair 面由 core 装配，路径由此声明）
  assert.deepEqual(plugin.login, {
    kind: "qr-pair",
    create: "/login/qr/create",
    poll: "/login/qr/poll",
  });
  // 平台扩展工具恒 1 个（quota）；基座 12 由 core 声明（宿主测试覆盖）
  assert.equal(plugin.tools?.length, 1);
  assert.equal(plugin.tools?.[0]?.name, "quota");
});

/** quota 工具输出形状（MCP 侧无 outputSchema；只取断言所需字段） */
const QuotaOut = z.object({
  send_enabled: z.boolean(),
  auth_level: z.string(),
  proactive_sent_today: z.number(),
  buckets: z.object({
    limits: z.object({
      qpm: z.number(),
      perRelationQpm: z.number(),
      perGroupDaily: z.number(),
    }),
    bot_bucket_remaining: z.number(),
    today_by_group: z.array(z.object({ group: z.string(), used: z.number() })),
    relation_remaining: z.record(z.string(), z.number()),
  }),
  limits: z.object({
    per_group_daily: z.number(),
    qpm: z.string(),
    passive_note: z.string(),
  }),
});

test("quota 工具：当日已发按北京时间自然日查询（与记账键同口径，不读 UTC 日期键）；输出为英文事实陈述与紧凑 JSON", async () => {
  const h = createTestHost();
  // 钉在 UTC 20:00（= 北京次日 04:00）：UTC 日期 ≠ 北京日期——按 UTC 日期查会读到「昨天」的合计
  const realNow = Date.now;
  Date.now = () => Date.parse("2026-12-06T20:00:00Z");
  try {
    await h.state.set(
      "qq:quota:2026-12-07",
      JSON.stringify({ targets: { G1: 3 } }),
    ); // 记账键（beijingDate）
    await h.state.set(
      "qq:quota:2026-12-06",
      JSON.stringify({ targets: { G1: 9 } }),
    ); // UTC 日期键：不得被读
    const out = await plugin.tools![0]!.call("{}", {
      host: h.host,
      botId: "10001",
      config: { authLevel: "certified", allowGroups: ["G1"] },
    });
    assert.notEqual(out.isError, true);
    const payload = QuotaOut.parse(JSON.parse(out.content[0]!.text));
    assert.equal(payload.proactive_sent_today, 3, "读北京日期键的合计");
    assert.deepEqual(payload.buckets.today_by_group, [{ group: "G1", used: 3 }]);
    // 模型可见面纪律：说明字段为英文事实陈述；结果为紧凑 JSON（无缩进）
    assert.match(payload.limits.qpm, /certified/);
    assert.match(payload.limits.passive_note, /Passive replies/);
    assert.equal(out.content[0]!.text, JSON.stringify(payload));
  } finally {
    Date.now = realNow;
  }
});

/** 官方 GROUP_MESSAGE_CREATE 事件形状（官方字段事实见主仓 AGENTS.md） */
const groupMsg = {
  id: "MSGID_1",
  author: {
    id: "author-openid-union",
    user_openid: "",
    member_openid: "MEMBER_OPENID_A",
    username: "小明",
    member_role: "member",
  },
  group_openid: "GROUP_OPENID_G1",
  content: "今晚一起开会吗",
  timestamp: "2026-10-24T20:00:00+08:00",
  mentions: [{ id: "MEMBER_OPENID_B", username: "小红" }],
  attachments: [],
};

test("normalize：群消息 → scope=group 成品消息 + group-seen(fullMsg) 效应；过契约形状断言", () => {
  const inbound = normalizeQqEnvelope("10001", {
    platform: "qq",
    type: "GROUP_MESSAGE_CREATE",
    data: groupMsg,
  });
  assert.ok(inbound, "官方形状必须产出");
  assertNormalizedInbound(inbound);
  assert.equal(inbound.messages.length, 1);
  const m = inbound.messages[0]!;
  assert.equal(m.botId, "10001");
  assert.equal(m.scope, "group");
  assert.equal(m.scopeId, "GROUP_OPENID_G1");
  assert.equal(m.msgId, "MSGID_1");
  assert.equal(m.authorOpenid, "MEMBER_OPENID_A", "群身份键=member_openid");
  assert.equal(m.authorName, "小明");
  assert.equal(m.text, "今晚一起开会吗");
  assert.deepEqual(
    inbound.effects,
    [{ kind: "group-seen", scopeId: "GROUP_OPENID_G1", fullMsg: true }],
    "全量消息证据 → 群注册表开关=1（效应由 core 落地）",
  );
});

test("normalize：C2C 消息 effects 为空（opt-in 走独立事件）；开关/审核事件 → 纯效应", () => {
  // C2C 消息本身：官方真实载荷 user_openid 仅在 author 内（M2-7 事实）
  const c2c = normalizeQqEnvelope("10001", {
    platform: "qq",
    type: "C2C_MESSAGE_CREATE",
    data: {
      id: "C1",
      content: "私聊你好",
      timestamp: "2026-10-24T21:00:00+08:00",
      author: { id: "C2C_OPENID_U1", user_openid: "C2C_OPENID_U1" },
    },
  });
  assert.ok(c2c);
  assertNormalizedInbound(c2c);
  assert.equal(c2c.messages[0]!.scope, "chat", "消息 scope 归一为 group|chat（c2c 只是 caps 概念）");
  assert.equal(c2c.messages[0]!.scopeId, "C2C_OPENID_U1");
  assert.deepEqual(c2c.effects, [], "消息不携带 opt-in 语义（C2C_MSG_RECEIVE 才是）");

  // opt-in 开关事件：纯效应（core 落 kv 裁决 chat 侧）
  assert.deepEqual(
    normalizeQqEnvelope("10001", {
      platform: "qq",
      type: "C2C_MSG_RECEIVE",
      data: { user_openid: "C2C_OPENID_U1" },
    }),
    { messages: [], effects: [{ kind: "chat-opt", scopeId: "C2C_OPENID_U1", allow: true }] },
  );
  // 群开关事件
  assert.deepEqual(
    normalizeQqEnvelope("10001", {
      platform: "qq",
      type: "GROUP_MSG_REJECT",
      data: { group_openid: "GROUP_OPENID_G1" },
    }),
    {
      messages: [],
      effects: [{ kind: "group-opt", scopeId: "GROUP_OPENID_G1", allow: false }],
    },
  );
  // 审核回执：target 兼容群/用户两种定位键
  assert.deepEqual(
    normalizeQqEnvelope("10001", {
      platform: "qq",
      type: "MESSAGE_AUDIT_REJECT",
      data: { group_openid: "GROUP_OPENID_G1" },
    }),
    { messages: [], effects: [{ kind: "audit", target: "GROUP_OPENID_G1", pass: false }] },
  );

  // 非消费面：空类型 / 未知类型 → null（守门丢弃，不产出消息与效应）
  assert.equal(normalizeQqEnvelope("10001", { platform: "qq", type: "", data: {} }), null);
  assert.equal(
    normalizeQqEnvelope("10001", { platform: "qq", type: "NO_SUCH_EVENT", data: {} }),
    null,
  );
});
