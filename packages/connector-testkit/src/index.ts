// @qsense/connector-testkit —— 连接器测试核心。
//
// 只承载「插件自身 + SDK」级别的测试支持：内存宿主、通用消息 fixture、契约断言。
// 不承载 DB / Repo / Sender / fastify 等宿主台架（那些留在主仓 test/helpers/），
// 也不含平台线格式 fixture（归各连接器包自己的 test/）。
//
// 纪律：生产源码零 import；连接器 dist 产物零本包内容（它是纯 devDependency）。
export { createTestHost, type TestHostHandle, type TestHostOptions } from "./host";
export { messageFixture, type MessageFixtureOverrides } from "./fixtures";
export {
  assertInboundEffect,
  assertNormalizedInbound,
  assertNormalizedMessage,
} from "@qsense/connector-sdk";