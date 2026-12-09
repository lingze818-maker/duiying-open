import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { extractKnowledgeCandidates, describeCandidate, normalizeTerm } from "../engine/knowledge.mjs";
import { runDoctor, search } from "../engine/core.mjs";
import { writeCandidates, renderEvidence } from "../scripts/knowledge-candidates.mjs";

const RUNNER = fileURLToPath(new URL("../scripts/knowledge-candidates.mjs", import.meta.url));

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-knowledge-"));
}

/** 3 例决策：品牌别名、品名同义词、同物异码各重复 2 次；类目规则 3 例同品牌；另有一条只出现一次的别名。 */
function decisionsFixture() {
  return [
    {
      case_id: "Q1",
      input: { brand: "甲牌", name: "液压油 46号", category: "润滑油" },
      candidates: ["C001", "C002"],
      selected: "C009",
      selected_facts: { brand: "乙牌", name: "液压油 46#", category: "润滑油" },
      corrected_from: "C001",
      confirmed: true,
    },
    {
      case_id: "Q2",
      input: { brand: "甲牌", name: "液压油 46号", category: "润滑油" },
      candidates: ["C001", "C003"],
      selected: "C009",
      selected_facts: { brand: "乙牌", name: "液压油 46#", category: "润滑油" },
      corrected_from: "C001",
    },
    {
      case_id: "Q3",
      input: { brand: "丙牌", name: "齿轮油", category: "润滑油" },
      candidates: ["C005"],
      selected: "C011",
      selected_facts: { brand: "乙牌", name: "齿轮油", category: "润滑油" },
    },
  ];
}

test("知识候选: 四类各产出，同一对证据合并计数并带上原始用例", () => {
  const out = extractKnowledgeCandidates(decisionsFixture());
  const byType = {};
  for (const c of out) {
    byType[c.type] = byType[c.type] || [];
    byType[c.type].push(c);
  }
  assert.deepEqual(Object.keys(byType).sort(), ["brand_alias", "category_rule", "name_synonym", "same_item_code"]);

  const brand = byType.brand_alias.find(c => c.from === "甲牌");
  assert.ok(brand, "甲牌→乙牌 应产出");
  assert.equal(brand.to, "乙牌");
  assert.equal(brand.count, 2, "两例合并计数");
  assert.deepEqual(brand.cases.sort(), ["Q1", "Q2"]);
  assert.equal(brand.confirmed, true, "其中一例人工确认过");

  const name = byType.name_synonym.find(c => c.from === "液压油 46号");
  assert.ok(name);
  assert.equal(name.to, "液压油 46#");
  assert.equal(name.count, 2);

  const code = byType.same_item_code.find(c => c.from === "C001");
  assert.ok(code);
  assert.equal(code.to, "C009");
  assert.equal(code.count, 2);

  const rule = byType.category_rule.find(c => c.category === "润滑油");
  assert.ok(rule);
  assert.equal(rule.to, "乙牌");
  assert.equal(rule.count, 3, "三例都选了乙牌");
  assert.match(rule.rule, /这一类通常选品牌「乙牌」/);

  // 每条候选都带原始需求引用与影响面。
  for (const c of out) {
    assert.ok(c.cases.length >= 2, `${c.key} 至少两例`);
    assert.ok(c.evidence.length >= 1, `${c.key} 带证据`);
    assert.ok(c.evidence[0].case_id, "证据含用例编号");
    assert.ok(Array.isArray(c.evidence[0].candidates), "证据含 AI Top5");
    assert.ok(c.impact && typeof c.impact.cases === "number");
  }
});

test("知识候选: 证据不足不产；有人工确认的一条也产", () => {
  const out = extractKnowledgeCandidates(decisionsFixture());
  assert.equal(out.some(c => c.type === "brand_alias" && c.from === "丙牌"), false,
    "只出现一次且没人确认的别名不该产出");

  const single = [{
    case_id: "Q9",
    input: { brand: "丁牌", name: "导轨油", category: "润滑油" },
    candidates: ["C020"],
    selected: "C021",
    selected_facts: { brand: "戊牌", name: "导轨油", category: "润滑油" },
    confirmed: true,
  }];
  const kept = extractKnowledgeCandidates(single);
  assert.equal(kept.length >= 1, true, "人工确认过的一条也产");
  assert.ok(kept.every(c => c.confirmed));
});

