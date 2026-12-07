// MCP Streamable HTTP 端点：Fastify 原生 req/res 直连官方 SDK transport（零适配层）。
// - Bearer 校验助手 bearerOk（sha256 摘要 + timingSafeEqual 常数时间，防时序侧信道）：
//   /ui/api 的 admin token 比对在用；/mcp 的 agent_token 表反查在 server/http.ts
// - 会话管理：POST 无 session 且为 initialize → 新建 Server+transport 对；DELETE 关闭并清理
// - 工具执行统一走 defs.runTool（错误翻译为可操作的 isError 文本）

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
} from "@modelcontextprotocol/sdk/types.js";
import {
  BASE_TOOL_NAMES,
  ToolRouter,
  callPluginTool,
  type ConnectorRegistry,
  type HostApi,
  type BotConfigSnapshot,
  type PlatformCaps,
} from "@qsense/connector-sdk";
import type { BotRegistry } from "../bots";
import type { Logger } from "../utils/logger";
import type { Sender } from "../sender";
import type { Repo } from "../store/repo";
import { TOOLS, runTool, type ToolCallResult } from "./defs";

export interface McpDeps {
  log: Logger;
  repo: Repo;
  /** 发送器：写工具走这里；缺省=写工具硬拒绝 */
  sender?: Sender;
  /** 机器人注册表（bots 表域层）：注册/轮换/白名单解析 */
  bots?: BotRegistry;
  /** 资产存储（request_upload / send_media asset: 引用）；缺省=资产功能未装配 */
  assets?: import("../assets").AssetStore;
  /** agent_token 反查（request_upload 票据密钥取自绑定 bot 的 agent_token）；缺省=票据不可签发 */
  agentTokenOf?: (botId: string) => string | null;
  /** MCP 工具执行全局并发上限：SQLite 同步查询毫秒级、写工具 API 调用秒级，
   * 默认 8 足以覆盖单用户场景并防止过载。 */
  maxConcurrent?: number;
  version: string;
  /** 平台插件声明面注册表：扩展工具经 ToolRouter 聚合；缺省=仅基座 13（send_file 仍按 caps 过滤） */
  plugins?: ConnectorRegistry;
  /** 插件工具上下面解析（host+config 按 bot）；缺省=插件工具不可用 */
  pluginContext?: (
    botId: string,
  ) => { host: HostApi; config: BotConfigSnapshot } | undefined;
}
/** sha256 摘要比较：长度差异不影响常数时间性（/ui/api admin token 在用） */
export function bearerOk(
  header: string | undefined,
  expected: string,
): boolean {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const got = header.slice(7);
  const a = createHash("sha256").update(got).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** JSON-RPC 错误应答体（本文件唯一 json() 消费形状） */
interface RpcErrorBody {
  jsonrpc: "2.0";
  error: { code: number; message: string };
  id: null;
}

function json(res: ServerResponse, status: number, body: RpcErrorBody): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function rpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
): void {
  json(res, status, {
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

/** MCP 传输层入口的请求体形参类型（从库签名提取）。协议面的 JSON-RPC 消息
 * 原样透传给 transport，本层不解构。 */
type McpRequestBody = Parameters<
  StreamableHTTPServerTransport["handleRequest"]
>[2];

/** 组装 /mcp 路由处理器：签名 (rawReq, rawRes, parsedBody, botId)。botId 由 HTTP 层按 Bearer→bots 表反查得出。 */
export function createMcpHandler(
  deps: McpDeps,
): (
  req: IncomingMessage,
  res: ServerResponse,
  body?: McpRequestBody,
  botId?: string,
) => Promise<void> {
  const { log, repo, version } = deps;
  const mcpLog = log.child("mcp");
  const maxConcurrent = deps.maxConcurrent ?? 8;
  let active = 0;
  interface Session {
    server: Server;
    transport: StreamableHTTPServerTransport;
    /** 会话与 bot 绑定（token→bot 在 HTTP 层解析，initialize 时落定） */
    botId: string;
    /** initialize 请求的 Host（upload_url 拼接用；会话期内通常不变） */
    baseUrl: string;
  }
  const sessions = new Map<string, Session>();

  // 工具路由：基座 13（保留名）+ 该 bot
  // 平台的插件声明扩展。同一服务多平台 bot 并存时，每个 bot 的工具面只含本平台
  // 扩展工具（Telegram bot 看不到 QQ 的 quota——平台语义隔离是工具面结构性的，
  // 不靠调用时报错兜底）。bot 的 platform 不可变（bots 表），会话期内路由表稳定。
  // 插件工具调用经 callPluginTool（错误规范化 + 与基座一致的并发闸/鉴权管线——
  // 顶部的 active 闸对两类工具同等生效）。
  //
  // 能力过滤（「能力即契约」，硬约束 #5/#7 的首个落地，2026-12-07）：基座里只有
  // send_file 有平台门槛——平台插件 caps.media.file 不为 true 时不进 tools/list，
  // 「可用名单」文案同步收窄。过滤只作用于可见面；直接调用照常路由到基座实现，
  // 由发送器按 caps 报可操作错误（单一权威在 Sender）。插件工具（quota/send_record）
  // 不在此过滤——它们本就只注册在对应平台。其余基座工具四平台恒真，恒列出；
  // 按发送开关与 caps.recall 过滤待做（AGENTS.md 硬约束 #5）。
  const baseByName = new Map(TOOLS.map((tool) => [tool.name, tool]));
  const baseToolGates = new Map<
    string,
    (caps: PlatformCaps | undefined) => boolean
  >([["send_file", (caps) => caps?.media.file === true]]);
  const listedNames = (
    router: ToolRouter,
    caps: PlatformCaps | undefined,
  ): string[] =>
    router.names().filter((name) => {
      const gate = baseToolGates.get(name);
      return gate === undefined || gate(caps);
    });
  const routerForSession = (botId: string): {
    router: ToolRouter;
    platform: string | null;
    names: string[];
  } => {
    const router = new ToolRouter(BASE_TOOL_NAMES);
    const platform = deps.bots?.platformOf(botId) ?? null;
    const plugin = platform !== null ? deps.plugins?.get(platform) : undefined;
    if (plugin !== undefined) router.registerPlugin(plugin);
    return { router, platform, names: listedNames(router, plugin?.caps) };
  };

  const createContext = (session: Session) => ({
    repo,
    sender: deps.sender,
    bots: deps.bots,
    assets: deps.assets,
    baseUrl: session.baseUrl,
    agentToken: deps.agentTokenOf?.(session.botId) ?? undefined,
    botId: session.botId,
  });

  const createSession = (botId: string, baseUrl: string): Session => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true, // 纯请求/响应工具面，JSON 体便于 curl/调试；SSE 流式响应暂无需求
    });
    const server = new Server(
      { name: "qq-gateway", version },
      { capabilities: { tools: {} } },
    );
    const { router, platform, names } = routerForSession(botId);
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: names.map((name) => {
        const base = baseByName.get(name);
        if (base !== undefined) {
          return {
            name: base.name,
            description: base.description,
            inputSchema: base.inputSchema,
          };
        }
        const decl = router.resolve(name)?.tool;
        return {
          name,
          description: decl?.description ?? "",
          inputSchema: decl?.inputSchema ?? { type: "object", properties: {} },
        };
      }),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const name = req.params.name;
      // MCP 参数在协议边界统一转为 JSON 文本，交给工具工厂内各自的 schema 校验
      const args = req.params.arguments ?? {};
      // 全局并发上限（单用户场景够用），超限快速失败不排队
      if (active >= maxConcurrent) {
        mcpLog.warn("tool call rejected (busy)", { tool: name, active });
        return {
          content: [
            {
              type: "text",
              text: `Server busy (${active}/${maxConcurrent} tool calls in progress); this call was not executed.`,
            },
          ],
          isError: true,
        };
      }
      active += 1;
      try {
        const route = router.resolve(name);
        let result: ToolCallResult;
        if (route === null) {
          // 跨平台可操作性：工具名存在于其他平台的扩展声明时，明确指出归属
          //（如 telegram bot 调 quota——它在 QQ 平台的工具面上）
          const owner = (deps.plugins?.list() ?? []).find((p) =>
            (p.tools ?? []).some((t) => t.name === name),
          );
          result =
            owner !== undefined
              ? {
                  isError: true,
                  text: `Tool ${name} belongs to the ${owner.id} platform; the current bot (${platform ?? "unknown"}) does not provide it.`,
                }
              : {
                  isError: true,
                  text: `Unknown tool: ${name}. Available: ${names.join(", ")}`,
                };
        } else if (route.source === "base") {
          // 基座工具经 runTool：JSON 文本跨界（schema 解析在 defineTool 闭包内，
          // 与插件工具 callPluginTool 同型控制反转）
          result = await runTool(
            name,
            JSON.stringify(args),
            createContext(session),
          );
        } else {
          const pctx = deps.pluginContext?.(session.botId);
          if (pctx === undefined || route.plugin === undefined) {
            result = {
              isError: true,
              text: `Tool ${name} is not available on this server: its platform connector is not loaded.`,
            };
          } else {
            const payload = await callPluginTool(
              route.plugin,
              name,
              // MCP arguments（JSON 对象）→ JSON 文本跨界：argsSchema 解析在
              // pluginTool 工厂闭包内完成（core 不经手具体 args 类型）
              JSON.stringify(args ?? {}),
              { host: pctx.host, botId: session.botId, config: pctx.config },
            );
            result = {
              content: payload.content,
              ...(payload.isError === true ? { isError: true } : {}),
              text: payload.content[0]?.text ?? "",
            };
          }
        }
        mcpLog.debug("tool call", {
          tool: name,
          error: result.isError === true,
        });
        return {
          content:
            result.content !== undefined
              ? (result.content as never)
              : [{ type: "text", text: result.text }],
          ...(result.isError === true ? { isError: true } : {}),
        };
      } finally {
        active -= 1;
      }
    });
    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid !== undefined) sessions.delete(sid);
    };
    const session: Session = { server, transport, botId, baseUrl };
    void server.connect(transport);
    return session;
  };

  // 每个请求都已在 HTTP 层完成 Bearer→bot 解析；这里只做会话归属一致性校验
  return async function handleMcp(
    req,
    res,
    body?: McpRequestBody,
    botId?: string,
  ): Promise<void> {
    if (botId === undefined) {
      // HTTP 层未解析出 bot（理论上不会走到：/mcp 路由 401 在先）
      rpcError(res, 401, -32001, "Unauthorized：token 未绑定 bot。");
      return;
    }
    const method = req.method ?? "POST";
    const sidHeader = req.headers["mcp-session-id"];
    const sid = Array.isArray(sidHeader) ? sidHeader[0] : sidHeader;
    if (method === "POST") {
      if (sid !== undefined && sid !== "") {
        const existing = sessions.get(sid);
        if (existing === undefined) {
          rpcError(res, 404, -32001, "会话不存在或已过期，请重新 initialize。");
          return;
        }
        if (existing.botId !== botId) {
          rpcError(
            res,
            403,
            -32001,
            `会话属于 bot ${existing.botId}，当前 token 绑定 bot ${botId}，请勿跨用。`,
          );
          return;
        }
        await existing.transport.handleRequest(req, res, body);
        return;
      }
      if (
        body !== null &&
        typeof body === "object" &&
        isInitializeRequest(body)
      ) {
        const host = (req.headers.host ?? "").trim();
        const baseUrl = host !== "" ? `http://${host}` : "";
        const session = createSession(botId, baseUrl);
        await session.transport.handleRequest(req, res, body);
        const sid2 = session.transport.sessionId;
        if (sid2 !== undefined) sessions.set(sid2, session);
        mcpLog.info("session created", { botId, sessions: sessions.size });
        return;
      }
      rpcError(
        res,
        400,
        -32600,
        "缺少 Mcp-Session-Id 且非 initialize 请求。请先 initialize 获取会话。",
      );
      return;
    }

    // GET(SSE)/DELETE 均需已有会话
    if (sid === undefined || sid === "") {
      rpcError(res, 400, -32600, "缺少 Mcp-Session-Id。");
      return;
    }
    const session = sessions.get(sid);
    if (session === undefined) {
      rpcError(res, 404, -32001, "会话不存在或已过期。");
      return;
    }
    if (session.botId !== botId) {
      rpcError(
        res,
        403,
        -32001,
        `会话属于 bot ${session.botId}，当前 token 绑定 bot ${botId}。`,
      );
      return;
    }
    await session.transport.handleRequest(req, res);
  };
}
