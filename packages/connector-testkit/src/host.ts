// 内存宿主台架：StatePort 为 Map 备份（值 = JSON 文本，与生产契约一致），
// ingest / statuses 顺序记录。state 暴露原始 Map，供测试同步断言（无需 await）。

import {
  createNetKit,
  noopLogger,
  type ConnectorLogger,
  type ConnectorStatus,
  type NetKit,
  type PluginContext,
  type RawInbound,
} from "@qsense/connector-sdk";

export interface TestHostHandle {
  host: PluginContext;
  /** 经 ingest 上行的原始载荷（顺序记录） */
  ingested: RawInbound[];
  /** 生命周期状态上报（顺序记录） */
  statuses: ConnectorStatus[];
  /** StatePort 底层 Map（值 = JSON 文本）——测试可同步读取 */
  state: Map<string, string>;
}

export interface TestHostOptions {
  log?: ConnectorLogger;
  /** 缺省真 NetKit；连接器测试注入 FakeNetKit 驱动假端点 */
  net?: NetKit;
  onIngest?: (e: RawInbound) => void;
}

export function createTestHost(opts: TestHostOptions = {}): TestHostHandle {
  const state = new Map<string, string>();
  const ingested: RawInbound[] = [];
  const statuses: ConnectorStatus[] = [];
  const host: PluginContext = {
    log: opts.log ?? noopLogger(),
    state: {
      async get(key: string) {
        return state.get(key) ?? null;
      },
      async set(key: string, value: string) {
        state.set(key, value);
      },
      async delete(key: string) {
        state.delete(key);
      },
    },
    ingest: (e) => {
      ingested.push(e);
      opts.onIngest?.(e);
    },
    reportStatus: (s) => statuses.push(s),
    sendRecord: async () => {
      throw new Error("测试宿主不提供 sendRecord 编排（按需在 host 上覆写）。");
    },
    net: opts.net ?? createNetKit(),
  };
  return { host, ingested, statuses, state };
}