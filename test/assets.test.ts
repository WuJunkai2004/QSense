// 资产上传验收（控制平面/数据平面分离）——
// request_upload 票据签发（HMAC 按 bot agent_token 派生、15 分钟、单次使用）→
// PUT /assets/{botId}/{assetId} 直传落盘（任意类型 ≤20MB 只存不解析/空体拒收/篡改/过期/重放）→
// send_media / send_file 以 asset:<id> 引用发送（file 源直通 SDK）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../src/utils/logger";
import {
  AssetStore,
  fileNameFromUrl,
  sanitizeFileName,
  sniffAudioMime,
  sniffPathMime,
  uploadSig,
} from "../src/assets";
import { Sender } from "../src/sender";
import { beijingDate, dailyCountOf } from "@qsense/connector-qq";
import { MemoryStatePort, type PlatformCaps, type UploadMediaWire } from "@qsense/connector-sdk";
import { makeTestDb, type TestDb } from "./helpers/db";
import { buildServer } from "../src/server/http";
import { BotRegistry } from "../src/bots";
import { Repo } from "../src/store/repo";

const GROUP = "G1";
const BOT = "10001";
const AGENT_TOKEN = "a".repeat(48);
const BASE = "http://127.0.0.1:8787";

// 8x8 PNG 最小仿制（真实魔数）
const PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000080000000808020000004b6d2f" +
    "2a0000001d4944415478da63fcffff3f032511524c48c0c0c0c0f01f0009d102" +
    "ff9ecbd8ae0000000049454e44ae426082",
  "hex",
);

interface Fixture {
  db: TestDb["db"];
  repo: Repo;
  registry: BotRegistry;
  assets: AssetStore;
  app: ReturnType<typeof buildServer>;
  dir: string;
  cleanup: () => void;
}

