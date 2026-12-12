// OneBot v11 连接器单测（本地 ws server 假件驱动，零真实网络）：
// conformance harness（声明面 + 生命周期 + normalize 形状）、verifyCredential
// 分档、实例生命周期（连接核对/事件 ingest/状态上报/安静退出）、发送原语
// （段形状/AT 解析/媒体 base64/句柄单次使用/撤回）、断线降级、号不符 fatal。
// Sender caps 路由归主仓 sender.test.ts（核心策略权威层，R2.2 去重）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { runConformance } from "@qsense/connector-sdk";
import type { ConnectorInstance, ConnectorPlugin, ConnectorStatus, PluginContext } from "@qsense/connector-sdk";
import { createTestHost, type TestHostHandle } from "@qsense/connector-testkit";
import { WebSocketServer, WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { parseJsonWith } from "@qsense/connector-sdk";
import { createOnebotConnector } from "../src/index";
import { ObActionReqSchema, ObSegmentSchema, type ObActionReq, type ObEvent } from "../src/protocol/wire";

const SELF = "2536456661";
const BOT = "bot-onebot";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(cond: () => boolean, label = "condition", timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`waitFor 超时：${label}`);
    await sleep(20);
  }
}

// ---------------------------------------------------------------------------
// 假 OneBot 实现（本地正向 WS 服务端）：握手 token 校验（verifyClient → 401）、
// 动作按 echo 回应答、事件广播。覆盖 fake 的收发审计面供断言。
// ---------------------------------------------------------------------------

interface FakeAction extends ObActionReq {}

/** 假件动作应答 data 的具体形状（登录 / 陌生人 / 发送 / 合并转发拉取四类）。 */
interface FakeResultData {
  user_id?: number;
  nickname?: string;
  message_id?: number;
  messages?: Array<{
    time?: number;
    sender?: { user_id?: number; nickname?: string };
    message?: Array<{ type: string; data: { text?: string; url?: string; file?: string } }>;
  }>;
}

interface FakeBotHandle {
  url: string;
  push(ev: ObEvent): void;
  actions(): FakeAction[];
  connectionCount(): number;
  close(): Promise<void>;
}

function startFakeBot(opts: { selfId: string; token?: string; strangers?: Record<number, string> }): Promise<FakeBotHandle> {
  return new Promise((resolve, reject) => {
    const received: FakeAction[] = [];
    const conns: WebSocket[] = [];
    const wss = new WebSocketServer({
      port: 0,
      // verifyClient 是联合类型（Sync|Async）——上下文推断失效，参数显式标注（结构兼容 IncomingMessage 的超集面）
      verifyClient: (info: { origin: string; secure: boolean; req: { url?: string } }): boolean => {
        if (opts.token === undefined) return true;
        const u = new URL(info.req.url ?? "", "http://localhost");
        return u.searchParams.get("access_token") === opts.token;
      },
    });
    wss.on("error", reject);
    wss.on("connection", (ws) => {
      conns.push(ws);
      ws.on("message", (data) => {
        const msg = parseJsonWith(ObActionReqSchema, String(data));
        if (msg === null) return;
        received.push(msg);
        let resultData: FakeResultData | null = null;
        if (msg.action === "get_login_info") {
          resultData = { user_id: Number(opts.selfId), nickname: "fake-bot" };
        } else if (msg.action === "get_stranger_info") {
          const uid = Number(msg.params?.["user_id"]);
          const nick = opts.strangers?.[uid];
          resultData = nick !== undefined ? { user_id: uid, nickname: nick } : null;
        } else if (msg.action === "get_forward_msg") {
          // 合并转发拉取：返回两条节点（文本 + 图片），驱动实例层富化路径
          resultData = {
            messages: [
              {
                time: 1700000001,
                sender: { user_id: 1, nickname: "甲" },
                message: [{ type: "text", data: { text: "转发正文" } }],
              },
              {
                time: 1700000002,
                sender: { user_id: 2, nickname: "乙" },
                message: [{ type: "image", data: { file: "p.jpg", url: "https://x/p.jpg" } }],
              },
            ],
          };
        } else if (
          msg.action === "send_group_msg" ||
          msg.action === "send_private_msg" ||
          msg.action === "send_group_forward_msg" ||
          msg.action === "send_private_forward_msg"
        ) {
          resultData = { message_id: 9001 };
        }
        ws.send(JSON.stringify({ status: "ok", retcode: 0, data: resultData, echo: msg.echo }));
      });
    });
    wss.on("listening", () => {
      const port = (wss.address() as AddressInfo).port;
      resolve({
        url: `ws://127.0.0.1:${port}`,
        push(ev) {
          const text = JSON.stringify(ev);
          for (const c of conns) if (c.readyState === WebSocket.OPEN) c.send(text);
        },
        actions() {
          return received;
        },
        connectionCount() {
          return conns.length;
        },
        close() {
          return new Promise((res) => {
            for (const c of conns) c.terminate();
            wss.close(() => res());
          });
        },
      });
    });
  });
}

