// Telegram 连接器单测（FakeNetKit 驱动，零真实网络）：
// 轮询生命周期（offset 持久化/至少一次摄取/401 与 409 fatal/退避重试）、
// net 原语（sendMessage 形状/引用映射/媒体 multipart/句柄单次使用/上限拒绝）、
// 缩略图富化真链路（getFile + 文件下载）、verifyCredential 三档。
// Sender caps 路由归主仓 sender.test.ts（核心策略权威层，R2.2 去重）。

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FakeNetKit,
  jsonResponse,
  type ConnectorInstance,
} from "@qsense/connector-sdk";
import { createTestHost, type TestHostHandle } from "@qsense/connector-testkit";
import {
  createTelegramConnector,
  type TelegramInboundPayload,
  type TelegramUpdate,
  type TgCallBody,
} from "../src/index";

const BASE = "https://api.telegram.org";
const TOKEN = "9167497677:AAGtest00000000000000000000000000";
const BOT = "9167497677";
const botUrl = (method: string): string => `${BASE}/bot${TOKEN}/${method}`;

// —— FakeNetKit 台架：getUpdates 出队脚本（耗尽后挂起，模拟真长轮询） ——
//
// 驱动的空批空转走 FakeNetKit.sleep（立即返回）——脚本耗尽若回空批会变成
// 微任务热循环饿死测试计时器；挂起 + release() 放行是唯一能让 start() 在
// stop() 后安静退出的形态（等价真实现：挂起中的长轮询被服务端应答唤醒）。

interface PollScript {
  /** 预置 getUpdates 出队脚本（元素=批次 / 完整假应答 / 要抛的错误） */
  queue(items: Array<TelegramUpdate[] | Response | Error>): void;
  /** 放行挂起中的 getUpdates（空批）——配合 inst.stop() 让驱动观察到 abort */
  release(): void;
}

function scriptPoll(kit: FakeNetKit): PollScript {
  let script: Array<TelegramUpdate[] | Response | Error> = [];
  let release: ((r: Response) => void) | undefined;
  kit.on(botUrl("getUpdates"), (): Response | Error | Promise<Response> => {
    const next = script.shift();
    if (next instanceof Error) throw next;
    if (next !== undefined) {
      return next instanceof Array
        ? jsonResponse({ ok: true, result: next })
        : next;
    }
    // 脚本耗尽：挂起（模拟真实长轮询挂起；release() 放行空批）
    return new Promise<Response>((resolve) => {
      release = resolve;
    });
  });
  return {
    queue: (items) => {
      script = items;
    },
    release: () => release?.(jsonResponse({ ok: true, result: [] })),
  };
}

/** 实例台架：走插件工厂公开面（plugin.create）——ctx.net=kit 同时驱动 api 与轮询，
 *  不直入 instance/api 内部层（附带的一次性 getMe 未脚本化时被插件 catch 吞掉，
 *  身份表保持未设，与直构等价）。 */
function makeInstance(kit: FakeNetKit, fx: TestHostHandle): ConnectorInstance {
  return createTelegramConnector().create(
    { ...fx.host, net: kit },
    { botId: BOT, platform: "telegram", credential: { token: TOKEN } },
  );
}

function textUpdate(updateId: number, chatId: number, text: string): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId * 10,
      from: { id: 42, first_name: "Venti" },
      chat: { id: chatId, type: chatId < 0 ? "supergroup" : "private" },
      date: 1700000000,
      text,
    },
  };
}

function jsonBody(log: { body?: string | Uint8Array | FormData }): TgCallBody {
  assert.equal(typeof log.body, "string");
  return JSON.parse(log.body as string);
}

// —— 轮询生命周期 ——

