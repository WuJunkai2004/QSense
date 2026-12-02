// connector-onebot 包内文案自包含（分仓纪律：不 import 宿主 i18n/任何 src/）。
// 与 connector-telegram/src/texts.ts 同模式：zh 为键权威，en 缺 key 由类型报错兜底。

const zh = {
  ob_bad_ws_url:
    "ws_url 形制不对：应为 OneBot 实现的正向 WebSocket 地址（ws:// 或 wss:// 开头，如 ws://127.0.0.1:3001）。",
  ob_bad_appid:
    "appid 应为机器人 QQ 号（5-12 位数字，即 OneBot 的 self_id / get_login_info 的 user_id）。",
  ob_credential_missing:
    "凭证不完整：{keys}。OneBot 平台必填 appid（机器人 QQ 号）与 ws_url（正向 WS 地址）。",
  ob_ws_unreachable:
    "无法连接 OneBot 正向 WebSocket（{url}）：{reason}。请确认 OneBot 实现已在运行、正向 WS 端口/地址正确、防火墙放行。",
  ob_token_invalid:
    "WebSocket 令牌被拒（握手 401）：{reason}。access_token 与 OneBot 实现配置不一致——核对后更正 ws_token，或确认对方未启用 access_token（留空即可）。",
  ob_verify_timeout:
    "连接 OneBot WebSocket 后 30 秒内未完成核对（get_login_info 无应答）。请确认对方实现工作正常且未启用心跳前的握手门槛。",
  ob_appid_mismatch:
    "机器人号不一致：服务端登录的是 {actual}，与所传 appid {expected} 不符。appid 应为该 OneBot 实例登录的机器人 QQ 号。",
  ob_action_failed:
    "OneBot 动作 {action} 失败（retcode={retcode}，status={status}）：{word}。",
  ob_action_async:
    "OneBot 动作 {action} 被异步受理（retcode=1）且未同步回执 message_id。请确认对方实现同步处理该动作，或更换实现后重试。",
  ob_send_failed: "发送失败（OneBot v11）：{reason}。",
  ob_recall_failed:
    "撤回失败（OneBot v11 delete_msg）：{reason}。bot 仅能撤回自己发的消息，或为群管理员时撤回群成员消息（48h 内）。",
  ob_empty_message: "消息内容为空（文本与媒体均缺失）。",
  ob_handle_missing:
    "媒体句柄不存在或已过期（handle 由 uploadMedia 签发、单次使用、TTL 15 分钟）。",
  ob_record_failed:
    "聊天记录发送失败（send_group/private_forward_msg）：{reason}。对方实现若不支持 forward 动作，会在此报错。",
} as const;

type Translation = Record<keyof typeof zh, string>;

const en: Translation = {
  ob_bad_ws_url:
    "ws_url looks wrong: expected the forward WebSocket address of a OneBot implementation (ws:// or wss://, e.g. ws://127.0.0.1:3001).",
  ob_bad_appid:
    "appid should be the bot's QQ number (5-12 digits, i.e. OneBot self_id / get_login_info user_id).",
  ob_credential_missing:
    "Incomplete credentials: {keys}. OneBot requires appid (bot QQ number) and ws_url (forward WebSocket address).",
  ob_ws_unreachable:
    "Cannot connect to the OneBot forward WebSocket ({url}): {reason}. Check that the implementation is running, the WS address/port is correct, and the firewall allows it.",
  ob_token_invalid:
    "WebSocket token rejected (handshake 401): {reason}. access_token mismatches the OneBot implementation config — fix ws_token, or leave it empty if the peer has no access_token.",
  ob_verify_timeout:
    "No get_login_info answer within 30s after connecting. Check that the implementation is healthy and has no pre-heartbeat handshake gate.",
  ob_appid_mismatch:
    "Bot number mismatch: the server is logged in as {actual}, but appid {expected} was given. appid should be the QQ number this OneBot instance is logged in with.",
  ob_action_failed: "OneBot action {action} failed (retcode={retcode}, status={status}): {word}.",
  ob_action_async:
    "OneBot action {action} was accepted asynchronously (retcode=1) without a synchronous message_id. Ensure the implementation handles this action synchronously, or switch implementations.",
  ob_send_failed: "Send failed (OneBot v11): {reason}.",
  ob_recall_failed:
    "Recall failed (OneBot v11 delete_msg): {reason}. Bots can only delete their own messages, or group members' messages within 48h when admin.",
  ob_empty_message: "Message content is empty (no text and no media).",
  ob_handle_missing:
    "Media handle missing or expired (handles are issued by uploadMedia, single-use, TTL 15 minutes).",
  ob_record_failed:
    "Chat-record send failed (send_group/private_forward_msg): {reason}. An implementation without the forward action errors here.",
};

export type Lang = "zh" | "en";

export function detectLang(): Lang {
  try {
    return /^zh/i.test(Intl.DateTimeFormat().resolvedOptions().locale)
      ? "zh"
      : "en";
  } catch {
    return "en";
  }
}

function interpolate(
  template: string,
  params?: Record<string, string | number>,
): string {
  let out = template;
  for (const [k, v] of Object.entries(params ?? {})) {
    out = out.replaceAll(`{${k}}`, String(v));
  }
  return out;
}

const LANG = detectLang();

/** 取文案（模板插值； zh 为键权威） */
export function tt(
  key: keyof Translation,
  params?: Record<string, string | number>,
): string {
  return interpolate(LANG === "zh" ? zh[key] : en[key], params);
}