/** 实例台架：走插件工厂公开面（plugin.create）——与宿主装配同构 */
function makeInstance(fx: TestHostHandle, url: string, token = ""): ConnectorInstance {
  return createOnebotConnector().create(fx.host, {
    botId: BOT,
    platform: "onebot",
    credential: { appid: SELF, ws_url: url, ws_token: token },
  });
}

/** 真实形态群消息事件（harness 样本 + ingest 用例共用） */
function groupTextEvent(text: string): ObEvent {
  return {
    time: 1700000000,
    self_id: Number(SELF),
    post_type: "message",
    message_type: "group",
    sub_type: "normal",
    message_id: 1001,
    user_id: 42,
    group_id: 987654,
    message: [{ type: "text", data: { text } }],
    raw_message: text,
    sender: { user_id: 42, nickname: "Venti", card: "温迪", role: "member" },
  };
}

/** 真实形态私聊事件（snowluma 实测：sender 只有 user_id，无 nickname/card） */
function privateTextEvent(userId: number, text: string): ObEvent {
  return {
    time: 1700000000,
    self_id: Number(SELF),
    post_type: "message",
    message_type: "private",
    sub_type: "friend",
    message_id: 2000 + userId,
    user_id: userId,
    message: [{ type: "text", data: { text } }],
    raw_message: text,
    sender: { user_id: userId },
  };
}

// —— conformance harness（进场闸门） ——

test("conformance harness：声明面/生命周期/网络原语/normalize 形状全过", async () => {
  const plugin = createOnebotConnector();
  // 生命周期适配（wx 包先例）：实例 start() 按宿主纪律阻塞到停服，而 harness 的
  // `await start()` 需要「就绪即返回」——包一层：首轮状态上报（ready/disconnected
  // 皆可——空环境连不上是合法启动态）后返回，连接循环继续后台跑直到 stop()
  const adapted: ConnectorPlugin = {
    ...plugin,
    create: (host, creds) => {
      const statuses: ConnectorStatus[] = [];
      const wrapped: PluginContext = {
        ...host,
        reportStatus: (s) => {
          statuses.push(s);
          host.reportStatus(s);
        },
      };
      const real = plugin.create(wrapped, creds);
      return {
        net: real.net,
        stop: () => real.stop(),
        start: async () => {
          void real.start().catch(() => undefined);
          await waitFor(() => statuses.length >= 1, "first status reported");
        },
      };
    },
  };
  const report = await runConformance(adapted, {
    // lifecycle 用的 creds 指向不可达端口（立即 ECONNREFUSED → disconnected 上报；
    // 不用空凭证——new WebSocket("") 行为实现相关，避免依赖）
    creds: {
      botId: "bot-conformance",
      platform: "onebot",
      credential: { appid: SELF, ws_url: "ws://127.0.0.1:9", ws_token: "" },
    },
    normalizeSample: { platform: "onebot", event: groupTextEvent("hi") },
  });
  assert.equal(
    report.passed,
    true,
    `harness 未通过：${JSON.stringify(report.checks)}`,
  );
});

// —— verifyCredential 分档 ——

test("verifyCredential：形制错（appid / ws_url）", async () => {
  const plugin = createOnebotConnector();
  await assert.rejects(
    plugin.hooks!.verifyCredential!({ appid: "abc", ws_url: "ws://127.0.0.1:1" }),
    /机器人 QQ 号/,
  );
  await assert.rejects(
    plugin.hooks!.verifyCredential!({ appid: SELF, ws_url: "http://127.0.0.1:1" }),
    /正向 WebSocket/,
  );
  await assert.rejects(
    plugin.hooks!.verifyCredential!({ appid: SELF, ws_url: "" }),
    /凭证不完整/,
  );
});