test("知识候选: 归一化认全角半角与空白；不是同一词的才产", () => {
  assert.equal(normalizeTerm("液压油 46＃"), normalizeTerm("液压油46#"));
  // 同名词只是写法不同（全角／空白），不该产同义词候选；同物异码是不同的码，会产
  // （单例靠人工确认才留得下——证据不足的不产是同一条规矩的另一面）。
  const out = extractKnowledgeCandidates([{
    case_id: "Q7",
    input: { brand: "甲牌", name: "液压油 46号", category: "润滑油" },
    candidates: ["C001"],
    selected: "C002",
    selected_facts: { brand: "甲牌", name: "液压油46号", category: "润滑油" },
    confirmed: true,
  }]);
  assert.equal(out.some(c => c.type === "name_synonym"), false, "归一后相同不算同义词");
  assert.equal(out.some(c => c.type === "same_item_code"), true);
});

test("知识候选: 不写库时与既有 doctor 完全一致；给了决策才多一类", () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "笔记.md"), "---\ndate: 2026-12-01\n---\n\n# 笔记\n\n普通内容。\n", "utf8");
  const plain = runDoctor([root]);
  assert.equal(plain.report.some(r => r.type === "knowledge_candidate"), false, "不给决策时不产候选");
  assert.equal(plain.candidates, undefined);

  const withDecisions = runDoctor([root], undefined, { decisions: decisionsFixture() });
  const rows = withDecisions.report.filter(r => r.type === "knowledge_candidate");
  assert.ok(rows.length >= 4, `应至少四行候选，实际 ${rows.length}`);
  assert.ok(withDecisions.candidates.length >= 4);
  // 既有体检项还在（这篇笔记没有 date 之外的问题，report 可为空；只确认候选是追加的）。
  assert.equal(withDecisions.report.filter(r => r.type !== "knowledge_candidate").length, plain.report.length);
});

test("知识候选: 写成草稿——entry_kind knowledge、review_status draft、正文带证据与影响面；草稿不被检索提起", async () => {
  const root = tmp();
  const r = writeCandidates({ root, decisions: decisionsFixture() });
  assert.ok(r.total >= 4);
  const failed = r.written.filter(w => w.error);
  assert.deepEqual(failed, [], JSON.stringify(failed));

  for (const w of r.written) {
    const md = fs.readFileSync(w.file, "utf8");
    assert.match(md, /^entry_kind: knowledge$/m);
    assert.match(md, /^review_status: draft$/m);
    assert.match(md, /^event: knowledge_candidate$/m);
    assert.match(md, /## 证据/);
    assert.match(md, /## 影响面/);
    assert.ok(md.includes(w.candidate.cases[0]), "正文带原始用例编号");
  }

  // 草稿不进检索面。
  const hit = search({ roots: [root], keywords: ["液压油"], limit: 10, rerank: false });
  assert.equal(hit.results.length, 0, "草稿不该被检索提起");

  // dry-run 不写任何文件。
  const before = fs.readdirSync(path.join(root, "ingest", "knowledge")).sort();
  const dry = writeCandidates({ root, decisions: decisionsFixture(), dryRun: true });
  assert.ok(dry.total >= 4);
  assert.ok(dry.written.every(w => w.file === null));
  assert.deepEqual(fs.readdirSync(path.join(root, "ingest", "knowledge")).sort(), before, "dry-run 不落盘");
});

test("知识候选: CLI 能跑——dry-run 打印候选不写库，缺决策文件时直说", () => {
  const root = tmp();
  const decisionsFile = path.join(tmp(), "decisions.json");
  fs.writeFileSync(decisionsFile, JSON.stringify({ decisions: decisionsFixture() }), "utf8");

  const dry = spawnSync(process.execPath, [RUNNER, "--root", root, "--decisions", decisionsFile, "--dry-run"], { encoding: "utf8" });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /品牌别名：甲牌 → 乙牌/);
  assert.match(dry.stdout, /dry-run，未写库/);
  assert.equal(fs.existsSync(path.join(root, "ingest")), false, "dry-run 不建目录");

  const missing = spawnSync(process.execPath, [RUNNER, "--root", root], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /知识来自采购的真实裁定/);

  assert.match(renderEvidence(extractKnowledgeCandidates(decisionsFixture())[0]), /\| Q/);
});

test("知识候选: 同类多条且计数相同时也能排序（真实数据会撞到，候选对象必须带 key）", () => {
  const mk = (id, name, selectedName) => ({
    case_id: id,
    input: { brand: "甲牌", name, category: "润滑油" },
    candidates: ["C001"],
    selected: "C002",
    selected_facts: { brand: "甲牌", name: selectedName, category: "润滑油" },
    confirmed: true, // 单例靠人工确认留下，两条都是 count=1、type 相同
  });
  const out = extractKnowledgeCandidates([mk("Q1", "油一号", "油甲"), mk("Q2", "油二号", "油乙")]);
  assert.equal(out.length >= 2, true);
  for (const c of out) assert.equal(typeof c.key, "string");
  assert.equal(new Set(out.map(c => c.key)).size, out.length, "同类候选的 key 不重复");
  // 重复调用顺序稳定，不会因为排序拿不到 key 而崩或抖动。
  const again = extractKnowledgeCandidates([mk("Q1", "油一号", "油甲"), mk("Q2", "油二号", "油乙")]);
  assert.deepEqual(again.map(c => c.key), out.map(c => c.key));
});

/** 造一个带商品条目的根：码 C009，标题就是「液压油 46#」。 */
function rootWithProduct() {
  const root = tmp();
  const abs = path.join(root, "products/009.md");
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, "---\nentry_kind: product\nmaterial_code: C009\n---\n\n# 液压油 46#\n\n商品事实。\n", "utf8");
  return root;
}

