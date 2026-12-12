// OneBot v11 连接器实例（每 bot 一个）：正向 WS 连接生命周期 + 状态上报 +
// 原始事件上行（host.ingest）+ 发送原语（net.*）。
//
// 连接循环（与 QQ WS Gateway / Telegram 长轮询的本质差异）：
// - 连接即会话：断线重连后无 RESUME/游标补发语义——断线期间的事件由 OneBot
//   实现自行决定是否补推（多数实现不补）；至少一次语义由 core 按 msg_id 幂等
//   入库兜底，本包不做本地补拉（标准无此接口）。
// - 连接核对：每次（重）连后先 get_login_info，与注册的 appid 核对——不符即
//   fatal 断开（服务端换了号继续跑会串数据）。与截图参考语义一致：连上后先
//   核对登录的是不是机器人号，不是就断开。
// - 活性判定：应用层心跳（meta_event heartbeat / 任何事件刷新 lastActivity）+
//   看门狗（阈值 = heartbeat interval × 3，下限 60s）超时强制 close 触发重连。
// - fatal 分档：401（token 错）/ 号不一致 → fatal 不再重试；其余（连不上、
//   核对超时、运行中断开）→ disconnected + 指数退避重连。
//
// 无被动窗口/无额度（caps 同 Telegram 形态）：发送只有 proactive 通道；标准
// 无官方速率约束，本包不加节流（README 记录风险声明）。

import type {
  ConnectorInstance,
  ConnectorNet,
  PluginContext,
  ProactiveWire,
  RecallWire,
  RecordWire,
  ReplyWire,
  UploadMediaWire,
} from "@qsense/connector-sdk";
import { ForwardSegDataSchema, ObForwardResultSchema, ObLoginInfoSchema, ObMessageIdResultSchema, ObStrangerInfoResultSchema, ObUnitResultSchema, obIdParam, obIdStr, type ObEvent, type ObForwardResult, type ObOutSegment, type ObParams } from "./protocol/wire";
import { buildOutSegments, mediaSegment, type ObMaterial } from "./transport/outbound";
import { connectOnebotWs, describeObFailure, OnebotAuthError, type OnebotWs } from "./transport/ws";
import { tt } from "./texts";

export interface OnebotInstanceDeps {
  ctx: PluginContext;
  botId: string;
  /** 正向 WS 地址（ws:// 或 wss://；不含 access_token） */
  wsUrl: string;
  /** access_token（可空串 = 对方未启用） */
  token: string;
  /** 注册的机器人号（appid；连接核对基准） */
  selfId: string;
}

/** 上传素材句柄 TTL：core uploadMedia → 立即 send，15 分钟富余（单次使用） */
const MEDIA_HANDLE_TTL_MS = 15 * 60_000;
/** 看门狗巡检间隔 */
const WATCHDOG_TICK_MS = 15_000;
/** 心跳阈值下限（interval 未知/过小时的保守底） */
const HEARTBEAT_MIN_MS = 60_000;
/** 心跳缺省假设（标准建议值量级；首个 heartbeat 事件后校准） */
const HEARTBEAT_DEFAULT_MS = 90_000;

