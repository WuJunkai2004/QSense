// OAuth 2.1（Authorization Code + PKCE）公网客户端鉴权端到端测试。
// 覆盖：/mcp 401 质询头（RFC 6750/9728）、两个 .well-known 元数据（RFC 9728/8414）、
// /authorize 校验与开放重定向拦截、settings API（OAuth 客户端唯一配置入口）、
// 完整流 authorize → PKCE S256 兑换 → OAuth access_token 调 /mcp → refresh 轮换、
// 授权码一次性、client 双形态鉴权（post/basic，常数时间）、静态 agent_token 兼容。
// 响应统一走 zod schema 解析（不新增 as 断言；契约即测试）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { makeFakeRuntime } from "./helpers/qq-runtime";
import { withHost, withMcpClient, type HostCtx, type HostFx } from "./helpers/host";

// —— 夹具常量 ——
const ADMIN = "a".repeat(48);
const APPID = "20002";
const CLIENT_ID = "gemini-web-client";
const CLIENT_SECRET = "oauth-secret-demo";
const PREFIX = "https://client.example/auth/callback/";

// —— 响应 schema（契约断言 + 替代 as 窄化） ——
const OAuthErrSchema = z.object({
  error: z.string(),
  error_description: z.string().optional(),
});
const TokenOutSchema = z.object({
  access_token: z.string(),
  token_type: z.string(),
  expires_in: z.number(),
  refresh_token: z.string(),
});
const ProtectedResourceSchema = z.object({
  resource: z.string(),
  authorization_servers: z.array(z.string()).min(1),
  bearer_methods_supported: z.array(z.string()),
});
const AuthServerSchema = z.looseObject({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  response_types_supported: z.array(z.string()),
  grant_types_supported: z.array(z.string()),
  code_challenge_methods_supported: z.array(z.string()),
  token_endpoint_auth_methods_supported: z.array(z.string()),
});
const OAuthClientInfoSchema = z.object({
  client_id: z.string(),
  redirect_prefix: z.string(),
  secret_set: z.boolean(),
});
const SettingsGetSchema = z.object({
  send_enabled: z.boolean(),
  oauth_enabled: z.boolean(),
  bots: z.array(
    z.object({
      appid: z.string(),
      oauth: OAuthClientInfoSchema.nullable(),
    }),
  ),
});

// —— 台架：单 bot + admin token（/ui/api 需 connectors+botStatuses 齐备才挂载，
// 用 makeFakeRuntime 假件装配，与 ui-api.test.ts 同式） ——
function hostOpts() {
  return {
    adminToken: ADMIN,
    bots: [
      {
        credentials: { appid: APPID, secret: "s" },
        name: "雅南",
      },
    ],
    deps: (ctx: HostCtx) => ({
      connectors: makeFakeRuntime(ctx).runtime,
      botStatuses: () => [],
    }),
  };
}

/** WebUI 设置页唯一入口：为 bot 写 OAuth 客户端配置（顺带打开全局总开关——
 *  总开关缺省关，端点不开放时配置是惰性的） */
async function configOAuth(
  fx: HostFx,
  item: {
    appid: string;
    client_id: string;
    redirect_prefix: string;
    client_secret?: string;
  },
): Promise<Response> {
  return fetch(`${fx.baseUrl}/ui/api/settings`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${ADMIN}`,
    },
    body: JSON.stringify({ oauth: [item], oauth_enabled: true }),
  });
}

/** OAuth 全局总开关（设置页「通用」栏；缺省关） */
async function setOauthEnabled(fx: HostFx, enabled: boolean): Promise<Response> {
  return fetch(`${fx.baseUrl}/ui/api/settings`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${ADMIN}`,
    },
    body: JSON.stringify({ oauth_enabled: enabled }),
  });
}

async function getSettings(fx: HostFx): Promise<z.infer<typeof SettingsGetSchema>> {
  const res = await fetch(`${fx.baseUrl}/ui/api/settings`, {
    headers: { authorization: `Bearer ${ADMIN}` },
  });
  assert.equal(res.status, 200);
  return SettingsGetSchema.parse(await res.json());
}