test("知识候选: 按类型挂键——别名卡挂 alias+exact、同物异码挂 recode、类目规则挂 category", () => {
  const root = rootWithProduct();
  const r = writeCandidates({ root, decisions: decisionsFixture() });
  const byType = {};
  for (const w of r.written) byType[w.candidate.type] = w;

  assert.equal(byType.name_synonym.linked, true, byType.name_synonym.reason);
  const sym = fs.readFileSync(byType.name_synonym.file, "utf8");
  assert.match(sym, /^alias: 液压油 46号$/m);
  assert.match(sym, /^relation_type: exact$/m);
  assert.match(sym, /^relation_target: products\/009\.md$/m);

  assert.equal(byType.same_item_code.linked, true, byType.same_item_code.reason);
  const code = fs.readFileSync(byType.same_item_code.file, "utf8");
  assert.match(code, /^relation_type: recode$/m);
  assert.match(code, /^relation_target: products\/009\.md$/m);

  assert.equal(byType.category_rule.linked, true, byType.category_rule.reason);
  const rule = fs.readFileSync(byType.category_rule.file, "utf8");
  assert.match(rule, /^category: 润滑油$/m);
  assert.match(rule, /^rule: category_tendency$/m, "类目规则写成倾向卡");
  assert.match(rule, /^rule_args: to=乙牌$/m);
});

test("知识候选: 目标不在库里时不硬造关系，正文写明暂未挂上，草稿照写", () => {
  const root = tmp(); // 空根：没有任何商品条目
  const r = writeCandidates({ root, decisions: decisionsFixture() });
  const sym = r.written.find(w => w.candidate.type === "name_synonym");
  assert.equal(sym.linked, false);
  assert.match(sym.reason, /不在库里/);
  const md = fs.readFileSync(sym.file, "utf8");
  assert.match(md, /暂未挂上目标/);
  assert.equal(/^relation_target:/m.test(md), false, "挂不上就不写关系目标");
  assert.match(md, /^entry_kind: knowledge$/m);
  assert.match(md, /^review_status: draft$/m);
});

test("知识候选: 可按类型、影响面筛选，也可限量；筛选后只写选中的", () => {
  const root = rootWithProduct();
  const only = writeCandidates({ root, decisions: decisionsFixture(), types: ["category_rule"], dryRun: true });
  assert.equal(only.total, 1);
  assert.equal(only.written[0].candidate.type, "category_rule");

  const bigOnly = writeCandidates({ root, decisions: decisionsFixture(), minCases: 3, dryRun: true });
  assert.ok(bigOnly.total >= 1);
  assert.equal(bigOnly.written.every(w => w.candidate.cases.length >= 3), true);

  const limited = writeCandidates({ root, decisions: decisionsFixture(), limit: 2, dryRun: true });
  assert.equal(limited.total, 2);
});
