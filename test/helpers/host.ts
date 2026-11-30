// 宿主 HTTP 集成测试共享台架：临时库 + 注册表 + buildServer + listen 的统一封装
// （R2.2 的 server 侧延伸：db.ts 管库、fixtures.ts 管消息种子、本文件管服务装配）。
// 六个 HTTP-server 台架（mcp/wait/ui-api×2/register/tts/qrbind）的公共骨架在此收敛；
// 差异面走 opts：bots/verify/adminToken/sendEnabled/seed/wait 具名注入，其余
// ServerDeps（sender/connectors/ttsDeps/uiDistDir/botStatuses…）走 deps 透传——
// 需要库上下文先建假件的（如借 dir 造假 UI 产物、借 registry 造挂起 sender）用工厂形式。
// gateway（WS 生命周期）、bots/sender/ingest-guard（单元/管线台架）形状不同，不在此收。

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { NormalizedMessage } from "@qsense/connector-sdk";
import { BotRegistry } from "../../src/bots";
import { buildServer, type ServerDeps } from "../../src/server/http";
import { WaitHub } from "../../src/server/wait";
import type { DB } from "../../src/store/db";
import type { Repo } from "../../src/store/repo";
import { createLogger } from "../../src/utils/logger";
import { makeTestDb, type TestDb } from "./db";
import { saveTestMessage } from "./fixtures";

/** 消息种子：saveTestMessage 的入参形状（必填定位键 + 其余缺省） */
export type HostSeed = Partial<NormalizedMessage> &
  Pick<NormalizedMessage, "botId" | "scope" | "scopeId" | "msgId">;

export interface HostBotSpec {
  platform?: string;
  credentials: Record<string, string>;
  name: string;
  allowGroups?: string[];
}

/** deps 工厂拿到的库上下文（库已建、bot 已入表、种子已入库） */
export interface HostCtx {
  dir: string;
  db: DB;
  repo: Repo;
  registry: BotRegistry;
}

export interface HostOpts {
  /** 临时目录前缀（缺省 qsense-host-） */
  prefix?: string;
  /** 入表 bot（token 从 fx.agentTokens[botId] 取，或经 fx.registry.rotateToken 重置） */
  bots?: HostBotSpec[];
  /** 官方凭据校验假件（缺省=跳过校验，入参即落库） */
  verify?: (platform: string, credentials: Record<string, string>) => Promise<void>;
  /** admin token 入库（/ui/api 鉴权用；缺省=ensureRuntime 自动生成） */
  adminToken?: string;
  /** 发送总开关（缺省 false——写工具硬拒绝） */
  sendEnabled?: boolean;
  /** 消息种子（经 saveTestMessage 入库） */
  seed?: HostSeed[];
  /** /wait 长轮询中枢（给了才装配；fx.wait 供测试直接操作） */
  wait?: { debounceMs?: number; maxWaitersPerBot?: number };
  /** buildServer 其余注入；工厂形式在种子入库后、服务装配前执行 */
  deps?: Partial<ServerDeps> | ((ctx: HostCtx) => Partial<ServerDeps>);
  version?: string;
}

export interface HostFx extends HostCtx {
  baseUrl: string;
  /** botId → agent token（add 时即生成入库） */
  agentTokens: Record<string, string>;
  /** opts.wait 装配的中枢（未给=无此键） */
  wait?: WaitHub;
  /** 断 keep-alive + 关服务 + 清临时目录 */
  close(): Promise<void>;
}

/** 统一 HTTP 台架：临时库 → runtime/adminToken/发送开关 → 注册表+bot → 种子 → buildServer → listen :0 */
export async function startHost(opts: HostOpts = {}): Promise<HostFx> {
  const t: TestDb = makeTestDb(opts.prefix ?? "qsense-host-");
  const { db, repo, dir } = t;
  repo.ensureRuntime();
  if (opts.adminToken !== undefined) repo.setAdminToken(opts.adminToken);
  if (opts.sendEnabled === true) repo.setSendEnable(true);

  const registry = new BotRegistry({
    db,
    ...(opts.verify !== undefined ? { verify: opts.verify } : {}),
  });
  const agentTokens: Record<string, string> = {};
  for (const b of opts.bots ?? []) {
    await registry.add({
      ...(b.platform !== undefined ? { platform: b.platform } : {}),
      credentials: b.credentials,
      name: b.name,
      ...(b.allowGroups !== undefined ? { allowGroups: b.allowGroups } : {}),
    });
    const botId = b.credentials["appid"] ?? b.credentials["id"];
    const token = botId !== undefined ? registry.agentTokenOf(botId) : null;
    if (botId !== undefined && token !== null) agentTokens[botId] = token;
  }

  for (const s of opts.seed ?? []) saveTestMessage(repo, s);

  let hub: WaitHub | undefined;
  if (opts.wait !== undefined) {
    hub = new WaitHub({
      repo,
      log: createLogger("error"),
      ...(opts.wait.debounceMs !== undefined
        ? { debounceMs: opts.wait.debounceMs }
        : {}),
      ...(opts.wait.maxWaitersPerBot !== undefined
        ? { maxWaitersPerBot: opts.wait.maxWaitersPerBot }
        : {}),
    });
  }

  const extra =
    typeof opts.deps === "function"
      ? opts.deps({ dir, db, repo, registry })
      : opts.deps;
  const app = buildServer({
    log: createLogger("error"),
    db,
    repo,
    version: opts.version ?? "0.2.0",
    registry,
    ...(hub !== undefined ? { wait: hub } : {}),
    ...extra,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    dir,
    db,
    repo,
    registry,
    agentTokens,
    ...(hub !== undefined ? { wait: hub } : {}),
    close: async () => {
      app.server.closeAllConnections?.(); // 断 undici keep-alive，close 即刻返回
      await app.close();
      t.close();
    },
  };
}

/** startHost + 用例收尾：fn 通过/抛错都保证 fx.close()（测试体只写业务断言） */
export async function withHost<T>(
  opts: HostOpts,
  fn: (fx: HostFx) => Promise<T>,
): Promise<T> {
  const fx = await startHost(opts);
  try {
    return await fn(fx);
  } finally {
    await fx.close();
  }
}

// —— MCP 客户端（mcp.test.ts 消费；生命周期收口消灭逐用例 finally 舞步） ——

/** Bearer agent_token 的 StreamableHTTP 客户端（initialize 完成） */
export async function connectMcpClient(
  baseUrl: string,
  agentToken: string,
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${agentToken}` } },
  });
  const client = new Client({ name: "test", version: "0.0.1" });
  await client.connect(transport);
  return client;
}

/** 连接 → fn → 无论成败关闭客户端（fn 内断言失败不泄漏 MCP 会话，app.close 不挂死） */
export async function withMcpClient<T>(
  baseUrl: string,
  agentToken: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = await connectMcpClient(baseUrl, agentToken);
  try {
    return await fn(client);
  } finally {
    await closeMcpClient(client);
  }
}

/** MCP 客户端收尾：null（未连上）与已关闭的 close 异常一律吞掉，不遮蔽断言错误 */
export async function closeMcpClient(client: Client | null): Promise<void> {
  if (client === null) return;
  try {
    await client.close();
  } catch {
    /* 已关闭则忽略 */
  }
}
