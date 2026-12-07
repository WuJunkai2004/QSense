// 模型可见面纪律断言（AGENTS.md 硬约束 #7；mcp.test.ts M3-10 与 onebot.test.ts O-3 共用）：
//   1. 两层结构：首行是 OpenCode Code Mode 内联目录唯一显示的描述部分（其 codemode/catalog.ts 的
//      unpinnedSuffix 取 description.split("\n", 1)[0]，上限 2000 字符，截断无声）；它与签名（参数文档）
//      一起必须让模型能选对工具并做出正确调用——故给一个远低于硬上限的预算；其后各行为正文（按需可见）
//   2. 禁中途折行：任何一行不得为空、不得有首尾空白（AI 按整行 grep，折行会让跨行短语永远搜不到）
//   3. 入参均有描述且为单行（Code Mode 把入参描述渲染成签名里的 JSDoc）
//   4. 英文：剥离连接器渲染进 content 的占位符（![附件n]、[聊天记录·N条]、![图片]、![语音]、[文件]）之后
//      不得含汉字——占位符是数据不是文案，描述须原样引用
import assert from "node:assert/strict";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** Code Mode 目录对描述首行的硬上限（超出截断加 ...） */
const FIRST_LINE_HARD_MAX = 2_000;
/** 首行预算：首行常驻上下文，且要逼出「首行自足、正文详述」的分层（硬约束 #7） */
const FIRST_LINE_BUDGET = 600;

/** listTools 的 properties 段（MCP SDK 类型是弱 object；此处只取描述字段做纪律断言） */
const ToolPropsSchema = z.record(
  z.string(),
  z.object({ description: z.string().optional() }),
);

/** 允许出现在英文描述里的汉字：连接器渲染进 content 的占位符 */
const CONTENT_PLACEHOLDERS = /!\[附件n\]|\[聊天记录·N条\]|!\[图片\]|!\[语音\]|\[文件\]/g;

function assertEnglish(text: string, where: string): void {
  assert.equal(
    /\p{Script=Han}/u.test(text.replace(CONTENT_PLACEHOLDERS, "")),
    false,
    `${where} 应为英文（仅 content 占位符可含汉字）`,
  );
}

/** 单个工具的描述与入参描述过纪律断言（失败信息点名工具与字段） */
export function assertToolTextDiscipline(tool: Tool): void {
  const desc = tool.description ?? "";
  assert.ok(desc !== "", `${tool.name} 描述非空`);
  const [first = "", ...rest] = desc.split("\n");
  assert.ok(first === first.trim(), `${tool.name} 描述首行无首尾空白`);
  assert.ok(
    first.length <= FIRST_LINE_HARD_MAX,
    `${tool.name} 描述首行 ${first.length} 字符，超过 Code Mode 目录上限 ${FIRST_LINE_HARD_MAX}（会被截断）`,
  );
  assert.ok(
    first.length <= FIRST_LINE_BUDGET,
    `${tool.name} 描述首行 ${first.length} 字符，超出预算 ${FIRST_LINE_BUDGET}：把解读结果所需的信息（返回字段、规则）移到正文各行`,
  );
  for (const line of rest) {
    assert.ok(
      line === line.trim() && line !== "",
      `${tool.name} 描述正文行不得折行/缩进/留空：${JSON.stringify(line)}`,
    );
  }
  assertEnglish(desc, `${tool.name} 描述`);
  const props = ToolPropsSchema.parse(tool.inputSchema.properties ?? {});
  for (const [key, prop] of Object.entries(props)) {
    const text = prop.description ?? "";
    assert.ok(text.trim() !== "", `${tool.name}.${key} 入参描述非空`);
    assert.ok(
      text === text.trim() && !text.includes("\n"),
      `${tool.name}.${key} 入参描述应为单行且无首尾空白`,
    );
    assertEnglish(text, `${tool.name}.${key} 入参描述`);
  }
}