test("轮询：首批摄取 + offset 持久化 + 二轮带 offset；停服即时返回", async () => {
  const fx = createTestHost();
  const kit = new FakeNetKit();
  const poll = scriptPoll(kit);
  poll.queue([[
    textUpdate(5, -100999, "hello"),
    textUpdate(7, -100999, "world"),
  ]]);
  const inst = makeInstance(kit, fx);
  const start = inst.start();
  await waitFor(() => fx.state.get("poll:offset") !== undefined, "offset persisted");
  assert.equal(fx.state.get("poll:offset"), JSON.stringify(8)); // last update_id + 1（JSON 文本值域）
  assert.equal(fx.ingested.length, 2);
  assert.equal(
    (fx.ingested[0]!.payload as { platform: string }).platform,
    "telegram",
  );
  assert.equal(fx.statuses.some((s) => s.state === "ready"), true);
  // 二轮 getUpdates 携带 offset=8
  const calls = kit.requests.filter((r) => r.url === botUrl("getUpdates"));
  assert.equal(calls.length >= 2, true);
  assert.equal(jsonBody(calls[1]!)["offset"], 8);
  inst.stop();
  poll.release(); // 放行挂起的 getUpdates → 驱动观察到 abort 安静退出
  await Promise.race([
    start,
    new Promise((_, rej) => setTimeout(() => rej(new Error("stop 未即时返回")), 2000)),
  ]);
});

test("缩略图富化：photo 消息走真链路（getFile + 文件下载）摄取携带 mediaBlobs", async () => {
  const fx = createTestHost();
  const kit = new FakeNetKit();
  const poll = scriptPoll(kit);
  kit.on(botUrl("getFile"), () => jsonResponse({ ok: true, result: { file_id: "thumb-fid", file_path: "photos/thumb.jpg" } }));
  kit.on(`${BASE}/file/bot${TOKEN}/photos/thumb.jpg`, () => new Response("QUJD"));
  const upd: TelegramUpdate = {
    update_id: 1,
    message: {
      message_id: 11,
      from: { id: 42, first_name: "Venti" },
      chat: { id: -100999, type: "supergroup" },
      date: 1700000000,
      photo: [
        { file_id: "thumb-fid", width: 90, height: 90 },
        { file_id: "big-fid", width: 1280, height: 960 },
      ],
    },
  };
  poll.queue([[upd]]);
  const inst = makeInstance(kit, fx);
  const start = inst.start();
  await waitFor(() => fx.ingested.length > 0, "ingested");
  const payload = fx.ingested[0]!.payload as TelegramInboundPayload;
  const blob = payload.mediaBlobs?.["thumb-fid"];
  assert.match(blob ?? "", /^data:image\/jpeg;base64,/);
  assert.equal(kit.count(`${BASE}/file/bot${TOKEN}/photos/thumb.jpg`), 1);
  inst.stop();
  poll.release();
  await start;
});

test("401 → fatal 不重试；409 → fatal；500 → 退避后成功 ready", async () => {
  for (const [reply, expectFatal] of [
    [jsonResponse({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 }), true],
    [jsonResponse({ ok: false, error_code: 409, description: "Conflict" }, { status: 409 }), true],
  ] as const) {
    const fx = createTestHost();
    const kit = new FakeNetKit();
    const poll = scriptPoll(kit);
    poll.queue([reply]);
    const inst = makeInstance(kit, fx);
    const start = inst.start();
    await Promise.race([
      start,
      new Promise((_, rej) => setTimeout(() => rej(new Error("fatal 后未退出")), 2000)),
    ]);
    assert.equal(fx.statuses.at(-1)?.state, expectFatal ? "fatal" : "ready");
  }
  // 500 → disconnected → 重试成功 → ready
  const fx = createTestHost();
  const kit = new FakeNetKit();
  const poll = scriptPoll(kit);
  poll.queue([
    jsonResponse({ ok: false, error_code: 500, description: "boom" }, { status: 500 }),
    jsonResponse({ ok: true, result: [] }),
  ]);
  const inst = makeInstance(kit, fx);
  const start = inst.start();
  await waitFor(
    () => fx.statuses.some((s) => s.state === "ready"),
    "ready after retry",
  );
  assert.equal(fx.statuses.some((s) => s.state === "disconnected"), true);
  inst.stop();
  poll.release();
  await start;
});

// —— net 原语 ——

