// Fastify HTTP 服务：/healthz、/mcp（Streamable HTTP + Bearer，常数时间比较）、
// /ui 与 /wait。MCP 官方 SDK 的 StreamableHTTPServerTransport 基于 Node 原生
// req/res，Fastify 可直接对接，无需适配层。

import Fastify from "fastify";
import type { AssetStore } from "../assets";
import { BotRegistryError, parseAuthLevel, type BotRegistry } from "../bots";
import type { AuthLevel } from "../utils/config";
import type { ConnectorSupervisor, GatewayStatus } from "../connectors/runtime";
import type { Logger } from "../utils/logger";
import type { Sender } from "../sender";
import type { DB } from "../store/db";
import { Repo } from "../store/repo";
import { bearerOk, createMcpHandler } from "../tools/mcp";
import { registerUiRoutes } from "./ui";
import {
  oauthBotOfAccessToken,
  publicBaseOf,
  registerOAuthRoutes,
} from "./oauth";
import {
  buildLlmsDoc,
  buildMcpDoc,
  buildPlatformPage,
  buildRegisterDoc,
  buildWaitDoc,
} from "./docs";
import { formatZodIssues } from "@qsense/connector-sdk";
import { z } from "zod";
import {
  TIMEOUT_RESPONSE,
  validateWaitBody,
  WaitBodyWireSchema,
  type WaitBody,
  type WaitHub,
  type WaitResponse,
} from "./wait";
import type { TtsDeps } from "../tts";

const ASSET_MAX_BYTES = 20 * 1024 * 1024;

/** /register 请求体线上形状（凭据键值对按各平台 credentialSchema 渲染，值恒字符串） */
const RegisterBodySchema = z.strictObject({
  platform: z.string().optional(),
  credentials: z.record(z.string(), z.string().min(1)).optional(),
  /** 展示名（缺省=appid） */
  name: z.string().optional(),
  /** 认证等级（certified/uncertified；parseAuthLevel 权威校验） */
  auth_level: z.string().optional(),
});

/** /assets PUT 票据校验 query（exp/sig 十六进制令牌字符串） */
const AssetPutQuerySchema = z.strictObject({
  exp: z.string().optional(),
  sig: z.string().optional(),
});

export interface ServerDeps {
  log: Logger;
  db: DB;
  repo: Repo;
  /** 发送器：写工具走这里；缺省=写工具硬拒绝 */
  sender?: Sender;
  version: string;
  /** —— WebUI 依赖（齐备才挂载 /ui 与 /ui/api）—— */
  registry?: BotRegistry;
  /** 连接器运行时：/ui 装配条件 + 运行时接入/摘除。
   * http 层只消费 Supervisor 最小面（ConnectorRuntime 结构满足；测试假件同形）。 */
  connectors?: ConnectorSupervisor;
  botStatuses?: () => GatewayStatus[];
  /** MCP 工具执行全局并发上限（测试注入口；缺省 8，语义见 mcp.ts McpDeps） */
  maxConcurrent?: number;
  /** 资产存储（request_upload 票据 + PUT /assets 数据端点 + asset: 引用）；缺省=未装配 */
  assets?: AssetStore;
  /** TTS 合成依赖（透传 UiDeps.ttsDeps；缺省=直连），测试注入假端点 */
  ttsDeps?: TtsDeps;
  /** WebUI 静态产物目录（config.toml ui_dist_dir；缺省 ./ui/dist） */
  uiDistDir?: string;
  /** /wait 长轮询事件中枢（宿主唤醒面；缺省=端点 501 不装配） */
  wait?: WaitHub;
  /** 公网暴露 base URL（OAuth 元数据/iss；缺省=按请求 Host 现算，llms.txt 同款） */
  publicBaseUrl?: string;
}

/** Authorization: Bearer <token> 提取；无效返回 null */
function bearerOf(header: string | undefined): string | null {
  if (header === undefined || !header.startsWith("Bearer ")) return null;
  const t = header.slice(7).trim();
  return t === "" ? null : t;
}

