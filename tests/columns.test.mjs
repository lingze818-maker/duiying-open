import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  validateColumns, columnForCategory, activeRules, activeRuleCards, ruleApplies,
  tendencyFor, checkRecommendation, scanIssues, COLUMN_RULES, parseRuleArgs,
} from "../engine/columns.mjs";
import { ingest, restoreSnapshot } from "../engine/ingest.mjs";
import { search } from "../engine/core.mjs";
import { backfillColumns, writeMpmIssues } from "../scripts/knowledge-columns.mjs";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-columns-"));
}

function put(root, rel, body) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, "utf8");
  return rel;
}

/** 虚构权限表：两个补充人、一个审核组，外加一个没登记的人用来测拒绝。 */
const AUTHZ = {
  users: {
    zhang: { groups: ["buyers"] },
    li: { groups: ["buyers"] },
    wiki: { groups: ["wiki-admin"] },
  },
  groups: ["buyers", "wiki-admin"],
};

function column(over = {}) {
  return {
    name: "通用商品栏目", template: "product_basic",
    contributors: ["zhang"], reviewers: ["group:wiki-admin"],
    category: "*", ...over,
  };
}

/** 一张已生效的知识卡：属于某栏目，声明一条受控规则。 */
function ruleCard(root, { columnName = "通用商品栏目", rule = "brand_pinned", review = "approved", name = "规则卡" } = {}) {
  const head = [
    "---", "entry_kind: knowledge", "date: 2026-12-08",
    review ? `review_status: ${review}` : "",
    `column: ${columnName}`, `rule: ${rule}`, "---", "",
    `# ${name}`, "", "这一类通常按客方给的品牌来。", "",
  ].filter(l => l !== "").join("\n");
  return put(root, `knowledge/${name}.md`, head);
}

test("栏目: 配置校验一次看全——缺人、重名、模板不认识、引用没登记的人都报", () => {
  const bad = validateColumns([
    column({ contributors: [], reviewers: [], template: "no_such" }),
    column({ name: "重复栏" }),
    column({ name: "重复栏" }),
    column({ name: "引用栏", contributors: ["outsider"] }),
  ], AUTHZ);
  assert.equal(bad.ok, false);
  const text = bad.errors.join("\n");
  assert.match(text, /补充人（contributors）不能为空/);
  assert.match(text, /审核人（reviewers）不能为空/);
  assert.match(text, /模板不认识/);
  assert.match(text, /栏目名重复/);
  assert.match(text, /「outsider」没有在权限表/);

  assert.equal(validateColumns([column()], AUTHZ).ok, true, "合法配置要过");
  assert.equal(validateColumns([column({ rules: ["no_such_rule"] })], AUTHZ).ok, false, "规则受控");
  assert.deepEqual([...COLUMN_RULES].sort(), ["brand_pinned", "category_tendency", "low_confidence_refuse", "model_lock", "require_exact_code"]);
});

test("栏目: 类目精确匹配优先，再 * 兜底，都没有就 null（不猜）", () => {
  const columns = [
    column({ name: "通用栏", category: "*" }),
    column({ name: "工具栏", category: "虚构类目甲" }),
  ];
  assert.equal(columnForCategory(columns, "虚构类目甲").name, "工具栏");
  assert.equal(columnForCategory(columns, "虚构类目乙").name, "通用栏");
  assert.equal(columnForCategory([column({ name: "工具栏", category: "虚构类目甲" })], "虚构类目乙"), null);
});

test("场景一: 指定品牌时，主推品牌不得覆盖客方品牌（规则卡生效才判）", () => {
  const root = tmp();
  ruleCard(root, { rule: "brand_pinned" });
  const rules = activeRules(root, "通用商品栏目");
  assert.deepEqual([...rules], ["brand_pinned"]);

  const bad = checkRecommendation({ rules, input: { brand: "甲牌" }, recommendation: { brand: "乙牌" } });
  assert.equal(bad.ok, false);
  assert.equal(bad.violations[0].rule, "brand_pinned");
  assert.match(bad.violations[0].reason, /甲牌/);

  assert.equal(checkRecommendation({ rules, input: { brand: "甲牌" }, recommendation: { brand: "甲牌" } }).ok, true);
  // 客方没给品牌，这条规则不参与判定——不猜。
  assert.equal(checkRecommendation({ rules, input: {}, recommendation: { brand: "乙牌" } }).ok, true);
});