test("verifyCredential：假件核对通过（号一致）", async () => {
  const fake = await startFakeBot({ selfId: SELF });
  try {
    const plugin = createOnebotConnector();
    await plugin.hooks!.verifyCredential!({ appid: SELF, ws_url: fake.url });
    assert.ok(true);
  } finally {
    await fake.close();
  }
});

test("verifyCredential：token 被拒（握手 401 → 可操作文案）", async () => {
  const fake = await startFakeBot({ selfId: SELF, token: "sekret" });
  try {
    const plugin = createOnebotConnector();
    await assert.rejects(
      plugin.hooks!.verifyCredential!({ appid: SELF, ws_url: fake.url }),
      /令牌/,
    );
  } finally {
    await fake.close();
  }
});

test("verifyCredential：号不符（登录号 ≠ 注册号 → 拒绝）", async () => {
  const fake = await startFakeBot({ selfId: "111111111" });
  try {
    const plugin = createOnebotConnector();
    await assert.rejects(
      plugin.hooks!.verifyCredential!({ appid: SELF, ws_url: fake.url }),
      /机器人号不一致/,
    );
  } finally {
    await fake.close();
  }
});

// —— 实例生命周期 + 事件上行 ——

test("实例：连接核对通过 → ready → 事件 ingest → stop 安静退出", async () => {
  const fx = createTestHost();
  const fake = await startFakeBot({ selfId: SELF });
  const inst = makeInstance(fx, fake.url);
  const start = inst.start();
  try {
    await waitFor(() => fx.statuses.some((s) => s.state === "ready"), "ready");
    assert.equal(fake.connectionCount() >= 1, true);
    fake.push(groupTextEvent("早"));
    await waitFor(() => fx.ingested.length >= 1, "ingested");
    const envelope = fx.ingested[0]!.payload as { platform: string; event: { post_type: string } };
    assert.equal(envelope.platform, "onebot");
    assert.equal(envelope.event.post_type, "message");
    // 心跳不入 ingest
    fake.push({ self_id: Number(SELF), post_type: "meta_event", meta_event_type: "heartbeat", interval: 5 });
    await sleep(60);
    assert.equal(fx.ingested.length, 1);
  } finally {
    inst.stop();
    await Promise.race([
      start,
      sleep(2000).then(() => {
        throw new Error("stop 未即时返回");
      }),
    ]);
    await fake.close();
  }
});

test("私聊昵称富化：群名册映射优先 → miss 走 get_stranger_info → 失败不阻塞", async () => {
  const fx = createTestHost();
  const fake = await startFakeBot({ selfId: SELF, strangers: { 77: "乙" } });
  const inst = makeInstance(fx, fake.url);
  const start = inst.start();
  try {
    await waitFor(() => fx.statuses.some((s) => s.state === "ready"), "ready");
    // ① 群消息建立名册映射（42 → card 温迪）
    fake.push(groupTextEvent("大家好"));
    await waitFor(() => fx.ingested.length >= 1, "群消息 ingest");
    // ② 同人私聊（sender 无昵称）→ 注入群名片「温迪」
    fake.push(privateTextEvent(42, "在吗"));
    await waitFor(() => fx.ingested.length >= 2, "私聊映射 ingest");
    // ③ 陌生人私聊 → get_stranger_info 兜底（77 → 乙）
    fake.push(privateTextEvent(77, "你好"));
    await waitFor(() => fx.ingested.length >= 3, "私聊陌生人 ingest");
    // ④ 未知陌生人（get_stranger_info 无此条 → data null）→ 不注入但消息照常摄取
    fake.push(privateTextEvent(88, "有人吗"));
    await waitFor(() => fx.ingested.length >= 4, "私聊无名字 ingest");

    const senderOf = (i: number): { nickname?: string } | undefined =>
      (fx.ingested[i]!.payload as {
        platform: string;
        event: { sender?: { nickname?: string } };
      }).event.sender;
    assert.equal(senderOf(1)?.nickname, "温迪"); // 群名册映射
    assert.equal(senderOf(2)?.nickname, "乙"); // get_stranger_info
    assert.equal(senderOf(3)?.nickname, undefined); // 查询无果不注入
    assert.equal(fx.ingested.length, 4); // 失败不阻塞，4 条全部上行
    assert.ok(
      fake.actions().some((a) => a.action === "get_stranger_info"),
      "应有 get_stranger_info 调用",
    );
  } finally {
    inst.stop();
    await Promise.race([
      start,
      sleep(2000).then(() => {
        throw new Error("stop 未即时返回");
      }),
    ]);
    await fake.close();
  }
});

