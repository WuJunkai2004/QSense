// OAuth 2.1（Authorization Code + PKCE）公网客户端鉴权：Gemini 网页版等无法内联
// Bearer token 的客户端经标准授权码流换取 access_token，复用 /mcp 既有「token→bot」
// 绑定模型（OAuth 签发的 access_token 与静态 agent_token 同语义，1 token=1 bot）。
//
// 端点（最小暴露面，零多余端点；无 DCR）：
// - GET /.well-known/oauth-protected-resource（RFC 9728）
// - GET /.well-known/oauth-authorization-server（RFC 8414）
// - GET /authorize：无前端页面，校验通过直接 302 放行（自托管场景，配置即授权）
// - POST /token：client 双形态鉴权（form/basic，常数时间）+ PKCE S256 强制
//
// 存储：全量走 repo kv（oauth:client:<botId> 配置 + oauth:code|at|rt:<token> 签发物）。
// 客户端配置唯一写入入口是 WebUI 设置页（/ui/api/settings oauth 段，见 ui.ts）；
// 本模块只读。public_base_url 未配置时按请求 Host 现算（与 /llms.txt 同惯例）。
//
// 安全基线：redirect_uri 白名单前缀强校验（尾斜杠强制，防 example.com.evil 绕过）；
// 授权码读出即删（一次性）；refresh 轮换并作废配对旧 access；client_secret 常数时间
// 比对（bearerOk 同款 sha256+timingSafeEqual）；日志不落 token/secret。

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { BotRegistry } from "../bots";
import type { Logger } from "../utils/logger";
import type { Repo } from "../store/repo";

// —— 时效与形状常量 ——
/** 授权码：一次性、10 分钟（RFC 6749 §4.1.2 建议上限） */
const CODE_TTL_MS = 10 * 60 * 1000;
const ACCESS_TTL_S = 3600;
const ACCESS_TTL_MS = ACCESS_TTL_S * 1000;
/** 刷新令牌：30 天，每次刷新轮换（旧 rt 与配对旧 at 一并作废） */
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** code_verifier：RFC 7636 词表 43-128 字符 */
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
/** S256 challenge：SHA-256 摘要的 base64url 无填充恒 43 字符 */
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

/** 公网 base URL 解析：config.toml public_base_url 优先，缺省按请求 Host 现算
 *  （agent 用什么地址访问就回什么地址；无 Host 头回落本地缺省，llms.txt 同款）。 */
export function publicBaseOf(
  req: FastifyRequest,
  configured: string | undefined,
): string {
  const cfg = configured?.trim().replace(/\/+$/, "");
  if (cfg !== undefined && cfg !== "") return cfg;
  return `http://${req.headers.host ?? "127.0.0.1:8787"}`;
}

/** OAuth access_token → botId（/mcp 的第二查证路径，静态 agent_token miss 后走这）。
 *  bot 已移除 → token 即死（401，而非 403）。 */
export function oauthBotOfAccessToken(
  repo: Repo,
  registry: BotRegistry | undefined,
  token: string,
): string | null {
  const rec = repo.getOAuthGrant("at", token);
  if (rec === null) return null;
  if (registry !== undefined && registry.get(rec.bot_id) === undefined) {
    return null;
  }
  return rec.bot_id;
}

// —— wire 形状（zod 单一事实源） ——

/** /authorize query：state 与 resource（RFC 8707）透传不消费；其余逐项手工校验
 *  以返回精确的 OAuth 错误码（schema 只做形状收口）。 */
const AuthorizeQuerySchema = z.object({
  response_type: z.string().optional(),
  client_id: z.string().optional(),
  redirect_uri: z.string().optional(),
  code_challenge: z.string().optional(),
  code_challenge_method: z.string().optional(),
  state: z.string().optional(),
  resource: z.string().optional(),
});