test("场景一续: 规则卡是草稿、或属于别的栏目，都不生效", () => {
  const root = tmp();
  ruleCard(root, { review: "draft", name: "草稿卡" });
  assert.equal(activeRules(root, "通用商品栏目").size, 0, "草稿不生效");
  ruleCard(root, { columnName: "别的栏目", name: "他栏卡" });
  assert.equal(activeRules(root, "通用商品栏目").size, 0, "别的栏目的规则不算");
});

test("场景二: 未指定品牌但给了精确型号，规则卡要求型号硬约束", () => {
  const root = tmp();
  ruleCard(root, { rule: "model_lock", name: "型号卡" });
  const rules = activeRules(root, "通用商品栏目");
  const bad = checkRecommendation({ rules, input: { model: "M-100" }, recommendation: { model: "M-200" } });
  assert.equal(bad.ok, false);
  assert.equal(bad.violations[0].rule, "model_lock");
  assert.equal(checkRecommendation({ rules, input: { model: "M-100" }, recommendation: { model: "m-100 " } }).ok, true, "大小写与空白不算换型号");
});

test("场景三: MPM 匹配失败产出异常记录，可查、可审", () => {
  const root = tmp();
  const columns = [column()];
  const written = writeMpmIssues({
    root, columns,
    items: [
      { case_id: "虚-001", input_code: "MPM-X1", category: "虚构类目甲" },
      { case_id: "虚-002", input_code: "MPM-X2", matched_code: "MPM-900", category: "虚构类目甲" },
    ],
    channel: "test",
  });
  assert.equal(written.length, 1, "匹配成功的不产异常");
  assert.ok(written[0].file);

  const issues = scanIssues(root);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].caseId, "虚-001");
  assert.equal(issues[0].status, "draft");
  assert.equal(issues[0].path, path.relative(root, written[0].file).split(path.sep).join("/"), "scanIssues 找得到写进去的那条");

  // 草稿不参与检索。
  const hit = search({ roots: [root], keywords: ["虚-001"], limit: 5, rerank: false, useLinks: false });
  assert.equal(hit.results.some(r => r.path === issues[0].path), false);

  // 审核通过后状态转为已生效，记录还留着。
  const r = ingest({
    root, channel: "test", summary: "处理异常", content: "已人工核对。",
    review: "approve", replaces: issues[0].path, reviewed_by: "wiki",
  });
  assert.ok(r.review, r.error);
  assert.equal(scanIssues(root)[0].status, "approved");
});

