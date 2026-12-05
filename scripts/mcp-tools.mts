// /mcp 工具面探针：打印模型实际看到的文本（工具描述 + 入参描述）与总字符数。
// 用途：复核模型可见文案纪律（AGENTS.md 硬约束 #7——英文、只陈述事实、首行自足 + 正文详述）。
// 与 mcp-call.mts 配套（那个直调单工具看结果，这个看 tools/list 契约面）。
// 注意：OpenCode Code Mode 内联目录只显示「签名 + 描述首行」（上限 2000 字符）——首行必须让模型
// 仅凭它就能选对工具并做出正确调用；其后的正文行只有模型主动 search 才看得到。
// 用法：MCP_TOKEN=<agent_token> npx tsx scripts/mcp-tools.mts [--tools send,get_new]
//   admin token 过不了 /mcp；--tools 为逗号分隔的名字过滤（缺省全量）。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

/** 只取探针需要的字段（MCP SDK 的 inputSchema.properties 是弱类型，经 zod 收口） */
const ToolSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z
    .object({
      properties: z
        .record(
          z.string(),
          z.object({ description: z.string().optional() }),
        )
        .optional(),
    })
    .optional(),
});
const ToolsSchema = z.array(ToolSchema);

const token = process.env.MCP_TOKEN;
if (token === undefined) {
  console.error("需要 MCP_TOKEN 环境变量（某 bot 的 agent_token）");
  process.exit(2);
}
const toolsFlag = process.argv.indexOf("--tools");
const only =
  toolsFlag >= 0 ? process.argv[toolsFlag + 1]?.split(",") : undefined;

const transport = new StreamableHTTPClientTransport(
  new URL("http://127.0.0.1:8787/mcp"),
  { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
);
const client = new Client({ name: "qsense-tools-probe", version: "0.0.0" });
await client.connect(transport);
const tools = ToolsSchema.parse((await client.listTools()).tools);
await client.close();

let chars = 0;
for (const t of tools) {
  if (only !== undefined && !only.includes(t.name)) continue;
  const desc = t.description ?? "";
  const first = desc.split("\n", 1)[0] ?? "";
  const lines = [
    `## ${t.name} (first line ${first.length} chars — the only part Code Mode shows inline; ${desc.split("\n").length - 1} body line(s))`,
    desc === "" ? "(no description)" : desc,
  ];
  for (const [key, prop] of Object.entries(t.inputSchema?.properties ?? {})) {
    lines.push(`- ${key}: ${prop.description ?? "(no description)"}`);
  }
  const text = lines.join("\n");
  chars += text.length;
  console.log(`${text}\n`);
}
console.log(`tools=${tools.length} chars=${chars}`);