async function authorize(
  fx: HostFx,
  params: Record<string, string>,
): Promise<Response> {
  return fetch(`${fx.baseUrl}/authorize?${new URLSearchParams(params)}`, {
    redirect: "manual",
  });
}

async function tokenReq(
  fx: HostFx,
  form: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${fx.baseUrl}/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(form).toString(),
  });
}

/** PKCE S256 台账：verifier → challenge（BASE64URL_NO_PADDING(SHA256(verifier))） */
function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** 配置好客户端并走完 authorize，取回 302 Location 里的 code */
async function freshCode(
  fx: HostFx,
  challenge: string,
  state = "st-123",
): Promise<URL> {
  const res = await authorize(fx, {
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: `${PREFIX}?src=gemini`,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  assert.equal(res.status, 302);
  const location = res.headers.get("location");
  assert.ok(location !== null);
  return new URL(location);
}

test("MCP 无 token / 错 token → 401 + WWW-Authenticate 质询头指向 protected-resource 元数据", async () => {
  await withHost(hostOpts(), async (fx) => {
    await setOauthEnabled(fx, true);
    const res = await fetch(`${fx.baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", params: {}, id: 1 }),
    });
    assert.equal(res.status, 401);
    const challenge = res.headers.get("www-authenticate");
    assert.ok(challenge !== null, "必须带 WWW-Authenticate 质询头");
    assert.match(challenge, /^Bearer /);
    assert.equal(
      challenge,
      `Bearer resource_metadata="${fx.baseUrl}/.well-known/oauth-protected-resource"`,
    );
  });
});

test("OAuth 总开关缺省关：4 端点一律 404（仿佛不存在）、/mcp 401 无质询头；开启即时生效、关闭即收", async () => {
  await withHost(hostOpts(), async (fx) => {
    // —— 缺省（未配置）：端点仿佛不存在 ——
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
    ]) {
      const res = await fetch(`${fx.baseUrl}${path}`);
      assert.equal(res.status, 404, `关态 ${path} 应 404`);
    }
    const authz = await authorize(fx, {
      response_type: "code",
      client_id: "x",
      redirect_uri: "https://x.example/cb",
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
    });
    assert.equal(authz.status, 404, "关态 /authorize 应 404");
    const tok = await tokenReq(fx, { grant_type: "authorization_code" });
    assert.equal(tok.status, 404, "关态 /token 应 404");
    // /mcp 401 不带质询头（不给客户端指向 404 元数据）；静态 token 照常可用
    const mcp = await fetch(`${fx.baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", params: {}, id: 1 }),
    });
    assert.equal(mcp.status, 401);
    assert.equal(mcp.headers.get("www-authenticate"), null, "关态 401 不得带质询头");
    const agentToken = fx.agentTokens[APPID];
    assert.ok(agentToken !== undefined);
    await withMcpClient(fx.baseUrl, agentToken, async (c) => {
      const list = await c.listTools();
      assert.ok(list.tools.length > 0, "总开关只关 OAuth，不影响静态 agent token");
    });
    // settings 回显缺省 false
    assert.equal((await getSettings(fx)).oauth_enabled, false);

    // —— 开启：即时生效（无需重启），客户端配置照常落库 ——
    await configOAuth(fx, {
      appid: APPID,
      client_id: CLIENT_ID,
      redirect_prefix: PREFIX,
      client_secret: CLIENT_SECRET,
    });
    assert.equal((await getSettings(fx)).oauth_enabled, true);
    const meta = await fetch(`${fx.baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(meta.status, 200, "开态元数据应 200");
    const { verifier, challenge } = pkce();
    const location = await freshCode(fx, challenge);
    const code = location.searchParams.get("code") ?? "";
    const exchanged = await tokenReq(fx, {
      grant_type: "authorization_code",
      code,
      redirect_uri: `${PREFIX}?src=gemini`,
      code_verifier: verifier,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(exchanged.status, 200, "开态完整流应通");

    // —— 再关：端点即收（已签发令牌惰性留存，不再可兑换/可发现） ——
    await setOauthEnabled(fx, false);
    assert.equal(
      (await fetch(`${fx.baseUrl}/.well-known/oauth-protected-resource`)).status,
      404,
    );
    const replay = await tokenReq(fx, {
      grant_type: "refresh_token",
      refresh_token: TokenOutSchema.parse(await exchanged.json()).refresh_token,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(replay.status, 404, "关态 /token 应 404");
  });
});

test("GET /.well-known/oauth-protected-resource：RFC 9728 元数据（resource=/mcp）", async () => {
  await withHost(hostOpts(), async (fx) => {
    await setOauthEnabled(fx, true);
    const res = await fetch(`${fx.baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(res.status, 200);
    const body = ProtectedResourceSchema.parse(await res.json());
    assert.equal(body.resource, `${fx.baseUrl}/mcp`);
    assert.deepEqual(body.authorization_servers, [fx.baseUrl]);
    assert.deepEqual(body.bearer_methods_supported, ["header"]);
  });
});

test("GET /.well-known/oauth-authorization-server：RFC 8414 元数据（无 registration_endpoint、仅 S256）", async () => {
  await withHost(hostOpts(), async (fx) => {
    await setOauthEnabled(fx, true);
    const res = await fetch(
      `${fx.baseUrl}/.well-known/oauth-authorization-server`,
    );
    assert.equal(res.status, 200);
    // looseObject：保留额外键做「不声明 registration_endpoint」检查（fetch json 是 unknown 面，schema 即收口）
    const body = AuthServerSchema.parse(await res.json());
    assert.equal(body.issuer, fx.baseUrl);
    assert.equal(body.authorization_endpoint, `${fx.baseUrl}/authorize`);
    assert.equal(body.token_endpoint, `${fx.baseUrl}/token`);
    assert.deepEqual(body.response_types_supported, ["code"]);
    assert.deepEqual(body.grant_types_supported, [
      "authorization_code",
      "refresh_token",
    ]);
    assert.deepEqual(body.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(body.token_endpoint_auth_methods_supported, [
      "client_secret_post",
      "client_secret_basic",
    ]);
    // 零多余端点：不声明动态客户端注册（DCR）
    assert.equal(
      Object.hasOwn(body, "registration_endpoint"),
      false,
      "禁止声明 registration_endpoint",
    );
  });
});

test("GET /authorize：非法参数逐项拦截（400 JSON 错误且绝不 302）", async () => {
  await withHost(hostOpts(), async (fx) => {
    await configOAuth(fx, {
      appid: APPID,
      client_id: CLIENT_ID,
      redirect_prefix: PREFIX,
      client_secret: CLIENT_SECRET,
    });
    const ok = {
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: `${PREFIX}gemini`,
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
    };
    const noChallenge: Record<string, string> = { ...ok };
    delete noChallenge.code_challenge;
    const noRedirect: Record<string, string> = { ...ok };
    delete noRedirect.redirect_uri;
    const cases: Array<[string, Record<string, string>]> = [
      ["未知 client_id", { ...ok, client_id: "no-such-client" }],
      ["response_type 非 code", { ...ok, response_type: "token" }],
      ["缺 code_challenge", noChallenge],
      ["PKCE 方法非 S256", { ...ok, code_challenge_method: "plain" }],
      ["redirect_uri 出白名单前缀", { ...ok, redirect_uri: "https://evil.example/cb" }],
      ["同域不同路径（前缀必须含尾斜杠）", { ...ok, redirect_uri: "https://client.example/auth/callback2/x" }],
      ["仿冒后缀域（example.com.evil 绕过）", { ...ok, redirect_uri: "https://client.example.evil/cb" }],
      ["缺 redirect_uri", noRedirect],
    ];
    for (const [why, params] of cases) {
      const res = await authorize(fx, params);
      assert.equal(res.status, 400, why);
      assert.equal(res.headers.get("location"), null, `拦截时不得重定向：${why}`);
      const err = OAuthErrSchema.parse(await res.json());
      assert.ok(err.error.length > 0);
      assert.ok((err.error_description ?? "").length > 0, why);
    }
  });
});

test("PUT /ui/api/settings：OAuth 客户端配置唯一入口（回显打码 + 前缀形状校验 + 清除）", async () => {
  await withHost(hostOpts(), async (fx) => {
    // 未配置时回显 null + 总开关缺省关
    const before = await getSettings(fx);
    assert.equal(before.bots.find((b) => b.appid === APPID)?.oauth, null);
    assert.equal(before.oauth_enabled, false);
    // 非法前缀（缺尾斜杠）拒收且可操作
    const bad = await configOAuth(fx, {
      appid: APPID,
      client_id: CLIENT_ID,
      redirect_prefix: "https://client.example/auth/callback",
      client_secret: CLIENT_SECRET,
    });
    assert.equal(bad.status, 400);
    const badBody = OAuthErrSchema.parse(await bad.json());
    assert.match(badBody.error_description ?? badBody.error, /尾斜杠|http/);
    // 合法写入
    const put = await configOAuth(fx, {
      appid: APPID,
      client_id: CLIENT_ID,
      redirect_prefix: PREFIX,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(put.status, 200);
    const after = await getSettings(fx);
    const oauth = after.bots.find((b) => b.appid === APPID)?.oauth;
    assert.deepEqual(oauth, {
      client_id: CLIENT_ID,
      redirect_prefix: PREFIX,
      secret_set: true,
    });
    assert.equal(
      JSON.stringify(after).includes(CLIENT_SECRET),
      false,
      "client_secret 绝不回显原文（同 tts api_key 打码原则）",
    );
    // 清除（oauth_clear）
    const clear = await fetch(`${fx.baseUrl}/ui/api/settings`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ADMIN}`,
      },
      body: JSON.stringify({ oauth_clear: [{ appid: APPID }] }),
    });
    assert.equal(clear.status, 200);
    const cleared = await getSettings(fx);
    assert.equal(cleared.bots.find((b) => b.appid === APPID)?.oauth, null);
  });
});

test("GET /authorize 校验通过 → 302：code+state+iss 齐全，resource 可透传", async () => {
  await withHost(hostOpts(), async (fx) => {
    await configOAuth(fx, {
      appid: APPID,
      client_id: CLIENT_ID,
      redirect_prefix: PREFIX,
      client_secret: CLIENT_SECRET,
    });
    const { challenge } = pkce();
    const location = await freshCode(fx, challenge);
    // redirect_uri 自带 query（?src=gemini）时原样保留，code/state/iss 正确续接
    assert.equal(location.origin + location.pathname, PREFIX);
    assert.equal(location.searchParams.get("src"), "gemini");
    const code = location.searchParams.get("code");
    assert.ok(code !== null && code.length >= 32, "code 须为高熵随机串");
    assert.equal(location.searchParams.get("state"), "st-123");
    assert.equal(location.searchParams.get("iss"), fx.baseUrl);
    // RFC 8707 resource 参数：透传不报错（值任意，服务端不消费）
    const withResource = await authorize(fx, {
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: `${PREFIX}gemini`,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "https://backend.example/.well-known/oauth-protected-resource",
    });
    assert.equal(withResource.status, 302);
  });
});

test("完整流：authorize → PKCE S256 兑换 → OAuth access_token 调 /mcp；静态 agent_token 并行兼容", async () => {
  await withHost(hostOpts(), async (fx) => {
    await configOAuth(fx, {
      appid: APPID,
      client_id: CLIENT_ID,
      redirect_prefix: PREFIX,
      client_secret: CLIENT_SECRET,
    });
    const { verifier, challenge } = pkce();
    const location = await freshCode(fx, challenge, "flow");
    const code = location.searchParams.get("code") ?? "";
    // client_secret_post 形态兑换
    const res = await tokenReq(fx, {
      grant_type: "authorization_code",
      code,
      redirect_uri: `${PREFIX}?src=gemini`,
      code_verifier: verifier,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(res.status, 200);
    const out = TokenOutSchema.parse(await res.json());
    assert.equal(out.token_type, "Bearer");
    assert.ok(out.expires_in > 0);
    assert.ok(out.refresh_token.length >= 32);
    // OAuth access_token 直连 /mcp（MCP SDK 客户端全链路）
    const tools = await withMcpClient(fx.baseUrl, out.access_token, async (c) => {
      const list = await c.listTools();
      return list.tools.map((tl) => tl.name);
    });
    assert.ok(tools.includes("browse"), `OAuth token 应通过 /mcp：${tools[0]}`);
    // 静态 agent_token 并行兼容（既有客户端不受影响）
    const agentToken = fx.agentTokens[APPID];
    assert.ok(agentToken !== undefined);
    await withMcpClient(fx.baseUrl, agentToken, async (c) => {
      const list = await c.listTools();
      assert.ok(list.tools.length > 0);
    });
  });
});

test("授权码一次性：重放兑换 → invalid_grant", async () => {
  await withHost(hostOpts(), async (fx) => {
    await configOAuth(fx, {
      appid: APPID,
      client_id: CLIENT_ID,
      redirect_prefix: PREFIX,
      client_secret: CLIENT_SECRET,
    });
    const { verifier, challenge } = pkce();
    const code = (await freshCode(fx, challenge)).searchParams.get("code") ?? "";
    const form = {
      grant_type: "authorization_code",
      code,
      redirect_uri: `${PREFIX}?src=gemini`,
      code_verifier: verifier,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    };
    const first = await tokenReq(fx, form);
    assert.equal(first.status, 200);
    const replay = await tokenReq(fx, form);
    assert.equal(replay.status, 400);
    const err = OAuthErrSchema.parse(await replay.json());
    assert.equal(err.error, "invalid_grant");
  });
});

test("PKCE 错 verifier / 兑换时 redirect_uri 不一致 / 未知 grant_type → 拒绝", async () => {
  await withHost(hostOpts(), async (fx) => {
    await configOAuth(fx, {
      appid: APPID,
      client_id: CLIENT_ID,
      redirect_prefix: PREFIX,
      client_secret: CLIENT_SECRET,
    });
    const { verifier, challenge } = pkce();
    const code = (await freshCode(fx, challenge)).searchParams.get("code") ?? "";
    // 错 verifier
    const badPkce = await tokenReq(fx, {
      grant_type: "authorization_code",
      code,
      redirect_uri: `${PREFIX}?src=gemini`,
      code_verifier: randomBytes(32).toString("base64url"),
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(badPkce.status, 400);
    assert.equal(OAuthErrSchema.parse(await badPkce.json()).error, "invalid_grant");
    // 上面那次尝试已消费 code（读出即删），换新 code 验 redirect_uri 不一致
    const code2 = (await freshCode(fx, challenge)).searchParams.get("code") ?? "";
    const badRedirect = await tokenReq(fx, {
      grant_type: "authorization_code",
      code: code2,
      redirect_uri: `${PREFIX}other`,
      code_verifier: verifier,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(badRedirect.status, 400);
    assert.equal(OAuthErrSchema.parse(await badRedirect.json()).error, "invalid_grant");
    // 未知 grant_type
    const badGrant = await tokenReq(fx, {
      grant_type: "password",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(badGrant.status, 400);
    assert.equal(
      OAuthErrSchema.parse(await badGrant.json()).error,
      "unsupported_grant_type",
    );
  });
});

test("client 鉴权：client_secret_post / client_secret_basic 双形态；错 secret → 401", async () => {
  await withHost(hostOpts(), async (fx) => {
    await configOAuth(fx, {
      appid: APPID,
      client_id: CLIENT_ID,
      redirect_prefix: PREFIX,
      client_secret: CLIENT_SECRET,
    });
    // Basic 形态（base64(client_id:client_secret)）：表单不带 client 凭据
    const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");
    const { verifier: bVerifier, challenge: bChallenge } = pkce();
    const bCode = (await freshCode(fx, bChallenge)).searchParams.get("code") ?? "";
    const basicRes = await tokenReq(fx, {
      grant_type: "authorization_code",
      code: bCode,
      redirect_uri: `${PREFIX}?src=gemini`,
      code_verifier: bVerifier,
    }, { authorization: `Basic ${basic}` });
    assert.equal(basicRes.status, 200);
    // 错 secret（表单形态）→ 401 invalid_client
    const wrong = await tokenReq(fx, {
      grant_type: "authorization_code",
      code: "whatever",
      redirect_uri: `${PREFIX}?src=gemini`,
      code_verifier: "x".repeat(43),
      client_id: CLIENT_ID,
      client_secret: "wrong-secret",
    });
    assert.equal(wrong.status, 401);
    assert.equal(OAuthErrSchema.parse(await wrong.json()).error, "invalid_client");
    // 未知 client_id → 401
    const unknownClient = await tokenReq(fx, {
      grant_type: "authorization_code",
      code: "whatever",
      redirect_uri: `${PREFIX}?src=gemini`,
      code_verifier: "x".repeat(43),
      client_id: "no-such",
      client_secret: CLIENT_SECRET,
    });
    assert.equal(unknownClient.status, 401);
    // 无任何 client 凭据 → 401
    const none = await tokenReq(fx, { grant_type: "authorization_code" });
    assert.equal(none.status, 401);
  });
});

test("refresh_token 刷新：轮换出新对，旧 refresh 失效、旧 access 同废、新 access 可调 /mcp", async () => {
  await withHost(hostOpts(), async (fx) => {
    await configOAuth(fx, {
      appid: APPID,
      client_id: CLIENT_ID,
      redirect_prefix: PREFIX,
      client_secret: CLIENT_SECRET,
    });
    const { verifier, challenge } = pkce();
    const code = (await freshCode(fx, challenge)).searchParams.get("code") ?? "";
    const first = TokenOutSchema.parse(
      await (
        await tokenReq(fx, {
          grant_type: "authorization_code",
          code,
          redirect_uri: `${PREFIX}?src=gemini`,
          code_verifier: verifier,
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
        })
      ).json(),
    );
    // 刷新（form 形态）
    const refreshed = await tokenReq(fx, {
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(refreshed.status, 200);
    const second = TokenOutSchema.parse(await refreshed.json());
    assert.notEqual(second.access_token, first.access_token);
    assert.notEqual(second.refresh_token, first.refresh_token);
    // 旧 refresh 重放 → invalid_grant（轮换失效）
    const replay = await tokenReq(fx, {
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(replay.status, 400);
    // 旧 access 同废 → /mcp 401；新 access 可用
    const oldMcp = await fetch(`${fx.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${first.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", params: {}, id: 1 }),
    });
    assert.equal(oldMcp.status, 401);
    await withMcpClient(fx.baseUrl, second.access_token, async (c) => {
      const list = await c.listTools();
      assert.ok(list.tools.length > 0);
    });
  });
});

test("mcp_enabled=false 关闸：OAuth access_token 与静态 token 一并被拒（403）", async () => {
  await withHost(hostOpts(), async (fx) => {
    await configOAuth(fx, {
      appid: APPID,
      client_id: CLIENT_ID,
      redirect_prefix: PREFIX,
      client_secret: CLIENT_SECRET,
    });
    const { verifier, challenge } = pkce();
    const code = (await freshCode(fx, challenge)).searchParams.get("code") ?? "";
    const out = TokenOutSchema.parse(
      await (
        await tokenReq(fx, {
          grant_type: "authorization_code",
          code,
          redirect_uri: `${PREFIX}?src=gemini`,
          code_verifier: verifier,
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
        })
      ).json(),
    );
    // WebUI 关闸
    const toggle = await fetch(`${fx.baseUrl}/ui/api/settings`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ADMIN}`,
      },
      body: JSON.stringify({ mcp_enabled: [{ appid: APPID, enabled: false }] }),
    });
    assert.equal(toggle.status, 200);
    const blocked = await fetch(`${fx.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${out.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", params: {}, id: 1 }),
    });
    assert.equal(blocked.status, 403);
  });
});