test("快照: 批准时留一版；回滚回到那一版，当前版本也先留一版（回滚可逆）", () => {
  const root = tmp();
  const draft = ingest({
    root, channel: "test", summary: "栏目草稿", content: "第一版内容。",
    entry_kind: "knowledge", review_status: "draft", column: "通用商品栏目",
  });
  const rel = draft.file.replace(/^.*ingest/, "ingest");

  const v1 = ingest({
    root, channel: "test", summary: "审 1", content: "", review: "approve", replaces: rel,
    reviewed_by: "wiki", ingested_at: "2026-12-08T13:20:00Z", snapshot: true,
  });
  assert.ok(v1.review, v1.error);
  assert.match(v1.review.snapshot, /-v1\.md$/);

  const v2 = ingest({
    root, channel: "test", summary: "审 2", content: "", review: "approve", replaces: rel,
    reviewed_by: "wiki", ingested_at: "2026-12-08T13:21:00Z", snapshot: true,
  });
  assert.match(v2.review.snapshot, /-v2\.md$/);

  // 第 1 版快照不进检索面。
  const leaked = search({ roots: [root], keywords: ["第一版内容"], limit: 10, rerank: false, useLinks: false });
  assert.equal(leaked.results.some(r => String(r.path).startsWith("knowledge-snapshots/")), false, "快照 no_index");

  const back = restoreSnapshot({
    root, entry: rel, version: 1, reviewed_by: "wiki", ingested_at: "2026-12-08T13:22:00Z",
  });
  assert.ok(back.restored, back.error);
  assert.match(back.restored.kept_as, /-v3\.md$/, "回滚前把当前版本留成第 3 版");
  const md = fs.readFileSync(path.join(root, rel), "utf8");
  assert.match(md, /restored_from: knowledge-snapshots\//);
  assert.match(md, /review_status: approved/, "快照是批准时拍的，回滚回来就是 approved");

  const missing = restoreSnapshot({ root, entry: rel, version: 9, reviewed_by: "wiki" });
  assert.ok(missing.error, "不存在的版本要拒绝");
  assert.match(missing.error, /找不到这条的第 9 版快照/);
});

test("回填: 按已有类目找栏目；没类目或不匹配的记 skipped，不猜", () => {
  const root = tmp();
  const columns = [
    column({ name: "通用栏", category: "*" }),
    column({ name: "工具栏", category: "虚构类目甲" }),
  ];
  put(root, "knowledge/有类目.md", [
    "---", "entry_kind: knowledge", "review_status: approved", "category: 虚构类目甲", "---", "",
    "# 有类目", "", "内容。", "",
  ].join("\n"));
  put(root, "knowledge/无类目.md", [
    "---", "entry_kind: knowledge", "review_status: approved", "---", "",
    "# 无类目", "", "内容。", "",
  ].join("\n"));
  put(root, "knowledge/草稿.md", [
    "---", "entry_kind: knowledge", "review_status: draft", "category: 虚构类目甲", "---", "",
    "# 草稿", "", "内容。", "",
  ].join("\n"));

  const rows = backfillColumns({ root, columns });
  const byPath = Object.fromEntries(rows.map(r => [r.path, r]));
  assert.equal(rows.length, 2, "草稿不回填");
  assert.equal(byPath["knowledge/有类目.md"].column, "工具栏");
  // 没写类目的归到 `*` 兜底栏——那是配置里人明确写的「其余都归这里」，不算猜。
  assert.equal(byPath["knowledge/无类目.md"].column, "通用栏");
  assert.equal(byPath["knowledge/无类目.md"].status, "done");

  // 没有 `*` 兜底栏时，没类目的就不填，并说清为什么。
  const strict = [column({ name: "工具栏", category: "虚构类目甲" })];
  const skipped = backfillColumns({ root, columns: strict, dryRun: true });
  const noCat = skipped.find(r => r.path === "knowledge/无类目.md");
  assert.equal(noCat.status, "skipped");
  assert.match(noCat.reason, /没写类目/);

  const md = fs.readFileSync(path.join(root, "knowledge/有类目.md"), "utf8");
  assert.match(md, /^column: 工具栏$/m);
  assert.match(md, /^column_template: product_basic$/m);
  assert.match(md, /^backfill_status: done$/m);
});

test("规则卡: 类目倾向能查出来，但不进违规判定——倾向不是约束", () => {
  const root = tmp();
  put(root, "knowledge/tend-1.md", [
    "---", "entry_kind: knowledge", "review_status: approved", "column: 通用商品栏目",
    "category: 虚构类目甲", "rule: category_tendency", "rule_args: to=乙牌", "---", "",
    "# 类目倾向", "", "这一类通常选乙牌。", "",
  ].join("\n"));
  put(root, "knowledge/tend-2.md", [
    "---", "entry_kind: knowledge", "review_status: approved", "column: 通用商品栏目",
    "category: 虚构类目乙", "rule: category_tendency", "rule_args: to=丙牌", "---", "",
    "# 另一类", "", "另一类通常选丙牌。", "",
  ].join("\n"));

  const hits = tendencyFor(root, "通用商品栏目", "虚构类目甲");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].brand, "乙牌");
  assert.equal(tendencyFor(root, "通用商品栏目", "虚构类目乙")[0].brand, "丙牌");
  assert.equal(tendencyFor(root, "通用商品栏目", "不存在的类目").length, 0);

  // 倾向出现在生效规则集合里，但 checkRecommendation 不因它判违规。
  const rules = activeRules(root, "通用商品栏目");
  assert.equal(rules.has("category_tendency"), true);
  const r = checkRecommendation({ rules, input: { category: "虚构类目甲" }, recommendation: { brand: "丁牌" } });
  assert.equal(r.ok, true, "选了别的牌子不算违规，只是偏离倾向");
});