/** /token 表单字段（application/x-www-form-urlencoded；Basic 鉴权字段不在此） */
const TokenFormSchema = z.object({
  grant_type: z.string().optional(),
  code: z.string().optional(),
  redirect_uri: z.string().optional(),
  code_verifier: z.string().optional(),
  refresh_token: z.string().optional(),
  client_id: z.string().optional(),
  client_secret: z.string().optional(),
});

/** token 应答（RFC 6749 §5.1） */
interface TokenOut {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
}

// —— 内部工具 ——

/** client_secret 常数时间比对：sha256 摘要抹平长度差再 timingSafeEqual
 *  （tools/mcp.ts bearerOk 同款，防时序侧信道）。 */
function secretEq(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** 高熵随机令牌：256 bit → base64url（43 字符，授权码与两类令牌共用） */
function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** RFC 7636 S256：BASE64URL_NO_PADDING(SHA256(verifier)) */
function s256Challenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** Basic 凭据段 RFC 6749 §2.3.1 百分号解码（非编码串原样容忍） */
function uriDecodeLenient(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** client 鉴权双形态：Authorization: Basic（RFC 6749 §2.3.1，id:secret 各自
 *  百分号解码）优先，回落表单 client_id/client_secret。 */
function clientAuthOf(
  req: FastifyRequest,
  params: z.infer<typeof TokenFormSchema>,
): { id: string; secret: string; viaBasic: boolean } | null {
  const h = req.headers.authorization;
  if (typeof h === "string" && h.startsWith("Basic ")) {
    try {
      const dec = Buffer.from(h.slice(6).trim(), "base64").toString("utf8");
      const i = dec.indexOf(":");
      if (i < 0) return null;
      return {
        id: uriDecodeLenient(dec.slice(0, i)),
        secret: uriDecodeLenient(dec.slice(i + 1)),
        viaBasic: true,
      };
    } catch {
      return null;
    }
  }
  if (params.client_id !== undefined && params.client_secret !== undefined) {
    return { id: params.client_id, secret: params.client_secret, viaBasic: false };
  }
  return null;
}

/** urlencoded 表单体解析：catch-all content parser 把非 JSON 体收成 Buffer */
function formOf(body: Buffer | undefined): Record<string, string> {
  if (body === undefined) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(body.toString("utf8"))) {
    out[k] = v;
  }
  return out;
}

/** OAuth 错误应答（RFC 6749 §5.2 形状 + 中文可操作描述） */
function oauthError(
  reply: FastifyReply,
  status: number,
  error: string,
  description: string,
  headers?: Record<string, string>,
): void {
  if (headers !== undefined) reply.headers(headers);
  reply.code(status).send({ error, error_description: description });
}

export interface OAuthDeps {
  log: Logger;
  repo: Repo;
  registry: BotRegistry;
  /** config.toml public_base_url；缺省=按请求 Host 现算 */
  publicBaseUrl?: string;
}

export function registerOAuthRoutes(app: FastifyInstance, deps: OAuthDeps): void {
  const { log, repo, registry } = deps;
  const oauthLog = log.child("oauth");

  /** 全局总开关闸（WebUI 设置页，kv settings:runtime，缺省关）：关=callNotFound
   *  （标准 Fastify 404 文案——特性仿佛不存在，最小暴露面）。逐请求读，开关即时生效。 */
  const gated = async (reply: FastifyReply): Promise<boolean> => {
    if (!repo.getOAuthEnable()) {
      await reply.callNotFound();
      return true;
    }
    return false;
  };

  // —— RFC 9728 protected resource metadata（不鉴权：纯公开元数据） ——
  app.get("/.well-known/oauth-protected-resource", async (req, reply) => {
    if (await gated(reply)) return;
    const base = publicBaseOf(req, deps.publicBaseUrl);
    return {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ["header"],
    };
  });

  // —— RFC 8414 authorization server metadata（零多余端点：不声明 DCR） ——
  app.get("/.well-known/oauth-authorization-server", async (req, reply) => {
    if (await gated(reply)) return;
    const base = publicBaseOf(req, deps.publicBaseUrl);
    return {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [
        "client_secret_post",
        "client_secret_basic",
      ],
    };
  });

  // —— 授权端点：无前端页面，校验通过直接 302 放行（自托管：WebUI 配置即授权）。
  // 校验失败一律 400 JSON 且不重定向（redirect_uri 未验真前绝不回跳，防开放重定向）。 ——
  app.get("/authorize", async (req, reply) => {
    if (await gated(reply)) return;
    const base = publicBaseOf(req, deps.publicBaseUrl);
    const gate = AuthorizeQuerySchema.safeParse(req.query ?? {});
    if (!gate.success) {
      return oauthError(
        reply,
        400,
        "invalid_request",
        "authorize 参数形状非法：需要 response_type/client_id/redirect_uri/code_challenge/code_challenge_method 等 query 参数。",
      );
    }
    const p = gate.data;
    // ① client_id → WebUI 配置的 OAuth 客户端（bot 绑定由此锚定）
    const found =
      p.client_id !== undefined ? repo.findOAuthBotByClientId(p.client_id) : null;
    if (found === null || registry.get(found.botId) === undefined) {
      return oauthError(
        reply,
        400,
        "invalid_client",
        "client_id 未配置或对应 bot 已移除：请先在 WebUI 设置页为该 bot 配置 OAuth 客户端。",
      );
    }
    // ② redirect_uri 白名单前缀（先于其余校验：验真前绝不回跳）
    if (
      p.redirect_uri === undefined ||
      !p.redirect_uri.startsWith(found.config.redirect_prefix)
    ) {
      return oauthError(
        reply,
        400,
        "invalid_request",
        "redirect_uri 不在白名单前缀内：必须以 WebUI 设置页配置的 redirect_prefix 开头。",
      );
    }
    // ③ response_type 仅 code（OAuth 2.1 隐式流已废弃）
    if (p.response_type !== "code") {
      return oauthError(
        reply,
        400,
        "unsupported_response_type",
        'response_type 只支持 "code"。',
      );
    }
    // ④ PKCE 强制 S256
    if (p.code_challenge_method !== "S256") {
      return oauthError(
        reply,
        400,
        "invalid_request",
        'code_challenge_method 必须为 "S256"（OAuth 2.1 已废弃 plain）。',
      );
    }
    if (p.code_challenge === undefined || !CHALLENGE_RE.test(p.code_challenge)) {
      return oauthError(
        reply,
        400,
        "invalid_request",
        "code_challenge 缺失或形状非法：须为 43 字符 base64url（S256 摘要，无填充）。",
      );
    }
    // 签发一次性短效授权码
    const code = newToken();
    repo.putOAuthGrant("code", code, {
      bot_id: found.botId,
      client_id: found.config.client_id,
      exp: Date.now() + CODE_TTL_MS,
      redirect_uri: p.redirect_uri,
      challenge: p.code_challenge,
    });
    oauthLog.info("oauth code issued", { botId: found.botId });
    // 302 回跳：code + state（有则带）+ iss（RFC 9207）；redirect_uri 自带 query 时由 URL 正确续接
    let target: URL;
    try {
      target = new URL(p.redirect_uri);
    } catch {
      return oauthError(
        reply,
        400,
        "invalid_request",
        "redirect_uri 不是合法的绝对 http(s) URL。",
      );
    }
    target.searchParams.set("code", code);
    if (p.state !== undefined && p.state !== "") {
      target.searchParams.set("state", p.state);
    }
    target.searchParams.set("iss", base);
    return reply.redirect(target.toString(), 302);
  });

  // —— 令牌端点（核心门禁）：client 双形态常数时间鉴权 + 授权码一次性 + PKCE 强制 ——
  app.post("/token", async (req, reply) => {
    if (await gated(reply)) return;
    const gate = TokenFormSchema.safeParse(
      formOf(Buffer.isBuffer(req.body) ? req.body : undefined),
    );
    if (!gate.success) {
      return oauthError(
        reply,
        400,
        "invalid_request",
        "token 请求体必须是 application/x-www-form-urlencoded 表单。",
      );
    }
    const p = gate.data;
    const auth = clientAuthOf(req, p);
    const found = auth !== null ? repo.findOAuthBotByClientId(auth.id) : null;
    if (
      auth === null ||
      found === null ||
      !secretEq(auth.secret, found.config.client_secret)
    ) {
      return oauthError(
        reply,
        401,
        "invalid_client",
        "client 鉴权失败：client_id/client_secret 不匹配（表单或 Authorization: Basic 均可）。请核对 WebUI 设置页配置。",
        auth !== null && auth.viaBasic
          ? { "WWW-Authenticate": 'Basic realm="qsense-mcp"' }
          : undefined,
      );
    }
    if (p.grant_type === "authorization_code") {
      const rec =
        p.code !== undefined && p.code !== ""
          ? repo.takeOAuthGrant("code", p.code)
          : null;
      if (rec === null || rec.client_id !== found.config.client_id) {
        return oauthError(
          reply,
          400,
          "invalid_grant",
          "授权码无效、已使用或已过期：请重新走 /authorize。",
        );
      }
      if (p.redirect_uri === undefined || p.redirect_uri !== rec.redirect_uri) {
        return oauthError(
          reply,
          400,
          "invalid_grant",
          "redirect_uri 与 authorize 请求时不一致。",
        );
      }
      if (
        p.code_verifier === undefined ||
        !VERIFIER_RE.test(p.code_verifier) ||
        rec.challenge === undefined ||
        s256Challenge(p.code_verifier) !== rec.challenge
      ) {
        return oauthError(
          reply,
          400,
          "invalid_grant",
          "PKCE 校验失败：code_verifier 缺失、形状非法或与 code_challenge 不匹配。",
        );
      }
      const out = issueTokens(repo, rec.bot_id, found.config.client_id);
      oauthLog.info("oauth tokens issued (authorization_code)", {
        botId: rec.bot_id,
      });
      return out;
    }
    if (p.grant_type === "refresh_token") {
      const rec =
        p.refresh_token !== undefined && p.refresh_token !== ""
          ? repo.takeOAuthGrant("rt", p.refresh_token)
          : null;
      if (rec === null || rec.client_id !== found.config.client_id) {
        return oauthError(
          reply,
          400,
          "invalid_grant",
          "refresh_token 无效、已轮换或已过期：请重新走完整授权流。",
        );
      }
      // 轮换：作废配对签发的旧 access token（旧 rt 已随读出即删失效）
      if (rec.at !== undefined) repo.delOAuthGrant("at", rec.at);
      const out = issueTokens(repo, rec.bot_id, found.config.client_id);
      oauthLog.info("oauth tokens rotated (refresh_token)", {
        botId: rec.bot_id,
      });
      return out;
    }
    return oauthError(
      reply,
      400,
      "unsupported_grant_type",
      'grant_type 只支持 "authorization_code" 与 "refresh_token"。',
    );
  });
}

/** 签发 access + refresh 对（1h / 30d；rt 记录带 at 引用供轮换时同废） */
function issueTokens(repo: Repo, botId: string, clientId: string): TokenOut {
  const at = newToken();
  const rt = newToken();
  const now = Date.now();
  repo.putOAuthGrant("at", at, {
    bot_id: botId,
    client_id: clientId,
    exp: now + ACCESS_TTL_MS,
  });
  repo.putOAuthGrant("rt", rt, {
    bot_id: botId,
    client_id: clientId,
    exp: now + REFRESH_TTL_MS,
    at,
  });
  return {
    access_token: at,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_S,
    refresh_token: rt,
  };
}