test("实例：合并转发事件 → 先 get_forward_msg 拉回节点注入段 resolved 再 ingest", async () => {
  const fx = createTestHost();
  const fake = await startFakeBot({ selfId: SELF });
  const inst = makeInstance(fx, fake.url);
  const start = inst.start();
  try {
    await waitFor(() => fx.statuses.some((s) => s.state === "ready"), "ready");
    fake.push(groupTextEvent("早"));
    await waitFor(() => fx.ingested.length >= 1, "普通消息先走");
    const fwdEvent: ObEvent = {
      time: 1700000000,
      self_id: Number(SELF),
      post_type: "message",
      message_type: "group",
      sub_type: "normal",
      message_id: 2001,
      user_id: 42,
      group_id: 987654,
      message: [{ type: "forward", data: { id: "FWDID" } }],
      raw_message: "[CQ:forward,id=FWDID]",
      sender: { user_id: 42, nickname: "Venti", role: "member" },
    };
    fake.push(fwdEvent);
    await waitFor(() => fx.ingested.length >= 2, "ingested");
    // 实例层按 forward 段 id 调了 get_forward_msg
    const call = fake.actions().find((a) => a.action === "get_forward_msg");
    assert.ok(call !== undefined);
    assert.equal(call.params?.["id"], "FWDID");
    // 入库的事件段已回填 resolved 节点（parser 据此摊 records）——序列化后可见拉回的正文
    const payloadJson = JSON.stringify(fx.ingested[1]!.payload);
    assert.equal(payloadJson.includes('"resolved"'), true);
    assert.equal(payloadJson.includes("转发正文"), true);
  } finally {
    inst.stop();
    await Promise.race([
      start,
      sleep(2000).then(() => {
        throw new Error("stop 未即时返回");
      }),
    ]);
    await fake.close();
  }
});

test("实例：私聊消息带 forward 段 → 昵称映射与转发拉取都生效（复合富化）", async () => {
  const fx = createTestHost();
  const fake = await startFakeBot({ selfId: SELF });
  const inst = makeInstance(fx, fake.url);
  const start = inst.start();
  try {
    await waitFor(() => fx.statuses.some((s) => s.state === "ready"), "ready");
    // ① 群消息建立名册映射（42 → 温迪）
    fake.push(groupTextEvent("大家好"));
    await waitFor(() => fx.ingested.length >= 1, "群消息 ingest");
    // ② 同人私聊且带合并转发段 → 昵称注入 + get_forward_msg 拉回，一并落 ingest
    fake.push({
      ...privateTextEvent(42, "[转发]"),
      message_id: 2010,
      message: [{ type: "forward", data: { id: "PFWD" } }],
      raw_message: "[CQ:forward,id=PFWD]",
    });
    await waitFor(() => fx.ingested.length >= 2, "私聊转发 ingest");
    assert.equal(fx.ingested.length, 2); // 群消息 + 私聊转发，无多发不重发
    const payload = fx.ingested[1]!.payload as {
      platform: string;
      event: {
        sender?: { nickname?: string };
        message: Array<{
          data?: { resolved?: Array<{ message?: Array<{ type: string; data?: { text?: string } }> }> };
        }>;
      };
    };
    assert.equal(payload.event.sender?.nickname, "温迪"); // 名册映射照常注入
    const resolved = payload.event.message[0]?.data?.resolved;
    assert.equal(resolved?.length, 2); // 转发节点已回填
    assert.equal(resolved?.[0]?.message?.[0]?.data?.text, "转发正文");
    assert.ok(fake.actions().some((a) => a.action === "get_forward_msg"));
  } finally {
    inst.stop();
    await Promise.race([
      start,
      sleep(2000).then(() => {
        throw new Error("stop 未即时返回");
      }),
    ]);
    await fake.close();
  }
});

