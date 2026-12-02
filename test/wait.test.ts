// /wait 长轮询事件端点验收：
// 鉴权（401/403）、参数校验（400）、唤醒链路（filter 真值表全场景）、超时、
// 客户端中止清理、并发上限、防抖聚合、/llms.txt 文档面、ingest tap 端到端集成。

import { test } from "node:test";
import assert from "node:assert/strict";
import { type TestDb } from "./helpers/db";
import { saveTestMessage } from "./helpers/fixtures";
import { startHost } from "./helpers/host";
import { ConnectorRegistry } from "@qsense/connector-sdk";
import { createQqConnector } from "@qsense/connector-qq";
import { createLogger } from "../src/utils/logger";
import { configSnapshotOf, createBotHost } from "../src/connectors/host";
import type { ConnectorSupervisor } from "../src/connectors/runtime";
import {
  WaitHub,
  matchFacts,
  type WaitBodyWire,
  type WaitResponse,
} from "../src/server/wait";
import { createIngestPipeline } from "../src/connectors/ingest";
import { BotRegistry } from "../src/bots";
import { Repo } from "../src/store/repo";

const GROUP = "GROUP_OPENID_G1";
const PEER = "PEER_OPENID_U1"; // 私聊对端 openid（=私聊会话 id）
const APPID = "10001";

interface Fixture {
  baseUrl: string;
  agentToken: string;
  hub: WaitHub;
  repo: Repo;
  db: TestDb["db"];
  close: () => Promise<void>;
}

/** 群/私聊消息事实发布（测试直接驱动 hub；等价于 ingest tap 的行为） */
function publishOf(hub: WaitHub, repo: Repo) {
  return (opts: {
    scope: "group" | "chat";
    scopeId: string;
    msgId?: string;
    author?: string;
    atMe?: boolean;
    mentions?: number;
    text?: string;
  }): void => {
    saveTestMessage(repo, {
      botId: APPID,
      scope: opts.scope,
      scopeId: opts.scopeId,
      msgId: opts.msgId ?? `M-${Math.random().toString(36).slice(2)}`,
      authorOpenid: opts.author ?? "U_A",
      ts: Date.now(),
      text: opts.text ?? "hello",
      content: opts.text ?? "hello",
      mentions: Array.from({ length: opts.mentions ?? 0 }, (_, i) => ({
        id: `MENTION_${i}`,
      })),
      ...(opts.atMe !== undefined ? { atMe: opts.atMe } : {}),
    });
    hub.publish({
      botId: APPID,
      scope: opts.scope,
      scopeId: opts.scopeId,
      atMe: opts.atMe,
      mentionCount: opts.mentions ?? 0,
      authorOpenid: opts.author ?? "U_A",
    });
  };
}

async function setupFixture(opts: { maxWaitersPerBot?: number } = {}): Promise<Fixture> {
  const fx = await startHost({
    prefix: "qqbot-wait-test-",
    version: "0.1.0",
    bots: [
      { credentials: { appid: APPID, secret: "s" }, name: "t", allowGroups: [GROUP] },
    ],
    wait: {
      debounceMs: 30,
      ...(opts.maxWaitersPerBot !== undefined
        ? { maxWaitersPerBot: opts.maxWaitersPerBot }
        : {}),
    },
    // 文档面（/llms.txt 平台索引节 + /llms/platforms 平台页）需要插件注册表：
    // 真 QQ 插件（qq.md 页面 + 索引条目断言依赖；未注册平台 → 404 断言依赖）
    deps: ({ db, repo, registry }) => {
      const plugins = new ConnectorRegistry();
      plugins.register(createQqConnector({ log: createLogger("error") }));
      const connectors: ConnectorSupervisor = {
        plugins,
        addBot: () => undefined,
        removeBot: () => undefined,
        hostFor: (botId: string) =>
          createBotHost({
            log: createLogger("error"),
            db,
            platform: "qq",
            botId,
            ingest: () => undefined,
            onStatus: () => undefined,
            sendRecord: async () => {
              throw new Error("测试台架不提供 sendRecord 编排。");
            },
          }),
        configOf: (botId: string) => configSnapshotOf(repo, registry, botId),
      };
      return { connectors };
    },
  });
  // 群注册表：listConversations 群侧权威源（服务端按需读库，启动后写时序无关）
  fx.repo.setGroupSwitch(APPID, GROUP, true);
  return {
    baseUrl: fx.baseUrl,
    agentToken: fx.agentTokens[APPID]!,
    hub: fx.wait!,
    repo: fx.repo,
    db: fx.db,
    close: fx.close,
  };
}

