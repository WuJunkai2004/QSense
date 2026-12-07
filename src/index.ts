// @qsense/connector-qq —— 桶导出。
// 默认导出 = 插件工厂：宿主 loadModule(包名) → 工厂(init{log}) → 声明面。
export {
  createQqConnector,
  type QqConnectorOpts,
  type QqConnectorPlugin,
} from "./plugin";
export { createQqConnector as default } from "./plugin";
export {
  createQqInstance,
  type QqInstanceDeps,
  type QqOverrides,
} from "./instance";
export {
  buildProactiveBody,
  buildReplyBody,
  buildSdkSendApi,
  createQqNet,
  fileTypeOf,
  sourceSizeOf,
  scopeToApi,
  appOfCreds,
  translateOutboundAt,
  type QQSendApi,
  type QqSendBody,
} from "./transport/net";
export {
  PER_GROUP_DAILY,
  PER_RELATION_QPM,
  beijingDate,
  createQuota,
  dailyCountOf,
  dailyTotalOf,
  type QuotaModule,
  type QuotaSnapshot,
  type QqSendLimits,
} from "./quota";
export { TokenService, type QqApp } from "./transport/token";
export { fetchGatewayUrl, QQ_API_BASE } from "./transport/url";
export {
  INTENT_GROUP_AND_C2C_EVENT,
  INTENT_MESSAGE_AUDIT,
  OUR_INTENTS,
} from "./protocol/intents";
export {
  createQrBindTask,
  decryptBindSecret,
  pollQrBind,
  QQ_BIND_HOST,
  type QrPollResult,
  type QrTask,
  QrBindError,
} from "./login/qrbind";
// —— QQ parser：plugin.normalize 入口 + 命名导出供迁移重演（v8 raw_json
//    重演）与测试直接引用 ——
export {
  normalizeQqEnvelope,
  normalizeQqMessage,
  parseTimestamp,
  type QqEvent,
} from "./inbound/normalize";
export { type QqEventData } from "./protocol/wire";
export { decomposeElements } from "./inbound/expand";
// —— 发送错误语义面：宿主/测试按需引用 ——
export {
  extractBizCode,
  isAuditPendingCode,
  isMarkdownPermissionError,
  isUploadDailyLimitError,
  qqSendError,
} from "./errors";