test("实例：服务端登录号与注册号不符 → fatal 且不再重连", async () => {  const fx = createTestHost();
  const fake = await startFakeBot({ selfId: "111111111" });
  const inst = makeInstance(fx, fake.url);
  const start = inst.start();
  try {
    await waitFor(() => fx.statuses.some((s) => s.state === "fatal"), "fatal");
    await Promise.race([start, sleep(1000).then(() => undefined)]);
    assert.equal(fake.connectionCount(), 1); // 核对失败断开后不重连
  } finally {
    inst.stop();
    await fake.close();
  }
});

test("实例：断线 → disconnected 上报", async () => {
  const fx = createTestHost();
  const fake = await startFakeBot({ selfId: SELF });
  const inst = makeInstance(fx, fake.url);
  const start = inst.start();
  try {
    await waitFor(() => fx.statuses.some((s) => s.state === "ready"), "ready");
    await fake.close();
    await waitFor(() => fx.statuses.some((s) => s.state === "disconnected"), "disconnected");
  } finally {
    inst.stop();
    await Promise.race([start, sleep(2000).then(() => undefined)]);
  }
});

// —— 发送原语 ——

async function readyInstance(fake: { url: string }): Promise<{ fx: TestHostHandle; inst: ConnectorInstance; stop(): Promise<void> }> {
  const fx = createTestHost();
  const inst = makeInstance(fx, fake.url);
  const start = inst.start();
  await waitFor(() => fx.statuses.some((s) => s.state === "ready"), "ready");
  return {
    fx,
    inst,
    async stop() {
      inst.stop();
      await Promise.race([start, sleep(2000).then(() => undefined)]);
    },
  };
}

test("proactive：send_group_msg 段形状（AT 标签 → at 段 + 文本）", async () => {
  const fake = await startFakeBot({ selfId: SELF });
  const h = await readyInstance(fake);
  try {
    const receipt = await h.inst.net.proactive!({
      botId: BOT,
      target: "987654",
      scope: "group",
      content: '叫 <qs-at id="42"/> 集合',
    });
    assert.equal(receipt.providerMsgId, "9001");
    const call = fake.actions().find((a) => a.action === "send_group_msg");
    assert.ok(call !== undefined);
    assert.equal(call.params?.["group_id"], 987654);
    const segs = z.array(ObSegmentSchema).parse(call.params?.["message"]);
    assert.deepEqual(segs, [
      { type: "text", data: { text: "叫 " } },
      { type: "at", data: { qq: "42" } },
      { type: "text", data: { text: " 集合" } },
    ]);
  } finally {
    await h.stop();
    await fake.close();
  }
});

test("sendRecord：send_group_forward_msg 节点形状（text+image 混排 → node 段）", async () => {
  const fake = await startFakeBot({ selfId: SELF });
  const h = await readyInstance(fake);
  try {
    const { handle } = await h.inst.net.uploadMedia!({
      botId: BOT,
      target: "987654",
      scope: "group",
      kind: "image",
      source: { kind: "b64", data: Buffer.from("png-bytes").toString("base64") },
    });
    const receipt = await h.inst.net.sendRecord!({
      botId: BOT,
      target: "987654",
      scope: "group",
      nodes: [
        { authorId: "111", authorName: "甲", text: "第一条" },
        { authorId: "222", authorName: "乙", text: "看图", imageHandle: handle },
        { authorId: "333", authorName: "丙", text: "" },
      ],
    });
    assert.equal(receipt.providerMsgId, "9001");
    const call = fake.actions().find((a) => a.action === "send_group_forward_msg");
    assert.ok(call !== undefined);
    assert.equal(call.params?.["group_id"], 987654);
    const nodes = z.array(ObSegmentSchema).parse(call.params?.["messages"]);
    assert.equal(nodes.length, 3);
    assert.equal(nodes[0]!.type, "node");
    const n0 = nodes[0]!.data as { user_id: number; nickname: string; content: Array<{ type: string; data: { text?: string; file?: string } }> };
    assert.equal(n0.user_id, 111);
    assert.equal(n0.nickname, "甲");
    assert.deepEqual(n0.content, [{ type: "text", data: { text: "第一条" } }]);
    const n1 = nodes[1]!.data as typeof n0;
    assert.deepEqual(n1.content, [
      { type: "text", data: { text: "看图" } },
      { type: "image", data: { file: `base64://${Buffer.from("png-bytes").toString("base64")}` } },
    ]);
    const n2 = nodes[2]!.data as typeof n0;
    assert.deepEqual(n2.content, []);
  } finally {
    await h.stop();
    await fake.close();
  }
});