test("net.proactive 文本：sendMessage 形状 + 引用映射 reply_parameters", async () => {
  const fx = createTestHost();
  const kit = new FakeNetKit();
  kit.on(botUrl("sendMessage"), () => jsonResponse({ ok: true, result: { message_id: 901 } }));
  const inst = makeInstance(kit, fx);
  const receipt = await inst.net.proactive!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    content: "hi",
  });
  assert.equal(receipt.providerMsgId, "901");
  const sends = kit.requests.filter((r) => r.url === botUrl("sendMessage"));
  assert.equal(jsonBody(sends[0]!)["chat_id"], -100999); // 数字 id 侧转数字
  assert.equal(jsonBody(sends[0]!)["text"], "hi");
  await inst.net.proactive!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    content: "hi2",
    quoteMsgId: "77",
  });
  const quoted = jsonBody(
    kit.requests.filter((r) => r.url === botUrl("sendMessage"))[1]!,
  );
  assert.deepEqual(quoted["reply_parameters"], {
    message_id: 77,
    allow_sending_without_reply: false,
  });
  // AT 标记还原：core 中立翻译产物 `<qs-at>` 在 TG 无渲染语义 → 还原 `<@id>` 字面
  await inst.net.proactive!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    content: '叫 <qs-at id="42"/> 和 <qs-at-everyone/>',
  });
  assert.equal(
    jsonBody(kit.requests.filter((r) => r.url === botUrl("sendMessage"))[2]!)["text"],
    "叫 <@42> 和 <@everyone>",
  );
});

test("net 媒体：uploadMedia 物化 → sendPhoto multipart → 句柄单次使用；voice 走 sendVoice", async () => {
  const fx = createTestHost();
  const kit = new FakeNetKit();
  kit.on(botUrl("sendPhoto"), () => jsonResponse({ ok: true, result: { message_id: 902 } }));
  kit.on(botUrl("sendVoice"), () => jsonResponse({ ok: true, result: { message_id: 903 } }));
  const inst = makeInstance(kit, fx);
  const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const up = await inst.net.uploadMedia!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    kind: "image",
    source: { kind: "b64", data: TINY_PNG_B64 },
  });
  await inst.net.proactive!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    content: "cap",
    media: { kind: "image", handle: up.handle },
  });
  const photoReqs = kit.requests.filter((r) => r.url === botUrl("sendPhoto"));
  assert.equal(photoReqs.length, 1);
  const form = photoReqs[0]!.body as FormData;
  assert.equal(form.get("caption"), "cap");
  assert.equal(form.get("chat_id"), "-100999");
  const file = form.get("photo") as File;
  assert.deepEqual(
    Buffer.from(await file.arrayBuffer()).subarray(0, 4).toString("hex"),
    "89504e47",
  ); // PNG 魔数原样透传
  // 句柄单次使用（同 request_upload 票据纪律）
  await assert.rejects(
    () =>
      inst.net.proactive!({
        botId: BOT,
        target: "-100999",
        scope: "group",
        content: "",
        media: { kind: "image", handle: up.handle },
      }),
    /句柄/,
  );
  // voice → sendVoice（multipart 字段名 = voice；OggS 魔数嗅探 audio/ogg）
  const up2 = await inst.net.uploadMedia!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    kind: "voice",
    source: { kind: "b64", data: "T0dnUw==" }, // OggS 头
  });
  await inst.net.proactive!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    content: "",
    media: { kind: "voice", handle: up2.handle },
  });
  const voiceForm = kit.requests.find(
    (r) => r.url === botUrl("sendVoice"),
  )!.body as FormData;
  assert.equal(voiceForm.get("voice") !== null, true);
});

