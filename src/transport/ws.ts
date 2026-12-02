// OneBot v11 正向 WebSocket 客户端封装（连接/echo 关联/动作调用/事件流）。
// 标准形态：客户端连正向 WS，动作 JSON {action, params, echo} 与事件 JSON
// {post_type, ...} 复用同一连接——应答按 echo 关联，事件无 echo。
// 鉴权：access_token 同时走 query（?access_token=…）与 Authorization: Bearer
// 头（不同实现只认其一，双带兼容面最大）。
//
// 传输机械不引入 NetKit 的 WS 面（SDK 零运行时依赖契约点名不 import ws）；
// 本包自带 ws 依赖（QQ 官方 SDK 同款先例），dist 构建时 ws external。
// 纯超时守卫定时器一律 unref（不独自撑住事件循环——AGENTS.md 踩坑 19）。

import { WebSocket } from "ws";
import type { RawData } from "ws";
import type { ConnectorLogger } from "@qsense/connector-sdk";
import { type ZodType } from "zod";
import {
  ObActionRespSchema,
  ObEventSchema,
  obIdStr,
  type ObActionResp,
  type ObEvent,
  type ObId,
  type ObParams,
  type ObRespData,
} from "../protocol/wire";
import { tt } from "../texts";

/** 动作失败（retcode != 0/1；word = 实现给的可读原因，标准未定死） */
export class OnebotActionError extends Error {
  constructor(
    readonly action: string,
    readonly retcode: number,
    readonly status: string,
    readonly word: string,
  ) {
    super(
      tt("ob_action_failed", {
        action,
        retcode,
        status,
        word: word === "" ? "(无)" : word,
      }),
    );
    this.name = "OnebotActionError";
  }
}

/** 动作被异步受理且无同步回执（retcode=1：send 类拿不到 message_id，不可记账） */
export class OnebotAsyncError extends Error {
  constructor(readonly action: string) {
    super(tt("ob_action_async", { action }));
    this.name = "OnebotAsyncError";
  }
}

/** 握手被拒（HTTP 401 = access_token 不符） */
export class OnebotAuthError extends Error {
  constructor(readonly detail: string) {
    super(tt("ob_token_invalid", { reason: detail }));
    this.name = "OnebotAuthError";
  }
}

export interface OnebotWs {
  /** 动作调用：应答 data 过 result schema；retcode!=0 抛 OnebotActionError */
  call<T>(
    action: string,
    params: ObParams,
    result: ZodType<T>,
    opts?: { timeoutMs?: number },
  ): Promise<T>;
  /** 事件订阅（post_type 帧；重复注册由实现方自律——本封装不覆盖） */
  onEvent(handler: (ev: ObEvent) => void): void;
  /** 主动关闭（pending 全部 reject；重复调用幂等） */
  close(): void;
  /** 连接是否仍开着 */
  readonly open: boolean;
  /** 连接关闭（close/异常断开）后 resolve——实例重连循环的挂起点 */
  readonly closed: Promise<void>;
}

export interface ConnectOnebotWsOpts {
  log: ConnectorLogger;
  /** 连接 + open 握手超时（缺省 30s） */
  connectTimeoutMs?: number;
  /** 动作缺省超时（缺省 30s） */
  callTimeoutMs?: number;
  /** 外部中止（stop() 即时生效——挂着的握手立即失败） */
  signal?: AbortSignal;
}

/** 动作缺省超时 */
export const OB_CALL_TIMEOUT_MS = 30_000;

interface PendingCall {
  action: string;
  resolve(data: ObRespData): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout;
}

function rawText(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return Buffer.concat(data.map((b) => Buffer.from(b))).toString("utf8");
}

/** 应答体形状守门：有 echo+retcode 视为动作应答，有 post_type 视为事件（结构层）。
 * JSON.parse 的 any 返回即 zod safeParse 的输入面（语言级例外——立即 schema 化）。 */
function classify(text: string): { resp?: ObActionResp; event?: ObEvent } {
  let obj: ReturnType<typeof JSON.parse>;
  try {
    obj = JSON.parse(text);
  } catch {
    return {};
  }
  const asResp = ObActionRespSchema.safeParse(obj);
  if (
    asResp.success &&
    asResp.data.echo !== undefined &&
    "retcode" in asResp.data
  ) {
    return { resp: asResp.data };
  }
  const asEvent = ObEventSchema.safeParse(obj);
  if (asEvent.success) return { event: asEvent.data };
  return {};
}