test("sendRecord：私聊 → send_private_forward_msg；断线 → 可操作错误", async () => {
  const fake = await startFakeBot({ selfId: SELF });
  const h = await readyInstance(fake);
  try {
    await h.inst.net.sendRecord!({
      botId: BOT,
      target: "1923966381",
      scope: "chat",
      nodes: [{ authorId: "111", authorName: "甲", text: "私聊记录" }],
    });
    const call = fake.actions().find((a) => a.action === "send_private_forward_msg");
    assert.ok(call !== undefined);
    assert.equal(call.params?.["user_id"], 1923966381);
  } finally {
    await h.stop();
    await fake.close();
  }
  // 断线后调用 → 可操作错误（不炸进程）
  const fake2 = await startFakeBot({ selfId: SELF });
  const h2 = await readyInstance(fake2);
  try {
    await h2.stop();
    await assert.rejects(
      () =>
        h2.inst.net.sendRecord!({
          botId: BOT,
          target: "987654",
          scope: "group",
          nodes: [{ authorId: "1", authorName: "a", text: "x" }],
        }),
      /连接未就绪/,
    );
  } finally {
    await fake2.close();
  }
});

test("私聊 → send_private_msg（user_id）", async () => {
  const fake = await startFakeBot({ selfId: SELF });
  const h = await readyInstance(fake);
  try {
    await h.inst.net.proactive!({
      botId: BOT,
      target: "42",
      scope: "chat",
      content: "hi",
    });
    const call = fake.actions().find((a) => a.action === "send_private_msg");
    assert.ok(call !== undefined);
    assert.equal(call.params?.["user_id"], 42);
  } finally {
    await h.stop();
    await fake.close();
  }
});

test("uploadMedia → 媒体段（base64://）→ 句柄单次使用", async () => {
  const fake = await startFakeBot({ selfId: SELF });
  const h = await readyInstance(fake);
  try {
    const { handle } = await h.inst.net.uploadMedia!({
      botId: BOT,
      target: "987654",
      scope: "group",
      kind: "image",
      source: { kind: "b64", data: Buffer.from("png-bytes").toString("base64") },
    });
    await h.inst.net.proactive!({
      botId: BOT,
      target: "987654",
      scope: "group",
      content: "图",
      media: { kind: "image", handle },
    });
    const call = fake.actions().find((a) => a.action === "send_group_msg");
    const segs = z.array(ObSegmentSchema).parse(call!.params?.["message"]);
    assert.deepEqual(segs, [
      { type: "text", data: { text: "图" } },
      { type: "image", data: { file: `base64://${Buffer.from("png-bytes").toString("base64")}` } },
    ]);
    // 句柄单次使用：同 handle 再发 → 拒
    await assert.rejects(
      h.inst.net.proactive!({
        botId: BOT,
        target: "987654",
        scope: "group",
        content: "",
        media: { kind: "image", handle },
      }),
      /句柄/,
    );
  } finally {
    await h.stop();
    await fake.close();
  }
});

test("recall：delete_msg 动作 + message_id", async () => {
  const fake = await startFakeBot({ selfId: SELF });
  const h = await readyInstance(fake);
  try {
    await h.inst.net.recall!({
      botId: BOT,
      target: "987654",
      scope: "group",
      providerMsgId: "9001",
    });
    const call = fake.actions().find((a) => a.action === "delete_msg");
    assert.ok(call !== undefined);
    assert.deepEqual(call.params, { message_id: 9001 });
  } finally {
    await h.stop();
    await fake.close();
  }
});

test("断连后发送：可操作错误（连接未就绪）", async () => {
  const fake = await startFakeBot({ selfId: SELF });
  const h = await readyInstance(fake);
  try {
    await fake.close();
    await waitFor(
      () => h.fx.statuses.some((s) => s.state === "disconnected"),
      "disconnected",
    );
    await assert.rejects(
      h.inst.net.proactive!({ botId: BOT, target: "987654", scope: "group", content: "x" }),
      /连接/,
    );
  } finally {
    await h.stop();
  }
});