function waitOf(
  fx: Fixture,
  body: WaitBodyWire,
  agentToken = fx.agentToken,
): Promise<Response> {
  return fetch(`${fx.baseUrl}/wait`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${agentToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function responseJson<T = WaitResponse>(resp: Response): Promise<T> {
  return JSON.parse(await resp.text());
}

test("W-1 无 token / 错 token → 401", async () => {
  const fx = await setupFixture();
  try {
    const noAuth = await fetch(`${fx.baseUrl}/wait`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(noAuth.status, 401);
    const bad = await waitOf(fx, {}, "wrong-token");
    assert.equal(bad.status, 401);
  } finally {
    await fx.close();
  }
});

test("W-2 mcp_enabled=0 → 403（与 /mcp 同闸）", async () => {
  const fx = await setupFixture();
  try {
    const reg = new BotRegistry({ db: fx.db });
    reg.setMcpEnabled(APPID, false);
    const resp = await waitOf(fx, { hold: 1 });
    assert.equal(resp.status, 403);
    const body = await responseJson<{ error?: string }>(resp);
    assert.match(String(body.error ?? ""), /MCP 访问/);
  } finally {
    await fx.close();
  }
});

test("W-3 参数校验：未知字段/非法 scope/非法 hold/坏 id 数组 → 400", async () => {
  const fx = await setupFixture();
  try {
    // 畸形体（JSON 文本 → JSON.parse any 库签名）：服务端 zod strictObject 硬拒 → 400
    const cases = [
      '{"foo":1}',
      '{"filter":{"bad_key":true}}',
      '{"filter":{"scope":"dm"}}',
      '{"hold":0}',
      '{"hold":700}',
      '{"hold":1.5}',
      '{"filter":{"sessions":[]}}',
      '{"filter":{"sessions":[""]}}',
      '{"filter":[]}',
      `{"filter":[${Array.from({ length: 11 }, () => "{}").join(",")}]}`, // 11 项超限
    ];
    for (const raw of cases) {
      // JSON.parse 返回 any（库签名）：直入 waitOf——服务端 zod strictObject 硬拒 → 400
      const resp = await waitOf(fx, JSON.parse(raw));
      assert.equal(resp.status, 400, `body=${raw}`);
    }
  } finally {
    await fx.close();
  }
});

test("W-4 缺省 filter：群消息即醒，返回事件 + 未读快照", async () => {
  const fx = await setupFixture();
  try {
    const publish = publishOf(fx.hub, fx.repo);
    const pending = waitOf(fx, { hold: 5 });
    publish({ scope: "group", scopeId: GROUP, text: "今晚开会" });
    const resp = await pending;
    assert.equal(resp.status, 200);
    const body = await responseJson(resp);
    assert.equal(body.timeout, false);
    const events = body.events;
    assert.equal(events.length, 1);
    assert.equal(events[0]!.id, GROUP);
    const unread = body.unread;
    assert.ok(unread.length >= 1);
    assert.equal(unread[0]!.id, GROUP);
  } finally {
    await fx.close();
  }
});

test("W-5 scope=chat：群消息不醒，私聊醒", async () => {
  const fx = await setupFixture();
  try {
    const publish = publishOf(fx.hub, fx.repo);
    const pending = waitOf(fx, { filter: { scope: "chat" }, hold: 1 });
    publish({ scope: "group", scopeId: GROUP, text: "群里说话" });
    const resp = await pending;
    const body = await responseJson(resp);
    assert.equal(body.timeout, true);

    const pending2 = waitOf(fx, { filter: { scope: "chat" }, hold: 5 });
    publish({ scope: "chat", scopeId: PEER, text: "私聊来了" });
    const resp2 = await pending2;
    const body2 = await responseJson(resp2);
    assert.equal(body2.timeout, false);
    const events = body2.events;
    assert.equal(events[0]!.id, PEER);
  } finally {
    await fx.close();
  }
});

test("W-6 sessions=私聊openid：私聊命中；同一作者在群聊发言不命中（会话/作者维度正交）", async () => {
  const fx = await setupFixture();
  try {
    const publish = publishOf(fx.hub, fx.repo);
    const pending = waitOf(fx, {
      filter: { sessions: [PEER] },
      hold: 1,
    });
    // 同一作者在群里发言——群是另一个 session，不得触发
    publish({ scope: "group", scopeId: GROUP, author: PEER, text: "群里冒泡" });
    const resp = await pending;
    assert.equal((await responseJson(resp)).timeout, true);

    const pending2 = waitOf(fx, { filter: { sessions: [PEER] }, hold: 5 });
    publish({ scope: "chat", scopeId: PEER, text: "私聊" });
    const resp2 = await pending2;
    const body2 = await responseJson(resp2);
    assert.equal(body2.timeout, false);
  } finally {
    await fx.close();
  }
});

test("W-7 mention 口径：atMe=true 命中；未知+含@从宽命中；未知无@不命中；atMe=false 不命中", async () => {
  const fx = await setupFixture();
  try {
    const publish = publishOf(fx.hub, fx.repo);

    // QQ AT 事件（atMe=true）
    const p1 = waitOf(fx, { filter: { scope: "group", mention: true }, hold: 5 });
    publish({ scope: "group", scopeId: GROUP, atMe: true, mentions: 1 });
    assert.equal((await responseJson(await p1)).timeout, false);

    // 全量群消息 @ 归属未知但含 @（从宽）
    const p2 = waitOf(fx, { filter: { mention: true }, hold: 5 });
    publish({ scope: "group", scopeId: GROUP, mentions: 2 });
    assert.equal((await responseJson(await p2)).timeout, false);

    // 全量群消息无 @（不命中）
    const p3 = waitOf(fx, { filter: { mention: true }, hold: 1 });
    publish({ scope: "group", scopeId: GROUP });
    assert.equal((await responseJson(await p3)).timeout, true);

    // Telegram 权威否定（atMe=false，即使含 @ 实体）
    const p4 = waitOf(fx, { filter: { mention: true }, hold: 1 });
    publish({ scope: "group", scopeId: GROUP, atMe: false, mentions: 3 });
    assert.equal((await responseJson(await p4)).timeout, true);

    // 私聊天然命中 mention
    const p5 = waitOf(fx, { filter: { mention: true }, hold: 5 });
    publish({ scope: "chat", scopeId: PEER });
    assert.equal((await responseJson(await p5)).timeout, false);
  } finally {
    await fx.close();
  }
});

test("W-8 authors：指定作者任意会话命中；他人不命中", async () => {
  const fx = await setupFixture();
  try {
    const publish = publishOf(fx.hub, fx.repo);
    const pending = waitOf(fx, { filter: { authors: ["U_BOSS"] }, hold: 1 });
    publish({ scope: "group", scopeId: GROUP, author: "U_OTHER" });
    assert.equal((await responseJson(await pending))["timeout"], true);

    const p2 = waitOf(fx, { filter: { authors: ["U_BOSS"] }, hold: 5 });
    publish({ scope: "chat", scopeId: PEER, author: "U_BOSS" });
    assert.equal((await responseJson(await p2)).timeout, false);
  } finally {
    await fx.close();
  }
});

test("W-9 DNF：数组 filter 跨对象 OR", async () => {
  const fx = await setupFixture();
  try {
    const publish = publishOf(fx.hub, fx.repo);
    const dnf = [
      { scope: "group", mention: true },
      { scope: "chat", authors: ["U_X"] },
    ];
    const p1 = waitOf(fx, { filter: dnf, hold: 1 });
    publish({ scope: "group", scopeId: GROUP }); // 群里普通消息：两项都不命中
    assert.equal((await responseJson(await p1)).timeout, true);

    const p2 = waitOf(fx, { filter: dnf, hold: 5 });
    publish({ scope: "chat", scopeId: PEER, author: "U_X" }); // 第 2 项命中
    assert.equal((await responseJson(await p2)).timeout, false);
  } finally {
    await fx.close();
  }
});

test("W-10 hold 到点无命中 → timeout:true（响应可 JSON 解析）", async () => {
  const fx = await setupFixture();
  try {
    const resp = await waitOf(fx, { hold: 1 });
    assert.equal(resp.status, 200);
    const body = await responseJson(resp);
    assert.equal(body.timeout, true);
    assert.deepEqual(body["events"], []);
  } finally {
    await fx.close();
  }
});

test("W-11 客户端中止：连接关闭后 waiter 即时清理（不泄漏）", async () => {
  const fx = await setupFixture();
  try {
    const ac = new AbortController();
    const pending = fetch(`${fx.baseUrl}/wait`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fx.agentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ hold: 30 }),
      signal: ac.signal,
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(fx.hub.waiterCountOf(APPID), 1);
    ac.abort();
    await pending.catch(() => {});
    // close 钩子异步触发——轮询等待清理完成
    for (let i = 0; i < 50 && fx.hub.waiterCountOf(APPID) > 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(fx.hub.waiterCountOf(APPID), 0);
  } finally {
    await fx.close();
  }
});

test("W-12 每 bot waiter 并发上限 → 429", async () => {
  const fx = await setupFixture({ maxWaitersPerBot: 2 });
  try {
    const a = waitOf(fx, { hold: 30 });
    const b = waitOf(fx, { hold: 30 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(fx.hub.waiterCountOf(APPID), 2);
    const c = await waitOf(fx, { hold: 1 });
    assert.equal(c.status, 429);
    const body = await responseJson<{ error?: string }>(c);
    assert.match(String(body.error ?? ""), /超上限/);
    // 释放挂起连接（避免 close 时不必要的 socket 残留）
    a.catch(() => {});
    b.catch(() => {});
  } finally {
    await fx.close();
  }
});

test("W-13 防抖聚合：同会话窗口内两条消息只醒一次", async () => {
  const fx = await setupFixture();
  try {
    const publish = publishOf(fx.hub, fx.repo);
    const pending = waitOf(fx, { hold: 5 });
    publish({ scope: "group", scopeId: GROUP, msgId: "D1", text: "1/2" });
    publish({ scope: "group", scopeId: GROUP, msgId: "D2", text: "2/2" });
    const resp = await pending;
    const body = await responseJson(resp);
    assert.equal(body.timeout, false);
    const events = body.events;
    assert.equal(events.length, 1);
    const unread = body.unread;
    const row = unread.find((u) => u.id === GROUP);
    assert.ok(row !== undefined && row.unread >= 2);
  } finally {
    await fx.close();
  }
});

test("W-14 GET /llms.txt：AI 自举快速索引（llms.txt 协议）+ 根路径 404 指向", async () => {
  const fx = await setupFixture();
  try {
    const resp = await fetch(`${fx.baseUrl}/llms.txt`);
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get("content-type") ?? "", /text\/markdown/);
    const text = await resp.text();
    for (const needle of [
      "Base URL: ",
      // 快速索引形态：本页只放链接，完整契约在细节页（/llms/{mcp,wait,register}.md）
      "## API reference",
      "[MCP tool surface](llms/mcp.md):",
      "[POST /wait — long-poll event wake-up](llms/wait.md):",
      "[POST /register — machine registration](llms/register.md):",
      // H2 file list 节（插件注册条目，方案 B）
      "## Platform notes",
      "[QQ platform notes](llms/platforms/qq.md):",
    ]) {
      assert.ok(text.includes(needle), `docs 缺少 ${needle}`);
    }
    // 排版纪律：引用块摘要与导读段整段一行（AI grep 整行匹配，禁手动折行）
    assert.match(
      text,
      /^> Multi-platform chatbot gateway[^\n]+never bundles, launches, or injects any protocol client\.$/m,
    );
    assert.match(text, /^Quick index only[^\n]+admin web UI, admin token\)\.$/m);
    // AI 友好 404：根路径 / 固定返回指向 llms.txt 的文案
    const root = await fetch(`${fx.baseUrl}/`);
    assert.equal(root.status, 404);
    const notFound: { message: string; error: string; statusCode: number } =
      JSON.parse(await root.text());
    assert.equal(notFound.message, "See llms.txt for more information");
    assert.equal(notFound.error, "Not Found");
    assert.equal(notFound.statusCode, 404);
    // 其他未知路径保持 Fastify 缺省 404 文案（不指向 llms.txt）
    const other = await fetch(`${fx.baseUrl}/no-such-path`);
    assert.equal(other.status, 404);
    const otherBody: { message: string } = JSON.parse(await other.text());
    assert.match(otherBody.message, /Route GET:\/no-such-path not found/);
  } finally {
    await fx.close();
  }
});

test("W-15 ingest tap 端到端：真 QQ 插件 normalize AT 事件 → hub 唤醒（atMe 传递）", async () => {
  const fx = await setupFixture();
  try {
    const plugins = new ConnectorRegistry();
    plugins.register(createQqConnector({ log: createLogger("error") }));
    const pipeline = createIngestPipeline({
      repo: fx.repo,
      log: createLogger("error"),
      plugins,
      tap: ({ messages }) => {
        for (const m of messages) {
          if (m.direction === 1) continue;
          fx.hub.publish({
            botId: m.botId,
            scope: m.scope,
            scopeId: m.scopeId,
            atMe: m.atMe,
            mentionCount: m.mentions.length,
            authorOpenid: m.authorOpenid,
          });
        }
      },
    });
    // 真机形状（2026-11-19 实证）：官方 mentions[].is_you 是 @归属权威判定，
    // AT 事件与全量事件一致——@本bot is_you=true；@他人（含别的bot）false。
    const atEvent = {
      platform: "qq",
      type: "GROUP_AT_MESSAGE_CREATE",
      data: {
        id: "AT_MSG_1",
        group_openid: GROUP,
        member_openid: "U_AT",
        content: "<@ME_OPENID> 在吗",
        timestamp: new Date().toISOString(),
        mentions: [
          {
            bot: true,
            id: "ME_OPENID",
            is_you: true,
            member_nickname: "雅南",
            member_openid: "ME_OPENID",
            member_role: "member",
            scope: "single",
            username: "雅南",
          },
        ],
      },
    };
    const pending = waitOf(fx, { filter: { scope: "group", mention: true }, hold: 5 });
    pipeline({ botId: APPID, payload: atEvent });
    const resp = await pending;
    const body = await responseJson(resp);
    assert.equal(body.timeout, false, "AT 事件（is_you=true）应命中 mention 过滤");
    const events = body.events;
    assert.equal(events[0]!.id, GROUP);

    // 姊妹断言（2026-11-19 bug 回归）：全量群消息 @他人（is_you=false）不得唤醒
    // mention 过滤：atMe 缺失时按「含任意 @」从宽兜底，确保不漏叫醒。
    const notMeEvent = {
      platform: "qq",
      type: "GROUP_MESSAGE_CREATE",
      data: {
        id: "AT_MSG_2",
        group_openid: GROUP,
        member_openid: "U_OTHER",
        content: "<@FRIEND_OPENID> 在哪的",
        timestamp: new Date().toISOString(),
        mentions: [
          {
            bot: false,
            id: "FRIEND_OPENID",
            is_you: false,
            member_nickname: "Venti",
            member_openid: "FRIEND_OPENID",
            member_role: "admin",
            scope: "single",
            username: "Venti",
          },
        ],
      },
    };
    const notMe = waitOf(fx, { filter: { mention: true }, hold: 1 });
    pipeline({ botId: APPID, payload: notMeEvent });
    assert.equal(
      (await responseJson(await notMe))["timeout"],
      true,
      "@他人（is_you=false）不应命中 mention 过滤",
    );
  } finally {
    await fx.close();
  }
});

// —— matchFacts 单元（纯函数，直测边界组合） ——

test("W-16 matchFacts：undefined atMe + 0 mention 与 false atMe 的边界", () => {
  const base = {
    botId: APPID,
    scope: "group" as const,
    scopeId: GROUP,
    mentionCount: 0,
    authorOpenid: "U_A",
  };
  assert.equal(matchFacts({ ...base, atMe: undefined }, [{ mention: true }]), false);
  assert.equal(matchFacts({ ...base, atMe: true }, [{ mention: true }]), true);
  assert.equal(
    matchFacts({ ...base, atMe: undefined, mentionCount: 1 }, [{ mention: true }]),
    true,
  );
  assert.equal(matchFacts({ ...base, atMe: false, mentionCount: 5 }, [{ mention: true }]), false);
  assert.equal(matchFacts({ ...base, atMe: false, mentionCount: 5 }, [{}]), true);
});

test("W-17 /llms/platforms：插件平台页（声明面派生 + llms 正文）+ 未知平台缺省 404", async () => {
  const fx = await setupFixture();
  try {
    // qq.md：H1 由宿主包裹 + 自动派生段（能力画像/扩展工具/凭据形状）+ llms 正文
    const page = await fetch(`${fx.baseUrl}/llms/platforms/qq.md`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/markdown/);
    const text = await page.text();
    assert.match(text, /^# qq platform notes$/m);
    assert.ok(text.includes("## Capability profile"), "能力画像段缺失");
    assert.ok(text.includes("`quota`"), "扩展工具派生缺失");
    assert.ok(text.includes("## Credential shape"), "凭据形状段缺失");
    assert.ok(text.includes("## Sending details"), "llms 正文缺失");
    // 未注册平台 / 缺 .md 后缀 → Fastify 缺省 not-found 文案
    const ghost = await fetch(`${fx.baseUrl}/llms/platforms/ghost.md`);
    assert.equal(ghost.status, 404);
    const ghostBody: { message: string } = JSON.parse(await ghost.text());
    assert.match(
      ghostBody.message,
      /Route GET:\/llms\/platforms\/ghost\.md not found/,
    );
    const noExt = await fetch(`${fx.baseUrl}/llms/platforms/qq`);
    assert.equal(noExt.status, 404);
  } finally {
    await fx.close();
  }
});

test("W-18 /llms/{mcp,wait,register}.md：完整调用契约细节页 + 未知细节页缺省 404", async () => {
  const fx = await setupFixture();
  try {
    // mcp.md：端点总览 + 双 token 鉴权 + 工具面地图
    const mcp = await fetch(`${fx.baseUrl}/llms/mcp.md`);
    assert.equal(mcp.status, 200);
    const mcpText = await mcp.text();
    assert.match(mcpText, /^# MCP tool surface$/m);
    for (const needle of [
      "Bearer",
      "get_new",
      "pull marks read",
      "`quota`",
      "prefix abbreviations",
    ]) {
      assert.ok(mcpText.includes(needle), `mcp.md 缺少 ${needle}`);
    }
    // wait.md：filter 词表/响应形状/curl 配方/宿主集成
    const wait = await fetch(`${fx.baseUrl}/llms/wait.md`);
    assert.equal(wait.status, 200);
    const waitText = await wait.text();
    assert.match(waitText, /^# POST \/wait — long-poll event wake-up$/m);
    for (const needle of [
      "filter",
      "hold",
      "mention",
      "Keep-alive",
      "Host integration patterns",
    ]) {
      assert.ok(waitText.includes(needle), `wait.md 缺少 ${needle}`);
    }
    // register.md：凭据形状/一次性 agent_token
    const reg = await fetch(`${fx.baseUrl}/llms/register.md`);
    assert.equal(reg.status, 200);
    const regText = await reg.text();
    for (const needle of [
      "credential",
      "auth_level",
      "verifyCredential",
      "agent_token",
    ]) {
      assert.ok(regText.includes(needle), `register.md 缺少 ${needle}`);
    }
    // 未知细节页 / 缺 .md 后缀 → Fastify 缺省 not-found 文案
    const ghost = await fetch(`${fx.baseUrl}/llms/ghost.md`);
    assert.equal(ghost.status, 404);
    const noExt = await fetch(`${fx.baseUrl}/llms/wait`);
    assert.equal(noExt.status, 404);
  } finally {
    await fx.close();
  }
});