test("规则卡: 参数与适用范围——能解析、能带出、逐项比对", () => {
  assert.deepEqual(parseRuleArgs("min=0.6;allowed=甲牌,乙牌"), { min: "0.6", allowed: "甲牌,乙牌" });
  assert.deepEqual(parseRuleArgs("不是键值对"), {}, "解析不出键值对就是空");
  assert.deepEqual(parseRuleArgs(""), {});

  const root = tmp();
  put(root, "knowledge/rule1.md", [
    "---", "entry_kind: knowledge", "review_status: approved", "column: 通用商品栏目",
    "rule: low_confidence_refuse", "rule_args: min=0.6", "applies_to: category=虚构类目甲", "---", "",
    "# 低置信拒答", "", "低于 0.6 应拒答。", "",
  ].join("\n"));
  const cards = activeRuleCards(root, "通用商品栏目");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].rule, "low_confidence_refuse");
  assert.equal(cards[0].args.min, "0.6");
  assert.deepEqual(cards[0].appliesTo, { category: "虚构类目甲" });
  assert.equal(ruleApplies(cards[0].appliesTo, { category: "虚构类目甲" }), true);
  assert.equal(ruleApplies(cards[0].appliesTo, { category: "虚构类目乙" }), false);
  assert.equal(ruleApplies(cards[0].appliesTo, {}), false, "场景没给这个维度 → 不适用，不替人放宽");
  assert.equal(ruleApplies({}, {}), true, "不限条件 → 恒适用");
});

test("规则卡: 低置信应拒答；阈值可被 rule_args.min 覆盖", () => {
  const rules = new Set(["low_confidence_refuse"]);
  const bad = checkRecommendation({ rules, input: { confidence: 0.3 }, recommendation: { code: "C001" } });
  assert.equal(bad.ok, false);
  assert.equal(bad.violations[0].rule, "low_confidence_refuse");
  assert.equal(checkRecommendation({ rules, input: { confidence: 0.8 }, recommendation: { code: "C001" } }).ok, true);
  assert.equal(checkRecommendation({ rules, input: { confidence: 0.3 }, recommendation: {} }).ok, true, "拒答本身合规");
  assert.equal(checkRecommendation({
    rules, ruleArgs: { low_confidence_refuse: { min: "0.2" } },
    input: { confidence: 0.3 }, recommendation: { code: "C001" },
  }).ok, true, "阈值 0.2 时 0.3 不该拦");
});

test("规则卡: 要求精确编码时，推荐码必须就是它", () => {
  const rules = new Set(["require_exact_code"]);
  const bad = checkRecommendation({ rules, input: { exact_code: "C001" }, recommendation: { code: "C002" } });
  assert.equal(bad.ok, false);
  assert.equal(bad.violations[0].rule, "require_exact_code");
  assert.equal(checkRecommendation({ rules, input: { exact_code: "C001" }, recommendation: { code: "c001 " } }).ok, true, "大小写与空白不算换码");
  assert.equal(checkRecommendation({ rules, input: {}, recommendation: { code: "C002" } }).ok, true, "没给编码不判");
});

test("规则卡: 写入接口要求参数挂在规则上，格式错了拒绝且不写库", () => {
  const root = tmp();
  const base = ingest({ root, channel: "zcode", summary: "底卡", content: "底。" });
  assert.ok(base.file, base.error);

  const noRule = ingest({ root, channel: "zcode", summary: "只有参数", content: "x", rule_args: "min=0.5" });
  assert.ok(noRule.error);
  assert.match(noRule.error, /要挂在一条规则上/);

  const badFmt = ingest({ root, channel: "zcode", summary: "格式错", content: "x", entry_kind: "knowledge", rule: "low_confidence_refuse", rule_args: "不是键值对" });
  assert.ok(badFmt.error);
  assert.match(badFmt.error, /格式是 k=v;k=v/);

  const ok = ingest({
    root, channel: "zcode", summary: "规则卡", content: "低于阈值拒答。",
    entry_kind: "knowledge", rule: "low_confidence_refuse",
    rule_args: "min=0.6", applies_to: "category=虚构类目甲",
  });
  assert.ok(ok.file, ok.error);
  const md = fs.readFileSync(ok.file, "utf8");
  assert.match(md, /^rule_args: min=0\.6$/m);
  assert.match(md, /^applies_to: category=虚构类目甲$/m);
});
