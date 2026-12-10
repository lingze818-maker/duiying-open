import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compressNote, firstSentence, splitSections } from "../extensions/compress/engine/compress.mjs";

const EVALS = fileURLToPath(new URL("../evals/decision-writing/", import.meta.url));

test("压缩: 约束层逐字不动，要点来自约束段", () => {
  const src = fs.readFileSync(path.join(EVALS, "pass-01-timezone.md"), "utf8");
  const r = compressNote(src);
  assert.equal(r.structured, true);
  assert.equal(r.constraintIntact, true, "约束层必须与原文一致");
  assert.equal(r.points.length, 3, "决定／影响面／可逆性 各一条要点");
  for (const name of ["决定", "影响面", "可逆性"]) {
    const m = splitSections(src).find(p => p.name === name);
    assert.ok(m, "用例里应有这一段：" + name);
    assert.ok(r.body.includes(m.body), name + " 应原样保留");
  }
});

test("压缩: 理由只留首句，并说明省了什么", () => {
  const src = [
    "---", "event: decision", "category: t/x", "date: 2026-12-11", "---", "",
    "# 决定：别名卡只做定向加分；因为：进查询词会带出无关条目", "",
    "## 背景", "原来把别名当扩展词塞进查询，结果把无关条目带上来。", "",
    "## 决定", "检索词命中别名时只给目标条目定向加分。", "",
    "## 理由", "第一句是主理由。第二句是展开说明。第三句还有更多展开内容。", "",
    "## 影响面", "以后不许再改查询词拼接。", "",
    "## 什么时候用到", "- 改检索加分", "",
    "## 可逆性", "可逆：去掉加分逻辑即可恢复。", "",
  ].join("\n");
  const r = compressNote(src);
  assert.match(r.body, /## 理由\n\n第一句是主理由。/);
  assert.equal(r.body.includes("第三句"), false, "展开部分应被省掉");
  assert.ok(r.dropped.some(x => x.includes("理由")), "省掉的内容要可在 dropped 里核对");
  assert.equal(r.constraintIntact, true);
});

test("压缩: 非结构条目只截断，不假装摘要、不抽关键词", () => {
  const r = compressNote("# 随手记\n\n今天试了一下新的索引结构，发现全量扫描反而更快。可能是因为缓存命中率高，后面再验证一遍。第三句继续补充细节，确保超过截断阈值。");
  assert.equal(r.structured, false);
  assert.deepEqual(r.points, [], "不该给出假要点");
  assert.equal(r.body.includes("# 随手记"), false, "正文不该带标题行");
  assert.match(r.dropped[0], /无结构条目/);
});

test("压缩: 空文本返回 null；纯函数不改入参", () => {
  assert.equal(compressNote(""), null);
  assert.equal(compressNote("   \n"), null);
  const src = "# t\n\n内容。";
  const copy = String(src);
  compressNote(src);
  assert.equal(src, copy);
});

test("压缩: firstSentence 到够长就停；splitSections 认出六段", () => {
  assert.equal(firstSentence("短。"), "短。");
  assert.match(firstSentence("一二三四五六七八九十。后面还有很长的内容。", 5), /^一二三四五六七八九十。$/);
  const parts = splitSections("## 背景\n\nB\n\n## 决定\n\nD\n\n## 可逆性\n\nR");
  assert.deepEqual(parts.map(p => p.name), ["背景", "决定", "可逆性"]);
  assert.deepEqual(parts.map(p => p.body), ["B", "D", "R"]);
});
