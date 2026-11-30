// ID 缩写索引单测：算法（最短唯一偶数前缀 2n）、反解语义、Repo 宇宙并集与写路径脏标记。

import { test } from "node:test";
import assert from "node:assert/strict";
import { IdAbbrIndex } from "../src/utils/idabbr";
import { makeTestDb } from "./helpers/db";
import { saveTestMessage } from "./helpers/fixtures";

test("idabbr: 共享前缀的两 id 在 2n 处分开；短 id 整串保留；宇宙外原样", () => {
  const idx = IdAbbrIndex.build(["AAAA1111", "AAAA2222", "BBBB"]);
  assert.equal(idx.prefixLen, 6, "相邻 LCP=4 → need 5 → 取偶 6");
  assert.equal(idx.abbrev("AAAA1111"), "AAAA11");
  assert.equal(idx.abbrev("AAAA2222"), "AAAA22");
  assert.equal(idx.abbrev("BBBB"), "BBBB", "短于 2n 的已知 id 整串保留");
  assert.equal(
    idx.abbrev("ZZZZ9999"),
    "ZZZZ9999",
    "宇宙外 id 原样（截断会撞形误指）",
  );
});

test("idabbr: 缩写恒为偶数长度前缀且两两互异（unique）", () => {
  const ids = [
    "OPENID_ALPHA_12345678",
    "OPENID_ALPHA_12345XYZ",
    "OPENID_BETA_9999",
    "GROUPCHAT_LONG_PREFIX_AAA",
    "G",
  ];
  const idx = IdAbbrIndex.build(ids);
  assert.equal(idx.prefixLen, 20, "最长相邻 LCP=18 → need 19 → 取偶 20");
  assert.equal(idx.prefixLen % 2, 0, "2n 恒为偶数");
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      assert.notEqual(
        idx.abbrev(ids[i]!),
        idx.abbrev(ids[j]!),
        `${ids[i]} 与 ${ids[j]} 的缩写不得撞形`,
      );
    }
  }
});

test("idabbr: 边界——空集/单 id 下限 2；need 奇数向上取偶", () => {
  assert.equal(IdAbbrIndex.build([]).prefixLen, 2);
  assert.equal(IdAbbrIndex.build(["LONE"]).prefixLen, 2);
  assert.equal(
    IdAbbrIndex.build(["XQ", "XR"]).prefixLen,
    2,
    "LCP=1 → need 2 已偶",
  );
  assert.equal(
    IdAbbrIndex.build(["A_1", "A_2"]).prefixLen,
    4,
    "LCP=2 → need 3 → 取偶 4",
  );
});

test("idabbr: 反解——hasExact 精确命中；byPrefix 唯一/歧义/无命中", () => {
  const idx = IdAbbrIndex.build(["AAAA1111", "AAAA2222"]);
  assert.ok(idx.hasExact("AAAA1111"), "全量 id 精确命中");
  assert.ok(!idx.hasExact("AAAA11"), "缩写不是全量命中");
  assert.deepEqual(idx.byPrefix("AAAA11"), ["AAAA1111"], "缩写唯一反解");
  assert.deepEqual(idx.byPrefix("AAAA1111"), ["AAAA1111"], "全量作前缀亦唯一");
  assert.deepEqual(idx.byPrefix("AAAA111"), ["AAAA1111"], "更长前缀照常收敛");
  assert.deepEqual(
    idx.byPrefix("AAAA"),
    ["AAAA1111", "AAAA2222"],
    "公共前缀=歧义集",
  );
  assert.deepEqual(idx.byPrefix("NOPE"), [], "无命中");
  assert.deepEqual(idx.byPrefix(""), ["AAAA1111", "AAAA2222"], "空串=全量");
});

test("idabbr: Repo 宇宙并集（users/members/groups/sessions）+ 缩写反解 round-trip", () => {
  const t = makeTestDb("qqbot-abbr-");
  try {
    const { repo } = t;
    const G = "GROUPCHAT_LONG_PREFIX_AAA";
    const U1 = "OPENID_ALPHA_12345678";
    const U2 = "OPENID_ALPHA_12345XYZ";
    saveTestMessage(repo, {
      botId: "b1",
      scope: "group",
      scopeId: G,
      msgId: "m1",
      authorOpenid: U1,
    });
    saveTestMessage(repo, {
      botId: "b1",
      scope: "group",
      scopeId: G,
      msgId: "m2",
      authorOpenid: U2,
    });
    const idx = repo.abbrIndexOf("b1");
    assert.ok(idx.hasExact(G), "群 id（groups+sessions）在宇宙内");
    assert.ok(
      idx.hasExact(U1) && idx.hasExact(U2),
      "作者（users+members）在宇宙内",
    );
    assert.equal(idx.abbrev(U1), "OPENID_ALPHA_1234567", "输出缩写");
    assert.deepEqual(
      idx.byPrefix("OPENID_ALPHA_1234567"),
      [U1],
      "缩写反解回全量",
    );
    assert.equal(
      repo.abbrIndexOf("b2").hasExact(G),
      false,
      "宇宙按 bot 维度隔离",
    );
  } finally {
    t.close();
  }
});

test("idabbr: 写路径脏标记——新 id 入场后缓存失效、索引重建", () => {
  const t = makeTestDb("qqbot-abbr-dirty-");
  try {
    const { repo } = t;
    const G = "GROUPCHAT_LONG_PREFIX_AAA";
    const U1 = "OPENID_ALPHA_12345678";
    const U2 = "OPENID_ALPHA_12345XYZ";
    saveTestMessage(repo, {
      botId: "b1",
      scope: "group",
      scopeId: G,
      msgId: "m1",
      authorOpenid: U1,
    });
    const before = repo.abbrIndexOf("b1");
    assert.equal(before.hasExact(U2), false);
    assert.equal(repo.abbrIndexOf("b1"), before, "无写入时缓存命中（同实例）");
    saveTestMessage(repo, {
      botId: "b1",
      scope: "group",
      scopeId: G,
      msgId: "m2",
      authorOpenid: U2,
    });
    const after = repo.abbrIndexOf("b1");
    assert.notEqual(after, before, "写路径后索引已失效重建");
    assert.ok(after.hasExact(U2), "新 id 进入宇宙");
    assert.equal(
      after.prefixLen,
      20,
      "新 id 与旧 id 共享长前缀 → 2n 抬升到 20",
    );
  } finally {
    t.close();
  }
});
