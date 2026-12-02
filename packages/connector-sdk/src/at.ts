// 平台中立出站 AT 标记（QSense 词汇）——core sender 的翻译产物。
//
// `<@id>` 是入站消息里 AT 的统一表示（自然意图）；出站时 core 把名册命中的
// `<@id>` 翻译成本词表的中立标记，各连接器插件自行转译为平台线格式：
//   QQ   → 官方 `<qqbot-at-user id="…"/>` markdown 标签（官方词汇只在 QQ 包内）
//   OneBot → at 段 {"type":"at","data":{"qq":…}}
//   TG/WX → restoreNeutralAt 还原 `<@id>` 字面（平台无 AT 渲染语义）
// 谁家的词汇谁解析：core 不持有任何平台的线格式词表（解耦于 2026-12-02，
// 此前 core 直接产出 QQ 官方标签，OneBot 被迫反解析别家格式）。

/** 中立出站 AT 标记：成员（id=成员全量 id） */
export const QS_AT_USER = "qs-at";

/** 中立出站 AT 标记：全体成员（能否真 @全体由平台侧裁决，core 不自动翻译 `<@everyone>`） */
export const QS_AT_EVERYONE = "qs-at-everyone";

/** 成员标记捕获（全局；捕获组=成员全量 id）。QQ 转译/还原用 */
export const QS_AT_USER_TAG_RE = /<qs-at id="([^"]+)"\/>/g;

/** AT 标记整体捕获（全局；成员形态捕获组=全量 id，everyone 形态无捕获组）。切段解析用 */
export const QS_AT_TAG_RE = /<qs-at id="([^"]+)"\/>|<qs-at-everyone\/>/g;

/** 中立标记快速预检（直写检测 / 还原处理的前置短路） */
export const QS_AT_DETECT_RE = /<qs-at\b/;

/** 中立标记 → 还原入站形态（`<@id>` / `<@everyone>`）：无 AT 渲染的平台保底，零标记时零开销 */
export function restoreNeutralAt(text: string): string {
  if (!QS_AT_DETECT_RE.test(text)) return text;
  return text
    .replaceAll(`<${QS_AT_EVERYONE}/>`, "<@everyone>")
    .replaceAll(QS_AT_USER_TAG_RE, "<@$1>");
}