test("net 文件（send_file）：kind=file → sendDocument（字段 document）；wire.fileName 优先、缺省取来源尾段；mime 兜底 octet-stream", async () => {
  const fx = createTestHost();
  const kit = new FakeNetKit();
  kit.on(botUrl("sendDocument"), () => jsonResponse({ ok: true, result: { message_id: 904 } }));
  kit.file("https://cdn.example/reports/q4.pdf", Buffer.from("%PDF-1.4 fake"));
  const inst = makeInstance(kit, fx);
  const up = await inst.net.uploadMedia!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    kind: "file",
    source: { kind: "url", url: "https://cdn.example/reports/q4.pdf" },
    fileName: "Q4.pdf",
  });
  await inst.net.proactive!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    content: "收好",
    media: { kind: "file", handle: up.handle },
  });
  const reqs = kit.requests.filter((r) => r.url === botUrl("sendDocument"));
  assert.equal(reqs.length, 1);
  const form = reqs[0]!.body as FormData;
  assert.equal(form.get("caption"), "收好");
  assert.equal(form.get("chat_id"), "-100999");
  const doc = form.get("document") as File;
  assert.equal(doc.name, "Q4.pdf", "wire.fileName 优先为附件名");
  assert.equal(doc.type, "application/octet-stream", "不可嗅探字节的 mime 兜底");
  // 句柄单次使用（与图片/语音同纪律）
  await assert.rejects(
    () =>
      inst.net.proactive!({
        botId: BOT,
        target: "-100999",
        scope: "group",
        content: "",
        media: { kind: "file", handle: up.handle },
      }),
    /句柄/,
  );
  // 无 wire.fileName → 来源尾段兜底
  const up2 = await inst.net.uploadMedia!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    kind: "file",
    source: { kind: "url", url: "https://cdn.example/reports/q4.pdf" },
  });
  await inst.net.proactive!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    content: "",
    media: { kind: "file", handle: up2.handle },
  });
  const form2 = kit.requests.filter((r) => r.url === botUrl("sendDocument"))[1]!.body as FormData;
  assert.equal((form2.get("document") as File).name, "q4.pdf", "缺省取 URL 尾段为附件名");
});

test("net.recall：deleteMessage 数字 id；上限拒绝（4096 文本/1024 caption）", async () => {
  const fx = createTestHost();
  const kit = new FakeNetKit();
  kit.on(botUrl("deleteMessage"), () => jsonResponse({ ok: true, result: true }));
  const inst = makeInstance(kit, fx);
  await inst.net.recall!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    providerMsgId: "901",
  });
  const call = kit.requests.find((r) => r.url === botUrl("deleteMessage"));
  assert.deepEqual(jsonBody(call!), { chat_id: -100999, message_id: 901 });

  await assert.rejects(
    () =>
      inst.net.proactive!({
        botId: BOT,
        target: "-100999",
        scope: "group",
        content: "a".repeat(4097),
      }),
    /4096/,
  );
  const up = await inst.net.uploadMedia!({
    botId: BOT,
    target: "-100999",
    scope: "group",
    kind: "image",
    source: { kind: "b64", data: "aGk=" },
  });
  await assert.rejects(
    () =>
      inst.net.proactive!({
        botId: BOT,
        target: "-100999",
        scope: "group",
        content: "b".repeat(1025),
        media: { kind: "image", handle: up.handle },
      }),
    /1024/,
  );
});

// —— verifyCredential ——

test("verifyCredential：形制错/401/appid 不匹配/全对（FakeNetKit 假端点）", async () => {
  const plugin = createTelegramConnector();
  const verify = plugin.hooks!.verifyCredential!;
  await assert.rejects(
    () => verify({ appid: "9167497677", token: "bad" }),
    /形制/,
  );
  // getMe 401（真实 401 走不到——形制检查先挡；构造合法形制 + 假 401 端点）
  const kit401 = new FakeNetKit();
  kit401.onMatch((u) => u.endsWith("/getMe"), () => jsonResponse({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 }));
  const reject = createTelegramConnector({ net: kit401 });
  await assert.rejects(
    () =>
      reject.hooks!.verifyCredential!({
        appid: "9167497677",
        token: "9167497677:AAGxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      }),
    /BotFather/,
  );
  // appid 与 getMe id 不一致
  const kitOk = new FakeNetKit();
  kitOk.onMatch((u) => u.endsWith("/getMe"), () => jsonResponse({ ok: true, result: { id: 9167497677 } }));
  const mismatch = createTelegramConnector({ net: kitOk });
  await assert.rejects(
    () =>
      mismatch.hooks!.verifyCredential!({
        appid: "1111111111",
        token: "9167497677:AAGxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      }),
    /不匹配/,
  );
  // 全对
  await createTelegramConnector({ net: kitOk }).hooks!.verifyCredential!({
    appid: "9167497677",
    token: "9167497677:AAGxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  });
});

// —— 工具 ——

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`waitFor 超时：${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
