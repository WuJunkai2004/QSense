// @qsense/connector-onebot —— OneBot v11 连接器插件（通用标准接口，平台无关）。
// 默认导出 = 工厂（宿主 loadModule 注入 {log}）；命名导出供宿主/测试按需引用。
// 正向 WebSocket（动作 + 事件同连接、echo 关联）；测试走声明面 plugin.normalize()
// 与本地 ws server 假件。

import type { ConnectorPluginFactory } from "@qsense/connector-sdk";
import { createOnebotConnector } from "./plugin";
import { OnebotActionError, OnebotAsyncError, OnebotAuthError } from "./transport/ws";

export type { OnebotConnectorOpts } from "./plugin";
export { createOnebotConnector, OnebotActionError, OnebotAsyncError, OnebotAuthError };
export type {
  OnebotInboundPayload,
  ObEvent,
  ObSegment,
  ObSender,
  ObActionResp,
  ObLoginInfo,
  ObOutSegment,
  ObParams,
} from "./protocol/wire";
// wire schema（契约面：平台线格式权威形状，包内 instance/plugin 消费）
export {
  ObEventSchema,
  ObSegmentSchema,
  ObActionReqSchema,
  ObActionRespSchema,
  ObLoginInfoSchema,
  ObMessageIdResultSchema,
  ObUnitResultSchema,
  parseCqMessage,
  obIdParam,
  obIdStr,
} from "./protocol/wire";
// —— parser：信封级入口供测试/宿主按需引用 ——
export { normalizeOnebotInbound } from "./inbound/parser";
// —— 出站组装（content AT 标签 → 段）供测试引用 ——
export { buildOutSegments, mediaSegment } from "./transport/outbound";

const factory: ConnectorPluginFactory = (init) =>
  createOnebotConnector({ log: init?.log });

export default factory;