export function createOnebotInstance(deps: OnebotInstanceDeps): ConnectorInstance {
  const { ctx, botId, wsUrl, token, selfId } = deps;
  const kit = ctx.net;
  const log = ctx.log.child("ws").child(botId);
  let controller: AbortController | null = null;
  let loop: Promise<void> | null = null;
  let active: OnebotWs | null = null;

  // —— 上传素材区（handle → 已物化字节；core uploadMedia 后立即 send） ——
  interface MaterialEntry extends ObMaterial {
    createdAt: number;
  }
  const materials = new Map<string, MaterialEntry>();
  let handleSeq = 0;

  function sweepMaterials(): void {
    const now = kit.now();
    for (const [key, v] of materials) {
      if (now - v.createdAt > MEDIA_HANDLE_TTL_MS) materials.delete(key);
    }
  }

  /** 事件上行（core ingest 表驱动按 platform 路由回 plugin.normalize 解读） */
  function ingestEvent(ev: ObEvent): void {
    ctx.ingest({
      botId,
      payload: { platform: "onebot", event: ev },
      receivedAt: kit.now(),
    });
  }

  /** 名册映射（openid → 群名片/昵称）：群消息流式积累（无枚举 API，消息流自建——与 core members 同纪律）。
   *  私聊事件 sender 缺昵称（OneBot C2C 事件普遍不带）时注入：映射优先，miss 走 get_stranger_info 兜底。 */
  const rosterNames = new Map<string, string>();
  /** 私聊富化串行队列：RPC 期间后续事件排队，保 ingest 顺序 */
  let enrichChain: Promise<void> = Promise.resolve();

  /** sender 名字三态：card 优先（空串实现常见）、nickname 次之、都无=缺名 */
  function senderName(ev: ObEvent): string | undefined {
    const card = ev.sender?.card;
    if (card !== undefined && card !== "") return card;
    const nick = ev.sender?.nickname;
    if (nick !== undefined && nick !== "") return nick;
    return undefined;
  }

  function senderId(ev: ObEvent): string {
    return obIdStr(ev.sender?.user_id ?? ev.user_id);
  }

  function withSenderNickname(ev: ObEvent, name: string): ObEvent {
    return { ...ev, sender: { ...(ev.sender ?? {}), nickname: name } };
  }

  /** 群消息流式积累名册映射（card ?? nickname 有值才记） */
  function rememberRosterName(ev: ObEvent): void {
    if (ev.post_type !== "message" || ev.message_type !== "group") return;
    const name = senderName(ev);
    const id = senderId(ev);
    if (name !== undefined && id !== "") rosterNames.set(id, name);
  }

  /** 合并转发富化：把消息里 forward 段的 id 拿去 get_forward_msg 拉回节点，回填段 data.resolved，
   *  交给 parser 摊成 records。失败静默降级（保持 [合并转发] 占位）——只在含 forward 段时调用。 */
  async function enrichForwards(ev: ObEvent, conn: OnebotWs): Promise<void> {
    const segs = Array.isArray(ev.message) ? ev.message : null;
    if (segs === null) return;
    for (const seg of segs) {
      if (seg.type !== "forward") continue;
      const fwd = ForwardSegDataSchema.safeParse(seg.data);
      if (!fwd.success) continue;
      const rawId = fwd.data.id ?? fwd.data.message_id;
      if (rawId === undefined) continue;
      const id = obIdParam(rawId);
      try {
        let res: ObForwardResult;
        try {
          res = await conn.call("get_forward_msg", { id }, ObForwardResultSchema, { timeoutMs: 8000 });
        } catch {
          // 部分实现参数键用 message_id（NapCat 等）
          res = await conn.call("get_forward_msg", { message_id: id }, ObForwardResultSchema, { timeoutMs: 8000 });
        }
        const nodes = res.messages ?? res.message ?? res.nodes ?? [];
        if (nodes.length > 0) seg.data["resolved"] = nodes;
      } catch (e) {
        log.warn("合并转发拉取失败（降级占位）", {
          reason: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  /** 消息 ingest 统一入口：ingest 前富化（私聊昵称 + 合并转发拉回），全部就绪才上行；
   *  无需富化的消息同步零延迟。任务逐项失败降级（无名字/占位行），不丢消息。
   *  注：富化使该条 ingest 晚于后续无需富化的消息（rowid 序 ≠ ts 序的瞬时漂移，水位按 rowid
   *  只增不减、不丢行；既有私聊昵称链已接受同款语义）。 */
  function ingestMessage(ev: ObEvent, conn: OnebotWs): void {
    const tasks: Promise<void>[] = [];
    if (ev.post_type === "message") {
      if (ev.message_type === "private") {
        const id = senderId(ev);
        if (senderName(ev) === undefined && id !== "") {
          const mapped = rosterNames.get(id);
          if (mapped !== undefined) {
            ev = withSenderNickname(ev, mapped);
          } else {
            // 串行队列：多条私聊 RPC 排队，保私聊间 ingest 顺序（enrichChain 既有纪律）
            tasks.push(
              (enrichChain = enrichChain
                .then(async () => {
                  const res = await conn.call(
                    "get_stranger_info",
                    { user_id: obIdParam(id) },
                    ObStrangerInfoResultSchema,
                  );
                  rosterNames.set(id, res.nickname);
                  ev = withSenderNickname(ev, res.nickname);
                })
                .catch(() => undefined)),
            );
          }
        }
      }
      // 合并转发：拉回节点再入库（含 forward 段才走异步；其余消息同步零改动）
      if (Array.isArray(ev.message) && ev.message.some((s) => s.type === "forward")) {
        tasks.push(enrichForwards(ev, conn));
      }
    }
    if (tasks.length === 0) {
      ingestEvent(ev);
      return;
    }
    void Promise.all(tasks)
      .catch(() => undefined) // 双保险：enrichForwards/链内已逐项降级，此处防未处理拒绝
      .finally(() => ingestEvent(ev));
  }

  /** 发送公共尾段：buildOutSegments → send_group_msg / send_private_msg */
  async function sendWire(
    wire: Pick<ProactiveWire, "target" | "scope" | "content" | "quoteMsgId" | "media">,
  ): Promise<{ providerMsgId: string }> {
    const conn = active;
    if (conn === null || !conn.open) {
      throw new Error(tt("ob_ws_unreachable", { url: wsUrl, reason: "连接未就绪（断线重连中）" }));
    }
    let mediaSeg: ObOutSegment | undefined;
    if (wire.media !== undefined) {
      const mat = materials.get(wire.media.handle);
      if (mat === undefined) throw new Error(tt("ob_handle_missing"));
      materials.delete(wire.media.handle); // 单次使用（与 request_upload 票据同纪律）
      mediaSeg = mediaSegment(wire.media, mat);
    }
    const segments = buildOutSegments(
      wire.content,
      mediaSeg === undefined ? undefined : { segment: mediaSeg },
      wire.quoteMsgId,
    );
    const action = wire.scope === "group" ? "send_group_msg" : "send_private_msg";
    const params: ObParams =
      wire.scope === "group"
        ? { group_id: obIdParam(wire.target), message: segments }
        : { user_id: obIdParam(wire.target), message: segments };
    const res = await conn.call(action, params, ObMessageIdResultSchema);
    return { providerMsgId: obIdStr(res.message_id) };
  }

  const net: ConnectorNet = {
    // passiveWindow=false 平台的唯一发送通道
    async proactive(wire: ProactiveWire) {
      try {
        return await sendWire(wire);
      } catch (e) {
        throw new Error(describeObFailure(e instanceof Error ? e : new Error(String(e))));
      }
    },
    // 契约兼容别名（passiveWindow=false 平台 core 不会路由到此）：
    // OneBot 无被动窗口，"被动回复"即普通发送（msgId 忽略）。
    async reply(wire: ReplyWire) {
      try {
        return await sendWire({
          target: wire.target,
          scope: wire.scope,
          content: wire.content,
          quoteMsgId: wire.quoteMsgId,
          media: wire.media,
        });
      } catch (e) {
        throw new Error(describeObFailure(e instanceof Error ? e : new Error(String(e))));
      }
    },
    async recall(wire: RecallWire) {
      const conn = active;
      if (conn === null || !conn.open) {
        throw new Error(tt("ob_ws_unreachable", { url: wsUrl, reason: "连接未就绪（断线重连中）" }));
      }
      try {
        await conn.call("delete_msg", { message_id: obIdParam(wire.providerMsgId) }, ObUnitResultSchema);
      } catch (e) {
        throw new Error(tt("ob_recall_failed", { reason: describeObFailure(e instanceof Error ? e : new Error(String(e))) }));
      }
    },
    // 聊天记录（合并转发）：core 已把节点归一为 custom（quote 已展开、图片已转
    // 物化句柄）——这里只组装 NapCat 风格 forward 节点（user_id/nickname/content
    // 段数组，图片段 base64://）并发 send_group/private_forward_msg 动作。
    async sendRecord(wire: RecordWire) {
      const conn = active;
      if (conn === null || !conn.open) {
        throw new Error(tt("ob_ws_unreachable", { url: wsUrl, reason: "连接未就绪（断线重连中）" }));
      }
      const messages = wire.nodes.map((n): ObOutSegment => {
        const content: ObOutSegment[] = [];
        if (n.text !== "") content.push({ type: "text", data: { text: n.text } });
        if (n.imageHandle !== undefined) {
          const mat = materials.get(n.imageHandle);
          if (mat === undefined) throw new Error(tt("ob_handle_missing"));
          materials.delete(n.imageHandle); // 单次使用（与 send_media 同纪律）
          content.push({ type: "image", data: { file: `base64://${mat.buffer.toString("base64")}` } });
        }
        return {
          type: "node",
          data: {
            user_id: obIdParam(n.authorId),
            nickname: n.authorName,
            content,
          },
        };
      });
      const action =
        wire.scope === "group" ? "send_group_forward_msg" : "send_private_forward_msg";
      const params: ObParams =
        wire.scope === "group"
          ? { group_id: obIdParam(wire.target), messages }
          : { user_id: obIdParam(wire.target), messages };
      try {
        const res = await conn.call(action, params, ObMessageIdResultSchema);
        return { providerMsgId: obIdStr(res.message_id) };
      } catch (e) {
        throw new Error(tt("ob_record_failed", { reason: describeObFailure(e instanceof Error ? e : new Error(String(e))) }));
      }
    },
    async uploadMedia(wire: UploadMediaWire) {
      sweepMaterials();
      const m = await kit.materialize(wire.source);
      const handle = `obm-${kit.now()}-${(handleSeq += 1)}`;
      materials.set(handle, {
        buffer: m.buf,
        fileName: wire.fileName ?? m.name ?? "",
        createdAt: kit.now(),
      });
      return { handle };
    },
  };

  /** 连接主循环：connect → get_login_info 核对 → 事件挂接 → 挂起等断开 → 退避重连 */
  async function runLoop(signal: AbortSignal): Promise<void> {
    const bo = kit.backoff({ retryMs: 1000, backoffMs: 2, maxDelayMs: 30_000 });
    while (!signal.aborted) {
      // 1. 连接（401 = token 错，fatal 不重试）
      let conn: OnebotWs;
      try {
        conn = await connectOnebotWs(wsUrl, token, { log, signal });
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        if (signal.aborted) return;
        if (err instanceof OnebotAuthError) {
          log.error(err.message);
          ctx.reportStatus({ state: "fatal", detail: "WebSocket 令牌被拒（握手 401）" });
          return;
        }
        ctx.reportStatus({ state: "disconnected" });
        log.warn("连接失败（退避重试）", { reason: err.message });
        await kit.sleep(bo.fail(), signal).catch(() => undefined); // abort 静默退出（主循环条件检测）
        continue;
      }
      active = conn;
      // 2. 连接核对：登录号必须等于注册机器人号（不符即断开——防串数据）
      try {
        const me = await conn.call("get_login_info", {}, ObLoginInfoSchema);
        const actual = obIdStr(me.user_id);
        if (actual !== selfId) {
          conn.close();
          log.error(tt("ob_appid_mismatch", { actual, expected: selfId }));
          ctx.reportStatus({ state: "fatal", detail: `服务端登录号 ${actual} 与注册机器人号 ${selfId} 不符` });
          return;
        }
      } catch (e) {
        conn.close();
        if (signal.aborted) return;
        ctx.reportStatus({ state: "disconnected" });
        log.warn("get_login_info 核对失败（退避重试）", {
          reason: e instanceof Error ? e.message : String(e),
        });
        await kit.sleep(bo.fail(), signal).catch(() => undefined); // abort 静默退出（主循环条件检测）
        continue;
      }
      // 3. 事件挂接 + 活性看门狗
      let lastActivity = kit.now();
      let heartbeatMs = HEARTBEAT_DEFAULT_MS;
      conn.onEvent((ev) => {
        lastActivity = kit.now();
        if (ev.post_type === "meta_event") {
          // 心跳/lifecycle 只作活性证据，不入 ingest；interval（秒）校准看门狗阈值
          if (ev.meta_event_type === "heartbeat" && ev.interval !== undefined && Number.isFinite(ev.interval) && ev.interval > 0) {
            heartbeatMs = Math.max(ev.interval * 3000, HEARTBEAT_MIN_MS);
          }
          return;
        }
        rememberRosterName(ev);
        ingestMessage(ev, conn);
      });
      const watchdog = setInterval(() => {
        if (kit.now() - lastActivity > heartbeatMs) {
          log.warn("心跳超时（强制重连）", { thresholdMs: heartbeatMs });
          conn.close(); // closed resolve → 主循环退避重连
        }
      }, WATCHDOG_TICK_MS);
      watchdog.unref();
      bo.reset();
      ctx.reportStatus({ state: "ready" });
      log.info("onebot 连接就绪");
      // 4. 挂起直到断开
      await conn.closed;
      clearInterval(watchdog);
      active = null;
      if (signal.aborted) return;
      ctx.reportStatus({ state: "disconnected" });
      log.warn("连接断开（退避重连）");
      await kit.sleep(bo.fail(), signal).catch(() => undefined); // abort 静默退出（主循环条件检测）
    }
  }

  const instance: ConnectorInstance = {
    net,
    start(): Promise<void> {
      if (loop !== null) return loop;
      const c = new AbortController();
      controller = c;
      loop = runLoop(c.signal).finally(() => {
        loop = null;
        controller = null;
        active?.close();
        active = null;
      });
      return loop;
    },
    stop(): void {
      controller?.abort();
      controller = null;
      active?.close();
      active = null;
    },
  };
  return instance;
}
