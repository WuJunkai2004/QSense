// OneBot v11 宿主集成测试（真插件 dist 形态 + 本地 ws 假件，零真实网络）：
// 文档面聚合（/llms.txt 索引行 + 平台页渲染）、POST /register 全链路
// （真 verifyCredential 连假 OneBot 服务端核对通过 → 注册入库；号不符 → 400 可操作文案）。
// 插件自身语义（normalize/发送/连接生命周期）在包内 test/（connector.test.ts 等）——
// 宿主侧只断言装配面与产品面接线（测试归属 R2.1 纪律）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { ConnectorRegistry, parseJsonWith } from "@qsense/connector-sdk";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createOnebotConnector, ObActionReqSchema } from "@qsense/connector-onebot";
import { WebSocketServer, WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { configSnapshotOf, createBotHost } from "../src/connectors/host";
import type { ConnectorSupervisor } from "../src/connectors/runtime";
import { startHost, type HostCtx } from "./helpers/host";
import { connectMcpClient } from "./helpers/host";
import { assertToolTextDiscipline } from "./helpers/tooltext";
import { createLogger } from "../src/utils/logger";

const SELF = "2536456661";
const ADMIN = "admin-token-ob";

/** 最小 OneBot 假服务端：握手 token 校验 + get_login_info 应答（verify 用） */
function startVerifyFake(selfId: string, token?: string): Promise<{ url: string; close(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    const conns: WebSocket[] = [];
    const wss = new WebSocketServer({
      port: 0,
      verifyClient: (info: { origin: string; secure: boolean; req: { url?: string } }): boolean => {
        if (token === undefined) return true;
        const u = new URL(info.req.url ?? "", "http://localhost");
        return u.searchParams.get("access_token") === token;
      },
    });
    wss.on("error", reject);
    wss.on("connection", (ws) => {
      conns.push(ws);
      ws.on("message", (data) => {
        const msg = parseJsonWith(ObActionReqSchema, String(data));
        if (msg === null) return;
        if (msg.action === "get_login_info") {
          ws.send(JSON.stringify({ status: "ok", retcode: 0, data: { user_id: Number(selfId), nickname: "fake" }, echo: msg.echo }));
        } else {
          ws.send(JSON.stringify({ status: "ok", retcode: 0, data: null, echo: msg.echo }));
        }
      });
    });
    wss.on("listening", () => {
      const port = (wss.address() as AddressInfo).port;
      resolve({
        url: `ws://127.0.0.1:${port}`,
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

/** 宿主台架：真 onebot 插件（dist）进 ConnectorRegistry → /llms 面 + /register 可用 */
function onebotRegistry() {
  return ({ db, repo, registry }: HostCtx): { connectors: ConnectorSupervisor } => {
    const plugins = new ConnectorRegistry();
    plugins.register(createOnebotConnector({ log: createLogger("error") }));
    const connectors: ConnectorSupervisor = {
      plugins,
      addBot: () => undefined,
      removeBot: () => undefined,
      hostFor: (botId: string) =>
        createBotHost({
          log: createLogger("error"),
          db,
          platform: "onebot",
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
  };
}

test("O-1 llms 聚合：onebot 索引行 + 平台页渲染（声明面派生 + 插件正文）", async () => {
  const fx = await startHost({
    prefix: "qsense-onebot-",
    adminToken: ADMIN,
    deps: onebotRegistry(),
  });
  try {
    // /llms.txt 的 Platform notes 索引行（ConnectorRegistry id 字典序：onebot 唯一注册）
    const idx = await fetch(`${fx.baseUrl}/llms.txt`);
    assert.equal(idx.status, 200);
    const idxText = await idx.text();
    assert.match(idxText, /## Platform notes/);
    assert.match(idxText, /\[OneBot v11 platform notes\]\(llms\/platforms\/onebot\.md\):/);
    // 平台页：自动派生段（caps/凭据形状）+ 插件 llms 正文
    const page = await fetch(`${fx.baseUrl}/llms/platforms/onebot.md`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/markdown/);
    const pageText = await page.text();
    assert.match(pageText, /^# onebot platform notes$/m);
    for (const needle of [
      "Capability profile",
      "Credential shape",
      "ws_token",
      "Generic OneBot v11 standard client",
      "get_login_info",
    ]) {
      assert.ok(pageText.includes(needle), `onebot 平台页缺少 ${needle}`);
    }
    // 排版纪律：正文一段/条一行（capability 条目整行到句号）
    assert.match(pageText, /^- Conversation scopes: group, c2c\.$/m);
  } finally {
    await fx.close();
  }
});

/** 宿主同构 verify：platform 分发到插件 verifyCredential（index.ts 装配语义） */
function onebotVerify(): (platform: string, credentials: Record<string, string>) => Promise<void> {
  const plugin = createOnebotConnector({ log: createLogger("error") });
  return async (platform, credentials) => {
    if (platform !== "onebot") throw new Error(`平台 ${platform} 的连接器未装载`);
    const v = plugin.hooks?.verifyCredential;
    if (v === undefined) throw new Error("onebot verifyCredential 未声明");
    await v(credentials);
  };
}

test("O-2 register 全链路：真 verifyCredential 连假服务端核对通过 → 入库 + agent_token 返回", async () => {
  const fake = await startVerifyFake(SELF);
  try {
    const fx = await startHost({
      prefix: "qsense-onebot-reg-",
      adminToken: ADMIN,
      verify: onebotVerify(),
      deps: onebotRegistry(),
    });
    try {
      const resp = await fetch(`${fx.baseUrl}/register`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: "onebot",
          // ws_token 留空 = 对方未启用 access_token——register 契约拒绝空串值，缺键即「留空」
          credentials: { appid: SELF, ws_url: fake.url },
          name: "Yanan-OB",
        }),
      });
      assert.equal(resp.status, 200);
      const body = (await resp.json()) as { ok: boolean; bot: { platform: string; appid: string }; agent_token: string };
      assert.equal(body.ok, true);
      assert.equal(body.bot.platform, "onebot");
      assert.equal(body.bot.appid, SELF);
      assert.match(body.agent_token, /^[0-9a-f]{48}$/);
      // 入库核对：bots 表 platform（botId=appid 即机器人号）
      const row = fx.registry.get(SELF);
      assert.ok(row !== undefined);
      assert.equal(row.platform, "onebot");
      assert.equal(row.credentials["ws_url"], fake.url);
    } finally {
      await fx.close();
    }
  } finally {
    await fake.close();
  }
});

test("O-3 工具面聚合：onebot bot = 基座 13（含 send_file）+ send_record（平台扩展工具挂载 + 参数校验冒烟）", async () => {
  const fake = await startVerifyFake(SELF);
  const fx = await startHost({
    prefix: "qsense-onebot-tools-",
    adminToken: ADMIN,
    verify: onebotVerify(),
    deps: onebotRegistry(),
  });
  let client: Awaited<ReturnType<typeof connectMcpClient>> | null = null;
  try {
    const resp = await fetch(`${fx.baseUrl}/register`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: "onebot",
        credentials: { appid: SELF, ws_url: fake.url },
        name: "Yanan-OB",
      }),
    });
    const body = (await resp.json()) as { agent_token: string };
    client = await connectMcpClient(fx.baseUrl, body.agent_token);
    const { tools } = await client.listTools();
    const names = tools.map((x) => x.name).sort();
    assert.deepEqual(names, [
      "browse",
      "get_info",
      "get_media",
      "get_new",
      "get_records",
      "list_all",
      "list_new",
      "recall",
      "request_upload",
      "search",
      "send",
      "send_file",
      "send_media",
      "send_record",
    ]);
    // 模型可见面纪律（硬约束 #7）对平台扩展工具与新基座工具同样生效：描述英文、首行自足且 ≤ 600 字符、正文不折行、入参均有描述
    assertToolTextDiscipline(tools.find((x) => x.name === "send_record")!);
    assertToolTextDiscipline(tools.find((x) => x.name === "send_file")!);
    // 参数校验冒烟：空节点 → zod refine 可操作错误（isError；文案英文）
    const gate = CallToolResultSchema.safeParse(
      await client.callTool({
        name: "send_record",
        arguments: { id: "123", nodes: [{}] },
      }),
    );
    assert.ok(gate.success, "callTool 应答应过 CallToolResult schema");
    assert.equal(gate.data.isError, true);
    const block = gate.data.content[0]!;
    assert.ok(block.type === "text");
    assert.match(block.text, /custom message/);
  } finally {
    if (client !== null) await client.close();
    await fx.close();
    await fake.close();
  }
});

test("O-2b register 号不符：verifyCredential 拒绝 → 400 可操作文案", async () => {  const fake = await startVerifyFake("111111111");
  try {
    const fx = await startHost({
      prefix: "qsense-onebot-reg2-",
      adminToken: ADMIN,
      verify: onebotVerify(),
      deps: onebotRegistry(),
    });
    try {
      const resp = await fetch(`${fx.baseUrl}/register`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: "onebot",
          credentials: { appid: SELF, ws_url: fake.url },
        }),
      });
      assert.equal(resp.status, 400);
      const body = (await resp.json()) as { error: string };
      assert.match(body.error, /机器人号不一致/);
      assert.match(body.error, new RegExp(SELF));
    } finally {
      await fx.close();
    }
  } finally {
    await fake.close();
  }
});