export function buildServer(deps: ServerDeps) {
  const { log, db, repo, version } = deps;
  // 关闭 fastify 内置日志，统一用自研 logger；请求日志只记方法+路径（去掉 query，防泄漏）
  const app = Fastify({ logger: false });
  const httpLog = log.child("http");

  app.addHook("onRequest", async (req) => {
    httpLog.debug("req", { method: req.method, path: req.url.split("?")[0] });
  });

  // 数据平面：非 JSON 的请求体（资产直传 octet-stream 等）按 buffer 接收，
  // 上限 20MB（控制平面 /mcp、/ui/api 的 JSON 由内置 parser 处理，互不影响）
  app.addContentTypeParser(
    "*",
    { parseAs: "buffer", bodyLimit: ASSET_MAX_BYTES },
    (_req, body, done) => done(null, body),
  );

  app.get("/healthz", async () => {
    let dbOk = true;
    try {
      db.prepare("SELECT 1").get();
    } catch {
      dbOk = false;
    }
    return {
      ok: dbOk,
      version,
      uptime_s: Math.round(process.uptime()),
      bots: deps.registry?.list().length ?? 0,
      send: deps.repo.getSendEnable() ? "enabled" : "disabled",
      db: dbOk ? "ok" : "error",
    };
  });

  // MCP Streamable HTTP：Bearer 鉴权为「token→bot」绑定制——
  // admin token 只通 /ui/api；一个 agent_token 只对应 bots 表中的一行。
  const handleMcp = createMcpHandler({
    log,
    repo,
    sender: deps.sender,
    bots: deps.registry,
    assets: deps.assets,
    agentTokenOf:
      deps.assets !== undefined && deps.registry !== undefined
        ? (botId) => deps.registry!.agentTokenOf(botId)
        : undefined,
    maxConcurrent: deps.maxConcurrent,
    version,
    plugins: deps.connectors?.plugins,
    pluginContext:
      deps.connectors !== undefined
        ? (botId) => ({
            host: deps.connectors!.hostFor(botId),
            config: deps.connectors!.configOf(botId),
          })
        : undefined,
  });
  app.route({
    method: ["GET", "POST", "DELETE"],
    url: "/mcp",
    handler: async (req, reply) => {
      const bearer = bearerOf(req.headers.authorization);
      // token→bot 双源查证：静态 agent_token（bots 表）优先，miss 落 OAuth
      // access_token（kv oauth:at:*）——两类 token 同语义（1 token=1 bot），
      // 既有 OpenCode 等静态客户端零影响。
      const botId =
        bearer === null || deps.registry === undefined
          ? null
          : (deps.registry.appIdByToken(bearer) ??
            oauthBotOfAccessToken(deps.repo, deps.registry, bearer));
      if (botId === null) {
        // RFC 6750/9728 质询头：指向 protected-resource 元数据（Gemini 等网页
        // 客户端据此发现 OAuth 授权服务器）。OAuth 总开关关闭时不带——元数据端点
        // 处于 404 态，指向它只会误导客户端；JSON-RPC 错误体保持既有形态。
        if (deps.repo.getOAuthEnable()) {
          reply.header(
            "WWW-Authenticate",
            `Bearer resource_metadata="${publicBaseOf(req, deps.publicBaseUrl)}/.well-known/oauth-protected-resource"`,
          );
        }
        reply.code(401).send({
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message:
              "Unauthorized：token 无效或未绑定 bot。请用注册（POST /register 或 WebUI 添加机器人）返回的 agent_token，或在 WebUI 设置页重新生成。",
          },
          id: null,
        });
        return;
      }
      // 每 bot MCP 开关（WebUI「MCP 访问」）：关闭后该 token 的所有请求一律拒绝
      if (deps.registry !== undefined && !deps.registry.mcpEnabledOf(botId)) {
        reply.code(403).send({
          jsonrpc: "2.0",
          error: {
            code: -32003,
            message:
              `Forbidden：bot ${botId} 的 MCP 访问已在 WebUI 设置页禁用（「机器人」栏 → MCP 访问）。` +
              "请先在设置页启用，或联系管理员。",
          },
          id: null,
        });
        return;
      }
      reply.hijack(); // 响应由 SDK transport 直接写原生 res
      await handleMcp(req.raw, reply.raw, req.body, botId);
    },
  });

  // —— 文档面：AI 自举入口（llmstxt.org v2.1 规范）。/llms.txt 只是**快速索引**
  // （规范哲学：索引小到能整体进上下文，细节在链接背后），无密钥内容，不鉴权。
  // Base URL 按请求 Host 现算：agent 用什么地址访问就回什么地址，规范定义该行
  // 用于解析相对链接。H2 file list 节由插件声明面 `llms` 聚合（ConnectorRegistry
  // id 字典序，天然确定性）。——
  app.get("/llms.txt", async (req, reply) => {
    reply.type("text/markdown; charset=utf-8");
    const platforms = (deps.connectors?.plugins.list() ?? [])
      .filter((p) => p.llms !== undefined)
      .map((p) => ({
        id: p.id,
        title: p.llms!.title,
        description: p.llms!.description ?? "",
      }));
    return buildLlmsDoc(`http://${req.headers.host ?? "127.0.0.1:8787"}/`, platforms);
  });

  // —— 契约细节页：完整调用契约在 /llms.txt 链接指向的静态页（不鉴权、无密钥
  // 内容）；未知页 / 缺 .md 后缀保持 Fastify 缺省 not-found 文案。——
  app.get("/llms/mcp.md", async (_req, reply) => {
    reply.type("text/markdown; charset=utf-8");
    return buildMcpDoc();
  });
  app.get("/llms/wait.md", async (_req, reply) => {
    reply.type("text/markdown; charset=utf-8");
    return buildWaitDoc();
  });
  app.get("/llms/register.md", async (_req, reply) => {
    reply.type("text/markdown; charset=utf-8");
    return buildRegisterDoc();
  });

  // —— 插件平台细节页：声明面自动派生（能力画像/扩展工具/凭据形状）+ 插件
  // `llms.markdown` 正文。:id 含 .md 后缀（协议惯例 .md=markdown 版）；未注册
  // 平台/缺后缀走缺省 not-found（reply.callNotFound）。不鉴权：页面只含声明面
  // 与静态文档，凭据形状只有字段名没有值。——
  app.get("/llms/platforms/:id", async (req, reply) => {
    const raw = (req.params as { id: string }).id;
    if (!raw.endsWith(".md")) return reply.callNotFound();
    const id = raw.slice(0, -3);
    const plugin = deps.connectors?.plugins.get(id);
    if (plugin === undefined) return reply.callNotFound();
    reply.type("text/markdown; charset=utf-8");
    return buildPlatformPage(plugin);
  });

  // —— AI 友好根路径：GET / 不承载资源，固定 404 指向 llms.txt；其余未知路径
  //  保持 Fastify 缺省 not-found 文案（Route GET:/xxx not found）不变 ——
  app.get("/", async (_req, reply) => {
    reply.code(404).send({
      message: "See llms.txt for more information",
      error: "Not Found",
      statusCode: 404,
    });
  });

  // —— 管理面：POST /register（Bearer admin token，与 /ui/api 同源同闸）——
  // 注册是管理操作并返回一次性 agent_token，因此不经 MCP 工具面暴露。无 UI 场景
  // （宿主自举/脚本化部署）经本端点明确注册。与 WebUI「添加机器人」共用
  // registry.add 管线：官方凭据校验（连接器 verifyCredential；平台未在 config.toml
  // 声明即硬拒）→ 落库 → 拉起网关。HTTP 契约只接收 credentials 键值对。
  app.post("/register", async (req, reply) => {
    if (deps.registry === undefined || deps.connectors === undefined) {
      return reply.code(501).send({ error: "注册功能未装配。" });
    }
    const admin = deps.repo.getAdminToken();
    if (admin === null || !bearerOk(req.headers.authorization, admin)) {
      return reply.code(401).send({
        error:
          "Unauthorized：/register 用 admin token（与 /ui/api 同一把），不是 agent_token——新 bot 注册前还没有 agent_token。admin token 首次启动打印在服务日志（仅一次）。",
      });
    }
    // 请求体经 zod 把关：根级形状不符返回 400，字段级失败返回字段路径文案
    const gate = RegisterBodySchema.safeParse(req.body ?? null);
    if (!gate.success) {
      const isRoot = gate.error.issues.every((iss) => iss.path.length === 0);
      return reply.code(400).send({
        error: isRoot
          ? "请求体必须是 JSON 对象（Content-Type: application/json）。"
          : formatZodIssues(gate.error, "参数"),
      });
    }
    const args = gate.data;
    const platform =
      args.platform !== undefined && args.platform.trim() !== ""
        ? args.platform.trim()
        : "qq";
    const credentials: Record<string, string> = { ...(args.credentials ?? {}) };
    if (Object.keys(credentials).length === 0) {
      return reply.code(400).send({
        error:
          '参数缺失：传 credentials 键值对（QQ={"appid","secret"}，q.qq.com → 开发设置获取；其他平台字段定义见该平台连接器声明/WebUI 添加机器人表单）。',
      });
    }
    const name =
      typeof args.name === "string" && args.name.trim() !== ""
        ? args.name.trim()
        : undefined;
    let authLevel: AuthLevel | undefined;
    if (args.auth_level !== undefined && args.auth_level !== null) {
      try {
        authLevel = parseAuthLevel(args.auth_level);
      } catch (e) {
        return reply
          .code(400)
          .send({ error: e instanceof Error ? e.message : String(e) });
      }
    }
    try {
      const registered = await deps.registry.add({
        platform,
        credentials,
        name,
        authLevel,
      });
      deps.connectors.addBot(registered.bot);
      httpLog.info("bot registered via /register", {
        appid: registered.bot.botId,
        platform,
      });
      return {
        ok: true,
        bot: {
          appid: registered.bot.botId,
          platform,
          name: registered.bot.name,
        },
        agent_token: registered.agentToken,
        note: "agent_token 仅本次返回：请立即保存。再次获取请在 WebUI 设置页轮换。",
      };
    } catch (e) {
      if (e instanceof BotRegistryError) {
        return reply.code(400).send({ error: e.message });
      }
      httpLog.error("register failed", { reason: String(e).slice(0, 300) });
      return reply.code(500).send({ error: "内部错误，请查看服务日志。" });
    }
  });

  // —— 宿主唤醒面：/wait 长轮询（Bearer agent_token，与 /mcp 同源同闸）——
  // 解耦契约：网关只吐事件+快照，绝不拉起智能体；消费仍走 get_new 水位。
  app.post("/wait", async (req, reply) => {
    if (deps.wait === undefined || deps.registry === undefined) {
      return reply.code(501).send({ error: "/wait 未装配。" });
    }
    const bearer = bearerOf(req.headers.authorization);
    const botId = bearer === null ? null : deps.registry.appIdByToken(bearer);
    if (botId === null) {
      return reply.code(401).send({
        error:
          "Unauthorized：token 无效或未绑定 bot。请用注册返回的 agent_token（与 /mcp 同一把）。",
      });
    }
    if (!deps.registry.mcpEnabledOf(botId)) {
      return reply.code(403).send({
        error: `Forbidden：bot ${botId} 的 MCP 访问已在 WebUI 设置页禁用（同闸覆盖 /wait）。`,
      });
    }
    let parsed: WaitBody;
    try {
      // 先做 strictObject 形状校验，再做语义校验并返回可操作文案
      const gate = WaitBodyWireSchema.safeParse(req.body ?? {});
      if (!gate.success) {
        throw new Error(formatZodIssues(gate.error, "请求体"));
      }
      parsed = validateWaitBody(gate.data);
      // 过滤器缩写反解（与 MCP 工具面同口径）：歧义缩写 400 列候选
      parsed = {
        ...parsed,
        filter: deps.wait.resolveFilters(botId, parsed.filter),
      };
    } catch (e) {
      return reply
        .code(400)
        .send({ error: e instanceof Error ? e.message : String(e) });
    }
    let handle;
    try {
      handle = deps.wait.wait(botId, parsed.filter, parsed.hold * 1000);
    } catch (e) {
      httpLog.warn("wait rejected", { botId, reason: String(e) });
      return reply
        .code(429)
        .send({ error: e instanceof Error ? e.message : String(e) });
    }
    // 长轮询 hold：hijack 后手写原生 res（/mcp 同技巧）；每 15s 写一个换行字节——
    // 保活 NAT/代理空闲计时器 + 把「静默断链」变成写时即时察觉；JSON 前导空白合法。
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.socket?.setNoDelay(true);
    res.on("error", () => {}); // 断链写错误不进未捕获异常（close 钩子统一清理）
    const heartbeat = setInterval(() => {
      try {
        res.write("\n");
      } catch {
        /* 断链写失败：close 钩子统一清理 */
      }
    }, 15_000);
    let finished = false;
    const finish = (payload: WaitResponse): void => {
      if (finished) return;
      finished = true;
      clearInterval(heartbeat);
      handle.cancel(); // 幂等结算（已结算为 noop），防 waiter 泄漏
      if (!res.writableEnded) res.end(JSON.stringify(payload));
    };
    // 客户端主动断开（FIN/RST）或响应结束后连接关闭 → 即时清理（ServerResponse
    // 'close'：响应完成或连接提前终止都会触发；finished 幂等挡住正常路径）
    res.on("close", () => finish(TIMEOUT_RESPONSE));
    handle.done.then(finish, () => finish(TIMEOUT_RESPONSE));
  });

  // 数据平面：资产直传端点（票据自鉴权，不走 Bearer）。字节从执行环境流到此落盘，
  // 不经过 MCP 消息与模型上下文（控制平面/数据平面分离）。
  app.put("/assets/:botId/:assetId", async (req, reply) => {
    if (deps.assets === undefined) {
      return reply.code(501).send({ error: "资产功能未启用。" });
    }
    if (deps.registry === undefined) {
      return reply.code(501).send({ error: "注册表未装配。" });
    }
    const { botId, assetId } = req.params as {
      botId: string;
      assetId: string;
    };
    // query 经 zod 把关；形状不符按缺省参数处理，由 verifyPut 返回 400 缺参错误
    const qg = AssetPutQuerySchema.safeParse(req.query ?? {});
    const q = qg.success ? qg.data : {};
    const code = deps.assets.verifyPut(
      botId,
      assetId,
      deps.registry.agentTokenOf(botId),
      q.exp,
      q.sig,
    );
    if (code !== null) {
      const why: Record<number, string> = {
        400: "缺少 exp/sig 参数。",
        403: "票据无效：bot 不存在、token 已轮换、签名不符或已过期。",
        404: "asset_id 非法。",
        409: "该 asset_id 已上传过（票据单次使用）。",
        410: "票据已过期（15 分钟），请重新 request_upload。",
      };
      return reply.code(code).send({ error: why[code] ?? "校验失败。" });
    }
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      return reply.code(400).send({
        error: "请求体缺失或为空：请以二进制（--data-binary）直传文件字节。",
      });
    }
    // 任意类型落盘（save 只存不解析，2026-12-07 起）；引用方式见 next
    const { mime, size } = deps.assets.save(assetId, body);
    httpLog.info("asset stored", { assetId, botId, mime, size });
    return {
      ok: true,
      asset_id: assetId,
      mime,
      size,
      next: `send_media({ id, media: "asset:${assetId}", text }) for an image or voice message, or send_file({ id, file: "asset:${assetId}", filename, text }) for a file of any type`,
    };
  });

  // —— OAuth 2.1 公网客户端鉴权（4 端点，见 server/oauth.ts）：registry 齐备才
  // 装配（/authorize 需按 client_id 锚定 bot）；客户端配置唯一入口在 WebUI 设置页 ——
  if (deps.registry !== undefined) {
    registerOAuthRoutes(app, {
      log,
      repo,
      registry: deps.registry,
      ...(deps.publicBaseUrl !== undefined
        ? { publicBaseUrl: deps.publicBaseUrl }
        : {}),
    });
  }

  // WebUI：registry、connectors、botStatuses 齐备时才挂载 /ui
  if (
    deps.registry !== undefined &&
    deps.connectors !== undefined &&
    deps.botStatuses !== undefined
  ) {
    registerUiRoutes(app, {
      log,
      db,
      repo,
      version,
      registry: deps.registry,
      supervisor: deps.connectors,
      connectors: deps.connectors.plugins,
      botStatuses: deps.botStatuses,
      sender: deps.sender,
      ttsDeps: deps.ttsDeps,
      uiDistDir: deps.uiDistDir,
    });
  }

  // /wait 关停钩子：app.close() 前结算全部挂起 waiter（防测试/生产关停挂死连接）
  if (deps.wait !== undefined) {
    const hub = deps.wait;
    app.addHook("onClose", async () => {
      hub.abortAll();
    });
  }

  return app;
}