export async function connectOnebotWs(
  url: string,
  token: string,
  opts: ConnectOnebotWsOpts,
): Promise<OnebotWs> {
  const connectTimeoutMs = opts.connectTimeoutMs ?? OB_CALL_TIMEOUT_MS;
  const callTimeoutMs = opts.callTimeoutMs ?? OB_CALL_TIMEOUT_MS;
  const wsUrl = token
    ? `${url}${url.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(token)}`
    : url;

  return new Promise<OnebotWs>((resolveOpen, rejectOpen) => {
    const sock = new WebSocket(wsUrl, {
      headers:
        token !== ""
          ? { Authorization: `Bearer ${token}` }
          : undefined,
    });
    let settled = false;
    // 握手超时守卫（纯超时——unref）
    const openTimer = setTimeout(() => {
      onFail(new Error(tt("ob_verify_timeout", {})));
    }, connectTimeoutMs);
    openTimer.unref();
    // 外部中止（stop() 即时生效——挂着的握手立即失败，不等超时）
    const onAbort = (): void => onFail(new Error("aborted"));
    if (opts.signal !== undefined) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    function onFail(e: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(openTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      // ws 握手失败：error 事件 message 形如 "Unexpected server response: 401"
      const authed = /unexpected server response: 401/i.test(e.message);
      sock.close();
      if (e.message === "aborted") {
        rejectOpen(new Error("aborted"));
        return;
      }
      rejectOpen(
        authed
          ? new OnebotAuthError(e.message)
          : new Error(tt("ob_ws_unreachable", { url, reason: e.message })),
      );
    }

    sock.once("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(openTimer);
      resolveOpen(buildConn());
    });
    sock.once("error", (e: Error) => onFail(e));
    sock.once("close", () => onFail(new Error(tt("ob_ws_unreachable", { url, reason: "connection closed during handshake" }))));

    function buildConn(): OnebotWs {      const pending = new Map<string, PendingCall>();
      let seq = 0;
      let handler: ((ev: ObEvent) => void) | null = null;
      let manuallyClosed = false;
      let isOpen = true;
      let resolveClosed: (() => void) | null = null;
      const closed = new Promise<void>((res) => {
        resolveClosed = res;
      });

      function failPending(e: Error): void {
        for (const p of pending.values()) {
          clearTimeout(p.timer);
          p.reject(e);
        }
        pending.clear();
      }

      function teardown(): void {
        if (!isOpen) return;
        isOpen = false;
        failPending(new Error("connection closed"));
        resolveClosed?.();
      }

      sock.on("message", (data) => {
        const { resp, event } = classify(rawText(data));
        if (resp !== undefined) {
          const key = obIdStr(resp.echo as ObId | undefined);
          const p = pending.get(key);
          if (p === undefined) {
            opts.log.warn("onebot 应答无关联 echo（丢弃）", { echo: key });
            return;
          }
          pending.delete(key);
          clearTimeout(p.timer);
          if (resp.retcode === 0) p.resolve(resp["data"]);
          else if (resp.retcode === 1) p.reject(new OnebotAsyncError(p.action));
          else {
            p.reject(
              new OnebotActionError(
                p.action,
                resp.retcode,
                resp.status,
                resp.word ?? resp.message ?? resp.wording ?? "",
              ),
            );
          }
          return;
        }
        if (event !== undefined) handler?.(event);
      });
      sock.once("close", () => teardown());
      sock.once("error", (e: Error) => {
        if (!isOpen) return;
        opts.log.warn("onebot ws error（连接将关闭并重连）", {
          reason: e.message,
        });
        sock.close();
        teardown();
      });

      return {
        call<T>(
          action: string,
          params: ObParams,
          result: ZodType<T>,
          callOpts?: { timeoutMs?: number },
        ): Promise<T> {
          if (!isOpen || sock.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error(tt("ob_ws_unreachable", { url, reason: "not open" })));
          }
          const echo = `ob-${(seq += 1)}`;
          return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
              pending.delete(echo);
              reject(new Error(`OneBot 动作 ${action} 超时（${callOpts?.timeoutMs ?? callTimeoutMs}ms 无应答）。`));
            }, callOpts?.timeoutMs ?? callTimeoutMs);
            timer.unref();
            pending.set(echo, {
              action,
              resolve: (data) => {
                const parsed = result.safeParse(data);
                if (!parsed.success) {
                  const paths = parsed.error.issues
                    .slice(0, 5)
                    .map((iss) => `${iss.path.join(".") || "(root)"}: ${iss.message}`)
                    .join("; ");
                  reject(new Error(`OneBot 动作 ${action} 应答不符合 schema：${paths}`));
                  return;
                }
                resolve(parsed.data);
              },
              reject,
              timer,
            });
            sock.send(JSON.stringify({ action, params, echo }));
          });
        },
        onEvent(h) {
          handler = h;
        },
        close() {
          manuallyClosed = true;
          sock.close();
          teardown();
        },
        get open() {
          return isOpen && !manuallyClosed;
        },
        closed,
      };
    }
  });
}

/** 动作失败的通用兜底文案（sendError 未声明平台 → core 通用兜底前的实例层翻译） */
export function describeObFailure(e: Error): string {
  if (e instanceof OnebotActionError || e instanceof OnebotAsyncError || e instanceof OnebotAuthError) {
    return e.message;
  }
  return tt("ob_send_failed", { reason: e.message });
}