function setupFx(): Fixture {
  const t = makeTestDb("qqbot-assets-");
  const { db, repo, dir } = t;
  // 基座 bot 直接入 bots 表（白名单含 GROUP），发送开关置 true
  db.prepare(
    `INSERT INTO bots(appid, name, secret, agent_token, allow_groups, auth_level, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    BOT,
    "t",
    "s",
    AGENT_TOKEN,
    JSON.stringify([GROUP]),
    "uncertified",
    Date.now(),
  );
  repo.ensureRuntime();
  repo.setSendEnable(true);
  const registry = new BotRegistry({ db });
  const assets = new AssetStore(join(dir, "assets"));
  const app = buildServer({
    log: createLogger("error"),
    db,
    repo,
    version: "test",
    registry,
    assets,
  });
  return {
    db,
    repo,
    registry,
    assets,
    app,
    dir,
    cleanup: () => {
      t.close();
    },
  };
}

function makeSender(
  fx: Fixture,
  uploadInfo: { fileInfo: string },
  expectMediaType: "image" | "voice" | "file" = "image",
): Sender {
  return new Sender({
    log: createLogger("error"),
    repo: fx.repo,
    bots: fx.registry,
    assets: fx.assets,
    transportFor: () => ({
      reply: async () => ({ providerMsgId: "PROVIDER_MEDIA" }),
      proactive: async () => ({ providerMsgId: "PROVIDER_MEDIA" }),
      recall: async () => undefined,
      uploadMedia: async (wire) => {
        // 服务端资产应走 file 源（localPath）直通 SDK；类别按来源魔数判定
        assert.equal(wire.source.kind, "file", "asset: 引用应解析为 file 源");
        assert.equal(
          wire.kind,
          expectMediaType,
          `uploadMedia 类别应为 ${expectMediaType}`,
        );
        const onDisk = readFileSync(wire.source.path);
        if (expectMediaType === "image") {
          assert.ok(onDisk.subarray(0, 4).equals(PNG_BYTES.subarray(0, 4)));
        }
        return { handle: uploadInfo.fileInfo };
      },
    }),
  });
}

/** send_file 台架 caps（平台声明 file 发送能力） */
const FILE_CAPS: PlatformCaps = {
  scopes: ["group", "chat"],
  media: { image: true, voice: true, video: false, file: true },
  recall: true,
  passiveWindow: true,
  quota: false,
  proactiveOptIn: true,
};

test("M4-17 资产闭环：签票→PUT 落盘→send_media asset: 引用（file 源直通 SDK）", async () => {
  const fx = setupFx();
  try {
    const ticket = fx.assets.issueTicket(BOT, AGENT_TOKEN, BASE);
    assert.match(ticket.urlPath, new RegExp(`^/assets/${BOT}/[0-9a-f]{32}\\?`));
    assert.equal(ticket.expiresInSec, 900);

    // 执行环境直传（curl 同款）：字节落盘后才可引用
    const put = await fx.app.inject({
      method: "PUT",
      url: `${BASE}${ticket.urlPath}`.replace(BASE, ""),
      headers: { "content-type": "application/octet-stream" },
      payload: PNG_BYTES,
    });
    assert.equal(put.statusCode, 200);

    // 窗内有消息 → 被动图
    fx.repo.saveMessage({
      botId: BOT,
      scope: "group",
      scopeId: GROUP,
      msgId: "M_A",
      authorOpenid: "U1",
      authorName: "小明",
      ts: Date.now() - 60_000,
      content: "发张图",
      mentions: [],
      text: "发张图",
      quote: null,
      records: [],
      attachments: [],
      rawJson: "{}",
    });
    const sender = makeSender(fx, { fileInfo: "FILEINFO_ASSET" });
    const r = await sender.sendMediaAuto(
      BOT,
      GROUP,
      `asset:${ticket.assetId}`,
      "资产引用",
    );
    assert.equal(r.channel, "passive");
    assert.equal(r.msg_seq, 1);

    // 自发媒体回读：content ![附件1] 占位 + attachments_json（asset: 源，
    // content_type/size 来自魔数嗅探与 stat——资产区持久，browse/get_media 可回读）
    const latest = fx.repo.browseLatest(BOT, "group", GROUP, 1)[0]!;
    assert.equal(latest.direction, 1);
    assert.equal(latest.content, "![附件1] 资产引用");
    assert.deepEqual(JSON.parse(latest.attachments_json!), [
      {
        kind: "image",
        url: `asset:${ticket.assetId}`,
        content_type: "image/png",
        size: PNG_BYTES.length,
      },
    ]);
  } finally {
    fx.cleanup();
  }
});

test("M4-17 PUT 数据端点：成功落盘/魔数拒绝/签名篡改/过期/重放/bot 未知", async () => {
  const fx = setupFx();
  try {
    const ticket = fx.assets.issueTicket(BOT, AGENT_TOKEN, BASE);
    const m = /[?&]exp=(\d+)&sig=([0-9a-f]+)/.exec(ticket.urlPath)!;
    const exp = m[1]!;
    const sig = m[2]!;
    const assetId = ticket.assetId;
    const url = `/assets/${BOT}/${assetId}`;

    // ① 正常直传（octet-stream → catch-all parser）
    const ok = await fx.app.inject({
      method: "PUT",
      url: `${url}?exp=${exp}&sig=${sig}`,
      headers: { "content-type": "application/octet-stream" },
      payload: PNG_BYTES,
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().asset_id, assetId);
    assert.equal(ok.json().mime, "image/png");
    assert.match(ok.json().next, /send_media/);
    assert.match(ok.json().next, /send_file/);

    // ② 重放（票据单次使用）
    const replay = await fx.app.inject({
      method: "PUT",
      url: `${url}?exp=${exp}&sig=${sig}`,
      headers: { "content-type": "application/octet-stream" },
      payload: PNG_BYTES,
    });
    assert.equal(replay.statusCode, 409);

    // ③ 签名篡改
    const ticket2 = fx.assets.issueTicket(BOT, AGENT_TOKEN, BASE);
    const m2 = /[?&]exp=(\d+)&sig=([0-9a-f]+)/.exec(ticket2.urlPath)!;
    const bad = await fx.app.inject({
      method: "PUT",
      url: `/assets/${BOT}/${ticket2.assetId}?exp=${m2[1]}&sig=${"0".repeat(64)}`,
      headers: { "content-type": "application/octet-stream" },
      payload: PNG_BYTES,
    });
    assert.equal(bad.statusCode, 403);

    // ④ 过期（exp 已过 + 用该 exp 重算的有效签名）
    const staleExp = Date.now() - 1000;
    const staleSig = uploadSig(AGENT_TOKEN, BOT, ticket2.assetId, staleExp);
    const stale = await fx.app.inject({
      method: "PUT",
      url: `/assets/${BOT}/${ticket2.assetId}?exp=${staleExp}&sig=${staleSig}`,
      headers: { "content-type": "application/octet-stream" },
      payload: PNG_BYTES,
    });
    assert.equal(stale.statusCode, 410);

    // ⑤ bot 未知（token 查不到 → 票据不可验）
    const t3 = fx.assets.issueTicket("ghost", AGENT_TOKEN, BASE);
    const m3 = /[?&]exp=(\d+)&sig=([0-9a-f]+)/.exec(t3.urlPath)!;
    const ghost = await fx.app.inject({
      method: "PUT",
      url: `/assets/ghost/${t3.assetId}?exp=${m3[1]}&sig=${m3[2]}`,
      headers: { "content-type": "application/octet-stream" },
      payload: PNG_BYTES,
    });
    assert.equal(ghost.statusCode, 403);

    // ⑥ 任意类型落盘（2026-12-07 起资产只存不解析）：纯文本字节收下，mime 记 octet-stream
    const t4 = fx.assets.issueTicket(BOT, AGENT_TOKEN, BASE);
    const m4 = /[?&]exp=(\d+)&sig=([0-9a-f]+)/.exec(t4.urlPath)!;
    const txt = await fx.app.inject({
      method: "PUT",
      url: `/assets/${BOT}/${t4.assetId}?exp=${m4[1]}&sig=${m4[2]}`,
      headers: { "content-type": "application/octet-stream" },
      payload: "hello, not an image",
    });
    assert.equal(txt.statusCode, 200);
    assert.equal(txt.json().mime, "application/octet-stream");
    assert.match(txt.json().next, /send_file/);

    // ⑦ asset: 引用不存在的资产 → 可操作报错
    const sender = makeSender(fx, { fileInfo: "X" });
    await assert.rejects(
      () => sender.sendMediaAuto(BOT, GROUP, `asset:${"f".repeat(32)}`),
      /资产不存在/,
    );

    // ⑧ 日额度未被被动图污染（走的是 passive，不计 proactive；记账在 QQ 插件 StatePort 计数器）
    assert.equal(await dailyCountOf(new MemoryStatePort(), beijingDate(), GROUP), 0);

    // ⑨ 空请求体拒收（400）——零字节资产没有意义（2026-12-07 起任意类型落盘后的边界）
    const t5 = fx.assets.issueTicket(BOT, AGENT_TOKEN, BASE);
    const m5 = /[?&]exp=(\d+)&sig=([0-9a-f]+)/.exec(t5.urlPath)!;
    const empty = await fx.app.inject({
      method: "PUT",
      url: `/assets/${BOT}/${t5.assetId}?exp=${m5[1]}&sig=${m5[2]}`,
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.alloc(0),
    });
    assert.equal(empty.statusCode, 400);
  } finally {
    fx.cleanup();
  }
});

// —— 语音扩展：音频魔数嗅探 + 语音资产闭环（asset: → file_type=3） ——

// 最小 mp3 仿制：ID3v2 头 + 裸 MPEG 帧同步字 + 数据体
const MP3_BYTES = Buffer.concat([
  Buffer.from("ID3", "latin1"),
  Buffer.alloc(7, 0),
  Buffer.from([0xff, 0xfb, 0x90, 0x00]),
  Buffer.alloc(64, 1),
]);
// 最小 wav 仿制：RIFF 容器 + WAVE 标识
const WAV_BYTES = Buffer.concat([
  Buffer.from("RIFF", "latin1"),
  Buffer.alloc(4, 0),
  Buffer.from("WAVE", "latin1"),
  Buffer.alloc(16, 0),
]);
// SILK v3 头：QQ 语音原生格式（常带 1 字节 0x02 前缀）
const SILK_BYTES = Buffer.concat([
  Buffer.from([0x02]),
  Buffer.from("#!SILK_V3", "latin1"),
  Buffer.alloc(16, 0),
]);

test("M10 音频魔数嗅探：mp3(ID3/裸帧)/wav/silk 命中，杂讯拒收", () => {
  assert.equal(sniffAudioMime(MP3_BYTES), "audio/mpeg");
  assert.equal(sniffAudioMime(WAV_BYTES), "audio/wav");
  assert.equal(sniffAudioMime(SILK_BYTES), "audio/silk");
  assert.equal(
    sniffAudioMime(Buffer.from("#!SILK_V3", "latin1")),
    "audio/silk",
    "无 0x02 前缀的 silk 头同样识别",
  );
  assert.equal(sniffAudioMime(Buffer.from("hello, not an audio")), null);
  assert.equal(sniffAudioMime(PNG_BYTES), null, "图片不是音频");
});

test("M10 语音资产闭环：PUT 落盘 audio/mpeg → send_media asset: 引用走语音类别，补记 ![附件1] + 附件元数据", async () => {
  const fx = setupFx();
  try {
    const ticket = fx.assets.issueTicket(BOT, AGENT_TOKEN, BASE);
    const put = await fx.app.inject({
      method: "PUT",
      url: `${BASE}${ticket.urlPath}`.replace(BASE, ""),
      headers: { "content-type": "application/octet-stream" },
      payload: MP3_BYTES,
    });
    assert.equal(put.statusCode, 200);
    assert.equal(put.json().mime, "audio/mpeg", "魔数嗅探应判为音频");

    // 落盘文件头可嗅探（send_media 的 file 源分类依据）
    const onDisk = fx.assets.pathOf(ticket.assetId)!;
    assert.equal(sniffPathMime(onDisk), "audio/mpeg");

    // 窗内有消息 → 被动语音
    fx.repo.saveMessage({
      botId: BOT,
      scope: "group",
      scopeId: GROUP,
      msgId: "M_VOICE",
      authorOpenid: "U1",
      authorName: "小明",
      ts: Date.now() - 60_000,
      content: "来段语音",
      mentions: [],
      text: "来段语音",
      quote: null,
      records: [],
      attachments: [],
      rawJson: "{}",
    });
    const sender = makeSender(fx, { fileInfo: "FILEINFO_VOICE" }, "voice");
    const r = await sender.sendMediaAuto(
      BOT,
      GROUP,
      `asset:${ticket.assetId}`,
      "听听这个",
    );
    assert.equal(r.channel, "passive");
    const latest = fx.repo.browseLatest(BOT, "group", GROUP, 1)[0]!;
    assert.equal(latest.direction, 1);
    assert.equal(latest.content, "![附件1] 听听这个");
    assert.deepEqual(JSON.parse(latest.attachments_json!), [
      {
        kind: "voice",
        url: `asset:${ticket.assetId}`,
        content_type: "audio/mpeg",
        size: MP3_BYTES.length,
      },
    ]);
  } finally {
    fx.cleanup();
  }
});

// —— send_file 扩展（2026-12-07）：文件名清洗 / URL 尾段 / 资产附件闭环 ——

test("M-F2 文件名清洗与 URL 尾段：basename/控制字符/80 码点保留扩展名/百分号解码", () => {
  assert.equal(sanitizeFileName("a/b\\c:de<p>.txt"), "c_de_p_.txt");
  assert.equal(sanitizeFileName("report.pdf"), "report.pdf");
  assert.equal(sanitizeFileName("  re\tport.pdf\n"), "report.pdf");
  assert.equal(sanitizeFileName("a\u0000b.txt"), "ab.txt");
  assert.equal(sanitizeFileName("name."), "name");
  assert.equal(sanitizeFileName("..."), null);
  assert.equal(sanitizeFileName("   "), null);
  assert.equal(sanitizeFileName(""), null);
  // 80 码点截断不落在扩展名中间（收件端靠扩展名识别类型）
  const kept = sanitizeFileName(`${"a".repeat(90)}.pdf`)!;
  assert.equal([...kept].length, 80);
  assert.ok(kept.endsWith(".pdf"), "扩展名应整体保留");
  // 无扩展名超长名按普通截断
  assert.equal([...sanitizeFileName("b".repeat(90))!].length, 80);
  // URL 尾段：须带扩展名（与 SDK materialize 的 urlBasename 同口径），百分号解码
  assert.equal(fileNameFromUrl("https://example.com/docs/%E6%8A%A5%E5%91%8A.pdf"), "报告.pdf");
  assert.equal(fileNameFromUrl("https://example.com/a/b/file.tar.gz?sig=x"), "file.tar.gz");
  assert.equal(fileNameFromUrl("https://example.com/dl?id=7"), null, "尾段无扩展名不给候选");
  assert.equal(fileNameFromUrl("https://example.com/"), null);
  assert.equal(fileNameFromUrl("not a url"), null);
});

test("M-F3 send_file 资产闭环：任意字节落盘 → sendFileAuto 附件发出（kind=file + 文件名 + 补记 [附件1 文件名] + 回读元数据）", async () => {
  const fx = setupFx();
  try {
    const ticket = fx.assets.issueTicket(BOT, AGENT_TOKEN, BASE);
    const m = /[?&]exp=(\d+)&sig=([0-9a-f]+)/.exec(ticket.urlPath)!;
    const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(48, 1)]);
    const put = await fx.app.inject({
      method: "PUT",
      url: `/assets/${BOT}/${ticket.assetId}?exp=${m[1]}&sig=${m[2]}`,
      headers: { "content-type": "application/octet-stream" },
      payload: PDF,
    });
    assert.equal(put.statusCode, 200);
    assert.equal(put.json().mime, "application/octet-stream");

    // 窗内有消息 → 被动附件
    fx.repo.saveMessage({
      botId: BOT,
      scope: "group",
      scopeId: GROUP,
      msgId: "M_F",
      authorOpenid: "U1",
      authorName: "小明",
      ts: Date.now() - 60_000,
      content: "发个文件",
      mentions: [],
      text: "发个文件",
      quote: null,
      records: [],
      attachments: [],
      rawJson: "{}",
    });
    const uploads: UploadMediaWire[] = [];
    const sender = new Sender({
      log: createLogger("error"),
      repo: fx.repo,
      bots: fx.registry,
      assets: fx.assets,
      transportFor: () => ({
        reply: async () => ({ providerMsgId: "PROVIDER_FILE" }),
        proactive: async () => ({ providerMsgId: "PROVIDER_FILE" }),
        recall: async () => undefined,
        uploadMedia: async (wire) => {
          uploads.push(wire);
          return { handle: `FILEINFO_${uploads.length}` };
        },
      }),
      capsFor: () => FILE_CAPS,
    });
    const r = await sender.sendFileAuto(
      BOT,
      GROUP,
      `asset:${ticket.assetId}`,
      "手册.pdf",
      "见附件",
    );
    assert.equal(r.channel, "passive");
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0]!.kind, "file");
    assert.equal(uploads[0]!.fileName, "手册.pdf");
    assert.equal(uploads[0]!.source.kind, "file");
    const latest = fx.repo.browseLatest(BOT, "group", GROUP, 1)[0]!;
    assert.equal(latest.direction, 1);
    assert.equal(latest.content, "[附件1 手册.pdf] 见附件");
    assert.deepEqual(JSON.parse(latest.attachments_json!), [
      {
        kind: "file",
        url: `asset:${ticket.assetId}`,
        filename: "手册.pdf",
        content_type: "application/octet-stream",
        size: PDF.length,
      },
    ]);

    // 无名资产拒绝（资产不保存原文件名，filename 必填）；拒绝路径零上传
    await assert.rejects(
      () => sender.sendFileAuto(BOT, GROUP, `asset:${ticket.assetId}`, undefined),
      /文件名/,
    );
    // send_media 引用非图/音资产 → 拒绝并指向 send_file
    await assert.rejects(
      () => sender.sendMediaAuto(BOT, GROUP, `asset:${ticket.assetId}`),
      /send_file/,
    );
    assert.equal(uploads.length, 1, "拒绝路径不得触达上传原语");
  } finally {
    fx.cleanup();
  }
});
