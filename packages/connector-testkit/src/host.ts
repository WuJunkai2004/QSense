// 内存宿主台架：包装 SDK createMemoryHost，给连接器测试一个稳定的默认 botId。
// 记录 ingest / statuses / state（StatePort 值 = JSON 文本，与生产契约一致）。

import {
  createMemoryHost,
  type ConnectorLogger,
  type MemoryHostHandle,
  type NetKit,
  type RawInbound,
} from "@qsense/connector-sdk";

export type TestHostHandle = MemoryHostHandle;

export interface TestHostOptions {
  log?: ConnectorLogger;
  /** 缺省 "bot-test" */
  botId?: string;
  /** 缺省真 NetKit；连接器测试注入 FakeNetKit 驱动假端点 */
  net?: NetKit;
  onIngest?: (e: RawInbound) => void;
}

export function createTestHost(opts: TestHostOptions = {}): TestHostHandle {
  return createMemoryHost({ botId: "bot-test", ...opts });
}